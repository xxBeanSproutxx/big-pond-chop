'use strict';
// Stage 8A: duration-limited fetch, Young-Verhagen equilibrium, stateful wave
// energy + lake-wide 99th-percentile steepness. Plain node + assert.
// Run: node tests/wave-state.test.js
const assert = require('assert');
const wm = require('../src/wave-math');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}

console.log('\n== [1] durationLimitedFetch ==');
check('monotonic in duration', () => {
  const a = wm.durationLimitedFetch(10, 1800);
  const b = wm.durationLimitedFetch(10, 3600);
  const c = wm.durationLimitedFetch(10, 7200);
  assert.ok(a < b && b < c, `${a} < ${b} < ${c}`);
});
check('U_A=10, t=3600 matches the SPM 3-36 rearrangement', () => {
  const f = wm.durationLimitedFetch(10, 3600);
  // Closed form: (U^2/g) * (g t / (68.8 U))^1.5. Note: the mandated formula
  // yields ~3.75 km for these inputs, not the ~12.6 km quoted in the phase brief.
  const expect = (100 / 9.81) * Math.pow((9.81 * 3600) / (68.8 * 10), 1.5);
  console.log(`       F_eq(U_A=10,t=3600) = ${(f / 1000).toFixed(3)} km`);
  assert.ok(Math.abs(f - expect) <= 0.1 * expect, `got ${f} want ~${expect}`);
});
check('long duration exceeds 100 km', () => {
  assert.ok(wm.durationLimitedFetch(10, 86400) > 100000, 'one day of 10 m/s wind');
});
check('zero / non-finite guards return 0, Infinity duration means no limit', () => {
  assert.strictEqual(wm.durationLimitedFetch(0, 3600), 0);
  assert.strictEqual(wm.durationLimitedFetch(10, 0), 0);
  assert.strictEqual(wm.durationLimitedFetch(NaN, 3600), 0);
  assert.strictEqual(wm.durationLimitedFetch(10, Infinity), Infinity);
});
check('very long duration is finite and far exceeds 1e7 m', () => {
  const f = wm.durationLimitedFetch(10, 1e12);
  assert.ok(Number.isFinite(f), `got ${f}`);
  assert.ok(f > 1e7, `got ${f}`);
});

console.log('\n== [2] youngVerhagenHs ==');
check('monotonic in wind speed', () => {
  const a = wm.youngVerhagenHs(5, 12000, 6.1);
  const b = wm.youngVerhagenHs(10, 12000, 6.1);
  const c = wm.youngVerhagenHs(15, 12000, 6.1);
  assert.ok(a < b && b < c, `${a} < ${b} < ${c}`);
});
check('monotonic in fetch', () => {
  const a = wm.youngVerhagenHs(10, 5000, 6.1);
  const b = wm.youngVerhagenHs(10, 12000, 6.1);
  const c = wm.youngVerhagenHs(10, 30000, 6.1);
  assert.ok(a < b && b < c, `${a} < ${b} < ${c}`);
});
check('finite at ordinary inputs and 0 at U=0', () => {
  const v = wm.youngVerhagenHs(10, 12000, 6.1);
  assert.ok(Number.isFinite(v) && v > 0, `Hs ${v}`);
  assert.strictEqual(wm.youngVerhagenHs(0, 12000, 6.1), 0);
});

console.log('\n== [3] integrateWaveState ==');
function steady(mph, dir, frames) {
  const out = [];
  for (let i = 0; i < frames; i++) out.push({ speedMph: mph, dirTrueDeg: dir });
  return out;
}
check('steady 20 mph 315 for 6 h -> state wind within 19.6-20.4', () => {
  const s = steady(20, 315, 24);
  wm.integrateWaveState(s);
  const last = s[s.length - 1].waveWindMph;
  console.log(`       final waveWindMph ${last.toFixed(4)}`);
  assert.ok(last >= 19.6 && last <= 20.4, `waveWindMph ${last}`);
});
check('ramp 5 -> 25 mph over 2 h then steady 2 h', () => {
  const s = [];
  for (let i = 0; i < 16; i++) s.push({ speedMph: 5 + (20 * i) / 15, dirTrueDeg: 315 });
  for (let i = 0; i < 8; i++) s.push({ speedMph: 25, dirTrueDeg: 315 });
  wm.integrateWaveState(s);
  const min = Math.min(...s.map((e) => e.waveWindMph));
  const last = s[s.length - 1].waveWindMph;
  console.log(`       min waveWindMph ${min.toFixed(3)}, final ${last.toFixed(3)}`);
  assert.ok(min < 15, `min ${min}`);
  assert.ok(last > 23, `final ${last}`);
});
check('drop 25 -> 5 mph: state wind high then decays for >= 4 frames', () => {
  const s = [];
  for (let i = 0; i < 8; i++) s.push({ speedMph: 25, dirTrueDeg: 315 });
  for (let i = 0; i < 32; i++) s.push({ speedMph: 5, dirTrueDeg: 315 });
  wm.integrateWaveState(s);
  const first = s[8].waveWindMph;
  console.log(`       first post-drop waveWindMph ${first.toFixed(3)}`);
  assert.ok(first > 15, `first ${first}`);
  let run = 0, best = 0;
  for (let i = 9; i < s.length; i++) {
    if (s[i].waveWindMph < s[i - 1].waveWindMph) { run++; if (run > best) best = run; }
    else run = 0;
  }
  const last = s[s.length - 1].waveWindMph;
  console.log(`       longest decreasing run ${best}, last waveWindMph ${last.toFixed(3)}`);
  assert.ok(best >= 4, `longest decreasing run ${best}`);
  assert.ok(last < 10, `last ${last}`);
});
check('gradual veer 315 -> 355 in 10 deg steps: no reset cliff', () => {
  const s = [];
  for (const dir of [315, 325, 335, 345, 355]) {
    for (let i = 0; i < 2; i++) s.push({ speedMph: 20, dirTrueDeg: dir });
  }
  wm.integrateWaveState(s);
  let maxDelta = 0;
  for (let i = 1; i < s.length; i++) {
    maxDelta = Math.max(maxDelta, Math.abs(s[i].waveWindMph - s[i - 1].waveWindMph));
  }
  console.log(`       max adjacent |waveWindMph delta| ${maxDelta.toFixed(4)}`);
  assert.ok(maxDelta < 2.0, `max delta ${maxDelta}`);
});
check('mutates in place and returns the same array', () => {
  const s = steady(10, 315, 3);
  assert.strictEqual(wm.integrateWaveState(s), s);
  assert.ok(s.every((e) => Number.isFinite(e.waveScale) && Number.isFinite(e.waveHsFt)));
});
check('non-finite input -> state wind finite on both entries', () => {
  const s = [{ speedMph: NaN, dirTrueDeg: 315 }, { speedMph: 20, dirTrueDeg: 315 }];
  wm.integrateWaveState(s);
  assert.strictEqual(s[0].waveScale, 1);
  assert.ok(s[1].waveScale >= 0.20 && s[1].waveScale <= 1.75);
  assert.ok(Number.isFinite(s[0].waveWindMph), `s0 ${s[0].waveWindMph}`);
  assert.ok(Number.isFinite(s[1].waveWindMph), `s1 ${s[1].waveWindMph}`);
});

console.log('\n== [4] lakeMaxSteepness ==');
check('1 ft in 2 ft water beside 5 ft in 40 ft -> > 0.05 (opts lowered)', () => {
  const afterKs = Float64Array.from([1.0, 5.0]);
  const ts = Float64Array.from([2.0, 6.0]);
  const depth = new Uint16Array([8, 160]); // 2 ft, 40 ft (0.25 ft units)
  const v = wm.lakeMaxSteepness(afterKs, ts, depth, { minHsFt: 0.5, minDepthFt: 1 });
  console.log(`       lake-wide 99th pct H/L ${v.toFixed(4)}`);
  assert.ok(v > 0.05, `H/L ${v}`);
  assert.ok(v <= 0.2, `H/L ${v} over the bucket ceiling`);
});
check('default filter keeps only the 5 ft in 40 ft cell -> < 0.05', () => {
  const afterKs = Float64Array.from([1.0, 5.0]);
  const ts = Float64Array.from([2.0, 6.0]);
  const depth = new Uint16Array([8, 160]); // 2 ft, 40 ft (0.25 ft units)
  const v = wm.lakeMaxSteepness(afterKs, ts, depth);
  console.log(`       default-filter H/L ${v.toFixed(4)}`);
  assert.ok(v < 0.05, `H/L ${v}`);
});
check('all cells below 1.5 ft Hs -> 0', () => {
  assert.strictEqual(
    wm.lakeMaxSteepness(Float64Array.from([0.5, 1.0]), Float64Array.from([3, 6]),
      Uint16Array.from([160, 160])), 0);
});
check('empty and short arrays return 0', () => {
  assert.strictEqual(wm.lakeMaxSteepness(new Float64Array(0), new Float64Array(0), new Uint16Array(0)), 0);
  assert.strictEqual(
    wm.lakeMaxSteepness(Float64Array.from([1]), new Float64Array(0), Uint16Array.from([8])), 0);
});
check('land / zero-depth / zero-period cells are skipped', () => {
  // The valid 2 ft Hs cell has 40 ft depth and T=0, so it is skipped by the period guard.
  const v = wm.lakeMaxSteepness(
    Float64Array.from([2, 2, 2]),
    Float64Array.from([3, 3, 0]),
    Uint16Array.from([65535, 0, 160]));
  assert.strictEqual(v, 0);
});

console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exitCode = failures === 0 ? 0 : 1;
