import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { db, audit } from '../db.js';
import { verifyPassword } from '../auth.js';
import { requirePerm } from '../permissions.js';
import { rebind } from '../tenants.js';
import { getConfig } from '../config.js';
import { backupDir, listBackups, createBackup, backupPath, backupName, restoreBackup, inspectBackup, pruneBackups } from '../backup.js';
import { HttpError } from '../util.js';

/** Academy backup and restore (FR-K08), for Admins with the Backups permission. */
const router = Router();
router.use(requirePerm('backups.manage'));
const upload = multer({
  storage: multer.diskStorage({
    // Resolved per request: each academy has its own folder.
    destination: (req, _file, cb) => {
      const dir = req.backupDir;
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, _file, cb) => cb(null, backupName('upload')),
  }),
  limits: { fileSize: 500 * 1024 * 1024, files: 1 },
});

/** Restoring replaces every record, so it needs the password again. */
function confirmPassword(req) {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(String(req.body?.password ?? ''), row.password_hash)) throw new HttpError(400, 'Password is incorrect');
}

router.get('/', (_req, res) => {
  const backups = listBackups();
  const last = backups.find((b) => b.kind === 'daily' || b.kind === 'manual');
  res.json({ backups, settings: getConfig().backup, lastBackupAt: last?.created_at ?? null, folder: path.relative(process.cwd(), backupDir()) || backupDir() });
});

router.post('/', (req, res) => {
  const b = createBackup('manual');
  pruneBackups(getConfig().backup.keep);
  audit(req.user.id, 'backup', null, 'create', null, { name: b.name, size: b.size }, req.ip);
  res.status(201).json({ backup: b });
});

router.get('/:name/download', (req, res) => {
  const file = backupPath(req.params.name);
  audit(req.user.id, 'backup', null, 'download', null, { name: req.params.name }, req.ip);
  res.download(file, req.params.name);
});

router.delete('/:name', (req, res) => {
  const file = backupPath(req.params.name);
  fs.rmSync(file, { force: true });
  audit(req.user.id, 'backup', null, 'delete', { name: req.params.name }, null, req.ip);
  res.json({ ok: true });
});

router.post('/:name/restore', (req, res) => {
  confirmPassword(req);
  const file = backupPath(req.params.name);
  res.json(restoreBackup(file, { userId: req.user.id, ip: req.ip, label: req.params.name }));
});

/** Upload a backup file (e.g. from off-site storage). It is checked and kept; restoring is a separate step. */
router.post('/upload', (req, _res, next) => ((req.backupDir = backupDir()), next()), upload.single('file'), rebind, (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose a backup file');
  try {
    const summary = inspectBackup(req.file.path);
    audit(req.user.id, 'backup', null, 'upload', null, { name: req.file.filename, original: req.file.originalname, size: req.file.size }, req.ip);
    res.status(201).json({ backup: listBackups().find((b) => b.name === req.file.filename), summary });
  } catch (err) {
    fs.rmSync(req.file.path, { force: true });
    throw err;
  }
});

export default router;
