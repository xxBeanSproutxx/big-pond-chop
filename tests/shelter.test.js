'use strict';
// Phase 8D part 2 shelter tests: nearest water cell, mean Hs window, leeward
// ranking. Plain node + assert; synthetic 9x9 bathy grid.
// Run: node tests/shelter.test.js
const assert = require('assert');
const { BATHY_ROWS, BATHY_COLS, LAND_U16 } = require('../src/tables');
const { lonlatToGrid, nearestWaterCell, meanHsAround, rankShelters } = require('../src/shelter');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}

// A 9x9 region of interest in the top-left of a full bathy-shaped grid: water
// 40 ft inside, land everywhere else.
const N = 9;
const SIZE = BATHY_ROWS * BATHY_COLS;
const depth = new Uint16Array(SIZE).fill(LAND_U16);
const capped = new Float64Array(SIZE).fill(1.0);
for (let r = 1; r <= N - 2; r++) {
  for (let c = 1; c <= N - 2; c++) depth[r * BATHY_COLS + c] = 160; // 40 ft
}
for (let r = 2; r <= 4; r++) for (let c = 2; c <= 4; c++) capped[r * BATHY_COLS + c] = 0.4;
for (let r = 6; r <= 7; r++) for (let c = 6; c <= 7; c++) capped[r * BATHY_COLS + c] = 3.0;

// lon = col, lat = row
const warp = { lonlat_to_grid: [0, 1, 0], lonlat_to_grid_row: [1, 0, 0] };

console.log('\n== [1] lonlatToGrid ==');
check('identifies (lat, lon) with lon=col, lat=row', () => {
  const g = lonlatToGrid(warp, 3, 4);
  assert.strictEqual(g.row, 4);
  assert.strictEqual(g.col, 3);
});

console.log('\n== [2] nearestWaterCell ==');
check('land corner (0,0) -> first water ring cell (1,1)', () => {
  assert.deepStrictEqual(nearestWaterCell(depth, 0, 0), { row: 1, col: 1 });
});
check('center (4,4) is water -> itself', () => {
  assert.deepStrictEqual(nearestWaterCell(depth, 4, 4), { row: 4, col: 4 });
});
check('all-land grid -> null', () => {
  const land = new Uint16Array(SIZE).fill(LAND_U16);
  assert.strictEqual(nearestWaterCell(land, 4, 4), null);
});

console.log('\n== [3] meanHsAround ==');
check('calm patch mean is below a plain 1.0 ft area', () => {
  const calm = meanHsAround(capped, depth, 3, 3, 1);
  const plain = meanHsAround(capped, depth, 1, 6, 1);
  assert.ok(calm < plain, `${calm} !< ${plain}`);
  console.log(`       calm ${calm.toFixed(2)} ft < plain ${plain.toFixed(2)} ft`);
});
check('radius 0 returns the cell value; land -> null', () => {
  assert.strictEqual(meanHsAround(capped, depth, 3, 3, 0), 0.4);
  assert.strictEqual(meanHsAround(capped, depth, 7, 7, 0), 3.0);
  assert.strictEqual(meanHsAround(capped, depth, 0, 0, 0), null);
});

console.log('\n== [4] rankShelters ==');
check('bays rank calm patch first, rough patch last', () => {
  const bays = [
    { name: 'Rough', kind: 'bay', lat: 7, lon: 7 },
    { name: 'Calm', kind: 'bay', lat: 3, lon: 3 },
    { name: 'Plain', kind: 'bay', lat: 1, lon: 1 },
  ];
  const r = rankShelters(capped, { depth }, warp, bays, [], { bayRadiusCells: 1 });
  assert.strictEqual(r.bays[0].name, 'Calm', 'first must be the calm patch');
  assert.strictEqual(r.bays[r.bays.length - 1].name, 'Rough', 'last must be the rough patch');
  assert.deepStrictEqual(r.allBays.map((b) => b.name), ['Calm', 'Plain', 'Rough']);
  assert.strictEqual(r.ramps.length, 0);
  for (const b of r.allBays) assert.ok(Number.isFinite(b.hs), `hs ${b.hs}`);
});
check('a ramp in land snaps to nearest water and gets a finite Hs', () => {
  const ramps = [{ name: 'R', kind: 'trailer', lat: 0, lon: 0 }];
  const r = rankShelters(capped, { depth }, warp, [], ramps, { rampRadiusCells: 1 });
  assert.strictEqual(r.ramps.length, 1);
  assert.strictEqual(r.ramps[0].name, 'R');
  assert.ok(Number.isFinite(r.ramps[0].hs), `hs ${r.ramps[0].hs}`);
  console.log(`       ramp R hs ${r.ramps[0].hs.toFixed(2)} ft`);
});
check('empty features/ramps -> empty arrays, no throw', () => {
  const r = rankShelters(capped, { depth }, warp, [], []);
  assert.deepStrictEqual(r, { bays: [], ramps: [], allBays: [], allRamps: [] });
  const n = rankShelters(capped, { depth }, warp, null, null);
  assert.deepStrictEqual(n, { bays: [], ramps: [], allBays: [], allRamps: [] });
});

console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
