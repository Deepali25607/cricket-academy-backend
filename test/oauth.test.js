import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// Throwaway database; providers configured with test client IDs.
process.env.DB_PATH = ':memory:';
process.env.DISABLE_JOBS = '1';
process.env.GOOGLE_CLIENT_ID = 'test-google-client';
process.env.APPLE_CLIENT_ID = 'com.test.web';

const express = (await import('express')).default;
const { db } = await import('../src/db.js');
const { seed, DEMO_PASSWORD } = await import('../src/seed.js');
const { setJwksFetcher, verifyIdToken, newNonce } = await import('../src/oauth.js');
const authRoutes = (await import('../src/routes/auth.js')).default;

// A local RSA key stands in for Google's and Apple's signing keys.
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
setJwksFetcher(async () => ({ keys: [jwk] }));

function idToken(claims, { kid = 'k1', key = privateKey } = {}) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = enc({ alg: 'RS256', kid, typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const body = enc({ iss: 'https://accounts.google.com', aud: 'test-google-client', iat: now, exp: now + 3600, ...claims });
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${sig}`;
}

let server, base;
before(async () => {
  seed();
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}/api/auth`;
});
after(() => server?.close());

const post = async (path, body, token) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const nonce = async () => (await fetch(base + '/oauth/nonce')).json();

test('login screen learns which providers are set up', async () => {
  const o = await (await fetch(base + '/options')).json();
  assert.equal(o.social.google.clientId, 'test-google-client');
  assert.equal(o.social.apple.clientId, 'com.test.web');
});

test('a verified Google email signs in the matching academy account, once per nonce', async () => {
  const n = await nonce();
  const tok = idToken({ sub: 'g-parent', email: 'Parent@academy.test', email_verified: true, nonce: n.nonce });
  const r = await post('/oauth/google', { idToken: tok, nonceToken: n.nonceToken });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.email, 'parent@academy.test');
  assert.ok(db.prepare("SELECT 1 FROM oauth_links WHERE provider = 'google' AND subject = 'g-parent'").get(), 'linked on first use');
  // The same token and nonce can't be used twice.
  const again = await post('/oauth/google', { idToken: tok, nonceToken: n.nonceToken });
  assert.equal(again.status, 401);
});

test('rejects bad signatures, wrong audience, expired tokens, unverified or unknown emails', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const cases = [
    [{ sub: 'x1', email: 'coach@academy.test', email_verified: true }, { key: other }],
    [{ sub: 'x2', email: 'coach@academy.test', email_verified: true, aud: 'someone-else' }],
    [{ sub: 'x3', email: 'coach@academy.test', email_verified: true, exp: Math.floor(Date.now() / 1000) - 600 }],
    [{ sub: 'x4', email: 'coach@academy.test', email_verified: false }],
    [{ sub: 'x5', email: 'stranger@gmail.com', email_verified: true }],
    [{ sub: 'x6', email: 'coach@academy.test', email_verified: true, iss: 'https://evil.example' }],
  ];
  for (const [claims, opts] of cases) {
    const n = await nonce();
    const r = await post('/oauth/google', { idToken: idToken({ nonce: n.nonce, ...claims }, opts), nonceToken: n.nonceToken });
    assert.equal(r.status, 401, `${claims.sub} should fail`);
  }
  // A token minted for a different nonce is refused.
  const a = await nonce();
  const b = await nonce();
  const r = await post('/oauth/google', { idToken: idToken({ sub: 'x7', email: 'coach@academy.test', email_verified: true, nonce: a.nonce }), nonceToken: b.nonceToken });
  assert.equal(r.status, 401);
});

test('two-step sign-in still applies after Google', async () => {
  db.prepare("UPDATE users SET mfa_enabled_at = datetime('now'), mfa_secret = 'x' WHERE email = 'admin@academy.test'").run();
  const n = await nonce();
  const r = await post('/oauth/google', { idToken: idToken({ sub: 'g-admin', email: 'admin@academy.test', email_verified: true, nonce: n.nonce }), nonceToken: n.nonceToken });
  assert.equal(r.status, 200);
  assert.equal(r.body.mfaRequired, true);
  assert.equal(r.body.token, undefined);
});

test('a signed-in user connects an Apple ID with a private relay email, then signs in with it', async () => {
  const login = await post('/login', { email: 'coach@academy.test', password: DEMO_PASSWORD });
  const n = await nonce();
  const appleTok = (nn) =>
    idToken({ iss: 'https://appleid.apple.com', aud: 'com.test.web', sub: 'apple-coach', email: 'x7f3@privaterelay.appleid.com', email_verified: 'true', nonce: nn });
  // Before linking, the relay address matches nobody.
  const n0 = await nonce();
  assert.equal((await post('/oauth/apple', { idToken: appleTok(n0.nonce), nonceToken: n0.nonceToken })).status, 401);
  const link = await post('/oauth/apple/link', { idToken: appleTok(n.nonce), nonceToken: n.nonceToken }, login.body.token);
  assert.equal(link.status, 200, JSON.stringify(link.body));
  // Apple may hash the nonce; both forms are accepted.
  const n2 = await nonce();
  const hashed = crypto.createHash('sha256').update(n2.nonce).digest('hex');
  const r = await post('/oauth/apple', { idToken: appleTok(hashed), nonceToken: n2.nonceToken });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.email, 'coach@academy.test');
  // The same Apple ID can't be connected to a second account.
  const other = await post('/login', { email: 'parent@academy.test', password: DEMO_PASSWORD });
  const n3 = await nonce();
  assert.equal((await post('/oauth/apple/link', { idToken: appleTok(n3.nonce), nonceToken: n3.nonceToken }, other.body.token)).status, 409);
});

test('deactivated accounts and the academy setting block provider sign-in', async () => {
  db.prepare("UPDATE users SET status = 'inactive' WHERE email = 'student@academy.test'").run();
  let n = await nonce();
  let r = await post('/oauth/google', { idToken: idToken({ sub: 'g-st', email: 'student@academy.test', email_verified: true, nonce: n.nonce }), nonceToken: n.nonceToken });
  assert.equal(r.status, 401);
  db.prepare("INSERT INTO config (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ auth: { socialLogin: false } }));
  n = await nonce();
  r = await post('/oauth/google', { idToken: idToken({ sub: 'g-parent', email: 'parent@academy.test', email_verified: true, nonce: n.nonce }), nonceToken: n.nonceToken });
  // The academy is skipped, so the account is simply not found.
  assert.equal(r.status, 401);
  db.prepare("DELETE FROM config WHERE key = 'settings'").run();
});

test('unknown signing key id is refused without crashing', async () => {
  const { nonce: nn, nonceToken } = newNonce();
  await assert.rejects(verifyIdToken('google', idToken({ sub: 'z', nonce: nn }, { kid: 'nope' }), nonceToken), /did not work/);
});
