import { db } from './db.js';
import { HttpError } from './util.js';

/**
 * Data-level access scoping (FR-A03, FR-G06, NFR-02).
 * Returns null when the user may see every student, otherwise the list of visible student ids.
 */
export function visibleStudentIds(user) {
  if (user.branchId) return branchStudentIds(user.branchId);
  switch (user.role) {
    case 'student':
      return user.studentId ? [user.studentId] : [];
    case 'parent':
      return db
        .prepare('SELECT student_id AS id FROM parent_students WHERE parent_user_id = ?')
        .all(user.id)
        .map((r) => r.id);
    case 'coach':
      // The Head Coach reviews every coach's work (FR-D10), so can read every player's profile.
      if (user.isHeadCoach) return null;
      return db
        .prepare(
          `SELECT DISTINCT s.id FROM students s
           JOIN batch_coaches bc ON bc.batch_id = s.batch_id
           WHERE bc.coach_id = ?`
        )
        .all(user.coachId ?? -1)
        .map((r) => r.id);
    default:
      return null;
  }
}

export function canSeeStudent(user, studentId) {
  const ids = visibleStudentIds(user);
  return ids === null || ids.includes(Number(studentId));
}

/** 404 rather than 403 so other students' ids cannot be probed. */
export function assertStudentAccess(user, studentId) {
  if (!canSeeStudent(user, studentId)) throw new HttpError(404, 'Student not found');
}

export function coachBatchIds(coachId) {
  return db
    .prepare('SELECT batch_id AS id FROM batch_coaches WHERE coach_id = ?')
    .all(coachId ?? -1)
    .map((r) => r.id);
}

/** Batches whose sessions the user may see. null = all. */
export function visibleBatchIds(user) {
  if (user.branchId) return branchBatchList(user.branchId);
  if (user.role === 'coach') return coachBatchIds(user.coachId);
  if (user.role === 'student' || user.role === 'parent') {
    const ids = visibleStudentIds(user);
    if (!ids.length) return [];
    return db
      .prepare(`SELECT DISTINCT batch_id AS id FROM students WHERE id IN (${ids.map(() => '?').join(',')}) AND batch_id IS NOT NULL`)
      .all(...ids)
      .map((r) => r.id);
  }
  return null;
}

export function parentUserIds(studentId) {
  return db
    .prepare('SELECT parent_user_id AS id FROM parent_students WHERE student_id = ?')
    .all(studentId)
    .map((r) => r.id);
}

export function studentUserId(studentId) {
  return db.prepare('SELECT user_id FROM students WHERE id = ?').get(studentId)?.user_id;
}

/** Players in the coach's own batches (the Head Coach's wider read access doesn't widen their work lists). */
export const coachStudentIds = (coachId) =>
  db
    .prepare('SELECT DISTINCT s.id FROM students s JOIN batch_coaches bc ON bc.batch_id = s.batch_id WHERE bc.coach_id = ?')
    .all(coachId ?? -1)
    .map((r) => r.id);

/** Batches of one branch. */
export const branchBatchList = (branchId) =>
  db.prepare('SELECT id FROM batches WHERE branch_id = ?').all(branchId).map((r) => r.id);

function branchStudentIds(branchId) {
  return db
    .prepare('SELECT s.id FROM students s JOIN batches b ON b.id = s.batch_id WHERE b.branch_id = ?')
    .all(branchId)
    .map((r) => r.id);
}

/** A branch-scoped user may only place players in batches of their own branch (no batch is fine). */
export function assertBatchInScope(user, batchId) {
  if (!user.branchId || batchId == null || batchId === '') return;
  if (!branchBatchList(user.branchId).includes(Number(batchId))) throw new HttpError(404, 'Batch not found');
}

/** A branch-scoped user may only change players (and their parents) of their own branch. */
export function assertUserInScope(user, targetUserId) {
  if (!user.branchId) return;
  const own = branchStudentIds(user.branchId);
  const sid = db.prepare('SELECT id FROM students WHERE user_id = ?').get(targetUserId)?.id;
  if (sid != null) {
    if (!own.includes(sid)) throw new HttpError(404, 'User not found');
    return;
  }
  const children = db.prepare('SELECT student_id AS id FROM parent_students WHERE parent_user_id = ?').all(targetUserId).map((r) => r.id);
  if (!children.length || !children.some((c) => own.includes(c))) throw new HttpError(404, 'User not found');
}

/**
 * The branch filter a staff member may use. A branch-scoped Manager is always limited to their branch,
 * and asking for another branch is a 404 like any other record they can't see.
 */
export function effectiveBranchId(user, requested) {
  const want = requested ? Number(requested) : null;
  if (!user.branchId) return want;
  if (want && want !== user.branchId) throw new HttpError(404, 'Branch not found');
  return user.branchId;
}
