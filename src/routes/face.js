import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { requireRole } from '../auth.js';
import { assertStudentAccess, coachBatchIds, visibleBatchIds } from '../access.js';
import { getConfig } from '../config.js';
import { notify } from '../notify.js';
import { recordCheckIn, recordCheckOut } from '../attendance.js';
import { HttpError, fmtDate } from '../util.js';
import { averageTemplate, decide, encryptTemplate, isEmbedding, samplesConsistent } from '../face/core.js';
import { assignFaces, bestMatch, loadCandidates, logScan, sessionBranch, studentName, touchTemplate } from '../face/match.js';
import { requirePerm } from '../permissions.js';
import { requireFeature } from '../tenants.js';

const router = Router();
const ADMINS = ['admin'];

export const CONSENT_VERSION = 'bio-v1';
export const CONSENT_TEXT = [
  'We would like to use face recognition to mark your child’s attendance at the academy.',
  'What we store: a numerical face template (not a photo). Enrollment photos are processed on the device and never uploaded.',
  'Purpose: attendance only. It is never used for marketing or profiling, and never shared with third parties.',
  'Security: templates are encrypted and stored separately from profile data. No one at the academy can view or export them.',
  'Your choice: attendance can always be marked manually instead. You can withdraw consent at any time and the template is deleted immediately.',
  'Retention: the template is deleted when consent is withdrawn, when your child leaves the academy, or after 6 months of inactivity.',
];

/* ---------- helpers ---------- */

function consentState(studentId) {
  return db
    .prepare('SELECT action, created_at FROM biometric_consents WHERE student_id = ? ORDER BY id DESC LIMIT 1')
    .get(studentId);
}

/** Enrolled / Not enrolled / Consent pending / Consent withdrawn (FR-L07). */
export function enrollmentStatus(studentId) {
  const consent = consentState(studentId);
  const template = db.prepare('SELECT enrolled_at, samples FROM face_templates WHERE student_id = ?').get(studentId);
  if (!consent) return { status: 'consent_pending' };
  if (consent.action === 'withdrawn') return { status: 'consent_withdrawn', since: consent.created_at };
  if (template) return { status: 'enrolled', enrolledAt: template.enrolled_at, samples: template.samples, consentAt: consent.created_at };
  return { status: 'not_enrolled', consentAt: consent.created_at };
}

export function deleteTemplate(studentId, actorId, reason, ip) {
  const r = db.prepare('DELETE FROM face_templates WHERE student_id = ?').run(studentId);
  if (r.changes) audit(actorId, 'face_template', studentId, 'delete', null, { reason }, ip);
  return r.changes > 0;
}

function assertCanEnroll(user, studentId) {
  const s = db.prepare('SELECT id, batch_id FROM students WHERE id = ?').get(Number(studentId));
  if (!s) throw new HttpError(404, 'Student not found');
  if (ADMINS.includes(user.role)) return s;
  if (user.role === 'coach' && coachBatchIds(user.coachId).includes(s.batch_id)) return s;
  throw new HttpError(403, 'Only the student’s coach or an Admin can enroll faces');
}

function touchDevice(deviceId, user) {
  if (!deviceId || typeof deviceId !== 'string' || deviceId.length > 64) return null;
  const at = nowIso();
  db.prepare(
    `INSERT INTO devices (id, type, registered_by, first_seen, last_seen) VALUES (?, 'coach_phone', ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen`
  ).run(deviceId, user.id, at, at);
  return deviceId;
}

/* ---------- consent (FR-L02, FR-L06) ---------- */

router.get('/consent-text', (_req, res) => res.json({ version: CONSENT_VERSION, text: CONSENT_TEXT }));

router.get('/status', (req, res) => {
  const ids = (String(req.query.studentIds || '').match(/\d+/g) ?? []).map(Number);
  if (!ids.length) throw new HttpError(400, 'studentIds is required');
  const out = {};
  for (const id of ids.slice(0, 200)) {
    assertStudentAccess(req.user, id);
    out[id] = enrollmentStatus(id);
  }
  res.json({ statuses: out });
});

router.post('/consent/:studentId', requireRole('parent'), (req, res) => {
  const studentId = Number(req.params.studentId);
  const linked = db.prepare('SELECT 1 FROM parent_students WHERE parent_user_id = ? AND student_id = ?').get(req.user.id, studentId);
  if (!linked) throw new HttpError(404, 'Student not found');
  const { action, acknowledged, version } = req.body ?? {};
  if (!['given', 'withdrawn'].includes(action)) throw new HttpError(400, 'action must be given or withdrawn');
  if (action === 'given' && (acknowledged !== true || version !== CONSENT_VERSION))
    throw new HttpError(400, 'Please read and acknowledge the current consent notice');

  tx(() => {
    db.prepare(
      'INSERT INTO biometric_consents (student_id, parent_user_id, action, consent_version, verification, ip, created_at) VALUES (?,?,?,?,?,?,?)'
    ).run(studentId, req.user.id, action, CONSENT_VERSION, 'authenticated_parent_account', req.ip ?? null, nowIso());
    audit(req.user.id, 'biometric_consent', studentId, action, null, { version: CONSENT_VERSION }, req.ip);
    // Withdrawal deletes the template immediately (FR-L06; acceptance criterion 11 allows up to 24h).
    if (action === 'withdrawn') deleteTemplate(studentId, req.user.id, 'consent_withdrawn', req.ip);
  });
  res.json({ ok: true, ...enrollmentStatus(studentId) });
});

/* ---------- enrollment (FR-L01, L03–L05) ---------- */

router.post('/enroll/:studentId', requireRole('coach', 'admin'), requirePerm('face.enrol'), (req, res) => {
  const student = assertCanEnroll(req.user, req.params.studentId);
  if (!getConfig().face.enabled) throw new HttpError(400, 'Face attendance is turned off');
  const state = enrollmentStatus(student.id);
  if (state.status === 'consent_pending' || state.status === 'consent_withdrawn')
    throw new HttpError(403, 'Biometric consent from a parent is required before enrollment');

  const { embeddings, modelVersion } = req.body ?? {};
  if (!Array.isArray(embeddings) || embeddings.length < 3 || embeddings.length > 5)
    throw new HttpError(400, 'Capture 3 to 5 images to enroll');
  if (!embeddings.every(isEmbedding) || new Set(embeddings.map((e) => e.length)).size !== 1)
    throw new HttpError(400, 'Invalid face data');
  if (typeof modelVersion !== 'string' || !modelVersion) throw new HttpError(400, 'modelVersion is required');
  if (!samplesConsistent(embeddings))
    throw new HttpError(422, 'The captures don’t look like the same person. Retake them with only the player in frame.');

  const template = averageTemplate(embeddings);
  const replaced = !!db.prepare('SELECT 1 FROM face_templates WHERE student_id = ?').get(student.id);
  db.prepare(
    `INSERT INTO face_templates (student_id, ciphertext, model_version, samples, enrolled_by, enrolled_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(student_id) DO UPDATE SET ciphertext = excluded.ciphertext, model_version = excluded.model_version,
       samples = excluded.samples, enrolled_by = excluded.enrolled_by, enrolled_at = excluded.enrolled_at, last_matched_at = NULL`
  ).run(student.id, encryptTemplate(template), modelVersion, embeddings.length, req.user.id, nowIso());
  // Never put biometric data in the audit log, only the fact that it happened.
  audit(req.user.id, 'face_template', student.id, replaced ? 're_enroll' : 'enroll', null, { samples: embeddings.length, modelVersion }, req.ip);
  res.json({ ok: true, ...enrollmentStatus(student.id) });
});

router.delete('/enroll/:studentId', requireRole('admin'), requirePerm('face.delete'), (req, res) => {
  const id = Number(req.params.studentId);
  if (!deleteTemplate(id, req.user.id, 'manual', req.ip)) throw new HttpError(404, 'No template on file');
  res.json({ ok: true, ...enrollmentStatus(id) });
});

/* ---------- face-scan attendance (FR-L08, L09, L11–L18, L24) ---------- */

/**
 * The session a coach is scanning for. `capturedAt` is set for scans queued offline (FR-L18):
 * they are accepted for up to `offlineMaxHours` and must belong to the session's day.
 */
function loadSession(user, id, capturedAt) {
  const s = db
    .prepare('SELECT s.*, b.name AS batch_name FROM sessions s JOIN batches b ON b.id = s.batch_id WHERE s.id = ?')
    .get(Number(id));
  const batches = visibleBatchIds(user);
  if (!s || (batches && !batches.includes(s.batch_id))) throw new HttpError(404, 'Session not found');
  if (!ADMINS.includes(user.role) && !(user.role === 'coach' && coachBatchIds(user.coachId).includes(s.batch_id)))
    throw new HttpError(403, 'Only the batch coach can take attendance');
  const at = captureTime(capturedAt);
  if (fmtDate(at) !== s.date) throw new HttpError(400, 'Face check-in is only available on the day of the session');
  return { session: s, at };
}

function captureTime(capturedAt) {
  if (capturedAt == null) return new Date();
  const at = new Date(capturedAt);
  const age = Date.now() - at.getTime();
  if (Number.isNaN(at.getTime()) || age < -60000) throw new HttpError(400, 'Invalid capture time');
  if (age > getConfig().face.offlineMaxHours * 3600000) throw new HttpError(410, 'This offline scan is too old to apply. Mark manually.');
  return at;
}

const named = (id) => ({ id, name: studentName(id) });
const r3 = (x) => (x == null ? null : Math.round(x * 1000) / 1000);

/** Mark one matched face, or record a check-out when mode = 'out'. Shared by single and group scans. */
function applyMatch(session, studentId, sim, { mode, method, at, ctx }) {
  const similarity = r3(sim);
  if (mode === 'out') {
    const out = recordCheckOut(session, studentId, at);
    logScan(session.id, out.error ? 'duplicate' : 'auto', { ...ctx, studentId, similarity, mode: 'out' });
    if (out.error) return { result: out.error, student: named(studentId), similarity, minutes: out.minutes ?? null };
    return { result: 'checked_out', student: named(studentId), similarity, minutes: out.minutes };
  }
  const status = tx(() => recordCheckIn(session, studentId, { method, confidence: sim, at, ...ctx }));
  if (!status) {
    logScan(session.id, 'duplicate', { ...ctx, studentId, similarity });
    return { result: 'duplicate', student: named(studentId), similarity };
  }
  touchTemplate(studentId, nowIso());
  logScan(session.id, 'auto', { ...ctx, studentId, similarity });
  return { result: 'marked', status, student: named(studentId), similarity };
}

const MODES = ['in', 'out'];

export function attachFaceRoutes(sessionsRouter) {
  /** One face (FR-L08). mode 'out' records a check-out (FR-L15). */
  sessionsRouter.post('/:id/face-scan', requireFeature('face'), requireRole('coach', 'admin'), requirePerm('sessions.record'), (req, res) => {
    const cfg = getConfig().face;
    if (!cfg.enabled) throw new HttpError(400, 'Face attendance is turned off');
    const { embedding, liveness, modelVersion, mode = 'in', capturedAt } = req.body ?? {};
    if (!MODES.includes(mode)) throw new HttpError(400, 'mode must be in or out');
    const { session, at } = loadSession(req.user, req.params.id, capturedAt);
    const deviceId = touchDevice(req.body?.deviceId, req.user);
    const ctx = { deviceId, userId: req.user.id, mode };
    if (!isEmbedding(embedding) || typeof modelVersion !== 'string') throw new HttpError(400, 'Invalid face data');

    // Liveness is scored on the device by the anti-spoof + liveness models (FR-L11).
    if (!(Number(liveness) >= cfg.minLiveness)) {
      logScan(session.id, 'liveness_failed', ctx);
      return res.json({ result: 'liveness_failed', message: 'Couldn’t confirm a live face. Ask the player to face the camera, or mark manually.' });
    }

    // Candidates come from the session's branch only; only this batch can be auto-marked (FR-L12, FR-L17).
    const candidates = loadCandidates(modelVersion, sessionBranch(session));
    const { best, other } = bestMatch(embedding, candidates, [session.batch_id]);
    const band = best ? decide(best.sim, cfg) : 'none';
    const offline = capturedAt != null;

    if (band === 'auto') return res.json(applyMatch(session, best.id, best.sim, { mode, method: 'face', at, ctx }));
    if (band === 'review') return res.json({ result: 'confirm', mode, student: named(best.id), similarity: r3(best.sim), capturedAt: offline ? at.toISOString() : undefined });
    if (mode === 'in' && other && decide(other.sim, cfg) === 'auto') {
      logScan(session.id, 'other_batch', { ...ctx, studentId: other.id, similarity: r3(other.sim) });
      return res.json({ result: 'other_batch', student: named(other.id), similarity: r3(other.sim), capturedAt: offline ? at.toISOString() : undefined });
    }
    logScan(session.id, 'not_recognized', { ...ctx, similarity: r3(best?.sim) });
    return res.json({ result: 'not_recognized', message: 'Not recognised. Mark this player manually.' });
  });

  /**
   * Group scan (FR-L09): every face in one frame. Confident matches are marked as 'group_face';
   * borderline ones come back for the coach to confirm one by one.
   */
  sessionsRouter.post('/:id/face-scan-group', requireFeature('face'), requireRole('coach', 'admin'), requirePerm('sessions.record'), (req, res) => {
    const cfg = getConfig().face;
    if (!cfg.enabled) throw new HttpError(400, 'Face attendance is turned off');
    const { faces, modelVersion, mode = 'in', capturedAt } = req.body ?? {};
    if (!MODES.includes(mode)) throw new HttpError(400, 'mode must be in or out');
    const { session, at } = loadSession(req.user, req.params.id, capturedAt);
    if (!Array.isArray(faces) || !faces.length) throw new HttpError(400, 'No faces in the frame');
    if (faces.length > cfg.maxGroupFaces) throw new HttpError(400, `Scan at most ${cfg.maxGroupFaces} faces at a time`);
    if (!faces.every((f) => isEmbedding(f?.embedding)) || typeof modelVersion !== 'string') throw new HttpError(400, 'Invalid face data');
    const deviceId = touchDevice(req.body?.deviceId, req.user);
    const ctx = { deviceId, userId: req.user.id, mode };

    const live = faces.map((f) => Number(f.liveness) >= cfg.minLiveness);
    const probes = faces.map((f) => f.embedding);
    const candidates = loadCandidates(modelVersion, sessionBranch(session));
    const assigned = assignFaces(probes, candidates, [session.batch_id], cfg);

    const results = assigned.map((a, i) => {
      if (!live[i]) {
        logScan(session.id, 'liveness_failed', ctx);
        return { index: i, result: 'liveness_failed' };
      }
      if (a.band === 'auto') return { index: i, ...applyMatch(session, a.studentId, a.sim, { mode, method: 'group_face', at, ctx }) };
      if (a.band === 'review') return { index: i, result: 'confirm', mode, student: named(a.studentId), similarity: r3(a.sim) };
      logScan(session.id, 'not_recognized', ctx);
      return { index: i, result: 'not_recognized' };
    });
    res.json({
      results,
      summary: {
        faces: faces.length,
        marked: results.filter((r) => r.result === 'marked' || r.result === 'checked_out').length,
        confirm: results.filter((r) => r.result === 'confirm').length,
        unknown: results.filter((r) => ['not_recognized', 'liveness_failed'].includes(r.result)).length,
      },
    });
  });

  /** Coach confirms or rejects a borderline match, or accepts a guest from another batch. */
  sessionsRouter.post('/:id/face-confirm', requireFeature('face'), requireRole('coach', 'admin'), requirePerm('sessions.record'), (req, res) => {
    const { studentId, accept, similarity, guest, mode = 'in', group, capturedAt } = req.body ?? {};
    const { session, at } = loadSession(req.user, req.params.id, capturedAt);
    const deviceId = touchDevice(req.body?.deviceId, req.user);
    const ctx = { deviceId, userId: req.user.id, studentId: Number(studentId), similarity: Number(similarity) || null, mode };
    const student = db.prepare('SELECT id, batch_id FROM students WHERE id = ?').get(Number(studentId));
    if (!student) throw new HttpError(404, 'Student not found');
    if (student.batch_id !== session.batch_id && !guest) throw new HttpError(400, 'This player is not in the batch');
    if (guest && sessionBranch(session) && db.prepare('SELECT branch_id FROM batches WHERE id = ?').get(student.batch_id)?.branch_id !== sessionBranch(session))
      throw new HttpError(400, 'Guests must belong to this branch');

    if (!accept) {
      logScan(session.id, 'rejected', ctx);
      return res.json({ result: 'rejected' });
    }
    if (mode === 'out') {
      const out = recordCheckOut(session, student.id, at);
      logScan(session.id, out.error ? 'duplicate' : 'confirmed', ctx);
      return res.json({ result: out.error ?? 'checked_out', minutes: out.minutes ?? null, student: named(student.id) });
    }
    const method = guest ? 'face_guest' : group ? 'group_face' : 'face';
    const status = tx(() => recordCheckIn(session, student.id, { method, confidence: ctx.similarity, deviceId, userId: req.user.id, at }));
    logScan(session.id, status ? 'confirmed' : 'duplicate', ctx);
    if (guest && status) audit(req.user.id, 'attendance', session.id, 'guest_checkin', null, { studentId: student.id }, req.ip);
    res.json({ result: status ? 'marked' : 'duplicate', status, student: named(student.id) });
  });

  /** Manual check-out from the roster (FR-L15). */
  sessionsRouter.post('/:id/checkout', requireRole('coach', 'admin'), requirePerm('sessions.record'), (req, res) => {
    const { session } = loadSession(req.user, req.params.id);
    const ids = (Array.isArray(req.body?.studentIds) ? req.body.studentIds : [req.body?.studentId]).map(Number).filter(Boolean);
    if (!ids.length) throw new HttpError(400, 'studentIds is required');
    const out = tx(() => ids.map((id) => ({ studentId: id, ...recordCheckOut(session, id, new Date()) })));
    res.json({ results: out, checkedOut: out.filter((o) => !o.error).length });
  });
}


/** Parents are told when the academy deletes a template on its own (retention job, admin action). */
export function notifyTemplateDeleted(studentId, reason) {
  const parents = db.prepare('SELECT parent_user_id AS id FROM parent_students WHERE student_id = ?').all(studentId).map((r) => r.id);
  notify(parents, 'biometric', `The face template for ${studentName(studentId)} was deleted (${reason}). Attendance will be marked manually.`);
}

export default router;
