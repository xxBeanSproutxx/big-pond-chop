# Stage 8C Receipt — Live NWS Nowcast Anchor

## Scope
Phase 8C. Files: src/nowcast.js (new), src/wind.js, src/render.js, src/ui.js, index.html, sw.js, tests/nowcast.test.js (new), tests/wind.test.js, tests/ui.test.js, tests/render.test.js.

## Observations
- `https://api.weather.gov/stations/{ID}/observations/latest` is CORS-enabled; plain browser fetch works.
- Stations: KAIT, KBRD, KJMR, KPNM. Speed arrives in km/h, converted to mph; geometry carries the station lat/lon.
- Filter: speed finite and age <= 90 min (with a -5 min clock-skew floor).
- Combine: distance-weighted median speed (weight `1 / (1 + distMi / 30)` from the lake point); vector-mean direction from the meteorological FROM vector.
- Bias: `live - forecast` at the current 15-min bucket, clamped +/-8 mph, applied to `waveSpeedMph` over the next 12 frames (3 h) and linearly decayed to zero. `speedMph` / `gustMph` are never mutated.
- Failure path: per-station `Promise.allSettled`; one bad station or a total NWS outage returns null and zero effect.

## Live probe
- Nowcast 10.36 mph from 155 deg, 4 stations, oldest 55 min.
- Current forecast 14.5 mph -> bias -4.14 mph -> waveSpeed 12.68 mph.
- Pill: `Live 10 mph SE · -4 vs forecast`; title `NWS 4 stations · oldest 55 min · vector dir 155°`.
- The pill is anchored to the now-forecast speed, so scrubbing does not change its delta.

## Verification
`tests/nowcast.test.js`, `tests/wind.test.js`, `tests/ui.test.js`, `tests/render.test.js` all ALL TESTS PASSED. Service worker bumped to include the new module.
