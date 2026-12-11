'use strict';
// v1.1 weather fields: URL carries temp/precip unit params; parse fixture has
// tempF/precipIn with null passthrough.
const assert = require('assert');
const {
  buildUrl, buildSeriesFrom, ingest,
  waterTempFForDate, stabilityFactor, applyForcing,
} = require('../src/wind');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}

console.log('\n== [v1.1] URL carries temp + precip unit params ==');
check('buildUrl includes temperature_unit and precipitation_unit', () => {
  const u = buildUrl(46.22, -93.657);
  assert.ok(u.includes('temperature_unit=fahrenheit'), 'missing temperature_unit');
  assert.ok(u.includes('precipitation_unit=inch'), 'missing precipitation_unit');
  assert.ok(u.includes('precipitation_probability'), 'missing precipitation_probability');
});
check('URL still has wind_speed_unit, hourly, minutely_15, forecast_days', () => {
  const u = buildUrl(1, 2);
  assert.ok(u.includes('wind_speed_unit=mph'), 'wind unit gone');
  assert.ok(u.includes('hourly='), 'hourly param gone');
  assert.ok(u.includes('minutely_15='), 'minutely_15 param gone');
  assert.ok(u.endsWith('forecast_days=2'), 'forecast_days suffix gone');
});

console.log('\n== [v1.1] buildSeriesFrom with temp/precip arrays ==');
check('passes tempF and precipIn to entries', () => {
  const s = buildSeriesFrom(
    ['2026-09-11T00:00', '2026-09-11T00:15'],
    [10, 12], [0, 0], [14, 16], 0, 1,
    [72, 68], [0.0, 0.05],
  );
  assert.strictEqual(s.length, 2);
  assert.strictEqual(s[0].tempF, 72);
  assert.strictEqual(s[0].precipIn, 0);
  assert.strictEqual(s[1].tempF, 68);
  assert.strictEqual(s[1].precipIn, 0.05);
});
check('null values pass through as null', () => {
  const s = buildSeriesFrom(
    ['2026-09-11T00:00'], [10], [0], [14], 0, 1,
    [null], [null],
  );
  assert.strictEqual(s[0].tempF, null);
  assert.strictEqual(s[0].precipIn, null);
});
check('missing arrays -> null fields', () => {
  const s = buildSeriesFrom(['2026-09-11T00:00'], [10], [0], [14], 0);
  assert.strictEqual(s[0].tempF, null);
  assert.strictEqual(s[0].precipIn, null);
  assert.strictEqual(s[0].precipProb, null);
});
check('undefined in array -> null', () => {
  const s = buildSeriesFrom(
    ['2026-09-11T00:00'], [10], [0], [14], 0, 1,
    [undefined], [undefined], [undefined],
  );
  assert.strictEqual(s[0].tempF, null);
  assert.strictEqual(s[0].precipIn, null);
  assert.strictEqual(s[0].precipProb, null);
});
check('passes precipProb (chance %) to entries', () => {
  const s = buildSeriesFrom(
    ['2026-09-11T00:00', '2026-09-11T00:15'],
    [10, 12], [0, 0], [14, 16], 0, 1,
    [72, 68], [0.0, 0.05], [30, 45],
  );
  assert.strictEqual(s[0].precipProb, 30);
  assert.strictEqual(s[1].precipProb, 45);
});

console.log('\n== [stage 8B] thermal stability + gust energy ==');
check('waterTempFForDate Jan 15 ~32.5-33.5', () => {
  const v = waterTempFForDate('2026-01-15');
  assert.ok(v >= 32.5 && v <= 33.5, `got ${v}`);
});
check('waterTempFForDate Jul 15 ~70-72', () => {
  const v = waterTempFForDate('2026-07-15');
  assert.ok(v >= 70 && v <= 72, `got ${v}`);
});
check('waterTempFForDate Jul > May > Jan', () => {
  assert.ok(waterTempFForDate('2026-07-15') > waterTempFForDate('2026-05-15'));
  assert.ok(waterTempFForDate('2026-05-15') > waterTempFForDate('2026-01-15'));
});
check('waterTempFForDate bad input -> 60', () => {
  assert.strictEqual(waterTempFForDate('nonsense'), 60);
  assert.strictEqual(waterTempFForDate(''), 60);
  assert.strictEqual(waterTempFForDate(null), 60);
});

check('stabilityFactor 0 -> 1.0', () => { assert.strictEqual(stabilityFactor(0), 1.0); });
check('stabilityFactor -10 -> 1.12', () => { assert.strictEqual(stabilityFactor(-10), 1.12); });
check('stabilityFactor -20 >= 1.20', () => { assert.ok(stabilityFactor(-20) >= 1.20); });
check('stabilityFactor +20 <= 0.82', () => { assert.ok(stabilityFactor(20) <= 0.82); });
check('stabilityFactor clamped to [0.80, 1.25]', () => {
  assert.ok(stabilityFactor(-100) <= 1.25 && stabilityFactor(-100) >= 0.80);
  assert.ok(stabilityFactor(100) >= 0.80 && stabilityFactor(100) <= 1.25);
});
check('stabilityFactor NaN -> 1', () => { assert.strictEqual(stabilityFactor(NaN), 1); });

check('applyForcing gust energy + unstable air', () => {
  const s = [{ time: '2026-07-15T12:00', speedMph: 10, gustMph: 20, tempF: 40 }];
  applyForcing(s, { waterTempF: 50 });
  assert.strictEqual(s[0].stability, 1.12);
  assert.ok(Math.abs(s[0].gustExtraMph - 7.5) < 1e-9, `gustExtra ${s[0].gustExtraMph}`);
  assert.ok(Math.abs(s[0].waveSpeedMph - 13.30) < 0.01, `waveSpeed ${s[0].waveSpeedMph}`);
  assert.strictEqual(s[0].speedMph, 10);
  assert.strictEqual(s[0].gustMph, 20);
});
check('applyForcing spring damping', () => {
  const s = [{ time: '2026-07-15T12:00', speedMph: 15, gustMph: 15, tempF: 60 }];
  applyForcing(s, { waterTempF: 40 });
  assert.ok(Math.abs(s[0].waveSpeedMph - 12.0) < 0.01, `waveSpeed ${s[0].waveSpeedMph}`);
});
check('applyForcing null tempF -> stability 1', () => {
  const s = [{ time: '2026-07-15T12:00', speedMph: 10, gustMph: 20, tempF: null }];
  assert.doesNotThrow(() => applyForcing(s, { waterTempF: 40 }));
  assert.strictEqual(s[0].stability, 1);
  assert.ok(Math.abs(s[0].waveSpeedMph - (10 + 0.25 * 7.5)) < 1e-9, `waveSpeed ${s[0].waveSpeedMph}`);
});

function minutelyPayload(date) {
  const time = [], speed = [], dir = [];
  for (let i = 0; i < 96; i++) {
    const h = String(Math.floor(i / 4)).padStart(2, '0');
    const mi = String((i % 4) * 15).padStart(2, '0');
    time.push(`${date}T${h}:${mi}`);
    speed.push(8 + (i % 5));
    dir.push(180);
  }
  return { minutely_15: { time, wind_speed_10m: speed, wind_direction_10m: dir } };
}

(async () => {
  try {
    const now = new Date('2026-07-15T12:00:00-05:00');
    const data = await ingest({ json: minutelyPayload('2026-07-15'), waterTempF: 50, now });
    assert.ok(data.day.length > 0, 'day empty');
    for (const e of data.day) {
      assert.ok(Number.isFinite(e.waveSpeedMph), `waveSpeedMph ${e.waveSpeedMph}`);
      assert.ok(Number.isFinite(e.stability), `stability ${e.stability}`);
      assert.strictEqual(e.waterTempF, 50);
    }
    console.log('  ok   ingest wiring sets waveSpeedMph/stability/waterTempF');
  } catch (e) {
    failures++;
    console.log(`  FAIL ingest wiring: ${e.message}`);
  }
  console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})();