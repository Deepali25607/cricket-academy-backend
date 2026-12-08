import { pdb, pnow, ptx, platformSettings } from './store.js';
import { getPlan } from './plans.js';
import { HttpError, today, addDays } from '../util.js';

/**
 * Academy subscriptions. Payments are recorded by the Super Admin (no payment gateway yet), so
 * a period only moves forward when someone renews it.
 *
 * Stored status: trial | active | cancelled | suspended. What an academy can do follows the
 * effective status:
 *   trial / active          → full access until period_end
 *   past period_end         → "grace" for graceDays (full access, with a warning), then "expired"
 *   cancelled               → full access until period_end, then "expired" (no grace)
 *   suspended (or archived) → no access
 */

export function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  const out = new Date(Date.UTC(y, m - 1 + n, Math.min(d, last)));
  return out.toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

export const getSubscriptionRow = (orgId) => pdb.prepare('SELECT * FROM subscriptions WHERE org_id = ?').get(orgId);

/** What the academy may use right now. */
export function accessFor(orgId, { on = today() } = {}) {
  const org = pdb.prepare('SELECT status FROM organizations WHERE id = ?').get(orgId);
  const sub = getSubscriptionRow(orgId);
  const plan = sub ? getPlan(sub.plan_id) : null;
  const base = {
    plan: plan ? { id: plan.id, code: plan.code, name: plan.name, price: plan.price, currency: plan.currency, billingMonths: plan.billing_months } : null,
    features: plan?.features ?? [],
    limits: plan?.limits ?? {},
    periodStart: sub?.period_start ?? null,
    periodEnd: sub?.period_end ?? null,
    autoRenew: Boolean(sub?.auto_renew),
    storedStatus: sub?.status ?? null,
  };
  if (!org || org.status !== 'active') return { ...base, status: 'suspended', usable: false, daysLeft: null };
  if (!sub || !plan) return { ...base, status: 'none', usable: false, daysLeft: null };
  if (sub.status === 'suspended') return { ...base, status: 'suspended', usable: false, daysLeft: daysBetween(on, sub.period_end) };
  const daysLeft = daysBetween(on, sub.period_end);
  if (daysLeft >= 0) return { ...base, status: sub.status, usable: true, daysLeft };
  const grace = platformSettings().graceDays;
  if (sub.status !== 'cancelled' && -daysLeft <= grace)
    return { ...base, status: 'grace', usable: true, daysLeft, graceEndsOn: addDays(sub.period_end, grace) };
  return { ...base, status: 'expired', usable: false, daysLeft };
}

function event(orgId, type, { fromPlan = null, toPlan = null, amount = null, reference = null, note = null, periodEnd = null, adminId = null } = {}) {
  pdb
    .prepare('INSERT INTO subscription_events (org_id, type, from_plan_id, to_plan_id, amount, reference, note, period_end, admin_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(orgId, type, fromPlan, toPlan, amount, reference, note, periodEnd, adminId, pnow());
}

const activePlan = (planId) => {
  const plan = getPlan(Number(planId));
  if (!plan) throw new HttpError(400, 'Choose a plan');
  if (!plan.is_active) throw new HttpError(400, `${plan.name} is no longer offered`);
  return plan;
};

/** First subscription for a new academy: a trial, or a paid period starting today. */
export function startSubscription(orgId, planId, { trial = true, adminId = null, amount = null, reference = null } = {}) {
  const plan = activePlan(planId);
  const start = today();
  const useTrial = trial && plan.trial_days > 0;
  const end = useTrial ? addDays(start, plan.trial_days) : addDays(addMonths(start, plan.billing_months), -1);
  pdb
    .prepare('INSERT INTO subscriptions (org_id, plan_id, status, period_start, period_end, price, auto_renew, created_at) VALUES (?,?,?,?,?,?,1,?)')
    .run(orgId, plan.id, useTrial ? 'trial' : 'active', start, end, plan.price, pnow());
  event(orgId, useTrial ? 'trial_started' : 'started', { toPlan: plan.id, periodEnd: end, adminId, amount: useTrial ? null : amount ?? plan.price, reference });
  return getSubscriptionRow(orgId);
}

/** Move to another plan straight away. Upgrades and downgrades keep the current end date unless asked to restart. */
export function changePlan(orgId, planId, { adminId = null, restartPeriod = false, amount = null, reference = null, note = null } = {}) {
  return ptx(() => {
    const sub = getSubscriptionRow(orgId);
    if (!sub) return startSubscription(orgId, planId, { trial: false, adminId, amount, reference });
    const from = getPlan(sub.plan_id);
    const to = activePlan(planId);
    if (from.id === to.id && !restartPeriod) throw new HttpError(400, `Already on ${to.name}`);
    const type = to.price > from.price ? 'upgraded' : to.price < from.price ? 'downgraded' : 'plan_changed';
    let { period_start: start, period_end: end, status } = sub;
    if (restartPeriod || sub.status === 'trial') {
      start = today();
      end = addDays(addMonths(start, to.billing_months), -1);
      status = 'active';
    }
    if (status === 'cancelled' || status === 'suspended') status = 'active';
    pdb.prepare('UPDATE subscriptions SET plan_id = ?, status = ?, period_start = ?, period_end = ?, price = ?, updated_at = ? WHERE org_id = ?').run(to.id, status, start, end, to.price, pnow(), orgId);
    event(orgId, type, { fromPlan: from.id, toPlan: to.id, periodEnd: end, adminId, amount, reference, note });
    return { type, from: from.name, to: to.name, periodEnd: end };
  });
}

/** Record a payment and extend by `periods` billing periods (from the end date, or today if already lapsed). */
export function renew(orgId, { periods = 1, amount = null, reference = null, note = null, adminId = null } = {}) {
  return ptx(() => {
    const sub = getSubscriptionRow(orgId);
    if (!sub) throw new HttpError(400, 'This academy has no plan yet. Assign one first.');
    const n = Number(periods);
    if (!Number.isInteger(n) || n < 1 || n > 24) throw new HttpError(400, 'Renew for 1 to 24 periods');
    const plan = getPlan(sub.plan_id);
    const from = sub.status === 'trial' || sub.period_end < today() ? today() : addDays(sub.period_end, 1);
    const end = addDays(addMonths(from, plan.billing_months * n), -1);
    const start = sub.status === 'trial' || sub.period_end < today() ? from : sub.period_start;
    pdb.prepare("UPDATE subscriptions SET status = 'active', period_start = ?, period_end = ?, price = ?, auto_renew = 1, updated_at = ? WHERE org_id = ?").run(start, end, plan.price, pnow(), orgId);
    event(orgId, 'renewed', { fromPlan: plan.id, toPlan: plan.id, amount: amount ?? plan.price * n, reference, note, periodEnd: end, adminId });
    return { periodEnd: end };
  });
}

export function setStatus(orgId, action, { adminId = null, note = null } = {}) {
  const sub = getSubscriptionRow(orgId);
  if (!sub) throw new HttpError(400, 'This academy has no plan yet');
  const next = { suspend: 'suspended', reactivate: 'active', cancel: 'cancelled', resume: 'active' }[action];
  if (!next) throw new HttpError(400, 'Unknown action');
  if (action === 'suspend' && sub.status === 'suspended') throw new HttpError(400, 'Already suspended');
  if (action === 'reactivate' && sub.status !== 'suspended') throw new HttpError(400, 'Only a suspended subscription can be reactivated');
  if (action === 'cancel' && sub.status === 'cancelled') throw new HttpError(400, 'Already cancelled');
  if (action === 'resume' && sub.status !== 'cancelled') throw new HttpError(400, 'Only a cancelled subscription can be resumed');
  if (['suspend', 'cancel'].includes(action) && (!note || note.trim().length < 3)) throw new HttpError(400, 'Add a short reason');
  // A reactivated trial stays a trial.
  const everPaid = pdb.prepare("SELECT 1 FROM subscription_events WHERE org_id = ? AND type IN ('started','renewed','upgraded','downgraded','plan_changed')").get(orgId);
  const status = ['reactivate', 'resume'].includes(action) && !everPaid ? 'trial' : next;
  pdb.prepare('UPDATE subscriptions SET status = ?, auto_renew = ?, updated_at = ? WHERE org_id = ?').run(status, action === 'cancel' ? 0 : 1, pnow(), orgId);
  event(orgId, { suspend: 'suspended', reactivate: 'reactivated', cancel: 'cancelled', resume: 'resumed' }[action], { fromPlan: sub.plan_id, toPlan: sub.plan_id, note, periodEnd: sub.period_end, adminId });
}

export function history(orgId) {
  return pdb
    .prepare(
      `SELECT e.*, fp.name AS from_plan, tp.name AS to_plan, a.name AS admin_name FROM subscription_events e
       LEFT JOIN plans fp ON fp.id = e.from_plan_id LEFT JOIN plans tp ON tp.id = e.to_plan_id
       LEFT JOIN platform_admins a ON a.id = e.admin_id WHERE e.org_id = ? ORDER BY e.id DESC`
    )
    .all(orgId);
}
