'use strict';
// Phase 8D part 2: sheltered-water / leeward-ramp ranking driven by the active
// wave field. Pure geometry over the bathy grid + the named public accesses.

const { BATHY_ROWS, BATHY_COLS, LAND_U16 } = require('./tables');

// Same 2x2 affine as render.lonlatToGrid, but takes (lat, lon) in the order the
// feature and ramp records carry their coordinates.
function lonlatToGrid(warp, lat, lon) {
  const a = warp.lonlat_to_grid, b = warp.lonlat_to_grid_row;
  return { row: b[0] * lon + b[1] * lat + b[2], col: a[0] * lon + a[1] * lat + a[2] };
}

function inBounds(row, col) {
  return row >= 0 && row < BATHY_ROWS && col >= 0 && col < BATHY_COLS;
}

function isWater(depth, row, col) {
  const v = depth[row * BATHY_COLS + col];
  return v !== LAND_U16 && v !== 0;
}

// Nearest water cell within maxRadius rings. Ring order: top L->R, right T->B,
// bottom L->R, left B->T, so the first hit is the smallest Chebyshev distance
// with a deterministic tie-break.
function nearestWaterCell(depth, row, col, maxRadius = 8) {
  const r0 = Math.round(row), c0 = Math.round(col);
  if (inBounds(r0, c0) && isWater(depth, r0, c0)) return { row: r0, col: c0 };
  const maxR = Math.max(0, Math.floor(maxRadius));
  for (let r = 1; r <= maxR; r++) {
    for (let c = c0 - r; c <= c0 + r; c++) {
      if (inBounds(r0 - r, c) && isWater(depth, r0 - r, c)) return { row: r0 - r, col: c };
    }
    for (let rr = r0 - r; rr <= r0 + r; rr++) {
      if (inBounds(rr, c0 + r) && isWater(depth, rr, c0 + r)) return { row: rr, col: c0 + r };
    }
    for (let c = c0 - r; c <= c0 + r; c++) {
      if (inBounds(r0 + r, c) && isWater(depth, r0 + r, c)) return { row: r0 + r, col: c };
    }
    for (let rr = r0 + r; rr >= r0 - r; rr--) {
      if (inBounds(rr, c0 - r) && isWater(depth, rr, c0 - r)) return { row: rr, col: c0 - r };
    }
  }
  return null;
}

// Mean capped Hs over the Chebyshev square, water cells at least minDepthFt deep.
// null when no qualifying cell.
function meanHsAround(capped, depth, row, col, radiusCells = 5, minDepthFt = 1.5) {
  const r0 = Math.round(row), c0 = Math.round(col);
  const rad = Math.max(0, Math.floor(radiusCells));
  let sum = 0, n = 0;
  for (let r = r0 - rad; r <= r0 + rad; r++) {
    if (r < 0 || r >= BATHY_ROWS) continue;
    for (let c = c0 - rad; c <= c0 + rad; c++) {
      if (c < 0 || c >= BATHY_COLS) continue;
      const i = r * BATHY_COLS + c;
      const d = depth[i];
      if (d === LAND_U16 || d * 0.25 < minDepthFt) continue;
      const h = capped[i];
      if (!Number.isFinite(h)) continue;
      sum += h; n++;
    }
  }
  return n ? sum / n : null;
}

function rankShelters(capped, tables, warp, features, ramps, opts = {}) {
  const empty = { bays: [], ramps: [], allBays: [], allRamps: [] };
  const depth = tables && tables.depth;
  if (!depth || !warp) return empty;
  const bays = (features || []).filter((f) => f && f.kind === 'bay');
  const rampsIn = ramps || [];
  const maxRadius = opts.maxRadiusCells || 8;
  const bayRadius = opts.bayRadiusCells || 10;
  const rampRadius = opts.rampRadiusCells || 5;
  const minDepthFt = opts.minDepthFt || 1.5;

  const rank = (list, radius) => {
    const out = [];
    for (const item of list) {
      if (!item) continue;
      const g = lonlatToGrid(warp, item.lat, item.lon);
      const cell = nearestWaterCell(depth, g.row, g.col, maxRadius);
      if (!cell) continue;
      const hs = meanHsAround(capped, depth, cell.row, cell.col, radius, minDepthFt);
      if (!Number.isFinite(hs)) continue;
      out.push({ name: item.name, kind: item.kind, lat: item.lat, lon: item.lon, hs });
    }
    out.sort((a, b) => a.hs - b.hs || String(a.name).localeCompare(String(b.name)));
    return out;
  };

  const allBays = rank(bays, bayRadius);
  const allRamps = rank(rampsIn, rampRadius);
  return { bays: allBays.slice(0, 3), ramps: allRamps.slice(0, 3), allBays, allRamps };
}

module.exports = { lonlatToGrid, nearestWaterCell, meanHsAround, rankShelters };
