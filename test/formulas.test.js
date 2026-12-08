import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, disciplineScore, overallScore, consistencyScore } from '../src/scoring/formulas.js';
import { DEFAULT_CONFIG } from '../src/defaults.js';

test('§8.2 rating 4 on a 1–5 scale normalises to 80%', () => {
  assert.equal(normalize(4, 5), 80);
});

test('§8.3 discipline score is the weighted average of parameter %', () => {
  const score = disciplineScore([
    { rating: 4, max: 5, weight: 1 }, // 80
    { rating: 3, max: 5, weight: 2 }, // 60
  ]);
  assert.ok(Math.abs(score - 66.6667) < 0.001);
});

test('§8.5 BRD worked example reproduces 86.25% (acceptance criterion 3)', () => {
  const overall = overallScore(
    { batting: 85, bowling: 78, fielding: 92, discipline: 90 },
    DEFAULT_CONFIG.roleWeights.default
  );
  assert.equal(overall, 86.25);
});

test('§8.5 role-based weights favour the primary discipline', () => {
  const cats = { batting: 90, bowling: 40, fielding: 70, discipline: 80 };
  const batsman = overallScore(cats, DEFAULT_CONFIG.roleWeights.batsman);
  const bowler = overallScore(cats, DEFAULT_CONFIG.roleWeights.bowler);
  assert.ok(batsman > bowler);
  assert.equal(batsman, 0.45 * 90 + 0.1 * 40 + 0.25 * 70 + 0.2 * 80);
});

test('missing categories are excluded rather than counted as zero', () => {
  const overall = overallScore({ batting: 80, bowling: null, fielding: 60, discipline: 100 }, DEFAULT_CONFIG.roleWeights.default);
  assert.equal(overall, 80);
});

test('§8.6 discipline & consistency uses 40/20/20/20 weights', () => {
  const s = consistencyScore({ attendance: 100, punctuality: 50, attitude: 80, drills: 0 }, DEFAULT_CONFIG.disciplineWeights);
  assert.equal(s, 0.4 * 100 + 0.2 * 50 + 0.2 * 80 + 0);
});
