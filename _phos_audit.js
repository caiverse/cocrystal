/* 磷中心几何审计（2026-12-14 立, 起因: 用户圈出膦酸二乙酯"磷酸基角度好奇怪"）。
 *   全库含 P 记录 628,908 条(12 个库族), 逐条渲染成本太高 ⇒ 每类按 code 哈希取前 60 条,
 *   存成 _phos_cases.json (720 条), 这是固定的磷中心回归集。
 * 用法: node _phos_audit.js _phos_cases.json
 * 输出: _phos_audit.json —— 每分子每个 P 的配位数/是否在环内/键长/全部键角(升序)
 * 判读: 非环四配位 P 应是 90/90/90/90/180/180 十字; 环内四配位(DOPO) 应是 80/80/80/120/160/160。
 * 基线(2026-12-14 修渲染器前后, 样本 720):
 *   修前 最小角中位 60.0°, <60° 4.0%, 60~75° 52.9%, >=88° 18.2%
 *   修后 最小角中位 90.0°, <60° 0.4%, 60~75° 1.1%,  >=88° 79.6%
 * 配套: node render_gate.js --cases _phos_cases.json  (交叉/键长/非键/净空/环角, 0 不合格)
 */
const fs = require('fs'), path = require('path');
const ROOT = 'C:/Users/bc/crystal_bta';
globalThis.window = globalThis; globalThis.addEventListener = () => {}; window.addEventListener = () => {};
window.document = { getElementById: () => null, createElement: () => ({ style: {} }), addEventListener: () => {} };
let src = fs.readFileSync(path.join(ROOT, 'search/app.js'), 'utf8').replace(/'use strict';/, '');
src += '\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0, eval)(src);

const inp = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

function parseBlock(txt){
  if (!txt || typeof txt !== 'string') return null;
  const lines = txt.split(/\r?\n/);
  const counts = lines[3] || '';
  const na = parseInt(counts.slice(0,3), 10), nb = parseInt(counts.slice(3,6), 10);
  if (!isFinite(na) || !isFinite(nb)) return null;
  const atoms = [];
  for (let i = 0; i < na; i++){
    const L = lines[4 + i];
    atoms.push({ el: L.slice(31, 34).trim(), x: parseFloat(L.slice(0,10)), y: parseFloat(L.slice(10,20)) });
  }
  const bonds = [];
  for (let i = 0; i < nb; i++){
    const L = lines[4 + na + i];
    bonds.push({ a: parseInt(L.slice(0,3),10) - 1, b: parseInt(L.slice(3,6),10) - 1, t: parseInt(L.slice(6,9),10) });
  }
  return { atoms, bonds };
}

function inRing(blk, i){
  const nb = blk.atoms.map(() => []);
  blk.bonds.forEach(b => { nb[b.a].push(b.b); nb[b.b].push(b.a); });
  const ns = nb[i];
  for (let u = 0; u < ns.length; u++) for (let v = u + 1; v < ns.length; v++){
    const S = new Set([ns[u]]), st = [ns[u]];
    let hit = false;
    while (st.length){
      const x = st.pop();
      if (x === ns[v]){ hit = true; break; }
      for (const y of nb[x]){ if (y === i || S.has(y)) continue; S.add(y); st.push(y); }
    }
    if (hit) return true;
  }
  return false;
}
function metrics(blk){
  const out = [];
  const nb = blk.atoms.map(() => []);
  blk.bonds.forEach(b => { nb[b.a].push({ j: b.b, t: b.t }); nb[b.b].push({ j: b.a, t: b.t }); });
  blk.atoms.forEach((at, i) => {
    if (at.el !== 'P') return;
    const ns = nb[i];
    const lens = ns.map(n => Math.hypot(blk.atoms[n.j].x - at.x, blk.atoms[n.j].y - at.y));
    const angs = [];
    for (let a = 0; a < ns.length; a++) for (let b = a + 1; b < ns.length; b++){
      const v1 = { x: blk.atoms[ns[a].j].x - at.x, y: blk.atoms[ns[a].j].y - at.y };
      const v2 = { x: blk.atoms[ns[b].j].x - at.x, y: blk.atoms[ns[b].j].y - at.y };
      const d = (v1.x*v2.x + v1.y*v2.y) / (Math.hypot(v1.x,v1.y) * Math.hypot(v2.x,v2.y) || 1);
      angs.push({ pair: ns[a].j + '-' + ns[b].j, deg: +(Math.acos(Math.max(-1, Math.min(1, d))) * 180 / Math.PI).toFixed(1) });
    }
    angs.sort((p, q) => p.deg - q.deg);
    out.push({ pIndex: i, deg: ns.length, ring: inRing(blk, i), lens: lens.map(v => +v.toFixed(2)), angs });
  });
  return out;
}

const init = require(path.join(ROOT, 'search/lib/rdkit/RDKit_minimal.js')).default;
init({ locateFile: f => path.join(ROOT, 'search/lib/rdkit', f) }).then(mod => {
  globalThis.__setRDKit(mod);
  mod.prefer_coordgen(true);
  const res = [];
  for (const it of inp){
    let svg = null, err = null;
    try { svg = molToSVG(it.s, 300, 240); } catch (e) { err = e.message; }
    const blk = globalThis.__PRP_LASTBLK;
    const pm = blk ? metrics(parseBlock(blk)) : null;
    res.push({ code: it.code, n: it.n, s: it.s, ok: !!svg, err, p: pm });
  }
  fs.writeFileSync('_phos_audit.json', JSON.stringify(res, null, 1));
  const all = res.filter(r => r.p && r.p.length);
  console.log('渲染 ' + res.length + ' 条，含 P 中心 ' + all.length + ' 条');
  const worst = [];
  all.forEach(r => r.p.forEach(p => worst.push({ code: r.code, deg: p.deg, min: p.angs[0] ? p.angs[0].deg : null, angs: p.angs.map(a => a.deg), lens: p.lens })));
  worst.sort((a, b) => (a.min || 999) - (b.min || 999));
  console.log('最小角末 12:');
  worst.slice(0, 12).forEach(w => console.log('  ' + w.code + ' deg=' + w.deg + ' min=' + w.min + ' angs=' + JSON.stringify(w.angs) + ' lens=' + JSON.stringify(w.lens)));
});
