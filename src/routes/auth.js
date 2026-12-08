import { Router } from 'express';
import { db, nowIso, audit } from '../db.js';
import { getConfig } from '../config.js';
import { hashPassword, verifyPassword, signToken, verifyToken, loadUser, requireAuth, mfaSetupRequired, MFA_ROLES } from '../auth.js';
import { providers } from '../notify.js';
import {
  newTotpSecret, verifyTotp, otpauthUri, newRecoveryCodes, sha256, normalizeRecovery, newSmsCode, normalizeMobile, seal, open,
} from '../mfa.js';
import { HttpError } from '../util.js';
import { PROVIDERS, providerOptions, newNonce, verifyIdToken, resolveUser, linkIdentity } from '../oauth.js';

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const OTP_MAX_TRIES = 5;
const OTP_PER_WINDOW = 3; // codes per number per 15 minutes
const MFA_TOKEN_SECONDS = 5 * 60;

const router = Router();

function sessionPayload(user) {
  const u = loadUser(user.id);
  if (u.role === 'parent') {
    u.children = db
      .prepare(
        `SELECT st.id, us.name, st.age_group, st.playing_role, ps.consent_at FROM parent_students ps
         JOIN students st ON st.id = ps.student_id JOIN users us ON us.id = st.user_id
         WHERE ps.parent_user_id = ? ORDER BY us.name`
      )
      .all(u.id);
  }
  u.academyName = getConfig().academyName;
  u.mfaSetupRequired = mfaSetupRequired(u);
  return u;
}

/** Small in-memory limiter per client address, on top of the per-account limits. */
const hits = new Map();
function limit(req, key, max, windowMs) {
  const k = `${key}:${req.ip}`;
  const now = Date.now();
  const recent = (hits.get(k) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) throw new HttpError(429, 'Too many attempts. Please wait a few minutes.');
  recent.push(now);
  hits.set(k, recent);
}

const isLocked = (user) => user.locked_until && Date.parse(user.locked_until) > Date.now();

function recordFailure(user) {
  const attempts = user.failed_attempts + 1;
  const lock = attempts >= MAX_ATTEMPTS ? new Date(Date.now() + LOCK_MINUTES * 60000).toISOString() : null;
  db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : attempts, lock, user.id);
}

/** First factor passed: either finish signing in, or ask for the authenticator code. */
function completeLogin(req, res, user, method) {
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?').run(user.id);
  if (user.mfa_enabled_at) {
    return res.json({ mfaRequired: true, mfaToken: signToken({ uid: user.id, p: 'mfa', m: method }, MFA_TOKEN_SECONDS) });
  }
  finish(req, res, user, method);
}

function finish(req, res, user, method) {
  db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(nowIso(), user.id);
  if (method !== 'password' || MFA_ROLES.includes(user.role)) audit(user.id, 'user', user.id, 'login', null, { method }, req.ip);
  res.json({ token: signToken({ uid: user.id }), user: sessionPayload(user) });
}

/* ---------- Email + password (FR-A02, FR-A07) ---------- */

router.post('/login', (req, res) => {
  const { email, password } = req.body ?? {};
  if (!email || !password) throw new HttpError(400, 'Email and password are required');

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim());
  const invalid = new HttpError(401, 'Invalid email or password');
  if (!user || user.status !== 'active') throw invalid;
  if (isLocked(user)) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);

  if (!verifyPassword(String(password), user.password_hash)) {
    recordFailure(user);
    throw invalid;
  }
  completeLogin(req, res, user, 'password');
});

/* ---------- Mobile number + one-time SMS code (FR-A02) ---------- */

router.post('/otp/request', async (req, res) => {
  const cfg = getConfig().auth;
  if (!cfg.otpLogin) throw new HttpError(403, 'Sign-in with a mobile code is turned off');
  limit(req, 'otp-req', 10, 15 * 60000);
  const mobile = normalizeMobile(req.body?.mobile);
  if (!mobile) throw new HttpError(400, 'Enter a 10-digit mobile number');

  // The same reply whether or not the number is registered, so numbers can't be probed.
  const reply = { ok: true, message: 'If this number is registered, a 6-digit code is on its way.', expiresInMinutes: cfg.otpMinutes };
  const users = db
    .prepare("SELECT * FROM users WHERE status = 'active' AND mobile IS NOT NULL")
    .all()
    .filter((u) => normalizeMobile(u.mobile) === mobile);
  // A number shared by two accounts (e.g. parent and child) can't tell us who is signing in.
  if (users.length !== 1) return res.json(reply);
  const user = users[0];
  if (isLocked(user)) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);

  const since = new Date(Date.now() - 15 * 60000).toISOString();
  if (db.prepare('SELECT COUNT(*) AS n FROM otp_codes WHERE user_id = ? AND created_at > ?').get(user.id, since).n >= OTP_PER_WINDOW)
    throw new HttpError(429, 'Too many codes requested. Try again in 15 minutes.');

  const code = newSmsCode();
  db.prepare("UPDATE otp_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(nowIso(), user.id); // only the newest code works
  db.prepare('INSERT INTO otp_codes (user_id, code_hash, expires_at, created_at) VALUES (?,?,?,?)').run(
    user.id,
    sha256(`${user.id}:${code}`),
    new Date(Date.now() + cfg.otpMinutes * 60000).toISOString(),
    nowIso()
  );
  const message = `${code} is your ${getConfig().academyName} sign-in code. It expires in ${cfg.otpMinutes} minutes. Never share it.`;
  try {
    await providers.sms.send({ channel: 'sms', destination: user.mobile, message, type: 'otp' });
  } catch (err) {
    console.error('[auth] SMS provider failed', err);
    throw new HttpError(502, 'Could not send the code. Try email and password instead.');
  }
  // Without an SMS gateway (OQ06) the code is returned outside production so the demo works.
  if (process.env.NODE_ENV !== 'production' && providers.sms.name === 'log') reply.devCode = code;
  res.json(reply);
});

router.post('/otp/verify', (req, res) => {
  limit(req, 'otp-verify', 20, 15 * 60000);
  const mobile = normalizeMobile(req.body?.mobile);
  const code = String(req.body?.code ?? '').trim();
  const invalid = new HttpError(401, 'That code is wrong or has expired');
  if (!mobile || !/^\d{6}$/.test(code)) throw invalid;

  const user = db
    .prepare("SELECT * FROM users WHERE status = 'active' AND mobile IS NOT NULL")
    .all()
    .find((u) => normalizeMobile(u.mobile) === mobile);
  if (!user) throw invalid;
  if (isLocked(user)) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);

  const otp = db.prepare('SELECT * FROM otp_codes WHERE user_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(user.id);
  if (!otp || Date.parse(otp.expires_at) < Date.now() || otp.attempts >= OTP_MAX_TRIES) throw invalid;
  if (otp.code_hash !== sha256(`${user.id}:${code}`)) {
    const tries = otp.attempts + 1;
    db.prepare('UPDATE otp_codes SET attempts = ?, used_at = ? WHERE id = ?').run(tries, tries >= OTP_MAX_TRIES ? nowIso() : null, otp.id);
    recordFailure(user);
    throw invalid;
  }
  db.prepare('UPDATE otp_codes SET used_at = ? WHERE id = ?').run(nowIso(), otp.id);
  completeLogin(req, res, user, 'otp');
});

/* ---------- Google / Apple sign-in ---------- */

function providerOf(req) {
  const provider = req.params.provider;
  if (!PROVIDERS[provider]) throw new HttpError(404, 'Unknown sign-in provider');
  if (!PROVIDERS[provider].clientId()) throw new HttpError(404, `Sign-in with ${PROVIDERS[provider].label} is not set up`);
  return provider;
}

async function identityFrom(req, provider) {
  try {
    return await verifyIdToken(provider, req.body?.idToken, req.body?.nonceToken);
  } catch (err) {
    throw new HttpError(401, err.message);
  }
}

/** A one-time value the provider puts in its ID token, so a token can't be replayed here. */
router.get('/oauth/nonce', (req, res) => {
  limit(req, 'oauth-nonce', 30, 15 * 60000);
  res.json(newNonce());
});

router.post('/oauth/:provider', async (req, res) => {
  const provider = providerOf(req);
  if (!getConfig().auth.socialLogin) throw new HttpError(403, 'Sign-in with Google or Apple is turned off');
  limit(req, 'oauth', 20, 15 * 60000);
  const identity = await identityFrom(req, provider);
  const user = resolveUser(provider, identity);
  const label = PROVIDERS[provider].label;
  if (!user || user.status !== 'active')
    throw new HttpError(
      401,
      `No active academy account uses this ${label} account. Sign in with your email or mobile, then connect ${label} under Account & security.`
    );
  if (isLocked(user)) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);
  if (linkIdentity(provider, identity, user.id)) audit(user.id, 'user', user.id, 'oauth_link', null, { provider, via: 'email match' }, req.ip);
  db.prepare('UPDATE oauth_links SET last_used_at = ? WHERE provider = ? AND subject = ?').run(nowIso(), provider, identity.subject);
  // Two-step sign-in still applies: a provider account replaces the password, not the authenticator.
  completeLogin(req, res, user, provider);
});

router.get('/oauth/links', requireAuth, (req, res) => {
  const links = db.prepare('SELECT provider, email, created_at, last_used_at FROM oauth_links WHERE user_id = ?').all(req.user.id);
  res.json({ links, providers: providerOptions(), enabled: getConfig().auth.socialLogin });
});

router.post('/oauth/:provider/link', requireAuth, async (req, res) => {
  const provider = providerOf(req);
  limit(req, 'oauth', 20, 15 * 60000);
  const identity = await identityFrom(req, provider);
  try {
    linkIdentity(provider, identity, req.user.id);
  } catch (err) {
    throw new HttpError(err.status ?? 400, err.message);
  }
  audit(req.user.id, 'user', req.user.id, 'oauth_link', null, { provider, email: identity.email }, req.ip);
  res.json({ ok: true });
});

router.delete('/oauth/:provider', requireAuth, (req, res) => {
  const provider = req.params.provider;
  if (!PROVIDERS[provider]) throw new HttpError(404, 'Unknown sign-in provider');
  const n = db.prepare('DELETE FROM oauth_links WHERE provider = ? AND user_id = ?').run(provider, req.user.id).changes;
  if (n) audit(req.user.id, 'user', req.user.id, 'oauth_unlink', { provider }, null, req.ip);
  res.json({ ok: true });
});

/* ---------- Second step: authenticator code or a recovery code ---------- */

router.post('/mfa/verify', (req, res) => {
  limit(req, 'mfa', 20, 15 * 60000);
  const payload = verifyToken(req.body?.mfaToken);
  if (!payload || payload.p !== 'mfa') throw new HttpError(401, 'Your sign-in timed out. Start again.');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.uid);
  if (!user || user.status !== 'active' || !user.mfa_enabled_at) throw new HttpError(401, 'Your sign-in timed out. Start again.');
  if (isLocked(user)) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);

  const code = String(req.body?.code ?? '').trim();
  const step = verifyTotp(open(user.mfa_secret), code, { lastStep: user.mfa_last_step });
  if (step != null) {
    db.prepare('UPDATE users SET mfa_last_step = ? WHERE id = ?').run(step, user.id);
    return finish(req, res, user, `${payload.m}+totp`);
  }
  // Recovery codes work once each.
  const codes = JSON.parse(user.mfa_recovery || '[]');
  const hash = sha256(normalizeRecovery(code));
  if (normalizeRecovery(code).length === 10 && codes.includes(hash)) {
    db.prepare('UPDATE users SET mfa_recovery = ? WHERE id = ?').run(JSON.stringify(codes.filter((c) => c !== hash)), user.id);
    audit(user.id, 'user', user.id, 'mfa_recovery_used', null, { left: codes.length - 1 }, req.ip);
    return finish(req, res, user, `${payload.m}+recovery`);
  }
  recordFailure(user);
  throw new HttpError(401, 'That code is not right. Check the time on your phone and try again.');
});

/* ---------- Session ---------- */

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: sessionPayload(req.user) });
});

router.post('/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(String(currentPassword ?? ''), row.password_hash)) throw new HttpError(400, 'Current password is incorrect');
  if (!newPassword || String(newPassword).length < 8) throw new HttpError(400, 'New password must be at least 8 characters');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(newPassword)), req.user.id);
  audit(req.user.id, 'user', req.user.id, 'password_change', null, null, req.ip);
  res.json({ ok: true });
});

/* ---------- Two-step sign-in setup (any staff account; required for admins if the academy says so) ---------- */

const MFA_ALLOWED = ['coach', 'admin', 'manager', 'super_admin'];

router.post('/mfa/setup', requireAuth, (req, res) => {
  if (!MFA_ALLOWED.includes(req.user.role)) throw new HttpError(403, 'Two-step sign-in is for staff accounts');
  if (req.user.mfaEnabled) throw new HttpError(409, 'Two-step sign-in is already on');
  const secret = newTotpSecret();
  // Stored sealed but not active until a code from the app proves it was added.
  db.prepare('UPDATE users SET mfa_secret = ?, mfa_last_step = NULL WHERE id = ?').run(seal(secret), req.user.id);
  res.json({ secret, uri: otpauthUri(secret, req.user.email, getConfig().academyName) });
});

router.post('/mfa/enable', requireAuth, (req, res) => {
  const row = db.prepare('SELECT mfa_secret, mfa_enabled_at FROM users WHERE id = ?').get(req.user.id);
  if (row.mfa_enabled_at) throw new HttpError(409, 'Two-step sign-in is already on');
  if (!row.mfa_secret) throw new HttpError(400, 'Start the setup first');
  const step = verifyTotp(open(row.mfa_secret), req.body?.code);
  if (step == null) throw new HttpError(400, 'That code did not match. Check the time on your phone and try again.');
  const recovery = newRecoveryCodes();
  db.prepare('UPDATE users SET mfa_enabled_at = ?, mfa_last_step = ?, mfa_recovery = ? WHERE id = ?').run(
    nowIso(),
    step,
    JSON.stringify(recovery.map((c) => sha256(normalizeRecovery(c)))),
    req.user.id
  );
  audit(req.user.id, 'user', req.user.id, 'mfa_enable', null, null, req.ip);
  res.json({ ok: true, recoveryCodes: recovery });
});

router.post('/mfa/disable', requireAuth, (req, res) => {
  const row = db.prepare('SELECT password_hash, mfa_enabled_at FROM users WHERE id = ?').get(req.user.id);
  if (!row.mfa_enabled_at) throw new HttpError(400, 'Two-step sign-in is not on');
  if (!verifyPassword(String(req.body?.password ?? ''), row.password_hash)) throw new HttpError(400, 'Password is incorrect');
  if (MFA_ROLES.includes(req.user.role) && getConfig().auth.requireAdminMfa)
    throw new HttpError(403, 'Your academy requires two-step sign-in for admins');
  db.prepare('UPDATE users SET mfa_secret = NULL, mfa_enabled_at = NULL, mfa_last_step = NULL, mfa_recovery = NULL WHERE id = ?').run(req.user.id);
  audit(req.user.id, 'user', req.user.id, 'mfa_disable', null, null, req.ip);
  res.json({ ok: true });
});

router.get('/mfa', requireAuth, (req, res) => {
  const row = db.prepare('SELECT mfa_enabled_at, mfa_recovery FROM users WHERE id = ?').get(req.user.id);
  res.json({
    enabled: Boolean(row.mfa_enabled_at),
    enabledAt: row.mfa_enabled_at,
    recoveryLeft: row.mfa_enabled_at ? JSON.parse(row.mfa_recovery || '[]').length : 0,
    required: MFA_ROLES.includes(req.user.role) && getConfig().auth.requireAdminMfa,
    allowed: MFA_ALLOWED.includes(req.user.role),
  });
});

/** Public flags the login screen needs. */
router.get('/options', (_req, res) => {
  const cfg = getConfig();
  res.json({ otpLogin: cfg.auth.otpLogin, academyName: cfg.academyName, social: cfg.auth.socialLogin ? providerOptions() : { google: null, apple: null } });
});

export default router;
