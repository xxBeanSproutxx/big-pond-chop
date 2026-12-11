'use strict';
// Stage 4A wind ingest: 15-minute time base + t_eff persistence + grid-bearing mapping.
// Open-Meteo hourly (fallback) + minutely_15 (native), one lake-wide point, mph,
// America/Chicago, past_days=1, forecast_days=2.

const waveMath = require('./wave-math');
const nowcast = require('./nowcast');

const DEFAULT_POINT = { lat: 46.22, lon: -93.657 };

// Explicit multi-model request. Verified 2026-12-11: hrrr_conus is invalid;
// ncep_nam_conus is discontinued upstream (all nulls), so it is not requested.
const MODELS = [
  { key: 'hrrr', id: 'gfs_hrrr', suffix: '_gfs_hrrr', label: 'HRRR' },
  { key: 'gfs', id: 'gfs_seamless', suffix: '_gfs_seamless', label: 'GFS' },
  { key: 'ecmwf', id: 'ecmwf_ifs025', suffix: '_ecmwf_ifs025', label: 'ECMWF' },
];
const MODEL_PARAM = MODELS.map((m) => m.id).join(',');

const API = 'https://api.open-meteo.com/v1/forecast';
const HOURLY = 'wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,precipitation,precipitation_probability';
const MINUTELY = 'wind_speed_10m,wind_direction_10m,wind_gusts_10m,temperature_2m,precipitation,precipitation_probability';
const STEP_H = 0.25;
const D2R = Math.PI / 180;

// Stage 8F: coarse-model over-water roughness correction. ECMWF's ~25 km grid
// smooths the lake, so it reads systematically low over water; calibrate its
// speed up toward the HRRR/GFS magnitude (and GFS only half, and only when HRRR
// is absent, since GFS Seamless carries HRRR at short range). Clamped to
// [1.15, 1.60]; non-positive / non-finite -> 1.
function coarseRoughness(speedMph) {
  const s = Number(speedMph);
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(1.60, Math.max(1.15, 1.15 + 0.026 * s));
}

// bearing_grid = ((dir_true - gamma) % 360 + 360) % 360, gamma from meta.v1.json.
function gammaToGrid(dirTrueDeg, gammaDeg) {
  return ((dirTrueDeg - gammaDeg) % 360 + 360) % 360;
}

// Smallest absolute angular difference in degrees, wrap-aware.
function bearingDelta(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// Shortest-arc linear interpolation in true bearing space (350 -> 10 passes 0).
function lerpAngle(a, b, f) {
  const d = ((b - a + 540) % 360) - 180;
  return ((a + f * d) % 360 + 360) % 360;
}

// t_eff persistence pass, hours. dtH is the step in hours (1 = hourly, 0.25 = 15 min).
// The +1.0 accumulation is per step; the 0.5 reset and 4 mph floor are NOT scaled.
function computeTeff(series, dtH = 1) {
  const out = new Array(series.length);
  for (let i = 0; i < series.length; i++) {
    const s = series[i];
    if (s.speedMph < 4) { out[i] = 0; continue; }        // case 3 (speed wins)
    if (i === 0) { out[i] = 0.5; continue; }              // no predecessor
    const d = bearingDelta(s.bearingGrid, series[i - 1].bearingGrid);
    out[i] = d > 30 ? 0.5 : Math.min(6.0, out[i - 1] + dtH); // case 2 / case 1
  }
  return out;
}

// End-of-yesterday state, from the last up-to-6 hourly entries, so today's first
// frame can inherit persistence across midnight. Pure; the shipped ingest path
// computes t_eff over the whole multi-day series, so it does not need this seed.
function seedTeff(hourlyTail, opts = {}) {
  const dtH = opts.dtH != null ? opts.dtH : 1;
  const tail = (hourlyTail || []).slice(-6);
  if (!tail.length) return { tEffH: 0, bearingGrid: 0 };
  const teff = computeTeff(tail, dtH);
  const last = tail[tail.length - 1];
  return { tEffH: teff[teff.length - 1], bearingGrid: last.bearingGrid };
}

// Single construction path for a series: raw arrays -> tagged entries with t_eff.
function buildSeriesFrom(times, speeds, dirs, gusts, gammaDeg, dtH = 1, temps, precips, probs) {
  const raw = [];
  for (let i = 0; i < times.length; i++) {
    const dirTrue = Number(dirs[i]);
    const t = temps && i < temps.length ? temps[i] : null;
    const p = precips && i < precips.length ? precips[i] : null;
    const pr = probs && i < probs.length ? probs[i] : null;
    raw.push({
      time: times[i],
      speedMph: Number(speeds[i]),
      gustMph: Number(gusts[i]),
      dirTrueDeg: dirTrue,
      bearingGrid: gammaToGrid(dirTrue, gammaDeg),
      tempF: t != null ? Number(t) : null,
      precipIn: p != null ? Number(p) : null,
      precipProb: pr != null ? Number(pr) : null,
    });
  }
  const teff = computeTeff(raw, dtH);
  for (let i = 0; i < raw.length; i++) raw[i].tEffH = teff[i];
  return raw;
}

function buildSeries(hourly, gammaDeg) {
  return buildSeriesFrom(
    hourly.time || [], hourly.wind_speed_10m || [],
    hourly.wind_direction_10m || [], hourly.wind_gusts_10m || [], gammaDeg, 1,
  );
}

// Expand a source series 4x to 15-min resolution. Linear for speed/gust,
// shortest-arc for direction (true bearing space). gammaDeg is applied by the
// caller (buildSeriesFrom); it is accepted here to keep the spec signature.
function addMin(iso, min) {
  const ms = Date.parse(iso.length <= 16 ? `${iso}:00Z` : `${iso}Z`);
  return new Date(ms + min * 60000).toISOString().slice(0, 16);
}

function interpolate15(fields, gammaDeg) {
  const times = (fields && fields.time) || [];
  const sp = (fields && fields.wind_speed_10m) || [];
  const dr = (fields && fields.wind_direction_10m) || [];
  const gu = (fields && fields.wind_gusts_10m) || [];
  const tp = (fields && fields.temperature_2m) || [];
  const pp = (fields && fields.precipitation) || [];
  const pb = (fields && fields.precipitation_probability) || [];
  const hasTemps = tp.length > 0;
  const hasPrecips = pp.length > 0;
  const hasProbs = pb.length > 0;
  const out = { times: [], speeds: [], dirs: [], gusts: [] };
  if (hasTemps) out.temps = [];
  if (hasPrecips) out.precips = [];
  if (hasProbs) out.probs = [];
  for (let i = 0; i < times.length - 1; i++) {
    const sa = Number(sp[i]), sb = Number(sp[i + 1]);
    const ga = Number(gu[i]), gb = Number(gu[i + 1]);
    const da = Number(dr[i]), db = Number(dr[i + 1]);
    for (let k = 0; k < 4; k++) {
      const f = k / 4;
      out.times.push(addMin(times[i], k * 15));
      out.speeds.push(sa + f * (sb - sa));
      out.gusts.push(ga + f * (gb - ga));
      out.dirs.push(lerpAngle(da, db, f));
      if (hasTemps) {
        const ta = Number(tp[i]), tb = Number(tp[i + 1]);
        out.temps.push(Number.isFinite(ta) && Number.isFinite(tb) ? ta + f * (tb - ta) : null);
      }
      if (hasPrecips) {
        const pa = Number(pp[i]), pbv = Number(pp[i + 1]);
        out.precips.push(Number.isFinite(pa) && Number.isFinite(pbv) ? pa + f * (pbv - pa) : null);
      }
      if (hasProbs) {
        const ra = Number(pb[i]), rbv = Number(pb[i + 1]);
        out.probs.push(Number.isFinite(ra) && Number.isFinite(rbv) ? ra + f * (rbv - ra) : null);
      }
    }
  }
  if (times.length) {
    const n = times.length - 1;
    out.times.push(times[n]);
    out.speeds.push(Number(sp[n]));
    out.gusts.push(Number(gu[n]));
    out.dirs.push(Number(dr[n]));
    if (hasTemps) out.temps.push(Number(tp[n]));
    if (hasPrecips) out.precips.push(Number(pp[n]));
    if (hasProbs) out.probs.push(Number(pb[n]));
  }
  return out;
}

// Hourly model samples -> 15-min frames for days 3-7 via Cartesian vector
// interpolation. theta = dirTrueDeg is the direction the wind comes FROM, so the
// "toward" unit vector is (-sin, -cos): decompose, lerp the u/v components, then
// rebuild speed/direction. This is what makes 350 -> 10 pass through 0 (a 20 mph
// wind stays ~19.7 mph) instead of sweeping the long way through South.
// Gust speed carries no direction from the API, so it is blended linearly exactly
// like interpolate15. The final hourly sample has no successor; its trailing
// 15-min slots hold the sample, matching the API's own minutely_15 tail and
// keeping every local day exactly 96 frames. f = 0 is the source sample bit-for-bit.
function expandHourlyVector(hourlyEntries, gammaDeg) {
  const list = hourlyEntries || [];
  const times = [], speeds = [], dirs = [], gusts = [], temps = [], precips = [], probs = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const b = i + 1 < list.length ? list[i + 1] : a; // last sample holds
    const sa = Number(a.speedMph), da = Number(a.dirTrueDeg), ga = Number(a.gustMph);
    const sb = Number(b.speedMph), db = Number(b.dirTrueDeg), gb = Number(b.gustMph);
    const ta = a.tempF, tb = b.tempF;
    const pa = a.precipIn, pbv = b.precipIn;
    const ra = a.precipProb, rbv = b.precipProb;
    const ua = -sa * Math.sin(da * D2R), va = -sa * Math.cos(da * D2R);
    const ub = -sb * Math.sin(db * D2R), vb = -sb * Math.cos(db * D2R);
    for (let k = 0; k < 4; k++) {
      const f = k / 4;
      times.push(addMin(a.time, k * 15));
      if (k === 0) { // exact hour anchor
        speeds.push(sa); dirs.push(da); gusts.push(ga);
        temps.push(ta); precips.push(pa); probs.push(ra);
        continue;
      }
      const uf = (1 - f) * ua + f * ub;
      const vf = (1 - f) * va + f * vb;
      speeds.push(Math.hypot(uf, vf));
      dirs.push((Math.atan2(-uf, -vf) * 180 / Math.PI + 360) % 360);
      gusts.push(ga + f * (gb - ga));
      temps.push(ta != null && tb != null ? ta + f * (tb - ta) : null);
      precips.push(pa != null && pbv != null ? pa + f * (pbv - pa) : null);
      probs.push(ra != null && rbv != null ? ra + f * (rbv - ra) : null);
    }
  }
  return buildSeriesFrom(times, speeds, dirs, gusts, gammaDeg, STEP_H, temps, precips, probs);
}

// Raw Open-Meteo hourly arrays -> entry-shaped samples for expandHourlyVector.
function hourlySamples(hourly) {
  const t = (hourly && hourly.time) || [];
  const sp = (hourly && hourly.wind_speed_10m) || [];
  const dr = (hourly && hourly.wind_direction_10m) || [];
  const gu = (hourly && hourly.wind_gusts_10m) || [];
  const tp = (hourly && hourly.temperature_2m) || [];
  const pp = (hourly && hourly.precipitation) || [];
  const pb = (hourly && hourly.precipitation_probability) || [];
  const out = [];
  for (let i = 0; i < t.length; i++) {
    out.push({
      time: t[i], speedMph: Number(sp[i]), gustMph: Number(gu[i]), dirTrueDeg: Number(dr[i]),
      tempF: i < tp.length && tp[i] != null ? Number(tp[i]) : null,
      precipIn: i < pp.length && pp[i] != null ? Number(pp[i]) : null,
      precipProb: i < pb.length && pb[i] != null ? Number(pb[i]) : null,
    });
  }
  return out;
}

function chicagoNow(now) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = {};
  for (const part of fmt.formatToParts(now || new Date())) p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: parseInt(p.hour, 10) % 24,
    minute: parseInt(p.minute, 10),
  };
}

// The entries of a local date, each tagged with its absolute series index.
function selectDay(series, dateStr) {
  const day = [];
  for (let i = 0; i < series.length; i++) {
    if (series[i].time.slice(0, 10) === dateStr) day.push({ ...series[i], seriesIndex: i });
  }
  return day;
}

// Stage 5D: the head run of entries sharing the first entry's local date. Lets the
// 7d->24h narrow slice the in-memory series with zero refetch. Empty in -> empty out.
function firstDaySlice(entries) {
  const list = entries || [];
  if (!list.length) return [];
  const date = list[0].time.slice(0, 10);
  let k = 1;
  while (k < list.length && list[k].time.slice(0, 10) === date) k++;
  return list.slice(0, k);
}

// Calendar-day arithmetic on a 'YYYY-MM-DD' (America/Chicago local) date string.
function addDays(dateStr, n) {
  const ms = Date.parse(`${dateStr}T00:00:00Z`) + n * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

// Entries whose local date lies in [startDateStr, startDateStr + days).
function selectRange(series, startDateStr, days) {
  const end = addDays(startDateStr, days);
  return series.filter((e) => e.time.slice(0, 10) >= startDateStr && e.time.slice(0, 10) < end);
}

// Index (within `day`) of the current 15-min bucket (17:12 -> 17:00, 17:52 -> 17:45).
function currentIndex(day, now) {
  const { hour, minute } = chicagoNow(now);
  const target = `${String(hour).padStart(2, '0')}:${String(Math.floor(minute / 15) * 15).padStart(2, '0')}`;
  for (let i = 0; i < day.length; i++) {
    if (day[i].time.slice(11, 16) === target) return i;
  }
  return 0;
}

// horizon '24h' (default) requests the current 2-day window; '7d' extends it.
function buildUrl(lat, lon, horizon) {
  const days = horizon === '7d' ? 7 : horizon === '15d' ? 16 : 2;
  return `${API}?latitude=${lat}&longitude=${lon}&hourly=${HOURLY}` +
    `&minutely_15=${MINUTELY}` +
    `&models=${MODEL_PARAM}` +
    `&wind_speed_unit=mph&temperature_unit=fahrenheit&precipitation_unit=inch&timezone=America%2FChicago&past_days=1&forecast_days=${days}`;
}

async function fetchWind(lat, lon, horizon) {
  const res = await fetch(buildUrl(lat, lon, horizon), { cache: 'no-store' });
  if (!res.ok) throw new Error(`open-meteo HTTP ${res.status}`);
  return res.json();
}

// A value is usable only if present and finite; returns a Number or null.
function num(v) {
  return v != null && Number.isFinite(Number(v)) ? Number(v) : null;
}

// Weighted numeric blend; w applies to a, 1-w to b. Nulls fall through.
function blendNum(a, b, w) {
  if (a == null && b == null) return null;
  if (a == null) return b;
  if (b == null) return a;
  return w * a + (1 - w) * b;
}

function blockVal(block, key, i) {
  const a = block[key];
  return Array.isArray(a) ? a[i] : undefined;
}

function firstFinite(block, keys, i) {
  for (const k of keys) {
    const v = num(blockVal(block, k, i));
    if (v != null) return v;
  }
  return null;
}

// Select one time block's values across the three models, returning the flat
// block and a parallel per-time confidence array. Legacy plain-key blocks are
// left untouched with null confidence.
function selectBlock(block, feather) {
  const time = (block && block.time) || [];
  const n = time.length;
  const hasModels = MODELS.some((m) => Array.isArray(block['wind_speed_10m' + m.suffix]));
  if (!hasModels) return { out: block, conf: null };

  const speeds = new Array(n), dirs = new Array(n), gusts = new Array(n), temps = new Array(n);
  const precips = new Array(n), probs = new Array(n), conf = new Array(n);

  // hrrrLast = final frame with a usable HRRR speed, over the whole block.
  let hrrrLast = -1;
  const hrrrSp = block['wind_speed_10m' + MODELS[0].suffix] || [];
  for (let i = 0; i < n; i++) if (num(hrrrSp[i]) != null) hrrrLast = i;

  for (let i = 0; i < n; i++) {
    const sp = {}, dr = {}, gu = {}, tp = {};
    const speedVals = [], dirVals = [];
    const modelWind = {};
    for (const m of MODELS) {
      sp[m.key] = num(blockVal(block, 'wind_speed_10m' + m.suffix, i));
      dr[m.key] = num(blockVal(block, 'wind_direction_10m' + m.suffix, i));
      gu[m.key] = num(blockVal(block, 'wind_gusts_10m' + m.suffix, i));
      tp[m.key] = num(blockVal(block, 'temperature_2m' + m.suffix, i));
      if (sp[m.key] != null) speedVals.push(sp[m.key]);
      if (dr[m.key] != null) dirVals.push(dr[m.key]);
    }
    const hrrrPresent = sp.hrrr != null;
    for (const m of MODELS) {
      let adj = sp[m.key];
      if (adj != null) {
        if (m.key === 'ecmwf') adj = adj * coarseRoughness(adj);
        else if (m.key === 'gfs' && !hrrrPresent) adj = adj * (1 + 0.5 * (coarseRoughness(adj) - 1));
        adj = Math.min(60, Math.max(0, adj));
      }
      modelWind[m.key] = {
        label: m.label, speed: adj, dir: dr[m.key], gust: gu[m.key], temp: tp[m.key],
      };
    }

    const speedSpreadMph = speedVals.length ? Math.max(...speedVals) - Math.min(...speedVals) : 0;
    let dirSpreadDeg = 0;
    for (let a = 0; a < dirVals.length; a++) {
      for (let b = a + 1; b < dirVals.length; b++) {
        dirSpreadDeg = Math.max(dirSpreadDeg, bearingDelta(dirVals[a], dirVals[b]));
      }
    }
    const models = speedVals.length;
    let level;
    if (models < 2) level = 'low';
    else if (speedSpreadMph <= 2.5 && dirSpreadDeg <= 20) level = 'high';
    else if (speedSpreadMph <= 5 && dirSpreadDeg <= 40) level = 'med';
    else level = 'low';

    // Fallback: 65/35 GFS/ECMWF when both exist, else whichever single one does.
    let fb;
    if (sp.gfs != null && sp.ecmwf != null) {
      fb = {
        speed: 0.65 * sp.gfs + 0.35 * sp.ecmwf,
        gust: blendNum(gu.gfs, gu.ecmwf, 0.65),
        temp: blendNum(tp.gfs, tp.ecmwf, 0.65),
        dir: dr.gfs != null && dr.ecmwf != null ? lerpAngle(dr.gfs, dr.ecmwf, 0.35) : (dr.gfs != null ? dr.gfs : dr.ecmwf),
        label: 'BLEND',
      };
    } else if (sp.gfs != null) {
      fb = { speed: sp.gfs, gust: gu.gfs, temp: tp.gfs, dir: dr.gfs, label: 'GFS' };
    } else if (sp.ecmwf != null) {
      fb = { speed: sp.ecmwf, gust: gu.ecmwf, temp: tp.ecmwf, dir: dr.ecmwf, label: 'ECMWF' };
    } else {
      fb = { speed: null, gust: null, temp: null, dir: null, label: null };
    }

    let speed = null, dir = null, gust = null, temp = null, model = null;
    if (sp.hrrr != null) {
      if (fb.speed != null && hrrrLast - i < feather) {
        const w = Math.max(0, (hrrrLast - i) / feather); // 1 = HRRR, 0 = fallback
        speed = w * sp.hrrr + (1 - w) * fb.speed;
        gust = blendNum(gu.hrrr, fb.gust, w);
        temp = blendNum(tp.hrrr, fb.temp, w);
        dir = dr.hrrr != null && fb.dir != null ? lerpAngle(fb.dir, dr.hrrr, w) : (dr.hrrr != null ? dr.hrrr : fb.dir);
        model = w >= 0.999 ? 'HRRR' : (w > 0 ? 'BLEND' : fb.label);
      } else {
        speed = sp.hrrr; gust = gu.hrrr; temp = tp.hrrr; dir = dr.hrrr; model = 'HRRR';
      }
    } else if (fb.speed != null) {
      speed = fb.speed; gust = fb.gust; temp = fb.temp; dir = fb.dir; model = fb.label;
    }

    const precipKeys = (base) => [base, base + '_gfs_seamless', base + '_ecmwf_ifs025', base + '_gfs_hrrr'];
    precips[i] = firstFinite(block, precipKeys('precipitation'), i);
    probs[i] = firstFinite(block, precipKeys('precipitation_probability'), i);

    speeds[i] = speed; dirs[i] = dir; gusts[i] = gust; temps[i] = temp;
    conf[i] = { time: time[i], level, speedSpreadMph, dirSpreadDeg, models, model, modelWind };
  }

  return {
    out: {
      time,
      wind_speed_10m: speeds,
      wind_direction_10m: dirs,
      wind_gusts_10m: gusts,
      temperature_2m: temps,
      precipitation: precips,
      precipitation_probability: probs,
    },
    conf,
  };
}

// json -> { payload, confidence }. payload keeps every top-level key but swaps
// each time block for the selected flat values; confidence parallels block time.
function selectModelPayload(json) {
  const payload = { ...json };
  const confidence = { minutely_15: null, hourly: null };
  if (json && json.minutely_15) {
    const r = selectBlock(json.minutely_15, 12);
    payload.minutely_15 = r.out;
    confidence.minutely_15 = r.conf;
  }
  if (json && json.hourly) {
    const r = selectBlock(json.hourly, 3);
    payload.hourly = r.out;
    confidence.hourly = r.conf;
  }
  return { payload, confidence };
}

// Attach the matching confidence object to each series entry: exact time first,
// else the containing hour; minutely_15 wins over hourly.
function attachConfidence(series, conf) {
  if (!conf) return series;
  const exact = new Map();
  const byHour = new Map();
  for (const name of ['minutely_15', 'hourly']) {
    const arr = conf[name];
    if (!Array.isArray(arr)) continue;
    for (const c of arr) {
      if (!c || c.time == null) continue;
      const h = c.time.slice(0, 13) + ':00';
      if (!exact.has(c.time)) exact.set(c.time, c);
      if (!byHour.has(h)) byHour.set(h, c);
    }
  }
  for (const entry of series) {
    entry.confidence = exact.get(entry.time) || byHour.get(entry.time.slice(0, 13) + ':00') || null;
  }
  return series;
}

// ?lat=&lon= override, else the lake-wide default point.
function pointFromQuery(search) {
  const q = new URLSearchParams(search || '');
  const lat = parseFloat(q.get('lat'));
  const lon = parseFloat(q.get('lon'));
  return {
    lat: Number.isFinite(lat) ? lat : DEFAULT_POINT.lat,
    lon: Number.isFinite(lon) ? lon : DEFAULT_POINT.lon,
  };
}

// Surface-water temperature climatology for Mille Lacs, °F, anchored mid-month.
// Fallback for the thermal-stability term; a user override is passed through
// opts.waterTempF. Linear between the 15th of each month, wrapping Dec -> Jan.
const WATER_TEMP_F = [32.5, 32.7, 34.0, 40.0, 52.0, 64.0, 71.0, 71.0, 64.0, 52.0, 41.0, 34.5];

function waterTempFForDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return 60;
  const year = Number(m[1]), month = Number(m[2]) - 1, day = Number(m[3]);
  const dim = (mo) => new Date(Date.UTC(year, mo + 1, 0)).getUTCDate();
  if (month < 0 || month > 11 || day < 1 || day > dim(month)) return 60;
  if (day >= 15) {
    const f = (day - 15) / dim(month);
    const a = WATER_TEMP_F[month], b = WATER_TEMP_F[(month + 1) % 12];
    return a + f * (b - a);
  }
  const prev = (month + 11) % 12;
  const f = (dim(prev) - 15 + day) / dim(prev);
  const a = WATER_TEMP_F[prev], b = WATER_TEMP_F[month];
  return a + f * (b - a);
}

// deltaTF = T_air - T_water, °F. Piecewise-linear knots; SPM 1984 Fig. 3-8:
// stable air (warmer air over colder water) damps, unstable air (colder air over warmer water) amplifies.
// Clamped to [0.80, 1.25]; non-finite -> 1.
const STABILITY_KNOTS = [
  [-20, 1.22], [-15, 1.18], [-10, 1.12], [-5, 1.06], [0, 1.00],
  [5, 0.95], [10, 0.90], [15, 0.85], [20, 0.80],
];

function stabilityFactor(deltaTF) {
  if (!Number.isFinite(deltaTF)) return 1;
  if (deltaTF <= -20) return 1.22;
  if (deltaTF >= 20) return 0.80;
  for (let i = 0; i < STABILITY_KNOTS.length - 1; i++) {
    const [x0, y0] = STABILITY_KNOTS[i], [x1, y1] = STABILITY_KNOTS[i + 1];
    if (deltaTF <= x1) return y0 + (deltaTF - x0) / (x1 - x0) * (y1 - y0);
  }
  return 0.80;
}

// Mutates the assembled series in place before integrateWaveState: derives the
// gust excess above 1.25x mean speed, applies the thermal-stability factor to a
// working waveSpeedMph, and records the diagnostics. Never touches speedMph or
// gustMph (those are the displayed actuals).
function applyForcing(series, opts = {}) {
  const override = Number.isFinite(opts.waterTempF) ? opts.waterTempF : null;
  for (const entry of series) {
    const waterTempF = override != null ? override : waterTempFForDate(entry.time.slice(0, 10));
    const airF = entry.tempF == null ? NaN : Number(entry.tempF);
    const dTF = Number.isFinite(airF) ? airF - waterTempF : 0;
    const rt = stabilityFactor(dTF);
    const speedMph = Number(entry.speedMph);
    const gustMph = Number(entry.gustMph);
    const gustExtra = Number.isFinite(gustMph) && Number.isFinite(speedMph)
      ? Math.max(0, gustMph - 1.25 * speedMph) : 0;
    entry.waveSpeedMph = Math.min(60, Math.max(0, (speedMph + 0.25 * gustExtra) * rt));
    entry.waterTempF = waterTempF;
    entry.stability = rt;
    entry.gustExtraMph = gustExtra;
  }
  return series;
}

// Stage 8F: run each model's corrected wind through the same forcing + stateful
// wave model, then store the wave-driving wind it produced on every original
// entry's confidence object. `series` must already carry confidence.modelWind
// (selectBlock) and have been through waveMath.integrateWaveState once. The
// shadow series is a copy, so the displayed forecast is never modified.
function attachModelWaveState(series, opts = {}) {
  const hasSpeed = (m) => m && m.speed != null && Number.isFinite(Number(m.speed));
  for (const key of ['hrrr', 'gfs', 'ecmwf']) {
    let first = -1, last = -1;
    for (let i = 0; i < series.length; i++) {
      const c = series[i].confidence;
      const m = c && c.modelWind && c.modelWind[key];
      if (hasSpeed(m)) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0 || last - first < 1) continue; // fewer than 2 usable frames
    const shadow = [];
    for (let i = first; i <= last; i++) {
      const e = series[i];
      const m = e.confidence && e.confidence.modelWind && e.confidence.modelWind[key];
      let copy;
      if (hasSpeed(m)) {
        copy = { ...e, speedMph: m.speed, gustMph: m.gust, tempF: m.temp, dirTrueDeg: m.dir, confidence: null };
      } else {
        copy = { ...e, speedMph: 0, gustMph: 0, dirTrueDeg: 0, confidence: null };
      }
      delete copy.waveSpeedMph;
      delete copy.waveWindMph;
      delete copy.waveDirDeg;
      delete copy.waveScale;
      delete copy.waveHsFt;
      shadow.push(copy);
    }
    applyForcing(shadow, { waterTempF: opts.waterTempF });
    waveMath.integrateWaveState(shadow);
    for (let j = 0; j < shadow.length; j++) {
      const orig = series[first + j];
      const m = orig.confidence && orig.confidence.modelWind && orig.confidence.modelWind[key];
      if (!orig.confidence || !hasSpeed(m)) continue;
      if (!orig.confidence.modelWave) orig.confidence.modelWave = {};
      orig.confidence.modelWave[key] = {
        label: m.label,
        waveWindMph: shadow[j].waveWindMph,
        waveDirDeg: shadow[j].waveDirDeg,
      };
    }
  }
}

// One raw location object -> 15-min series for the 24h window (native minutely_15
// when present, else hourly expanded 4x). Single path shared by lake and shore.
function seriesFor24(json, gamma) {
  const m = json && json.minutely_15;
  const hourly = (json && json.hourly) || {};
  if (m && m.time && m.time.length > 1) {
    return buildSeriesFrom(m.time, m.wind_speed_10m || [], m.wind_direction_10m || [],
      m.wind_gusts_10m || [], gamma, STEP_H, m.temperature_2m, m.precipitation, m.precipitation_probability);
  }
  const f = interpolate15(hourly, gamma);
  return buildSeriesFrom(f.times, f.speeds, f.dirs, f.gusts, gamma, STEP_H, f.temps, f.precips, f.probs);
}

// One raw location object -> 7-day assembled series. Trust native minutely_15
// through tomorrow (the past_days=1 seed is kept so t_eff crosses midnight);
// beyond 48 h we own the interpolation. Single path shared by lake and shore.
function seriesFor7d(json, gamma, today) {
  const m = json && json.minutely_15;
  const hourly = (json && json.hourly) || {};
  const native = m && m.time && m.time.length > 1
    ? buildSeriesFrom(m.time, m.wind_speed_10m || [], m.wind_direction_10m || [],
        m.wind_gusts_10m || [], gamma, STEP_H, m.temperature_2m, m.precipitation, m.precipitation_probability)
      : (() => {
          const f = interpolate15(hourly, gamma);
          return buildSeriesFrom(f.times, f.speeds, f.dirs, f.gusts, gamma, STEP_H, f.temps, f.precips, f.probs);
        })();
  const through = addDays(today, 1);
  const from = addDays(today, 2);
  const kept = native.filter((e) => e.time.slice(0, 10) <= through);
  const expanded = expandHourlyVector(
    hourlySamples(hourly).filter((e) => e.time.slice(0, 10) >= from), gamma);
  const series = kept.concat(expanded);
  const teff = computeTeff(series, STEP_H); // one pass over the whole series
  for (let i = 0; i < series.length; i++) series[i].tEffH = teff[i];
  return series;
}

// Full ingest: fetch + parse + gamma + t_eff. Prefers native minutely_15; falls
// back to hourly expanded 4x. horizon '24h' (default) is the single-day window;
// '7d' assembles native minutely_15 through tomorrow (plus the past_days=1 seed)
// with vector-blended hourly frames for days 3-7, then slices 7 local days.
// One single-location request; multi-model selection happens before series build.
// opts.waterTempF overrides the water-temperature climatology in applyForcing.
async function ingest(opts = {}) {
  const point = opts.point || DEFAULT_POINT;
  const gamma = opts.gamma != null ? opts.gamma : 0;
  const horizon = opts.horizon === '7d' || opts.horizon === '15d' ? opts.horizon : '24h';
  const now = opts.now || new Date();
  const today = chicagoNow(now).date;

  const useNowcast = opts.nowcast != null ? !!opts.nowcast : opts.json == null;
  const liveP = opts.nowcastData
    ? Promise.resolve(opts.nowcastData)
    : (useNowcast ? nowcast.fetchNowcast({ now }).catch(() => null) : Promise.resolve(null));

  let payload;
  if (opts.json != null) {
    payload = opts.json;
  } else {
    try {
      payload = await fetchWind(point.lat, point.lon, horizon);
    } catch (e) {
      console.warn(`wind fetch failed: ${e.message}`);
      throw e;
    }
  }
  const selected = selectModelPayload(payload);
  const json = selected.payload;

  if (horizon === '7d' || horizon === '15d') {
    // seriesFor7d assembles the full available range (native through tomorrow,
    // hourly-expanded beyond) — the horizon only chooses how much we slice.
    const wideDays = horizon === '15d' ? 15 : 7;
    const series = seriesFor7d(json, gamma, today);
    applyForcing(series, { waterTempF: opts.waterTempF });
    const live = await liveP;
    if (live) nowcast.applyNowcastBias(series, live, now);
    waveMath.integrateWaveState(series); // once, over the final assembled series
    attachConfidence(series, selected.confidence);
    attachModelWaveState(series, { waterTempF: opts.waterTempF });
    const day = selectRange(series, today, wideDays);
    return {
      point, gamma, series, day, currentIndex: currentIndex(day, now),
      raw: json, stepMin: 15, horizon, shoreDay: null, nowcast: live,
    };
  }

  const series = seriesFor24(json, gamma);
  applyForcing(series, { waterTempF: opts.waterTempF });
  const live = await liveP;
  if (live) nowcast.applyNowcastBias(series, live, now);
  waveMath.integrateWaveState(series); // once, over the final assembled series
  attachConfidence(series, selected.confidence);
  attachModelWaveState(series, { waterTempF: opts.waterTempF });
  const day = selectDay(series, today);
  return {
    point, gamma, series, day, currentIndex: currentIndex(day, now),
    raw: json, stepMin: 15, horizon, shoreDay: null, nowcast: live,
  };
}

module.exports = {
  DEFAULT_POINT, MODELS, MODEL_PARAM, API, gammaToGrid, bearingDelta, lerpAngle, computeTeff, seedTeff,
  buildSeries, buildSeriesFrom, interpolate15, expandHourlyVector,
  chicagoNow, selectDay, selectRange, currentIndex, buildUrl, fetchWind,
  selectModelPayload, attachConfidence, pointFromQuery, ingest, firstDaySlice,
  waterTempFForDate, stabilityFactor, applyForcing, coarseRoughness, attachModelWaveState,
};
