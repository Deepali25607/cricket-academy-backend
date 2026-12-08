import crypto from 'node:crypto';
import { db } from './db.js';
import { HttpError } from './util.js';
import { getConfig } from './config.js';
import { permissionsFor } from './permissions.js';
import { getTenant, inTenant } from './tenants.js';
import { singleDatabaseMode } from './db.js';
import { pdb } from './platform/store.js';

const TOKEN_TTL_SECONDS = 8 * 60 * 60; // session timeout (FR-A07)

/** Placeholder values that must never sign real sessions. */
const WEAK_SECRETS = new Set(['change-me', 'changeme', 'secret', 'dev-only-insecure-secret']);

/** Production refuses to start without a strong AUTH_SECRET: anyone could otherwise forge sessions. */
export function assertAuthSecret() {
  const s = process.env.AUTH_SECRET ?? '';
  if (process.env.NODE_ENV === 'production' && (s.length < 32 || WEAK_SECRETS.has(s)))
    throw new Error('AUTH_SECRET must be set to a random value of at least 32 characters in production (e.g. openssl rand -hex 32).');
}

let warned = false;
function secret() {
  const s = process.env.AUTH_SECRET;
  if (s) return s;
  if (!warned) {
    console.warn('[auth] AUTH_SECRET is not set; using an insecure development secret.');
    warned = true;
  }
  return 'dev-only-insecure-secret';
}

const hmac = (data) => crypto.createHmac('sha256', secret()).update(data).digest('base64url');

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

export function signToken(payload, ttl = TOKEN_TTL_SECONDS) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttl })).toString(
    'base64url'
  );
  return `${body}.${hmac(body)}`;
}

export function verifyToken(token) {
  const [body, sig] = String(token).split('.');
  if (!body || !sig || !safeEqual(sig, hmac(body))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    return payload.exp > Date.now() / 1000 ? payload : null;
  } catch {
    return null;
  }
}

/** Signed, time-limited media URLs (NFR-03). */
export function signMedia(file, ttl = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  return `/media/${encodeURIComponent(file)}?exp=${exp}&sig=${hmac(`${file}:${exp}`)}`;
}

export function verifyMedia(file, exp, sig) {
  return Number(exp) > Date.now() / 1000 && typeof sig === 'string' && safeEqual(sig, hmac(`${file}:${exp}`));
}

export function randomPassword() {
  return `Cd-${crypto.randomBytes(4).toString('hex')}`;
}

export function loadUser(id) {
  const u = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.mobile, u.role, u.status, u.last_login, u.mfa_enabled_at, u.branch_id, br.name AS branch_name,
         u.custom_role_id, r.name AS custom_role_name
       FROM users u LEFT JOIN branches br ON br.id = u.branch_id LEFT JOIN roles r ON r.id = u.custom_role_id AND r.base_role = u.role
       WHERE u.id = ?`
    )
    .get(id);
  if (!u) return null;
  const { mfa_enabled_at, branch_id, branch_name, custom_role_id, custom_role_name, ...user } = u;
  user.mfaEnabled = Boolean(mfa_enabled_at);
  if (custom_role_name) Object.assign(user, { customRoleId: custom_role_id, customRoleName: custom_role_name });
  user.permissions = permissionsFor(u);
  // Only Managers are branch-scoped; other roles ignore a stray branch_id.
  if (u.role === 'manager' && branch_id) Object.assign(user, { branchId: branch_id, branchName: branch_name });
  if (u.role === 'student') user.studentId = db.prepare('SELECT id FROM students WHERE user_id = ?').get(u.id)?.id;
  if (u.role === 'coach') {
    const c = db.prepare('SELECT id, is_head FROM coaches WHERE user_id = ?').get(u.id);
    user.coachId = c?.id;
    user.isHeadCoach = Boolean(c?.is_head);
  }
  return user;
}

export const MFA_ROLES = ['admin'];

/** True when the academy requires two-step sign-in for this user but they have not set it up. */
export const mfaSetupRequired = (user) => MFA_ROLES.includes(user.role) && !user.mfaEnabled && getConfig().auth.requireAdminMfa;

/** The software owner's account (platform database). Shaped like a user so shared code can read it. */
export function loadPlatformAdmin(id) {
  const a = pdb.prepare('SELECT id, name, email, status, last_login FROM platform_admins WHERE id = ?').get(id);
  return a && { ...a, role: 'super_admin', platform: true, permissions: [] };
}

/**
 * Session check. Academy tokens carry the academy id (`o`): the rest of the request then runs
 * against that academy's database. Platform owner tokens carry `pa` instead.
 */
/**
 * A short fingerprint of the account's password hash, carried in the session token.
 * Changing or resetting the password changes it, which ends every existing session.
 */
const stamp = (hash) => hmac(`stamp:${hash ?? ''}`).slice(0, 12);
export const userStamp = (id) => stamp(db.prepare('SELECT password_hash FROM users WHERE id = ?').get(id)?.password_hash);
export const adminStamp = (id) => stamp(pdb.prepare('SELECT password_hash FROM platform_admins WHERE id = ?').get(id)?.password_hash);

export function requireAuth(req, _res, next) {
  const header = req.get('authorization') || '';
  const payload = header.startsWith('Bearer ') && verifyToken(header.slice(7));
  const denied = () => next(new HttpError(401, 'Please sign in to continue'));
  // Tokens with a purpose (e.g. a half-finished two-step sign-in) are not session tokens.
  if (!payload || payload.p) return denied();
  if (payload.pa) {
    const admin = loadPlatformAdmin(payload.pa);
    if (!admin || admin.status !== 'active' || payload.s !== adminStamp(admin.id)) return denied();
    req.user = admin;
    return next();
  }
  let tenant = null;
  if (payload.o) {
    tenant = getTenant(payload.o);
    if (!tenant) return denied();
  } else if (!singleDatabaseMode()) return denied();
  req.tenant = tenant;
  const run = () => {
    const user = loadUser(payload.uid);
    if (!user || user.status !== 'active' || payload.s !== userStamp(user.id)) return denied();
    req.user = user;
    next();
  };
  return tenant ? inTenant(tenant, run) : run();
}

/**
 * Mounted after requireAuth on the academy API: platform owner accounts don't use academy
 * screens, a lapsed or suspended subscription stops the academy, and admins who must set up
 * two-step sign-in do that first.
 */
export function academyGate(req, _res, next) {
  if (req.user.platform) return next(new HttpError(403, 'Use the platform console to manage academies', 'platform_account'));
  if (req.tenant) {
    const a = req.tenant.access();
    if (!a.usable)
      return next(
        new HttpError(
          402,
          a.status === 'suspended' ? 'This academy is suspended. Contact the platform support team.' : 'This academy’s subscription has ended. Renew it to continue.',
          'subscription_inactive'
        )
      );
  }
  if (mfaSetupRequired(req.user)) return next(new HttpError(403, 'Set up two-step sign-in to continue', 'mfa_setup_required'));
  next();
}
export const requireMfaSetup = academyGate;

/** Only the software owner. */
export function requirePlatformAdmin(req, _res, next) {
  if (!req.user?.platform) return next(new HttpError(403, 'Only the platform owner can do this'));
  next();
}

export const requireRole =
  (...roles) =>
  (req, _res, next) =>
    roles.includes(req.user.role) ? next() : next(new HttpError(403, 'You do not have access to this'));

export const STAFF = ['admin', 'manager'];
