'use strict';
// Stage 8F live distribution probe: how the wave-confidence badge falls out over a
// full 15-day ingest. Read-only, no writes. Run from the repo root:
//   node tools/qa/confidence_dist.js
const fs = require('fs');
const path = require('path');
const wind = require('../../src/wind');
const render = require('../../src/render');
const { decodeTables, BATHY_CELLS } = require('../../src/tables');

const ROOT = path.join(__dirname, '..', '..');
const BIN = path.join(ROOT, 'public', 'tables.v1.bin');

const EDGES = [0, 5, 10, 15, 20, 25, Infinity];
const LABELS = ['0-5', '5-10', '10-15', '15-20', '20-25', '25+'];
const LEVELS = ['high', 'med', 'low', 'none'];

function binFor(mph) {
  const s = Number(mph);
  if (!Number.isFinite(s)) return -1;
  for (let i = 0; i < EDGES.length - 1; i++) if (s >= EDGES[i] && s < EDGES[i + 1]) return i;
  return EDGES.length - 2;
}

async function main() {
  const tables = decodeTables(fs.readFileSync(BIN));
  const scratch = {
    out: new Float64Array(BATHY_CELLS),
    outAfterKs: new Float64Array(BATHY_CELLS),
    outTs: new Float64Array(BATHY_CELLS),
  };

  const data = await wind.ingest({ horizon: '15d' });
  const day = data.day || [];
  if (day.length !== 1440) throw new Error(`expected 1440 frames, got ${day.length}`);

  const counts = LABELS.map(() => ({ high: 0, med: 0, low: 0, none: 0, frames: 0, unknown: 0 }));
  const samples = [];

  for (const e of day) {
    if (!e.confidence || !e.confidence.modelWave) continue;
    const wc = render.waveConfidenceForFrame(tables, e, { gamma: data.gamma, ...scratch });
    const b = binFor(e.speedMph);
    if (b < 0) { counts[0].unknown++; continue; }
    const row = counts[b];
    row.frames++;
    if (!wc) { row.none++; continue; }
    if (row[wc.level] != null) row[wc.level]++;
    samples.push({ e, wc });
  }

  console.log('confidence_dist — wave-height spread over 15d ingest');
  console.log(`frames: ${day.length}   series: ${data.series.length}   gamma: ${data.gamma}`);
  console.log('\n wind bin | frames | High | Med | Low | none');
  console.log(' -------- | -----: | ---: | --: | --: | ---:');
  const total = { frames: 0, high: 0, med: 0, low: 0, none: 0, unknown: 0 };
  for (let i = 0; i < LABELS.length; i++) {
    const r = counts[i];
    for (const k of Object.keys(total)) total[k] += r[k];
    console.log(` ${LABELS[i].padStart(8)} | ${String(r.frames).padStart(6)} | ${String(r.high).padStart(4)} | ${String(r.med).padStart(3)} | ${String(r.low).padStart(3)} | ${String(r.none).padStart(4)}`);
  }
  console.log(` ${'all'.padStart(8)} | ${String(total.frames).padStart(6)} | ${String(total.high).padStart(4)} | ${String(total.med).padStart(3)} | ${String(total.low).padStart(3)} | ${String(total.none).padStart(4)}`);
  if (total.unknown) console.log(` unknown speed frames: ${total.unknown}`);

  const cur = day[data.currentIndex];
  if (cur) {
    const wc = render.waveConfidenceForFrame(tables, cur, { gamma: data.gamma, ...scratch });
    const range = wc ? `${wc.minHs.toFixed(1)}–${wc.maxHs.toFixed(1)} ft` : 'none';
    console.log(`\ncurrent frame ${cur.time.replace('T', ' ')}  ${Number(cur.speedMph).toFixed(1)} mph  ` +
      `badge ${wc ? wc.level.toUpperCase() : 'NONE'}  range ${range}` +
      (wc ? ` (spread ${wc.spreadFt.toFixed(2)} ft)` : ''));
  }

  samples.sort((a, b) => b.wc.spreadFt - a.wc.spreadFt);
  console.log('\nwidest model ranges:');
  for (const { e, wc } of samples.slice(0, 6)) {
    const models = wc.models.map((m) => `${m.label} ${m.hs.toFixed(2)}`).join(', ');
    console.log(`  ${e.time.replace('T', ' ')}  ${Number(e.speedMph).toFixed(1)} mph  ` +
      `spread ${wc.spreadFt.toFixed(2)} ft  [${models}]`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
