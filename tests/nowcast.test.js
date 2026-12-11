'use strict';
// Phase 8C nowcast tests: NWS parse, age, weighted median, vector direction,
// observation fusion, bias clamp, 0-3 h decaying bias, fetch failure path.
// Run: node tests/nowcast.test.js
const assert = require('assert');
const {
  parseObservation, observationAgeMin, weightedMedian, vectorMeanDir,
  nowcastFromObservations, fetchNowcast, applyNowcastBias, clampBias,
} = require('../src/nowcast');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}
function angDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}
function obs(id, ageMin, speedMph, dirDeg, nowMs) {
  return {
    id, timeMs: nowMs - ageMin * 60000, speedMph, dirDeg,
    lat: 46.22, lon: -93.657,
  };
}

const NOW = Date.parse('2026-12-11T18:00:00Z');

console.log('\n== [1] parseObservation ==');
check('16.668 km/h -> 10.36 mph, preserves dir/lat/lon', () => {
  const json = {
    properties: {
      timestamp: '2026-12-11T17:53:00+00:00',
      windSpeed: { value: 16.668, unitCode: 'wmoUnit:km_h-1' },
      windDirection: { value: 270 },
    },
    geometry: { type: 'Point', coordinates: [-93.6, 46.2] },
  };
  const o = parseObservation('KAIT', json);
  assert.ok(o, 'expected observation');
  assert.strictEqual(o.id, 'KAIT');
  assert.ok(Math.abs(o.speedMph - 10.36) < 0.01, `speed ${o.speedMph}`);
  assert.strictEqual(o.dirDeg, 270);
  assert.strictEqual(o.lat, 46.2);
  assert.strictEqual(o.lon, -93.6);
  assert.strictEqual(o.timeMs, Date.parse('2026-12-11T17:53:00+00:00'));
});
check('null dir is allowed', () => {
  const o = parseObservation('KBRD', {
    properties: { timestamp: '2026-12-11T17:53:00+00:00', windSpeed: { value: 10 }, windDirection: { value: null } },
    geometry: { coordinates: [-93.6, 46.2] },
  });
  assert.ok(o, 'expected observation');
  assert.strictEqual(o.dirDeg, null);
});
check('malformed json -> null', () => {
  assert.strictEqual(parseObservation('X', null), null);
  assert.strictEqual(parseObservation('X', {}), null);
  assert.strictEqual(parseObservation('X', { properties: { timestamp: 'nope' }, geometry: { coordinates: [-93, 46] } }), null);
});

console.log('\n== [2] observationAgeMin ==');
check('30 min for a timestamp 30 min before now', () => {
  const o = { timeMs: NOW - 30 * 60000 };
  assert.strictEqual(observationAgeMin(o, NOW), 30);
});
check('non-finite / missing -> Infinity', () => {
  assert.strictEqual(observationAgeMin(null, NOW), Infinity);
  assert.strictEqual(observationAgeMin({ timeMs: NaN }, NOW), Infinity);
});

console.log('\n== [3] weightedMedian ==');
check('equal weights -> middle value 20', () => {
  assert.strictEqual(weightedMedian([{ value: 10, weight: 1 }, { value: 20, weight: 1 }, { value: 100, weight: 1 }]), 20);
});
check('heavy weight pulls to 20', () => {
  assert.strictEqual(weightedMedian([{ value: 10, weight: 1 }, { value: 20, weight: 9 }]), 20);
});
check('empty -> null', () => {
  assert.strictEqual(weightedMedian([]), null);
});

console.log('\n== [4] vectorMeanDir ==');
check('150 + 160 equal -> ~155', () => {
  const d = vectorMeanDir([{ dirDeg: 150, weight: 1 }, { dirDeg: 160, weight: 1 }]);
  assert.ok(angDiff(d, 155) < 0.5, `got ${d}`);
});
check('350 + 10 wraps through 0, not 180', () => {
  const d = vectorMeanDir([{ dirDeg: 350, weight: 1 }, { dirDeg: 10, weight: 1 }]);
  assert.ok(angDiff(d, 0) < 0.5, `got ${d}`);
});
check('opposite 0/180 cancels -> null', () => {
  assert.strictEqual(vectorMeanDir([{ dirDeg: 0, weight: 1 }, { dirDeg: 180, weight: 1 }]), null);
});

console.log('\n== [5] nowcastFromObservations ==');
check('fresh finite-speed set: 3 usable, stale + null-speed excluded', () => {
  const list = [
    obs('KAIT', 10, 10, 150, NOW),
    obs('KBRD', 20, 12, 160, NOW),
    obs('KJMR', 30, 14, 155, NOW),
    obs('KPNM', 120, 20, 170, NOW), // stale
    obs('KXXX', 5, null, 180, NOW), // null speed
  ];
  const r = nowcastFromObservations(list, NOW);
  assert.ok(r, 'expected a nowcast');
  assert.strictEqual(r.stationCount, 3);
  assert.strictEqual(r.speedMph, 12); // equal distance -> equal weight median
  assert.ok(Number.isFinite(r.dirDeg), `dir ${r.dirDeg}`);
  assert.strictEqual(r.stations.length, 3);
  for (const s of r.stations) assert.ok(Number.isFinite(s.distMi), 'distance missing');
});
check('all stale -> null', () => {
  const list = [obs('KAIT', 120, 10, 150, NOW), obs('KBRD', 200, 12, 160, NOW)];
  assert.strictEqual(nowcastFromObservations(list, NOW), null);
});

console.log('\n== [6] clampBias ==');
check('clamps to +/-8, NaN -> 0', () => {
  assert.strictEqual(clampBias(20), 8);
  assert.strictEqual(clampBias(-20), -8);
  assert.strictEqual(clampBias(NaN), 0);
});

console.log('\n== [7] applyNowcastBias decay ==');
check('+5 live bias applied at current bucket and decays to frame 15', () => {
  const series = [];
  for (let i = 0; i < 20; i++) {
    const h = Math.floor(i / 4), m = (i % 4) * 15;
    series.push({
      time: `2026-09-11T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
      speedMph: 10,
      gustMph: 14,
      waveSpeedMph: 10,
    });
  }
  const now = new Date('2026-09-11T06:00:00Z'); // 01:00 CDT -> bucket index 4
  const live = { speedMph: 15, dirDeg: 315, stationCount: 3 };
  applyNowcastBias(series, live, now);
  assert.ok(Math.abs(series[4].nowcastBiasMph - 5) < 1e-9, `bias ${series[4].nowcastBiasMph}`);
  assert.ok(Math.abs(series[4].waveSpeedMph - 15) < 1e-9, `wave ${series[4].waveSpeedMph}`);
  assert.ok(series[15].nowcastBiasMph < 0.5, `frame 15 bias ${series[15].nowcastBiasMph}`);
  assert.ok(series[16].nowcastBiasMph == null || series[16].nowcastBiasMph === 0, `frame 16 ${series[16].nowcastBiasMph}`);
  assert.strictEqual(series[4].speedMph, 10, 'speedMph must not change');
  assert.strictEqual(series[4].gustMph, 14, 'gustMph must not change');
});

console.log('\n== [8] fetchNowcast failure path ==');
(async function main() {
  const realFetch = global.fetch;
  await checkAsync('every fetch rejects -> resolves null, no throw', async () => {
    global.fetch = async () => { throw new Error('network down'); };
    try {
      const r = await fetchNowcast({ now: new Date(NOW), timeoutMs: 20 });
      assert.strictEqual(r, null);
    } finally {
      global.fetch = realFetch;
    }
  });

  console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})();
