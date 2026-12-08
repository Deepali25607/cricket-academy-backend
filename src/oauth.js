import crypto from 'node:crypto';
import { db } from './db.js';
import { signToken, verifyToken } from './auth.js';

/**
 * Sign in with Google or Apple. The browser gets an ID token (a signed JWT) from the provider;
 * we verify it here with the provider's published keys. No client secret is needed and no
 * provider access token is ever stored. A provider only signs in people who already have an
 * academy account: matched by a previous link, or by the provider's verified email.
 *
 * Turned on per provider by setting its client ID in the environment:
 *   GOOGLE_CLIENT_ID  – OAuth 2.0 Web client ID from Google Cloud Console
 *   APPLE_CLIENT_ID   – Services ID from Apple Developer (Sign in with Apple for the web)
 *   APPLE_REDIRECT_URI – the return URL registered on that Services ID (popup mode still needs one)
 */

db.exec(`
CREATE TABLE IF NOT EXISTS oauth_links (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  UNIQUE (provider, subject),
  UNIQUE (provider, user_id)
);
`);

export const PROVIDERS = {
  google: {
    label: 'Google',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    clientId: () => process.env.GOOGLE_CLIENT_ID || null,
  },
  apple: {
    label: 'Apple',
    issuers: ['https://appleid.apple.com'],
    jwks: 'https://appleid.apple.com/auth/keys',
    clientId: () => process.env.APPLE_CLIENT_ID || null,
  },
};

/** What the login screen needs to show the buttons; null when a provider isn't configured. */
export function providerOptions() {
  return {
    google: PROVIDERS.google.clientId() ? { clientId: PROVIDERS.google.clientId() } : null,
    apple: PROVIDERS.apple.clientId()
      ? { clientId: PROVIDERS.apple.clientId(), redirectUri: process.env.APPLE_REDIRECT_URI || null }
      : null,
  };
}

/* ---------- Provider signing keys (cached; refetched when a new key id appears) ---------- */

const keyCache = new Map(); // provider -> { at, keys: Map(kid -> KeyObject) }
let fetchJwks = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`JWKS ${r.status}`);
  return r.json();
};
/** Tests swap the network fetch for local keys. */
export const setJwksFetcher = (fn) => {
  fetchJwks = fn;
  keyCache.clear();
};

async function signingKey(provider, kid) {
  const cached = keyCache.get(provider);
  const fresh = cached && Date.now() - cached.at < 60 * 60 * 1000;
  // An unknown key id may mean the provider rotated keys; refetch at most once a minute.
  if (fresh && (cached.keys.has(kid) || Date.now() - cached.at < 60 * 1000)) return cached.keys.get(kid);
  const { keys = [] } = await fetchJwks(PROVIDERS[provider].jwks);
  const map = new Map();
  for (const jwk of keys) if (jwk.kty === 'RSA' && jwk.kid) map.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
  keyCache.set(provider, { at: Date.now(), keys: map });
  return map.get(kid);
}

/* ---------- Nonces: tie each ID token to one sign-in attempt on this server ---------- */

const NONCE_SECONDS = 10 * 60;
const usedNonces = new Map(); // nonce -> expiry ms

export function newNonce() {
  const nonce = crypto.randomBytes(18).toString('base64url');
  return { nonce, nonceToken: signToken({ p: 'oauth-nonce', n: nonce }, NONCE_SECONDS) };
}

function takeNonce(nonceToken, claim) {
  const payload = verifyToken(nonceToken);
  if (!payload || payload.p !== 'oauth-nonce') return false;
  const n = payload.n;
  // Google returns the nonce as given; some Apple flows return its SHA-256.
  const sha = crypto.createHash('sha256').update(n).digest('hex');
  if (claim !== n && claim !== sha) return false;
  const now = Date.now();
  for (const [k, exp] of usedNonces) if (exp < now) usedNonces.delete(k);
  if (usedNonces.has(n)) return false;
  usedNonces.set(n, now + NONCE_SECONDS * 1000);
  return true;
}

/* ---------- ID token verification ---------- */

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/**
 * Verify a provider ID token. Returns { subject, email, emailVerified, name } or throws an Error
 * with a user-safe message. `now` is injectable for tests.
 */
export async function verifyIdToken(provider, idToken, nonceToken, { now = Date.now() } = {}) {
  const p = PROVIDERS[provider];
  const clientId = p?.clientId();
  if (!clientId) throw new Error(`Sign-in with ${p?.label ?? provider} is not set up`);
  const parts = String(idToken ?? '').split('.');
  if (parts.length !== 3) throw new Error('That sign-in did not work. Try again.');
  let header, claims;
  try {
    header = b64json(parts[0]);
    claims = b64json(parts[1]);
  } catch {
    throw new Error('That sign-in did not work. Try again.');
  }
  if (header.alg !== 'RS256' || !header.kid) throw new Error('That sign-in did not work. Try again.');
  const key = await signingKey(provider, header.kid);
  if (!key) throw new Error('That sign-in did not work. Try again.');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('That sign-in did not work. Try again.');

  const secs = Math.floor(now / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!p.issuers.includes(claims.iss) || !aud.includes(clientId)) throw new Error('That sign-in was meant for another app');
  if (typeof claims.exp !== 'number' || claims.exp < secs - 60) throw new Error('That sign-in expired. Try again.');
  if (typeof claims.iat === 'number' && claims.iat > secs + 300) throw new Error('That sign-in did not work. Try again.');
  if (!claims.sub) throw new Error('That sign-in did not work. Try again.');
  if (!takeNonce(nonceToken, claims.nonce)) throw new Error('That sign-in expired or was already used. Try again.');

  return {
    subject: String(claims.sub),
    email: claims.email ? String(claims.email).toLowerCase() : null,
    // Apple sends "true" as a string.
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    name: claims.name ?? null,
  };
}

/** The academy account this identity belongs to, or null. Links on first match by verified email. */
export function resolveUser(provider, identity) {
  const link = db.prepare('SELECT user_id FROM oauth_links WHERE provider = ? AND subject = ?').get(provider, identity.subject);
  if (link) return db.prepare('SELECT * FROM users WHERE id = ?').get(link.user_id) ?? null;
  if (!identity.email || !identity.emailVerified) return null;
  const users = db.prepare('SELECT * FROM users WHERE lower(email) = ?').all(identity.email);
  if (users.length !== 1) return null;
  const user = users[0];
  // The account already uses a different identity from this provider: don't silently swap it.
  if (db.prepare('SELECT 1 FROM oauth_links WHERE provider = ? AND user_id = ?').get(provider, user.id)) return null;
  return user;
}

export function linkIdentity(provider, identity, userId) {
  const taken = db.prepare('SELECT user_id FROM oauth_links WHERE provider = ? AND subject = ?').get(provider, identity.subject);
  if (taken && taken.user_id !== userId) throw Object.assign(new Error(`This ${PROVIDERS[provider].label} account is already connected to someone else`), { status: 409 });
  if (taken) return false;
  db.prepare('DELETE FROM oauth_links WHERE provider = ? AND user_id = ?').run(provider, userId);
  db.prepare('INSERT INTO oauth_links (provider, subject, user_id, email, created_at) VALUES (?,?,?,?,?)').run(
    provider,
    identity.subject,
    userId,
    identity.email,
    new Date().toISOString()
  );
  return true;
}
