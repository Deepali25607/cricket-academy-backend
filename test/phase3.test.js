import { test } from 'node:test';
import assert from 'node:assert/strict';

// These modules open the database on import; use a throwaway in-memory one.
process.env.DB_PATH = ':memory:';
const { assignFaces } = await import('../src/face/match.js');
const { calibrate } = await import('../src/scoring/calibration.js');

const rand = (n, seed) => {
  let s = seed;
  return Array.from({ length: n }, () => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5);
};
const jitter = (v, amount, seed) => {
  const noise = rand(v.length, seed);
  return v.map((x, i) => x + noise[i] * amount);
};
const CFG = { autoMatch: 0.62, reviewMatch: 0.5 };

test('group scan assigns each face to a different player, best pairs first', () => {
  const a = rand(256, 11);
  const b = rand(256, 22);
  const c = rand(256, 33);
  const candidates = [
    { studentId: 1, batchId: 9, vec: a },
    { studentId: 2, batchId: 9, vec: b },
    { studentId: 3, batchId: 7, vec: c }, // other batch: never assigned
  ];
  const probes = [jitter(b, 0.15, 5), jitter(a, 0.15, 6), jitter(c, 0.05, 7), rand(256, 99)];
  const out = assignFaces(probes, candidates, [9], CFG);
  assert.equal(out[0].studentId, 2);
  assert.equal(out[1].studentId, 1);
  assert.equal(out[2].studentId, null, 'players from other batches are not matched');
  assert.equal(out[3].studentId, null, 'a stranger is not matched');
  assert.equal(out[0].band, 'auto');
});

test('group scan never matches one player to two faces', () => {
  const a = rand(256, 44);
  const out = assignFaces([jitter(a, 0.1, 1), jitter(a, 0.3, 2)], [{ studentId: 1, batchId: 1, vec: a }], [1], CFG);
  assert.equal(out.filter((o) => o.studentId === 1).length, 1);
  assert.equal(out[0].studentId, 1, 'the closer face wins');
});

test('calibration flags a generous coach using paired ratings of the same players', () => {
  const rows = [];
  for (let student = 1; student <= 10; student++) {
    const ability = 50 + student * 3;
    for (let k = 0; k < 3; k++) {
      rows.push({ coach: 'fair', student, discipline: 'batting', score: ability + (k - 1) });
      rows.push({ coach: 'generous', student, discipline: 'batting', score: ability + 8 + (k - 1) });
    }
  }
  const { coaches } = calibrate(rows, { flagPoints: 5, minEvaluations: 15 });
  const generous = coaches.find((c) => c.coach === 'generous');
  const fair = coaches.find((c) => c.coach === 'fair');
  assert.equal(generous.method, 'paired');
  assert.equal(generous.offset, 8);
  assert.equal(generous.flag, 'lenient');
  assert.equal(fair.offset, -8);
  assert.equal(fair.flag, 'strict');
});

test('calibration needs enough ratings before flagging anyone', () => {
  const rows = [
    { coach: 'x', student: 1, discipline: 'bowling', score: 90 },
    { coach: 'y', student: 2, discipline: 'bowling', score: 40 },
  ];
  const { coaches } = calibrate(rows, { flagPoints: 5, minEvaluations: 15 });
  assert.ok(coaches.every((c) => c.flag === 'insufficient' && c.method === 'raw'));
});
