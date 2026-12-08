import { Router } from 'express';
import { db, audit, currentTenant } from '../db.js';
import { pdb } from '../platform/store.js';
import { getConfig, saveConfig } from '../config.js';
import { HttpError } from '../util.js';
import { requirePerm } from '../permissions.js';
import { usage } from '../tenants.js';
import { FEATURES, LIMITS, listPlans } from '../platform/plans.js';
import { history } from '../platform/subscriptions.js';
import { platformSettings } from '../platform/store.js';

const router = Router();

/* ---------- Notifications (Module J) ---------- */

router.get('/notifications', (req, res) => {
  const items = db
    .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50')
    .all(req.user.id);
  const unread = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0').get(req.user.id).n;
  res.json({ notifications: items, unread });
});

router.post('/notifications/read', (req, res) => {
  db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

/* ---------- Configuration (Module K) ---------- */

router.get('/config', requirePerm('settings.view'), (_req, res) => {
  res.json({ config: getConfig() });
});

const num = (v, min, max, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${name} must be between ${min} and ${max}`);
  return n;
};

function validateWeights(obj, keys, name) {
  const out = {};
  for (const k of keys) out[k] = num(obj?.[k], 0, 100, `${name}.${k}`);
  const total = Object.values(out).reduce((a, b) => a + b, 0);
  if (Math.round(total) !== 100) throw new HttpError(400, `${name} must add up to 100 (currently ${total})`);
  return out;
}

router.put('/config', requirePerm('settings.manage'), (req, res) => {
  const before = getConfig();
  const b = req.body ?? {};
  const cfg = structuredClone(before);
  if (b.academyName != null) cfg.academyName = String(b.academyName).trim().slice(0, 80) || before.academyName;
  if (b.windowDays != null) cfg.windowDays = num(b.windowDays, 7, 180, 'windowDays');
  if (b.formalWeight != null) cfg.formalWeight = num(b.formalWeight, 1, 5, 'formalWeight');
  if (b.minSessionsForRanking != null) cfg.minSessionsForRanking = num(b.minSessionsForRanking, 1, 50, 'minSessionsForRanking');
  if (b.editLockHours != null) cfg.editLockHours = num(b.editLockHours, 1, 720, 'editLockHours');
  if (b.attendanceLockHours != null) cfg.attendanceLockHours = num(b.attendanceLockHours, 1, 720, 'attendanceLockHours');
  if (b.improvementThreshold != null) cfg.improvementThreshold = num(b.improvementThreshold, 1, 50, 'improvementThreshold');
  if (b.rankingVisibility != null) {
    if (!['hidden', 'own', 'top10', 'full'].includes(b.rankingVisibility)) throw new HttpError(400, 'Invalid rankingVisibility');
    cfg.rankingVisibility = b.rankingVisibility;
  }
  if (b.allowStudentUploads != null) cfg.allowStudentUploads = Boolean(b.allowStudentUploads);
  if (b.roleWeights) {
    for (const role of Object.keys(before.roleWeights)) {
      if (b.roleWeights[role]) cfg.roleWeights[role] = validateWeights(b.roleWeights[role], ['batting', 'bowling', 'fielding', 'discipline'], `roleWeights.${role}`);
    }
  }
  if (b.disciplineWeights)
    cfg.disciplineWeights = validateWeights(b.disciplineWeights, ['attendance', 'punctuality', 'attitude', 'drills'], 'disciplineWeights');
  if (b.needsAttention) {
    cfg.needsAttention = {
      overallBelow: num(b.needsAttention.overallBelow ?? before.needsAttention.overallBelow, 0, 100, 'overallBelow'),
      declineAbove: num(b.needsAttention.declineAbove ?? before.needsAttention.declineAbove, 0, 100, 'declineAbove'),
      attendanceBelow: num(b.needsAttention.attendanceBelow ?? before.needsAttention.attendanceBelow, 0, 100, 'attendanceBelow'),
    };
  }
  if (b.lateGraceMinutes != null) cfg.lateGraceMinutes = num(b.lateGraceMinutes, 0, 120, 'lateGraceMinutes');
  if (b.absenceAlert) {
    cfg.absenceAlert = {
      consecutive: num(b.absenceAlert.consecutive ?? before.absenceAlert.consecutive, 1, 20, 'absenceAlert.consecutive'),
      belowPct: num(b.absenceAlert.belowPct ?? before.absenceAlert.belowPct, 0, 100, 'absenceAlert.belowPct'),
    };
  }
  if (b.face) {
    const f = { ...before.face, ...b.face };
    cfg.face = {
      enabled: Boolean(f.enabled),
      autoMatch: num(f.autoMatch, 0.3, 0.99, 'face.autoMatch'),
      reviewMatch: num(f.reviewMatch, 0.2, 0.99, 'face.reviewMatch'),
      minLiveness: num(f.minLiveness, 0, 1, 'face.minLiveness'),
      inactivityDeleteDays: num(f.inactivityDeleteDays, 7, 730, 'face.inactivityDeleteDays'),
      kioskMinLiveness: num(f.kioskMinLiveness, 0, 1, 'face.kioskMinLiveness'),
      offlineMaxHours: num(f.offlineMaxHours, 1, 72, 'face.offlineMaxHours'),
      maxGroupFaces: num(f.maxGroupFaces, 2, 12, 'face.maxGroupFaces'),
    };
    if (cfg.face.reviewMatch >= cfg.face.autoMatch) throw new HttpError(400, 'The review threshold must be lower than the auto-match threshold');
  }
  if (b.calibration) {
    const c = { ...before.calibration, ...b.calibration };
    cfg.calibration = {
      windowDays: num(c.windowDays, 14, 365, 'calibration.windowDays'),
      flagPoints: num(c.flagPoints, 1, 30, 'calibration.flagPoints'),
      minEvaluations: num(c.minEvaluations, 5, 500, 'calibration.minEvaluations'),
    };
  }
  if (b.editUnlockHours != null) cfg.editUnlockHours = num(b.editUnlockHours, 1, 168, 'editUnlockHours');
  if (b.auth) {
    const a = { ...before.auth, ...b.auth };
    cfg.auth = { otpLogin: Boolean(a.otpLogin), otpMinutes: num(a.otpMinutes, 2, 15, 'auth.otpMinutes'), requireAdminMfa: Boolean(a.requireAdminMfa), socialLogin: Boolean(a.socialLogin) };
    if (cfg.auth.requireAdminMfa && !before.auth.requireAdminMfa && !db.prepare('SELECT mfa_enabled_at FROM users WHERE id = ?').get(req.user.id)?.mfa_enabled_at)
      throw new HttpError(400, 'Turn on two-step sign-in for your own account before requiring it for admins');
  }
  if (b.messaging) {
    const m = { ...before.messaging, ...b.messaging };
    const words = Array.isArray(m.blockedWords) ? m.blockedWords : String(m.blockedWords ?? '').split(',');
    cfg.messaging = {
      enabled: Boolean(m.enabled),
      holdContactDetails: Boolean(m.holdContactDetails),
      blockedWords: [...new Set(words.map((w) => String(w).trim().toLowerCase()).filter(Boolean))].slice(0, 100),
    };
  }
  if (b.backup) {
    const k = { ...before.backup, ...b.backup };
    cfg.backup = { hour: num(k.hour, 0, 23, 'backup.hour'), keep: num(k.keep, 3, 90, 'backup.keep') };
  }
  if (b.notifications) {
    const n = { ...before.notifications, ...b.notifications };
    cfg.notifications = {
      email: Boolean(n.email),
      sms: Boolean(n.sms),
      whatsapp: Boolean(n.whatsapp),
      push: Boolean(n.push),
      monthlyReportDay: num(n.monthlyReportDay, 1, 28, 'notifications.monthlyReportDay'),
      evaluationReminderHour: num(n.evaluationReminderHour, 0, 23, 'notifications.evaluationReminderHour'),
    };
  }
  saveConfig(cfg);
  // The academy's name in the platform console follows its own setting.
  const t = currentTenant();
  if (t && cfg.academyName !== before.academyName) {
    pdb.prepare('UPDATE organizations SET name = ?, updated_at = ? WHERE id = ?').run(cfg.academyName, new Date().toISOString(), t.id);
    t.name = cfg.academyName;
  }
  // Scores are computed from raw evaluations at read time, so new weights apply immediately (§8.8).
  audit(req.user.id, 'config', null, 'update', before, cfg, req.ip);
  res.json({ config: cfg });
});

/* ---------- Audit log (FR-K06) ---------- */

router.get('/audit', requirePerm('audit.view'), (req, res) => {
  const entity = req.query.entity;
  const rows = db
    .prepare(
      `SELECT a.*, u.name AS user_name, u.role AS user_role FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
       ${entity ? 'WHERE a.entity = ?' : ''} ORDER BY a.id DESC LIMIT 200`
    )
    .all(...(entity ? [entity] : []));
  res.json({ entries: rows });
});

/* ---------- This academy's subscription (read-only; the platform owner changes it) ---------- */

router.get('/subscription', requirePerm('settings.manage', 'roles.manage', 'backups.manage'), (_req, res) => {
  const t = currentTenant();
  if (!t) throw new HttpError(404, 'No subscription in this setup');
  const { storedStatus: _s, ...access } = t.access();
  res.json({
    subscription: access,
    usage: usage(),
    features: FEATURES,
    limits: LIMITS,
    // What the academy could move to; the platform owner makes the change.
    plans: listPlans({ activeOnly: true }).map((p) => ({ id: p.id, name: p.name, description: p.description, price: p.price, currency: p.currency, billingMonths: p.billing_months, features: p.features, limits: p.limits })),
    history: history(t.id).map((e) => ({ type: e.type, from: e.from_plan, to: e.to_plan, periodEnd: e.period_end, at: e.created_at })),
    supportEmail: platformSettings().supportEmail,
  });
});

export default router;
