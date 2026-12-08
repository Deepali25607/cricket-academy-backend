import crypto from 'node:crypto';

/**
 * Face-template handling (Module L, NFR-19/20).
 * - Only numeric embeddings are ever received; photos never leave the capturing device.
 * - Templates are encrypted with AES-256-GCM under FACE_KEY, a key separate from AUTH_SECRET.
 * - Matching happens server-side so templates are never sent to any client.
 */

export const EMBEDDING_MIN = 128;
export const EMBEDDING_MAX = 2048;

let warned = false;
function key() {
  const hex = process.env.FACE_KEY;
  if (hex && /^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
  if (process.env.NODE_ENV === 'production') throw new Error('FACE_KEY (64 hex chars) must be set in production');
  if (!warned) {
    console.warn('[face] FACE_KEY is not set; using an insecure development key.');
    warned = true;
  }
  return crypto.createHash('sha256').update('dev-only-face-key').digest();
}

export function encryptTemplate(vector) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(Buffer.from(Float32Array.from(vector).buffer)), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

export function decryptTemplate(payload) {
  const [iv, tag, data] = payload.split('.').map((s) => Buffer.from(s, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  const buf = Buffer.concat([decipher.update(data), decipher.final()]);
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

export function isEmbedding(v) {
  return (
    Array.isArray(v) &&
    v.length >= EMBEDDING_MIN &&
    v.length <= EMBEDDING_MAX &&
    v.every((x) => typeof x === 'number' && Number.isFinite(x))
  );
}

export function normalizeVec(v) {
  const n = Math.hypot(...v);
  return n ? Array.from(v, (x) => x / n) : Array.from(v);
}

/** Mean of L2-normalised samples, re-normalised: a stable template from 3–5 captures (FR-L01). */
export function averageTemplate(samples) {
  const dim = samples[0].length;
  const sum = new Array(dim).fill(0);
  for (const s of samples.map(normalizeVec)) for (let i = 0; i < dim; i++) sum[i] += s[i];
  return normalizeVec(sum);
}

export function cosine(a, b) {
  if (a.length !== b.length) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : -1;
}

/** Three-band decision (FR-L13): auto-mark, coach confirms, or fall back to manual. */
export function decide(similarity, { autoMatch, reviewMatch }) {
  if (similarity >= autoMatch) return 'auto';
  if (similarity >= reviewMatch) return 'review';
  return 'none';
}

/** Samples of one person should agree with each other; a low pair means a bad capture or two people. */
export function samplesConsistent(samples, min = 0.5) {
  for (let i = 0; i < samples.length; i++)
    for (let j = i + 1; j < samples.length; j++) if (cosine(samples[i], samples[j]) < min) return false;
  return true;
}
