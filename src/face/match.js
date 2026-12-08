import { db } from '../db.js';
import { cosine, decide, decryptTemplate } from './core.js';

/**
 * Face matching shared by coach scans, group scans and kiosks (FR-L09, FR-L10, FR-L12).
 * Templates are decrypted in memory for the duration of one request only.
 */

/** Active, enrolled students of one branch (all branches when branchId is null). */
export function loadCandidates(modelVersion, branchId) {
  return db
    .prepare(
      `SELECT ft.student_id, ft.ciphertext, st.batch_id FROM face_templates ft
       JOIN students st ON st.id = ft.student_id JOIN users u ON u.id = st.user_id
       LEFT JOIN batches b ON b.id = st.batch_id
       WHERE ft.model_version = ? AND u.status = 'active' ${branchId ? 'AND b.branch_id = ?' : ''}`
    )
    .all(modelVersion, ...(branchId ? [branchId] : []))
    .map((t) => ({ studentId: t.student_id, batchId: t.batch_id, vec: decryptTemplate(t.ciphertext) }));
}

/** Best candidate inside the allowed batches, and the best outside them (a possible guest). */
export function bestMatch(embedding, candidates, batchIds, exclude = new Set()) {
  let best = null;
  let other = null;
  for (const c of candidates) {
    if (exclude.has(c.studentId)) continue;
    const sim = cosine(embedding, c.vec);
    if (batchIds.includes(c.batchId)) {
      if (!best || sim > best.sim) best = { id: c.studentId, batchId: c.batchId, sim };
    } else if (!other || sim > other.sim) other = { id: c.studentId, batchId: c.batchId, sim };
  }
  return { best, other };
}

/**
 * Group scan (FR-L09): several faces in one frame. Each student can be matched to at most one
 * face, so pairs are assigned greedily from the highest similarity down.
 * Returns one entry per probe: { index, studentId, batchId, sim, band } (studentId null = no match).
 */
export function assignFaces(probes, candidates, batchIds, cfg) {
  const pairs = [];
  probes.forEach((p, index) => {
    for (const c of candidates) {
      if (!batchIds.includes(c.batchId)) continue;
      const sim = cosine(p, c.vec);
      if (sim >= cfg.reviewMatch) pairs.push({ index, studentId: c.studentId, batchId: c.batchId, sim });
    }
  });
  pairs.sort((a, b) => b.sim - a.sim);
  const usedFace = new Set();
  const usedStudent = new Set();
  const out = probes.map((_, index) => ({ index, studentId: null, batchId: null, sim: null, band: 'none' }));
  for (const p of pairs) {
    if (usedFace.has(p.index) || usedStudent.has(p.studentId)) continue;
    usedFace.add(p.index);
    usedStudent.add(p.studentId);
    out[p.index] = { ...p, band: decide(p.sim, cfg) };
  }
  return out;
}

export const studentName = (id) =>
  db.prepare('SELECT u.name FROM students s JOIN users u ON u.id = s.user_id WHERE s.id = ?').get(id)?.name;

export const touchTemplate = (studentId, at) =>
  db.prepare('UPDATE face_templates SET last_matched_at = ? WHERE student_id = ?').run(at, studentId);

export function logScan(sessionId, outcome, { studentId, similarity, deviceId, userId, mode = 'in', kioskId } = {}) {
  db.prepare(
    `INSERT INTO face_scan_log (session_id, outcome, student_id, similarity, device_id, user_id, created_at, mode, kiosk_id)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(sessionId, outcome, studentId ?? null, similarity ?? null, deviceId ?? null, userId ?? null, new Date().toISOString(), mode, kioskId ?? null);
}

/** Branch of a session's batch (null when the batch has no branch). */
export const sessionBranch = (session) =>
  db.prepare('SELECT branch_id FROM batches WHERE id = ?').get(session.batch_id)?.branch_id ?? null;
