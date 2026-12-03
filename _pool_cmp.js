#!/usr/bin/env node
/* 首页侧栏代表池 新旧渲染器 md5 比对: node _pool_cmp.js <appjs> <out> */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const SEARCH = path.join(__dirname, 'search');
const DATA = path.join(SEARCH, 'data');
const APPJS = process.argv[2], OUT = process.argv[3];

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
window.addEventListener = () => {};
window.document = { getElementById: () => null, createElement: () => ({ style: {} }), addEventListener: () => {} };
let src = fs.readFileSync(APPJS, 'utf8').replace(/'use strict';/, '');
src += '\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0, eval)(src);

const init = require(path.join(SEARCH, 'lib/rdkit/RDKit_minimal.js')).default;
init({ locateFile: f => path.join(SEARCH, 'lib/rdkit', f) }).then(mod => {
  globalThis.__setRDKit(mod); mod.prefer_coordgen(true);
  const parsed = JSON.parse(fs.readFileSync(path.join(DATA, 'rail_pool.json'), 'utf8'));
  const items = parsed.items || parsed;
  const res = {};
  for (const it of items){
    if (!it || !it.s) continue;
    let svg = null;
    try { svg = molToSVG(it.s, 240, 190); } catch(e){ svg = null; }
    const key = it.code || (it.k || '') + '|' + (it.name || it.n || '');
    res[key] = svg ? crypto.createHash('md5').update(svg).digest('hex') : 'ERR';
  }
  fs.writeFileSync(OUT, JSON.stringify(res));
  console.log('池 ' + Object.keys(res).length + ' 条 -> ' + OUT);
  process.exit(0);
}).catch(e => { console.error('FATAL:', e && e.message); process.exit(2); });
