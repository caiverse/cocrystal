#!/usr/bin/env node
/* 定位标签净空不合格的具体原子/键: node diag_gap.js <shard> <code> [code...] */
'use strict';
const fs = require('fs'), path = require('path');
const SEARCH = path.join(__dirname, 'search');
const DATA = path.join(SEARCH, 'data');

const shard = +process.argv[2];
const codes = process.argv.slice(3);

function parseBlk(blk){
  const L = blk.split('\n');
  const c = (L[3] || '').trim().split(/\s+/).map(Number);
  const nA = c[0] | 0, nB = c[1] | 0;
  const xy = [], symbols = [];
  for (let i = 0; i < nA; i++){
    const t = (L[4+i] || '').trim().split(/\s+/);
    xy.push([+t[0], +t[1]]);
    symbols.push(t[3] || '');
  }
  const bonds = [];
  for (let i = 0; i < nB; i++){
    const s = L[4+nA+i] || '';
    const a = parseInt(s.slice(0,3), 10) - 1, b = parseInt(s.slice(3,6), 10) - 1;
    if (a >= 0 && a < nA && b >= 0 && b < nA && a !== b) bonds.push([a, b]);
  }
  return { nA, xy, bonds, symbols };
}
function ptSegDist(p, a, b){
  const vx=b[0]-a[0], vy=b[1]-a[1], wx=p[0]-a[0], wy=p[1]-a[1];
  const c1=vx*wx+vy*wy;
  if(c1<=0) return Math.hypot(p[0]-a[0],p[1]-a[1]);
  const c2=vx*vx+vy*vy;
  if(c2<=c1) return Math.hypot(p[0]-b[0],p[1]-b[1]);
  const t=c1/c2;
  return Math.hypot(p[0]-(a[0]+t*vx),p[1]-(a[1]+t*vy));
}

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
window.addEventListener = () => {};
window.document = { getElementById: () => null, createElement: () => ({ style: {} }), addEventListener: () => {} };
let src = fs.readFileSync(path.join(SEARCH, 'app.js'), 'utf8').replace(/'use strict';/, '');
src += '\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0, eval)(src);

const init = require(path.join(SEARCH, 'lib/rdkit/RDKit_minimal.js')).default;
init({ locateFile: f => path.join(SEARCH, 'lib/rdkit', f) }).then(mod => {
  globalThis.__setRDKit(mod); mod.prefer_coordgen(true);
  const arr = JSON.parse(fs.readFileSync(path.join(DATA, 'products.' + shard + '.json'), 'utf8'));
  const byCode = new Map(arr.map(x => [x.code, x]));
  for (const code of codes){
    const it = byCode.get(code);
    if (!it){ console.log(code + ': 未找到'); continue; }
    globalThis.__PRP_DBG = [];
    const svg = molToSVG(it.s, 240, 190);
    const blk = globalThis.__PRP_LASTBLK;
    const P = parseBlk(blk);
    const { nA, xy, bonds, symbols } = P;
    const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
    const med = ds.slice().sort((x,y)=>x-y)[(ds.length/2)|0];
    const bonded = new Set();
    for (const [a,b] of bonds){ bonded.add(a+'-'+b); bonded.add(b+'-'+a); }
    const lg = [];
    for (let i = 0; i < nA; i++){
      const s = symbols[i] || '';
      if (s === 'C' || s === 'H' || !s) continue;
      for (const [a, b] of bonds){
        if (a === i || b === i) continue;
        if (bonded.has(i+'-'+a) || bonded.has(i+'-'+b)) continue;
        lg.push({ i, sym: s, a, b, g: ptSegDist(xy[i], xy[a], xy[b]) / med });
      }
    }
    lg.sort((x,y)=>x.g-y.g);
    console.log('\n=== ' + code + ' | 原子 ' + nA + ' | 键 ' + nB_(bonds) + ' | 中位键长 ' + med.toFixed(1) + ' ===');
    console.log('SMILES: ' + it.s);
    console.log('中文名: ' + (it.cn || ''));
    console.log('最差 8 个 带字母原子→非键合键 组合:');
    for (const r of lg.slice(0, 8)){
      console.log('   ' + r.sym + (r.i+1) + ' 到键 ' + (r.a+1) + '-' + (r.b+1)
        + ' (' + (symbols[r.a]||'C') + (r.a+1) + '-' + (symbols[r.b]||'C') + (r.b+1) + ')'
        + ' 净空 ' + r.g.toFixed(3)
        + ' | 原子坐标 ' + xy[r.i].map(v=>v.toFixed(1)).join(',')
        + ' 键端点 ' + xy[r.a].map(v=>v.toFixed(1)).join(',') + ' / ' + xy[r.b].map(v=>v.toFixed(1)).join(','));
    }
    if (globalThis.__PRP_DBG && globalThis.__PRP_DBG.length){
      console.log('渲染器内部调试(前 20 条):');
      for (const d of globalThis.__PRP_DBG.slice(0, 20)) console.log('   ' + d);
    }
  }
  process.exit(0);
}).catch(e => { console.error('FATAL:', e); process.exit(2); });
function nB_(b){ return b.length; }
