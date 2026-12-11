# Stage 8B Receipt — Multi-Model Meteorology, Thermal Stability & Gusts

## Scope
Phase 8B. Files: src/wind.js, src/ui.js, src/render.js, index.html, tests/wind.test.js, tests/weather.test.js, tests/ui.test.js, tests/render.test.js.

## Model request (verified live 2026-12-11)
- `models=hrrr_conus` is rejected by Open-Meteo (HTTP 400, invalid MultiDomains value).
- `ncep_nam_conus` returns all nulls: NAM was discontinued upstream 2026-11-01.
- Shipped request: `models=gfs_hrrr,gfs_seamless,ecmwf_ifs025`; every variable carries a `_gfs_hrrr`, `_gfs_seamless` or `_ecmwf_ifs025` suffix.
- HRRR is the per-frame primary. A 12-frame (3 h) feather blends HRRR into the fallback near the end of its availability; the fallback is 65 % GFS / 35 % ECMWF when both exist, otherwise whichever is finite.
- The retired dual-location shore fetch is gone: one point, one request, no `shoreDay` series.

## Confidence
- Per frame from the three model speeds/dirs: High when speed spread <= 2.5 mph and direction spread <= 20 deg; Med when <= 5 mph and <= 40 deg; Low otherwise (also Low with fewer than two models).
- Header badge shows High/Med/Low; title carries model, spread and direction agreement.
- Live probe at implementation time: HRRR, spread 1.2 mph, direction spread 1 deg, High.

## Thermal stability + gusts
- Water temperature: monthly Mille Lacs surface climatology anchored mid-month (32.5 F Jan, 40 Apr, 64 Jun, 71 Jul/Aug, 52 Oct, 41 Nov, 34.5 Dec), linear between the 15ths; `opts.waterTempF` overrides.
- `stabilityFactor(deltaTF)` uses SPM 1984 Fig. 3-8 knots, clamped [0.80, 1.25]; stable (warmer air) damps, unstable (colder air) amplifies.
- Gust energy: when gust > 1.25 x speed, add 0.25 x the excess to the wave-forcing wind.
- Live probe: 14.5 mph, air 33.2 F, water 35.4 F, R_T 1.026, gust excess 7.6 mph, waveSpeedMph 16.82 mph.
- Physics harness: spring (air 60 / water 40) R_T 0.80 and waveSpeed 12.00 mph; fall (air 40 / water 55) R_T 1.18 and waveSpeed 17.70 mph.

## Verification
`tests/wind.test.js`, `tests/weather.test.js`, `tests/ui.test.js`, `tests/render.test.js` all ALL TESTS PASSED. No ui/public artifact changes in this phase beyond the confidence badge markup.
