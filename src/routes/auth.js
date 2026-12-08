import { Router } from 'express';
import { db, nowIso, audit } from '../db.js';
import { getConfig } from '../config.js';
import { hashPassword, verifyPassword, signToken, verifyToken, loadUser, loadPlatformAdmin, requireAuth, mfaSetupRequired, MFA_ROLES, userStamp, adminStamp } from '../auth.js';
import { accountScopes, inScope, getTenant } from '../tenants.js';
import { currentTenant } from '../db.js';
import { pdb, pnow, paudit, platformSettings } from '../platform/store.js';
import { FEATURE_KEYS } from '../platform/plans.js';
import { providers } from '../notify.js';
import {
  newTotpSecret, verifyTotp, otpauthUri, newRecoveryCodes, sha256, normalizeRecovery, newSmsCode, normalizeMobile, seal, open,
} from '../mfa.js';
import { HttpError } from '../util.js';
import { PROVIDERS, providerOptions, newNonce, verifyIdToken, resolveUser, linkIdentity } from '../oauth.js';
import { requireFeature, tenantHasFeature } from '../tenants.js';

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
  const t = currentTenant();
  if (t) {
    const { storedStatus: _s, ...access } = t.access();
    u.org = { id: t.id, slug: t.slug, name: t.name };
    u.subscription = access;
    u.features = access.features;
    u.supportEmail = platformSettings().supportEmail;
  } else {
    u.features = FEATURE_KEYS;
  }
  return u;
}

function platformPayload(id) {
  const a = loadPlatformAdmin(id);
  return { ...a, platformName: platformSettings().platformName };
}

/** Look an account up in every academy. Returns [{ scope, user }]. */
function findAccounts(lookup) {
  const out = [];
  for (const scope of accountScopes()) {
    const found = inScope(scope, lookup);
    for (const user of [].concat(found ?? [])) out.push({ scope, user });
  }
  return out;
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
  const o = currentTenant()?.id;
  if (user.mfa_enabled_at) {
    return res.json({ mfaRequired: true, mfaToken: signToken({ uid: user.id, o, p: 'mfa', m: method }, MFA_TOKEN_SECONDS) });
  }
  finish(req, res, user, method);
}

function finish(req, res, user, method) {
  db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(nowIso(), user.id);
  if (method !== 'password' || MFA_ROLES.includes(user.role)) audit(user.id, 'user', user.id, 'login', null, { method }, req.ip);
  res.json({ token: signToken({ uid: user.id, o: currentTenant()?.id, s: userStamp(user.id) }), user: sessionPayload(user) });
}

/* ---------- Email + password (FR-A02, FR-A07) ---------- */

router.post('/login', (req, res) => {
  const { email, password, academy } = req.body ?? {};
  if (!email || !password) throw new HttpError(400, 'Email and password are required');
  limit(req, 'login', 60, 15 * 60000);
  const em = String(email).trim();
  const invalid = new HttpError(401, 'Invalid email or password');

  // The software owner signs in to the platform console.
  const owner = pdb.prepare('SELECT * FROM platform_admins WHERE email = ?').get(em);
  if (owner) return platformLogin(req, res, owner, String(password), invalid);

  // Academy accounts: the same email may exist in more than one academy.
  let found = findAccounts(() => db.prepare("SELECT * FROM users WHERE email = ? AND status = 'active'").get(em));
  if (academy) found = found.filter((f) => f.scope?.slug === academy);
  if (!found.length) throw invalid;
  const open = found.filter((f) => !isLocked(f.user));
  if (!open.length) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);
  const matches = open.filter((f) => verifyPassword(String(password), f.user.password_hash));
  if (matches.length > 1)
    return res.status(409).json({
      error: 'This email is used in more than one academy. Choose the academy to sign in to.',
      code: 'choose_academy',
      academies: matches.map((m) => ({ slug: m.scope.slug, name: m.scope.name })),
    });
  if (!matches.length) {
    for (const f of open) inScope(f.scope, () => recordFailure(f.user));
    throw invalid;
  }
  inScope(matches[0].scope, () => completeLogin(req, res, matches[0].user, 'password'));
});

function platformLogin(req, res, owner, password, invalid) {
  if (owner.status !== 'active') throw invalid;
  if (owner.locked_until && Date.parse(owner.locked_until) > Date.now()) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);
  if (!verifyPassword(password, owner.password_hash)) {
    const attempts = owner.failed_attempts + 1;
    const lock = attempts >= MAX_ATTEMPTS ? new Date(Date.now() + LOCK_MINUTES * 60000).toISOString() : null;
    pdb.prepare('UPDATE platform_admins SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : attempts, lock, owner.id);
    throw invalid;
  }
  pdb.prepare('UPDATE platform_admins SET failed_attempts = 0, locked_until = NULL, last_login = ? WHERE id = ?').run(pnow(), owner.id);
  paudit(owner.id, 'admin', owner.id, 'login', null, { method: 'password' }, req.ip);
  res.json({ token: signToken({ pa: owner.id, s: adminStamp(owner.id) }), user: platformPayload(owner.id) });
}

/* ---------- Mobile number + one-time SMS code (FR-A02) ---------- */

router.post('/otp/request', async (req, res) => {
  limit(req, 'otp-req', 10, 15 * 60000);
  const mobile = normalizeMobile(req.body?.mobile);
  if (!mobile) throw new HttpError(400, 'Enter a 10-digit mobile number');

  // The same reply whether or not the number is registered, so numbers can't be probed.
  const reply = { ok: true, message: 'If this number is registered, a 6-digit code is on its way.', expiresInMinutes: 5 };
  const found = findAccounts(() =>
    db
      .prepare("SELECT * FROM users WHERE status = 'active' AND mobile IS NOT NULL")
      .all()
      .filter((u) => normalizeMobile(u.mobile) === mobile)
  );
  // A number shared by two accounts (e.g. parent and child, or two academies) can't tell us who is signing in.
  if (found.length !== 1) return res.json(reply);
  return inScope(found[0].scope, () => sendOtp(req, res, found[0].user, reply));
});

async function sendOtp(req, res, user, reply) {
  const cfg = getConfig().auth;
  if (!cfg.otpLogin) throw new HttpError(403, 'Sign-in with a mobile code is turned off for your academy');
  reply.expiresInMinutes = cfg.otpMinutes;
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
}

router.post('/otp/verify', (req, res) => {
  limit(req, 'otp-verify', 20, 15 * 60000);
  const mobile = normalizeMobile(req.body?.mobile);
  const code = String(req.body?.code ?? '').trim();
  const invalid = new HttpError(401, 'That code is wrong or has expired');
  if (!mobile || !/^\d{6}$/.test(code)) throw invalid;

  // The account in whichever academy holds a live code for this number.
  const found = findAccounts(() =>
    db
      .prepare("SELECT * FROM users WHERE status = 'active' AND mobile IS NOT NULL")
      .all()
      .filter((u) => normalizeMobile(u.mobile) === mobile && db.prepare('SELECT 1 FROM otp_codes WHERE user_id = ? AND used_at IS NULL').get(u.id))
  );
  if (found.length !== 1) throw invalid;
  return inScope(found[0].scope, () => verifyOtp(req, res, found[0].user, code, invalid));
});

function verifyOtp(req, res, user, code, invalid) {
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
}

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
  limit(req, 'oauth', 20, 15 * 60000);
  const identity = await identityFrom(req, provider);
  const label = PROVIDERS[provider].label;
  // Only academies whose plan and settings allow it.
  const found = findAccounts(() => {
    if (!tenantHasFeature('social_login') || !getConfig().auth.socialLogin) return null;
    const u = resolveUser(provider, identity);
    return u && u.status === 'active' ? u : null;
  });
  if (!found.length)
    throw new HttpError(
      401,
      `No active academy account uses this ${label} account. Sign in with your email or mobile, then connect ${label} under Account & security.`
    );
  if (found.length > 1) throw new HttpError(409, `This ${label} account matches accounts in more than one academy. Sign in with your email instead.`);
  inScope(found[0].scope, () => {
    const user = found[0].user;
    if (isLocked(user)) throw new HttpError(423, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);
    if (linkIdentity(provider, identity, user.id)) audit(user.id, 'user', user.id, 'oauth_link', null, { provider, via: 'email match' }, req.ip);
    db.prepare('UPDATE oauth_links SET last_used_at = ? WHERE provider = ? AND subject = ?').run(nowIso(), provider, identity.subject);
    // Two-step sign-in still applies: a provider account replaces the password, not the authenticator.
    completeLogin(req, res, user, provider);
  });
});

router.get('/oauth/links', requireAuth, academyOnly, (req, res) => {
  if (!tenantHasFeature('social_login')) return res.json({ links: [], providers: { google: null, apple: null }, enabled: false });
  const links = db.prepare('SELECT provider, email, created_at, last_used_at FROM oauth_links WHERE user_id = ?').all(req.user.id);
  res.json({ links, providers: providerOptions(), enabled: getConfig().auth.socialLogin });
});

router.post('/oauth/:provider/link', requireAuth, academyOnly, requireFeature('social_login'), async (req, res) => {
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

router.delete('/oauth/:provider', requireAuth, academyOnly, (req, res) => {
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
  const tenant = payload.o ? getTenant(payload.o) : null;
  if (payload.o && !tenant) throw new HttpError(401, 'Your sign-in timed out. Start again.');
  return inScope(tenant, () => verifyMfaStep(req, res, payload));
});

function verifyMfaStep(req, res, payload) {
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
}

/* ---------- Session ---------- */

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user.platform ? platformPayload(req.user.id) : sessionPayload(req.user) });
});

router.post('/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  if (req.user.platform) {
    const row = pdb.prepare('SELECT password_hash FROM platform_admins WHERE id = ?').get(req.user.id);
    if (!verifyPassword(String(currentPassword ?? ''), row.password_hash)) throw new HttpError(400, 'Current password is incorrect');
    if (!newPassword || String(newPassword).length < 10) throw new HttpError(400, 'New password must be at least 10 characters');
    pdb.prepare('UPDATE platform_admins SET password_hash = ? WHERE id = ?').run(hashPassword(String(newPassword)), req.user.id);
    paudit(req.user.id, 'admin', req.user.id, 'password_change', null, null, req.ip);
    // Other devices are signed out; this one gets a fresh session.
    return res.json({ ok: true, token: signToken({ pa: req.user.id, s: adminStamp(req.user.id) }) });
  }
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(String(currentPassword ?? ''), row.password_hash)) throw new HttpError(400, 'Current password is incorrect');
  if (!newPassword || String(newPassword).length < 8) throw new HttpError(400, 'New password must be at least 8 characters');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(newPassword)), req.user.id);
  audit(req.user.id, 'user', req.user.id, 'password_change', null, null, req.ip);
  res.json({ ok: true, token: signToken({ uid: req.user.id, o: currentTenant()?.id, s: userStamp(req.user.id) }) });
});

/* ---------- Two-step sign-in setup (any staff account; required for admins if the academy says so) ---------- */

const MFA_ALLOWED = ['coach', 'admin', 'manager'];

/** Academy-account routes; the platform owner's account lives elsewhere. */
function academyOnly(req, _res, next) {
  if (req.user.platform) return next(new HttpError(400, 'Not available for the platform owner account'));
  next();
}

router.post('/mfa/setup', requireAuth, academyOnly, (req, res) => {
  if (!MFA_ALLOWED.includes(req.user.role)) throw new HttpError(403, 'Two-step sign-in is for staff accounts');
  if (req.user.mfaEnabled) throw new HttpError(409, 'Two-step sign-in is already on');
  const secret = newTotpSecret();
  // Stored sealed but not active until a code from the app proves it was added.
  db.prepare('UPDATE users SET mfa_secret = ?, mfa_last_step = NULL WHERE id = ?').run(seal(secret), req.user.id);
  res.json({ secret, uri: otpauthUri(secret, req.user.email, getConfig().academyName) });
});

router.post('/mfa/enable', requireAuth, academyOnly, (req, res) => {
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

router.post('/mfa/disable', requireAuth, academyOnly, (req, res) => {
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
  if (req.user.platform) return res.json({ enabled: false, allowed: false, required: false, recoveryLeft: 0 });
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
  // Academy-level switches (mobile codes, Google/Apple) are applied once the account is found.
  res.json({ otpLogin: true, academyName: platformSettings().platformName, social: providerOptions() });
});

export default router;
