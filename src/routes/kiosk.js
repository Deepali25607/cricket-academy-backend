import { Router } from 'express';
import crypto from 'node:crypto';
import { db, tx, nowIso, audit, currentTenant } from '../db.js';
import { tenantBySlug, inTenant, tenantHasFeature } from '../tenants.js';
import { getConfig } from '../config.js';
import { recordCheckIn, recordCheckOut } from '../attendance.js';
import { decide, isEmbedding } from '../face/core.js';
import { bestMatch, loadCandidates, logScan, studentName, touchTemplate } from '../face/match.js';
import { HttpError, today } from '../util.js';
import { requirePerm } from '../permissions.js';

/**
 * Kiosk mode (FR-L10): an unattended tablet at the academy gate where players check themselves in
 * and out. It authenticates with a pairing token (stored hashed), not a user account, and can only
 * auto-mark confident matches; anything borderline is sent to a coach.
 */
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const OPEN_BEFORE_MIN = 30;
const OPEN_AFTER_MIN = 60;

/* ---------- admin: pair / list / revoke (authenticated) ---------- */

export const kioskAdmin = Router();

kioskAdmin.get('/', requirePerm('branches.manage'), (_req, res) => {
  const kiosks = db
    .prepare(
      `SELECT k.id, k.label, k.branch_id, br.name AS branch_name, k.created_at, k.last_seen, k.revoked_at,
         (SELECT COUNT(*) FROM face_scan_log l WHERE l.kiosk_id = k.id AND l.created_at > ?) AS scans_today
       FROM kiosks k LEFT JOIN branches br ON br.id = k.branch_id ORDER BY k.revoked_at IS NOT NULL, k.id DESC`
    )
    .all(`${today()}T00:00:00`);
  res.json({ kiosks });
});

kioskAdmin.post('/', requirePerm('branches.manage'), (req, res) => {
  const label = req.body?.label?.trim();
  const branchId = req.body?.branchId ? Number(req.body.branchId) : null;
  if (!label) throw new HttpError(400, 'Give the kiosk a name, e.g. “Main gate tablet”');
  if (branchId && !db.prepare('SELECT 1 FROM branches WHERE id = ? AND active = 1').get(branchId)) throw new HttpError(400, 'Unknown branch');
  if (!branchId && db.prepare('SELECT 1 FROM branches WHERE active = 1').get()) throw new HttpError(400, 'Choose the branch this kiosk stands in');
  // The academy is part of the code so the tablet needs nothing else to find it.
  const t = currentTenant();
  const token = `ck_${t ? `${t.slug}.` : ''}${crypto.randomBytes(24).toString('base64url')}`;
  const id = Number(
    db
      .prepare('INSERT INTO kiosks (label, branch_id, token_hash, created_by, created_at) VALUES (?,?,?,?,?)')
      .run(label.slice(0, 60), branchId, hashToken(token), req.user.id, nowIso()).lastInsertRowid
  );
  audit(req.user.id, 'kiosk', id, 'pair', null, { label, branchId }, req.ip);
  // The token is shown once; only its hash is kept.
  res.status(201).json({ id, token });
});

kioskAdmin.delete('/:id', requirePerm('branches.manage'), (req, res) => {
  const r = db.prepare('UPDATE kiosks SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowIso(), Number(req.params.id));
  if (!r.changes) throw new HttpError(404, 'Kiosk not found');
  audit(req.user.id, 'kiosk', Number(req.params.id), 'revoke', null, null, req.ip);
  res.json({ ok: true });
});

/* ---------- the kiosk itself (token auth, mounted before requireAuth) ---------- */

export const kioskPublic = Router();

const hits = new Map();
function rateLimit(kioskId) {
  kioskId = `${currentTenant()?.id ?? 0}:${kioskId}`;
  const now = Date.now();
  const recent = (hits.get(kioskId) ?? []).filter((t) => now - t < 60000);
  if (recent.length >= 40) throw new HttpError(429, 'Too many scans. Wait a moment.');
  recent.push(now);
  hits.set(kioskId, recent);
}

/** Pairing codes look like ck_<academy>.<secret>; single-academy installs use ck_<secret>. */
const academyOfToken = (token) => {
  const m = /^ck_([a-z0-9-]+)\./i.exec(String(token ?? ''));
  return m ? tenantBySlug(m[1]) : null;
};

kioskPublic.use((req, _res, next) => {
  const token = req.get('x-kiosk-token');
  const notPaired = new HttpError(401, 'This kiosk is not paired. Ask an admin for a pairing code.');
  const tenant = academyOfToken(token);
  const check = () => {
    const k = token && db.prepare('SELECT * FROM kiosks WHERE token_hash = ? AND revoked_at IS NULL').get(hashToken(token));
    if (!k) return next(notPaired);
    if (tenant && !tenant.access().usable) return next(new HttpError(402, 'This academy’s subscription is not active. Ask an admin.', 'subscription_inactive'));
    if (!tenantHasFeature('kiosk')) return next(new HttpError(403, 'The gate kiosk is not included in this academy’s plan.', 'plan_feature'));
    db.prepare('UPDATE kiosks SET last_seen = ? WHERE id = ?').run(nowIso(), k.id);
    req.kiosk = k;
    req.tenant = tenant;
    next();
  };
  if (tenant) return inTenant(tenant, check);
  if (/^ck_[a-z0-9-]+\./i.test(String(token ?? ''))) return next(notPaired); // an academy that no longer exists
  try {
    return check();
  } catch {
    return next(notPaired); // no academy selected (multi-academy server, old-style code)
  }
});

const minutes = (hhmm) => {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return h * 60 + m;
};

/** Today's sessions at the kiosk's branch, with whether check-in is open right now. */
function todaysSessions(kiosk) {
  const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
  return db
    .prepare(
      `SELECT s.id, s.batch_id, s.date, s.start_time, s.end_time, b.name AS batch_name FROM sessions s JOIN batches b ON b.id = s.batch_id
       WHERE s.date = ? ${kiosk.branch_id ? 'AND b.branch_id = ?' : ''} ORDER BY s.start_time`
    )
    .all(today(), ...(kiosk.branch_id ? [kiosk.branch_id] : []))
    .map((s) => ({
      ...s,
      open: nowMin >= minutes(s.start_time) - OPEN_BEFORE_MIN && nowMin <= minutes(s.end_time || '23:59') + OPEN_AFTER_MIN,
    }));
}

kioskPublic.get('/me', (req, res) => {
  const cfg = getConfig();
  const branch = req.kiosk.branch_id ? db.prepare('SELECT name FROM branches WHERE id = ?').get(req.kiosk.branch_id)?.name : null;
  res.json({
    kiosk: { id: req.kiosk.id, label: req.kiosk.label, branch },
    academyName: cfg.academyName,
    faceEnabled: cfg.face.enabled,
    sessions: todaysSessions(req.kiosk).map(({ batch_id, ...s }) => s),
  });
});

kioskPublic.post('/scan', (req, res) => {
  const cfg = getConfig().face;
  if (!cfg.enabled) throw new HttpError(400, 'Face check-in is turned off');
  rateLimit(req.kiosk.id);
  const { embedding, liveness, modelVersion, mode = 'in' } = req.body ?? {};
  if (!['in', 'out'].includes(mode)) throw new HttpError(400, 'mode must be in or out');
  if (!isEmbedding(embedding) || typeof modelVersion !== 'string') throw new HttpError(400, 'Invalid face data');
  const sessions = todaysSessions(req.kiosk).filter((s) => s.open);
  const ctx = { deviceId: `kiosk-${req.kiosk.id}`, kioskId: req.kiosk.id, mode };
  const first = (id) => studentName(id)?.split(' ')[0];

  if (!sessions.length) return res.json({ result: 'no_session', message: 'No session is open right now.' });
  // Unattended, so a stricter liveness bar than a coach-held phone.
  if (!(Number(liveness) >= Math.max(cfg.minLiveness, cfg.kioskMinLiveness))) {
    logScan(sessions[0].id, 'liveness_failed', ctx);
    return res.json({ result: 'liveness_failed', message: 'Look straight at the camera and hold still.' });
  }

  const candidates = loadCandidates(modelVersion, req.kiosk.branch_id);
  const { best } = bestMatch(embedding, candidates, [...new Set(candidates.map((c) => c.batchId))]);
  const band = best ? decide(best.sim, cfg) : 'none';
  const similarity = best ? Math.round(best.sim * 1000) / 1000 : null;
  const session = best && sessions.find((s) => s.batch_id === best.batchId);
  const logTo = session?.id ?? sessions[0].id;

  if (band !== 'auto') {
    // Never show a borderline guess on a public screen: a coach confirms instead.
    logScan(logTo, 'not_recognized', { ...ctx, similarity });
    return res.json({ result: band === 'review' ? 'see_coach' : 'not_recognized', message: 'Please check in with your coach.' });
  }
  if (!session) {
    logScan(logTo, 'other_batch', { ...ctx, studentId: best.id, similarity });
    return res.json({ result: 'no_session', name: first(best.id), message: 'Your batch has no session open right now.' });
  }

  if (mode === 'out') {
    const out = tx(() => recordCheckOut(session, best.id));
    logScan(session.id, out.error ? 'duplicate' : 'auto', { ...ctx, studentId: best.id, similarity });
    return res.json({ result: out.error ?? 'checked_out', name: first(best.id), minutes: out.minutes ?? null });
  }
  const status = tx(() => recordCheckIn(session, best.id, { method: 'kiosk', confidence: best.sim, deviceId: ctx.deviceId, userId: null }));
  if (!status) {
    logScan(session.id, 'duplicate', { ...ctx, studentId: best.id, similarity });
    return res.json({ result: 'duplicate', name: first(best.id), batch: session.batch_name });
  }
  touchTemplate(best.id, nowIso());
  logScan(session.id, 'auto', { ...ctx, studentId: best.id, similarity });
  res.json({ result: 'marked', status, name: first(best.id), batch: session.batch_name });
});
