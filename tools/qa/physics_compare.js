'use strict';
// Phase 8E part 1: old-vs-new physics comparison harness. Read-only, no deps.
// Run from the repo root: node tools/qa/physics_compare.js
const fs = require('fs');
const path = require('path');
const { decodeTables } = require('../../src/tables');
const { G, FT } = require('../../src/wave-math');
const wm = require('../../src/wave-math');
const wind = require('../../src/wind');
const { computeFrame } = require('../../src/render');

const ROOT = path.join(__dirname, '..', '..');
const BIN = path.join(ROOT, 'public', 'tables.v1.bin');
const GOLDEN = path.join(ROOT, 'tests', 'fixtures', 'golden.json');

const tables = decodeTables(fs.readFileSync(BIN));
const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
const fx = golden.deep_mud_basin;
const F_m = fx.F_mi * 1609.34;
const DPATH_FT = fx.dpath_ft;
const DLOCAL_FT = fx.dlocal_ft;

// SPM point (3-39)/(3-40) with a pluggable fetch rule. Returns {Hs_ft, T_s}.
function point(U_mph, F, dpath_ft, t_s, durationLimited) {
  const U_mps = U_mph * 0.44704;
  const U_A = 0.71 * Math.pow(U_mps, 1.23);
  const F_used = Math.min(F, durationLimited ? wm.durationLimitedFetch(U_A, t_s) : U_A * t_s);
  const Fstar = G * F_used / (U_A * U_A);
  const hstar = G * (dpath_ft * FT) / (U_A * U_A);
  const P1 = Math.tanh(0.530 * Math.pow(hstar, 0.75));
  const P2 = Math.tanh(0.833 * Math.pow(hstar, 0.375));
  const Hs_m = 0.283 * (U_A * U_A / G) * P1 * Math.tanh(0.00565 * Math.sqrt(Fstar) / P1);
  const T_s = 7.54 * (U_A / G) * P2 * Math.tanh(0.0379 * Math.cbrt(Fstar) / P2);
  return { Hs_ft: Hs_m / FT, T_s, F_used };
}

const legacyPoint = (U_mph, F, dpath_ft, t_s) => point(U_mph, F, dpath_ft, t_s, false);
const newPoint = (U_mph, F, dpath_ft, t_s) => point(U_mph, F, dpath_ft, t_s, true);

const f2 = (n) => n.toFixed(2);
const f3 = (n) => n.toFixed(3);
const pad = (s, w) => String(s).padStart(w);

console.log('physics_compare — old-vs-new fetch duration rule');
console.log(`benchmark: deep_mud_basin F=${fx.F_mi} mi (${F_m.toFixed(0)} m), dpath=${DPATH_FT} ft, dlocal=${DLOCAL_FT} ft`);
console.log(`tables: ${tables.depth.length} depth cells; render.computeFrame: ${typeof computeFrame}`);

// ---- steady table ----
console.log('\n== steady point comparison ==');
console.log('  U mph | t h | F_old km | F_new km | Hs_old ft | Hs_new ft | delta % | T_old s | T_new s');
let maxAbsDelta = 0;
for (const U of [12, 15, 20, 25]) {
  for (const t of [0.5, 1, 8]) {
    const t_s = t * 3600;
    const o = legacyPoint(U, F_m, DPATH_FT, t_s);
    const n = newPoint(U, F_m, DPATH_FT, t_s);
    const deltaPct = o.Hs_ft > 0 ? ((n.Hs_ft - o.Hs_ft) / o.Hs_ft) * 100 : 0;
    maxAbsDelta = Math.max(maxAbsDelta, Math.abs(n.Hs_ft - o.Hs_ft));
    console.log(`  ${pad(U, 5)} | ${pad(t, 3)} | ${pad((o.F_used / 1000).toFixed(2), 8)} | ${pad((n.F_used / 1000).toFixed(2), 8)} | ${pad(f3(o.Hs_ft), 9)} | ${pad(f3(n.Hs_ft), 9)} | ${pad(deltaPct.toFixed(1), 7)} | ${pad(f3(o.T_s), 7)} | ${pad(f3(n.T_s), 7)}`);
  }
}

// ---- thermal stability ----
console.log('\n== thermal stability (applyForcing) ==');
console.log(`  stabilityFactor(-10)=${f2(wind.stabilityFactor(-10))}  (0)=${f2(wind.stabilityFactor(0))}  (+20)=${f2(wind.stabilityFactor(20))}`);
function thermal(label, airF, waterF) {
  const series = [{ time: '2026-07-15T06:00', tempF: airF, speedMph: 15, gustMph: 15 }];
  wind.applyForcing(series, { waterTempF: waterF });
  const e = series[0];
  console.log(`  ${label}: dT=${f2(airF - waterF)}  R_T=${f2(e.stability)}  waveSpeedMph=${f2(e.waveSpeedMph)}`);
}
thermal('spring (air 60, water 40)', 60, 40);
thermal('fall   (air 40, water 55)', 40, 55);

// ---- wave-state blocks ----
const T0 = Date.UTC(2026, 6, 15, 6, 0);
function makeSeries(speeds, dirs) {
  const series = speeds.map((v, i) => ({
    time: new Date(T0 + i * 15 * 60000).toISOString().slice(0, 16) + ':00',
    tempF: 60, speedMph: v, gustMph: v, dirTrueDeg: dirs ? dirs[i] : 315,
  }));
  wind.applyForcing(series, { waterTempF: 40 });
  wm.integrateWaveState(series);
  return series;
}
function showState(label, series, idxs) {
  const row = idxs.map((i) => `f${i}=${f2(series[i].waveWindMph)}`).join('  ');
  console.log(`  ${label}: ${row}`);
}

console.log('\n== wave state (15-min series) ==');
const rampSpeeds = [];
for (let i = 0; i < 16; i++) rampSpeeds.push(5 + (25 - 5) * i / 15);
for (let i = 0; i < 8; i++) rampSpeeds.push(25);
showState('ramp  5->25/2h then 25   ', makeSeries(rampSpeeds), [0, 8, 16, 23]);

const dropSpeeds = [];
for (let i = 0; i < 8; i++) dropSpeeds.push(25);
for (let i = 0; i < 32; i++) dropSpeeds.push(5);
const drop = makeSeries(dropSpeeds);
showState('drop  25x8 then 5x32     ', drop, [8, 12, 20, 39]);

const veerDirs = [];
for (let d = 315; d <= 355; d += 10) { veerDirs.push(d); veerDirs.push(d); }
const veerSpeeds = veerDirs.map(() => 15);
const veer = makeSeries(veerSpeeds, veerDirs);
console.log('  veer  315->355, 10deg/2f   ' + [0, 2, 4, 6, 8]
  .map((i) => `[${veerDirs[i]}deg]=${f2(veer[i].waveWindMph)}`).join('  '));

const squallSpeeds = [25, 25, 5, 5, 5, 5, 5, 5, 5, 5];
showState('squall 25x2 then 5x8     ', makeSeries(squallSpeeds), [2, 4, 9]);

const finalDropState = drop[39].waveWindMph;
console.log(`\nSUMMARY max|Hs_new-Hs_old|=${f3(maxAbsDelta)} ft; final drop state wind=${f2(finalDropState)} mph (f39)`);
