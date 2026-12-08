import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptTemplate, decryptTemplate, averageTemplate, cosine, decide, isEmbedding, samplesConsistent } from '../src/face/core.js';

const rand = (n, seed = 1) => {
  let s = seed;
  return Array.from({ length: n }, () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5);
};

test('template encryption round-trips and ciphertext reveals nothing readable', () => {
  const v = rand(1024);
  const ct = encryptTemplate(v);
  assert.ok(!ct.includes(String(v[0]).slice(0, 6)));
  const back = decryptTemplate(ct);
  assert.equal(back.length, 1024);
  assert.ok(Math.abs(back[10] - v[10]) < 1e-6);
});

test('tampered ciphertext is rejected (AES-GCM auth tag)', () => {
  const parts = encryptTemplate(rand(256)).split('.');
  const data = Buffer.from(parts[2], 'base64');
  data[0] ^= 1;
  parts[2] = data.toString('base64');
  assert.throws(() => decryptTemplate(parts.join('.')));
});

test('averaged template stays close to each sample of the same face', () => {
  const base = rand(512, 7);
  const samples = [1, 2, 3].map((k) => base.map((x, i) => x + rand(512, 100 + k)[i] * 0.2));
  const t = averageTemplate(samples);
  for (const s of samples) assert.ok(cosine(t, s) > 0.9);
  assert.ok(samplesConsistent(samples));
  assert.ok(cosine(t, rand(512, 999)) < 0.3);
});

test('decision bands follow FR-L13', () => {
  const cfg = { autoMatch: 0.62, reviewMatch: 0.5 };
  assert.equal(decide(0.8, cfg), 'auto');
  assert.equal(decide(0.55, cfg), 'review');
  assert.equal(decide(0.3, cfg), 'none');
});

test('embedding validation rejects junk', () => {
  assert.ok(isEmbedding(rand(1024)));
  assert.ok(!isEmbedding([1, 2, 3]));
  assert.ok(!isEmbedding(rand(1024).map((x, i) => (i === 5 ? NaN : x))));
  assert.ok(!isEmbedding('nope'));
});
