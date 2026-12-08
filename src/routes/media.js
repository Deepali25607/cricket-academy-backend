import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, nowIso, audit } from '../db.js';
import { requireAuth, academyGate, signMedia, verifyMedia } from '../auth.js';
import { rebind, requireFeature, assertWithinLimit } from '../tenants.js';
import { assertStudentAccess, coachBatchIds } from '../access.js';
import { getConfig } from '../config.js';
import { HttpError } from '../util.js';
import { notify } from '../notify.js';
import { can } from '../permissions.js';

export const UPLOAD_DIR = path.join(import.meta.dirname, '..', '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const MAX_BYTES = 200 * 1024 * 1024; // NFR-08

/** Only real video containers are stored; the extension is chosen by us, never taken as-is from the client. */
const VIDEO_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.3gp': 'video/3gpp', '.mkv': 'video/x-matroska' };
const videoExt = (name) => {
  const ext = path.extname(String(name ?? '')).toLowerCase();
  return VIDEO_TYPES[ext] ? ext : null;
};

/** A stored file name must be a plain name inside uploads/ (restored backups could hold anything). */
export const safeMediaName = (name) => typeof name === 'string' && name.length > 0 && path.basename(name) === name && !name.startsWith('.');

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${videoExt(file.originalname)}`),
  }),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) =>
    file.mimetype.startsWith('video/') && videoExt(file.originalname)
      ? cb(null, true)
      : cb(new HttpError(400, 'Only video files (MP4, MOV, WebM, 3GP, MKV) can be uploaded')),
});

/** Public router: serves media only with a valid, unexpired signature (NFR-03). */
export const mediaRouter = Router();
mediaRouter.get('/:file', (req, res) => {
  const file = path.basename(req.params.file);
  if (!verifyMedia(file, req.query.exp, req.query.sig)) throw new HttpError(403, 'This link has expired');
  // Never let a stored file be interpreted as a page on our origin.
  res.sendFile(path.join(UPLOAD_DIR, file), {
    headers: {
      'Cache-Control': 'private, max-age=600',
      'Content-Type': VIDEO_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
});

/** API router for uploads and deletes (FR-C03). */
export const videoRouter = Router();
videoRouter.use(requireAuth, academyGate);

function assertCanManage(user, studentId) {
  const student = db.prepare('SELECT id, batch_id FROM students WHERE id = ?').get(Number(studentId));
  if (!student) throw new HttpError(404, 'Student not found');
  if (user.role === 'admin' && can(user, 'videos.upload')) return student;
  if (user.role === 'coach' && can(user, 'videos.upload') && coachBatchIds(user.coachId).includes(student.batch_id)) return student;
  if (user.role === 'student' && user.studentId === student.id && getConfig().allowStudentUploads) return student;
  throw new HttpError(403, 'You cannot upload videos for this student');
}

videoRouter.post('/', requireFeature('video'), upload.single('video'), rebind, (req, res) => {
  const cleanup = () => req.file && fs.rm(req.file.path, () => {});
  try {
    if (!req.file) throw new HttpError(400, 'Attach a video file');
    assertWithinLimit('storageGb', req.file.size / 1024 ** 3);
    const { studentId, sessionId, discipline } = req.body ?? {};
    assertCanManage(req.user, studentId);
    if (discipline && !['batting', 'bowling', 'fielding'].includes(discipline)) throw new HttpError(400, 'Invalid discipline');
    const id = Number(
      db
        .prepare(
          'INSERT INTO videos (student_id, session_id, discipline, filename, original_name, mime, size, uploaded_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
        )
        .run(Number(studentId), sessionId ? Number(sessionId) : null, discipline || null, req.file.filename, req.file.originalname, req.file.mimetype, req.file.size, req.user.id, nowIso())
        .lastInsertRowid
    );
    res.status(201).json({ id, url: signMedia(req.file.filename) });
  } catch (err) {
    cleanup();
    throw err;
  }
});

videoRouter.get('/:id/url', (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(Number(req.params.id));
  if (!v) throw new HttpError(404, 'Video not found');
  assertStudentAccess(req.user, v.student_id);
  res.json({ url: signMedia(v.filename) });
});

videoRouter.delete('/:id', (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(Number(req.params.id));
  if (!v) throw new HttpError(404, 'Video not found');
  if (req.user.role !== 'admin') assertCanManage(req.user, v.student_id);
  db.prepare('DELETE FROM videos WHERE id = ?').run(v.id);
  if (safeMediaName(v.filename)) fs.rm(path.join(UPLOAD_DIR, v.filename), () => {});
  audit(req.user.id, 'video', v.id, 'delete', { original_name: v.original_name, student_id: v.student_id }, null, req.ip);
  res.json({ ok: true });
});

/* ---------- Video annotations (FR-C07, FR-F03) ---------- */

const KINDS = ['note', 'good', 'fix'];

function loadVideo(user, id) {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(Number(id));
  if (!v) throw new HttpError(404, 'Video not found');
  assertStudentAccess(user, v.student_id);
  return v;
}

/** Coaches of the player's batch and admins annotate; everyone who can see the video reads. */
function canAnnotate(user, v) {
  if (['admin'].includes(user.role)) return true;
  if (user.role !== 'coach') return false;
  const batch = db.prepare('SELECT batch_id FROM students WHERE id = ?').get(v.student_id)?.batch_id;
  return coachBatchIds(user.coachId).includes(batch);
}

/** Freehand strokes in 0–1 frame coordinates: [{ c: '#rrggbb', p: [[x, y], …] }]. */
function cleanDrawing(drawing) {
  if (drawing == null) return null;
  if (!Array.isArray(drawing) || drawing.length > 30) throw new HttpError(400, 'Invalid drawing');
  const strokes = drawing.map((s) => {
    if (!Array.isArray(s?.p) || s.p.length < 2 || s.p.length > 600) throw new HttpError(400, 'Invalid drawing');
    const color = /^#[0-9a-f]{6}$/i.test(s.c ?? '') ? s.c : '#c8ff2e';
    const pts = s.p.map((pt) => {
      const [x, y] = Array.isArray(pt) ? pt.map(Number) : [];
      if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw new HttpError(400, 'Invalid drawing');
      return [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
    });
    return { c: color, p: pts };
  });
  return strokes.length ? JSON.stringify(strokes) : null;
}

videoRouter.get('/:id/annotations', (req, res) => {
  const v = loadVideo(req.user, req.params.id);
  const annotations = db
    .prepare(
      `SELECT a.id, a.t, a.kind, a.text, a.drawing, a.created_at, a.author_id, u.name AS author_name
       FROM video_annotations a JOIN users u ON u.id = a.author_id WHERE a.video_id = ? ORDER BY a.t, a.id`
    )
    .all(v.id)
    .map((a) => ({ ...a, drawing: a.drawing ? JSON.parse(a.drawing) : null, mine: a.author_id === req.user.id }));
  res.json({ annotations, canAnnotate: canAnnotate(req.user, v) });
});

videoRouter.post('/:id/annotations', (req, res) => {
  const v = loadVideo(req.user, req.params.id);
  if (!canAnnotate(req.user, v)) throw new HttpError(403, 'Only the player’s coach can annotate this video');
  const { t, kind = 'note', text, drawing } = req.body ?? {};
  const time = Number(t);
  if (!(time >= 0 && time < 6 * 3600)) throw new HttpError(400, 'Invalid timestamp');
  if (!KINDS.includes(kind)) throw new HttpError(400, 'kind must be note, good or fix');
  if (!text?.toString().trim()) throw new HttpError(400, 'Write a short note');
  const id = Number(
    db
      .prepare('INSERT INTO video_annotations (video_id, author_id, t, kind, text, drawing, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(v.id, req.user.id, Math.round(time * 100) / 100, kind, text.toString().trim().slice(0, 500), cleanDrawing(drawing), nowIso()).lastInsertRowid
  );
  // One notification per coach review burst, not one per note.
  const recent = db
    .prepare('SELECT COUNT(*) AS n FROM video_annotations WHERE video_id = ? AND author_id = ? AND created_at > ? AND id <> ?')
    .get(v.id, req.user.id, new Date(Date.now() - 30 * 60000).toISOString(), id).n;
  if (!recent) {
    const name = db.prepare('SELECT u.name FROM students s JOIN users u ON u.id = s.user_id WHERE s.id = ?').get(v.student_id)?.name ?? '';
    const userIds = [
      db.prepare('SELECT user_id FROM students WHERE id = ?').get(v.student_id)?.user_id,
      ...db.prepare('SELECT parent_user_id AS id FROM parent_students WHERE student_id = ?').all(v.student_id).map((r) => r.id),
    ].filter(Boolean);
    notify(userIds, 'feedback', `🎬 ${req.user.name} added notes to ${name.split(' ')[0]}'s ${v.discipline ?? 'practice'} video.`);
  }
  res.status(201).json({ id });
});

videoRouter.delete('/:id/annotations/:aid', (req, res) => {
  const v = loadVideo(req.user, req.params.id);
  const a = db.prepare('SELECT * FROM video_annotations WHERE id = ? AND video_id = ?').get(Number(req.params.aid), v.id);
  if (!a) throw new HttpError(404, 'Annotation not found');
  if (a.author_id !== req.user.id && !['admin'].includes(req.user.role)) throw new HttpError(403, 'You can only delete your own notes');
  db.prepare('DELETE FROM video_annotations WHERE id = ?').run(a.id);
  res.json({ ok: true });
});
