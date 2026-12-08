import { Router } from 'express';
import fs from 'node:fs';
import { pdb, pnow, ptx, paudit, platformSettings, savePlatformSetting } from '../platform/store.js';
import { FEATURES, LIMITS, BILLING_MONTHS, listPlans, getPlan, cleanPlan, insertPlan, updatePlan, monthlyPrice } from '../platform/plans.js';
import { accessFor, startSubscription, changePlan, renew, setStatus, history } from '../platform/subscriptions.js';
import { slugify, orgFile } from '../platform/bootstrap.js';
import { getTenantAny, inTenant, usage } from '../tenants.js';
import { db, DATA_DIR } from '../db.js';
import { getConfig, saveConfig } from '../config.js';
import { hashPassword, randomPassword } from '../auth.js';
import { seedAcademy } from '../seed.js';
import { HttpError, today, addDays } from '../util.js';
import path from 'node:path';

/**
 * The software owner's console (Super Admin): academies, subscription plans, subscriptions,
 * monitoring and the platform audit trail. Mounted behind requireAuth + requirePlatformAdmin.
 */
const router = Router();

const EMAIL_RE = /^\S+@\S+\.\S+$/;
const str = (v, max) => String(v ?? '').trim().slice(0, max) || null;

/* ---------- Monitoring ---------- */

/** Live figures from inside one academy's own database. */
function academyStats(t) {
  return inTenant(t, () => {
    const since = addDays(today(), -29);
    const lastActivity = db.prepare('SELECT MAX(created_at) AS at FROM audit_log').get().at;
    const lastLogin = db.prepare('SELECT MAX(last_login) AS at FROM users').get().at;
    return {
      usage: usage(),
      sessions30: db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE date >= ?').get(since).n,
      evaluations30: db.prepare('SELECT COUNT(*) AS n FROM evaluations e JOIN sessions s ON s.id = e.session_id WHERE s.date >= ?').get(since).n,
      parents: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'parent' AND status = 'active'").get().n,
      lastActivity: [lastActivity, lastLogin].filter(Boolean).sort().at(-1) ?? null,
    };
  });
}

function orgRow(row, { stats = true } = {}) {
  const access = accessFor(row.id);
  const out = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    city: row.city,
    status: row.status,
    contact: { name: row.contact_name, email: row.contact_email, phone: row.contact_phone },
    notes: row.notes,
    createdAt: row.created_at,
    subscription: { ...access, storedStatus: undefined, stored: access.storedStatus },
  };
  if (stats) {
    try {
      Object.assign(out, academyStats(getTenantAny(row.id)));
    } catch (err) {
      console.error(`[platform] stats for ${row.slug} failed`, err);
      out.statsError = true;
    }
  }
  // Over a limit after a downgrade: new additions are blocked until they upgrade or clean up.
  out.overLimit = out.usage ? Object.entries(access.limits).filter(([k, max]) => max != null && out.usage[k] > max).map(([k]) => k) : [];
  return out;
}

router.get('/overview', (_req, res) => {
  const orgs = pdb.prepare('SELECT * FROM organizations ORDER BY name').all().map((r) => orgRow(r));
  const live = orgs.filter((o) => o.status === 'active');
  const byStatus = {};
  for (const o of live) byStatus[o.subscription.status] = (byStatus[o.subscription.status] ?? 0) + 1;
  // Monthly recurring revenue from paying academies (not trials, suspended or lapsed).
  const paying = live.filter((o) => ['active', 'grace', 'cancelled'].includes(o.subscription.status) && o.subscription.usable);
  const mrr = paying.reduce((a, o) => a + monthlyPrice(o.subscription.plan.price, o.subscription.plan.billingMonths), 0);
  const plans = listPlans().map((p) => ({ id: p.id, name: p.name, academies: live.filter((o) => o.subscription.plan?.id === p.id).length }));
  const soon = live
    .filter((o) => o.subscription.usable && o.subscription.daysLeft != null && o.subscription.daysLeft <= 14)
    .sort((a, b) => a.subscription.daysLeft - b.subscription.daysLeft)
    .map((o) => ({ id: o.id, name: o.name, plan: o.subscription.plan?.name, status: o.subscription.status, periodEnd: o.subscription.periodEnd, daysLeft: o.subscription.daysLeft }));
  const since = addDays(today(), -29);
  const revenue30 = pdb.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM subscription_events WHERE amount IS NOT NULL AND created_at >= ?').get(`${since}T00:00:00`).n;
  const events = pdb
    .prepare(
      `SELECT e.*, o.name AS org_name, fp.name AS from_plan, tp.name AS to_plan FROM subscription_events e JOIN organizations o ON o.id = e.org_id
       LEFT JOIN plans fp ON fp.id = e.from_plan_id LEFT JOIN plans tp ON tp.id = e.to_plan_id ORDER BY e.id DESC LIMIT 12`
    )
    .all();
  res.json({
    totals: {
      academies: live.length,
      archived: orgs.length - live.length,
      players: live.reduce((a, o) => a + (o.usage?.players ?? 0), 0),
      staff: live.reduce((a, o) => a + (o.usage?.staff ?? 0), 0),
      sessions30: live.reduce((a, o) => a + (o.sessions30 ?? 0), 0),
      mrr,
      revenue30,
      currency: 'INR',
    },
    byStatus,
    plans,
    expiringSoon: soon,
    attention: live.filter((o) => !o.subscription.usable || o.overLimit.length).map((o) => ({ id: o.id, name: o.name, status: o.subscription.status, overLimit: o.overLimit })),
    events,
  });
});

/* ---------- Academies ---------- */

router.get('/orgs', (req, res) => {
  const archived = req.query.archived === '1';
  const rows = pdb.prepare(`SELECT * FROM organizations WHERE status ${archived ? "= 'archived'" : "= 'active'"} ORDER BY name`).all();
  res.json({ orgs: rows.map((r) => orgRow(r)) });
});

function findOrg(id) {
  const row = pdb.prepare('SELECT * FROM organizations WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'Academy not found');
  return row;
}

router.get('/orgs/:id', (req, res) => {
  const row = findOrg(req.params.id);
  const t = getTenantAny(row.id);
  const admins = inTenant(t, () =>
    db
      .prepare("SELECT id, name, email, mobile, status, last_login, custom_role_id IS NULL AS full FROM users WHERE role = 'admin' ORDER BY status, name")
      .all()
      .map((a) => ({ ...a, full: Boolean(a.full) }))
  );
  res.json({ org: orgRow(row), admins, history: history(row.id) });
});

/** Create an academy with its own database, the first Admin and a plan (trial or paid). */
router.post('/orgs', (req, res) => {
  const b = req.body ?? {};
  const name = str(b.name, 80);
  if (!name) throw new HttpError(400, 'Give the academy a name');
  const slug = slugify(b.slug || name);
  if (pdb.prepare('SELECT 1 FROM organizations WHERE slug = ?').get(slug)) throw new HttpError(409, `The web address “${slug}” is taken. Choose another.`);
  const admin = { name: str(b.admin?.name, 80), email: str(b.admin?.email, 120), mobile: str(b.admin?.mobile, 20) };
  if (!admin.name || !EMAIL_RE.test(admin.email ?? '')) throw new HttpError(400, 'Give the first Admin a name and a valid email');
  if (pdb.prepare('SELECT 1 FROM platform_admins WHERE email = ?').get(admin.email)) throw new HttpError(400, 'That email belongs to a platform owner account');
  const plan = getPlan(Number(b.planId));
  if (!plan || !plan.is_active) throw new HttpError(400, 'Choose a plan');

  const file = orgFile(slug);
  if (fs.existsSync(path.join(DATA_DIR, file))) throw new HttpError(409, 'A database for this web address already exists on the server');
  const id = ptx(() => {
    const orgId = Number(
      pdb
        .prepare('INSERT INTO organizations (slug, name, city, contact_name, contact_email, contact_phone, notes, db_file, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(slug, name, str(b.city, 60), str(b.contact?.name, 80) ?? admin.name, str(b.contact?.email, 120) ?? admin.email, str(b.contact?.phone, 20) ?? admin.mobile, str(b.notes, 500), file, pnow()).lastInsertRowid
    );
    startSubscription(orgId, plan.id, { trial: b.trial !== false, adminId: req.user.id, amount: b.amount != null ? Number(b.amount) : null, reference: str(b.reference, 60) });
    return orgId;
  });
  const password = randomPassword();
  try {
    inTenant(getTenantAny(id), () => seedAcademy({ academyName: name, admin, password }));
  } catch (err) {
    // Don't leave a half-made academy behind.
    pdb.prepare('DELETE FROM organizations WHERE id = ?').run(id);
    throw err;
  }
  paudit(req.user.id, 'org', id, 'create', null, { name, slug, plan: plan.name, trial: b.trial !== false, admin: admin.email }, req.ip);
  res.status(201).json({ id, slug, credentials: { email: admin.email, password } });
});

router.put('/orgs/:id', (req, res) => {
  const row = findOrg(req.params.id);
  const b = req.body ?? {};
  const next = {
    name: str(b.name, 80) ?? row.name,
    city: b.city !== undefined ? str(b.city, 60) : row.city,
    contact_name: b.contact?.name !== undefined ? str(b.contact.name, 80) : row.contact_name,
    contact_email: b.contact?.email !== undefined ? str(b.contact.email, 120) : row.contact_email,
    contact_phone: b.contact?.phone !== undefined ? str(b.contact.phone, 20) : row.contact_phone,
    notes: b.notes !== undefined ? str(b.notes, 500) : row.notes,
  };
  if (next.contact_email && !EMAIL_RE.test(next.contact_email)) throw new HttpError(400, 'Enter a valid contact email');
  pdb
    .prepare('UPDATE organizations SET name = ?, city = ?, contact_name = ?, contact_email = ?, contact_phone = ?, notes = ?, updated_at = ? WHERE id = ?')
    .run(next.name, next.city, next.contact_name, next.contact_email, next.contact_phone, next.notes, pnow(), row.id);
  if (next.name !== row.name) inTenant(getTenantAny(row.id), () => saveConfig({ ...getConfig(), academyName: next.name }));
  paudit(req.user.id, 'org', row.id, 'update', { name: row.name, city: row.city, contact: row.contact_email }, { name: next.name, city: next.city, contact: next.contact_email }, req.ip);
  res.json({ ok: true });
});

/** Archive: nobody in the academy can sign in; data is kept and it can be restored. */
router.post('/orgs/:id/archive', (req, res) => {
  const row = findOrg(req.params.id);
  if (row.status === 'archived') throw new HttpError(400, 'Already archived');
  if (String(req.body?.confirm ?? '').trim().toLowerCase() !== row.slug.toLowerCase()) throw new HttpError(400, `Type ${row.slug} to confirm`);
  pdb.prepare("UPDATE organizations SET status = 'archived', updated_at = ? WHERE id = ?").run(pnow(), row.id);
  paudit(req.user.id, 'org', row.id, 'archive', null, { reason: str(req.body?.note, 300) }, req.ip);
  res.json({ ok: true });
});

router.post('/orgs/:id/restore', (req, res) => {
  const row = findOrg(req.params.id);
  if (row.status !== 'archived') throw new HttpError(400, 'This academy is not archived');
  pdb.prepare("UPDATE organizations SET status = 'active', updated_at = ? WHERE id = ?").run(pnow(), row.id);
  paudit(req.user.id, 'org', row.id, 'restore', null, null, req.ip);
  res.json({ ok: true });
});

/** Support: give an academy Admin a new temporary password (e.g. the owner is locked out). */
router.post('/orgs/:id/admins/:userId/reset-password', (req, res) => {
  const row = findOrg(req.params.id);
  const t = getTenantAny(row.id);
  const password = randomPassword();
  const user = inTenant(t, () => {
    const u = db.prepare("SELECT id, name, email FROM users WHERE id = ? AND role = 'admin'").get(Number(req.params.userId));
    if (!u) throw new HttpError(404, 'Admin not found');
    db.prepare("UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, status = 'active' WHERE id = ?").run(hashPassword(password), u.id);
    // Recorded in the academy's own audit log too, so its admins can see what support did.
    db.prepare('INSERT INTO audit_log (user_id, entity, entity_id, action, old_value, new_value, ip, created_at) VALUES (NULL,?,?,?,?,?,?,?)').run(
      'user', u.id, 'password_reset_by_platform', null, JSON.stringify({ by: req.user.name }), req.ip, new Date().toISOString()
    );
    return u;
  });
  paudit(req.user.id, 'org', row.id, 'admin_password_reset', null, { admin: user.email }, req.ip);
  res.json({ credentials: { email: user.email, password } });
});

/* ---------- Subscriptions ---------- */

const money = (v) => (v === undefined || v === null || v === '' ? null : Math.max(0, Math.round(Number(v)) || 0));

router.post('/orgs/:id/plan', (req, res) => {
  const row = findOrg(req.params.id);
  const b = req.body ?? {};
  const r = changePlan(row.id, b.planId, { adminId: req.user.id, restartPeriod: Boolean(b.restartPeriod), amount: money(b.amount), reference: str(b.reference, 60), note: str(b.note, 300) });
  paudit(req.user.id, 'subscription', row.id, r.type ?? 'plan_changed', { plan: r.from }, { plan: r.to, periodEnd: r.periodEnd }, req.ip);
  res.json({ ok: true, ...r });
});

router.post('/orgs/:id/renew', (req, res) => {
  const row = findOrg(req.params.id);
  const b = req.body ?? {};
  const r = renew(row.id, { periods: b.periods ?? 1, amount: money(b.amount), reference: str(b.reference, 60), note: str(b.note, 300), adminId: req.user.id });
  paudit(req.user.id, 'subscription', row.id, 'renew', null, { periodEnd: r.periodEnd, amount: money(b.amount) }, req.ip);
  res.json({ ok: true, ...r });
});

router.post('/orgs/:id/subscription/:action', (req, res) => {
  const row = findOrg(req.params.id);
  setStatus(row.id, req.params.action, { adminId: req.user.id, note: str(req.body?.note, 300) });
  paudit(req.user.id, 'subscription', row.id, req.params.action, null, { note: str(req.body?.note, 300) }, req.ip);
  res.json({ ok: true, subscription: accessFor(row.id) });
});

/* ---------- Plans ---------- */

router.get('/plans', (_req, res) => {
  const counts = new Map(pdb.prepare('SELECT plan_id, COUNT(*) AS n FROM subscriptions s JOIN organizations o ON o.id = s.org_id WHERE o.status = ? GROUP BY plan_id').all('active').map((r) => [r.plan_id, r.n]));
  res.json({
    plans: listPlans().map((p) => ({ ...p, academies: counts.get(p.id) ?? 0 })),
    features: FEATURES,
    limits: LIMITS,
    billingMonths: BILLING_MONTHS,
  });
});

router.post('/plans', (req, res) => {
  const p = cleanPlan(req.body);
  if (pdb.prepare('SELECT 1 FROM plans WHERE code = ?').get(p.code)) throw new HttpError(409, 'A plan with this code exists');
  const id = insertPlan(p);
  paudit(req.user.id, 'plan', id, 'create', null, p, req.ip);
  res.status(201).json({ id });
});

router.put('/plans/:id', (req, res) => {
  const before = getPlan(Number(req.params.id));
  if (!before) throw new HttpError(404, 'Plan not found');
  const p = cleanPlan(req.body, before);
  if (pdb.prepare('SELECT 1 FROM plans WHERE code = ? AND id <> ?').get(p.code, before.id)) throw new HttpError(409, 'A plan with this code exists');
  updatePlan(before.id, p);
  // Price changes apply from each academy's next renewal; features and limits apply at once.
  paudit(req.user.id, 'plan', before.id, 'update', before, p, req.ip);
  res.json({ ok: true });
});

router.delete('/plans/:id', (req, res) => {
  const plan = getPlan(Number(req.params.id));
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (pdb.prepare('SELECT 1 FROM subscriptions WHERE plan_id = ?').get(plan.id) || pdb.prepare('SELECT 1 FROM subscription_events WHERE from_plan_id = ? OR to_plan_id = ?').get(plan.id, plan.id))
    throw new HttpError(400, `${plan.name} has been used by academies. Turn it off instead so it can't be chosen.`);
  pdb.prepare('DELETE FROM plans WHERE id = ?').run(plan.id);
  paudit(req.user.id, 'plan', plan.id, 'delete', plan, null, req.ip);
  res.json({ ok: true });
});

/* ---------- Settings & audit ---------- */

router.get('/settings', (_req, res) => res.json({ settings: platformSettings() }));

router.put('/settings', (req, res) => {
  const before = platformSettings();
  const b = req.body ?? {};
  ptx(() => {
    if (b.graceDays != null) {
      const n = Number(b.graceDays);
      if (!Number.isInteger(n) || n < 0 || n > 60) throw new HttpError(400, 'Grace period must be 0–60 days');
      savePlatformSetting('graceDays', n);
    }
    if (b.platformName != null) savePlatformSetting('platformName', str(b.platformName, 60) ?? before.platformName);
    if (b.supportEmail != null) {
      if (!EMAIL_RE.test(b.supportEmail)) throw new HttpError(400, 'Enter a valid support email');
      savePlatformSetting('supportEmail', str(b.supportEmail, 120));
    }
  });
  paudit(req.user.id, 'settings', null, 'update', before, platformSettings(), req.ip);
  res.json({ settings: platformSettings() });
});

router.get('/audit', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 200, 500);
  const rows = pdb
    .prepare(
      `SELECT a.*, p.name AS admin_name, o.name AS org_name FROM platform_audit a LEFT JOIN platform_admins p ON p.id = a.admin_id
       LEFT JOIN organizations o ON o.id = a.entity_id AND a.entity IN ('org','subscription') ORDER BY a.id DESC LIMIT ?`
    )
    .all(limit);
  res.json({ entries: rows });
});

export default router;
