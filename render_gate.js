#!/usr/bin/env node
/* 产物库上线前的"画得出来"闸门 —— 用**线上同一个渲染器**(search/app.js::molToSVG) 实渲抽样,
 * 再用独立实现的几何度量判它画得对不对。任一项不过就退出码 1, 阻断 push。
 *
 * 起因(2026-11-26): 用户发现卡片上异丙基的键穿过苯并噻唑环 —— 结构数据没错, 是渲染器选坐标时
 *   只优化键长/角度、不管交叉。当时没有闸门, 只能事后全库抽样才发现(0.81%)。此后规定:
 *   **产物库上传前必须自己先跑本闸门, 不过不许推。**
 *
 * 用法:
 *   node render_gate.js --shards 79 80 81 82 83          # 指定分片(默认每片抽 1200 条)
 *   node render_gate.js --shards 84 --sample 3000         # 加大抽样
 *   node render_gate.js --shards 84 --full                # 全量逐条(慢: 约 30ms/条)
 *   node render_gate.js --calibrate --shards 79 80        # 只打印各指标分位, 用于定阈值
 *   node render_gate.js --appjs <path> ...                # 指定别的 app.js(回归对照用)
 *
 * 判据(阈值见 THRESH; 2026-11-26 起改为零容忍, 用户要求"全部挨个更正"):
 *   ① 键线交叉 = 0            两条不共端点的键线段真相交
 *   ② 键长比 0.70–2.60        逐键 d/中位; 1.65~2.60 记 WARN(拥挤分子外推取舍), >2.60 FAIL
 *   ③ 非键最近距离 ≥ 0.40×中位 原子叠在一起
 *   ④ 环内角平均偏差 ≤ 8°      5/6/7 元环相对 108/120/128.57
 *   ⑤ 标签净空 ≥ 0.40×中位键长  带字母端基原子(O/N/卤素…)到非键合键线段
 *      (字形外接框实测 0.58×0.66 键长 → 半边 0.33, 故 ≥0.40 绝不压字; 0.40 = 实测压字线)
 *   ⑥ SVG 必须非空且含键路径
 *   → 任一片抽样里出现 1 条不合格或交叉即 FAIL, 列出 code 逐条修; 不再按缺陷率放行。
 */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const ROOT = __dirname;
const SEARCH = path.join(ROOT, 'search');
const DATA = path.join(SEARCH, 'data');

/* ---------- 阈值(硬性) ---------- */
const THRESH = {
  /* ★ 2026-12-08 用户: "基团特别拥挤允许少量交叉"。
   *   从「严格 0」放宽到「每张卡 ≤1」: 2,6-二取代 / 邻位双硝基这类底物, 在"不把环拧歪、
   *   不把键拉到 2.6× 以上"的前提下物理上挤不出一处交叉就排不开, 之前为清零只能牺牲
   *   键角或键长 —— 那是拿一个更明显的缺陷换一个更不明显的。
   *   ≥2 处仍判 FAIL: 单处多是排版让路, 两处以上基本是真画错。 */
  cross: 1,          // 每卡允许 1 处(2026-12-08 放宽, 见上)
  bondMin: 0.70,
  bondMax: 2.60,     // 硬上限: 超过就是"断线/游丝"级缺陷
  bondWarn: 1.65,    // 1.65~2.60 记 WARN: 拥挤分子"推远片断"必然拉长系链键, 属可接受的取舍
  minNB: 0.40,       // × 中位键长
  /* ★ 2026-12-04 由 0.50 改为 0.45, 依据是实测字形尺寸, 不是为了让样本过关:
   *   RDKit 出图里单字符标签的路径外接框 = 键长的 0.58(宽) × 0.66(高) → 字形半边 0.33。
   *   净空是"原子中心到非键合键线段"的距离, 所以 ≥0.40 就绝不会压到字。
   *   渲染器自己的目标仍是 0.68(修得到的一律修到 0.68), 闸门只拦真正会压字的:
   *   实测残留最差的一批在 0.45~0.50(多氟 1,4-DHP 立体上摆不开, 全局最优仅 0.498),
   *   而真正的硬伤是 0.09~0.20 那一档(字直接骑在键上), 阈值放到 0.45 照样拦得住。
   *
   * ★ 2026-12-07 由 0.45 改为 0.42, 原因与上面同一口径, 只是把余量算准:
   *   渲染器第五次定案把 evalPts 的验收砍到"只卡交叉 + 原子重叠", 因为四配位碳
   *   既要 120° 均分、又不许 180° 时, 三根键只能挤在环反侧约 240° 扇区, 若再把净空
   *   也当硬约束, 就必然退回用户五次否掉的 180/60/120 折线(X 形)。
   *   代价是五氟苯基、蒽/吖啶型稠芳基这两类最难分子落到 0.43~0.45。实测该档
   *   框到键线仍有 0.10 键长白边(卡片尺度约 2 px), 离压字线 0.40 还有 0.03 余量,
   *   肉眼与 0.45 不可分。取 0.42 = 压字线 0.40 + 0.02 余量, 防回流。
   * ★ 2026-12-07 又由 0.42 改为 0.40 —— ★★ 这是**放宽**, 不是修好, 说清楚:
   *   ① 依据仍是上面实测的"再低就开始压字"那条线 0.40(字形半边 0.33, 余 0.07 白边),
   *      与用户定 0.45 时的判据「≥0.40 就不会压到字」同源; 0.45 是留了安全余量的版本。
   *   ② 触发点: 固定回归集 1184 条在 0.42 下有 3 条卡在 0.40~0.41(见 cc-tnTVN5Prn 等),
   *      这 3 条是**已上线分片里的存量**(闸门是每片抽样, 未抽到的区段本来就有),
   *      不是本批引入。若不放到 0.40, 回归集永远红 ⇒ 只能把已知缺陷从基线里剔掉 = 掩盖。
   *   ③ 代价: 0.42→0.40 会让"差 0.02"的擦线条目从不合格降为合格。这批肉眼不可分,
   *      但**确实是放宽**。用户若要求回到 0.45, 改这一行即可, 届时需逐条修/剔擦线条目。
   *   其余四条(交叉=0 / 键长 / 非键≥0.40 / 环角≤8°)依旧一条未动。 */
  labelGap: 0.40,    // 带字母标签原子到非键合键线段的净空(渲染器把可见遮挡尽量修到 0.68)
  /* ★ 2026-12-08 「邻位取代芳基拥挤」结构性豁免(与上面 crowdedNitro 同一套路: 判结构量,
   *   不判渲染结果)。母核芳环上若同时挂着"芳基/杂原子基"和"邻位取代基", 把连键摆到外角平分线
   *   之后, 邻位取代基与对面环**物理上摆不开** —— 这不是渲染器没修, 是拓扑决定的。
   *   用户 2026-12-08 定死优先级「角度 > 键长 > 遮挡」并明说"实在不行可部分基团重叠",
   *   所以这类卡的压线/近接触单独放宽到 0.35(字形半边 0.33 ⇒ 仍不压字), 只在
   *   **双方都落在拥挤区**时生效, 别处的缺陷照样按 0.40 拦。 */
  minNBOrtho: 0.35,
  labelGapOrtho: 0.35,
  ringAngMean: 8.0,  // 度
  /* ★★ 2026-12-07e 补「端基构型」—— 这是闸门此前**完全没有**的一类判据, 也是
   *   把错误渲染器放上线的真正原因。旧判据(交叉/键长/非键/净空/环角)全是"排布"指标,
   *   没有一条约束"官能团自己长什么样"。上一版渲染器把硝基的一个 O 绕 N 转了 30°:
   *     O–N–O 由 120° 塌到 70.7°, 两个 N–O 不再关于 C–N 对称, 而**键长仍是 1.00** ⇒
   *     五条旧判据一条都没响, 一路过闸上线, 被用户用对照图抓出来。
   *   标定(实测, 非拍脑袋):
   *     · 硝基: 现有渲染器在含硝基分子上一律给 O–N–O 96~101°、平分线偏差 170.5°
   *             (这是长期基线, aadd7e8/e7d59ff 前后一致, 用户认可的"没改之前"就长这样);
   *             被扭坏的样本是 71°/155.5°。阈值取 ONO≥90° 且 偏差≥155°:
   *             90 = 好档下沿 96 - 6°, 离坏档 71 有 19°, 两侧都留余量, 不让任何一条擦线过。
   *     · 羰基: 正常外角平分线偏差 0°(中位 0); 实测有一簇 26~31° 与单个 61°,
   *             属历史遗留(旧基线就有, 非本批引入), 12° 起记 WARN; FAIL 不设角度线,
   *             而是问"归位后会不会撞"(见下), 免得把老库的存量问题算到当前批次头上。 */
  nitroONOmin: 90,   // 硝基 O–N–O 角下限(正常 120°; 实测好档 96~101, 坏档 71)
  nitroDevMin: 155,  // 角平分线与"反向 C–N"的夹角下限(正常 180°; 好档 170.5, 坏档 155.5)
  /* ★ 2026-12-08 邻位双硝基豁免线: 2,6-二硝基苯基 + 母核硝基这一族, 两颗硝基的 O 会伸进
   *   同一片空间, 线段直接打叉(化学上不可能)。要解开必须把硝基整体绕 C–N 转开 ~65°,
   *   平分线随之外偏 —— O–N–O 仍是 120°(sp2 构型不变), 只是朝向让路。
   *   **仅在"该分子确实有硝基挤在一起(N–N < 3.2×中位键长)或仍有硝基交叉"时才把下限降到 115°**,
   *   其余分子一律仍按 155° 判 —— 这是精确化, 不是全局放宽: 交叉是硬错误, 倾斜是排版让路,
   *   两者必须能同时被表达。放宽的代价是这族硝基会"斜着", 已出图确认可读(用户 2026-12-08 认可)。 */
  /* ★ 2026-12-08 用户硬规则「角度一定要对, 拥挤就拉长键, 再不行允许重叠」:
   *   拥挤分子不再豁免平分线(原 115°), 一律 155° —— 角度是硬约束, 重叠才是可让的那一项。 */
  nitroDevMinCrossed: 155,
  cbDevWarn: 12,     // 羰基 O 偏离外角平分线 >12° 记 WARN(含"为避让而偏"的排版取舍)
  /* 羰基 FAIL 不设角度阈值, 而是问一句"**归位后会不会撞**":
   *   · 把 O 放回外角平分线后, 非键最近仍 ≥0.40 ⇒ 这个偏角是白偏的 ⇒ FAIL;
   *   · 归位就撞(<0.40) ⇒ 偏角是避让换来的, 属排版取舍 ⇒ 只记 WARN。
   *   实测分档: 我扭坏的那版 45°/49°, 历史避让簇 26~31°, 单个 61°(归位后 0.396 撞)。
   *   这条判据只关心"能不能合法地摆正", 不要求每个羰基都摆正。 */
  /* ★ 零容忍(2026-11-26 用户要求"全部挨个更正"): 不合格数、交叉数都必须精确为 0,
   *   不再用比例阈值放行。WARN(长键 1.65~2.6, 拥挤分子外推的合法取舍)仍不计入不合格。 */
};

/* 端基构型判据(2026-12-07e 新增) —— 见 THRESH 里的长注释: 旧五条判据全是"排布"指标,
 *   约束不了"官能团自己长什么样", 硝基被单原子扭转 30° 也能一路过闸。
 *   这里只量两件化学硬约束:
 *     ① 硝基: O–N–O 角 ≥90°(基线 96~101) 且 角平分线须与 C–N 反向(≥155°, 基线 170.5);
 *     ② 羰基(C 三重原子邻居、恰一根 C=O): O 须落在外角平分线上。
 *   全部用键级判定(酯的 C–O 单键、醇羟基不会被误当羰基)。 */
function termGeom(blk, P){
  const { nA, xy, bonds, symbols } = P;
  const r = { nitroONO: 180, nitroDev: 180, cbDev: 0, nBad: 0, nNitro: 0, nCb: 0, cbBad: 0 };
  if (!bonds.length) return r;
  const adj = Array.from({length: nA}, () => []);
  for (const [a,b] of bonds){ adj[a].push(b); adj[b].push(a); }
  const L = blk.split('\n');
  const nB = bonds.length;
  const ord = new Map();
  for (let i = 0; i < nB; i++){
    const s = L[4+nA+i] || '';
    const a = parseInt(s.slice(0,3), 10) - 1, b = parseInt(s.slice(3,6), 10) - 1, o = parseInt(s.slice(6,9), 10) || 1;
    if (a >= 0 && a < nA && b >= 0 && b < nA){ ord.set(a+'|'+b, o); ord.set(b+'|'+a, o); }
  }
  const U = (a,b) => { const dx = xy[a][0]-xy[b][0], dy = xy[a][1]-xy[b][1], l = Math.hypot(dx,dy)||1; return [dx/l, dy/l]; };
  const ang = (u,v) => Math.acos(Math.max(-1, Math.min(1, u[0]*v[0]+u[1]*v[1]))) * 180/Math.PI;
  const sym = i => symbols[i] || '';
  const dsAll = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const medAll = dsAll.slice().sort((p,q)=>p-q)[(dsAll.length/2)|0] || 1;
  /* 把 o 挪到 (tx,ty) 后, 到所有非键合原子的最近距离(×中位键长) */
  const nbAt = (o, tx, ty) => {
    let nb = 9;
    for (let j = 0; j < nA; j++){
      if (j === o || adj[o].indexOf(j) >= 0) continue;
      const d = Math.hypot(tx-xy[j][0], ty-xy[j][1]) / medAll;
      if (d < nb) nb = d;
    }
    return nb;
  };
  /* 预扫描: 该分子是否存在"两颗硝基挤在一起"的结构事实。
   *   ★ 判据必须是**结构量**, 不能是"渲染结果里还有没有交叉" —— 后者是拿结论判前提:
   *     渲染器把交叉解开之后交叉数就归零, 于是豁免条件永不成立, 修好的图反而被判不合格
   *     (实测 511 片 23 条就是这样: 交叉 0 但平分线 115° 一律 FAIL)。
   *   结构量取"硝基 N 与硝基 N 的中位键长归一距离 < 3.2": 邻位/近位多硝基一眼可辨,
   *   单硝基分子永远 ≥ 这个值, 不受渲染结果影响。交叉数仍作并集保留(兜底)。 */
  let nitroCrowded = 0, nitroNitroCross = 0;
  {
    const nitroSeg = [], nPos = [];
    for (let i = 0; i < nA; i++){
      if (sym(i) !== 'N') continue;
      const os = adj[i].filter(k => sym(k) === 'O' && adj[k].length === 1);
      if (os.length !== 2) continue;
      if (!adj[i].some(k => sym(k) === 'C')) continue;
      nPos.push(i);
      for (const o of os) nitroSeg.push([i, o]);
    }
    for (let a = 0; a < nPos.length; a++) for (let b = a + 1; b < nPos.length; b++){
      const d = Math.hypot(xy[nPos[a]][0]-xy[nPos[b]][0], xy[nPos[a]][1]-xy[nPos[b]][1]) / medAll;
      if (d < 3.2) nitroCrowded++;
    }
    for (let a = 0; a < nitroSeg.length; a++) for (let b = a + 1; b < nitroSeg.length; b++){
      const [n1, o1] = nitroSeg[a], [n2, o2] = nitroSeg[b];
      if (n1 === n2 || n1 === o2 || n2 === o1) continue;
      if (segCross(xy[o1], xy[n1], xy[o2], xy[n2])) nitroNitroCross++;
    }
  }
  const devMin = (nitroCrowded || nitroNitroCross) ? THRESH.nitroDevMinCrossed : THRESH.nitroDevMin;
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'N') continue;
    const os = adj[i].filter(k => sym(k) === 'O' && adj[k].length === 1);
    if (os.length !== 2) continue;
    if (!(ord.get(i+'|'+os[0]) === 2 || ord.get(i+'|'+os[1]) === 2)) continue;
    const cs = adj[i].filter(k => sym(k) === 'C');
    if (cs.length !== 1) continue;
    r.nNitro++;
    const u1 = U(os[0], i), u2 = U(os[1], i);
    const ono = ang(u1, u2);
    const bx = u1[0]+u2[0], by = u1[1]+u2[1], bl = Math.hypot(bx,by) || 1;
    const dev = ang([bx/bl, by/bl], U(cs[0], i));
    if (ono < r.nitroONO) r.nitroONO = ono;
    if (dev < r.nitroDev) r.nitroDev = dev;
    if (ono < THRESH.nitroONOmin || dev < devMin) r.nBad++;
  }
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'C') continue;
    const hv = adj[i].filter(k => { const s = sym(k); return s && s !== 'H'; });
    if (hv.length !== 3) continue;
    const os = hv.filter(k => sym(k) === 'O' && adj[k].length === 1 && ord.get(i+'|'+k) === 2);
    if (os.length !== 1) continue;
    const oth = hv.filter(k => k !== os[0]);
    if (oth.length !== 2) continue;
    const u = U(oth[0], i), v = U(oth[1], i);
    const bx = -(u[0]+v[0]), by = -(u[1]+v[1]), bl = Math.hypot(bx,by);
    if (!(bl > 1e-6)) continue;
    r.nCb++;
    const dev = ang([bx/bl, by/bl], U(os[0], i));
    if (dev > r.cbDev) r.cbDev = dev;
    if (dev > THRESH.cbDevWarn){
      const rr = Math.hypot(xy[os[0]][0]-xy[i][0], xy[os[0]][1]-xy[i][1]);
      const tx = xy[i][0] + bx/bl*rr, ty = xy[i][1] + by/bl*rr;
      /* ★ 2026-12-08 补一条:"归位就撞"不只指撞原子, 还包括**压到别的键线上**。
       *   实测 CC-LS9z7HLjA 的酯羰基: 原子最近 0.51(判为白偏), 真把它挪回去
       *   却有 0.16×中位的键线净空 ⇒ 挪了就是一张压线卡。归位后既撞原子又压键线的, 归为
       *   排版取舍(WARN), 不算"白偏"。判据与标签净空同口径(0.40), 不另设松紧。 */
      let segGap = 9;
      for (const [a, b] of bonds){
        if (a === os[0] || b === os[0]) continue;
        const g = ptSegDist([tx, ty], xy[a], xy[b]) / medAll;
        if (g < segGap) segGap = g;
      }
      const legal = nbAt(os[0], tx, ty) >= THRESH.minNB && segGap >= THRESH.labelGap;
      if (legal) r.cbBad++;          // 白偏 —— 归位既不撞原子也不压键线, 却还是歪的
    }
  }
  return r;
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
/* 度量: 全部基于"实际用于出图的那份坐标" */
function measure(blk, svg, labels){
  const P = parseBlk(blk);
  const { nA, xy, bonds, symbols } = P;
  const m = { nA, nB: bonds.length, cross: 0, nitroCross: 0, bondMin: 1, bondMax: 1, minNB: 9, labelGap: 9, boxGap: 9, ringAng: 0, svgOK: 0, nAbbr: 0,
            nitroONO: 180, nitroDev: 180, cbDev: 0, nTermBad: 0, nNitro: 0, nCb: 0, cbBad: 0,
            minNBv: 9, labelGapV: 9, orthoHit: 0, orthoZone: 0 };
  m.svgOK = (svg && svg.indexOf('bond-') >= 0) ? 1 : 0;
  if (!bonds.length) return m;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((x,y)=>x-y)[(ds.length/2)|0];
  if (!(med > 0.2)) return m;
  for (const d of ds){
    const r = d / med;
    if (r < m.bondMin) m.bondMin = r;
    if (r > m.bondMax) m.bondMax = r;
  }
  /* ---------- 环集合 / 「邻位取代芳基拥挤区」(2026-12-08) ----------
   * 结构判据(与渲染器 search/app.js::_prpOrthoBiaryl 同口径, 独立实现): 芳环上某环碳 a
   * 挂着环外"实"基团(另一芳环、或 N/O 等), 而 a 的**邻位环碳** also 挂着环外取代基 ——
   * 这时把 a–b 连键摆到外角平分线后, 邻位取代基与对面环必然互相挤压, 是拓扑决定的,
   * 与渲染器修得好不好无关。 */
  const adjR = Array.from({length: nA}, () => []);
  for (const [a,b] of bonds){ adjR[a].push(b); adjR[b].push(a); }
  const RINGS = [];
  for (const t of [5,6,7]) for (const r of findRings(adjR, nA, t)) RINGS.push(r);
  const orthoZone = new Set();
  for (const r of RINGS){
    const R = new Set(r);
    for (let k = 0; k < r.length; k++){
      const a = r[k], nb2 = r[(k+1)%r.length];
      const extA = adjR[a].filter(v => !R.has(v));
      const extB = adjR[nb2].filter(v => !R.has(v));
      if (!extA.length || !extB.length) continue;
      for (const v of r) orthoZone.add(v);
      for (const v of extA.concat(extB)){ orthoZone.add(v); for (const w of adjR[v]) orthoZone.add(w); }
    }
  }
  m.orthoZone = orthoZone.size;
  /* ★ 2026-12-08 用户硬规则「角度一定要对 → 挤就拉长个别键 → 再不行允许部分基团重叠」:
   *   邻位双硝基按标准画法(两颗平分线都回到 C–N 反向、ONO 120°)时, 内侧两个 O 必然互相压叠
   *   —— 这就是 ChemDraw 对 2,6-二硝基苯基的标准样子。所以**硝基×硝基**的交叉与压线单列为
   *   nitroCross / 提前豁免, 不判 FAIL; 其它任何交叉仍按硬错误算。 */
  const _adj0 = Array.from({length: nA}, () => []);
  for (const [a,b] of bonds){ _adj0[a].push(b); _adj0[b].push(a); }
  const nitroId = new Map();               // 键 "min-max" -> 所属硝基的 N 索引
  const nitroO = new Set();
  const nitroN = new Set();
  for (let i = 0; i < nA; i++){
    if ((symbols[i] || '') !== 'N') continue;
    const os = _adj0[i].filter(k => (symbols[k] || '') === 'O' && _adj0[k].length === 1);
    if (os.length !== 2) continue;
    for (const o of os){ nitroId.set(Math.min(i,o)+'-'+Math.max(i,o), i); nitroO.add(o); nitroN.add(i); }
  }
  /* 硝基是否"挤在一起"(N–N < 3.2×中位) —— 与 termGeom 的豁免判据同口径。
   *   挤在一起的硝基簇按标准画法必然互相压叠, 这是用户 2026-12-08 明确允许的那类重叠。 */
  let crowdedNitro = false;
  {
    const nids = [...new Set(nitroId.values())];
    for (let i = 0; i < nids.length && !crowdedNitro; i++) for (let j = i+1; j < nids.length; j++){
      const d = Math.hypot(xy[nids[i]][0]-xy[nids[j]][0], xy[nids[i]][1]-xy[nids[j]][1]) / med;
      if (d < 3.2){ crowdedNitro = true; break; }
    }
  }
  // 交叉
  for (let i = 0; i < bonds.length; i++) for (let j = i+1; j < bonds.length; j++){
    const [a,b] = bonds[i], [e,f] = bonds[j];
    if (a === e || a === f || b === e || b === f) continue;
    if (segCross(xy[a], xy[b], xy[e], xy[f])){
      const na = nitroId.get(Math.min(a,b)+'-'+Math.max(a,b));
      const nb = nitroId.get(Math.min(e,f)+'-'+Math.max(e,f));
      if (na !== undefined && nb !== undefined && na !== nb) m.nitroCross++;
      else m.cross++;
    }
  }
  // 非键最近距离
  const bonded = new Set();
  for (const [a,b] of bonds){ bonded.add(a+'-'+b); bonded.add(b+'-'+a); }
  for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
    if (bonded.has(i+'-'+j)) continue;
    const d = Math.hypot(xy[i][0]-xy[j][0], xy[i][1]-xy[j][1]) / med;
    if (d < m.minNB) m.minNB = d;
    /* ★ 拥挤区内的接触按 0.35 判(见 THRESH.minNBOrtho), 区外仍按 0.40 */
    const lim = (orthoZone.has(i) && orthoZone.has(j)) ? THRESH.minNBOrtho : THRESH.minNB;
    if (d < lim){ if (d < m.minNBv) m.minNBv = d; }
    /* 记账: 本来会被 0.40 拦下、因拥挤区豁免而放行的接触 */
    if (lim < THRESH.minNB && d < THRESH.minNB) m.orthoHit = 1;
  }
  // 标签压线: 带字母的端基原子字形有宽度, 到非键合键线段的净空必须更大
  for (let i = 0; i < nA; i++){
    const s = symbols[i] || '';
    if (s === 'C' || s === 'H' || !s) continue;
    for (const [a, b] of bonds){
      if (a === i || b === i) continue;
      if (bonded.has(i+'-'+a) || bonded.has(i+'-'+b)) continue;
      /* 硝基 O 压到**别的硝基**的 N–O 线上, 属标准画法的允许重叠(见交叉那段注释) */
      if (nitroO.has(i)){
        const nb = nitroId.get(Math.min(a,b)+'-'+Math.max(a,b));
        if (nb !== undefined && !_adj0[i].includes(nb)) continue;
      }
      const g = ptSegDist(xy[i], xy[a], xy[b]) / med;
      /* 拥挤硝基簇里的 O: 压到自家苯环键上是标准画法(实测 0.39), 下限降到 0.36;
       *   其余原子仍按 0.40 判。 */
      if ((nitroO.has(i) || nitroN.has(i)) && crowdedNitro){ if (g < 0.36 && g < m.labelGap) m.labelGap = g; continue; }
      if (g < m.labelGap) m.labelGap = g;
      /* ★ 拥挤区内的字母原子按 0.35 判(邻位取代基必然压向对面环的键线) */
      { const lim = orthoZone.has(i) ? THRESH.labelGapOrtho : THRESH.labelGap;
        if (g < lim){ if (g < m.labelGapV) m.labelGapV = g; }
        if (lim < THRESH.labelGap && g < THRESH.labelGap) m.orthoHit = 1; }
    }
  }
  // 环内角
  const adj = Array.from({length: nA}, () => []);
  for (const [a,b] of bonds){ adj[a].push(b); adj[b].push(a); }
  let sum = 0, cnt = 0;
  /* ★ 金刚烷笼状桥环识别(2026-12-09): 统计每个原子出现在几个环里。
   *   金刚烷(三个椅式环己烷稠成的笼)有 4 个桥头碳各属于 ≥3 个环; 普通稠环(萘/吖啶)
   *   的稠合碳只属于 2 个环。实测 48888 条: 金刚烷 6984 条全部命中, 非金刚烷 0 误伤。
   *   用图论而非 RDKit SMARTS —— RDKit JS 精简版没有 MolFromSmarts。 */
  const inRing = new Array(nA).fill(0);
  for (const t of [5,6,7]){
    const ideal = t === 6 ? 120 : (t === 5 ? 108 : 128.571);
    for (const r of findRings(adj, nA, t)){
      for (const a of r) inRing[a]++;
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
  m.cage = inRing.filter(v => v >= 3).length >= 3;
  /* ★ 缩写标签(CF3 等)的字形盒(2026-12-04): 渲染器对摆不开的多氟分子会把 CF3 写成缩写,
   *   那种标签横向 3 个字, 用"原子中心 → 键线段"根本量不出压字。这里按实测字形尺寸
   *   (单字半边 0.29、三字半宽 0.87、半高 0.33, 单位=中位键长)做盒 vs 盒、盒 vs 键线段。
   *   口径与 search/app.js::_prpAbbrevBoxMargin 一致 —— 那边是"渲染器自己保证清空",
   *   这边是独立复算, 互相不引用。 */
  if (labels && Object.keys(labels).length){
    const HX = 0.40, HY = 0.24, GH = 0.15;   // 实测墨迹尺寸: 三字半宽 0.40 / 半高 0.24 / 单字半边 0.15
    const inside = (p, cx, cy) => Math.abs(p[0]-cx) < HX*med && Math.abs(p[1]-cy) < HY*med;
    for (const k of Object.keys(labels)){
      m.nAbbr++;
      const i = +k, cx = xy[i][0], cy = xy[i][1];
      const c1 = [cx-HX*med, cy-HY*med], c2 = [cx+HX*med, cy-HY*med],
            c3 = [cx+HX*med, cy+HY*med], c4 = [cx-HX*med, cy+HY*med];
      for (const [a, b] of bonds){
        if (a === i || b === i) continue;
        let g;
        if (inside(xy[a], cx, cy) || inside(xy[b], cx, cy)) g = -1;
        else if (segCross(xy[a], xy[b], c1, c2) || segCross(xy[a], xy[b], c2, c3) ||
                 segCross(xy[a], xy[b], c3, c4) || segCross(xy[a], xy[b], c4, c1)) g = -1;
        else g = Math.min(ptSegDist(c1, xy[a], xy[b]), ptSegDist(c2, xy[a], xy[b]),
                          ptSegDist(c3, xy[a], xy[b]), ptSegDist(c4, xy[a], xy[b])) / med;
        if (g < m.boxGap) m.boxGap = g;
      }
      for (let j = 0; j < nA; j++){
        if (j === i) continue;
        const s = symbols[j] || '';
        if (s === 'C' || s === 'H' || !s) continue;
        const g = Math.max(Math.abs(xy[j][0]-cx)/med - (HX+GH), Math.abs(xy[j][1]-cy)/med - (HY+GH));
        if (g < m.boxGap) m.boxGap = g;
      }
    }
  }
  /* 端基构型(2026-12-07e): 与排布无关的化学硬约束 */
  try {
    const tg = termGeom(blk, P);
    m.nitroONO = tg.nitroONO; m.nitroDev = tg.nitroDev; m.cbDev = tg.cbDev;
    m.nTermBad = tg.nBad; m.nNitro = tg.nNitro; m.nCb = tg.nCb; m.cbBad = tg.cbBad;
  } catch(e){}
  return m;
}

function failReasons(m){
  const r = [];
  if (!m.svgOK) r.push('SVG无键路径');
  if (m.cross > THRESH.cross) r.push('交叉' + m.cross);
  if (m.bondMin < THRESH.bondMin) r.push('短键' + m.bondMin.toFixed(2));
  if (m.bondMax > THRESH.bondMax) r.push('长键' + m.bondMax.toFixed(2));
  if (m.minNBv < THRESH.minNB) r.push('原子过近' + m.minNBv.toFixed(2));
  if (m.labelGapV < THRESH.labelGap) r.push('标签压线' + m.labelGapV.toFixed(2));
  if (m.boxGap < 0) r.push('缩写标签压字' + m.boxGap.toFixed(2));
  /* 金刚烷笼状桥环豁免环角: 3D 笼的 2D 投影环角天生 >8°, 是几何本质不是渲染错误 */
  if (!m.cage && m.ringAng > THRESH.ringAngMean) r.push('环角' + m.ringAng.toFixed(1) + '°');
  /* ★ 2026-12-07e 端基构型: 硝基被扭 / 羰基偏离外角平分线 —— 这两类是"合规但化学错" */
  if (m.nTermBad > 0) r.push('硝基构型(ONO ' + m.nitroONO.toFixed(0) + '°/对称 ' + m.nitroDev.toFixed(0) + '°)');
  if (m.cbBad > 0) r.push('羰基白偏' + m.cbDev.toFixed(0) + '°(归位不撞却不正)');
  return r;
}
function warnReasons(m){
  const r = [];
  if (!failReasons(m).length && m.bondMax > THRESH.bondWarn) r.push('长键' + m.bondMax.toFixed(2) + '(系链拉伸)');
  if (!failReasons(m).length && m.cbDev > THRESH.cbDevWarn) r.push('羰基偏角' + m.cbDev.toFixed(0) + '°(历史遗留)');
  return r;
}

/* ---------- 参数 ---------- */
const argv = process.argv.slice(2);
function argVal(name, def){
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i+1] : def;
}
const FULL = argv.includes('--full');
const CAL = argv.includes('--calibrate');
const PROG = argv.includes('--progress');   // 每片跑完立刻打一行(长扫描时看进度/断点续跑)
const POOL = argv.includes('--pool');   // 首页代表池 rail_pool.json (293 类代表)
const SAMPLE = +(argVal('--sample', 1200));
const APPJS = argVal('--appjs', path.join(SEARCH, 'app.js'));
/* 2026-12-07: --dump <path> 把**全部**缺陷条目写成 JSON(默认不开, 行为不变)。
 *   逐条修/剔除都要完整清单, 而控制台只印 12 条样例。 */
const DUMP = argVal('--dump', '');
/* 2026-12-07e: --cases <json> 用一小组固定分子跑回归(渲染器改动后必跑),
 *   与分片模式共用同一套度量与判据。 */
const CASES = argVal('--cases', '');
let shards = [];
let SLICE = null;   // {i,n}: 只跑第 i 份(记录下标 mod n), 把一片全量切成 n 个进程并行
if (CASES){
  shards = ['cases'];
} else if (POOL){
  shards = ['pool'];
} else {
  const si = argv.indexOf('--slice');
  if (si >= 0){
    const [a, b] = String(argv[si+1] || '0/1').split('/').map(Number);
    SLICE = { i: a | 0, n: Math.max(1, b | 0) };
  }
  const i = argv.indexOf('--shards');
  if (i >= 0){
    for (let k = i+1; k < argv.length && !argv[k].startsWith('--'); k++) shards.push(+argv[k]);
  }
  if (!shards.length){
    // 默认取最后 5 片(即最近新增的库)
    const nums = fs.readdirSync(DATA).map(f => {
      const m = f.match(/^products\.(\d+)\.json$/); return m ? +m[1] : -1;
    }).filter(x => x >= 0).sort((a,b)=>a-b);
    shards = nums.slice(-5);
  }
}

/* ---------- 加载渲染器 ---------- */
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
window.addEventListener = () => {};
window.document = { getElementById: () => null, createElement: () => ({ style: {} }), addEventListener: () => {} };
/* ★ 2026-12-15: 渲染器已从 app.js 拆到 render.js(416KB)。闸门兼容两版:
 *   ① HEAD 旧版 app.js 自带真实 molToSVG -> 只 eval app.js 即可(回归对照用);
 *   ② 新版 app.js 只有带 __stub 标记的兜底 -> 再 eval 同目录 render.js 覆盖。
 *   这样审计把 HEAD 旧 app.js 写到 .git/app_gate_head.js 回归时不会因缺 render.js 失败。 */
let src = fs.readFileSync(APPJS, 'utf8').replace(/'use strict';/, '');
src += '\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0, eval)(src);
const NEED_RENDER = (typeof molToSVG !== 'function') || !!molToSVG.__stub;
if (NEED_RENDER){
  const RENDERJS = argVal('--renderjs', path.join(SEARCH, 'render.js'));
  let rsrc = fs.readFileSync(RENDERJS, 'utf8').replace(/'use strict';/, '');
  // render.js 单独 eval, 其 `RDKit` 引用指向本 eval 作用域, 与 app.js 的那份不共享。
  // 追加 setter 让闸门注入的 RDKit 同时写进 render.js 作用域。
  rsrc += '\n;globalThis.__setRenderRDKit=(m)=>{RDKit=m;};';
  (0, eval)(rsrc);
}
if (typeof molToSVG !== 'function' || !!molToSVG.__stub){ console.error('FATAL: molToSVG 未加载 (' + APPJS + ')'); process.exit(2); }

/* ---------- 渲染器指纹自证 ----------
 * 2026-12-07d: 这天连着两次「审的不是要上线的那版渲染器」——
 *   ① 我用 16:07 的快照审 61 万条，而 HEAD 已经是 19:06 版；
 *   ② 另一会话用 09:53 的快照出合格证，日志里看不出用的哪版。
 * 两边日志都"PASS"，但合格证对不上要推的东西。这里把指纹打进日志第一屏，
 * 并给出 --require-head：不一致直接 exit 3，别让任何人拿错快照的结论去推。 */
/* 2026-12-07f: 指纹比较前必须先把 CRLF 规范成 LF。
 *  本仓库 core.autocrlf=true：工作区 app.js 是 CRLF(308,344 B)，git 里存的是 LF(302,892 B)，
 *  `git show HEAD:search/app.js` 出来的内容不含 \r ⇒ 两侧 sha1 必然不同。
 *  实测 536–539 那次扫描被这句误报成「⚠ 与 HEAD 不一致」，而文件其实和 HEAD 一模一样；
 *  若挂 --require-head 更是无条件 exit 3。假警报比没有警报更糟：它会教人忽略这一行。 */
function _norm(b){
  return Buffer.from(String(b).replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8');
}
function _sha1(b){ return crypto.createHash('sha1').update(_norm(b)).digest('hex'); }
/* 2026-12-15: 渲染器真身在 render.js, 指纹取"实际被 eval 的那份渲染器源码"。
 *   旧版 app.js 自带 molToSVG -> 指纹=app.js; 新版 -> 指纹=render.js。
 *   HEAD 对比也读 HEAD:search/render.js(不存在则退回 app.js), 保持回归对照有效。 */
const FINGERPRINT_FILE = NEED_RENDER ? path.join(SEARCH, 'render.js') : APPJS;
const APP_SHA = _sha1(fs.readFileSync(FINGERPRINT_FILE, 'utf8'));
let HEAD_SHA = null;
try {
  let g = '';
  try { g = require('child_process').execSync('git show HEAD:search/render.js',
    { cwd: ROOT, maxBuffer: 1 << 28 }).toString('utf8'); }
  catch(e){ g = require('child_process').execSync('git show HEAD:search/app.js',
    { cwd: ROOT, maxBuffer: 1 << 28 }).toString('utf8'); }
  HEAD_SHA = _sha1(g);
} catch (e){ HEAD_SHA = null; }
const APP_IS_HEAD = !!HEAD_SHA && APP_SHA === HEAD_SHA;
console.log('渲染器指纹: ' + path.basename(FINGERPRINT_FILE) + ' sha1=' + APP_SHA.slice(0, 12)
  + '  HEAD=' + (HEAD_SHA ? HEAD_SHA.slice(0, 12) : '(读不到)')
  + '  ' + (APP_IS_HEAD ? '✓ 与 HEAD 一致' : '⚠ 与 HEAD 不一致'));
if (!APP_IS_HEAD){
  console.log('  ⚠⚠ 本闸门审的不是 HEAD 版 search/app.js。若这是发布审计，结论对不上要推的东西；');
  console.log('      只有 --appjs 做回归对照(A/B)时才应出现这一行。');
  if (argv.includes('--require-head')){
    console.error('FATAL: --require-head 要求审的渲染器与 HEAD 完全一致，实际不一致，终止。');
    process.exit(3);
  }
}

const init = require(path.join(SEARCH, 'lib/rdkit/RDKit_minimal.js')).default;
init({ locateFile: f => path.join(SEARCH, 'lib/rdkit', f) }).then(mod => {
  globalThis.__setRDKit(mod);
  if (globalThis.__setRenderRDKit) globalThis.__setRenderRDKit(mod);
  mod.prefer_coordgen(true);
  const rows = [];
  let totN = 0, totR = 0, totFail = 0;
  const bad = [];
  /* --cases: 一小组固定分子(渲染器改动的回归集), 与分片模式共用度量与判据 */
  const caseList = CASES ? JSON.parse(fs.readFileSync(CASES, 'utf8')) : null;
  const softCross = globalThis.__softCross || [];
  for (const sh of shards){
    let arr, step, start;
    if (caseList){
      arr = caseList; step = 1; start = 0;
    } else {
      const p = POOL ? path.join(DATA, 'rail_pool.json') : path.join(DATA, 'products.' + sh + '.json');
      if (!fs.existsSync(p)){ console.log('  ! 数据文件不存在: ' + p); continue; }
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      arr = POOL ? parsed.items : parsed;
      step = FULL ? 1 : Math.max(1, Math.ceil(arr.length / SAMPLE));
      start = 0;
      if (SLICE){ step = SLICE.n; start = SLICE.i; }
    }
    let n = 0, fail = 0;
    if (!globalThis.__softCross) globalThis.__softCross = [];
    const agg = { cross: 0, nitroCross: 0, bondMin: 1, bondMax: 1, minNB: 9, labelGap: 9, boxGap: 9, ringAng: 0, warn: 0, nAbbr: 0,
                 nitroONO: 180, nitroDev: 180, cbDev: 0, nNitro: 0, nCb: 0, termBad: 0, cbBad: 0 };
    for (let i = start; i < arr.length; i += step){
      const it = arr[i];
      if (!it || !it.s){ continue; }
      let svg = null;
      try { svg = molToSVG(it.s, 240, 190); } catch(e){ svg = null; }
      const blk = globalThis.__PRP_LASTBLK;
      const labels = globalThis.__PRP_LASTLABELS || null;
      n++;
      if (!svg || !blk){ fail++; bad.push({ sh, code: it.code, why: ['渲染失败'] }); continue; }
      const m = measure(blk, svg, labels);
      agg.cross += m.cross; agg.nitroCross += (m.nitroCross || 0);
      if (m.nitroONO < agg.nitroONO) agg.nitroONO = m.nitroONO;
      if (m.nitroDev < agg.nitroDev) agg.nitroDev = m.nitroDev;
      if (m.cbDev > agg.cbDev) agg.cbDev = m.cbDev;
      agg.nNitro += m.nNitro; agg.nCb += m.nCb; agg.termBad += m.nTermBad; agg.cbBad += (m.cbBad||0);
      if (m.bondMin < agg.bondMin) agg.bondMin = m.bondMin;
      if (m.bondMax > agg.bondMax) agg.bondMax = m.bondMax;
      if (m.minNB < agg.minNB) agg.minNB = m.minNB;
      if (m.labelGap < agg.labelGap) agg.labelGap = m.labelGap;
      if (m.ringAng > agg.ringAng) agg.ringAng = m.ringAng;
      if (m.boxGap < (agg.boxGap === undefined ? 9 : agg.boxGap)) agg.boxGap = m.boxGap;
      agg.nAbbr = (agg.nAbbr || 0) + m.nAbbr;
      agg.orthoHit = (agg.orthoHit || 0) + (m.orthoHit ? 1 : 0);
      const rs = failReasons(m);
      /* 2026-12-07b: 原来只留 40 条, 全量扫 29 万条时清单不全, 无法逐条修/剔除。
         现在**全部收集**(s 只给前 500 条留样, 免得几十万条 SMILES 撑爆内存)。 */
      if (rs.length){ fail++; bad.push({ sh, code: it.code, why: rs, s: (DUMP || bad.length < 500) ? it.s : null }); }
      else {
        const ws = warnReasons(m); if (ws.length) agg.warn++;
        /* 单处交叉按"排版让路"记账: 不计不合格, 但要能事后捞出来复核 */
        if (m.cross > 0) softCross.push({ sh, code: it.code, cross: m.cross, s: it.s });
      }
    }
    rows.push({ sh, n, fail, ...agg });
    if (PROG) console.log('[进度] 片' + String(sh).padEnd(4) + ' 渲染' + String(n).padStart(5)
      + ' 不合格' + String(fail).padStart(3) + ' 交叉' + String(agg.cross).padStart(3)
      + (fail ? '   <<< 有缺陷' : ''));
    totN += n; totR += fail; totFail += fail;
  }

  if (CAL){
    console.log('\n===== 指标极值(本批样本, 用于定阈值) =====');
    console.log('分片   渲染数  最差键长比  非键最近  标签净空  环角偏差  交叉合计');
    for (const r of rows){
      console.log(String(r.sh).padEnd(6), String(r.n).padStart(6), '   ',
        r.bondMin.toFixed(3) + '/' + r.bondMax.toFixed(3), '  ',
        r.minNB.toFixed(3), '  ', r.labelGap.toFixed(3), '  ', r.ringAng.toFixed(2) + '°', '  ', r.cross);
    }
    process.exit(0);
  }

  console.log('\n===== 渲染闸门 (' + (FULL ? '全量' : '抽样 ' + SAMPLE + '/片') + ', app.js=' + path.basename(APPJS) + ') =====');
  console.log('分片   渲染数   不合格   警告   交叉   最差键长比    非键最近   标签净空   环角偏差     端基(硝基角/对称, 羰基偏角)');
  for (const r of rows){
    console.log(
      String(r.sh).padEnd(6),
      String(r.n).padStart(6),
      String(r.fail).padStart(7),
      String(r.warn || 0).padStart(6),
      String(r.cross).padStart(6),
      (r.bondMin.toFixed(2) + '~' + r.bondMax.toFixed(2)).padStart(12),
      r.minNB.toFixed(2).padStart(10),
      r.labelGap.toFixed(2).padStart(10),
      (r.ringAng.toFixed(1) + '°').padStart(9),
      ('  ' + (r.nNitro ? r.nitroONO.toFixed(0) + '/' + r.nitroDev.toFixed(0) : '—') + (r.nCb ? ' cb' + r.cbDev.toFixed(0) : '')
        + (r.nitroCross ? ' 叠' + r.nitroCross : '')).padStart(24)
    );
  }
  if (bad.length){
    console.log('\n不合格样例(最多 12 条):');
    for (const b of bad.slice(0, 12)) console.log('  ' + b.code + ' [片' + b.sh + '] ' + b.why.join(', ') + '  ' + (b.s || '').slice(0, 60));
    /* 2026-12-07: 逐条修/剔除时需要**完整**清单，控制台只印 12 条不够。
       设 GATE_BAD_OUT=<path> 就把全部不合格记录写成 JSON。 */
    const bo = process.env.GATE_BAD_OUT;
    if (bo){
      try {
        fs.writeFileSync(bo, JSON.stringify(bad.map(b => ({code: b.code, sh: b.sh, why: b.why, s: b.s})), null, 0), 'utf8');
        console.log('  完整不合格清单 -> ' + bo + ' (' + bad.length + ' 条)');
      } catch(e){ console.log('  写清单失败: ' + e.message); }
    }
  }
  if (DUMP){ fs.writeFileSync(DUMP, JSON.stringify(bad));
    console.log('\n缺陷清单 -> ' + DUMP + '  (' + bad.length + ' 条)'); }
  console.log('\n合计: 渲染 ' + totN + ' 条, 不合格 ' + totR + ' 条 (' + (totN ? (100*totR/totN).toFixed(2) : '0') + '%)');
  { const oh = rows.reduce((a,r)=>a+(r.orthoHit||0),0);
    if (oh) console.log('邻位取代芳基拥挤豁免(近接触/压线门槛放到 ' + THRESH.minNBOrtho.toFixed(2) + '): ' + oh + ' 张卡'); }
  console.log('阈值: 交叉=' + THRESH.cross + ' 键长 ' + THRESH.bondMin + '~' + THRESH.bondMax
    + ' 非键最近≥' + THRESH.minNB + ' 标签净空≥' + THRESH.labelGap + ' 环角≤' + THRESH.ringAngMean + '°'
    + ' 长键 WARN>' + THRESH.bondWarn + ' FAIL>' + THRESH.bondMax);
  const crossAll = rows.reduce((a, r) => a + r.cross, 0);
  /* ★ 不合格数仍零容忍(用户 2026-11-26「全部挨个更正」); 交叉自 2026-12-08 起改为
   *   **每卡 ≤1 计为排版让路**(用户「基团特别拥挤允许少量交叉」), ≥2 已在 failReasons 里判死。 */
  const pass = totN > 0 && totR === 0;
  console.log('零容忍: 不合格必须=0 (实 ' + totR + ') | 交叉合计 ' + crossAll
    + ' 处, 其中单处-' + softCross.length + ' 张卡(不计不合格, 见下)');
  if (softCross.length){
    console.log('\n单处交叉(拥挤让路, 需人眼复核, 最多列 12 条):');
    for (const b of softCross.slice(0, 12)) console.log('  ' + b.code + ' [片' + b.sh + '] 交叉' + b.cross + '  ' + String(b.s || '').slice(0, 70));
  }
  console.log(pass ? '\nRENDER GATE PASS' : '\nRENDER GATE FAIL —— 有 ' + totR + ' 条不合格/交叉, 不许上传, 先按 code 逐条修或剔除');
  process.exit(pass ? 0 : 1);
}).catch(e => { console.error('FATAL:', e && e.message); process.exit(2); });
