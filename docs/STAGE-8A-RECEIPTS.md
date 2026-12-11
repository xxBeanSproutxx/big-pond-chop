# Stage 8A Receipt — Wave Physics, Bathymetry & Tiers

## Scope
Phase 8A of the Stage 8 plan. Files: src/wave-math.js, src/wind.js, src/render.js, src/ui.js, tools/export_tables.py, tests/wave-state.test.js (new), tests/parity.test.js, tests/render.test.js, tests/ui.test.js.

## What changed
- **Duration-limited fetch (SPM 1984 Eq. 3-36).** `durationLimitedFetch(U_A, t_s) = U_A^2/g * (g t / (68.8 U_A))^(3/2)`; `spm()` and `computeField()` now cap fetch with it instead of `U_A * t`. Infinity means no duration limit. Measured: 30 mph NW at `t_eff = 0.5 h` now gives lake-max Hs 1.20 ft vs 3.72 ft fetch-limited, so short-duration wind finally bites.
- **Stateful wave model (Young & Verhagen 1996, eq. 11a).** A 15-minute first-order energy relaxation (`tau_grow = 1.5 h`, `tau_decay = 2 h`) tracks a lake-wide energy state; direction veers rotate the stored energy and cross-wind energy decays instead of resetting on the old 30-degree step. The state is inverted to an equivalent `waveWindMph` and drives the field, so a wind drop leaves residual waves instead of collapsing to zero. Measured: 25 -> 5 mph drops to 23.5 mph state wind on the first frame, decays to 5.9 mph after 8 h; a 315 -> 355 veer in 10-degree steps moves state wind by at most 0.03 mph per frame.
- **Lake-wide steepness.** `lakeMaxSteepness()` is a 99th percentile over wave cells with Hs >= 1.5 ft in >= 5 ft of water, using the local dispersion wavelength. The all-cell p99 was rejected after measurement: it sat 0.0486-0.0821 on today's 96-frame day and tripped the 0.055 red line on 85/96 frames because of the 1-2 ft nearshore tail. With the significance/depth filter the same day runs 0.0000-0.0488, 0/96 frames over 0.055. A 30 mph NW frame measures 0.0617, so steep significant chop still reaches red.
- **Comfort tiers.** Red: Hs >= 3.5 ft OR roller >= 5.8 ft OR H/L >= 0.055. Amber: Hs >= 2.5 OR roller >= 4.2. Yellow: Hs >= 1.5 OR roller >= 2.5. Green otherwise; `Calm · Flat` below 0.5 ft Hs or 4 mph wind.
- **Bathymetry exporter (staged, not run).** `np.nanmin` -> `np.nanmedian` for the 100 m downsample; rays stop at depth < 1 ft as well as land; `d_path_ft` divides by the weight of rays that actually travelled (valid-water weight sum, not all five).

## Verification
- `node tests/wave-state.test.js` — ALL TESTS PASSED. F_eq(U_A=10, t=3600) = 3.749 km; steady 20 mph state wind 20.0000; ramp 5->25 final 23.590; drop 23.480 -> 5.948; veer max delta 0.0307 mph; default-filter steepness 0.0300.
- `node tests/parity.test.js` — ALL TESTS PASSED. SPM duration identity at F_eq = 25.622 km; 1.219 ms/hour.
- `node tests/render.test.js` — ALL TESTS PASSED. 30 mph NW lake-max Hs 3.722 ft, Hmax 6.216 ft, lake-wide p99 H/L 0.0617.
- `node tests/ui.test.js`, `node tests/wind.test.js`, `node tests/weather.test.js`, `node tests/sun-times.test.mjs` — ALL TESTS PASSED. Field budget 1.922 ms/frame (limit 6).
- Live 96-frame day at the lake point: Hs 0.58-2.47 ft, hlMax 0.0000-0.0488, tiers green 22 / yellow 74, current frame yellow.

## Blocker: table regeneration
The source 5 m DEM (`bathy/millelacs_work/ml_dem_utm.tif`) is absent from this machine; only its `.aux.xml` remains, and no backup copy was found. `public/tables.v1.bin` was therefore NOT regenerated and `sw.js` was not bumped. The exporter fixes compile and are staged for the next run. Restoring the DEM and running `python3 tools/export_tables.py` is the remaining step; expect a `tables.v2.bin` + meta + SW cache bump + golden fixture receipt when it happens.

## Out of scope
8B multi-model weather and thermal stability, 8C nowcast, 8D boat classes/ramps/best window, 8E benchmark harness and final PWA cache verification.
