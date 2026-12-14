#!/usr/bin/env node
/* 逐分子闸门指标导出(用于新旧渲染器 A/B 对比):
 *   node gate_dump.js <appjs> <outjson> <shard> [shard...]
 * 输出 {code: {sh, md5, cross, bondMin, bondMax, minNB, labelGap, ringAng, svgOK}}
 * 度量口径与 render_gate.js::measure() 完全一致(直接复制)。 */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const SEARCH = path.join(__dirname, 'search');
const DATA = path.join(SEARCH, 'data');

const APPJS = process.argv[2];
const OUT = process.argv[3];
const rest = process.argv.slice(4);
let shards = [], only = null;
for (const a of rest){
  if (a.startsWith('--codes=')) only = new Set(a.slice(8).split(','));
  else shards.push(+a);
}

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
function segCross(p1, p2, p3, p4){
  const d = (a, b, c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);
  const d1 = d(p3,p4,p1), d2 = d(p3,p4,p2), d3 = d(p1,p2,p3), d4 = d(p1,p2,p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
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
function findRings(adj, n, t){
  const out = [], seen = new Set();
  for (let s = 0; s < n; s++){
    const path_ = [s], used = new Set([s]);
    (function dfs(v){
      if (path_.length === t){ if (adj[v].includes(s)) out.push([...path_]); return; }
      for (const nb of adj[v]){
        if (nb === s || used.has(nb)) continue;
        used.add(nb); path_.push(nb); dfs(nb); path_.pop(); used.delete(nb);
      }
    })(s);
  }
  const uniq = [];
  for (const r of out){
    const k = [...r].sort((a,b)=>a-b).join(',');
    if (!seen.has(k)){ seen.add(k); uniq.push(r); }
  }
  return uniq;
}
function measure(blk, svg){
  const P = parseBlk(blk);
  const { nA, xy, bonds, symbols } = P;
  const m = { nA, nB: bonds.length, cross: 0, bondMin: 1, bondMax: 1, minNB: 9, labelGap: 9, ringAng: 0, svgOK: 0 };
  m.svgOK = (svg && svg.indexOf('bond-') >= 0) ? 1 : 0;
  if (!bonds.length) return m;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((x,y)=>x-y)[(ds.length/2)|0];
  if (!(med > 0.2)) return m;
  for (const d of ds){ const r = d / med; if (r < m.bondMin) m.bondMin = r; if (r > m.bondMax) m.bondMax = r; }
  for (let i = 0; i < bonds.length; i++) for (let j = i+1; j < bonds.length; j++){
    const [a,b] = bonds[i], [e,f] = bonds[j];
    if (a === e || a === f || b === e || b === f) continue;
    if (segCross(xy[a], xy[b], xy[e], xy[f])) m.cross++;
  }
  const bonded = new Set();
  for (const [a,b] of bonds){ bonded.add(a+'-'+b); bonded.add(b+'-'+a); }
  for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
    if (bonded.has(i+'-'+j)) continue;
    const d = Math.hypot(xy[i][0]-xy[j][0], xy[i][1]-xy[j][1]) / med;
    if (d < m.minNB) m.minNB = d;
  }
  for (let i = 0; i < nA; i++){
    const s = symbols[i] || '';
    if (s === 'C' || s === 'H' || !s) continue;
    for (const [a, b] of bonds){
      if (a === i || b === i) continue;
      if (bonded.has(i+'-'+a) || bonded.has(i+'-'+b)) continue;
      const g = ptSegDist(xy[i], xy[a], xy[b]) / med;
      if (g < m.labelGap) m.labelGap = g;
    }
  }
  const adj = Array.from({length: nA}, () => []);
  for (const [a,b] of bonds){ adj[a].push(b); adj[b].push(a); }
  let sum = 0, cnt = 0;
  for (const t of [5,6,7]){
    const ideal = t === 6 ? 120 : (t === 5 ? 108 : 128.571);
    for (const r of findRings(adj, nA, t)){
      for (let k = 0; k < t; k++){
        const a = r[(k-1+t)%t], b = r[k], c = r[(k+1)%t];
        const v1 = [xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]];
        const v2 = [xy[c][0]-xy[b][0], xy[c][1]-xy[b][1]];
        const n1 = Math.hypot(v1[0],v1[1]), n2 = Math.hypot(v2[0],v2[1]);
        if (n1 < 1e-6 || n2 < 1e-6) continue;
        let cs = (v1[0]*v2[0]+v1[1]*v2[1])/(n1*n2);
        cs = Math.max(-1, Math.min(1, cs));
        sum += Math.abs(Math.acos(cs)*180/Math.PI - ideal); cnt++;
      }
    }
  }
  m.ringAng = cnt ? sum/cnt : 0;
  return m;
}
function failReasons(m){
  const TH = { cross:0, bondMin:0.70, bondMax:2.60, minNB:0.40, labelGap:0.45, ringAngMean:8.0 };
  const r = [];
  if (!m.svgOK) r.push('SVG无键路径');
  if (m.cross > TH.cross) r.push('交叉' + m.cross);
  if (m.bondMin < TH.bondMin) r.push('短键' + m.bondMin.toFixed(2));
  if (m.bondMax > TH.bondMax) r.push('长键' + m.bondMax.toFixed(2));
  if (m.minNB < TH.minNB) r.push('原子过近' + m.minNB.toFixed(2));
  if (m.labelGap < TH.labelGap) r.push('标签压线' + m.labelGap.toFixed(2));
  if (m.ringAng > TH.ringAngMean) r.push('环角' + m.ringAng.toFixed(1) + '°');
  return r;
}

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
  const res = {};
  let n = 0, bad = 0;
  for (const sh of shards){
    const arr = JSON.parse(fs.readFileSync(path.join(DATA, 'products.' + sh + '.json'), 'utf8'));
    for (const it of arr){
      if (!it || !it.s) continue;
      if (only && !only.has(it.code)) continue;
      let svg = null;
      try { svg = molToSVG(it.s, 240, 190); } catch(e){ svg = null; }
      const blk = globalThis.__PRP_LASTBLK;
      n++;
      if (!svg || !blk){ res[it.code] = { sh, md5: 'ERR', svgOK: 0, why: ['渲染失败'] }; bad++; continue; }
      const m = measure(blk, svg);
      const why = failReasons(m);
      if (why.length) bad++;
      res[it.code] = { sh, md5: crypto.createHash('md5').update(svg).digest('hex'),
        cross: m.cross, bondMin: +m.bondMin.toFixed(3), bondMax: +m.bondMax.toFixed(3),
        minNB: +m.minNB.toFixed(3), labelGap: +m.labelGap.toFixed(3),
        ringAng: +m.ringAng.toFixed(2), svgOK: m.svgOK, why };
    }
  }
  fs.writeFileSync(OUT, JSON.stringify(res));
  console.log('导出 ' + n + ' 条, 不合格 ' + bad + ' -> ' + OUT);
  process.exit(0);
}).catch(e => { console.error('FATAL:', e && e.message); process.exit(2); });
