import { pdb, pnow } from './store.js';
import { HttpError } from '../util.js';

/**
 * Subscription plans. The Super Admin defines any number of plans (Basic, Standard, Premium…)
 * with a price per billing period, the period length, a trial length, the features included
 * and usage limits. Core coaching (players, batches, sessions, attendance, ratings, scores,
 * dashboards, leaderboards, announcements, leave) is in every plan.
 */

export const FEATURES = [
  { key: 'face', label: 'Face check-in', description: 'Camera attendance, group scans, check-out by face' },
  { key: 'kiosk', label: 'Gate kiosk', description: 'Self check-in tablet at the academy gate' },
  { key: 'video', label: 'Video feedback', description: 'Upload, annotate and compare practice clips' },
  { key: 'messaging', label: 'Parent ↔ coach messages', description: 'Moderated conversations' },
  { key: 'moderation', label: 'Head Coach review', description: 'Rating review queue' },
  { key: 'report_exports', label: 'Excel & PDF exports', description: 'Download any report' },
  { key: 'custom_roles', label: 'Custom roles', description: 'Create roles with chosen permissions' },
  { key: 'social_login', label: 'Google & Apple sign-in', description: 'Sign in with a Google or Apple account' },
  { key: 'voice', label: 'Voice-to-text', description: 'Dictate coach comments' },
];
export const FEATURE_KEYS = FEATURES.map((f) => f.key);

/** Usage limits; null means unlimited. */
export const LIMITS = [
  { key: 'players', label: 'Active players' },
  { key: 'staff', label: 'Staff accounts', description: 'Coaches, admins and managers' },
  { key: 'branches', label: 'Branches' },
  { key: 'storageGb', label: 'Video storage (GB)' },
];
export const LIMIT_KEYS = LIMITS.map((l) => l.key);

export const BILLING_MONTHS = [1, 3, 6, 12];

const parse = (row) =>
  row && {
    ...row,
    is_active: Boolean(row.is_active),
    features: JSON.parse(row.features).filter((f) => FEATURE_KEYS.includes(f)),
    limits: Object.fromEntries(LIMIT_KEYS.map((k) => [k, JSON.parse(row.limits)[k] ?? null])),
  };

export const getPlan = (id) => parse(pdb.prepare('SELECT * FROM plans WHERE id = ?').get(id));
export const listPlans = ({ activeOnly = false } = {}) =>
  pdb
    .prepare(`SELECT * FROM plans ${activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY sort, price, id`)
    .all()
    .map(parse);

/** Validate a plan from the console. */
export function cleanPlan(body, existing = null) {
  const b = { ...existing, ...body };
  const name = String(b.name ?? '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, 'Give the plan a name');
  const code = String(b.code ?? name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
  if (!code) throw new HttpError(400, 'Give the plan a code');
  const int = (v, min, max, label) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const price = int(b.price ?? 0, 0, 10_000_000, 'Price');
  const billing_months = int(b.billing_months ?? 1, 1, 36, 'Billing period (months)');
  const trial_days = int(b.trial_days ?? 0, 0, 90, 'Trial days');
  const features = [...new Set(Array.isArray(b.features) ? b.features : [])];
  const unknown = features.find((f) => !FEATURE_KEYS.includes(f));
  if (unknown) throw new HttpError(400, `Unknown feature ${unknown}`);
  const limits = {};
  for (const k of LIMIT_KEYS) {
    const v = b.limits?.[k];
    limits[k] = v === null || v === undefined || v === '' ? null : int(v, 0, 1_000_000, LIMITS.find((l) => l.key === k).label);
  }
  return {
    code,
    name,
    description: String(b.description ?? '').trim().slice(0, 300) || null,
    price,
    currency: String(b.currency ?? 'INR').toUpperCase().slice(0, 3),
    billing_months,
    trial_days,
    features,
    limits,
    is_active: b.is_active === undefined ? true : Boolean(b.is_active),
    sort: Number.isInteger(Number(b.sort)) ? Number(b.sort) : 0,
  };
}

export function insertPlan(p) {
  return Number(
    pdb
      .prepare(
        'INSERT INTO plans (code, name, description, price, currency, billing_months, trial_days, features, limits, is_active, sort, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(p.code, p.name, p.description, p.price, p.currency, p.billing_months, p.trial_days, JSON.stringify(p.features), JSON.stringify(p.limits), p.is_active ? 1 : 0, p.sort, pnow()).lastInsertRowid
  );
}

export function updatePlan(id, p) {
  pdb
    .prepare(
      'UPDATE plans SET code = ?, name = ?, description = ?, price = ?, currency = ?, billing_months = ?, trial_days = ?, features = ?, limits = ?, is_active = ?, sort = ?, updated_at = ? WHERE id = ?'
    )
    .run(p.code, p.name, p.description, p.price, p.currency, p.billing_months, p.trial_days, JSON.stringify(p.features), JSON.stringify(p.limits), p.is_active ? 1 : 0, p.sort, pnow(), id);
}

/** Monthly-equivalent price, for revenue figures. */
export const monthlyPrice = (price, months) => Math.round(price / Math.max(1, months));

export const DEFAULT_PLANS = [
  {
    code: 'basic',
    name: 'Basic',
    description: 'Core coaching for a single-ground academy.',
    price: 2999,
    billing_months: 1,
    trial_days: 14,
    features: ['report_exports'],
    limits: { players: 50, staff: 5, branches: 1, storageGb: 0 },
    sort: 1,
  },
  {
    code: 'standard',
    name: 'Standard',
    description: 'Face check-in, video feedback and parent messaging.',
    price: 6999,
    billing_months: 1,
    trial_days: 14,
    features: ['face', 'video', 'messaging', 'report_exports', 'voice'],
    limits: { players: 200, staff: 15, branches: 2, storageGb: 50 },
    sort: 2,
  },
  {
    code: 'premium',
    name: 'Premium',
    description: 'Everything, for multi-branch academies.',
    price: 14999,
    billing_months: 1,
    trial_days: 30,
    features: FEATURE_KEYS,
    limits: { players: null, staff: null, branches: null, storageGb: 500 },
    sort: 3,
  },
];
