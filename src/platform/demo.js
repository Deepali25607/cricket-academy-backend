import { pdb, pnow, ptx } from './store.js';
import { listPlans } from './plans.js';
import { addMonths } from './subscriptions.js';
import { ensureDefaultPlans, orgFile } from './bootstrap.js';
import { getTenantAny, inTenant } from '../tenants.js';
import { hashPassword } from '../auth.js';
import { seed, seedSmallAcademy, DEMO_PASSWORD } from '../seed.js';
import { today, addDays } from '../util.js';

/**
 * Demo platform: the software owner plus three academies in different subscription states.
 *   Cover Drive Cricket Academy  Premium, active   (the full demo data)
 *   Eden Strikers Academy        Standard, trial ending in 3 days
 *   Lord's Juniors Cricket Club  Basic, lapsed (past the grace period)
 */
export function seedPlatformDemo() {
  ptx(() => {
    for (const t of ['subscription_events', 'subscriptions', 'organizations', 'plans', 'platform_admins', 'platform_audit', 'platform_settings']) pdb.exec(`DELETE FROM ${t}`);
    ensureDefaultPlans();
    pdb.prepare('INSERT INTO platform_admins (name, email, password_hash, created_at) VALUES (?,?,?,?)').run('Vikram Desai', 'superadmin@academy.test', hashPassword(DEMO_PASSWORD), pnow());
  });
  const plan = Object.fromEntries(listPlans().map((p) => [p.code, p]));
  const now = today();
  const at = (date) => new Date(`${date}T10:00:00Z`).toISOString();

  const org = (slug, name, city, contact, email, phone, dbFile, createdDaysAgo) =>
    Number(
      pdb
        .prepare('INSERT INTO organizations (slug, name, city, contact_name, contact_email, contact_phone, db_file, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(slug, name, city, contact, email, phone, dbFile, at(addDays(now, -createdDaysAgo))).lastInsertRowid
    );
  const sub = (orgId, p, status, start, end) =>
    pdb.prepare('INSERT INTO subscriptions (org_id, plan_id, status, period_start, period_end, price, created_at) VALUES (?,?,?,?,?,?,?)').run(orgId, p.id, status, start, end, p.price, at(start));
  const ev = (orgId, type, date, { from = null, to = null, amount = null, reference = null, note = null, periodEnd = null } = {}) =>
    pdb
      .prepare('INSERT INTO subscription_events (org_id, type, from_plan_id, to_plan_id, amount, reference, note, period_end, admin_id, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)')
      .run(orgId, type, from, to, amount, reference, note, periodEnd, at(date));

  ptx(() => {
    // 1. The main demo academy: started on Standard, upgraded to Premium, renews monthly.
    const cd = org('cover-drive', 'Cover Drive Cricket Academy', 'Bengaluru', 'Pooja Menon', 'admin@academy.test', '9800000002', 'academy.db', 140);
    const start = addDays(now, -20);
    const end = addDays(addMonths(start, 1), -1);
    sub(cd, plan.premium, 'active', start, end);
    const t0 = addDays(now, -140);
    ev(cd, 'trial_started', t0, { to: plan.standard.id, periodEnd: addDays(t0, 14) });
    ev(cd, 'started', addDays(t0, 12), { to: plan.standard.id, amount: plan.standard.price, reference: 'UPI 4821', periodEnd: addDays(t0, 42) });
    ev(cd, 'upgraded', addDays(t0, 40), { from: plan.standard.id, to: plan.premium.id, amount: plan.premium.price, reference: 'NEFT 99120', note: 'Opened Lakeside Centre', periodEnd: addDays(t0, 70) });
    for (let i = 3; i >= 1; i--) ev(cd, 'renewed', addDays(start, -30 * i + 1), { from: plan.premium.id, to: plan.premium.id, amount: plan.premium.price, reference: `UPI ${7100 + i}`, periodEnd: addDays(start, -30 * (i - 1) - 1) });
    ev(cd, 'renewed', start, { from: plan.premium.id, to: plan.premium.id, amount: plan.premium.price, reference: 'UPI 7204', periodEnd: end });

    // 2. A new academy on a Standard trial that ends in 3 days.
    const eden = org('eden-strikers', 'Eden Strikers Academy', 'Kolkata', 'Sourav Banerjee', 'admin@edenstrikers.test', '9831000001', orgFile('eden-strikers'), 11);
    sub(eden, plan.standard, 'trial', addDays(now, -11), addDays(now, 3));
    ev(eden, 'trial_started', addDays(now, -11), { to: plan.standard.id, periodEnd: addDays(now, 3) });

    // 3. A small club on Basic whose subscription lapsed 10 days ago.
    const lords = org('lords-juniors', 'Lord’s Juniors Cricket Club', 'Pune', 'Anil Kulkarni', 'admin@lordsjuniors.test', '9822000001', orgFile('lords-juniors'), 75);
    const ls = addDays(now, -41);
    sub(lords, plan.basic, 'active', ls, addDays(now, -10));
    ev(lords, 'trial_started', addDays(now, -75), { to: plan.basic.id, periodEnd: addDays(now, -61) });
    ev(lords, 'started', addDays(now, -62), { to: plan.basic.id, amount: plan.basic.price, reference: 'Cash 112', periodEnd: addDays(now, -42) });
    ev(lords, 'renewed', ls, { from: plan.basic.id, to: plan.basic.id, amount: plan.basic.price, reference: 'Cash 140', periodEnd: addDays(now, -10) });
  });

  inTenant(getTenantAny(1), () => seed());
  inTenant(getTenantAny(2), () =>
    seedSmallAcademy({
      academyName: 'Eden Strikers Academy',
      adminName: 'Sourav Banerjee',
      adminEmail: 'admin@edenstrikers.test',
      coachName: 'Debashis Roy',
      coachEmail: 'coach@edenstrikers.test',
      batch: 'U-14 Tigers',
      players: ['Ritwik Das', 'Ananya Ghosh', 'Sayan Mukherjee', 'Priyanka Sen', 'Arnab Chatterjee', 'Moumita Bose', 'Rohan Dutta', 'Tanushree Paul'],
    })
  );
  inTenant(getTenantAny(3), () =>
    seedSmallAcademy({
      academyName: 'Lord’s Juniors Cricket Club',
      adminName: 'Anil Kulkarni',
      adminEmail: 'admin@lordsjuniors.test',
      coachName: 'Sameer Joshi',
      coachEmail: 'coach@lordsjuniors.test',
      batch: 'U-12 Colts',
      players: ['Om Deshpande', 'Isha Patil', 'Varun Gokhale', 'Neha Joshi', 'Aditya Pawar'],
    })
  );
}
