# Stage 8E Receipt — QA, PWA Gate & Sync

## Physics comparison harness
`node tools/qa/physics_compare.js` compares the retired `F_used = min(F, U_A*t)` rule with SPM 3-36 `F_eq` on the deep_mud_basin geometry, then exercises the stateful model.

- 20 mph, 0.5 h: old Hs 1.457 ft -> new 0.644 ft (-55.8 %)
- 20 mph, 1 h: 1.457 -> 1.069 ft (-26.6 %)
- 20 mph, 8 h: 1.457 -> 1.457 ft (0.0 %; both fetch-limited at 7.39 km)
- 25 mph, 0.5 h: 1.901 -> 0.905 ft (-52.4 %)
- SUMMARY: max |Hs_new - Hs_old| = 0.996 ft; final drop state wind 4.83 mph.

State block: ramp 5->25/2 h f0=4.00, f8=8.79, f16=16.15, f23=18.88; drop 25->5 f8=18.79, f12=14.73, f20=9.42, f39=4.83; veer 315->355 each step 12.00 -> 11.95; squall f2=18.79, f4=16.62, f9=12.36 mph.

## Full gate
Ten suites, all ALL TESTS PASSED: boot, wave-state, parity, ui, render, wind, weather, shelter, nowcast, sun-times. The 83k-cell field budget is under 6 ms/frame; the boot test statically proves the inline loader covers every local `require` and that sw.js precaches every loaded module.

## PWA
`CACHE_NAME = bpc-cache-v40`; SHELL includes `src/nowcast.js`, `src/shelter.js` and `public/ramps.v1.json`. First-paint browser check against a local server: no `wind unavailable`, `#note` hidden, lake 15 mph / gust 26 / confidence High (HRRR, 1.9 mph spread, 2 deg), live pill 11 mph S -4, calm Cove Bay / Isle Harbor / Wahkon Bay, launch Isle 0.3 ft, best 1-4 PM 1.9 ft, tier Walleye Chop. Boat select changes the tier via a real change event. The best-window strip samples data.series from the current frame, so the 24 h horizon still covers tomorrow morning; the deployed check at 13:37 local showed the strip after the 48 h series fix.

## Blocked: bathymetry regeneration
The source 5 m DEM (`bathy/millelacs_work/ml_dem_utm.tif`) is still absent; only its `.aux.xml` remains. `public/tables.v1.bin` was not regenerated and no v2 bundle was written. The exporter fixes (median downsample, 1 ft ray stop, valid-water path-depth weights) are committed and compile. Restoring the DEM and running `python3 tools/export_tables.py` remains the follow-up, with a v2 bundle + meta + SW bump + golden fixture receipt.

## Out of scope
No new bathymetry artifact, no live water-temperature feed (climatology + override only), no proprietary model data.
