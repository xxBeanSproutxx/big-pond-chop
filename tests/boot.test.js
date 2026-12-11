'use strict';
// Static boot guard: the inline browser loader must load every local module the
// app requires, before the module that requires it. The Node tests load modules
// with CommonJS, so they cannot see a module the browser loader forgot.
// Run: node tests/boot.test.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

const loaded = [];
const loadRe = /load\('(src\/[^']+\.js)'\)/g;
let m;
while ((m = loadRe.exec(html)) !== null) loaded.push(m[1]);

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

check('loader order printed', () => {
  console.log('  loader order: ' + loaded.join(' -> '));
  assert(loaded.length > 0, 'no load() calls found in index.html');
});

const required = [
  'src/tables.js', 'src/wave-math.js', 'src/nowcast.js', 'src/shelter.js',
  'src/wind.js', 'src/ui.js', 'src/render.js',
];
for (const mod of required) {
  check(`loader includes ${mod}`, () => {
    assert(loaded.includes(mod), `${mod} not loaded by index.html loader`);
  });
}

check('nowcast loads before wind', () => {
  const n = loaded.indexOf('src/nowcast.js');
  const w = loaded.indexOf('src/wind.js');
  assert(n !== -1 && w !== -1 && n < w, `nowcast(${n}) must precede wind(${w})`);
});

check('shelter loads before render', () => {
  const s = loaded.indexOf('src/shelter.js');
  const r = loaded.indexOf('src/render.js');
  assert(s !== -1 && r !== -1 && s < r, `shelter(${s}) must precede render(${r})`);
});

const scanned = ['wind', 'render', 'ui', 'shelter', 'nowcast'];
const requireRe = /require\('\.\/([^']+)'\)/g;
for (const name of scanned) {
  const file = `src/${name}.js`;
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  let req;
  while ((req = requireRe.exec(src)) !== null) {
    const dep = req[1];
    if (dep === 'tables' || dep.endsWith('.json') || dep.startsWith('package')) continue;
    if (dep === name) continue;
    const depFile = `src/${dep}.js`;
    check(`${name} requires ${dep} (loaded first)`, () => {
      console.log(`  require: ${file} -> ${depFile}`);
      const di = loaded.indexOf(depFile);
      const ni = loaded.indexOf(file);
      assert(di !== -1, `${depFile} not loaded by index.html loader`);
      assert(ni !== -1, `${file} not loaded by index.html loader`);
      assert(di < ni, `${depFile}(${di}) must precede ${file}(${ni})`);
    });
  }
}

check('sw.js SHELL covers every loaded module', () => {
  for (const mod of loaded) {
    if (!mod.endsWith('.js')) continue;
    assert(sw.includes(`'./${mod}'`), `SHELL is missing './${mod}'`);
  }
});

check('sw.js SHELL includes public/ramps.v1.json', () => {
  assert(sw.includes("'./public/ramps.v1.json'"), "SHELL is missing './public/ramps.v1.json'");
});

check('sw.js CACHE_NAME is bpc-cache-v40', () => {
  assert(/const CACHE_NAME = 'bpc-cache-v40'/.test(sw), 'CACHE_NAME is not bpc-cache-v40');
});

if (failures) {
  console.log(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('\nALL TESTS PASSED');
