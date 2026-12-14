#!/usr/bin/env node
/* 渲染回归: node regress_gap.js <appjs> <outjson> [每片抽样数]
 * 输出 {code: {md5, gap, fixed, after, floor, shard}} —— 用于新旧渲染器逐分子比对。 */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const SEARCH = path.join(__dirname, 'search');
const DATA = path.join(SEARCH, 'data');

const APPJS = process.argv[2];
const OUT = process.argv[3];
const PER = +(process.argv[4] || 30);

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
  const nums = fs.readdirSync(DATA).map(f => {
    const m = f.match(/^products\.(\d+)\.json$/); return m ? +m[1] : -1;
  }).filter(x => x >= 0).sort((a,b)=>a-b);
  const res = {};
  let n = 0, diffable = 0;
  for (const sh of nums){
    const arr = JSON.parse(fs.readFileSync(path.join(DATA, 'products.' + sh + '.json'), 'utf8'));
    const step = Math.max(1, Math.floor(arr.length / PER));
    for (let i = 0; i < arr.length; i += step){
      if (Object.keys(res).filter(k => res[k].shard === sh).length >= PER) break;
      const it = arr[i];
      if (!it || !it.s) continue;
      let svg = null;
      try { svg = molToSVG(it.s, 240, 190); } catch(e){ svg = null; }
      const info = globalThis.__PRP_LAST_FIXINFO || {};
      const md5 = svg ? crypto.createHash('md5').update(svg).digest('hex') : 'ERR';
      res[it.code] = { md5, gap: info.gap, fixed: info.fixed, after: info.after,
                       floor: info.floor, shard: sh };
      n++; if (info.fixed === false && info.gap != null && info.gap < 0.68) diffable++;
    }
  }
  fs.writeFileSync(OUT, JSON.stringify(res));
  console.log('渲染 ' + n + ' 条 -> ' + OUT + ' | 其中旧版判定"未修成"的: ' + diffable);
  process.exit(0);
}).catch(e => { console.error('FATAL:', e); process.exit(2); });
