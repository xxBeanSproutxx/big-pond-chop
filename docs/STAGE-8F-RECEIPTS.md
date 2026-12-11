# Stage 8F Receipt — Predicted Wave-Height Confidence

## Scope and why
The old badge was the max pairwise wind-speed spread plus max direction spread. At
< 5 mph the model directions are meaningless (180° flips at 2 mph) and at > 25 mph
ECMWF reads systematically low over the lake (HRRR/GFS 27–32 vs ECMWF 13–18 mph), so
the wind-spread badge was Low almost always at both ends.

Confidence is now computed from the **wave height each model would produce**, after a
calibrated over-water roughness correction for the coarse models. The selected forecast
wind is **unchanged**: the roughness applies only to the per-model spread.

## Roughness correction
`coarseRoughness(speedMph)`:

```js
const s = Number(speedMph);
if (!Number.isFinite(s) || s <= 0) return 1;
return Math.min(1.60, Math.max(1.15, 1.15 + 0.026 * s));
```

Calibration basis (live 15-day series, 2026-12-11): median HRRR/ECMWF ratio **1.22** at
ECMWF 3–6 mph, **1.40** at 9–15, **1.59** at 15–18. ECMWF gets the full correction
(`raw * coarseRoughness(raw)`). GFS Seamless carries HRRR at short range, so it gets a
half-strength correction (`raw * (1 + 0.5 * (coarseRoughness(raw) - 1))`) and only when
HRRR is absent. Each adjusted speed is clamped to `[0, 60]`, and nulls are preserved.

`attachModelWaveState(series)` runs each corrected model wind through the same
`applyForcing` + stateful `integrateWaveState`, on a shadow copy, and stores the
wave-driving wind per model on `confidence.modelWave[key]`. The displayed series is
never mutated.

## Wave-confidence thresholds
`waveConfidenceLevel(spreadFt, meanHs)` (spread scales with the mean sea):

```js
const high = Math.max(0.4, 0.20 * mean);
const med  = Math.max(0.8, 0.35 * mean);
return spread <= high ? 'high' : spread <= med ? 'med' : 'low';
```

`confidenceBadge(conf, waveConf)` uses the model range when present:
- level: `High` / `Med` / `Low`
- range: `Models: <minHs>–<maxHs> ft` (one decimal each)
- title: `Models: <min>–<max> ft · spread <spreadFt> ft`
- old wind-spread path is unchanged (range `null`) when no `waveConf` is supplied.

The badge is now `role="button" tabindex="0"`; tapping (or Enter/Space) shows the model
range in a fixed `#conf-pop` toast for 4 s.

## Gate
All ten suites print `ALL TESTS PASSED`: wind, ui, render, boot, shelter, nowcast,
weather, wave-state, parity, sun-times.

## Live distribution probe (2026-12-11)
`wind.ingest({horizon:'15d'})` (1440 day frames, 1632-entry series), every frame through
`waveConfidenceForFrame`:

| wind bin (mph) | frames | High | Med | Low | none |
| --- | ---: | ---: | ---: | ---: | ---: |
| 0-5 | 92 | 31 | 16 | 45 | 0 |
| 5-10 | 524 | 149 | 174 | 201 | 0 |
| 10-15 | 540 | 297 | 64 | 179 | 0 |
| 15-20 | 180 | 73 | 29 | 78 | 0 |
| 20-25 | 32 | 25 | 7 | 0 | 0 |
| 25+ | 72 | 22 | 31 | 19 | 0 |
| **all** | 1440 | 597 | 321 | 522 | 0 |

Frames without a real model speed no longer get a placeholder `modelWave` entry, so a
missing HRRR frame can no longer read as a 0 mph model. The 15-day horizon is dominated
by days 3–15, where HRRR has ended and GFS/ECMWF (both coarse at that range) genuinely
diverge. The current frame is solidly High:

- `2026-12-11T15:00`, selected 15.9 mph
- badge **High**, range **Models: 2.0–2.3 ft** (spread 0.23 ft)

## Cache
`CACHE_NAME = 'bpc-cache-v41'`. No public artifact (`public/tables.v1.bin` or any other
`public/*`) was changed.
