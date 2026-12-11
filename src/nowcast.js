'use strict';
// Phase 8C: live NWS ground-truth nowcast. Four ASOS stations around Mille Lacs,
// 0-3 h decaying bias folded into waveSpeedMph after forcing, before wave state.
// Self-contained: no require of wind.js (avoids a cycle).

const STATIONS = ['KAIT', 'KBRD', 'KJMR', 'KPNM'];
const MAX_AGE_MIN = 90;
const KT_TO_MPH = 0.621371; // km/h -> mph (NWS reports windSpeed in km/h)
const BIAS_CAP_MPH = 8;
const DECAY_FRAMES = 12; // 3 h at 15 min
const DEFAULT_LAKE = { lat: 46.22, lon: -93.657 };
const OBS_URL = (id) => `https://api.weather.gov/stations/${id}/observations/latest`;

function fin(v) {
  return v != null && v !== '' && Number.isFinite(Number(v));
}

// NWS observation JSON -> flat observation, or null when malformed.
function parseObservation(id, json) {
  if (!json || !json.properties) return null;
  const p = json.properties;
  const timeMs = Date.parse(p.timestamp);
  if (!Number.isFinite(timeMs)) return null;
  const kmh = p.windSpeed && p.windSpeed.value;
  const speedMph = fin(kmh) ? Number(kmh) * KT_TO_MPH : null;
  const dirRaw = p.windDirection && p.windDirection.value;
  const dirDeg = fin(dirRaw) ? Number(dirRaw) : null;
  const c = json.geometry && json.geometry.coordinates;
  if (!Array.isArray(c) || c.length < 2) return null;
  const lon = Number(c[0]);
  const lat = Number(c[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { id, timeMs, speedMph, dirDeg, lat, lon };
}

function observationAgeMin(obs, nowMs) {
  if (!obs || !Number.isFinite(obs.timeMs)) return Infinity;
  const age = (nowMs - obs.timeMs) / 60000;
  return Number.isFinite(age) ? age : Infinity;
}

// Weighted median over finite values with positive weights; null when empty.
function weightedMedian(pairs) {
  const valid = (pairs || []).filter(
    (p) => p && Number.isFinite(p.value) && Number.isFinite(p.weight) && p.weight > 0,
  );
  if (!valid.length) return null;
  const sorted = valid.slice().sort((a, b) => a.value - b.value);
  const total = sorted.reduce((s, p) => s + p.weight, 0);
  let cum = 0;
  for (const p of sorted) {
    cum += p.weight;
    if (cum >= total / 2) return p.value;
  }
  return sorted[sorted.length - 1].value;
}

// Meteorological FROM vector: u = -sin(dir), v = -cos(dir). Null when the
// weighted resultant is too small to trust (e.g. opposite winds cancel).
function vectorMeanDir(pairs) {
  let u = 0, v = 0, total = 0;
  for (const p of pairs || []) {
    if (!p || !Number.isFinite(p.dirDeg) || !Number.isFinite(p.weight) || p.weight <= 0) continue;
    const r = (p.dirDeg * Math.PI) / 180;
    u += -Math.sin(r) * p.weight;
    v += -Math.cos(r) * p.weight;
    total += p.weight;
  }
  if (total <= 0) return null;
  if (Math.hypot(u, v) < 1e-6 * total) return null;
  return ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
}

function distanceMiles(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Fresh finite-speed observations -> distance-weighted median speed + vector mean
// direction. stationCount is the usable set; null when none survive.
function nowcastFromObservations(list, now, opts = {}) {
  const nowMs = now instanceof Date ? now.getTime() : (now != null ? Number(now) : Date.now());
  const maxAge = opts.maxAgeMin || MAX_AGE_MIN;
  const lake = opts.lake || DEFAULT_LAKE;

  const usable = [];
  for (const o of list || []) {
    if (!o || !Number.isFinite(o.speedMph)) continue;
    const ageMin = observationAgeMin(o, nowMs);
    if (!(ageMin <= maxAge) || ageMin < -5) continue;
    const distMi = distanceMiles(lake.lat, lake.lon, o.lat, o.lon);
    if (!Number.isFinite(distMi)) continue;
    usable.push({ ...o, ageMin, distMi, weight: 1 / (1 + distMi / 30) });
  }
  if (!usable.length) return null;

  const speedMph = weightedMedian(usable.map((u) => ({ value: u.speedMph, weight: u.weight })));
  const dirDeg = vectorMeanDir(
    usable.filter((u) => Number.isFinite(u.dirDeg)).map((u) => ({ dirDeg: u.dirDeg, weight: u.weight })),
  );
  return {
    speedMph,
    dirDeg,
    stationCount: usable.length,
    ageMinMax: Math.max(...usable.map((u) => u.ageMin)),
    stations: usable.map((u) => ({
      id: u.id, speedMph: u.speedMph, dirDeg: u.dirDeg, distMi: u.distMi, ageMin: u.ageMin,
    })),
  };
}

// Concurrent station poll with a hard timeout; one bad station never throws.
async function fetchNowcast(opts = {}) {
  const now = opts.now || new Date();
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 8000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const results = await Promise.allSettled(STATIONS.map(async (id) => {
      const res = await fetch(OBS_URL(id), {
        cache: 'no-store',
        headers: { Accept: 'application/geo+json' },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`NWS ${id} HTTP ${res.status}`);
      return parseObservation(id, await res.json());
    }));
    const obs = [];
    for (const r of results) if (r.status === 'fulfilled' && r.value) obs.push(r.value);
    return nowcastFromObservations(obs, nowMs, opts);
  } finally {
    clearTimeout(timer);
  }
}

function clampBias(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-BIAS_CAP_MPH, Math.min(BIAS_CAP_MPH, v));
}

// 'YYYY-MM-DDTHH:MM' in America/Chicago, floored to the 15-min bucket.
function chicagoBucket(now) {
  const d = now instanceof Date ? now : new Date(Number(now));
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = {};
  for (const part of fmt.formatToParts(d)) p[part.type] = part.value;
  const hour = parseInt(p.hour, 10) % 24;
  const minute = Math.floor(parseInt(p.minute, 10) / 15) * 15;
  return `${p.year}-${p.month}-${p.day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function findBucketIndex(series, now) {
  const stamp = chicagoBucket(now);
  const stampMs = Date.parse(stamp);
  let best = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < series.length; i++) {
    if (series[i].time === stamp) return i;
    const t = Date.parse(series[i].time);
    if (Number.isFinite(t) && Number.isFinite(stampMs)) {
      const diff = Math.abs(t - stampMs);
      if (diff < bestDiff) { bestDiff = diff; best = i; }
    }
  }
  return best;
}

// Add a linearly decaying live-vs-forecast bias to waveSpeedMph over the next
// DECAY_FRAMES. Never touches speedMph/gustMph.
function applyNowcastBias(series, live, now, opts = {}) {
  if (!series || !series.length || !live || !Number.isFinite(live.speedMph)) return series;
  const i = findBucketIndex(series, now);
  if (i < 0) return series;
  const bias = clampBias(live.speedMph - Number(series[i].speedMph));
  for (let k = 0; k < DECAY_FRAMES; k++) {
    const idx = i + k;
    if (idx >= series.length) break;
    const entry = series[idx];
    const factor = 1 - k / DECAY_FRAMES;
    entry.nowcastBiasMph = bias * factor;
    const base = entry.waveSpeedMph != null ? entry.waveSpeedMph : entry.speedMph;
    entry.waveSpeedMph = Math.max(0, base + bias * factor);
  }
  return series;
}

module.exports = {
  STATIONS, MAX_AGE_MIN, KT_TO_MPH, BIAS_CAP_MPH, DECAY_FRAMES,
  parseObservation, observationAgeMin, weightedMedian, vectorMeanDir,
  nowcastFromObservations, fetchNowcast, applyNowcastBias, clampBias,
};
