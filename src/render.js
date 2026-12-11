'use strict';
// Stage 4A display: affine warp, canvas paint, lazy frame cache + LRU,
// water-masked smoothing, zoom-aware gather, Leaflet overlay, map readout.
// Pure geometry/gather/cache helpers are node-testable; mount() drives the DOM.

const { BATHY_ROWS, BATHY_COLS, BATHY_CELLS, LAND_U16 } = require('./tables');
const waveMath = require('./wave-math');
const ui = require('./ui');
const shelter = require('./shelter');

const SCALE_FT = 6.0;
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
// CARTO's keyless basemaps now stamp "API KEY REQUIRED" on the tiles, so the muted
// look is achieved by desaturating standard OSM tiles (see .leaflet-tile-pane in index.html).
/* 6B.4: compact docked attribution — our own markup (no Leaflet prefix, see
   setPrefix(false) below), so the string is short enough to share the deck line
   with the legend: ~110 px on the right vs the legend on the left. */
const TILE_ATTRIBUTION = '<a href="https://openstreetmap.org" target="_blank">© OpenStreetMap</a> · <a href="https://leafletjs.com" target="_blank">Leaflet</a>';
const TILE_MAX_ZOOM = 19;
const OVERLAY_OPACITY = ui.OVERLAY_OPACITY;
const PLAY_INTERVAL_MS = 333;
const FRAME_MINUTES = 15;
const FRAME_CACHE_MAX = 8;
const MAP_PAINT_MIN_MS = 72; // ~13.9 fps: drag-time overlay repaint throttle (12-15 fps band)
const STICKY_INSET = 56;    // 5L: sticky day header clears the 48 px #play button at the window edge
// 6.4 D2.1/D2.2: suspend map encodes while a scrub gesture is live; the valve below caps it.
const SUSPEND_MAX_MS = 1200; // anti-freeze: one paint per 1.2 s of continuous suspension
const DRAG_RASTER_W = 512;   // 6.3 D3.5: drag-time raster width in device px (rest width 780)

// Phase 8D part 2: public access records, loaded with the map data.
let rampFeatures = [];

// ---- affine warp ----
function gridToLonlat(warp, col, row) {
  const a = warp.grid_to_lonlat, b = warp.grid_to_lonlat_row;
  return { lon: a[0] * col + a[1] * row + a[2], lat: b[0] * col + b[1] * row + b[2] };
}

function lonlatToGrid(warp, lon, lat) {
  const a = warp.lonlat_to_grid, b = warp.lonlat_to_grid_row;
  return { col: a[0] * lon + a[1] * lat + a[2], row: b[0] * lon + b[1] * lat + b[2] };
}

function displayBounds(warp) {
  return {
    west: warp.corners.nw[0], north: warp.corners.nw[1],
    east: warp.corners.se[0], south: warp.corners.se[1],
  };
}

function pickDisplayDims(bounds, targetW) {
  const W = targetW || 384;
  const midLat = ((bounds.north + bounds.south) / 2) * Math.PI / 180;
  const wM = (bounds.east - bounds.west) * Math.cos(midLat) * 111320;
  const hM = (bounds.north - bounds.south) * 110574;
  return { W, H: Math.max(2, Math.round(W * hM / wM)) };
}

// Raster width for a container: client px * dpr, clamped to [lo, hi].
function targetWidth(clientWidth, dpr, lo = 512, hi = 1536) {
  const px = Math.round((Number(clientWidth) || 0) * (Number(dpr) || 1));
  return Math.max(lo, Math.min(hi, px));
}

// Playback raster width: 1x display (CSS) px, capped so the 3 fps loop stays cheap.
const PLAY_MAX_WIDTH = 780;
function playWidth(clientWidth, cap = PLAY_MAX_WIDTH) {
  const px = Math.round(Number(clientWidth) || 0);
  return Math.min(cap, Math.max(2, px));
}

// Async blob encode exists only where OffscreenCanvas + convertToBlob are present.
function offscreenSupported() {
  return typeof OffscreenCanvas === 'function' &&
    typeof OffscreenCanvas.prototype.convertToBlob === 'function' &&
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

// Revoke only blob: object URLs; the data-URL fallback has no handle and must not be revoked.
function revokeUrl(url) {
  if (typeof url === 'string' && url.slice(0, 5) === 'blob:' &&
      typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

// Stale-result guard: an async encode may paint the overlay only if it still describes the
// frame currently shown (same index, pin and raster dims). Pure so it is node-testable.
function shouldPaintResult(result, current) {
  return !!result && !!current &&
    result.idx === current.idx && result.pinIdx === current.pinIdx &&
    result.W === current.W && result.H === current.H;
}

// Drag-time paint gate: open once the interval elapsed and no encode is in flight.
// Pure so the throttle decision is node-testable (stage 5H).
function shouldPaintMap(nowMs, lastPaintMs, busy, minIntervalMs) {
  return !busy && (Number(nowMs) - Number(lastPaintMs)) >= Number(minIntervalMs);
}

// ---- stage 5G: scrolling tape geometry (pure helpers) ----
// Tape density: 7 d is a fixed 330 px/day (672 frames -> 2,310 px; 41.25 px per 3 h
// interval, wide enough that the tick and wind rows never collide); a single 24 h day is
// a 550 px/day tape so it has ~176 px of runway at a phone viewport, and still fills at
// least the viewing window on desktop/tablet (window-fill, as in 5G).
function pxPerDay(horizon, windowW) {
  return horizon === '24h' ? Math.max(550, Math.round(Number(windowW) || 0)) : 330;
}

function pxPerFrame(horizon, windowW) {
  return pxPerDay(horizon, windowW) / 96;
}

// Reticle identity: the active frame's centre lands exactly on the window centre.
function tapeTranslate(idx, pxf, viewportCenterPx) {
  return viewportCenterPx - idx * pxf;
}

// Drag dx -> frame index. Dragging LEFT (dx < 0) advances into the future.
function idxFromDrag(dxPx, startIdx, pxf, n) {
  const raw = Math.round(startIdx - dxPx / pxf);
  return Math.max(0, Math.min(n - 1, raw));
}

// ---- 6.2: continuous (minute-level) scrub geometry (pure helpers) ----
// One minute of tape. The density is quoted in px per DAY, so a single 15-min frame is
// pxPerDay/96 px and a minute is a 15th of that (24 h @360 px: 0.382 px/min; 7 d: 0.229).
function pxPerMinute(horizon, windowW, stepMin) {
  const step = Number(stepMin) > 0 ? Number(stepMin) : FRAME_MINUTES;
  return pxPerFrame(horizon, windowW) / step;
}

// Raw pixel drag -> CONTINUOUS minutes (never snapped): dragging LEFT (dx < 0) advances
// into the future. Clamped to the series so a fling can neither run off the tape nor
// wrap. A non-positive px/min (a zero-width window during boot) returns the start.
function minutesFromDrag(dxPx, startMinutes, pxPerMin, maxMinutes) {
  const ppm = Number(pxPerMin);
  const lo = 0, hi = Math.max(0, Number(maxMinutes) || 0);
  const start = Math.max(lo, Math.min(hi, Number(startMinutes) || 0));
  if (!Number.isFinite(ppm) || ppm <= 0) return start;
  return Math.max(lo, Math.min(hi, start - Number(dxPx) / ppm));
}

// Continuous tape translate: the same reticle identity as tapeTranslate(), on the minute
// grid, so a half-frame drag moves the tape by exactly the finger delta.
function tapeTranslateMinutes(minutes, pxPerMin, viewportCenterPx) {
  return Number(viewportCenterPx) - Number(minutes) * Number(pxPerMin);
}

// The raster engine still works on the 15-min frame array: quantise the continuous minute
// position to the nearest frame (spec: round(minutes / step)) — never a dummy frame.
function idxFromMinutes(minutes, stepMin, n) {
  const step = Number(stepMin) > 0 ? Number(stepMin) : FRAME_MINUTES;
  const count = Math.max(1, Number(n) || 1);
  const raw = Math.round((Number(minutes) || 0) / step);
  return Math.max(0, Math.min(count - 1, raw));
}

// ---- stage 5D: timeline partitions + 7-day playback cadence (pure helpers) ----
// One entry per maximal run of equal local date, index = first frame of the run.
// Derived from the date strings only — never floor(i / framesPerDay).
function dayPartitions(entries) {
  const list = entries || [];
  const parts = [];
  let prev = null;
  for (let i = 0; i < list.length; i++) {
    const date = String(list[i].time).slice(0, 10);
    if (date !== prev) { parts.push({ date, index: i }); prev = date; }
  }
  return parts;
}

// 7-day horizon steps 4 frames (1 h) per play tick; 24 h steps 1.
function playStep(horizon) {
  return horizon === '24h' ? 1 : 4;
}

function nextPlayIdx(cur, step, n) {
  return n > 0 ? (cur + step) % n : 0;
}

// ---- stage 5M: three-hourly wind row (pure helper) ----
// h = 0,3,…,21 -> Math.round(speedMph) of the frame in [start, end) whose local time is hh:00.
// Missing frame or non-finite speed is skipped (no label). Returns [{ h, mph }] ordered by hour.
function tickWinds(entries, start, end, field) {
  const fld = field || 'speedMph';
  const list = entries || [];
  const lo = Math.max(0, start | 0);
  const hi = Math.min(list.length, end == null ? list.length : end | 0);
  const out = [];
  for (let h = 0; h <= 21; h += 3) {
    const hh = String(h).padStart(2, '0') + ':00';
    for (let i = lo; i < hi; i++) {
      const e = list[i];
      if (!e || String(e.time).slice(11, 16) !== hh) continue;
      if (Number.isFinite(e[fld])) out.push({ h, value: e[fld] });
      break;
    }
  }
  return out;
}

function bilinearSample(field, cols, rows, colF, rowF) {
  const cx = colF < 0 ? 0 : colF > cols - 1 ? cols - 1 : colF;
  const ry = rowF < 0 ? 0 : rowF > rows - 1 ? rows - 1 : rowF;
  const c0 = Math.floor(cx), r0 = Math.floor(ry);
  const c1 = Math.min(cols - 1, c0 + 1), r1 = Math.min(rows - 1, r0 + 1);
  const fc = cx - c0, fr = ry - r0;
  const v00 = field[r0 * cols + c0], v01 = field[r0 * cols + c1];
  const v10 = field[r1 * cols + c0], v11 = field[r1 * cols + c1];
  return (v00 * (1 - fc) + v01 * fc) * (1 - fr) + (v10 * (1 - fc) + v11 * fc) * fr;
}

// Gather the UTM field into a lat/lng-uniform display raster (row 0 = north).
function gatherRaster(field, warp, W, H) {
  const [cols, rows] = warp.dims;
  const A = warp.lonlat_to_grid, Ar = warp.lonlat_to_grid_row;
  const b = displayBounds(warp);
  const out = new Float32Array(W * H);
  for (let i = 0; i < H; i++) {
    const lat = b.north + (b.south - b.north) * ((i + 0.5) / H);
    for (let j = 0; j < W; j++) {
      const lon = b.west + (b.east - b.west) * ((j + 0.5) / W);
      const colF = A[0] * lon + A[1] * lat + A[2];
      const rowF = Ar[0] * lon + Ar[1] * lat + Ar[2];
      out[i * W + j] = bilinearSample(field, cols, rows, colF, rowF);
    }
  }
  return out;
}

// roller / Hmax definition (post-Ks, pre-0.6d), pinned in golden.json.
function hmaxFt(hsAfterKsFt, dLocalFt) {
  return Math.min(1.67 * hsAfterKsFt, 0.78 * dLocalFt);
}

// One hour/step frame: capped Hs field + post-Ks/depth/period for readout + lake-max stats.
function computeFrame(tables, entry, opts = {}) {
  const gamma = opts.gamma || 0;
  const capped = opts.out || new Float64Array(BATHY_CELLS);
  const afterKs = opts.outAfterKs || new Float64Array(BATHY_CELLS);
  const ts = opts.outTs || new Float64Array(BATHY_CELLS);
  const windMph = entry.waveWindMph != null ? entry.waveWindMph : entry.speedMph;
  const windDir = entry.waveDirDeg != null ? entry.waveDirDeg : entry.dirTrueDeg;
  waveMath.computeField(tables, windMph, windDir, capped, {
    blend: true, t_eff_s: entry.waveWindMph != null ? Infinity : entry.tEffH * 3600, gamma, outAfterKs: afterKs, outTs: ts,
  });
  let maxIdx = 0, maxHs = 0;
  for (let i = 0; i < capped.length; i++) {
    if (capped[i] > maxHs) { maxHs = capped[i]; maxIdx = i; }
  }
  let rollerFt = 0, hlMax = 0;
  if (!opts.light) { // confidence models only need maxHs; skip roller/steepness scans
    const depthMax = tables.depth[maxIdx] * 0.25;
    rollerFt = hmaxFt(afterKs[maxIdx], depthMax);
    hlMax = waveMath.lakeMaxSteepness(afterKs, ts, tables.depth);
  }
  return { capped, afterKs, ts, maxHs, maxIdx, rollerFt, hlMax };
}

// Stage 8F: per-frame spread of the wave height each model would produce, after
// the coarse-model roughness correction. The badge level follows the spread
// relative to the mean sea, not the raw wind disagreement.
function waveConfidenceForFrame(tables, entry, opts = {}) {
  const mw = entry && entry.confidence && entry.confidence.modelWave;
  if (!mw) return null;
  if (entry.waveConfidence) return entry.waveConfidence;
  const models = [];
  for (const key of ['hrrr', 'gfs', 'ecmwf']) {
    const m = mw[key];
    if (!m || !Number.isFinite(Number(m.waveWindMph))) continue;
    const f = computeFrame(
      tables,
      { ...entry, waveWindMph: m.waveWindMph, waveDirDeg: m.waveDirDeg },
      {
        gamma: opts.gamma || 0, out: opts.out, outAfterKs: opts.outAfterKs,
        outTs: opts.outTs, light: true,
      },
    );
    models.push({ label: m.label, hs: f.maxHs });
  }
  if (models.length < 2) return null;
  let minHs = Infinity, maxHs = -Infinity, sum = 0;
  for (const x of models) {
    if (x.hs < minHs) minHs = x.hs;
    if (x.hs > maxHs) maxHs = x.hs;
    sum += x.hs;
  }
  const meanHs = sum / models.length;
  const spreadFt = maxHs - minHs;
  const level = ui.waveConfidenceLevel(spreadFt, meanHs) || 'low';
  const result = { level, minHs, maxHs, meanHs, spreadFt, models };
  entry.waveConfidence = result;
  return result;
}

// ---- colour scale (land transparent, calm water opaque navy) ----
// raster[k] > 0 is water with a height -> Hs ramp. Otherwise the pixel is either calm
// water (paint CALM_RGBA) or land (stay transparent); landFrac tells them apart. The
// land-fraction raster may be omitted (e.g. pure unit paint) -> non-positive is transparent.
function paintRaster(ctx, raster, W, H, landFrac) {
  const img = ctx.createImageData(W, H);
  const px = img.data;
  for (let k = 0, p = 0; k < raster.length; k++, p += 4) {
    const c = raster[k] > 0
      ? ui.colorForHs(raster[k])
      : (landFrac && landFrac[k] < 0.5 ? ui.CALM_RGBA : [0, 0, 0, 0]);
    px[p] = c[0]; px[p + 1] = c[1]; px[p + 2] = c[2]; px[p + 3] = c[3];
  }
  ctx.putImageData(img, 0, 0);
}

// Async PNG encode: paint the same raster into an OffscreenCanvas, then let the browser
// encode to a blob off the main thread. Resolves to an object URL.
function encodeOffscreen(raster, W, H, landFrac) {
  const off = new OffscreenCanvas(W, H);
  paintRaster(off.getContext('2d'), raster, W, H, landFrac);
  return off.convertToBlob({ type: 'image/png' }).then((blob) => URL.createObjectURL(blob));
}

// ---- display smoothing (display-only; stats stay on the raw field) ----
const landFields = new WeakMap();
const landFracCache = new Map();

// Land fraction per display pixel: bilinear gather of a binary land field.
function landMaskRaster(warp, tables, W, H) {
  let field = landFields.get(tables);
  if (!field) {
    field = new Float32Array(tables.depth.length);
    for (let i = 0; i < field.length; i++) field[i] = tables.depth[i] === LAND_U16 ? 1 : 0;
    landFields.set(tables, field);
  }
  const key = `${W}x${H}`;
  let frac = landFracCache.get(key);
  if (!frac) { frac = gatherRaster(field, warp, W, H); landFracCache.set(key, frac); }
  return frac;
}

// Separable masked blur. Land sources (landFrac = 1) get zero weight, so the
// shoreline fringe is removed; weights are normalized per pixel. Pure-land
// pixels are forced to exactly 0. Inputs are never mutated.
function smoothRaster(raster, landFrac, W, H, radius = 2) {
  const r = Math.max(1, radius | 0);
  const n = 2 * r;
  const kern = new Float64Array(n + 1);
  kern[0] = 1;
  for (let i = 1; i <= n; i++) kern[i] = (kern[i - 1] * (n - i + 1)) / i;
  const tmp = new Float32Array(W * H);
  const out = new Float32Array(W * H);
  for (let i = 0; i < H; i++) {
    const row = i * W;
    for (let j = 0; j < W; j++) {
      let sw = 0, sv = 0;
      if (j >= r && j < W - r) {
        const j0 = row + j - r;
        for (let k = 0; k <= n; k++) {
          const w = kern[k] * (1 - landFrac[j0 + k]);
          sw += w; sv += w * raster[j0 + k];
        }
      } else {
        for (let k = -r; k <= r; k++) {
          let jj = j + k;
          if (jj < 0) jj = 0; else if (jj >= W) jj = W - 1;
          const w = kern[k + r] * (1 - landFrac[row + jj]);
          sw += w; sv += w * raster[row + jj];
        }
      }
      tmp[row + j] = sw > 0 ? sv / sw : 0;
    }
  }
  for (let i = 0; i < H; i++) {
    const row = i * W;
    const inner = i >= r && i < H - r;
    for (let j = 0; j < W; j++) {
      let sw = 0, sv = 0;
      if (inner) {
        for (let k = -r; k <= r; k++) {
          const v = row + k * W + j;
          const w = kern[k + r] * (1 - landFrac[v]);
          sw += w; sv += w * tmp[v];
        }
      } else {
        for (let k = -r; k <= r; k++) {
          let ii = i + k;
          if (ii < 0) ii = 0; else if (ii >= H) ii = H - 1;
          const v = ii * W + j;
          const w = kern[k + r] * (1 - landFrac[v]);
          sw += w; sv += w * tmp[v];
        }
      }
      const v = row + j;
      out[v] = landFrac[v] >= 1 ? 0 : (sw > 0 ? sv / sw : 0);
    }
  }
  return out;
}

// ---- lazy frame cache (LRU) ----
function cacheKey(idx, pinIdx, W, H) {
  return `${idx}|${pinIdx}|${W}x${H}`;
}

// Rough memory of one cached frame: the encoded data URL is the payload.
function frameBytes(entry) {
  if (!entry) return 0;
  return (entry.url ? entry.url.length * 2 : 0) + 64;
}

function createFrameCache(opts = {}) {
  const max = opts.max || FRAME_CACHE_MAX;
  const sizeOf = opts.sizeOf || frameBytes;
  const onEvict = opts.onEvict;
  const map = new Map();
  let bytes = 0, peakBytes = 0;
  function drop(key) {
    const v = map.get(key);
    bytes -= sizeOf(v);
    map.delete(key);
    if (onEvict) onEvict(key, v); // lets the app revoke a blob: object URL
  }
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const v = map.get(key);
      map.delete(key); map.set(key, v); // touch -> most recently used
      return v;
    },
    has(key) { return map.has(key); },
    set(key, entry) {
      if (map.has(key)) drop(key);
      map.set(key, entry);
      bytes += sizeOf(entry);
      while (map.size > max) drop(map.keys().next().value);
      if (bytes > peakBytes) peakBytes = bytes;
      return entry;
    },
    clear() { for (const k of [...map.keys()]) drop(k); bytes = 0; },
    keys() { return [...map.keys()]; },
    get size() { return map.size; },
    get bytes() { return bytes; },
    get peakBytes() { return peakBytes; },
    get max() { return max; },
  };
}

// ---- browser app ----
let boatClass = ui.BOAT_CLASS_DEFAULT;
let nowIdxGlobal = 0;
let bestSeries = null;
let bestStartIdx = 0;
let bestGen = 0;

async function mount(deps) {
  const { tables: T, wind, sunTimes } = deps;
  const sunTimesUtc = sunTimes && sunTimes.sunTimesUtc;
  const note = document.getElementById('note');
  const noteMsg = document.getElementById('note-msg');
  const noteRetry = document.getElementById('note-retry');
  const bootEl = document.getElementById('boot');
  const bootText = document.getElementById('boot-text');
  const bootBar = document.getElementById('boot-bar');
  const body = document.body;
  const canvas = document.getElementById('field');
  const cctx = canvas.getContext('2d');
  const deck = document.getElementById('deck');
  const trackEl = document.getElementById('track');
  const timeline = document.getElementById('timeline');
  const trackTape = document.getElementById('track-tape');
  const trackDays = document.getElementById('track-days');
  const trackTicks = document.getElementById('track-ticks');
  const trackLabel = document.getElementById('track-label');
  const timePill = document.getElementById('time-pill');
  const nowTick = document.getElementById('now-tick');
  const centerGuide = document.getElementById('center-guide');
  const horizonEl = document.getElementById('horizon');
  const h24Btn = document.getElementById('h-24h');
  const h15Btn = document.getElementById('h-15d');
  const lakeEl = document.getElementById('lake');
  const gustEl = document.getElementById('gust');
  const heroNum = document.getElementById('hero-num');
  const heroSub = document.getElementById('hero-sub');
  const gaugeBars = document.getElementById('gauge-bars');
  const headerEl = document.querySelector('header');
  const comfortChip = document.getElementById('comfort-chip');
  const confEl = document.getElementById('conf-badge');
  const liveStrip = document.getElementById('live-strip');
  const livePillEl = document.getElementById('live-pill');
  const liveNoteEl = document.getElementById('live-note');
  const shelterStrip = document.getElementById('shelter-strip');
  const calmEl = document.getElementById('calm-pill');
  const rampEl = document.getElementById('ramp-pill');
  const bestStrip = document.getElementById('best-strip');
  const bestPill = document.getElementById('best-pill');
  const boatSelect = document.getElementById('boat-class');
  const windBadge = document.getElementById('wind-badge');
  const badgeText = document.getElementById('wind-badge-text');
  const badgeArrow = document.getElementById('wind-badge-arrow');
  const playBtn = document.getElementById('play');
  const card = document.getElementById('card');
  const copyBtn = document.getElementById('card-copy');
  const cardTierEl = document.getElementById('card-tier');
  const mapEl = document.getElementById('map');
  const readout = document.getElementById('readout');
  // Panel chrome must not double as a map tap: without this, clicking the card's X (or the
  // wind badge) also fires Leaflet's map click, which re-drops the pin and reopens the card.
  ['click', 'mousedown', 'touchstart', 'dblclick'].forEach((t) => {
    card.addEventListener(t, (e) => e.stopPropagation());
    windBadge.addEventListener(t, (e) => e.stopPropagation());
    horizonEl.addEventListener(t, (e) => e.stopPropagation());
  });
  // Stage 8F: tap/Enter on the confidence badge shows the model wave-height range.
  const confPop = document.getElementById('conf-pop');
  let confPopTimer = null;
  function showConfPop() {
    if (!confEl || confEl.hidden || !confEl.dataset.range || !confPop) return;
    confPop.textContent = confEl.dataset.range;
    confPop.hidden = false;
    if (confPopTimer) clearTimeout(confPopTimer);
    confPopTimer = setTimeout(() => { confPop.hidden = true; confPopTimer = null; }, 4000);
  }
  if (confEl) {
    confEl.addEventListener('click', showConfPop);
    confEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        showConfPop();
      }
    });
  }
  const q = new URLSearchParams(location.search);
  const point = wind.pointFromQuery(location.search);
  const DEFAULT_HINT = 'tap the lake for a local readout';

  // Sun tick helpers: local-time minute-of-day and clock string (America/Chicago).
  function chicagoMinutes(utcMs) {
    if (utcMs == null) return null;
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hour12: false,
    });
    const p = {};
    for (const part of fmt.formatToParts(new Date(utcMs))) p[part.type] = part.value;
    return parseInt(p.hour, 10) * 60 + parseInt(p.minute, 10);
  }
  function formatChicagoClock(utcMs) {
    if (utcMs == null) return '';
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hour12: true,
    });
    return fmt.format(new Date(utcMs)).replace(/:00 /, ':').replace(' AM', 'a').replace(' PM', 'p');
  }

  // ---- stage 5D: horizon state (never let storage throw-crash boot) ----
  const HORIZON_KEY = 'bpc.horizon';
  function readStoredHorizon() {
    try {
      const v = localStorage.getItem(HORIZON_KEY);
      return v === '24h' || v === '15d' ? v : null;
    } catch (err) { return null; }
  }
  function storeHorizon(h) {
    try { localStorage.setItem(HORIZON_KEY, h); } catch (err) { /* private mode */ }
  }
  function queryHorizon() {
    const v = q.get('h');
    return v === '24h' || v === '15d' ? v : null;
  }
  let horizon = queryHorizon() || readStoredHorizon() || '24h';
  // Resolved horizon is written to both the store and the URL, ?h= merged over existing params.
  function persistHorizon(h) {
    horizon = h;
    storeHorizon(h);
    const params = new URLSearchParams(location.search);
    params.set('h', h);
    history.replaceState(null, '', `${location.pathname}?${params.toString()}${location.hash}`);
  }
  function setHorizonPressed(h) {
    h24Btn.setAttribute('aria-pressed', h === '24h' ? 'true' : 'false');
    h15Btn.setAttribute('aria-pressed', h === '15d' ? 'true' : 'false');
  }

  // ---- stage 8D: boat-class comfort profile (localStorage, private-mode safe) ----
  const BOAT_KEY = 'bpc-boat-class';
  function readStoredBoatClass() {
    try {
      const key = localStorage.getItem(BOAT_KEY);
      return key ? ui.boatProfile(key).key : null;
    } catch (err) { return null; }
  }
  const storedBoat = readStoredBoatClass();
  if (storedBoat) boatClass = storedBoat;
  if (boatSelect) boatSelect.value = boatClass;
  if (boatSelect) {
    boatSelect.addEventListener('change', () => {
      boatClass = ui.boatProfile(boatSelect.value).key;
      boatSelect.value = boatClass;
      try { localStorage.setItem(BOAT_KEY, boatClass); } catch (err) { /* private mode */ }
      if (frames.length) showFrame(cur);
    });
  }

  const reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (reducedMotion) body.classList.add('reduced-motion');
  const dpr = () => window.devicePixelRatio || 1;

  let tables = null, warp = null, gamma = 0, features = [], centroid = null, bounds = null;

  // ---- loading skeleton + retry toast ----
  function boot(text, frac) {
    bootText.textContent = text;
    if (frac == null) bootEl.classList.add('indeterminate');
    else { bootEl.classList.remove('indeterminate'); bootBar.style.width = `${Math.round(frac * 100)}%`; }
    bootEl.classList.remove('hidden');
    bootHidden = false; // 5D.2: a freshly shown skeleton hides again on the next painted frame
  }
  function hideBoot() { bootEl.classList.add('hidden'); }
  function showNote(msg, retryFn) {
    noteMsg.textContent = msg;
    note.style.display = 'flex';
    noteRetry.hidden = !retryFn;
    noteRetry.onclick = retryFn || null;
  }
  function hideNote() { note.style.display = 'none'; noteRetry.onclick = null; }

  function fetchJson(url) {
    return fetch(url).then((r) => {
      if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
      return r.json();
    });
  }

  // Streaming fetch driven by Content-Length; null fraction = indeterminate.
  async function fetchProgress(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
    const total = Number(res.headers.get('Content-Length'));
    if (!res.body || !Number.isFinite(total) || total <= 0) {
      const buf = await res.arrayBuffer();
      onProgress(null);
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(got / total);
    }
    const merged = new Uint8Array(got);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.length; }
    return merged.buffer;
  }

  // Decoded map data is loaded once; a wind retry never refetches these.
  async function loadMapData() {
    if (tables) return;
    boot('Loading wave map…', null);
    const meta = await fetchJson('public/meta.v1.json');
    const bins = await fetchProgress('public/tables.v1.bin', (f) => boot('Loading wave map…', f));
    const w = await fetchJson('public/warp.v1.json');
    const [spots, rampsJson] = await Promise.all([
      fetchJson('public/spots.v1.json'),
      fetchJson('public/ramps.v1.json'),
    ]);
    tables = T.decodeTables(bins);
    warp = w;
    gamma = meta.gamma_deg;
    features = spots.features || [];
    rampFeatures = rampsJson.ramps || [];
    centroid = ui.centroidOfCorners(meta.wgs84_corners || w.corners);
    bounds = displayBounds(warp);
  }

  const legendBar = document.getElementById('legend-card-bar');
  if (legendBar) legendBar.style.background = ui.rampGradient();

  function isShoreCell(lat, lon) {
    const g = lonlatToGrid(warp, lon, lat);
    const r0 = Math.round(g.row), c0 = Math.round(g.col);
    const d = Math.ceil(ui.SHORE_RADIUS_M / 100);
    for (let r = r0 - d; r <= r0 + d; r++) {
      if (r < 0 || r >= BATHY_ROWS) continue;
      for (let c = c0 - d; c <= c0 + d; c++) {
        if (c < 0 || c >= BATHY_COLS) continue;
        if (tables.depth[r * BATHY_COLS + c] !== LAND_U16) continue;
        const ll = gridToLonlat(warp, c, r);
        if (ui.haversineM(lat, lon, ll.lat, ll.lon) <= ui.SHORE_RADIUS_M) return true;
      }
    }
    return false;
  }

  function sectorInfo(lat, lon) {
    return { name: ui.sectorFor(lat, lon, centroid), shore: isShoreCell(lat, lon) };
  }

  const scratch = {
    out: new Float64Array(BATHY_CELLS),
    afterKs: new Float64Array(BATHY_CELLS),
    ts: new Float64Array(BATHY_CELLS),
  };

  let map = null, overlay = null;
  let frames = [];
  let shoreDay = null;    // 6B: shore series matching `frames`; null when unavailable
  let nowcast = null;     // 8C: live NWS nowcast from the last ingest; null when absent
  let nowcastForecastSpeed = null; // the now-forecast speed the NWS delta is judged against
  let stepMin = 15;
  let cur = 0;
  const wideCache = {};   // wide ingest results keyed by horizon ('7d'/'15d') for zero-fetch toggles
  let widening = false;   // re-entry guard while the 7-day fetch is in flight
  let applied = false;    // true after the first successful applyWindData (boot overrides)
  let nowTickIdx = null;  // now-index the hairline shows (null = hidden)
  let pinned = null;
  let pin = null;
  let playing = false;
  let timer = null;
  let builtMs = 0;
  let bootHidden = false;
  let readoutTimer = null;
  let mapReady = false;
  let scheduleRefit = () => {}; // 6.3 item 2: assigned once the map exists (debounced fitLake)

  function setupMap() {
    if (mapReady) return;
    mapReady = true;
  map = L.map('map', {
    zoomControl: true,
    zoomSnap: 0.1,      // fractional zoom levels
    zoomDelta: 0.5,     // half-step on the +/- buttons
    touchZoom: true,
    zoomAnimation: true,
    wheelPxPerZoomLevel: 90,
    inertia: false, // 6.4 D1.1: no momentum — the release tail collapses to one fixed-duration recoil (SPEC §1.4)
    maxBoundsViscosity: 0.75, // 6.3 D2.3: rubber-band feel at the pan box edges
  });
  // 6B.4: drop Leaflet's default "Leaflet |" prefix — TILE_ATTRIBUTION carries its own
  // (shorter) Leaflet link, and the doubled credit was what made the string too wide.
  if (map.attributionControl) map.attributionControl.setPrefix(false);
  L.tileLayer(TILE_URL, {
    maxZoom: TILE_MAX_ZOOM, attribution: TILE_ATTRIBUTION, detectRetina: true,
  }).addTo(map);
  const llBounds = [[bounds.south, bounds.west], [bounds.north, bounds.east]];
  // Depth contours (DNR Mille Lacs bathymetry → public/depth.v1.png, regen:
  // tools/export_depth_raster.py) as a static raster in the SAME lat/lng frame
  // as the wave overlay. Index contours at 10-ft steps, single raster at all
  // zooms (zoom staging retired). imageOverlay re-anchors to bounds on every
  // move/zoom, so a raster can't drift vs the basemap (stage-6.4 §D3.3 lesson:
  // a custom canvas re-deriving this math DID drift). Added BEFORE the wave
  // overlay so waves paint on top; line alpha is baked into the PNG (tune
  // there, not here).
  const depthLayer = L.imageOverlay('public/depth.v1.png', llBounds, { interactive: false }).addTo(map);

  overlay = L.imageOverlay('data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    llBounds, { opacity: OVERLAY_OPACITY }).addTo(map);
  // Auto-fit the lake edge-to-edge: no static setView/zoom, padding keeps the
  // east/west shorelines off the viewport edges on portrait phones.
  // 6B.2: reserve the LIVE header band (72 px of content + any notch inset) plus a
  // 12 px clearance, so the lake edge stays visible under the floating band on any
  // device instead of a hard-coded 84 px.
  const headerBand = () => Math.round((document.querySelector('header') || {}).getBoundingClientRect
    ? document.querySelector('header').getBoundingClientRect().height : 72);
  const lakeBounds = L.latLngBounds(llBounds);
  // 6.3: animate:false — the fit must be READ back synchronously (getZoom/getCenter below);
  // with zoomAnimation a resize refit would measure the previous viewport's fit and install
  // a stale minZoom floor (Trap 2).
  const fitOpts = { paddingTopLeft: [12, headerBand() + 12], paddingBottomRight: [12, 12], maxZoom: 12, animate: false };
  // 6.3 trap: getBoundsZoom reads getMinZoom as its clamp, so a shrink (rotation, chrome
  // appearing) with a floor already installed returns a zoom that crops the lake.
  // The setMinZoom(0)-before-measure / setMinZoom(fitZoom)-after order is load-bearing.
  const fitLake = () => {
    map.setMinZoom(0);                        // measure the fit free of our own floor
    map.fitBounds(llBounds, fitOpts);
    const fitZoom = map.getZoom();            // snapped, post-maxZoom(12)
    const fitCenter = map.getCenter();        // carries the header offset
    // Pan fence = ONE mechanism (Reid): the rubber band itself is the recentering
    // force. When the whole lake fits the viewport (the floor view), the fence IS
    // the fitted frame + 2%, so the native maxBounds resistance engages immediately
    // and the existing elastic snap-back lands on the fitted centre — no separate
    // moveend spring (tried; felt like two effects fighting). If the viewport is
    // too small to hold the lake (fit clamped by maxZoom), the fence falls back to
    // the lake frame so panning stays free inside the lake.
    const fitted = map.getBounds();
    map.setMaxBounds(lakeBounds.contains(fitted)
      ? fitted.pad(0.02)
      : lakeBounds.pad(0.05));
    map.setMinZoom(fitZoom);                  // zoom floor = this viewport's fit
    if (map.getZoom() < fitZoom) map.setZoom(fitZoom);
  };
  // 6.3 Trap 2: a resize/rotation moves the fit and would leave the floor stale.
  // 6.4 D1.4: if the debounce lands mid-pan, re-arm (bounded) so the refit still lands
  // after the gesture instead of being silently dropped.
  let refitTimer = null;
  let refitRearms = 0;
  scheduleRefit = () => {
    if (refitTimer) clearTimeout(refitTimer);
    refitRearms = 0;
    const attempt = () => {
      if (map && map.dragging && map.dragging.moving() && refitRearms < 40) {
        refitRearms++;
        refitTimer = setTimeout(attempt, 175);
        return;
      }
      fitLake();
    };
    refitTimer = setTimeout(attempt, 175);
  };
  fitLake();
  // The flex layout can settle after the first paint; refit once the container is real.
  requestAnimationFrame(() => map.invalidateSize());
  window.addEventListener('load', () => { fitLake(); map.invalidateSize(); scheduleRegather(); }, { once: true });
  map.on('click', (ev) => {
    if (!placePin(ev.latlng)) {
      dismissPin();
      flashReadout('land — no wave data here');
    }
  });
  map.on('zoomend', scheduleRegather);
  const d0 = desiredDims();
  canvas.width = d0.W;
  canvas.height = d0.H;
  }

  // Zoom-aware raster width: the lake's projected on-screen width grows with zoom,
  // and the viewport can grow on resize. Clamp via targetWidth.
  function overlayScreenWidth() {
    const z = map.getZoom();
    const nw = map.project(L.latLng(bounds.north, bounds.west), z);
    const se = map.project(L.latLng(bounds.south, bounds.east), z);
    const w = Math.abs(se.x - nw.x);
    return Number.isFinite(w) && w > 0 ? w : (mapEl.clientWidth || 384);
  }
  function desiredDims() {
    const css = Math.max(mapEl.clientWidth || 384, overlayScreenWidth());
    let w = playing ? playWidth(css) : targetWidth(css, dpr());
    if (dragRaster) w = Math.min(w, DRAG_RASTER_W); // 6.3 D3.5: cheaper raster while the finger is down
    return pickDisplayDims(bounds, w);
  }
  const frameCache = createFrameCache({
    max: FRAME_CACHE_MAX,
    onEvict: (key, entry) => { if (entry) revokeUrl(entry.url); },
  });

  // ---- stage 5G: deck-wide scrub surface + scrolling tape ----
  let viewportW = 0;      // #timeline width = the viewing window
  let scrubbing = false;
  let scrubPointerId = null;
  let scrubRaf = 0;
  let scrubX = 0;
  let scrubStartX = 0;
  let scrubStartIdx = 0;
  // Stage 5H: decoupled drag. UI runs every frame; the map paint is throttled.
  let dragIdx = null;          // newest index the map owes a paint (UI already shows it)
  let pendingPaintIdx = null;  // newest target stashed while throttled/busy
  let paintArmed = false;
  let paintRaf = 0;
  let lastMapPaintMs = 0;
  let paintGen = 0;            // bumped per committed paint; stale encodes are dropped
  let inFlightEncode = 0;      // convertToBlob calls not yet settled
  let lastOverlayUrl = null;   // overlay URL dedupe (cache hits re-apply the same blob:)
  // 6.3 D3.5: drag-class raster. Set on the first drag-move that schedules a paint; a tap
  // never flips it, so the rest dims survive. Restored before the pointerup settle render.
  let dragRaster = false;
  let suspendStartMs = 0;     // 6.4 D2.2: start of the current suspension (valve clock)
  let stickyHead = null;       // 5L: wide (24h) day header, clamped in writeTape
  let scrubMinutes = null;     // 6.2: continuous minute position under the reticle mid-drag

  // Cached once per gesture / on layout change; never read in the move path.
  function refreshRailRect() {
    viewportW = timeline.getBoundingClientRect().width;
  }

  // Re-place the now hairline from the stored now-index (safe to call after width changes).
  // The hairline lives INSIDE the tape, so it scrolls in and out of view naturally.
  function placeNowTick() {
    if (nowTickIdx == null || !frames.length || !viewportW) return;
    nowTick.style.left = `${nowTickIdx * pxPerFrame(horizon, viewportW)}px`;
  }

  // Single writer for the tape transform: centre the active frame under the fixed reticle.
  // 5L: also clamps the wide day header to the window's left edge so it stays visible.
  function applyTapeTransform(tx) {
    trackTape.style.transform = 'translateX(' + tx + 'px)';
    // v1.1 centre guide: counter-translate so the line stays pinned to the reticle
    // column while the tape renders tx. Same .32s glide as the tape (mirrored to
    // 'none' during gestures), so it stays exactly centred through glides too.
    if (centerGuide && viewportW) centerGuide.style.transform = 'translateX(' + (viewportW / 2 - tx) + 'px)';
    if (stickyHead) {
      const want = Math.max(6, (-tx) + STICKY_INSET - stickyHead.blockLeft);
      if (stickyHead.el.style.left !== want + 'px') stickyHead.el.style.left = want + 'px';
    }
  }
  function writeTape(idx) {
    if (!viewportW) return;
    applyTapeTransform(tapeTranslate(idx, pxPerFrame(horizon, viewportW), viewportW / 2));
  }
  // 6.2: drag writer — continuous minutes, so the tape follows the finger 1:1 instead of
  // stepping frame to frame. Same reticle identity and sticky-header clamp.
  function writeTapeMinutes(minutes) {
    if (!viewportW) return;
    applyTapeTransform(tapeTranslateMinutes(minutes, pxPerMinute(horizon, viewportW, stepMin), viewportW / 2));
  }

  // Stage 5H §C1: overlay URL dedupe — cache hits re-apply the same blob: URL today.
  function setOverlayUrl(url) {
    if (!url || url === lastOverlayUrl) return;
    lastOverlayUrl = url;
    overlay.setUrl(url);
  }
  // A different W×H is a different image even if the URL string repeats.
  function resetOverlayDedupe() { lastOverlayUrl = null; }

  // 6.3: move the canvas to the class desiredDims() now reports (drag vs rest raster).
  function applyDesiredDims() {
    const d = desiredDims();
    if (d.W === canvas.width && d.H === canvas.height) return;
    canvas.width = d.W;
    canvas.height = d.H;
    resetOverlayDedupe(); // same URL at a new W×H is a different image
  }

  // Stage 5H §B1: UI-only drag step. Cheap by construction — text + one transform.
  function scrubUiTo(idx) {
    dragIdx = idx;
    updateScrubUi(idx);
    scheduleMapPaint(idx);
  }

  // 6.2: continuous drag step. Same cheap shape (one string + one transform) but the
  // position is measured in minutes, so the pill reads true minute-level timestamps and
  // the tape never snaps. The map still paints on the quantised frame index.
  function scrubUiToMinutes(minutes) {
    scrubMinutes = minutes;
    const step = stepMin > 0 ? stepMin : FRAME_MINUTES;
    const idx = idxFromMinutes(minutes, step, frames.length);
    dragIdx = idx;
    updateScrubUiMinutes(minutes);
    scheduleMapPaint(idx);
  }

  // Stage 5H §B2: throttled map repaint. Newest index always wins; at most one build in
  // flight (busy skip). Re-arms via rAF until the gate opens or the encode settles.
  // 6.4 D2.1: a live scrub suspends encodes outright (D2.2's valve is the only exception).
  function scheduleMapPaint(idx) {
    pendingPaintIdx = idx;
    if (paintArmed) return;
    paintArmed = true;
    paintRaf = requestAnimationFrame(() => {
      paintRaf = 0;
      paintArmed = false;
      const target = pendingPaintIdx;
      pendingPaintIdx = null;
      if (target == null) return;
      // 6.3: the target may already be on screen (a clamped drag, or a drag that came back to
      // the start). 6.2's cache + overlay-dedupe made this a no-op; the drag raster class
      // changes the cache key, so skip explicitly instead of burning a redundant encode.
      if (target === cur) return;
      const now = performance.now();
      const busy = inFlightEncode > 0;
      if (scrubbing) {
        // 6.4 D2.1: no encodes while a scrub is live. The valve (D2.2) opens exactly one
        // anti-freeze paint per SUSPEND_MAX_MS of continuous suspension.
        if (!suspendStartMs) suspendStartMs = now;
        if (now - suspendStartMs < SUSPEND_MAX_MS) { scheduleMapPaint(target); return; }
        suspendStartMs = now; // valve fired: fall through to one paint
      } else if (busy || !shouldPaintMap(now, lastMapPaintMs, busy, MAP_PAINT_MIN_MS)) {
        scheduleMapPaint(target); // busy or gate closed: re-arm with the newest target
        return;
      }
      if (busy) { scheduleMapPaint(target); return; } // valve paint still waits out an in-flight encode
      lastMapPaintMs = now;
      paintGen++;
      showFrame(target, paintGen);
    });
  }

  function cancelMapPaint() {
    pendingPaintIdx = null;
    if (paintRaf) { cancelAnimationFrame(paintRaf); paintRaf = 0; }
    paintArmed = false;
  }

  // Solid segmented day blocks at real width: alternating shades, midnight divider, day
  // headers and the full 3 h sub-row. Blocks are date-string derived; each is sized from
  // its own frame run, so uneven days still tile exactly.
  // 5K: exactly one header per day block, pinned at the block's start on the wide 24 h
  // block (one "Saturday 12" on the tape) and centred on the narrow 7 d blocks.
  // 5L: the wide header is sticky — writeTape() clamps it to the window's left edge.
  function renderTimeline() {
    trackDays.textContent = '';
    trackTicks.textContent = '';
    stickyHead = null;
    trackLabel.textContent = horizon === '24h' ? '24 h' : '15 day';
    if (!frames.length || !viewportW) return;
    const n = frames.length;
    const pxf = pxPerFrame(horizon, viewportW);
    trackTape.style.width = `${n * pxf}px`;
    const parts = dayPartitions(frames);
    const lastPart = parts.length - 1;
    for (let k = 0; k < parts.length; k++) {
      const start = parts[k].index;
      const end = k + 1 < parts.length ? parts[k + 1].index : n;
      const left = start * pxf;
      const w = Math.max(1, (end - start) * pxf);
      const block = document.createElement('div');
      block.className = 'day-block' + (k % 2 ? ' alt' : '');
      if (horizon === '15d' && k >= 10) block.classList.add('outlook'); // days 11–15: outlook-grade
      block.style.left = `${left}px`;
      block.style.width = `${w}px`;
      const label = ui.dayLabel(parts[k].date, true);
      // Exactly one header per day block. A wide (24 h) block pins it left at the day
      // boundary; narrow 7 d blocks keep the centred default from CSS.
      const head = document.createElement('span');
      head.className = 'day-head';
      if (w > 275) {
        head.style.left = '6px';
        head.style.transform = 'none';
        stickyHead = { el: head, blockLeft: left }; // 5L: only the wide 24h block is sticky
      }
      head.textContent = label;
      block.appendChild(head);
      for (let h = 0; h < 24; h += 3) {
        const sub = document.createElement('span');
        sub.className = 'day-sub' + (h === 0 ? ' edge' : '');
        if (h === 0) {
          // Left-anchored so the first tick can never clip against the block edge.
          sub.style.left = '3px';
          sub.style.transform = 'none';
        } else {
          sub.style.left = `${Math.max(6, Math.min(w - 6, (h / 24) * w))}px`;
        }
        sub.textContent = `${(h % 12) || 12}${h < 12 ? 'a' : 'p'}`;
        block.appendChild(sub);
      }
      // 5P: one heat stop per hour (24 samples from the 15-min frames), feeding the
      // per-block ribbon gradient. Appended before the wind numbers so the ribbon paints
      // behind them (no z-index games). Same per-block loop as the ticks; no per-frame work.
      const hourly = [];
      for (let h = 0; h < 24; h++) {
        const hh = String(h).padStart(2, '0') + ':00';
        for (let i = start; i < end; i++) {
          const e = frames[i];
          if (!e || String(e.time).slice(11, 16) !== hh) continue;
          hourly.push(e.speedMph);
          break;
        }
      }
      const heat = document.createElement('div');
      heat.className = 'day-heat';
      heat.setAttribute('aria-hidden', 'true');
      heat.style.backgroundImage = ui.windHeatGradient(hourly);
      block.appendChild(heat);
      // 5P: three-hourly wind labels embedded in the ribbon, mirroring each three-hourly
      // tick's anchor rule so the centres line up within 1.5 px. No label on the boundary
      // 12 tick (no 24:00 frame).
      for (const t of tickWinds(frames, start, end)) {
        const wind = document.createElement('span');
        wind.className = 'day-wind';
        if (t.h === 0) {
          wind.style.left = '3px';
          wind.style.transform = 'none';
        } else {
          wind.style.left = `${Math.max(6, Math.min(w - 6, (t.h / 24) * w))}px`;
        }
        wind.textContent = String(Math.round(t.value));
        block.appendChild(wind);
      }
      // Phase 5: temp labels on the SAME 3-hourly cadence as the wind numbers
      // (tickWinds 'tempF') — same rhythm, same x-mapping, no overlap by construction.
      for (const t of tickWinds(frames, start, end, 'tempF')) {
        if (!Number.isFinite(t.value)) continue;
        const temp = document.createElement('span');
        temp.className = 'day-temp';
        if (t.h === 0) {
          temp.style.left = '3px';
          temp.style.transform = 'none';
        } else {
          temp.style.left = `${Math.max(6, Math.min(w - 6, (t.h / 24) * w))}px`;
        }
        temp.textContent = `${Math.round(t.value)}°`;
        temp.style.color = tempLabelColor(t.value);
        block.appendChild(temp);
      }
      // Phase 5: rain line graph (Windy-style SVG).
      const svgWrap = document.createElement('div');
      svgWrap.className = 'day-rain-svg';
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      // Draw INSIDE the wrapper's frame: .day-rain-svg is inset 3px (left+right), the
      // same frame as the wind ribbon and the day/night bar. The svg previously sized
      // itself w-wide from +3 — 6px wider than its own wrapper — so every day's rain
      // curve overshot the ribbon/bar's right end by ~3px (start flush, end long;
      // Reid). rw = the wrapper frame width, matching the deck's documented rule:
      // padding box is w on the first block, w-1 when the 1px border-left applies
      // (`.day-block + .day-block`), minus the 3px insets. x mapping spans it end to
      // end (first/last points land exactly on the frame edges, so both ends are flush).
      const rw = Math.max(1, Math.round(w - 6 - (k > 0 ? 1 : 0)));
      svg.setAttribute('width', String(rw));
      svg.setAttribute('height', '28');
      svg.setAttribute('viewBox', `0 0 ${rw} 28`);
      svg.setAttribute('aria-hidden', 'true');
      const nFrames = end - start;
      const pts = [];
      for (let i = start; i < end; i++) {
        const e = frames[i];
        if (!e) continue;
        const x = nFrames > 1 ? (i - start) * (rw / (nFrames - 1)) : 0;
        // Rain lane = CHANCE OF PRECIPITATION, true 0-100 scale across the full
        // 28px zone (labels row + curve row). Tall storms rise BEHIND the label;
        // the label's backing pill keeps the text readable when it does.
        // 2.5px floor keeps small chances visible.
        // 0% sits at y=27, NOT 28 (= the svg viewport's bottom edge): with a 1.5px
        // stroke, a centre at 28 gets its bottom half clipped by the svg viewport
        // and the 0% segments render half-thickness (Reid spotted it). 27 = the
        // stroke's full 26.25-27.75 span inside the box, matching every other row.
        const p = Number.isFinite(e.precipProb) ? e.precipProb / 100 : 0;
        const y = p === 0 ? 27 : Math.min(28 - 2.5, 28 - p * 26);
        pts.push(`${x},${y.toFixed(1)}`);
      }
      if (pts.length > 1) {
        const fill = document.createElementNS(ns, 'polygon');
        fill.setAttribute('points', `0,28 ${pts.join(' ')} ${rw},28`);
        fill.setAttribute('fill', 'rgba(100,180,220,.2)');
        svg.appendChild(fill);
        const line = document.createElementNS(ns, 'polyline');
        line.setAttribute('points', pts.join(' '));
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', '#6ba8d4');
        line.setAttribute('stroke-width', '1.5');
        line.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(line);
      }
      svgWrap.appendChild(svg);
      block.appendChild(svgWrap);
      // Phase 5: ONE rain label per day — the day's peak chance. Sits at the peak
      // when it matters (>=25%), else a dimmed midday label so flat days still
      // read a number instead of an unexplained flat line (Reid). Max one per
      // day = can't clutter.
      let maxP = -1, maxI = start;
      for (let i = start; i < end; i++) {
        const e = frames[i];
        const p = e && Number.isFinite(e.precipProb) ? e.precipProb : 0;
        if (p > maxP) { maxP = p; maxI = i; }
      }
      if (maxP >= 0) {
        // Position: ALWAYS day-center (Reid — the peak is the number, not the pin;
        // a moving label looks off). dim below 25% so flat days stay quiet.
        const li = start + Math.floor((end - start) / 2);
        const drop = document.createElement('span');
        drop.className = 'day-rain-label' + (maxP >= 25 ? '' : ' dim');
        // SVG droplet (feather style, like the sun/moon): the emoji's color can't be
        // themed, and the % must read WHITE over the curve while the drop pops blue.
        drop.innerHTML = '<span class="day-rain-drop"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.7l5.7 5.7a8 8 0 1 1-11.4 0z"/></svg></span>' + Math.round(maxP) + '%';
        if (li === start) {
          drop.style.left = '3px';
          drop.style.transform = 'none';
        } else {
          drop.style.left = `${Math.max(14, Math.min(w - 14, (li - start) * pxf))}px`;
        }
        block.appendChild(drop);
      }
      // Phase 5: sunrise + sunset ticks.
      if (sunTimesUtc) {
        const parts0 = parts[k].date.split('-');
        const year = parseInt(parts0[0], 10), month = parseInt(parts0[1], 10), day = parseInt(parts0[2], 10);
        const noonUtc = Date.UTC(year, month - 1, day, 12, 0, 0);
        const sun = sunTimesUtc(noonUtc, wind.DEFAULT_POINT.lat, wind.DEFAULT_POINT.lon);
        if (sun.sunriseMs != null) {
          const riseLocal = chicagoMinutes(sun.sunriseMs);
          const riseX = (riseLocal / 1440) * w;
          // Day/night strip: orange between sunrise and sunset, dark blue outside.
          // Painted before the glyphs so sun/moon sit on their endpoints. Stops are
          // px in the bar's own frame (bar is inset 3px; bordered blocks are 1px
          // narrower) so each colour change lands exactly under its glyph.
          const setX = sun.sunsetMs != null ? (chicagoMinutes(sun.sunsetMs) / 1440) * w : w;
          const bar = document.createElement('div');
          bar.className = 'day-night-bar';
          // Sunset stop sits 2.25px early: the crescent's open bite faces up-right, so
          // the colour change must hide under its thick lobe — at the glyph centre the
          // bar's top edge peeked through the bite. 2.25px ≈ 6-10 min of tape.
          const setStop = setX - 3 - 2.25;
          bar.style.background = `linear-gradient(90deg, #1e3a5f 0px, #1e3a5f ${riseX - 3}px, #f6a623 ${riseX - 3}px, #f6a623 ${setStop}px, #1e3a5f ${setStop}px, #1e3a5f 100%)`;
          block.appendChild(bar);
          const tick = document.createElement('span');
          tick.className = 'day-sun day-sun-rise';
          tick.style.left = `${riseX}px`;
          // feather 'sun': filled disc + 8 rays. The disc is FILLED (not a ring) so the
          // day/night bar can't read through the hole — the glyph stamps over the
          // colour transition. Same outer silhouette: r4.2 + 2.6 stroke = 5.5 units.
          tick.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><circle cx="12" cy="12" r="4.2" fill="currentColor"/><path d="M12 2v2.6M12 19.4V22M4.9 4.9l1.9 1.9M17.2 17.2l1.9 1.9M2 12h2.6M19.4 12H22M4.9 19.1l1.9-1.9M17.2 6.8l1.9-1.9"/></svg>';
          tick.title = `Sunrise ${formatChicagoClock(sun.sunriseMs)}`;
          block.appendChild(tick);
        }
        if (sun.sunsetMs != null) {
          const setLocal = chicagoMinutes(sun.sunsetMs);
          const setX = (setLocal / 1440) * w;
          const tick = document.createElement('span');
          tick.className = 'day-sun day-sun-set';
          tick.style.left = `${setX}px`;
          // crescent moon (feather-style path) — geometric centring only: the path's
          // bbox centre (11.97) sits on the viewBox centre (12), and the declared
          // circle implied by the outer arc is centred too. No optical offsets.
          tick.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
          tick.title = `Sunset ${formatChicagoClock(sun.sunsetMs)}`;
          block.appendChild(tick);
        }
      }
      // Midnight boundary tick, right-anchored, on the 24 h tape's final block only:
      // wide-horizon blocks end mid-tick and would double the label.
      if (horizon === '24h' && k === lastPart) {
        const edge = document.createElement('span');
        edge.className = 'day-sub edge';
        edge.style.right = '2px';
        edge.style.left = 'auto';
        edge.style.transform = 'none';
        edge.textContent = '12a';
        block.appendChild(edge);
      }
      trackDays.appendChild(block);
    }
  }

  // Re-render on resize (debounced); the rail rect is refreshed by the caller first.
  let timelineTimer = null;
  function scheduleTimeline() {
    if (timelineTimer) clearTimeout(timelineTimer);
    timelineTimer = setTimeout(() => { timelineTimer = null; renderTimeline(); }, 100);
  }

  // Single feedback helper, called by showFrame (play + programmatic) and by scrub.
  // The pill is permanent and fixed: only its text changes; the tape moves underneath.
  function updateScrubUi(idx) {
    if (!frames.length || !viewportW) return;
    const e = frames[idx];
    const text = ui.formatPillTime(e.time);
    if (timePill.textContent !== text) timePill.textContent = text;
    trackEl.setAttribute('aria-valuenow', String(idx));
    trackEl.setAttribute('aria-valuetext',
      `${ui.formatClockLocal(e.time)}, ${ui.dayLabel(e.time, true)}`);
    writeTape(idx);
  }

  // 6.2: minute-level feedback for the continuous drag path. The pill reads the TRUE minute
  // under the reticle (floor frame + residual minutes, DST-safe via ui.formatPillTimeAt)
  // while the aria index and the map lookup stay on the 15-min frame grid.
  function updateScrubUiMinutes(minutes) {
    if (!frames.length || !viewportW) return;
    const step = stepMin > 0 ? stepMin : FRAME_MINUTES;
    const total = Math.round(minutes);
    const i = Math.max(0, Math.min(frames.length - 1, Math.floor(total / step)));
    const e = frames[i];
    const text = ui.formatPillTimeAt(e.time, total - i * step) || ui.formatPillTime(e.time);
    if (timePill.textContent !== text) timePill.textContent = text;
    trackEl.setAttribute('aria-valuenow', String(idxFromMinutes(total, step, frames.length)));
    trackEl.setAttribute('aria-valuetext', `${text}, ${ui.dayLabel(e.time, true)}`);
    writeTapeMinutes(minutes);
  }

  deck.addEventListener('pointerdown', (e) => {
    if (!frames.length) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button, [role=button], a, input')) return;
    e.preventDefault();
    refreshRailRect();
    scrubbing = true;
    scrubPointerId = e.pointerId;
    dragIdx = null;
    const wasPlaying = playing;
    if (wasPlaying) pause(); // capture only; never auto-resume
    deck.setPointerCapture(e.pointerId);
    scrubStartX = e.clientX;
    scrubStartIdx = cur;
    // 6.2: the drag baseline in minutes, so the offset is continuous from the very first
    // pointermove (the pill can read 7:04 instead of jumping to 7:00 or 7:15).
    scrubMinutes = cur * (stepMin > 0 ? stepMin : FRAME_MINUTES);
    // 6.4 D3.2 + rapid-drag fix: a new gesture CANCELS any pending neighbour warm (the
    // drag-start warm was dead weight — prefetchNeighbours bails while scrubbing; the
    // release path re-schedules). Cancel, never race.
    cancelPendingPrefetch();
    trackTape.style.transition = 'none'; // drag follows the finger 1:1
    // v1.1: the centre guide mirrors every glide-state change, so it stays pinned
    // during drags / snaps / playback glides (it can never lag the tape).
    if (centerGuide) centerGuide.style.transition = 'none';
  });
  deck.addEventListener('pointermove', (e) => {
    if (!scrubbing || e.pointerId !== scrubPointerId) return;
    scrubX = e.clientX;
    if (scrubRaf) return;
    scrubRaf = requestAnimationFrame(() => {
      scrubRaf = 0;
      if (!scrubbing) return;
      // A real drag-move switches to the cheap drag raster; a tap never reaches here.
      if (!dragRaster) { dragRaster = true; applyDesiredDims(); }
      // 6.2: continuous drag. The tape translate and the pill clock both run on raw pixel
      // deltas converted to minutes; the canvas keeps querying the 96-frame array via
      // Math.round(minutes / step) inside scrubUiToMinutes (see scheduleMapPaint).
      const step = stepMin > 0 ? stepMin : FRAME_MINUTES;
      const ppm = pxPerMinute(horizon, viewportW, step);
      const maxMin = Math.max(0, (frames.length - 1) * step);
      // 5H: UI-only step (zero drag latency); the map catches up on its own throttle.
      scrubUiToMinutes(minutesFromDrag(scrubX - scrubStartX, scrubStartIdx * step, ppm, maxMin));
    });
  });
  function endScrub(e) {
    if (!scrubbing || (e && e.pointerId !== scrubPointerId)) return;
    scrubbing = false;
    scrubPointerId = null;
    // 5H §B3 snap, firm-stop edition: the finger released at a continuous position; the
    // quantised frame write happens while the glide is STILL OFF (drag set it 'none' at
    // pointerdown). A .32 s CSS transition on a <=half-frame (<=3 px) snap animated as a
    // slow creep AFTER release — reads as a glitch (Reid). Instant snap at that distance
    // is invisible; the playback glide is re-armed right after the synchronous write.
    scrubMinutes = null;
    suspendStartMs = 0; // 6.4 D2.2: release the valve clock for the next gesture
    // 6.3 D3.5: restore the rest raster class before the full-width settle render.
    if (dragRaster) { dragRaster = false; applyDesiredDims(); }
    if (dragIdx != null && frames.length) {
      cancelMapPaint();
      paintGen++; // invalidate any drag encode still in flight
      lastMapPaintMs = performance.now();
      showFrame(dragIdx, paintGen);
      // Flush the style recalc NOW so the snap lands instantly under transition:'none'.
      // Without this flush the snap write + the re-arm below batch into ONE recalc, where
      // the after-change style already has the .32 s glide — the result was a <=3 px snap
      // animated as a post-release creep (Reid's glitch, measured: -108.037 -> -105.188
      // over ~250 ms at 0.15 px/frame). CSS Transitions evaluate the AFTER-change style.
      void trackTape.offsetWidth;
      dragIdx = null;
      // 6.4 D3.2: settle paint done; warm the released index's neighbours while idle. Delayed by
      // 250 ms so the warm-up builds cannot compete with the settle's own cold build + encode/
      // decode window (measured 2026-09-14: 150.2 ms to the settle's visible paint with the
      // warm-up inside that window vs 12.4 ms without). Cancellable: a new drag kills it.
      schedulePrefetchNeighbours(250);
    }
    trackTape.style.transition = ''; // re-arm the playback glide (after the snap write)
    if (centerGuide) centerGuide.style.transition = ''; // guide rides the same glide
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    deck.addEventListener(type, endScrub);
  }

  trackEl.addEventListener('keydown', (e) => {
    if (!frames.length) return;
    let idx;
    switch (e.key) {
      case 'ArrowLeft': idx = cur - 1; break;
      case 'ArrowRight': idx = cur + 1; break;
      case 'PageUp': idx = cur + 4; break;
      case 'PageDown': idx = cur - 4; break;
      case 'Home': idx = 0; break;
      case 'End': idx = frames.length - 1; break;
      default: return;
    }
    e.preventDefault();
    pause();
    requestFrame(Math.max(0, Math.min(frames.length - 1, idx)));
  });

  // Snapshot of the frame the overlay is currently showing; the async encode compares against it.
  function currentMeta() {
    return { idx: cur, pinIdx: pinned ? pinned.i : -1, W: canvas.width, H: canvas.height };
  }

  function frameFor(idx, gen) {
    if (!frames.length) return null;
    const W = canvas.width, H = canvas.height;
    const pinIdx = pinned ? pinned.i : -1;
    const key = cacheKey(idx, pinIdx, W, H);
    const hit = frameCache.get(key);
    if (hit) return hit;
    const t0 = performance.now();
    const f = computeFrame(tables, frames[idx], { gamma, ...scratch });
    const shelterRank = shelter.rankShelters(f.capped, tables, warp, features, rampFeatures);
    const raster = gatherRaster(f.capped, warp, W, H);
    const landFrac = landMaskRaster(warp, tables, W, H);
    const smooth = smoothRaster(raster, landFrac, W, H);
    const p10Ft = ui.p10(f.capped);
    const avgHsFt = ui.mean(f.capped);
    const peak = gridToLonlat(warp, f.maxIdx % BATHY_COLS, Math.floor(f.maxIdx / BATHY_COLS));
    const stats = {
      maxHs: f.maxHs, maxIdx: f.maxIdx, rollerFt: f.rollerFt, hlMax: f.hlMax,
      p10Ft, avgHsFt, peakLat: peak.lat, peakLon: peak.lon, entry: frames[idx],
      shelter: shelterRank,
    };
    const pinVals = pinned ? { hsKs: f.afterKs[pinned.i], ts: f.ts[pinned.i] } : null;
    const entry = { url: null, stats, pinVals };
    frameCache.set(key, entry);
    const meta = { idx, pinIdx, W, H };
    let pending = null;
    if (offscreenSupported()) {
      pending = encodeOffscreen(smooth, W, H, landFrac); // raster paint is sync; PNG encode is not
    } else {
      paintRaster(cctx, smooth, W, H, landFrac); // fallback: old synchronous path
      entry.url = canvas.toDataURL();
    }
    const ms = performance.now() - t0;
    builtMs += ms;
    body.dataset.precomputeMs = builtMs.toFixed(1);
    body.dataset.frameMs = ms.toFixed(1);
    if (pending) {
      inFlightEncode++;
      const e0 = performance.now();
      pending.then((url) => {
        body.dataset.encodeMs = (performance.now() - e0).toFixed(1);
        if (!frameCache.has(key)) { revokeUrl(url); return; } // evicted while encoding
        entry.url = url;
        if (gen != null && gen !== paintGen) return; // 5H §C2: scrubbed past -> drop
        if (shouldPaintResult(meta, currentMeta())) setOverlayUrl(url); // skip a stale result
      }).catch((err) => { console.error(err); }).finally(() => {
        inFlightEncode--;
        // Busy settled: paint the newest stashed drag target now.
        if (pendingPaintIdx != null) scheduleMapPaint(pendingPaintIdx);
      });
    }
    return entry;
  }

  function setCardField(name, value) {
    const el = card.querySelector(`[data-field="${name}"] .v`);
    if (el) el.textContent = value;
  }

  function updatePinned() {
    if (!pinned || !frames.length) return;
    const built = frameFor(cur);
    if (!built || !built.pinVals) return;
    const d = tables.depth[pinned.i] * 0.25;
    const hsKs = built.pinVals.hsKs, ts = built.pinVals.ts;
    const hs = Math.min(hsKs, 0.6 * d);
    const hm = hmaxFt(hsKs, d);
    const L_m = waveMath.dispersionFast(ts, d * waveMath.FT).L_m;
    const hl = hsKs * waveMath.FT / L_m;
    const e = frames[cur];
    const spot = ui.nameSpot(pinned.latlng.lat, pinned.latlng.lng, features,
      sectorInfo(pinned.latlng.lat, pinned.latlng.lng));
    setCardField('when', ui.stampLine(e.time));
    setCardField('spot', ui.describePin(spot));
    const coordsText = `${pinned.latlng.lat.toFixed(4)}, ${pinned.latlng.lng.toFixed(4)}`;
    setCardField('coords', coordsText);
    copyBtn.dataset.copy = coordsText; // copy sends EXACTLY the displayed string
    setCardField('depth', `${d.toFixed(1)} ft`);
    setCardField('hs', `${hs.toFixed(1)} ft`);
    setCardField('hmax', `${hm.toFixed(1)} ft`);
    setCardField('wind', ui.conditionsLine(e.speedMph, e.dirTrueDeg, e.gustMph));
    const air = Number(e.tempF);
    setCardField('airtemp', Number.isFinite(air) ? `${Math.round(air)}°F` : '—');
    // v1.2 rev3: the spot's own condition tag ("Walleye Chop"...). Same classifier as the
    // header chip, fed THIS spot's values — so it varies bay by bay. H/L survives only as
    // an input to the tier, not as a raw row (the acronym block read as noise on the phone).
    const tier = ui.comfortTier({ maxHsFt: hs, rollerFt: hm, hlMax: hl, windMph: e.speedMph }, boatClass);
    cardTierEl.className = `pill tier-${tier.key}`;
    cardTierEl.textContent = tier.label;
    card.dataset.tier = tier.key; // v1.2 rev7: tints the card's left spine
    // v1.2 rev8/10: park the card beside the tapped pin (rev8) and center it in the
    // view (rev10) — whole-pixel left so text stays crisp.
    const pinPt = map.latLngToContainerPoint(pinned.latlng);
    const mapSize = map.getSize();
    card.style.top = `${ui.cardTopFor(pinPt.y, card.offsetHeight, mapSize.y)}px`;
    card.style.left = `${Math.max(8, Math.round((mapSize.x - card.offsetWidth) / 2))}px`;
    card.dataset.spot = spot.name || spot.kind;
  }

  function placePin(latlng) {
    pause();
    const g = lonlatToGrid(warp, latlng.lng, latlng.lat);
    const c = Math.round(g.col), r = Math.round(g.row);
    if (c < 0 || r < 0 || c >= BATHY_COLS || r >= BATHY_ROWS) return false;
    const i = r * BATHY_COLS + c;
    if (tables.depth[i] === LAND_U16) return false;
    pinned = { latlng, i };
    frameCache.clear(); // cache key includes pinIdx
    if (pin) pin.setLatLng(latlng);
    else pin = L.circleMarker(latlng, {
      radius: 6, color: '#ffffff', weight: 2, fillColor: '#FF00AA', fillOpacity: 1,
    }).addTo(map);
    card.hidden = false;
    updatePinned();
    return true;
  }

  function dismissPin() {
    if (pin) { map.removeLayer(pin); pin = null; }
    pinned = null;
    frameCache.clear();
    card.hidden = true;
  }

  function showFrame(idx, gen) {
    if (!frames.length) return;
    cur = Math.max(0, Math.min(frames.length - 1, idx));
    const built = frameFor(cur, gen);
    if (!built) return;
    const s = built.stats, e = s.entry;
    if (built.url) setOverlayUrl(built.url); // null while the async encode is in flight
    if (!bootHidden) { bootHidden = true; hideBoot(); }
    body.dataset.hour = e.time;
    body.dataset.stepMin = String(stepMin);
    body.dataset.hsFt = s.maxHs.toFixed(3);
    body.dataset.hmaxFt = s.rollerFt.toFixed(3);
    body.dataset.p10Ft = s.p10Ft.toFixed(3);
    body.dataset.windMph = e.speedMph.toFixed(1);
    body.dataset.bearingGrid = e.bearingGrid.toFixed(3);
    body.dataset.teffH = e.tEffH.toFixed(2);
    body.dataset.boatClass = boatClass;
    // During a drag the tape UI is owned by the continuous scrub path (newest minute);
    // only the map paints. Otherwise the snapped frame owns the pill + tape.
    if (scrubbing && scrubMinutes != null) updateScrubUiMinutes(scrubMinutes);
    else updateScrubUi(cur);
    // 6.2: explicit wind line — "Wind <n> mph · Gust <n> mph". Words not pills (Reid);
    // the lake pill's tier tint retired with the pills: color stays chip + bars only.
    const pills = ui.windPills(e.speedMph, null, e.gustMph);
    lakeEl.textContent = pills.lake;
    gustEl.textContent = pills.gust;
    const wc = waveConfidenceForFrame(tables, e, {
      gamma, out: scratch.out, outAfterKs: scratch.afterKs, outTs: scratch.ts,
    });
    const cb = ui.confidenceBadge(e.confidence, wc);
    if (confEl) {
      if (!cb) {
        confEl.hidden = true;
        confEl.textContent = '—';
        confEl.className = 'conf conf-low';
        confEl.removeAttribute('title');
        delete confEl.dataset.range;
        if (confPop) confPop.hidden = true;
      } else {
        confEl.hidden = false;
        confEl.textContent = cb.text;
        confEl.className = 'conf conf-' + cb.level;
        confEl.title = cb.title;
        confEl.dataset.range = cb.range || '';
        confEl.dataset.level = cb.level;
        confEl.setAttribute('aria-label', `Forecast confidence ${cb.text}. Tap for model range.`);
      }
    }
    body.dataset.confidence = wc ? wc.level : (e.confidence ? e.confidence.level : '');
    const lp = ui.livePill(nowcast, nowcastForecastSpeed);
    if (liveStrip) {
      liveStrip.hidden = false;
      if (livePillEl) livePillEl.hidden = !lp;
      if (lp) {
        if (livePillEl) { livePillEl.textContent = lp.text; livePillEl.className = lp.cls; livePillEl.title = lp.title; }
        if (liveNoteEl) liveNoteEl.textContent = 'NWS';
      } else {
        if (liveNoteEl) liveNoteEl.textContent = '';
      }
    }
    const sl = ui.shelterLine(s.shelter);
    if (shelterStrip) {
      shelterStrip.hidden = !sl;
      if (sl) {
        if (calmEl) calmEl.textContent = sl.calmText;
        if (rampEl) rampEl.textContent = sl.rampText;
        shelterStrip.title = sl.title;
      }
    }
    const c = ui.compass(e.dirTrueDeg, e.speedMph);
    if (c.arrowDeg == null) {
      badgeArrow.style.display = 'none';
      badgeText.textContent = 'Calm';
      windBadge.setAttribute('aria-label', 'Wind calm');
    } else {
      badgeArrow.style.display = 'block';
      badgeArrow.style.transform = `rotate(${c.arrowDeg}deg)`; // downwind flow vector
      badgeText.textContent = `From ${c.sector} ${c.degText}`;
      windBadge.setAttribute('aria-label',
        `Wind from ${c.sector} at ${Math.round(c.fromDeg)} degrees, ` +
        `blowing toward ${Math.round(c.arrowDeg)} degrees`);
    }
    const tier = ui.comfortTier({ maxHsFt: s.maxHs, rollerFt: s.rollerFt, hlMax: s.hlMax,
      windMph: e.speedMph }, boatClass);
    comfortChip.className = `tier-${tier.key}`;
    comfortChip.textContent = tier.label;
    // Hero number + sub + gauge (v1.3 sketch 009)
    headerEl.className = 't-' + tier.key;
    const avg = Number.isFinite(s.avgHsFt) && s.avgHsFt > 0 ? s.avgHsFt : null;
    if (avg != null) {
      heroNum.innerHTML = avg.toFixed(1) + '<small>ft</small>';
      heroNum.setAttribute('aria-label', `Average waves ${avg.toFixed(1)} feet`);
    } else {
      heroNum.innerHTML = '—<small>ft</small>';
      heroNum.setAttribute('aria-label', 'Average waves — feet');
    }
    const sector = sectorInfo(s.peakLat, s.peakLon);
    const spot = ui.nameSpot(s.peakLat, s.peakLon, features, sector);
    const place = ui.shortPlace(spot, sector);
    const peak = Number.isFinite(s.rollerFt) ? s.rollerFt.toFixed(1) : '—';
    heroSub.innerHTML = `Peak <b>${peak} ft</b> · ${place}`;
    const filled = ui.barsForAvg(s.avgHsFt);
    gaugeBars.querySelectorAll('.bar').forEach((b, k) => b.classList.toggle('on', k < filled));
    if (pinned) updatePinned();
    if (playing && frames.length > 1) prefetch(nextPlayIdx(cur, playStep(horizon), frames.length));
  }

  // Warm the next play frame during idle time so the 3 fps loop never waits on a cold build.
  function prefetch(idx) {
    if (!playing || !frames.length) return;
    const run = () => { if (playing) frameFor(idx); };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 200 });
    else setTimeout(run, 0);
  }

  // 6.4 D3.2: warm the neighbours of the shown index so the next scrub/settle is not a cold build.
  // Never builds while a gesture is live — a cold build would eat the frame budget the
  // suspension exists to protect; it runs when idle between gestures, and any new gesture
  // cancels the pending warm outright.
  function prefetchNeighbours() {
    // Per-build bail: a gesture or play can start while the warm is mid-loop; the second
    // build must not ride into a live drag (measured: the forced idle-timeout pair was
    // landing in the gap between rapid tap-drags and hitching them).
    for (let i = cur - 1; i <= cur + 1; i++) {
      if (!frames.length || scrubbing || playing) return;
      if (i >= 0 && i < frames.length && i !== cur) frameFor(i);
    }
  }
  // The pending warm (250 ms timer and/or the idle callback it arms) is cancellable so a
  // new gesture kills it outright instead of racing it.
  let prefetchCan = null;
  function cancelPendingPrefetch() {
    if (prefetchCan) { prefetchCan(); prefetchCan = null; }
  }
  function schedulePrefetchNeighbours(delay = 0) {
    cancelPendingPrefetch();
    const arm = () => {
      if (typeof requestIdleCallback === 'function') {
        const h = requestIdleCallback(prefetchNeighbours, { timeout: 400 });
        prefetchCan = () => cancelIdleCallback(h);
      } else {
        const h = setTimeout(prefetchNeighbours, 0);
        prefetchCan = () => clearTimeout(h);
      }
    };
    if (delay) { const h = setTimeout(arm, delay); prefetchCan = () => clearTimeout(h); }
    else arm();
  }

  // rAF-coalesced: many input/tick events collapse into one render of the LATEST index.
  let pendingIdx = null;
  let rafId = 0;
  function requestFrame(idx) {
    pendingIdx = idx;
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const i = pendingIdx;
      pendingIdx = null;
      if (i != null) showFrame(i);
    });
  }

  function setPlaying(on) {
    const was = playing;
    playing = !!on;
    playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
    playBtn.dataset.state = playing ? 'pause' : 'play';
    if (playing) {
      regather(); // switch to the play-width class before the first tick
      timer = setInterval(() => {
        if (!frames.length) return;
        requestFrame(nextPlayIdx(cur, playStep(horizon), frames.length));
      }, PLAY_INTERVAL_MS);
    } else if (timer) {
      clearInterval(timer);
      timer = null;
    }
    // Back to the full zoom-aware width, debounced so a quick play/pause does not thrash.
    if (was && !playing) scheduleRegather();
  }
  function pause() { if (playing) setPlaying(false); }

  // Re-gather at the zoom-aware width, debounced; the old image stays visible until ready.
  // The cache key carries the dims, so full and play classes coexist without a clear.
  let regatherTimer = null;
  function regather() {
    const d = desiredDims();
    if (d.W === canvas.width && d.H === canvas.height) return;
    canvas.width = d.W;
    canvas.height = d.H;
    resetOverlayDedupe(); // same URL at a new W×H is a different image
    if (frames.length) showFrame(cur);
  }
  function scheduleRegather() {
    if (regatherTimer) clearTimeout(regatherTimer);
    regatherTimer = setTimeout(regather, 150);
  }

  function flashReadout(msg) {
    readout.textContent = msg;
    if (readoutTimer) clearTimeout(readoutTimer);
    readoutTimer = setTimeout(() => { readout.textContent = DEFAULT_HINT; }, 2000);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  playBtn.addEventListener('click', () => setPlaying(!playing));
  document.getElementById('card-close').addEventListener('click', dismissPin);
  // v1.2: copy the pin's coordinates. HTTPS (production) takes the async clipboard API;
  // the http LAN preview is not a secure context, so it falls back to execCommand.
  // 'Copied' appears only when the copy genuinely succeeded.
  let copyResetTimer = null;
  function setCopyTag(state) {
    copyBtn.classList.toggle('done', state === 'done');
    copyBtn.classList.toggle('fail', state === 'fail');
    // Visual feedback is the icon swap (clipboard -> green check); the hidden live region
    // keeps screen readers in the loop.
    copyBtn.querySelector('.sr-only').textContent =
      state === 'done' ? 'Copied' : state === 'fail' ? 'Copy failed' : 'Copy coordinates';
    if (copyResetTimer) clearTimeout(copyResetTimer);
    if (state !== 'copy') copyResetTimer = setTimeout(() => setCopyTag('copy'), 1400);
  }
  copyBtn.addEventListener('click', async () => {
    const text = copyBtn.dataset.copy || '';
    if (!text) return;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (err) { ok = false; }
    if (!ok) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      ta.remove();
    }
    if (ok && navigator.vibrate) navigator.vibrate(10);
    setCopyTag(ok ? 'done' : 'fail');
  });
  // 6.2: the ? explainer and its popover were removed with the shore pill — the two
  // badges are self-labelling, so there is no popover to open, close, focus or trap.
  // A width change moves the rail mapping: re-place the hairline/playhead + day label.
  function resyncTrackUi() {
    updateScrubUi(cur);
    placeNowTick();
  }
  window.addEventListener('resize', () => { refreshRailRect(); scheduleRegather(); scheduleTimeline(); resyncTrackUi(); scheduleRefit(); });
  window.addEventListener('orientationchange', () => { refreshRailRect(); scheduleTimeline(); resyncTrackUi(); scheduleRefit(); });
  // test hook: same handler the map click uses
  window.__bpcTap = (lat, lon) => placePin(L.latLng(lat, lon));

  // Stage 8D part 3: best daylight fishing window across the next 48 h. Runs only on
  // data apply (horizon change/refresh), never on scrub. Failure hides the strip.
  function updateBestWindow() {
    if (!bestStrip) return;
    if (!bestSeries || !bestSeries.length || !sunTimesUtc) { bestStrip.hidden = true; return; }
    try {
      const endEx = Math.min(bestSeries.length, bestStartIdx + 192);
      const entries = [];
      for (let i = bestStartIdx; i < endEx; i += 4) {
        const f = computeFrame(tables, bestSeries[i], { gamma, ...scratch });
        entries.push({ time: bestSeries[i].time, hs: f.maxHs });
      }
      const last = endEx - 1;
      if (last >= bestStartIdx && (last - bestStartIdx) % 4 !== 0) {
        const f = computeFrame(tables, bestSeries[last], { gamma, ...scratch });
        entries.push({ time: bestSeries[last].time, hs: f.maxHs });
      }
      const sunByDate = {};
      for (const e of entries) {
        const date = e.time.slice(0, 10);
        if (sunByDate[date]) continue;
        const [y, m, d] = date.split('-').map(Number);
        const st = sunTimesUtc(Date.UTC(y, m - 1, d, 18), wind.DEFAULT_POINT.lat, wind.DEFAULT_POINT.lon);
        if (st && st.sunriseMs != null) {
          sunByDate[date] = { rise: ui.clockHHMM(st.sunriseMs), set: ui.clockHHMM(st.sunsetMs) };
        }
      }
      const best = ui.bestWindow(entries, sunByDate, { windowHours: 4 });
      const line = ui.bestWindowLine(best);
      if (line) {
        bestStrip.hidden = false;
        bestPill.textContent = line.text;
        bestStrip.title = line.title;
      } else {
        bestStrip.hidden = true;
      }
    } catch (e) {
      bestStrip.hidden = true;
    }
  }

  function applyWindData(data) {
    frames = data.day;
    // Storm demo (?storm=1): sweep each day 0 -> peak -> 0, peaks climbing
    // across the wide window (100 at day 7, easing back to cover 15 days).
    // Lets Reid eyeball the whole rain range on his own phone — live data,
    // real deck, no test hooks elsewhere.
    const stormQ = new URLSearchParams(location.search).get('storm');
    if (stormQ) {
      const peaks = [10, 25, 40, 55, 70, 85, 100, 85, 70, 55, 45, 35, 28, 20, 14];
      const days = new Map();
      for (const f of frames) {
        const date = String(f.time).slice(0, 10);
        if (!days.has(date)) days.set(date, []);
        days.get(date).push(f);
      }
      let di = 0;
      for (const dayFrames of days.values()) {
        const peak = Math.min(100, peaks[Math.min(di, peaks.length - 1)]);
        const n = dayFrames.length;
        dayFrames.forEach((f, i) => {
          f.precipProb = Math.round(peak * Math.sin((Math.PI * i) / (n - 1)));
        });
        di++;
      }
    }
    shoreDay = data.shoreDay || null;
    nowcast = data.nowcast || null;
    nowcastForecastSpeed = data.day && Number.isFinite(data.currentIndex) && data.day[data.currentIndex]
      ? data.day[data.currentIndex].speedMph : null;
    stepMin = data.stepMin || 15;
    builtMs = 0;
    frameCache.clear();
    const d = desiredDims();
    if (d.W !== canvas.width || d.H !== canvas.height) {
      canvas.width = d.W; canvas.height = d.H; resetOverlayDedupe();
    }
    console.info(`lazy frames: ${frames.length} @ ${stepMin} min`);
    trackEl.setAttribute('aria-valuemax', String(Math.max(0, frames.length - 1)));
    refreshRailRect();
    renderTimeline();
    // Query overrides apply only to the first (boot) ingest; toggles/refresh snap to now.
    const bootOverride = !applied && (q.has('hour') || q.has('frame'));
    applied = true;
    const nowIdx = Number.isFinite(data.currentIndex) ? data.currentIndex : 0;
    nowIdxGlobal = nowIdx;
    bestSeries = Array.isArray(data.series) && data.series.length ? data.series : frames;
    const startTime = frames[nowIdxGlobal] && frames[nowIdxGlobal].time;
    const found = startTime ? bestSeries.findIndex((e) => e.time === startTime) : -1;
    bestStartIdx = found >= 0 ? found : 0;
    // The now-tick marks the real "now"; an explicit ?hour=/?frame= override hides it.
    if (!q.has('hour') && !q.has('frame') && frames.length) {
      nowTickIdx = nowIdx;
      nowTick.hidden = false;
      placeNowTick();
    } else {
      nowTickIdx = null;
      nowTick.hidden = true;
    }
    let start;
    if (bootOverride && q.has('hour')) {
      const hh = String(parseInt(q.get('hour'), 10)).padStart(2, '0');
      start = frames.findIndex((e) => e.time.slice(11, 13) === hh);
    } else if (bootOverride && q.has('frame')) {
      start = parseInt(q.get('frame'), 10);
    } else {
      start = nowIdx;
    }
    showFrame(Number.isFinite(start) && start >= 0 ? start : 0);
    const gen = ++bestGen;
    setTimeout(() => { if (gen !== bestGen) return; updateBestWindow(); }, 0);
  }

  // Wind-only retry: map data is already decoded and never refetched.
  async function refreshWind() {
    hideNote();
    boot('Loading wind…', null);
    try {
      const data = await wind.ingest({ point, gamma, horizon });
      if (horizon !== '24h') wideCache[horizon] = data;
      applyWindData(data);
      // fitLake is scoped inside setupMap(); scheduleRefit is its cross-scope bridge
      // (same debounced, mid-pan-safe refit the resize/orientation handlers use).
      scheduleRefit();
    } catch (err) {
      console.error(err);
      hideBoot();
      nowcast = null;
      showNote('wind unavailable — retry', refreshWind);
    }
  }

  // 24h/wider -> wide: fetch the target horizon once, cache it, then apply.
  // Each wide horizon caches separately, so toggling 7d <-> 15d is zero-fetch
  // after the first visit to each.
  async function widenTo(h) {
    if (widening || horizon === h) return;
    widening = true;
    pause();
    hideNote();
    boot(`Loading ${h === '15d' ? '15-day' : '7-day'} wind…`, null);
    try {
      const data = wideCache[h] || await wind.ingest({ point, gamma, horizon: h });
      wideCache[h] = data;
      persistHorizon(h);
      setHorizonPressed(h);
      applyWindData(data);
    } catch (err) {
      console.error(err);
      hideBoot();
      nowcast = null;
      showNote('wind unavailable — retry', () => widenTo(h));
    } finally {
      widening = false;
    }
  }

  // wide -> 24h: slice the in-memory wide series; ZERO network on this path.
  function narrowHorizon() {
    if (horizon === '24h') return;
    const src = wideCache['15d'];
    if (!src) return;
    pause();
    const data = Object.assign({}, src, {
      day: wind.firstDaySlice(src.day),
      shoreDay: src.shoreDay ? wind.firstDaySlice(src.shoreDay) : null,
      horizon: '24h',
    });
    persistHorizon('24h');
    setHorizonPressed('24h');
    applyWindData(data);
  }

  h24Btn.addEventListener('click', () => { if (horizon !== '24h') narrowHorizon(); });
  h15Btn.addEventListener('click', () => { if (horizon !== '15d') widenTo('15d'); });
  setHorizonPressed(horizon);
  persistHorizon(horizon); // resolved horizon -> storage + URL (replaceState)

  // Full boot: map data first (streamed), then wind. Each step retries itself.
  async function bootMap() {
    hideNote();
    try {
      await loadMapData();
    } catch (err) {
      console.error(err);
      hideBoot();
      showNote('map data failed — retry', bootMap);
      return;
    }
    setupMap();
    await refreshWind();
  }

  document.getElementById('refresh').addEventListener('click', refreshWind);
  await bootMap();
}

// Temp label color, heat-mapped. cribbed from v2.
function tempLabelColor(tempF) {
  if (!Number.isFinite(tempF)) return 'rgb(148,163,184)';
  const t = Math.max(20, Math.min(100, tempF));
  // icy blue(<=40) -> neutral(60s) -> warm amber(>=85)
  const stops = [
    [20, 0x60, 0xa0, 0xd0], [40, 0x80, 0xb8, 0xd8],
    [60, 0xc0, 0xc0, 0xc0], [75, 0xd0, 0x90, 0x50],
    [85, 0xd0, 0x60, 0x40], [100, 0xe0, 0x40, 0x30],
  ];
  let i = 0;
  while (i < stops.length - 2 && t > stops[i + 1][0]) i++;
  const a = stops[i], b = stops[i + 1];
  const f = (t - a[0]) / (b[0] - a[0]);
  return `rgb(${Math.round(a[1] + f * (b[1] - a[1]))},${Math.round(a[2] + f * (b[2] - a[2]))},${Math.round(a[3] + f * (b[3] - a[3]))})`;
}

module.exports = {
  SCALE_FT, TILE_URL, TILE_ATTRIBUTION, TILE_MAX_ZOOM, OVERLAY_OPACITY, PLAY_INTERVAL_MS,
  FRAME_MINUTES, FRAME_CACHE_MAX, PLAY_MAX_WIDTH,
  gridToLonlat, lonlatToGrid, displayBounds, pickDisplayDims, targetWidth, playWidth,
  bilinearSample, gatherRaster, hmaxFt, computeFrame, waveConfidenceForFrame, paintRaster,
  landMaskRaster, smoothRaster, cacheKey, frameBytes, createFrameCache, mount,
  offscreenSupported, revokeUrl, shouldPaintResult, shouldPaintMap, encodeOffscreen,
  pxPerDay, pxPerFrame, tapeTranslate, idxFromDrag, dayPartitions, playStep, nextPlayIdx,
  pxPerMinute, minutesFromDrag, tapeTranslateMinutes, idxFromMinutes,
  tickWinds,
};
