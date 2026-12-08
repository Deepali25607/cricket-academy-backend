import crypto from 'node:crypto';

/**
 * Authenticator-app codes (RFC 6238 TOTP, SHA-1, 30 s, 6 digits) for two-step sign-in (§12 "MFA for admins"),
 * plus helpers for one-time SMS codes (FR-A02). Pure functions, so they are unit-tested directly.
 */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

/** HOTP value for one counter step (RFC 4226). */
export function hotp(secretB32, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1e6).padStart(6, '0');
}

export const totpStep = (ms = Date.now()) => Math.floor(ms / 30000);

/**
 * Checks a 6-digit code within ±1 step of clock drift. Returns the matched step, or null.
 * Steps at or before lastStep are refused so a code can't be replayed.
 */
export function verifyTotp(secretB32, code, { now = Date.now(), lastStep = null } = {}) {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const step = totpStep(now);
  for (const s of [step, step - 1, step + 1]) {
    if (lastStep != null && s <= lastStep) continue;
    const expected = hotp(secretB32, s);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(c))) return s;
  }
  return null;
}

export const otpauthUri = (secret, account, issuer) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

/** Recovery codes: shown once, stored as SHA-256 hashes. */
export function newRecoveryCodes(n = 8) {
  return Array.from({ length: n }, () => {
    const hex = crypto.randomBytes(5).toString('hex');
    return `${hex.slice(0, 5)}-${hex.slice(5)}`;
  });
}

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const normalizeRecovery = (s) => String(s ?? '').trim().toLowerCase().replace(/[^a-f0-9]/g, '');

/** Six random digits for an SMS login code. */
export const newSmsCode = () => String(crypto.randomInt(0, 1e6)).padStart(6, '0');

/** Indian mobile numbers are matched on their last 10 digits, so "+91 98765 43210" = "9876543210". */
export function normalizeMobile(m) {
  const digits = String(m ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

/* ---------- Secret box for the TOTP seed (AES-256-GCM, key derived from AUTH_SECRET) ---------- */

const boxKey = () => crypto.createHash('sha256').update(`mfa:${process.env.AUTH_SECRET || 'dev-only-insecure-secret'}`).digest();

export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', boxKey(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}

export function open(sealed) {
  const [iv, tag, enc] = String(sealed).split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', boxKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
