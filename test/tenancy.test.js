import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Platform database in memory; each academy gets its own database file in a temp folder.
process.env.DB_PATH = ':memory:';
process.env.DISABLE_JOBS = '1';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-tenants-'));

const { db } = await import('../src/db.js');
const { pdb, pnow } = await import('../src/platform/store.js');
const { ensureDefaultPlans } = await import('../src/platform/bootstrap.js');
const { listPlans } = await import('../src/platform/plans.js');
const { accessFor, startSubscription, changePlan, renew, setStatus, addMonths } = await import('../src/platform/subscriptions.js');
const { getTenant, inTenant, assertWithinLimit, usage } = await import('../src/tenants.js');
const { seedAcademy } = await import('../src/seed.js');
const { permissionsFor } = await import('../src/permissions.js');
const { today, addDays } = await import('../src/util.js');

ensureDefaultPlans();
const plan = Object.fromEntries(listPlans().map((p) => [p.code, p]));

function academy(slug, planCode, { trial = false } = {}) {
  const id = Number(
    pdb.prepare('INSERT INTO organizations (slug, name, db_file, created_at) VALUES (?,?,?,?)').run(slug, slug, path.join(dir, `${slug}.db`), pnow()).lastInsertRowid
  );
  startSubscription(id, plan[planCode].id, { trial });
  const t = getTenant(id);
  inTenant(t, () => seedAcademy({ academyName: slug, admin: { name: `${slug} admin`, email: 'owner@example.test' }, password: 'x'.repeat(12) }));
  return t;
}

const a = academy('alpha', 'basic');
const b = academy('bravo', 'premium', { trial: true });

test('each academy has its own data', () => {
  inTenant(a, () => db.prepare("INSERT INTO branches (name, created_at) VALUES ('Alpha nets', 'now')").run());
  const names = (t) => inTenant(t, () => db.prepare('SELECT name FROM branches ORDER BY id').all().map((r) => r.name));
  assert.deepEqual(names(a), ['Main ground', 'Alpha nets']);
  assert.deepEqual(names(b), ['Main ground']);
  // The same email can exist in both academies.
  assert.equal(inTenant(a, () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'owner@example.test'").get().n), 1);
  assert.equal(inTenant(b, () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'owner@example.test'").get().n), 1);
});

test('the plan decides which permissions exist in an academy', () => {
  const owner = { role: 'admin', custom_role_id: null };
  const inA = inTenant(a, () => permissionsFor(owner));
  const inB = inTenant(b, () => permissionsFor(owner));
  assert.ok(!inA.includes('messages.use'), 'Basic has no messaging');
  assert.ok(!inA.includes('face.enrol'), 'Basic has no face check-in');
  assert.ok(inA.includes('reports.export'), 'Basic includes exports');
  assert.ok(inA.includes('settings.manage') && inA.includes('backups.manage'), 'the Admin runs the academy');
  assert.ok(inB.includes('messages.use') && inB.includes('face.enrol'));
});

test('limits stop additions beyond the plan', () => {
  // Basic allows 1 branch; alpha already has 2 (one added directly above), so a third is refused.
  assert.throws(() => inTenant(a, () => assertWithinLimit('branches')), /allows 1 branches/);
  assert.doesNotThrow(() => inTenant(b, () => assertWithinLimit('branches')));
  assert.equal(inTenant(a, () => usage().staff), 1);
});

test('subscription status follows dates: trial, grace, expired, suspended, cancelled', () => {
  assert.equal(accessFor(b.id).status, 'trial');
  assert.equal(accessFor(a.id).status, 'active');
  const end = accessFor(a.id).periodEnd;
  assert.equal(end, addDays(addMonths(today(), 1), -1));
  // Within the 7-day grace period the academy still works; after it, it stops.
  assert.deepEqual([accessFor(a.id, { on: addDays(end, 3) }).status, accessFor(a.id, { on: addDays(end, 3) }).usable], ['grace', true]);
  assert.deepEqual([accessFor(a.id, { on: addDays(end, 8) }).status, accessFor(a.id, { on: addDays(end, 8) }).usable], ['expired', false]);
  setStatus(a.id, 'suspend', { note: 'Unpaid' });
  assert.equal(accessFor(a.id).usable, false);
  setStatus(a.id, 'reactivate');
  assert.equal(accessFor(a.id).status, 'active');
  // Cancelled: works until the end date, no grace after it.
  setStatus(a.id, 'cancel', { note: 'Closing down' });
  assert.equal(accessFor(a.id).usable, true);
  assert.equal(accessFor(a.id, { on: addDays(end, 1) }).status, 'expired');
  setStatus(a.id, 'resume');
});

test('upgrades keep the end date, renewals extend it, trials convert to paid', () => {
  const before = accessFor(a.id).periodEnd;
  const up = changePlan(a.id, plan.standard.id);
  assert.equal(up.type, 'upgraded');
  assert.equal(accessFor(a.id).periodEnd, before);
  assert.ok(accessFor(a.id).features.includes('messaging'));
  const down = changePlan(a.id, plan.basic.id);
  assert.equal(down.type, 'downgraded');
  renew(a.id, { periods: 2 });
  assert.equal(accessFor(a.id).periodEnd, addDays(addMonths(addDays(before, 1), 2), -1));
  // Paying during a trial starts a paid period today.
  changePlan(b.id, plan.premium.id, { restartPeriod: true });
  assert.equal(accessFor(b.id).status, 'active');
  assert.equal(accessFor(b.id).periodStart, today());
});

test('month arithmetic clamps to the last day of the month', () => {
  assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2027-11-15', 3), '2028-02-15');
});
