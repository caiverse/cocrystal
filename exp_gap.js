#!/usr/bin/env node
/* 实验: 对净空不合格分子做扩展动作搜索(三元环系组合 / 垂直平移 / 平移+旋转),
 * 判断是否存在「净空≥0.50 且 零交叉」的坐标。
 *   node exp_gap.js <shard> <code> [code...]
 */
'use strict';
const fs = require('fs'), path = require('path');
const SEARCH = path.join(__dirname, 'search'), DATA = path.join(SEARCH, 'data');
const sh = +process.argv[2], codes = process.argv.slice(3);

function parseBlk(blk){
  const L = blk.split('\n');
  const c = (L[3] || '').trim().split(/\s+/).map(Number);
  const nA = c[0] | 0, nB = c[1] | 0;
  const xy = [], symbols = [];
  for (let i = 0; i < nA; i++){
    const t = (L[4+i] || '').trim().split(/\s+/);
    xy.push([+t[0], +t[1]]); symbols.push(t[3] || '');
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
  const d = (a,b,c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);
  const d1 = d(p3,p4,p1), d2 = d(p3,p4,p2), d3 = d(p1,p2,p3), d4 = d(p1,p2,p4);
  return ((d1>0&&d2<0)||(d1<0&&d2>0)) && ((d3>0&&d4<0)||(d3<0&&d4>0));
}
function ptSegDist(p,a,b){
  const vx=b[0]-a[0], vy=b[1]-a[1], wx=p[0]-a[0], wy=p[1]-a[1];
  const c1=vx*wx+vy*wy; if(c1<=0) return Math.hypot(p[0]-a[0],p[1]-a[1]);
  const c2=vx*vx+vy*vy; if(c2<=c1) return Math.hypot(p[0]-b[0],p[1]-b[1]);
  const t=c1/c2; return Math.hypot(p[0]-(a[0]+t*vx),p[1]-(a[1]+t*vy));
}

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
window.addEventListener = () => {};
window.document = { getElementById: () => null, createElement: () => ({style:{}}), addEventListener: () => {} };
let src = fs.readFileSync(path.join(SEARCH, 'app.js'), 'utf8').replace(/'use strict';/, '');
src += '\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0, eval)(src);

const init = require(path.join(SEARCH, 'lib/rdkit/RDKit_minimal.js')).default;
init({ locateFile: f => path.join(SEARCH, 'lib/rdkit', f) }).then(mod => {
  globalThis.__setRDKit(mod); mod.prefer_coordgen(true);
  const arr = JSON.parse(fs.readFileSync(path.join(DATA, 'products.' + sh + '.json'), 'utf8'));
  const map = new Map(arr.filter(x => x && x.s).map(x => [x.code, x.s]));
  for (const code of codes){
    const smi = map.get(code);
    if (!smi){ console.log(code, 'NOT FOUND'); continue; }
    molToSVG(smi, 240, 190);
    const blk = globalThis.__PRP_LASTBLK;
    const P = parseBlk(blk);
    const { nA, bonds, symbols } = P;
    const xy = P.xy;
    const adj = Array.from({length:nA}, () => []);
    for (const [a,b] of bonds){ adj[a].push(b); adj[b].push(a); }
    const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
    const med = ds.slice().sort((x,y)=>x-y)[(ds.length/2)|0];
    const gapOf = q => {
      const bonded = new Set();
      for (const [a,b] of bonds){ bonded.add(a+'-'+b); bonded.add(b+'-'+a); }
      let worst = 9, wi = -1;
      for (let i = 0; i < nA; i++){
        const s = symbols[i];
        if (s === 'C' || s === 'H' || !s) continue;
        for (const [a,b] of bonds){
          if (a===i||b===i) continue;
          if (bonded.has(i+'-'+a) || bonded.has(i+'-'+b)) continue;
          const g = ptSegDist(q[i], q[a], q[b]) / med;
          if (g < worst){ worst = g; wi = i; }
        }
      }
      return { gap: worst, atom: wi };
    };
    const crossOf = q => {
      let c = 0;
      for (let i=0;i<bonds.length;i++) for (let j=i+1;j<bonds.length;j++){
        const [a,b] = bonds[i], [e,f] = bonds[j];
        if (a===e||a===f||b===e||b===f) continue;
        if (segCross(q[a],q[b],q[e],q[f])) c++;
      }
      return c;
    };
    const base = gapOf(xy);
    let sysList = [];
    try { sysList = _prpPendantSystems(adj, nA); } catch(e){ sysList = []; }
    const infos = sysList.map(s => {
      const piv = adj[s.ipso].find(a => !s.S.has(a));
      return { S: s.S, ipso: s.ipso, piv, ring: s.ring };
    }).filter(d => d.piv !== undefined);
    const rot = (q, atoms, centerIdx, deg, shift) => {
      const th = deg*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
      const px = q[centerIdx][0], py = q[centerIdx][1];
      for (const a of atoms){
        const vx = q[a][0]-px, vy = q[a][1]-py;
        q[a] = [px+ca*vx-sa*vy+(shift?shift[0]:0), py+sa*vx+ca*vy+(shift?shift[1]:0)];
      }
    };
    console.log(`\n=== ${code} === nA=${nA} 环系${infos.length} 净空${base.gap.toFixed(3)}(原子${base.atom} ${symbols[base.atom]}) 交叉${crossOf(xy)}`);
    console.log('  系统:', infos.map(d => ({ipso:d.ipso, piv:d.piv, n:d.S.size})).map(o=>`i${o.ipso}/p${o.piv}(${o.n})`).join(' '));

    const angles = [-90,-60,-45,-30,-20,-10,-5,5,10,20,30,45,60,90];
    /* 三元组合: 只取与冲突原子最近的 3 个系统, 每系统 28 档 → 28^3=21952 次, 可接受 */
    const sysRank = infos.map((d,i) => ({ i, dist: Math.min(...[...d.S].map(a => Math.hypot(xy[a][0]-xy[base.atom][0], xy[a][1]-xy[base.atom][1]))) }))
      .sort((x,y)=>x.dist-y.dist);
    const pick = sysRank.slice(0, Math.min(3, sysRank.length)).map(o=>o.i);
    const opts = [];
    for (const i of pick) for (const center of ['ipso','piv']) for (const deg of angles)
      opts.push({ i, center, deg });
    let best = null, tried = 0, gapOK = 0, crossOK = 0;
    const evalQ = (ops) => {
      const q = xy.map(p => [p[0], p[1]]);
      for (const o of ops) rot(q, infos[o.i].S, o.center === 'ipso' ? infos[o.i].ipso : infos[o.i].piv, o.deg, o.shift);
      tried++;
      const g = gapOf(q);
      if (g.gap < 0.50) return;
      gapOK++;
      const c = crossOf(q);
      if (c > 0) return;
      crossOK++;
      if (!best || g.gap > best.gap){ best = { gap: g.gap, ops, q }; }
    };
    /* 单/双/三 全上 */
    for (const a of opts) evalQ([a]);
    for (let i=0;i<opts.length;i++) for (let j=i+1;j<opts.length;j++){
      if (opts[i].i === opts[j].i) continue;
      evalQ([opts[i], opts[j]]);
    }
    for (let i=0;i<opts.length;i++) for (let j=i+1;j<opts.length;j++) for (let k=j+1;k<opts.length;k++){
      const s3 = new Set([opts[i].i, opts[j].i, opts[k].i]);
      if (s3.size < 3) continue;
      evalQ([opts[i], opts[j], opts[k]]);
    }
    console.log(`  尝试 ${tried} | 净空≥0.50: ${gapOK} | 且零交叉: ${crossOK} | 最佳 ${best ? best.gap.toFixed(3) : 'NONE'}`);
    if (best) console.log('   解:', best.ops.map(o=>`sys${o.i}@${o.center}${o.deg}°`).join(' + '));
  }
  process.exit(0);
}).catch(e => { console.error('FATAL:', e && e.stack); process.exit(2); });
