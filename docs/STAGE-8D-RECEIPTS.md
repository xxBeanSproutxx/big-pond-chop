# Stage 8D Receipt — Boat Classes, Shelter Finder, Best Window

## Boat-class profiles
localStorage key `bpc-boat-class`; unknown/missing -> 17-19 ft Deep-V. Thresholds (red Hs / red roller / amber Hs / amber roller / yellow Hs / yellow roller):
- 14-16 ft Tiller: 2.80 / 4.64 / 2.00 / 3.36 / 1.20 / 2.00
- 17-19 ft Deep-V: 3.50 / 5.80 / 2.50 / 4.20 / 1.50 / 2.50
- 20+ ft Big Water: 4.375 / 7.25 / 3.125 / 5.25 / 1.875 / 3.125
The H/L red line stays 0.055 for every class. Browser walk at 22:00: Deep-V `Heavy Rollers` -> Tiller `Dangerous · Stay Home` on the same 2.8 ft / 4.7 ft frame; `body.dataset.boatClass` and localStorage both update.

## Shelter finder
- `public/ramps.v1.json`: nine major public accesses (Isle, Malmo, Wahkon, Pike Point, North Garrison Bay, Wealthwood, Shah-bush-kung, Cedar Creek, Co Hwy 37), coordinates from MN DNR / public access records compiled 2026-12-11.
- `src/shelter.js` maps each bay/ramp to the nearest water cell, then ranks by mean capped Hs in a 1 km bay radius / 500 m ramp radius.
- Live probe: Cove Bay 0.42 ft, Isle Harbor 0.45 ft, Wahkon Bay 0.50 ft; leeward ramp Isle 0.36 ft.
- Strip: `Calm: ...` + `Launch: ...`; hidden when no ranking is available.

## Best window
- 4 h daylight window over the next 48 h, hourly samples of lake-max Hs, lowest mean wins; end clamped to sunset.
- Live: `Best: Fri 11 · 1–4 PM · 1.9 ft` (sunset 16:28; 13:15 2.00, 14:15 1.87, 15:15 1.85, 16:15 1.94 ft).

## Verification
`tests/shelter.test.js`, `tests/ui.test.js`, `tests/render.test.js`, plus the full gate, all ALL TESTS PASSED.
