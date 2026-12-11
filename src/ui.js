'use strict';
// Stage 3: pure UI helpers — headline formatting, Hs palette, spot naming.
// No DOM, no tables: node-testable and browser-loadable via the tiny loader.

// ---- Hs palette (ft): cyan -> cyan -> amber -> orange-red -> crimson -> magenta ----
// The 0 ft stop is the calm-lake colour: flat water is painted opaque at this value (see
// render.paintRaster), so calm water reads as one continuous saturated cyan sheet. The
// ramp above 0 ft is opaque too; only land stays transparent.
// Stage 5O: the floor is #0891b2, a deeper turquoise. The 1.0 ft stop stays #06b6d4, so
// the 0-1 ft band is a real gradient again (5N had both stops at #06b6d4, a flat band).
const HS_STOPS = [
  [0.0, 0x08, 0x91, 0xb2], // saturated cyan calm floor (opaque)
  [1.0, 0x06, 0xb6, 0xd4], // vibrant cyan
  [2.0, 0xf5, 0x9e, 0x0b], // amber
  [3.5, 0xea, 0x58, 0x0c], // orange-red
  [4.5, 0xdc, 0x26, 0x26], // crimson
  [5.5, 0xbe, 0x18, 0x5d], // magenta
];
// Calm-water RGBA. Must equal HS_STOPS[0]'s rgb (single source of truth): the legend's
// 0 ft colour and the map's calm colour are the same colour. Alpha 255 = fully opaque in
// the PNG; the Leaflet overlay multiplies it by OVERLAY_OPACITY 0.68, so calm water lands
// at 0.68 effective. Composite 0.68 x rgb(8, 145, 178) + 0.32 x rgb(205, 207, 207) is
// ~rgb(71, 165, 187): bright turquoise/teal, with bay/lake labels legible through it.
// Land stays exactly transparent.
const CALM_RGBA = [0x08, 0x91, 0xb2, 255];
const HS_BREAKS = [0, 1, 2, 3.5, 4.5, 6];
const OVERLAY_OPACITY = 0.68;

// RGBA for an Hs value in ft. Non-positive / non-finite -> fully transparent (the caller
// decides land vs calm water); water -> opaque. Opacity is applied once by the Leaflet overlay.
function colorForHs(hsFt) {
  if (!(hsFt > 0) || !Number.isFinite(hsFt)) return [0, 0, 0, 0];
  const t = Math.min(hsFt, HS_STOPS[HS_STOPS.length - 1][0]);
  let i = 0;
  while (i < HS_STOPS.length - 2 && t > HS_STOPS[i + 1][0]) i++;
  const a = HS_STOPS[i], b = HS_STOPS[i + 1];
  const f = (t - a[0]) / (b[0] - a[0]);
  return [
    Math.round(a[1] + f * (b[1] - a[1])),
    Math.round(a[2] + f * (b[2] - a[2])),
    Math.round(a[3] + f * (b[3] - a[3])),
    255,
  ];
}

// CSS rgb() for a stop value, used by the legend strip.
function rgbForHs(hsFt) {
  const c = colorForHs(hsFt);
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

// Single source of truth for the legend ramp gradient: the six Hs stop colours, evenly
// spaced. src/render.js applies it to #legend-card-bar at mount.
const RAMP_PCT = ['0%', '16.7%', '33.3%', '50%', '66.7%', '100%'];
function rampGradient() {
  const stops = HS_STOPS.map(([, r, g, b], i) => `rgb(${r}, ${g}, ${b}) ${RAMP_PCT[i]}`);
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

// ---- stats ----
function percentile(values, p) {
  const v = [];
  for (let i = 0; i < values.length; i++) {
    if (values[i] > 0 && Number.isFinite(values[i])) v.push(values[i]);
  }
  if (!v.length) return 0;
  v.sort((x, y) => x - y);
  const idx = (v.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return v[lo] + (v[hi] - v[lo]) * (idx - lo);
}
function p10(values) { return percentile(values, 0.1); }

// Mean of positive water cells (same filter as percentile). Returns 0 when empty.
function mean(values) {
  let sum = 0, count = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] > 0 && Number.isFinite(values[i])) { sum += values[i]; count++; }
  }
  return count > 0 ? sum / count : 0;
}

// Bars for the wave-scale gauge: ceil(avgFt / 4 * 8), clamped [0, 8].
// Full scale = 4 ft lake-wide average (genuinely extreme on Mille Lacs) so the gauge
// isn't pinned to the bottom half in real conditions (Reid, sensitivity pass).
// 0 or NaN → 0 bars (no wave energy = no bars).
function barsForAvg(avgFt) {
  const v = Number(avgFt);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.min(8, Math.ceil(v / 4 * 8));
}

// ---- geography ----
const SECTORS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const MI_M = 1609.344;
const FEATURE_RADIUS_M = 4000;
const SHORE_RADIUS_M = 400;

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371008.8;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// 8-way compass bearing from point 1 to point 2, degrees clockwise from north.
function bearing8(lat1, lon1, lat2, lon2) {
  const midLat = (lat1 + lat2) / 2 * Math.PI / 180;
  const dx = (lon2 - lon1) * Math.cos(midLat);
  const dy = lat2 - lat1;
  let deg = Math.atan2(dx, dy) * 180 / Math.PI;
  deg = ((deg % 360) + 360) % 360;
  return SECTORS[Math.round(deg / 45) % 8];
}

function centroidOfCorners(corners) {
  let lat = 0, lon = 0, n = 0;
  for (const k of Object.keys(corners || {})) { lat += corners[k][1]; lon += corners[k][0]; n++; }
  return n ? { lat: lat / n, lon: lon / n } : { lat: 0, lon: 0 };
}

// 8-way sector of a point relative to the lake centroid.
function sectorFor(lat, lon, centroid) {
  return bearing8(centroid.lat, centroid.lon, lat, lon);
}

// Nearest named feature within 4 km, else open water with its sector descriptor.
// sector = { name, shore }.
function nameSpot(lat, lon, features, sector) {
  let best = null, bestM = Infinity;
  for (const f of features || []) {
    const m = haversineM(lat, lon, f.lat, f.lon);
    if (m < bestM) { bestM = m; best = f; }
  }
  if (best && bestM <= FEATURE_RADIUS_M) {
    // describePin reads "<pin> is X mi <dir> OF <feature>" — the direction is where the
    // PIN lies relative to the feature (bearing feature -> pin). Reversed until v1.2:
    // a pin 1.5 mi NORTH of a bay printed "S of".
    return {
      kind: 'feature', name: best.name, distanceMi: bestM / MI_M,
      bearing: bearing8(best.lat, best.lon, lat, lon), sector,
    };
  }
  return { kind: 'open', sector };
}

function describePin(spot) {
  if (spot.kind === 'feature') {
    return `${spot.distanceMi.toFixed(1)} mi ${spot.bearing} of ${spot.name}`;
  }
  return `Open water - ${sectorName(spot.sector)}`;
}

function sectorPhrase(sector) {
  const s = sector || {};
  return `${s.name} ${s.shore ? 'shore' : 'basin'}`;
}

// Capitalised sector label for headers and cards: "N Basin" / "SW Shore".
function sectorName(sector) {
  const s = sector || {};
  return `${s.name} ${s.shore ? 'Shore' : 'Basin'}`;
}

// Short place label for the header: the named feature if the peak is close to one,
// else the sector. "Peak: 4.0 ft · N Basin" / "Peak: 4.0 ft · Cove Bay".
function shortPlace(spot, sector) {
  return spot && spot.kind === 'feature' ? spot.name : sectorName(sector);
}

// Two-line honest verdict with quiet-label spans. Never a bare single Hs number.
function formatHeadline(frame) {
  const spot = nameSpot(frame.peakLat, frame.peakLon, frame.features, frame.sector);
  const avg = Number.isFinite(frame.avgHsFt) && frame.avgHsFt > 0 ? frame.avgHsFt.toFixed(1) : '—';
  const peak = Number.isFinite(frame.rollerFt) ? frame.rollerFt.toFixed(1) : '—';
  const p10 = Number.isFinite(frame.p10Ft) ? frame.p10Ft.toFixed(1) : '—';
  const max = Number.isFinite(frame.maxHsFt) ? frame.maxHsFt.toFixed(1) : '—';
  return {
    range: `<span class="vl">Waves:</span> <span class="vv">${p10} - ${max} ft</span>`,
    peak: `<span class="vl">Avg</span> <span class="vv">${avg} ft</span> · <span class="vl">Peak</span> <span class="vv">${peak} ft</span> · <span class="ms">${shortPlace(spot, frame.sector)}</span>`,
  };
}

// ---- Stage 4B: wind split, compass, condition tier, local clock ----
const CALM_MPH = 3;
const CALM_TIER_MPH = 4; // Stage 5J: "Calm · Flat" badge below this wind (green only)
const CALM_HS_FT = 0.5;  // Stage 5J: ...or below this lake-max Hs (green only)
// v1.2: the single steepness (H/L) red boundary — comfortTier's red tier and the spot
// card's H/L chip both read it, so they can never disagree.
const HL_RED = 0.055;
const CHICAGO_TZ = 'America/Chicago';
const TIERS = {
  red: 'Dangerous · Stay Home',
  amber: 'Heavy Rollers',
  yellow: 'Walleye Chop',
  green: 'Fishable · Light Chop',
};

// Bearing in [0, 360).
function normalizeDeg(deg) {
  const d = Number(deg) % 360;
  return d < 0 ? d + 360 : d;
}

// Stage 6B: three-pill marine wind row. Integer display model for the header:
// lake/shore/gust speeds plus the lake pill's WIND_HEAT tier as a .55-alpha fill
// over the frosted glass (white ink on every tier, by measurement). A missing or
// malformed value (e.g. no shore series) renders an em dash.
function windPills(lakeMph, shoreMph, gustMph) {
  const int = (v) => {
    if (v == null || v === '') return '—';
    const n = Number(v);
    return Number.isFinite(n) ? String(Math.round(n)) : '—';
  };
  const c = windHeatColor(lakeMph);
  return {
    lake: int(lakeMph), shore: int(shoreMph), gust: int(gustMph),
    lakeTint: `rgba(${c[0]}, ${c[1]}, ${c[2]}, 0.55)`,
    lakeBorder: `rgb(${c[0]}, ${c[1]}, ${c[2]})`,
  };
}

// Compass metadata. Text fields describe the SOURCE (fromDeg); arrowDeg points
// DOWNWIND (flow vector = from + 180) so the arrow reads as "where the air is
// going". Calm (< 3 mph) or a non-finite bearing -> all-null fields.
function compass(bearingDeg, speedMph) {
  if (speedMph != null) {
    const s = Number(speedMph);
    if (!Number.isFinite(s) || s < CALM_MPH)
      return { sector: 'Calm', degText: '', fromDeg: null, arrowDeg: null };
  }
  const b = Number(bearingDeg);
  if (!Number.isFinite(b)) return { sector: 'Calm', degText: '', fromDeg: null, arrowDeg: null };
  const deg = normalizeDeg(b);
  return {
    sector: SECTORS[Math.round(deg / 45) % 8],
    degText: `${Math.round(deg)}°`,
    fromDeg: deg,
    arrowDeg: (deg + 180) % 360,
  };
}

// Stage 8D: boat-class comfort profiles. A smaller hull gets the same crew
// discomfort at a lower sea, so its thresholds shrink; a big-water boat tolerates
// more. The H/L red boundary is hull-independent (steepness, not height).
const BOAT_CLASSES = {
  tiller:   { key: 'tiller',   label: '14–16 ft Tiller',    hsScale: 0.80, rollerScale: 0.80 },
  deepv:    { key: 'deepv',    label: '17–19 ft Deep-V',    hsScale: 1.00, rollerScale: 1.00 },
  bigwater: { key: 'bigwater', label: '20+ ft Big Water',   hsScale: 1.25, rollerScale: 1.25 },
};
const BOAT_CLASS_DEFAULT = 'deepv';

function boatProfile(key) {
  return BOAT_CLASSES[key] || BOAT_CLASSES[BOAT_CLASS_DEFAULT];
}

function tierThresholds(boatClass) {
  const p = boatProfile(boatClass);
  return {
    redHs: 3.5 * p.hsScale, redRoller: 5.8 * p.rollerScale,
    amberHs: 2.5 * p.hsScale, amberRoller: 4.2 * p.rollerScale,
    yellowHs: 1.5 * p.hsScale, yellowRoller: 2.5 * p.rollerScale,
    hlRed: HL_RED,
  };
}

// Condition tier, strict red -> amber -> yellow -> green (first match wins).
// Missing/NaN inputs never trigger a condition. A green sea is relabelled "Calm · Flat"
// when the wind is under 4 mph or the lake max is under 0.5 ft — never for rougher keys.
function comfortTier(stats, boatClass) {
  const s = stats || {};
  const t = tierThresholds(boatClass);
  const maxHs = Number(s.maxHsFt), roller = Number(s.rollerFt), hl = Number(s.hlMax);
  const at = (v, lim) => Number.isFinite(v) && v >= lim;
  let key = 'green';
  if (at(maxHs, t.redHs) || at(roller, t.redRoller) || at(hl, t.hlRed)) key = 'red';
  else if (at(maxHs, t.amberHs) || at(roller, t.amberRoller)) key = 'amber';
  else if (at(maxHs, t.yellowHs) || at(roller, t.yellowRoller)) key = 'yellow';
  if (key === 'green') {
    const windMph = Number(s.windMph);
    if ((Number.isFinite(maxHs) && maxHs < CALM_HS_FT) ||
        (Number.isFinite(windMph) && windMph < CALM_TIER_MPH)) {
      return { key: 'green', label: 'Calm · Flat' };
    }
  }
  return { key, label: TIERS[key] };
}

// Offset (local wall-clock as UTC minus the true instant) at an instant, ms.
function tzOffsetMs(utcMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO_TZ, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const p = {};
  for (const x of parts) p[x.type] = x.value;
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUTC - utcMs;
}

// "2026-09-11T17:15" -> "5:15 PM CDT". Input is America/Chicago wall-clock; the
// local instant is resolved with a two-pass offset (DST-safe), never by slicing.
function formatClockLocal(isoLocal) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(isoLocal == null ? '' : isoLocal));
  if (!m) return '';
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let epoch = naive - tzOffsetMs(naive);
  epoch = naive - tzOffsetMs(epoch);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO_TZ, hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short',
  }).format(new Date(epoch));
}

// Compact pill clock: 12-hour, no leading zero, minutes only when non-zero,
// no timezone suffix. '2026-09-11T10:00' -> '10 AM', '2026-09-11T13:15' -> '1:15 PM'.
function formatPillTime(isoLocal) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(isoLocal == null ? '' : isoLocal));
  if (!m) return '';
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let epoch = naive - tzOffsetMs(naive);
  epoch = naive - tzOffsetMs(epoch);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO_TZ, hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(epoch)).replace(':00 ', ' ');
}

// 6.2: minute-level pill clock for continuous (sub-frame) scrubbing. The offset is applied
// to the resolved INSTANT — never to the wall-clock string — so a scrub that crosses a DST
// change still reads the true local time. Minutes are always shown ('7:04 AM', '7:00 AM'):
// the drag path can land anywhere inside a 15-minute frame, which the compact form above
// cannot express. Bad input -> ''; a non-finite offset -> the base frame's own clock.
let _pillMinuteFmt = null;
function formatPillTimeAt(isoLocal, addMinutes) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(isoLocal == null ? '' : isoLocal));
  if (!m) return '';
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let epoch = naive - tzOffsetMs(naive);
  epoch = naive - tzOffsetMs(epoch);
  const add = Number(addMinutes);
  const at = epoch + (Number.isFinite(add) ? Math.round(add) * 60000 : 0);
  if (!_pillMinuteFmt) {
    _pillMinuteFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: CHICAGO_TZ, hour: 'numeric', minute: '2-digit', hour12: true,
    });
  }
  return _pillMinuteFmt.format(new Date(at));
}

// ---- Stage 5D: day label from a local ISO string ----
// Weekday comes from calendar math alone (Date.UTC noon + getUTCDay); never a
// TZ-parse of the full string, which would shift the date near midnight.
const DOW_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DOW_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// '2026-09-11T00:00' -> 'Fri 11' (long = false) / 'Friday 11' (long = true). '' on bad input.
function dayLabel(isoLocal, long) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoLocal == null ? '' : isoLocal));
  if (!m) return '';
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d, 12));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return '';
  return `${(long ? DOW_LONG : DOW_SHORT)[dt.getUTCDay()]} ${d}`;
}

// ---- v1.2: spot-card lines ----
// Card time stamp ('Fri 9 · 7:15 PM') from a local-ISO frame time; '' on bad input.
function stampLine(isoLocal) {
  const d = dayLabel(isoLocal), t = formatPillTime(isoLocal);
  return d && t ? `${d} · ${t}` : d || t || '';
}

// Card wind line: '12 mph from SW · Gusts 24 mph'. Calm or unknown direction drops the
// 'from' half; non-finite pieces are omitted (never NaN/undefined in the card).
function conditionsLine(speedMph, dirTrueDeg, gustMph) {
  const s = Number(speedMph), g = Number(gustMph);
  let wind = '';
  if (Number.isFinite(s)) {
    const c = compass(dirTrueDeg, s);
    wind = c.fromDeg == null ? `${Math.round(s)} mph` : `${Math.round(s)} mph from ${c.sector}`;
  }
  const gust = Number.isFinite(g) ? `Gusts ${Math.round(g)} mph` : '';
  return [wind, gust].filter(Boolean).join(' · ');
}

// ---- v1.2 rev9: card placement ----
// The card parks NEXT TO the tapped pin — hugging just above it (or just below when
// there's no room above), clamped to [CARD_ANCHOR_TOP, mapH-50-cardH] so it never
// touches the horizon strip above or the legend below. Those clamps + the 22px dot
// margin are what keep the dot fully visible on EVERY map point, center-lake included.
// pinY / cardH / mapH are #map-container pixels.
// ponytail: judged at tap time — panning the map can slide the pin back under the card
// until the next update.
const CARD_ANCHOR_TOP = 122, PIN_BODY_PX = 16, PIN_GAP_PX = 6;
function cardTopFor(pinY, cardH, mapH) {
  const m = PIN_BODY_PX + PIN_GAP_PX;
  const maxT = Math.max(CARD_ANCHOR_TOP, mapH - 50 - cardH); // legend + air
  const aboveAt = CARD_ANCHOR_TOP + cardH + m;
  const t = pinY >= aboveAt ? pinY - m - cardH : pinY + m;
  return Math.max(CARD_ANCHOR_TOP, Math.min(t, maxT));
}

// ---- Stage 5O: wind heat ribbon ----
// Ascending tier scale: [maxMph (exclusive), r, g, b]. 10 -> <10 cyan, 15 -> 10-14 green,
// 20 -> 15-19 amber, 25 -> 20-24 orange, Infinity -> 25+ crimson.
const WIND_HEAT = [
  [10, 0x08, 0x91, 0xb2], // < 10 mph  saturated cyan  (#0891b2)
  [15, 0x10, 0xb9, 0x81], // 10-14     bright green    (#10b981)
  [20, 0xf5, 0x9e, 0x0b], // 15-19     amber           (#f59e0b)
  [25, 0xf9, 0x73, 0x16], // 20-24     orange          (#f97316)
  [Infinity, 0xef, 0x44, 0x44], // 25+   crimson         (#ef4444)
];

// Tier colour [r,g,b] for a wind speed. Non-finite or negative -> the <10 mph colour.
function windHeatColor(mph) {
  const s = Number(mph);
  const v = Number.isFinite(s) && s >= 0 ? s : 0;
  for (let i = 0; i < WIND_HEAT.length; i++) {
    if (v < WIND_HEAT[i][0]) return [WIND_HEAT[i][1], WIND_HEAT[i][2], WIND_HEAT[i][3]];
  }
  const last = WIND_HEAT[WIND_HEAT.length - 1];
  return [last[1], last[2], last[3]];
}

// Continuous CSS gradient, one stop per sample at i/(n-1). n < 2 -> a flat two-stop
// gradient of that sample's colour; empty -> the <10 colour (never throws, never NaN).
function windHeatGradient(speeds) {
  const list = speeds || [];
  if (list.length < 2) {
    const c = windHeatColor(list.length ? list[0] : NaN);
    const rgb = `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
    return `linear-gradient(90deg, ${rgb} 0%, ${rgb} 100%)`;
  }
  const n = list.length;
  const stops = list.map((s, i) => {
    const c = windHeatColor(s);
    return `rgb(${c[0]}, ${c[1]}, ${c[2]}) ${(i / (n - 1)) * 100}%`;
  });
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

// Stage 8F: confidence from the spread of the predicted wave height each model
// would produce. Thresholds scale with the mean sea: a 0.4 ft spread on a 1 ft
// lake is not the same as on a 5 ft lake. Non-finite inputs -> null.
function waveConfidenceLevel(spreadFt, meanHs) {
  const spread = Number(spreadFt), mean = Number(meanHs);
  if (!Number.isFinite(spread) || !Number.isFinite(mean) || mean < 0) return null;
  const high = Math.max(0.4, 0.20 * mean);
  const med = Math.max(0.8, 0.35 * mean);
  return spread <= high ? 'high' : spread <= med ? 'med' : 'low';
}

function confidenceBadge(conf, waveConf) {
  if (waveConf && waveConf.level) {
    const level = waveConf.level;
    const text = level === 'high' ? 'High' : level === 'med' ? 'Med' : 'Low';
    const range = `Models: ${Number(waveConf.minHs).toFixed(1)}–${Number(waveConf.maxHs).toFixed(1)} ft`;
    const spreadFt = Number(waveConf.spreadFt);
    const title = `${range} · spread ${Number.isFinite(spreadFt) ? spreadFt.toFixed(1) : '—'} ft`;
    return { text, level, title, range };
  }
  const level = conf && (conf.level === 'high' || conf.level === 'med' || conf.level === 'low') ? conf.level : null;
  if (!level) return null;
  const text = level === 'high' ? 'High' : level === 'med' ? 'Med' : 'Low';
  const spread = Number(conf.speedSpreadMph);
  const dir = Number(conf.dirSpreadDeg);
  const title = `${conf.model || 'model'} · spread ${Number.isFinite(spread) ? spread.toFixed(1) : '—'} mph · dir ${Number.isFinite(dir) ? Math.round(dir) + '°' : '—'}`;
  return { text, level, title, range: null };
}

// Stage 8C: live-vs-forecast pill. null when either side is not a finite speed —
// the strip stays hidden until NWS observations exist.
function livePill(nowcast, forecastSpeed) {
  const n = nowcast;
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const live = num(n && n.speedMph);
  const fc = num(forecastSpeed);
  if (!n || live == null || fc == null) return null;
  // Number(null) === 0 would read a missing direction as due north — treat null/'' as unknown.
  const hasDir = n.dirDeg != null && n.dirDeg !== '' && Number.isFinite(Number(n.dirDeg));
  const speed = Math.round(live);
  const c = hasDir ? compass(n.dirDeg, speed) : null;
  const sector = c && c.sector && c.sector !== 'Calm' ? ' ' + c.sector : '';
  const delta = Math.round(live - fc);
  const tail = delta === 0 ? ' · on forecast' : ` · ${delta > 0 ? '+' : ''}${delta} vs forecast`;
  const text = `Live ${speed} mph${sector}${tail}`;
  const cls = delta > 1 ? 'live-pos' : delta < -1 ? 'live-neg' : '';
  const age = Number(n.ageMinMax);
  const title = `NWS ${n.stationCount || 0} stations` +
    (Number.isFinite(age) ? ` · oldest ${Math.round(age)} min` : '') +
    (hasDir ? ` · vector dir ${Math.round(Number(n.dirDeg))}°` : '');
  return { text, title, cls };
}

// Stage 8D part 3: clock + best daylight window helpers.
let _clockHHMMFmt = null;
function clockHHMM(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  if (!_clockHHMMFmt) {
    _clockHHMMFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: CHICAGO_TZ, hour: '2-digit', minute: '2-digit', hour12: false,
    });
  }
  return _clockHHMMFmt.format(new Date(n)).replace(/^24:/, '00:');
}

function bestWindow(entries, sunByDate, opts = {}) {
  try {
    const list = Array.isArray(entries) ? entries : [];
    const sun = sunByDate || {};
    const windowHours = opts.windowHours || 4;
    if (!list.length || !(windowHours >= 1)) return null;
    let best = null;
    const seen = new Set();
    for (const e of list) {
      if (!e || typeof e.time !== 'string') continue;
      const date = e.time.slice(0, 10);
      if (seen.has(date)) continue;
      seen.add(date);
      const s = sun[date];
      if (!s || !s.rise || !s.set) continue;
      const day = list.filter((x) => x && typeof x.time === 'string' &&
        x.time.slice(0, 10) === date &&
        x.time.slice(11, 16) >= s.rise && x.time.slice(11, 16) <= s.set);
      if (day.length < windowHours) continue;
      for (let i = 0; i + windowHours <= day.length; i++) {
        let sum = 0, ok = true;
        for (let j = i; j < i + windowHours; j++) {
          const hs = Number(day[j].hs);
          if (!Number.isFinite(hs)) { ok = false; break; }
          sum += hs;
        }
        if (!ok) continue;
        const meanHs = sum / windowHours;
        if (best && meanHs >= best.meanHs) continue;
        const start = day[i].time.slice(11, 16);
        const end = day[i + windowHours - 1].time.slice(11, 16);
        const h = (parseInt(end.slice(0, 2), 10) + 1) % 24;
        const endEx = `${String(h).padStart(2, '0')}:00`;
        best = { date, start, end, endExclusive: endEx < s.set ? endEx : s.set, meanHs };
      }
    }
    return best;
  } catch (e) {
    return null;
  }
}

function bestWindowLine(best) {
  if (!best) return null;
  const h12 = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm == null ? '' : hhmm));
    if (!m) return '';
    const h = +m[1];
    return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
  };
  const start = h12(best.start), end = h12(best.endExclusive);
  const span = start.slice(-2) === end.slice(-2)
    ? `${start.slice(0, -3)}–${end}`
    : `${start}–${end}`;
  const meanText = (Math.round(Number(best.meanHs) * 10) / 10).toFixed(1);
  return {
    text: `Best: ${dayLabel(best.date, false)} · ${span} · ${meanText} ft`,
    title: 'Calmest 4 h daylight window in the next 48 h',
  };
}

// Stage 8D part 2: the shelter strip's calm-bay + leeward-ramp line. null when
// the active frame has no ranked bays or ramps, so the strip stays hidden.
function shelterLine(shelter) {
  if (!shelter || (!shelter.bays?.length && !shelter.ramps?.length)) return null;
  const fmt = (x) => `${Math.round(x.hs * 10) / 10} ft`;
  const calm = (shelter.bays || []).slice(0, 3).map((b) => b.name).join(' · ');
  const ramp = (shelter.ramps || [])[0];
  return {
    calmText: calm ? `Calm: ${calm}` : '',
    rampText: ramp ? `Launch: ${ramp.name} ${fmt(ramp)}` : '',
    title: [
      ...(shelter.bays || []).slice(0, 3).map((b) => `${b.name} ${fmt(b)}`),
      ...(shelter.ramps || []).slice(0, 2).map((r) => `${r.name} ${fmt(r)}`),
    ].join(' · '),
  };
}

module.exports = {
  HS_STOPS, HS_BREAKS, OVERLAY_OPACITY, CALM_RGBA,
  colorForHs, rgbForHs, rampGradient, percentile, p10, mean, barsForAvg,
  SECTORS, haversineM, bearing8, centroidOfCorners, sectorFor,
  nameSpot, describePin, sectorPhrase, sectorName, shortPlace, formatHeadline,
  FEATURE_RADIUS_M, SHORE_RADIUS_M,
  CALM_MPH, CALM_TIER_MPH, CALM_HS_FT, HL_RED, normalizeDeg, windPills, compass,
  BOAT_CLASSES, BOAT_CLASS_DEFAULT, boatProfile, tierThresholds,
  comfortTier, formatClockLocal, formatPillTime, formatPillTimeAt, dayLabel,
  stampLine, conditionsLine, cardTopFor,
  WIND_HEAT, windHeatColor, windHeatGradient,
  waveConfidenceLevel, confidenceBadge, livePill, shelterLine,
  clockHHMM, bestWindow, bestWindowLine,
};
