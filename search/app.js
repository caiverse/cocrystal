/* 产物库检索站 — 前端逻辑
 * 数据: data/products.json (聚合后的统一 schema, 短键名)
 * 结构式: RDKit WASM 本地渲染
 */
'use strict';

let DATA = [];           // 定长稀疏数组: 下标 = 全库序号(与指纹库下标严格一致), 未加载分片为 undefined
let BLOBS = [];          // 每条记录的检索文本(小写), 与 DATA 同下标
let FILTERED = [];       // 当前结果在 DATA 中的下标(经排序后的显示顺序)
let MATCHED = [];        // 当前命中的下标(库顺序, 未经排序)
let PER_PAGE = 24;
let page = 0;
let RDKit = null;
let LIBRARY_ORDER = [];  // 产物库默认展示顺序(来自 stats.json), 供默认排序分组用
let ATOM_CNT = [];       // [结构检索] 每条记录的重原子数(来自分子式, 不含 H), 用于子结构/精确预筛
window.SIM_MAP = {};     // [结构检索] 记录 id -> 相似度(0..1), 仅相似度模式

/* ---------- 分片懒加载状态 ---------- */
let MANIFEST = null;              // products.manifest.json
let CATMAP = null;                // category_shards.json (类别 -> 分片名)
let STATS_GLOBAL = null;          // stats.json
let LOADED_SHARDS = new Set();    // 已加载分片名
let TOTAL_COUNT = 0;
let SHARD_LOADING = null;         // 正在进行的全量/批量加载 Promise(合并并发请求)
let CURRENT_SCOPE = '';           // 当前数据范围: ''=全库, 否则=类别名
window.ensureAllLoaded = null;    // 供 structsearch.js 在结构检索前调用

/* ---------- 首屏预览(2026-12-06) ----------
 * 默认库分片 22MB/3 万条, 只为首屏 24 张卡片却要整片下载+整片 parse, 国内直连实测 >75s 未下完。
 * 改成: 先拉 data/preview/<分片>.pv.json(前 2000 条完整记录, ~1.4MB) 立刻出内容,
 * 完整分片在后台静默加载, 到齐后无缝替换并自动重搜一次。
 * ★ 预览片绝不进 LOADED_SHARDS —— 它不是"已加载完整分片", 否则选库校验/条数对账全错。 */
let PREVIEW_MANIFEST = null;      // data/preview/manifest.json
let PREVIEW_LOADED = {};          // 分片名 -> 预览已装条数
let INFLIGHT_SHARDS = new Set();  // 后台正在加载的分片名(用户要求精确结果时需等待)
let FULL_READY = null;            // 首屏完整分片加载 Promise
let FULL_PROGRESS = null;         // {name,got,total,done,all,retry} 后台下载进度

const EXTRA_LABEL = {
  avail: '市售/文献', alkyl: '推荐烷化剂', ether_class: '类别', r_group: '烷氧基 R',
  derive_dir: '衍生化方向', note: '备注', tpsa: 'TPSA', hbd: 'HBD', hba: 'HBA',
  ccdc_raw: 'CCDC号', ccdc_doi: 'CCDC DOI', ref: '文献', inchikey: 'InChIKey',
  pubchem_cid: 'PubChem CID', sub_type: '取代基类型', product_type: '产物类型',
  iupac: 'IUPAC', price: '单价(元/g)'
};

function escapeHTML(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]
  ));
}
// 分子式: 正体显示, 数字转下标 (C14H11NO2 -> C<sub>14</sub>H<sub>11</sub>NO<sub>2</sub>)
function fmtFormula(s){
  if (s == null) return '';
  return escapeHTML(s).replace(/(\d+)/g, '<sub>$1</sub>');
}
function debounce(fn, ms){
  let t; return function(){ clearTimeout(t); t = setTimeout(fn, ms); };
}

/* ---------- RDKit 初始化 ---------- */
async function initRDKit(){
  if (typeof initRDKitModule !== 'function'){
    console.warn('RDKit 脚本未加载');
    return;
  }
  try{
    RDKit = await initRDKitModule({ locateFile: (f) => 'lib/rdkit/' + f });
    RDKit.prefer_coordgen(true);   // 强制使用新版坐标生成器: 与首页侧栏结构图同一画法(取向规范、自适应居中、大小一致)
    console.log('RDKit 就绪');
    if (DATA.length) render();   // 数据已就绪则重绘当前页结构式
  }catch(e){
    console.warn('RDKit 初始化失败:', e);
    RDKit = null;
  }
}

/* ---------- 悬挂(末端)环"系链两侧夹角 = 90°+180°/n"(苯环即 120°/120°)规范化 ----------
 * 用户要求: 悬挂苯环系链左右两个角度必须是 120°。coordgen 有两类偏差, 分两道工序处理:
 * [工序一·重投影] 内部不规则(被压扁/拉伸)的环 —— 刚体旋转改变不了环顶点相对几何, 修不了;
 *   故在 SVG 上直接改写坐标, 把环重投影为正 n 边形(系链为对称轴, ipso 原位不动, 环心在系链反侧):
 *   两侧夹角精确 = 90°+180°/n。逐原子平移 Δ(环原子=新顶点-旧位置), 取代基随挂靠环原子整体平移;
 *   环内键(含双键内侧线)按(旧a,旧b)->(新a,新b)相似变换重写 d, 标签字形与其余片断键按 Δ 平移,
 *   无 class 小黑点三角按质心就近随 Δ 平移。安全阀: 已达标(误差<2°)不动; Δ>2.2 键长或新顶点
 *   距母核原子<0.55 键长则放弃(留待工序二); 防镜像(shoelace 方向核验)。
 * [工序二·刚体旋转] 内部已规则但取向偏离径向的环 —— 包 <g transform="rotate"> 绕 ipso 旋转到
 *   "系链沿环心->ipso 径向"。关键(2026-11-05): 锚点方向用键线方向(_prpBondDir)而非锚点估计坐标 ——
 *   RDKit 给 N/O 标签留位会把键线截短, 截短端点反推的锚点位置内缩 15~22px, 使方向偏差约 20°,
 *   曾把本已外向的环额外旋转 20° 造成 142°/98° 歪斜("与N相连的苯环两个角度不是120°");
 *   键线截短沿键轴故方向精确, 配合精确环原子位置即得 120°/120°。旋转时小黑点三角随质心归属一并转。
 * 环检测: "真正悬挂的末端环"(单连接点、不与它环融合、去环后其余连通、取代基≤12 原子)会被处理;
 *   取代基里再含悬挂环(苄氧基/苯硫基苯基等联芳基)由"嵌套作业"处理: 元素归最内层、rotate 组嵌套复合。 */
function _prpParseV2000(blk){ const L=blk.split('\n'); const c=L[3].trim().split(/\s+/).map(Number); const nA=c[0],nB=c[1]; return {nAtoms:nA,nBonds:nB,atomLines:L.slice(4,4+nA),bondLines:L.slice(4+nA,4+nA+nB)}; }
/* 端基键长度修正(**双向**): 过短拉到中位, 过长压回中位(只动度=1 的原子, 只沿原键方向)。
 * 起因(2026-11-05 用户: "C=O 双键一个被画成特别长, 一个被画成那么短"):
 *   坐标生成器偶发把某个**端基键**压到 0.8 Å(中位 1.5) 或拉到 2.5 倍, 画出来就是半截/一长条。
 * 抽样 300 分子统计: 短键(<0.72×中位) 165 条 **全是端基**; 过长键在 coordgen 坐标里 120 条则**全是非端基**
 *   (那是布局问题, 靠"逐分子选坐标"解决, 见 _prpPickBlk), 端基过长只是零星, 这里一并处理。
 * 端基只连一个原子, 沿原方向移动**不会移动其它任何原子、不改变任何键角**。 */
function _prpLengthenTerminalBonds(blk){
  const L = blk.split('\n');
  const c = (L[3]||'').trim().split(/\s+/).map(Number);
  const nA = c[0]|0, nB = c[1]|0;
  if (!(nA > 1 && nB > 0)) return blk;
  const xy = [];
  for (let i = 0; i < nA; i++){
    const t = (L[4+i]||'').trim().split(/\s+/);
    const x = +t[0], y = +t[1];
    if (!isFinite(x) || !isFinite(y)) return blk;
    xy.push([x, y]);
  }
  const nb = Array.from({length: nA}, () => []);
  const bIdx = new Int32Array(nA).fill(-1);   // 端基原子 -> 它那根键的序号(用于取键级)
  const ds = [];
  for (let i = 0; i < nB; i++){
    const s = L[4+nA+i] || '';
    const a = parseInt(s.slice(0,3), 10) - 1, b = parseInt(s.slice(3,6), 10) - 1;
    if (!(a >= 0 && a < nA && b >= 0 && b < nA) || a === b) continue;
    nb[a].push(b); nb[b].push(a);
    bIdx[a] = i; bIdx[b] = i;
    ds.push(Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  }
  if (ds.length < 2) return blk;
  ds.sort((p, q) => p - q);
  const med = ds[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const LO = 0.85 * med, HI = 1.25 * med;    // 正常区间; 越界才修正
  const CLR = 0.50 * med;                    // 允许的最近非键合间隙
  const clearOf = (p, k) => {
    let m = 1e9;
    for (let q = 0; q < nA; q++){
      if (q === k) continue;
      const d = Math.hypot(xy[q][0]-p[0], xy[q][1]-p[1]);
      if (d < m) m = d;
    }
    return m;
  };
  let fixed = 0;
  for (let k = 0; k < nA; k++){
    if (nb[k].length !== 1) continue;                    // 只处理端基(度=1)
    const j = nb[k][0];
    const dx = xy[k][0]-xy[j][0], dy = xy[k][1]-xy[j][1];
    const d = Math.hypot(dx, dy);
    if (d < 1e-6 || (d >= LO && d <= HI)) continue;
    const cur = clearOf(xy[k], k);
    const f = med / d;
    const THR_HI = Math.min(cur, CLR);                       // 首选: 不比现在更挤, 且不低于半键长
    const THR_LO = Math.max(0.45 * med, 0.85 * cur);         // 次选: 允许略挤, 但不得跌破 0.45 键长
    /* 转向搜空位的三步:
     *   ① 原方向延长; ② 绕母原子小角度偏转(偏角由小到大, 优先小偏角);
     *   ③ 上面都不行就来全周细扫(3° 一格), 取最空的方向。
     * 单键端基(C/F/Cl/Br 这类可自由旋转的)才允许大角度; 双键端基(=O 之类)只在 ±30° 内偏,
     *   否则羰基会被摆到环的另一侧, 看着别扭(化学上没错, 但不像人画的)。 */
    const isMulti = (parseInt((L[4+nA+bIdx[k]]||'').slice(6,9), 10) || 1) > 1;
    const MAX_DEG = isMulti ? 30 : 180;
    let np = null, bestLoose = null, bestClr = -1;
    const tryAt = (pt) => {
      const cl = clearOf(pt, k);
      if (cl >= THR_HI) { np = pt; return true; }
      if (cl >= THR_LO && cl > bestClr){ bestClr = cl; bestLoose = pt; }
      return false;
    };
    {
      const base = Math.atan2(dy, dx);
      tryAt([xy[j][0] + dx * f, xy[j][1] + dy * f]);   // ① 原方向延长/压回
      if (!np){
        for (const deg of [6, 12, 18, 24, 30, 36, 45, 60]){
          if (deg > MAX_DEG) break;
          for (const sgn of [1, -1]){
            if (tryAt([xy[j][0] + med*Math.cos(base+sgn*deg*Math.PI/180),
                       xy[j][1] + med*Math.sin(base+sgn*deg*Math.PI/180)])) break;
          }
          if (np) break;
        }
      }
      if (!np && MAX_DEG > 60){                       // ③ 全周细扫
        for (let a = 0; a < 360; a += 3){
          if (tryAt([xy[j][0] + med*Math.cos(a*Math.PI/180), xy[j][1] + med*Math.sin(a*Math.PI/180)])) break;
        }
      }
      if (!np) np = bestLoose;
      if (!np){                                       // 最后退到"只改一半"(距离上仍改善)
        const f2 = 1 + 0.5 * (f - 1);
        tryAt([xy[j][0] + dx * f2, xy[j][1] + dy * f2]);
        if (!np) np = bestLoose;
      }
    }
    if (!np) continue;
    xy[k][0] = np[0]; xy[k][1] = np[1];
    L[4+k] = xy[k][0].toFixed(4).padStart(10) + xy[k][1].toFixed(4).padStart(10) + (L[4+k]||'').slice(20);
    fixed++;
  }
  if (fixed && globalThis.__PRP_DBG) console.log('[prp] terminal bonds fixed:', fixed);
  return L.join('\n');
}
/* 键-键交叉检测(供 _prpScoreBlk 收"画出来有交叉"这种硬伤)。
 * 起因(2026-11-26 用户报 CC-mcTVIWZHk): 2-异丙基苯基的异丙基一个甲基键**直接穿过**苯并噻唑苯环,
 *   图上是个明显的"X", 而旧打分只看键长/环内角/原子最近距离 —— 交叉那两条键的端点离得都够远,
 *   于是被判为"合格坐标"。coordgen 那套恰好不交叉, 但键长略欠(22.1 分 vs 0.02), 逐分子取优时输了。
 * 口径: 两条**不共端点**的键, 线段真相交才算(collinear 共线重叠不算, 那是芳香内线那类装饰)。 */
function _prpBondsOf(bl, n){
  const out = [];
  for (const b of bl){
    const m = (b||'').match(/^\s*(\d+)\s+(\d+)/);
    if (!m) continue;
    const a = +m[1]-1, c = +m[2]-1;
    if (a >= 0 && a < n && c >= 0 && c < n && a !== c) out.push([a, c]);
  }
  return out;
}
function _prpSegX(p1, p2, p3, p4){
  const d = (a, b, c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);
  const d1 = d(p3,p4,p1), d2 = d(p3,p4,p2), d3 = d(p1,p2,p3), d4 = d(p1,p2,p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
function _prpCrossCount(xy, bonds){
  let c = 0;
  for (let i = 0; i < bonds.length; i++) for (let j = i+1; j < bonds.length; j++){
    const [a, b] = bonds[i], [e, f] = bonds[j];
    if (a === e || a === f || b === e || b === f) continue;
    if (_prpSegX(xy[a], xy[b], xy[e], xy[f])) c++;
  }
  return c;
}
/* 给一份坐标打"画出来有多难看"的分(越低越好), 用于在多个坐标生成器之间逐分子取优。
 * 分项:
 *   ① 键长离群: 取 |d/中位 - 1| 的最大值, 过长的罚 ×1.5(半截键只是短一截, 过长键会顶到别的基团);
 *   ② 环内角: 5/6/7 元环各顶点内角与理想值(108/120/128.57)之差的平均, 每度 2 分;
 *   ③ 原子挤在一起: 非键合最近距离不足 0.5 键长的部分, 每 0.1 键长 20 分;
 *   ④ 键线交叉: 每条 80 分(2026-11-26 加)。权重定在"压过键长小偏差(通常 <25 分)、
 *      但压不过真正的原子重叠(③ 可到 100+)" —— 交叉是最刺眼的硬伤, 不能输给几分键长不匀。 */
function _prpScoreBlk(blk){
  if (!blk) return 1e9;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return 1e9; }
  const nA = P.nAtoms;
  if (!(nA > 1)) return 1e9;
  const xy = [];
  for (let i = 0; i < nA; i++){
    const t = (P.atomLines[i]||'').trim().split(/\s+/);
    const x = +t[0], y = +t[1];
    if (!isFinite(x) || !isFinite(y)) return 1e9;
    xy.push([x, y]);
  }
  const adj = _prpBuildAdj(P.bondLines, nA);
  const ds = [];
  for (const b of P.bondLines){
    const m = b.match(/^\s*(\d+)\s+(\d+)/); if (!m) continue;
    const a = +m[1]-1, c = +m[2]-1;
    if (!(a >= 0 && a < nA && c >= 0 && c < nA)) continue;
    ds.push(Math.hypot(xy[a][0]-xy[c][0], xy[a][1]-xy[c][1]));
  }
  if (ds.length < 2) return 1e9;
  const sorted = ds.slice().sort((p, q) => p - q);
  const med = sorted[(sorted.length/2)|0];
  if (!(med > 0.2)) return 1e9;
  let bondPen = 0;
  for (const d of ds){
    const r = d / med;
    const dev = r < 1 ? (1 - r) : (r - 1) * 1.5;
    if (dev > bondPen) bondPen = dev;
  }
  let angSum = 0, angN = 0;
  for (const t of [5, 6, 7]){
    let rings; try { rings = _prpFindRings(adj, nA, t); } catch(e){ rings = []; }
    const ideal = t === 6 ? 120 : (t === 5 ? 108 : 128.571);
    for (const r of rings){
      for (let k = 0; k < t; k++){
        const a = r[(k-1+t)%t], b = r[k], cc = r[(k+1)%t];
        const v1x = xy[a][0]-xy[b][0], v1y = xy[a][1]-xy[b][1];
        const v2x = xy[cc][0]-xy[b][0], v2y = xy[cc][1]-xy[b][1];
        const n1 = Math.hypot(v1x, v1y), n2 = Math.hypot(v2x, v2y);
        if (n1 < 1e-6 || n2 < 1e-6) continue;
        let cs = (v1x*v2x + v1y*v2y) / (n1*n2);
        cs = Math.max(-1, Math.min(1, cs));
        angSum += Math.abs(Math.acos(cs) * 180 / Math.PI - ideal); angN++;
      }
    }
  }
  const angMean = angN ? angSum / angN : 0;
  let minNB = 1e9;
  if (nA <= 140){
    const bonded = new Set();
    adj.forEach((lst, i) => { for (const j of lst) bonded.add(i < j ? i+'-'+j : j+'-'+i); });
    for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
      if (bonded.has(i+'-'+j)) continue;
      const d = Math.hypot(xy[i][0]-xy[j][0], xy[i][1]-xy[j][1]);
      if (d < minNB) minNB = d;
    }
  }
  const overPen = (minNB < 1e9) ? Math.max(0, 0.5 - minNB/med) / 0.1 : 0;
  /* ⑤ 标签压线(2026-11-28): 原子-原子距离达标 ≠ 画得清楚。带字母的端基原子(O/N/S/Cl…)
   *   字形有宽度, 到"非键合键线段"的净空必须更大。实测 2,6-二甲基-4-联苯 DHP 的
   *   羰基 O 到邻苯环边线仅 0.358×中位键长(原子距 0.519 看似达标), 红字直接压在黑线上。
   *   每 0.1 键长不足罚 30 分 —— 压过键长小偏差, 让 A/E 双坐标择优自动换坐标。 */
  let labelPen = 0;
  if (nA <= 110){
    const bl = _prpBondsOf(P.bondLines, nA);
    const bonded = new Set();
    adj.forEach((lst, i) => { for (const j of lst) bonded.add(i < j ? i+'-'+j : j+'-'+i); });
    for (let i = 0; i < nA; i++){
      const s = ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
      if (s === 'C' || s === 'H' || !s) continue;      // 碳原子无字母标签
      for (const [a, b] of bl){
        if (a === i || b === i) continue;
        if (bonded.has(i+'-'+a) || bonded.has(i+'-'+b)) continue;  // 跳过与自身相连的键
        const gap = _prpPtSegDist(xy[i], xy[a], xy[b]) / med;
        if (gap < 0.70) labelPen += (0.70 - gap) / 0.1;
      }
    }
    labelPen *= 30;
  }
  let crossPen = 0;
  if (nA <= 110){
    const bl = _prpBondsOf(P.bondLines, nA);
    if (bl.length > 2) crossPen = 80 * _prpCrossCount(xy, bl);
  }
  return 100*bondPen + 2*angMean + 20*overPen + crossPen + labelPen;
}
/* 带字母标签的原子(O/N/S/卤素…)到**非键合键线段**的最近净空(单位: 中位键长)。
 * 与 _prpScoreBlk 的 labelPen 同一口径, 但只取最差的一处并额外带回原子/键编号,
 * 供 _prpFixLabelGap 定向生成候选、供上线闸门量化"标签压线"这种常规指标抓不到的硬伤。 */
function _prpLabelGapInfo(P, xy, med, adj, bl, floor){
  const bonded = new Set();
  adj.forEach((lst,i) => { for (const j of lst) bonded.add(i<j ? i+'-'+j : j+'-'+i); });
  const worst = { gap: 1e9, atom: -1, sym: '', bond: null };
  if (!(med > 0.2)) return worst;
  /* floor: 扫角时只问"能不能超过当前最好值", 一旦踩到 floor 以下就没有比较意义了, 立刻返回。
   *   返回值此时是"<= floor", 调用方只用它做 > 比较, 语义不变。 */
  const fl = (typeof floor === 'number') ? floor : -1;
  for (let i = 0; i < P.nAtoms; i++){
    const s = ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
    if (s === 'C' || s === 'H' || !s) continue;
    for (const [a, b] of bl){
      if (a === i || b === i) continue;
      if (bonded.has(i+'-'+a) || bonded.has(i+'-'+b)) continue;
      const gap = _prpPtSegDist(xy[i], xy[a], xy[b]) / med;
      if (gap < worst.gap){
        worst.gap = gap; worst.atom = i; worst.sym = s; worst.bond = [a, b];
        if (fl >= 0 && worst.gap <= fl) return worst;
      }
    }
  }
  return worst;
}
/* 候选 C: 键长松弛 —— 把**非环键**的长度拉向中位值(两端各让一半), 环内键一律不动。
 * 用途: 两种坐标生成器都会偶尔留下"非端基键偏长/偏短"(如 coordgen 把某根 C-C 拉到 2.5 倍),
 *   而这种键没法靠移动端基修。松弛只改非环键长度, 不动环骨架, 因此不会把六边形搞歪;
 *   是否真的变好由 _prpScoreBlk 裁决(重叠会被罚分, 所以松弛出重叠不会被选中)。 */
function _prpRelaxBonds(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms, L = blk.split('\n');
  if (!(nA > 1)) return blk;
  const xy = [];
  for (let i = 0; i < nA; i++){
    const t = (P.atomLines[i]||'').trim().split(/\s+/);
    const x = +t[0], y = +t[1];
    if (!isFinite(x) || !isFinite(y)) return blk;
    xy.push([x, y]);
  }
  const adj = _prpBuildAdj(P.bondLines, nA);
  const bonds = [];
  for (const b of P.bondLines){
    const m = b.match(/^\s*(\d+)\s+(\d+)/); if (!m) continue;
    const a = +m[1]-1, c = +m[2]-1;
    if (!(a >= 0 && a < nA && c >= 0 && c < nA) || a === c) continue;
    bonds.push([a, c]);
  }
  if (bonds.length < 2) return blk;
  /* 环内键判定: 去掉该键后两端是否仍连通(一次 BFS), 比枚举 3~8 元环快得多也稳得多。 */
  const isRing = (a, c) => {
    const seen = new Uint8Array(nA); seen[a] = 1;
    const st = [a];
    while (st.length){
      const u = st.pop();
      for (const v of adj[u]){
        if ((u === a && v === c) || (u === c && v === a)) continue;
        if (v === c) return true;
        if (seen[v]) continue;
        seen[v] = 1; st.push(v);
      }
    }
    return false;
  };
  const free = bonds.filter(([a, c]) => !isRing(a, c));
  if (!free.length) return blk;
  /* 环上原子一律钉死: 松弛只许挪"不在环里"的原子。
   *   起因(2026-11-05): 早先两端都对半挪, 会把环原子拖走 → 六边形被压歪、环内角罚分暴涨,
   *   于是"键长更匀"的松弛结果反而被 _prpScoreBlk 判负(实测 49.95 输给 42.97)。钉死环后
   *   松弛只在取代基内部动, 环保持正六边形, 才可能真的赢。 */
  const inRing = new Uint8Array(nA);
  for (const [a, c] of bonds) if (isRing(a, c)){ inRing[a] = 1; inRing[c] = 1; }
  const adjustable = free.filter(([a, c]) => !inRing[a] || !inRing[c]);
  if (!adjustable.length) return blk;
  const len = (a,c) => Math.hypot(xy[a][0]-xy[c][0], xy[a][1]-xy[c][1]);
  const ds = bonds.map(([a,c]) => len(a,c)).sort((p,q) => p-q);
  const med = ds[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const orig = xy.map(p => [p[0], p[1]]);
  for (let it = 0; it < 40; it++){
    let moved = 0;
    for (const [a,c] of adjustable){
      const d = len(a,c);
      if (d < 1e-6) continue;
      const diff = d - med;
      if (Math.abs(diff) < 0.01 * med) continue;
      const ux = (xy[c][0]-xy[a][0]) / d, uy = (xy[c][1]-xy[a][1]) / d;
      // 只有一端自由时由它独担全部位移; 两端都自由才各让一半。环上原子不动。
      const fa = !inRing[a], fc = !inRing[c];
      const wa = fa && fc ? 0.25 : (fa ? 0.5 : 0);
      const wc = fa && fc ? 0.25 : (fc ? 0.5 : 0);
      const sh = diff;
      xy[a][0] += ux * sh * wa; xy[a][1] += uy * sh * wa;
      xy[c][0] -= ux * sh * wc; xy[c][1] -= uy * sh * wc;
      moved++;
    }
    if (!moved) break;
  }
  /* 防挤压收尾: 松弛只该让键长变匀, 不该把两个原子推到几乎重合。
   *   实测该分子(三氯苯基+三甲氧基苯基)松弛把键长从 0.665 修到 0.99, 但把 9-18 两个原子
   *   挤到 0.25 键长, 打分反而变差 → 被弃用。这里在"原坐标 → 松弛坐标"之间二分,
   *   取"刚好不挤"的最大比例: 键长能修多少修多少, 绝不牺牲原子间距。 */
  if (nA <= 140){
    const bonded = new Set();
    adj.forEach((lst, i) => { for (const j of lst) bonded.add(i < j ? i+'-'+j : j+'-'+i); });
    const minNB = (pts) => {
      let m = 1e9;
      for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
        if (bonded.has(i+'-'+j)) continue;
        const d = Math.hypot(pts[i][0]-pts[j][0], pts[i][1]-pts[j][1]);
        if (d < m) m = d;
      }
      return m;
    };
    const FLOOR = 0.50 * med;   // 与端基修正的 CLR 同口径: 半个键长以内算"挤"
    if (minNB(xy) < FLOOR){
      if (minNB(orig) < FLOOR) return blk;      // 本来就在一起, 松弛解决不了, 别动
      let lo = 0, hi = 1;
      for (let k = 0; k < 10; k++){
        const t = (lo + hi) / 2;
        const pts = orig.map((p, i) => [p[0] + t*(xy[i][0]-p[0]), p[1] + t*(xy[i][1]-p[1])]);
        if (minNB(pts) >= FLOOR) lo = t; else hi = t;
      }
      for (let i = 0; i < nA; i++){
        xy[i][0] = orig[i][0] + lo*(xy[i][0]-orig[i][0]);
        xy[i][1] = orig[i][1] + lo*(xy[i][1]-orig[i][1]);
      }
    }
  }
  for (let i = 0; i < nA; i++){
    L[4+i] = xy[i][0].toFixed(4).padStart(10) + xy[i][1].toFixed(4).padStart(10) + (L[4+i]||'').slice(20);
  }
  return L.join('\n');
}
/* 在若干候选坐标里挑分最低的一份; 无候选则返回 null。 */
function _prpPickBlk(list){
  let best = null, bestS = 1e9;
  for (const b of list){
    if (!b) continue;
    const s = _prpScoreBlk(b);
    if (s < bestS){ bestS = s; best = b; }
  }
  return best;
}
/* 清掉 molblock 键块里"双键立体化学=either"的标记(第 4 列 = 3 或 4)。
 * 关键修正(2026-11-05, C=N 被画成交叉): 主链路是
 *   mol.get_new_coords()  ->  molblock  ->  RDKit.get_mol(blk).get_svg()
 * get_new_coords() 写 molblock 时, 对**未指定 E/Z** 的双键会在键块第 4 列写 stereo=3(either);
 * 再解析回来画图, RDKit 按 either 画成**交叉双键**(两条短线在中点交叉成 X)——
 * 肟 C=N、腙 C=N、查尔酮 C=C、亚苄基 C=C 等全部中招(用户所见"这个 C=N 双键变成交叉了")。
 * 清 0 后恢复平行双线; 2D 构象本身仍在坐标里, E/Z 由坐标重新推断, 视觉不变。
 * 只动 **键类型=2(双键)且 stereo∈{3,4}** 的行 —— 单键楔形/虚楔(1/6)、三键、芳香键一律不碰,
 * 故原子手性与楔形键显示不受影响。V2000 定宽: 原子1[0,3) 原子2[3,6) 类型[6,9) stereo[9,12)。 */
function _prpClearBondStereo(blk){
  const L=blk.split('\n');
  const c=(L[3]||'').trim().split(/\s+/).map(Number);
  const nA=c[0]|0, nB=c[1]|0;
  if(!(nA>0 && nB>0)) return blk;
  let n=0;
  for(let i=4+nA; i<4+nA+nB && i<L.length; i++){
    const s=L[i]; if(!s || s.length<12) continue;
    if(parseInt(s.slice(6,9),10)!==2) continue;
    const st=parseInt(s.slice(9,12),10);
    if(st===3 || st===4){ L[i]=s.slice(0,9)+'  0'+s.slice(12); n++; }
  }
  if(n && globalThis.__PRP_DBG) console.log('[prp] double-bond either-stereo cleared:',n);
  return L.join('\n');
}
function _prpBuildAdj(bl,n){ const a=Array.from({length:n},()=>[]); for(const b of bl){const m=b.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/); if(!m)continue; const x=+m[1]-1,y=+m[2]-1; a[x].push(y); a[y].push(x);} return a; }
/* 环查找只取决于键连接、与坐标无关; 而 _prpScoreBlk / _prpFixCrowding 会拿同一套键对成百上千个
 * 候选坐标反复打分, 每次重跑 DFS 找环纯属浪费(CPU profile 实测 dfs 占 23.9%, 第一大热点)。
 * 按「原子数 + 环大小 + 邻接表」做小容量缓存。返回的数组只读, 调用方不得改写。 */
const _PRP_RING_CACHE = new Map();
function _prpFindRings(adj,n,t){
  /* 键用整数 FNV 哈希(拼接字符串要建 55 个子串, 而这个函数每分子被调 2500 次) */
  let h = (2166136261 ^ n) >>> 0;
  for (let i = 0; i < n; i++){
    h = Math.imul(h ^ adj[i].length, 16777619) >>> 0;
    for (let k = 0; k < adj[i].length; k++) h = Math.imul(h ^ adj[i][k], 16777619) >>> 0;
  }
  h = Math.imul(h ^ (t * 2654435761), 16777619) >>> 0;
  const hit = _PRP_RING_CACHE.get(h);
  if (hit) return hit;
  const rings=[]; for(let s=0;s<n;s++){ const path=[s],ip=new Set([s]); (function dfs(v){ if(path.length===t){ if(adj[v].includes(s)) rings.push([...path]); return;} for(const nb of adj[v]){ if(nb===s||ip.has(nb))continue; ip.add(nb); path.push(nb); dfs(nb); path.pop(); ip.delete(nb);} })(s);} const u=[],seen=new Set(); for(const r of rings){const k=[...r].sort((a,b)=>a-b).join(','); if(!seen.has(k)){seen.add(k);u.push(r);}} if(_PRP_RING_CACHE.size > 24) _PRP_RING_CACHE.clear(); _PRP_RING_CACHE.set(h, u); return u; }
function _prpGetPaths(svg){ const re=/<path\b([^>]*)\/?>/g; const res=[]; let m; while((m=re.exec(svg))){ const tag=m[0]; const cls=(tag.match(/class='([^']*)'/)||[])[1]||''; const d=(tag.match(/d='([^']*)'/)||[])[1]||''; res.push({tag,cls,d}); } return res; }
function _prpAtomsInClass(cls){ const s=new Set(); let m; const re=/atom-(\d+)/g; while((m=re.exec(cls))) s.add(+m[1]); return s; }
function _prpBondEndpoints(d){ const e=[]; let m; const re=/(-?\d+\.?\d*)[,\s]+(-?\d+\.?\d*)/g; while((m=re.exec(d))) e.push([parseFloat(m[1]),parseFloat(m[2])]); return e; }
function _prpPtSegDist(p,a,b){ const vx=b[0]-a[0], vy=b[1]-a[1]; const wx=p[0]-a[0], wy=p[1]-a[1]; const c1=vx*wx+vy*wy; if(c1<=0) return Math.hypot(p[0]-a[0],p[1]-a[1]); const c2=vx*vx+vy*vy; if(c2<=c1) return Math.hypot(p[0]-b[0],p[1]-b[1]); const t=c1/c2; return Math.hypot(p[0]-(a[0]+t*vx),p[1]-(a[1]+t*vy)); }
/* 顶点定位(碳原子用)。
 * 判据: 顶点 = 被"最多条不同键路径共享"的候选端点。
 * 关键修正(2026-11-05 三轮): 旧写法按"离多少条**线段**近(tol=2.5)"打分, 而芳香双键/三键的内侧平行线
 *   是**装饰线**, 其端点根本不落在顶点上(实测侧向偏移 2.43px —— 恰好小于 2.5, 于是被当成与顶点重合);
 *   结果内侧线端点拿到满分 3/3、真顶点只有 2/3, 顶点被内缩 1.4px, 正六边形被量成 111°/129° 的假相,
 *   旋转角(依赖环心与 ipso)也随之偏 1~2°。
 *   改判据后: 真顶点被 2~3 条**不同路径**共享, 内侧线端点只被它自己那 1 条路径共享 —— 天然胜出。
 *   (tol 收紧到 1.0px: 只接受"几乎重合"的端点, 从而免疫平行线的 2~2.5px 侧向偏移。) */
function _prpGetAtomPos(paths, k){
  // 候选点 = 该原子各键路径的线段端点, 每个端点带一条"键轴方向"(按 mod 180° 归族)。
  // 判据: 顶点处有 ≥2 条**不同直线**相交; RDKit 为给标签留位会把连向 N/O 的键在**中点拆成两段**,
  //   中点只是同一条直线的延续 —— 只算 1 族, 不会被误判为顶点。
  // (2026-11-05 实测: 旧"路径计数"判据让拆分的键中点以 2:2 平票取胜, 顶点被拉偏 9~12px。)
  const c=[];
  for(const p of paths){
    if(p.cls.indexOf('bond-')<0) continue;
    const ix=_prpAtomsInClass(p.cls); if(!ix.has(k)) continue;
    const e=_prpBondEndpoints(p.d); if(e.length<2) continue;
    for(let i=0;i+1<e.length;i+=2){
      const A=e[i], B=e[i+1];
      let f=Math.atan2(B[1]-A[1], B[0]-A[0]); f=((f%Math.PI)+Math.PI)%Math.PI;
      c.push({x:A[0], y:A[1], fam:f});
      c.push({x:B[0], y:B[1], fam:f});
    }
  }
  if(!c.length) return null;
  const TOL=1.0, FAMTOL=18*Math.PI/180;
  let best=null, bestScore=-1;
  for(const q of c){
    const fams=[];
    for(const r of c){
      if(Math.hypot(r.x-q.x, r.y-q.y)>TOL) continue;
      let dup=false;
      for(const f of fams){ let d=Math.abs(f-r.fam); d=Math.min(d, Math.PI-d); if(d<FAMTOL){ dup=true; break; } }
      if(!dup) fams.push(r.fam);
    }
    if(fams.length>bestScore){
      bestScore=fams.length;
      let sx=0, sy=0, n=0;
      for(const r of c){ if(Math.hypot(r.x-q.x, r.y-q.y)<=TOL){ sx+=r.x; sy+=r.y; n++; } }
      best=[sx/n, sy/n];
    }
  }
  return best;
}
// 块坐标(y 向上) -> SVG(y 向下) 的相似变换稳健拟合(IRLS/Cauchy 权重, 镜像+旋转+缩放+平移)。
// 实测: 400 个分子上残差中位数 0.05px —— 即 RDKit 的 get_svg 只是把块坐标做了相似变换(缩放/旋转/平移),
// 因此"块坐标经变换"就是每个原子在 SVG 里的**精确**位置, 完全免疫标签截短、双键内侧线、键被中点拆段等干扰。
function _prpFitSim(B, S){
  const n=B.length; if(n<3) return null;
  let w=new Array(n).fill(1), st=null;
  for(let it=0; it<10; it++){
    let sw=0, mbx=0, mby=0, msx=0, msy=0;
    for(let i=0;i<n;i++){ sw+=w[i]; mbx+=w[i]*B[i][0]; mby+=w[i]*B[i][1]; msx+=w[i]*S[i][0]; msy+=w[i]*S[i][1]; }
    if(!(sw>0)) return null;
    mbx/=sw; mby/=sw; msx/=sw; msy/=sw;
    let num=0, den=0;
    for(let i=0;i<n;i++){ const bx=B[i][0]-mbx, by=-(B[i][1]-mby), sx=S[i][0]-msx, sy=S[i][1]-msy;
      num+=w[i]*(bx*sy-by*sx); den+=w[i]*(bx*sx+by*sy); }
    if(Math.abs(den)<1e-12 && Math.abs(num)<1e-12) return null;
    const th=Math.atan2(num,den), ca=Math.cos(th), sa=Math.sin(th);
    let sN=0, sD=0;
    for(let i=0;i<n;i++){ const bx=B[i][0]-mbx, by=-(B[i][1]-mby);
      const rx=bx*ca-by*sa, ry=bx*sa+by*ca; const sx=S[i][0]-msx, sy=S[i][1]-msy;
      sN+=w[i]*(rx*sx+ry*sy); sD+=w[i]*(rx*rx+ry*ry); }
    if(!(sD>1e-12)) return null;
    const sc=sN/sD;
    if(!isFinite(sc)||sc<=0) return null;
    const res=new Array(n);
    for(let i=0;i<n;i++){ const bx=B[i][0]-mbx, by=-(B[i][1]-mby);
      const rx=bx*ca-by*sa, ry=bx*sa+by*ca;
      res[i]=Math.hypot(S[i][0]-(msx+sc*rx), S[i][1]-(msy+sc*ry)); }
    const sorted=res.slice().sort((a,b)=>a-b), med=sorted[Math.floor(n/2)];
    const sig=Math.max(0.3, 1.4826*med);
    for(let i=0;i<n;i++){ const z=res[i]/(2.5*sig); w[i]=1/(1+z*z); }
    st={mbx,mby,msx,msy,ca,sa,sc,med};
  }
  if(!st) return null;
  const T=(p)=>{ const bx=p[0]-st.mbx, by=-(p[1]-st.mby);
    return [st.msx+st.sc*(bx*st.ca-by*st.sa), st.msy+st.sc*(bx*st.sa+by*st.ca)]; };
  T.med=st.med; T.scale=st.sc; T.deg=Math.atan2(st.sa,st.ca)*180/Math.PI;
  return T;
}
// 每个原子的 SVG 精确位置: 先用键线交点(度>=2 的原子可靠)拟合相似变换, 再由块坐标预测全部原子。
function _prpPositions(paths, P){
  const pos=new Array(P.nAtoms).fill(null);
  const base=new Array(P.nAtoms).fill(null);
  const deg=new Array(P.nAtoms).fill(0);
  for(const b of P.bondLines){ const m=b.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/); if(!m) continue; deg[+m[1]-1]++; deg[+m[2]-1]++; }
  const blkPos=(k)=>{ const L=(P.atomLines[k]||'').trim().split(/\s+/).map(Number); return [L[0],L[1]]; };
  const B=[], S=[];
  for(let k=0;k<P.nAtoms;k++){
    let s=null;
    try{ s=_prpAtomExact(paths,k); }catch(e){ s=null; }
    base[k]=s;
    if(s && deg[k]>=2 && isFinite(s[0]) && isFinite(s[1])){ B.push(blkPos(k)); S.push(s); }
  }
  if(B.length>=3){
    const T=_prpFitSim(B,S);
    if(T && T.med<3.5){
      for(let k=0;k<P.nAtoms;k++){ const q=blkPos(k); pos[k]=[T(q)[0], T(q)[1]]; }
    }
  }
  for(let k=0;k<P.nAtoms;k++) if(!pos[k]) pos[k]=base[k];
  return pos;
}
// ipso->锚点 键线方向(精确): RDKit 对连向 N/O 等标签原子的键线做了"截短"(沿键轴), 但方向不变。
// 取该键全部路径端点中"离 ipso 最远"的一簇(距最远点 3px 内)做平均 —— 既得键轴方向, 又抵消双键双线的侧向偏移。
function _prpBondDir(paths, a, b, ipP){
  const pts=[];
  for(const p of paths){
    if(p.cls.indexOf('bond-')<0) continue;
    const at=_prpAtomsInClass(p.cls);
    if(!(at.has(a)&&at.has(b))) continue;
    const e=_prpBondEndpoints(p.d);
    for(const q of e) pts.push(q);
  }
  if(pts.length<2) return null;
  let D2=-1;
  for(const q of pts){ const d2=(q[0]-ipP[0])*(q[0]-ipP[0])+(q[1]-ipP[1])*(q[1]-ipP[1]); if(d2>D2) D2=d2; }
  const D=Math.sqrt(D2), lim=Math.max(0,D-3)*Math.max(0,D-3);
  let sx=0,sy=0,n=0;
  for(const q of pts){ const d2=(q[0]-ipP[0])*(q[0]-ipP[0])+(q[1]-ipP[1])*(q[1]-ipP[1]); if(d2>=lim){ sx+=q[0]; sy+=q[1]; n++; } }
  if(!n) return null;
  return Math.atan2(sy/n-ipP[1], sx/n-ipP[0]);
}
// 杂原子精定位: 用"该原子各键的轴线的最小二乘交点"求中心。
//   动机(2026-11-05): 字形 bbox 中心对 N/O 有 2~4px 系统偏差(字母有上下伸展, bbox 不等于字面几何中心),
//   这会把含杂原子环的环心带偏、把重投影顶点带偏, 并把该处内部角量成 136°/104° 的假象。
//   键线在标签处被"沿键轴截短", 但轴线方向不变; 且每条键取**最长线段**(主线), 双键内侧平行线更短会被排除;
//   再要求该线段一端几乎落在另一原子的精确位置上(碳定位精确), 从而剔除偏移的内侧线。多键轴线交点即原子中心。
function _prpAxisPos(paths, k){
  const L=[];
  for(const p of paths){
    if(p.cls.indexOf('bond-')<0) continue;
    const at=[..._prpAtomsInClass(p.cls)];
    if(at.length!==2 || at.indexOf(k)<0) continue;
    const oth=(at[0]===k)?at[1]:at[0];
    const op=_prpGetAtomPos(paths, oth); if(!op) continue;
    const e=_prpBondEndpoints(p.d); if(e.length<2) continue;
    let bs=null, bl=-1;
    for(let i=0;i+1<e.length;i+=2){ const len=Math.hypot(e[i+1][0]-e[i][0], e[i+1][1]-e[i][1]); if(len>bl){ bl=len; bs=[e[i],e[i+1]]; } }
    if(!bs || bl<1e-6) continue;
    const d0=Math.hypot(bs[0][0]-op[0], bs[0][1]-op[1]), d1=Math.hypot(bs[1][0]-op[0], bs[1][1]-op[1]);
    let ref, dx, dy;
    if(d0<=d1 && d0<2.0){ ref=bs[0]; dx=bs[1][0]-bs[0][0]; dy=bs[1][1]-bs[0][1]; }
    else if(d1<d0 && d1<2.0){ ref=bs[1]; dx=bs[0][0]-bs[1][0]; dy=bs[0][1]-bs[1][1]; }
    else continue;                                  // 两端都不贴另一原子中心 -> 内侧平行线, 弃用
    const dl=Math.hypot(dx,dy); if(dl<1e-6) continue;
    L.push({x:ref[0], y:ref[1], nx:-dy/dl, ny:dx/dl});
  }
  if(L.length<2) return null;
  let a11=0,a12=0,a22=0,b1=0,b2=0;
  for(const l of L){
    a11+=l.nx*l.nx; a12+=l.nx*l.ny; a22+=l.ny*l.ny;
    const c=l.nx*l.x+l.ny*l.y; b1+=l.nx*c; b2+=l.ny*c;
  }
  const det=a11*a22-a12*a12;
  if(Math.abs(det)<1e-9) return null;
  const x=(a22*b1-a12*b2)/det, y=(a11*b2-a12*b1)/det;
  if(!isFinite(x)||!isFinite(y)) return null;
  return [x,y];
}
// 杂原子标签字形中心(兜底): RDKit 把 N/O/P 等标签画成 <path class='atom-k' d='...字形轮廓...'>(绝对坐标)。
// 碳原子无标签, 形状路径不存在, 返回 null。
function _prpLabelPos(paths, k){
  const key='atom-'+k;
  for(const p of paths){
    if(p.cls.indexOf('bond-')>=0) continue;
    const at=_prpAtomsInClass(p.cls);
    if(at.size!==1 || !at.has(k)) continue;
    if(p.cls.indexOf(key)<0) continue;
    const nums=[]; const re=/(-?\d+\.?\d*)[,\s]+(-?\d+\.?\d*)/g; let m;
    while((m=re.exec(p.d))) nums.push([parseFloat(m[1]),parseFloat(m[2])]);
    if(nums.length<2) continue;
    let mnx=1e9,mny=1e9,mxx=-1e9,mxy=-1e9;
    for(const q of nums){ if(q[0]<mnx)mnx=q[0]; if(q[0]>mxx)mxx=q[0]; if(q[1]<mny)mny=q[1]; if(q[1]>mxy)mxy=q[1]; }
    const gc=[(mnx+mxx)/2,(mny+mxy)/2];
    const ax=_prpAxisPos(paths, k);                 // 优先用键轴交点(更准); 与字形中心差太多则不信
    if(ax && Math.hypot(ax[0]-gc[0], ax[1]-gc[1])<6) return ax;
    return gc;
  }
  return null;
}
// 精确原子坐标: 带标签的杂原子 → 字形中心; 无标签的碳 → _prpGetAtomPos(碳原子无截短, 各键在顶点精确共点)。
// 说明: 不用"平行双线平均/直线求交"——双键的内侧平行线是自带侧向偏移的装饰线, 取平均会偏离真实顶点。
function _prpAtomExact(paths, k){
  const lp=_prpLabelPos(paths, k);
  if(lp) return lp;
  return _prpGetAtomPos(paths, k);
}

function postRotatePendantRings(svg, blk){
  if(!svg || !blk) return svg;
  const P=_prpParseV2000(blk); const adj=_prpBuildAdj(P.bondLines,P.nAtoms);
  const rings=[];
  for(const t of [3,4,5,6,7,8]){ for(const r of _prpFindRings(adj,P.nAtoms,t)) rings.push(r); }
  const atomRings=Array.from({length:P.nAtoms},()=>[]);
  rings.forEach((r,i)=>{ for(const a of r) atomRings[a].push(i); });
  const sharesAtom=(ri)=>{ for(const a of rings[ri]) if(atomRings[a].length>1) return true; return false; };
  // ★ 2026-11-05(嵌套悬挂环): 取代基上限 5 -> 12 —— "2-苄氧基/2-苯硫基苯基"等联芳基醚类的取代基
  //   片段含 7~8 个原子(比 5 大), 之前被叶环判定直接排除, 连工序都不进, 环歪 5~15° 无人处理
  //   (实测残留 4 环全部如此)。放宽到 12 后, 取代基里若还含另一悬挂环(如苄氧基的外苯环),
  //   由下方"嵌套作业"机制保证内外两环都正确处理: 元素归最内层作业, rotate 组嵌套复合。
  //   两端都是大片段的"桥连环"仍会被排除(次大分量远超 12)。
  const SUBST_MAX=12;
  const isLeaf=(ringAtoms)=>{ const rem=new Array(P.nAtoms).fill(true); for(const a of ringAtoms) rem[a]=false;
    const rest=[]; for(let i=0;i<P.nAtoms;i++) if(rem[i]) rest.push(i); if(!rest.length) return false;
    const visited=new Set(); const comps=[];
    for(const s0 of rest){ if(visited.has(s0)) continue; const comp=[]; const q=[s0]; visited.add(s0);
      while(q.length){ const u=q.pop(); comp.push(u); for(const nb of adj[u]){ if(rem[nb]&&!visited.has(nb)){ visited.add(nb); q.push(nb); } } }
      comps.push(comp); }
    if(!comps.length) return false;
    comps.sort((a,b)=>b.length-a.length);
    for(let k=1;k<comps.length;k++){ if(comps[k].length>SUBST_MAX) return false; }
    return true; };
  const reachExcl=(nb, ca)=>{ const seen=new Set([nb]); const st=[nb]; let cnt=0;
    while(st.length){ const u=st.pop(); cnt++; for(const v of adj[u]){ if(seen.has(v))continue; if(ca.has(v))continue; seen.add(v); st.push(v); } } return cnt; };
  const jobs=[];
  for(let ri=0; ri<rings.length; ri++){
    if(sharesAtom(ri)) continue;
    if(!isLeaf(rings[ri])) continue;
    const ringAtoms=new Set(rings[ri]);
    let tether=null, best=-1;
    for(const a of rings[ri]){ for(const nb of adj[a]){ if(ringAtoms.has(nb)) continue; const sz=reachExcl(nb, ringAtoms); if(sz>best){ best=sz; tether={ip:a, anchor:nb}; } } }
    if(!tether) continue;
    const frag=new Set(ringAtoms); const q=[...ringAtoms];
    while(q.length){ const u=q.pop(); for(const nb of adj[u]){
      if(frag.has(nb)) continue;
      if((u===tether.ip&&nb===tether.anchor)||(u===tether.anchor&&nb===tether.ip)) continue;
      frag.add(nb); q.push(nb); } }
    if(frag.size > Math.max(8, Math.floor(P.nAtoms*0.6))) continue;
    // 环的循环序(ipso 转到首位): rings[ri] 相邻元素成环(含首尾闭合)
    const cycIdx=rings[ri].indexOf(tether.ip);
    const cyc=rings[ri].slice(cycIdx).concat(rings[ri].slice(0,cycIdx));
    jobs.push({ringIdx:ri, ringAtoms, tether, frag, cyc});
  }
  if(!jobs.length) return svg;
  const paths0=_prpGetPaths(svg);
  const ap={}; const getPos=(a)=>{ if(ap[a]!==undefined) return ap[a]; const p=_prpGetAtomPos(paths0,a); ap[a]=p||null; return ap[a]; };
  // 全部原子的精确 SVG 位置(块坐标经稳健相似变换预测); 后续所有几何量都用它, 不再逐个"猜顶点"。
  const AP=_prpPositions(paths0, P);

  // ── 预处理: 内部不规则(被压扁/拉伸)的悬挂环 —— 刚体旋转不改变环顶点相对几何, 修不了这种歪斜,
  //    直接在 SVG 上把环重投影为正 n 边形(系链为对称轴, ipso 原位不动, 环心落在系链反侧):
  //    两侧夹角精确 = 90°+180°/n(苯环 120°/120°)。已达标(误差<2°)的环不动, 留给下方刚体旋转。──
  const dd=(x)=>{ let d=((x)%360+540)%360-180; return d; };
  const area2=(pts)=>{ let A=0; for(let k=0;k<pts.length;k++){ const p=pts[k], q2=pts[(k+1)%pts.length]; A+=p[0]*q2[1]-q2[0]*p[1]; } return A; };
  // ★ 嵌套作业(2026-11-05): 悬挂环的取代基本身可含另一悬挂环(2-苄氧基/苯硫基苯基等)。
  //   环内重投影位移(ringD, 作用于环顶点/相似变换)与外层作业对取代基的刚体携带位移(carryD)分开记账,
  //   totalD=两者之和 —— 内外作业谁先处理都不影响每原子总位移; d 改写单遍施加 totalD。
  const ringD=new Array(P.nAtoms).fill(null);
  const carryD=new Array(P.nAtoms).fill(null);
  const totalD=(a)=>{ const r=ringD[a], c=carryD[a]; if(r&&c) return [r[0]+c[0], r[1]+c[1]]; return r||c; };
  const doneJobs=[];
  for(const j of jobs){
    const n=j.cyc.length;
    const {ip, anchor}=j.tether;
    const ipP=AP[ip] || getPos(ip);
    if(!ipP) continue;
    const pos={}; let ok=true;
    for(const a of j.cyc){ const p=AP[a] || getPos(a); if(!p){ ok=false; break; } pos[a]=p; }
    if(!ok) continue;
    const o1=j.cyc[1], o2=j.cyc[n-1];
    let tA=_prpBondDir(paths0, ip, anchor, ipP);
    if(tA==null){ const anP=getPos(anchor); if(!anP) continue; tA=Math.atan2(anP[1]-ipP[1], anP[0]-ipP[0]); }
    // ★ 2026-11-05: 环键方向优先取"画线键轴"(截短沿键轴故方向精确, 免疫杂原子标签字形偏差),
    //   这才是用户看到的图形; 取不到(无该键路径)才退回预测位置向量。
    const _dirOf=(nb, fb)=>{ const t=_prpBondDir(paths0, ip, nb, ipP); if(t!=null) return t;
      return Math.atan2(fb[1]-ipP[1], fb[0]-ipP[0]); };
    const b1=_dirOf(o1, pos[o1]);
    const b2=_dirOf(o2, pos[o2]);
    const a1=Math.abs(dd((b1-tA)*180/Math.PI)), a2=Math.abs(dd((b2-tA)*180/Math.PI));
    const target=90+180/n;                       // 正 n 边形悬挂环: 系链两侧夹角
    if(Math.abs(a1-target)<2 && Math.abs(a2-target)<2) continue;   // 已达标, 不动
    // 环平均键长 / 环半径 / 理想顶点(环心在系链反侧 -> 环背向母核张开)
    let s=0; for(let k=0;k<n;k++){ const p=pos[j.cyc[k]], q2=pos[j.cyc[(k+1)%n]]; s+=Math.hypot(q2[0]-p[0],q2[1]-p[1]); } s/=n;
    if(s<1e-6) continue;
    const R=s/(2*Math.sin(Math.PI/n));
    const C=[ipP[0]-Math.cos(tA)*R, ipP[1]-Math.sin(tA)*R];
    let V=[]; for(let k=0;k<n;k++){ const a=tA+2*Math.PI*k/n; V.push([C[0]+R*Math.cos(a), C[1]+R*Math.sin(a)]); }
    // 防镜像: 旧环循环序与理想顶点序的 shoelace 符号若相反, 只翻 cyc 尾序(ipso 保持首位), V 不动。
    // ★ 坑(2026-11-05): cyc 与 V 若"同步翻转"则两次翻转相消 = 完全没翻, 环原子拿到镜像侧顶点
    //   (实测: 9-(2-甲基苯基)吖啶二酮 atom2 应去 V5(old2≈V5 实测重合), 同步翻转后去了 V1,
    //   位移 48px, 环被拉成自交形, ipso 夹角塌成 4°/116°)。仅翻 cyc 才是正确的镜像校正。
    //   (此前自交星形另有元凶: _sim 虚部符号反了(带镜像的相似变换), 已单独修正, 与本翻转无关。)
    const oldPts=j.cyc.map(a=>pos[a]);
    if(area2(oldPts)*area2(V)<0){
      j.cyc=[j.cyc[0]].concat(j.cyc.slice(1).reverse());
    }
    // 逐原子环内重投影增量 ringD(环原子=新顶点-旧位置; 不与外层携带位移混账)
    for(let k=0;k<n;k++){ const a=j.cyc[k]; ringD[a]=[V[k][0]-pos[a][0], V[k][1]-pos[a][1]]; }
    let maxd=0; for(const a of j.cyc) maxd=Math.max(maxd, Math.hypot(ringD[a][0],ringD[a][1]));
    if(maxd>2.2*s) continue;                     // 增量异常: 放弃重投影(留待旋转兜底)
    // 悬挂取代基随挂靠环原子整体平移(BFS 自环原子向片断传播):
    //   子原子刚体位移 = 挂靠原子总位移(ringD+carryD); 若取代基内还有被内层作业重投影过的原子,
    //   totalD 在施加时自动叠加, 顺序无关。
    { const seen=new Set(j.cyc); const q2=[...j.cyc];
      while(q2.length){ const x=q2.shift(); for(const nb of adj[x]){
        if(j.frag.has(nb)&&!seen.has(nb)){ seen.add(nb); const t=totalD(x); carryD[nb]= t? t.slice() : [0,0]; q2.push(nb); } } } }
    // 碰撞核验: 新顶点不得贴近母核原子
    let clash=false;
    outer: for(let k=0;k<n;k++){
      for(let ci=0; ci<P.nAtoms; ci++){
        if(j.frag.has(ci)) continue;
        const cp=getPos(ci); if(!cp) continue;
        if(Math.hypot(V[k][0]-cp[0], V[k][1]-cp[1])<0.55*s){ clash=true; break outer; }
      }
    }
    if(clash) continue;
    j.done=true; j.th=null; j.posX=pos;           // 已处理: 下方刚体旋转跳过
    doneJobs.push(j);
  }
  if(doneJobs.length){
    // 改写这些环的路径坐标: 环内键(含双键内侧线, 与主线同 class)按(旧a,旧b)->(新a,新b)相似变换;
    // 其余片断图元/杂原子标签字形按 Δ 平移; 无 class 小黑点三角按质心就近随 Δ 平移(否则残留旧顶点成游离黑点)。
    const _fmt=(v)=>{ const r2=Math.round(v*100)/100; return (Math.abs(r2)<1e-9?0:r2).toFixed(2); };
    const _sim=(oa,ob,na,nb)=>{ const vx=ob[0]-oa[0], vy=ob[1]-oa[1]; const L2=vx*vx+vy*vy;
      if(L2<1e-9) return null;
      const dx=nb[0]-na[0], dy=nb[1]-na[1];
      // 相似变换 w = d·conj(v)/|v|² : 实部=(d·v)/|v|², 虚部=(dy·vx - dx·vy)/|v|²。
      // ★ 坑(2026-11-05): 虚部原写作 (dx·vy - dy·vx)/|v|², 符号反了 → 该变换**带镜像**(定向反转),
      //   于是 ob 并不映射到 nb, 相邻两条键对同一顶点给出不同坐标(实测错开约 4px),
      //   环被拆成自交星形、内部角变成 90/90/120/120/90/90。
      const sc=(dx*vx+dy*vy)/L2;
      const ss=(dy*vx-dx*vy)/L2;
      return (p)=>{ const ex=p[0]-oa[0], ey=p[1]-oa[1];
        return [na[0]+sc*ex-ss*ey, na[1]+ss*ex+sc*ey]; }; };
    const _rwD=(d, xf)=>{ const nums=[]; d.replace(/-?\d+\.?\d*/g,t=>{nums.push(parseFloat(t)); return t;});
      if(nums.length<2 || nums.length%2!==0) return null;
      for(let k=0;k<nums.length;k+=2){ const p=xf([nums[k],nums[k+1]]); nums[k]=p[0]; nums[k+1]=p[1]; }
      let idx=0; return d.replace(/-?\d+\.?\d*/g, ()=>_fmt(nums[idx++])); };
    svg = svg.replace(/<path\b[^>]*\/?>/g, (tag)=>{
      const cls=(tag.match(/class='([^']*)'/)||[])[1]||'';
      const d=(tag.match(/d='([^']*)'/)||[])[1]||'';
      if(!d) return tag;
      const atoms=[]; { let mm; const reA=/atom-(\d+)/g; while((mm=reA.exec(cls))) atoms.push(+mm[1]); }
      const uniq=[...new Set(atoms)];
      let xf=null;
      if(!uniq.length){
        // 无 class 小黑点三角: 质心就近挂在某带 Δ 的片断原子上随其平移
        if(!/fill:none/.test((tag.match(/style='([^']*)'/)||[])[1]||'')) return tag;
        const pts=(d.match(/(-?\d+\.?\d*),(-?\d+\.?\d*)/g)||[]);
        if(pts.length<3) return tag;
        const nums0=pts.map(t=>t.split(',').map(Number));
        let cxm=0,cym=0; for(const q2 of nums0){ cxm+=q2[0]; cym+=q2[1]; } cxm/=nums0.length; cym/=nums0.length;
        let bestA=null, bestD=8;
        for(let a=0;a<P.nAtoms;a++){ if(!totalD(a)) continue; const p=getPos(a); if(!p) continue;
          const dd2=Math.hypot(p[0]-cxm,p[1]-cym); if(dd2<bestD){ bestD=dd2; bestA=a; } }
        if(bestA===null) return tag;
        const t0=totalD(bestA);
        xf=(p)=>[p[0]+t0[0], p[1]+t0[1]];
      } else if(uniq.length>2 || !uniq.some(a=>totalD(a))){
        return tag;                               // 不在任何重投影片断内
      } else if(uniq.length===2 && totalD(uniq[0]) && totalD(uniq[1])){
        // 两原子均带 Δ: 同属某 done 环的环内键 -> 相似变换(目标端点=旧端点+总位移, 外层携带已含其中);
        // 否则(环->取代基/取代基内部键, Δ相同)平移
        let jj=null;
        for(const j2 of doneJobs){ if(j2.ringAtoms.has(uniq[0]) && j2.ringAtoms.has(uniq[1])){ jj=j2; break; } }
        if(jj){
          const oa=jj.posX[uniq[0]], ob=jj.posX[uniq[1]];
          const ta=totalD(uniq[0]), tb=totalD(uniq[1]);
          if(oa&&ob&&ta&&tb){
            xf=_sim(oa, ob, [oa[0]+ta[0], oa[1]+ta[1]],
                         [ob[0]+tb[0], ob[1]+tb[1]]);
          }
        }
        if(!xf){ const a0=uniq[0]; const t1=totalD(a0); xf=(p)=>[p[0]+t1[0], p[1]+t1[1]]; }
      } else {
        const a0=uniq.find(x=>totalD(x));
        const t2=totalD(a0);
        xf=(p)=>[p[0]+t2[0], p[1]+t2[1]];
      }
      if(!xf) return tag;
      const nd=_rwD(d, xf);
      if(nd===null) return tag;
      return tag.replace(/d='[^']*'/, "d='"+nd+"'");
    });
  }

  // 关键修正(2026-11-05): 锚点方向改用 "ipso->锚点 键线方向"(精确) 计算, 不再用锚点估计坐标。
  //   根因: RDKit 为给 N/O 等杂原子标签留位, 会把连向它们的键线"截短"; 用截短端点反推的 N/O 位置系统性内缩
  //         (实测偏 15~22 px), 使 ancAng 偏差约 20°, 把 coordgen 本已"放射外向"的悬挂环额外旋转约 20°,
  //         造成 ipso 处两邻键夹角 142°/98° 的歪斜 —— 即用户所见"与N相连的苯环两个角度不是120°"。
  //         锚点为碳(无标签、不截短)的环不受影响 —— 故"有些库完全正常、有些库普遍歪斜"。
  //   键线被截短的方向沿键轴, 故 bond 方向本身精确; 配合环心/ipso(均为环碳, 不截短)即得 120°/120°。
  for(const j of jobs){
    if(j.done) continue;                          // 已在上方重投影处理
    const {ip, anchor}=j.tether;
    const ipP=AP[ip] || getPos(ip); if(!ipP){ j.th=null; continue; }
    // ★ 嵌套作业(2026-11-05): 若本环的 ipso 被外层 done 作业的取代基刚体携带位移(carryD)挪过,
    //   旋转轴心必须用挪动后的位置(元素坐标已在 d 改写时加了同一位移, 轴心不加就错位)。
    const dpc=totalD(ip);
    j.ipPos= dpc? [ipP[0]+dpc[0], ipP[1]+dpc[1]] : ipP;      // 旋转轴心(精确, 含外层携带)
    // 放射方向(指向环外) = ipso 处两条环键方向的"角平分线"的反向。
    // ★ 2026-11-05: 原来用"环心->ipso", 环心取环原子平均; 环上若有杂原子(N/O/S), 其标签字形中心
    //   有 2~4px 系统偏差, 把环心带偏约 1.6px → 旋转角偏 3.4°, 实测 tether=(123.4,116.5) 而不是 120/120。
    //   角平分线只依赖 ipso 与两个 ortho 三点(均为环碳, 顶点定位精确), 与杂原子位置、环是否正多边形都无关;
    //   正六边形下二者完全等价。取不到三点时才退回环心法。
    let radAng=null;
    { const n=j.cyc.length, o1=j.cyc[1], o2=j.cyc[n-1];
      const pO1=AP[o1]||getPos(o1), pO2=AP[o2]||getPos(o2);
      if(pO1&&pO2){
        const L1=Math.hypot(pO1[0]-ipP[0],pO1[1]-ipP[1]), L2=Math.hypot(pO2[0]-ipP[0],pO2[1]-ipP[1]);
        if(L1>1e-6&&L2>1e-6){
          const vx=-((pO1[0]-ipP[0])/L1+(pO2[0]-ipP[0])/L2);
          const vy=-((pO1[1]-ipP[1])/L1+(pO2[1]-ipP[1])/L2);
          if(Math.hypot(vx,vy)>1e-6) radAng=Math.atan2(vy,vx);
        }
      } }
    if(radAng==null){
      let cx=0,cy=0,nn=0;
      for(const a of j.ringAtoms){ const p=AP[a] || getPos(a); if(p){ cx+=p[0]; cy+=p[1]; nn++; } }
      if(!nn){ j.th=null; continue; } cx/=nn; cy/=nn;
      radAng=Math.atan2(ipP[1]-cy, ipP[0]-cx);                // SVG: 环心->ipso 向外(环原子精确, 含杂环)
    }
    let ancAng=_prpBondDir(paths0, ip, anchor, ipP);          // SVG: ipso->锚点 键线方向(精确, 免疫标签截短)
    if(ancAng==null){ const anP=getPos(anchor); if(!anP){ j.th=null; continue; } ancAng=Math.atan2(anP[1]-ipP[1], anP[0]-ipP[0]); }
    const th0svg=radAng-ancAng;
    // SVG 坐标(y 向下)与块坐标(y 向上)互为镜像; 此处角均在 SVG 空间, 直接用 -th0svg(旧式), 不再反向。
    j.th=-th0svg;
  }
  // 收集所有图元(<path> 与 <text>), 判定归属哪个 job 的片断
  const elems=[]; let m;
  const reP=/<path\b[^>]*>/g; while((m=reP.exec(svg))){ elems.push({start:m.index, end:m.index+m[0].length, full:m[0], cls:(m[0].match(/class='([^']*)'/)||[])[1]||'', owner:-1}); }
  const reT=/<text\b[^>]*>[\s\S]*?<\/text>/g; while((m=reT.exec(svg))){ elems.push({start:m.index, end:m.index+m[0].length, full:m[0], cls:(m[0].match(/class='([^']*)'/)||[])[1]||'', owner:-1}); }
  for(let ei=0; ei<elems.length; ei++){
    const at=_prpAtomsInClass(elems[ei].cls);
    // ★ 嵌套作业(2026-11-05): 元素归属"最内层"的旋转作业(frag 最小者), 外层作业的 rotate 组再嵌套包住内层组,
    //   两个旋转绕各自的 ipso(原始坐标)复合 = 先修内环取向、再整体随外环转, 数学上严格正确。
    //   "自己的环"图元(两原子同属某作业的 ringAtoms)优先, 防止环绕核的怪异 frag 包含把环错交给别的作业。
    //   done(重投影)作业不认领 —— 其元素已在 d 改写中原位更新, 但若被外层旋转作业的 frag 包含,
    //   会由外层认领、随外层组一起旋转(保持其重投影后的形状)。
    let bestRing=-1, bestFrag=-1;
    for(let ji=0; ji<jobs.length; ji++){ const j=jobs[ji]; if(j.th===null) continue;
      let inf=0; for(const a of at){ if(j.frag.has(a)) inf++; }
      if(!((at.size===2&&inf===2)||(at.size===1&&inf===1))) continue;
      const arr=[...at];
      const ringOwn = (at.size===2) ? (j.ringAtoms.has(arr[0])&&j.ringAtoms.has(arr[1])) : j.ringAtoms.has(arr[0]);
      if(ringOwn){ if(bestRing<0 || j.frag.size<jobs[bestRing].frag.size) bestRing=ji; }
      else { if(bestFrag<0 || j.frag.size<jobs[bestFrag].frag.size) bestFrag=ji; }
    }
    elems[ei].owner = bestRing>=0 ? bestRing : bestFrag;
  }
  // 携带 RDKit 在无 class 碳原子上画的"小黑点"三角(填充:none、黑色描边、仅 3 点):
  // 这类图元不带 atom- class, 上面按 class 的归属逻辑会漏掉它们; 若不随片断一起旋转,
  // 旋转后它们会残留在旧顶点位置, 形成"游离黑点/环变形"假象(小分子尤为明显, 因点较大未被 stripStrayDots 剔除)。
  // 故按质心位置判断: 若落在某 job 片断原子的容差范围内, 则归入该 job 一并旋转。
  for(const e of elems){ if(e.owner>=0) continue; if(e.cls!=='') continue;   // 仅未分类图元
    const style=(e.full.match(/style='([^']*)'/)||[])[1]||'';
    if(!/fill:none/.test(style)) continue;
    if(!/stroke:\s*#000000|stroke:\s*#000\b|stroke:\s*black/i.test(style)) continue;
    const d=(e.full.match(/d='([^']*)'/)||[])[1]||'';
    const pts=(d.match(/(-?\d+\.?\d*),(-?\d+\.?\d*)/g)||[]);
    if(pts.length!==3) continue;
    const nums=pts.map(s=>s.split(',').map(Number));
    const cxm=(nums[0][0]+nums[1][0]+nums[2][0])/3, cym=(nums[0][1]+nums[1][1]+nums[2][1])/3;
    let bestJi=-1;                                     // 小黑点也归最内层(与上面归属口径一致)
    for(let ji=0; ji<jobs.length; ji++){ const j=jobs[ji]; if(j.th===null) continue;
      let hit=false;
      for(const a of j.frag){ const p=getPos(a); if(p && Math.hypot(p[0]-cxm, p[1]-cym) < 7){ hit=true; break; } }
      if(hit && (bestJi<0 || j.frag.size<jobs[bestJi].frag.size)) bestJi=ji;
    }
    if(bestJi>=0) e.owner=bestJi;
  }
  // 删除片断图元(按 start 降序, 保持索引有效), 再按 job 包进 <g transform="rotate(...)">
  const removeSet=elems.filter(e=>e.owner>=0);
  removeSet.sort((a,b)=>b.start-a.start);
  for(const e of removeSet){ svg = svg.slice(0,e.start) + svg.slice(e.end); }
  const groups=[];
  { // ★ 嵌套作业(2026-11-05): 若作业 B 的 frag ⊂ 作业 A 的 frag(如苄氧基外苯环 ⊂ 内苯环作业),
    //   B 的 rotate 组嵌套进 A 的组内 —— 两个旋转都绕原始坐标轴心, 复合 = 先内后外, 严格正确。
    const rotIdx=[]; for(let ji=0; ji<jobs.length; ji++){ if(jobs[ji].th!==null) rotIdx.push(ji); }
    const fragSubset=(big,small)=>{ if(big.size<=small.size) return false; for(const a of small){ if(!big.has(a)) return false; } return true; };
    const kids=new Map();
    for(const a of rotIdx) for(const b of rotIdx){
      if(a!==b && fragSubset(jobs[a].frag, jobs[b].frag)){ if(!kids.has(a)) kids.set(a,[]); kids.get(a).push(b); } }
    const isKid=new Set(); for(const v of kids.values()) for(const b of v) isKid.add(b);
    const built=new Map();
    const buildGroup=(ji)=>{
      if(built.has(ji)) return built.get(ji);
      built.set(ji, null);                            // 防环
      const j=jobs[ji];
      const ipP=j.ipPos || getPos(j.tether.ip); if(!ipP) return null;
      const deg=j.th*180/Math.PI;
      let inner=removeSet.filter(e=>e.owner===ji).map(e=>e.full).join('');
      for(const b of (kids.get(ji)||[])){ const g=buildGroup(b); if(g) inner+=g; }
      if(!inner) return null;
      const g='<g transform="rotate('+deg.toFixed(3)+', '+ipP[0].toFixed(2)+', '+ipP[1].toFixed(2)+')">'+inner+'</g>';
      built.set(ji, g); return g;
    };
    for(const ji of rotIdx){ if(isKid.has(ji)) continue; const g=buildGroup(ji); if(g) groups.push(g); }
  }
  if(groups.length){
    const ci=svg.lastIndexOf('</svg>');
    if(ci>=0) svg = svg.slice(0,ci) + groups.join('') + svg.slice(ci);
  }
  // 整体缩放居中回原画布(必要时), 保证不裁切且显示尺寸稳定
  { const _ps=_prpGetPaths(svg); let _mnx=1e9,_mny=1e9,_mxx=-1e9,_myy=-1e9;
    for(const _p of _ps){ const _e=_prpBondEndpoints(_p.d); for(const _q of _e){ if(_q[0]<_mnx)_mnx=_q[0]; if(_q[0]>_mxx)_mxx=_q[0]; if(_q[1]<_mny)_mny=_q[1]; if(_q[1]>_myy)_myy=_q[1]; } }
    const _W=250,_H=195,_mg=10;
    if(!(_mnx>_mxx) && !(_mnx>=_mg && _mxx<=_W-_mg && _mny>=_mg && _myy<=_H-_mg)){
      const _bw=Math.max(_mxx-_mnx,1e-6), _bh=Math.max(_myy-_mny,1e-6);
      const _s=Math.min((_W-2*_mg)/_bw,(_H-2*_mg)/_bh);
      const _tx=(_W-_bw*_s)/2-_mnx*_s, _ty=(_H-_bh*_s)/2-_mny*_s;
      const oi=svg.indexOf('>', svg.indexOf('<svg'));
      const ci2=svg.lastIndexOf('</svg>');
      const inner2=svg.slice(oi+1, ci2);
      svg = svg.slice(0,oi+1) + '<g transform="translate('+_tx.toFixed(2)+','+_ty.toFixed(2)+') scale('+_s.toFixed(4)+')">' + inner2 + '</g>' + svg.slice(ci2);
    }
  }
  return svg;
}

/* 去除 RDKit 默认 SVG 残留在(中性)碳原子上的"小黑点"伪影:
 * 这些是无 class、fill:none、黑色描边、仅 3 个点的极小三角形路径;
 * 其坐标随分子增大而缩小, 但描边宽度固定 2px, 于是塌缩成实心黑点(苯环外散点)。
 * 苯等小分子同类三角形较大(>3.5px)看起来正常→保留; 带电杂原子的电荷标记(N+/O-)通常>3.5px→保留。
 * 仅去除塌缩成黑点的极小三角形, 不影响键线、彩色原子标签与合法电荷标记。 */
function stripStrayDots(svg){
  if(!svg) return svg;
  const re = /<path\b[^>]*\/?>/g; let m; const hits=[];
  while((m=re.exec(svg))){
    const tag = m[0];
    if(/class=/.test(tag)) continue;                       // 保留键线/原子标签(带 class)
    const style = (tag.match(/style='([^']*)'/)||[])[1]||'';
    const d = (tag.match(/d='([^']*)'/)||[])[1]||'';
    if(!/fill:none/.test(style)) continue;                 // 保留填充的彩色原子标签字形
    if(!/stroke:\s*#000000|stroke:\s*#000\b|stroke:\s*black/i.test(style)) continue;
    const pts = (d.match(/(-?\d+\.?\d*),(-?\d+\.?\d*)/g)||[]);
    if(pts.length!==3) continue;                           // 仅 3 点三角形
    const nums = pts.map(s=>s.split(',').map(Number));
    const xs=nums.map(p=>p[0]), ys=nums.map(p=>p[1]);
    const w=Math.max(...xs)-Math.min(...xs), h=Math.max(...ys)-Math.min(...ys);
    if(Math.max(w,h) > 3.5) continue;                      // 仅去除塌缩成黑点的极小三角形
    hits.push({idx:m.index, len:tag.length});
  }
  hits.sort((a,b)=>b.idx-a.idx);
  for(const h of hits){ svg = svg.slice(0,h.idx) + svg.slice(h.idx+h.len); }
  return svg;
}

/* ---------- 拥挤修复: 悬挂环系"翻面"与"外推"(2026-11-26) ----------
 * 症状: 1-萘基等稠合芳基挂在 sp3 碳上时, RDKit 与 coordgen 两套坐标都会把它摆到母核头顶,
 *   与苯并噻唑/嘧啶环叠在一起(BZT 片实测 0.96% 卡片不合格, 全部集中在这类)。
 * 为什么不是"再调权重": 交叉罚项已把能选的都选了 —— 两套生成器给的都是交叉的, 没有第三套可选。
 * 故这里补两个候选, 仍然**交给 _prpPickBlk 按总分裁决**, 分不更低就不会被采用:
 *   ① 翻面: 把环系沿【ipso → 环心】轴镜像, ipso 在轴上不动 ⇒ 系链方向不变。对称环系(1-位萘基)
 *      镜像后逐字节相同, 自动跳过。
 *   ② 外推: 把环系沿"母核质心 → 环系质心"整体推远。代价是系链键变长, 但打分里长键罚(1.5/倍率)
 *      远小于交叉罚(80/处), 所以只要推完不交叉、不叠, 打分器就会选它。
 * 安全阀: 无交叉的分子在第一步就原样返回(输出逐字节不变); 只动"单点挂在母核上的环系", 且 ≤20 原子。 */
function _prpXYOf(P){
  const xy = [];
  for (let i = 0; i < (P.nAtoms|0); i++){
    const t = (P.atomLines[i]||'').trim().split(/\s+/);
    const x = +t[0], y = +t[1];
    if (!isFinite(x) || !isFinite(y)) return null;
    xy.push([x, y]);
  }
  return xy;
}
function _prpSetXY(blk, xy){
  const L = blk.split('\n');
  const nA = ((L[3]||'').trim().split(/\s+/).map(Number)[0])|0;
  for (let i = 0; i < nA; i++){
    L[4+i] = xy[i][0].toFixed(4).padStart(10) + xy[i][1].toFixed(4).padStart(10) + (L[4+i]||'').slice(20);
  }
  return L.join('\n');
}
/* 单点悬挂在母核上的"环系"(稠环算一个整体, 萘基/喹啉基)。返回 [{S:可动原子, ipso, ring}]。
 * 判据: 拿掉该环系后环外分成多块, 且只有一根外键通向最大那块(母核)。
 * ★ 必须按环系而非单环判: 萘基两环彼此稠合, 单环拿掉后环外只剩一块, 会全被误排除。 */
function _prpMinNB(xy, bonds, nA, thr){
  const bonded = new Set();
  for (const [a, b] of bonds){ bonded.add(a+'-'+b); bonded.add(b+'-'+a); }
  const ds = bonds.map(([a, b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p, q) => p-q)[(ds.length/2)|0] || 1;
  let m = 9;
  /* thr: 只关心"有没有低于这个线"时传进来, 一旦踩线立刻返回 —— 扫角每次要算几百个候选,
   *   绝大多数不合格, 早退能省掉大半个 O(nA²)。返回值的语义变成"<= thr", 调用方只做阈值比较。 */
  const th = (typeof thr === 'number') ? thr : -1;
  for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
    if (bonded.has(i+'-'+j)) continue;
    const d = Math.hypot(xy[i][0]-xy[j][0], xy[i][1]-xy[j][1]) / med;
    if (d < m){ m = d; if (th >= 0 && m <= th) return m; }
  }
  return m;
}
/* 一份 molblock 里最短键 / 最长键相对中位键长的比值。用于短键兜底。 */
function _prpBondRatios(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return { min: 9, max: 9 }; }
  const nA = P.nAtoms, xy = _prpXYOf(P);
  if (!xy) return { min: 9, max: 9 };
  const b = _prpBondsOf(P.bondLines, nA);
  const ds = b.map(([a,c]) => Math.hypot(xy[a][0]-xy[c][0], xy[a][1]-xy[c][1]));
  if (ds.length < 2) return { min: 9, max: 9 };
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length/2)|0];
  if (!(med > 0.2)) return { min: 9, max: 9 };
  return { min: Math.min(...ds)/med, max: Math.max(...ds)/med };
}
function _prpMinBondRatio(blk){ return _prpBondRatios(blk).min; }
function _prpHasShortBond(blk, floor){ return _prpBondRatios(blk).min < floor; }
/* 长键判据(2026-12-04): coordgen 偶发把一根非端基键画成 2.8 倍中位的"游丝"。
 *   闸门 FAIL 线是 2.6, 这里取 2.59 与之对齐。 */
function _prpHasLongBond(blk, ceil){ return _prpBondRatios(blk).max > ceil; }
/* 环内角平均偏差(与 render_gate.js 同口径), 用于"环角兜底"换坐标。 */
function _prpRingAngOf(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return 0; }
  const nA = P.nAtoms, xy = _prpXYOf(P);
  if (!xy) return 0;
  const adj = _prpBuildAdj(P.bondLines, nA);
  let sum = 0, cnt = 0;
  for (const t of [5, 6, 7]){
    const ideal = t === 6 ? 120 : (t === 5 ? 108 : 128.571);
    let rings; try { rings = _prpFindRings(adj, nA, t); } catch(e){ rings = []; }
    for (const r of rings) for (let k = 0; k < t; k++){
      const a = r[(k-1+t)%t], b = r[k], c = r[(k+1)%t];
      const v1 = [xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]], v2 = [xy[c][0]-xy[b][0], xy[c][1]-xy[b][1]];
      const n1 = Math.hypot(v1[0],v1[1]), n2 = Math.hypot(v2[0],v2[1]);
      if (n1 < 1e-6 || n2 < 1e-6) continue;
      let cs = (v1[0]*v2[0]+v1[1]*v2[1])/(n1*n2); cs = Math.max(-1, Math.min(1, cs));
      sum += Math.abs(Math.acos(cs)*180/Math.PI - ideal); cnt++;
    }
  }
  return cnt ? sum/cnt : 0;
}
function _prpPendantSystems(adj, nA){
  const rings = [];
  for (const t of [5, 6, 7]){ try { for (const r of _prpFindRings(adj, nA, t)) rings.push(r); } catch(e){} }
  if (!rings.length) return [];
  const par = rings.map((_, i) => i);
  const find = (i) => { while (par[i] !== i){ par[i] = par[par[i]]; i = par[i]; } return i; };
  for (let i = 0; i < rings.length; i++){
    for (let j = i+1; j < rings.length; j++){
      let shared = 0;
      for (const a of rings[i]) if (rings[j].indexOf(a) >= 0) shared++;
      if (shared >= 2){ const x = find(i), y = find(j); if (x !== y) par[x] = y; }
    }
  }
  const groups = new Map();
  for (let i = 0; i < rings.length; i++){
    const k = find(i);
    if (!groups.has(k)) groups.set(k, new Set());
    for (const a of rings[i]) groups.get(k).add(a);
  }
  const out = [];
  for (const rs of groups.values()){
    const extB = [];
    for (const a of rs){ for (const b of adj[a]){ if (!rs.has(b)) extB.push([a, b]); } }
    if (!extB.length) continue;
    const compOf = new Map(), comps = [];
    for (const [, b] of extB){
      if (compOf.has(b)) continue;
      const seen = new Set([b]), st = [b], id = comps.length;
      compOf.set(b, id);
      while (st.length){
        const v = st.pop();
        for (const w of adj[v]){ if (!seen.has(w) && !rs.has(w)){ seen.add(w); compOf.set(w, id); st.push(w); } }
      }
      comps.push(seen);
    }
    /* ★ 这里最容易错(2026-11-26 踩过): "环外只有一块"既可能是"稠进母核", 也可能是
     *   "干净的悬挂环系(自己不带任何取代基)" —— 萘基正是后者。区分靠外键根数:
     *   只有 1 根外键 = 单点挂住 = 悬挂; ≥2 根外键通向同一块 = 稠合/桥连, 不能动。 */
    if (!comps.length) continue;
    if (comps.length === 1 && extB.length !== 1) continue;
    let big = 0;
    for (let i = 1; i < comps.length; i++) if (comps[i].size > comps[big].size) big = i;
    const toBig = extB.filter(([, b]) => compOf.get(b) === big);
    if (toBig.length !== 1) continue;
    const S = new Set(rs);
    for (let i = 0; i < comps.length; i++){ if (i === big) continue; for (const a of comps[i]) S.add(a); }
    if (S.size > 20) continue;
    out.push({ S, ipso: toBig[0][0], ring: rs });
  }
  return out;
}
function _prpAngDev(xy, a, b, c){
  const v1 = [xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]];
  const v2 = [xy[c][0]-xy[b][0], xy[c][1]-xy[b][1]];
  const n1 = Math.hypot(v1[0], v1[1]), n2 = Math.hypot(v2[0], v2[1]);
  if (!(n1 > 1e-6 && n2 > 1e-6)) return 0;
  const cs = Math.max(-1, Math.min(1, (v1[0]*v2[0]+v1[1]*v2[1])/(n1*n2)));
  return Math.abs(Math.acos(cs)*180/Math.PI - 120);
}
/* ★ 2026-11-26: 多环系联合候选 —— 对 n 个悬挂环系按 bitmask 翻面, 再全部一起沿各自
 *   ipso→母核反方向外推 k×中位键长。历史库 DHP/六氢喹啉酮一族, 过近原子分属两个环系,
 *   单环系外推修不好, 必须联合。仅对缺陷分子调用, n≤5 → 最多 32×4=128 候选。 */
function _prpGlobalCandidates(blk, xy, bonds, adj, sysList, med){
  const out = [];
  /* 上限 5→7: 六氢喹啉酮一族有 6 个 N-芳基环系, 过近原子可能落在第 6 个上, 取 5 会漏修。 */
  const n = Math.min(sysList.length, 7);
  if (n < 1) return out;
  const dirs = sysList.slice(0, n).map(({ S, ipso }) => {
    const piv = adj[ipso].find(a => !S.has(a));
    if (piv === undefined) return null;
    const dx = xy[ipso][0]-xy[piv][0], dy = xy[ipso][1]-xy[piv][1], dl = Math.hypot(dx, dy);
    return dl > 1e-6 ? { S, ipso, ux: dx/dl, uy: dy/dl } : null;
  });
  for (let mask = 0; mask < (1<<n); mask++){
    const base = xy.map(p => [p[0], p[1]]);
    for (let i = 0; i < n; i++){
      if (!(mask & (1<<i))) continue;
      const { S, ipso, ring } = sysList[i];
      let cx=0, cy=0; for (const a of ring){ cx+=xy[a][0]; cy+=xy[a][1]; }
      cx/=ring.size; cy/=ring.size;
      const dx=cx-xy[ipso][0], dy=cy-xy[ipso][1], dl=Math.hypot(dx,dy);
      if (dl<1e-6) continue;
      const ux=dx/dl, uy=dy/dl;
      for (const a of S){ const vx=xy[a][0]-xy[ipso][0], vy=xy[a][1]-xy[ipso][1], t=vx*ux+vy*uy; base[a]=[xy[ipso][0]+2*ux*t-vx, xy[ipso][1]+2*uy*t-vy]; }
    }
    for (const k of [0, 0.5, 1.0, 1.5]){
      const q = base.map(p => [p[0], p[1]]);
      if (k) for (const d of dirs){ if (!d) continue; for (const a of d.S) q[a]=[q[a][0]+d.ux*med*k, q[a][1]+d.uy*med*k]; }
      out.push({ b: _prpSetXY(blk, q), pivot: -1, others: [] });
    }
  }
  return out;
}
/* ★ 2026-11-26: 卤代烷基(如 CF3/CCl3)端基扭转候选。母核上两个相邻 CF3 的 F-F 会怼到
 *   一起(实测 nb=0.17), 而这些卤素不在任何环系里, 翻面/外推都修不了。把一个 C 连同它
 *   ≥2 个卤素端基绕"C-母核"键轴刚性旋转 60/120/180°, 让卤素错开。 */
function _prpHaloTwistCandidates(blk, xy, P){
  const out = [];
  const nA = P.nAtoms, adj = _prpBuildAdj(P.bondLines, nA);
  const sym = (i) => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const halo = new Set(['F','Cl','Br','I']);
  const groups = [];
  for (let c = 0; c < nA; c++){
    if (sym(c) !== 'C') continue;
    const hs = adj[c].filter(a => halo.has(sym(a)) && adj[a].length === 1);
    const others = adj[c].filter(a => hs.indexOf(a) < 0);
    if (hs.length >= 2 && others.length === 1) groups.push({ c, hs, piv: others[0] });
  }
  if (!groups.length || groups.length > 6) return out;
  const degs = [60, 120, 180, -60, -120];
  for (let mask = 1; mask < (1<<groups.length); mask++){
    for (const deg of degs){
      const q = xy.map(p => [p[0], p[1]]);
      const th = deg*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
      for (let gi = 0; gi < groups.length; gi++){
        if (!(mask & (1<<gi))) continue;
        const g = groups[gi], px = xy[g.piv][0], py = xy[g.piv][1];
        for (const a of [g.c].concat(g.hs)){
          const vx = xy[a][0]-px, vy = xy[a][1]-py;
          q[a] = [px + ca*vx - sa*vy, py + sa*vx + ca*vy];
        }
      }
      out.push({ b: _prpSetXY(blk, q), pivot: -1, others: [] });
    }
  }
  return out;
}
/* ★ 2026-11-27: 多环系联合"小角度旋转 + 各自外推"候选。
 * 旧全局候选只会把两个悬挂环系一起沿原键轴推 k=1(键长比 2.0), 没试过"萘基先绕支点转 5°
 * 再只推 0.6"这种组合。实测同一分子有 cross=0/nb=0.404/键长比 1.6/支点角偏差 20° 的解,
 * 明显比 2.0 的游丝键好看。仅对缺陷分子且悬挂环系 ≤2 个时启用。 */
function _prpJointRotateCandidates(blk, xy, bonds, adj, sysList, med){
  const out=[];
  if (!sysList.length || sysList.length>2) return out;
  const info=sysList.map(s=>{
    const piv=adj[s.ipso].find(a=>!s.S.has(a));
    return { S:s.S, ipso:s.ipso, piv, others:adj[piv].filter(a=>a!==s.ipso) };
  }).filter(d=>d.piv!==undefined);
  if (!info.length) return out;
  const degs=[-10,-5,0,5,10,15,20];
  const ks=[0,0.2,0.4,0.6,0.8,1.0];
  const rec=(i,q)=>{
    if(i===info.length){ out.push({ b:_prpSetXY(blk,q), pivot:-1, others:[] }); return; }
    const d=info[i];
    for(const deg of degs){
      const q1=q.map(p=>[p[0],p[1]]);
      if(deg){
        const th=deg*Math.PI/180, ca=Math.cos(th), sa=Math.sin(th);
        const px=xy[d.piv][0], py=xy[d.piv][1];
        for(const a of d.S){ const vx=q[a][0]-px, vy=q[a][1]-py; q1[a]=[px+ca*vx-sa*vy, py+sa*vx+ca*vy]; }
      }
      for(const k of ks){
        const q2=q1.map(p=>[p[0],p[1]]);
        if(k){
          const dx=q1[d.ipso][0]-xy[d.piv][0], dy=q1[d.ipso][1]-xy[d.piv][1], dl=Math.hypot(dx,dy);
          if(dl>1e-6) for(const a of d.S) q2[a]=[q2[a][0]+dx/dl*med*k, q2[a][1]+dy/dl*med*k];
        }
        rec(i+1,q2);
      }
    }
  };
  rec(0,xy);
  return out;
}
/* ★ 2026-11-27: 极端分子(6 个悬挂环系)的冲突定向候选。
 * 不再对全部环系做笛卡尔积, 而是先从"真相交键对 + 最近非键原子对"反查涉及哪两个环系,
 * 只旋转/外推这两个, 其余保持不动 —— 实测剩余 2 条历史死角都只涉及 2 个环系。 */
function _prpConflictRotateCandidates(blk, xy, bonds, adj, sysList, med){
  const out=[];
  if (sysList.length < 2) return out;
  const sid = new Map();
  sysList.forEach((s,i)=>{ for(const a of s.S) sid.set(a,i); });
  const seg=(a,b,c,d)=>{
    const cr=(p,q,r)=>(q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]);
    const d1=cr(xy[c],xy[d],xy[a]),d2=cr(xy[c],xy[d],xy[b]),d3=cr(xy[a],xy[b],xy[c]),d4=cr(xy[a],xy[b],xy[d]);
    return ((d1>0&&d2<0)||(d1<0&&d2>0))&&((d3>0&&d4<0)||(d3<0&&d4>0));
  };
  const hits=[];
  for(let i=0;i<bonds.length;i++) for(let j=i+1;j<bonds.length;j++){
    const [a,b]=bonds[i], [c,d]=bonds[j];
    if(a===c||a===d||b===c||b===d) continue;
    if(!seg(a,b,c,d)) continue;
    hits.push([sid.get(a),sid.get(b),sid.get(c),sid.get(d)]);
  }
  const bonded=new Set(); for(const [a,b] of bonds){ bonded.add(a+'-'+b); bonded.add(b+'-'+a); }
  let best=[9,-1,-1];
  for(let i=0;i<sysList.length;i++) for(let j=i+1;j<sysList.length;j++){
    // 取两个环系间最近非键距离
    let m=9;
    for(const a of sysList[i].S) for(const b of sysList[j].S){
      if(bonded.has(a+'-'+b)) continue;
      const d=Math.hypot(xy[a][0]-xy[b][0],xy[a][1]-xy[b][1]);
      if(d<m) m=d;
    }
    if(m<best[0]) best=[m,i,j];
  }
  if(best[1]>=0) hits.push([best[1],best[2]]);
  const freq=new Map();
  for(const h of hits) for(const id of h){ if(id!==undefined && id>=0) freq.set(id,(freq.get(id)||0)+1); }
  const pick=[...freq.entries()].sort((a,b)=>b[1]-a[1]).slice(0,2).map(x=>x[0]);
  if(pick.length<2) return out;
  const info=pick.map(id=>{
    const s=sysList[id], piv=adj[s.ipso].find(a=>!s.S.has(a));
    return { S:s.S, ipso:s.ipso, piv };
  }).filter(d=>d.piv!==undefined);
  if(info.length<2) return out;
  const degs=[-15,-10,-5,0,5,10,15,20,25,30];
  const ks=[0,0.2,0.4,0.6,0.8,1.0];
  const rec=(i,q)=>{
    if(i===info.length){ out.push({b:_prpSetXY(blk,q), pivot:-1, others:[]}); return; }
    const d=info[i];
    for(const deg of degs){
      const q1=q.map(p=>[p[0],p[1]]);
      if(deg){
        const th=deg*Math.PI/180, ca=Math.cos(th), sa=Math.sin(th), px=xy[d.piv][0], py=xy[d.piv][1];
        for(const a of d.S){ const vx=q[a][0]-px, vy=q[a][1]-py; q1[a]=[px+ca*vx-sa*vy, py+sa*vx+ca*vy]; }
      }
      for(const k of ks){
        const q2=q1.map(p=>[p[0],p[1]]);
        if(k){
          const dx=q1[d.ipso][0]-xy[d.piv][0],dy=q1[d.ipso][1]-xy[d.piv][1],dl=Math.hypot(dx,dy);
          if(dl>1e-6) for(const a of d.S) q2[a]=[q2[a][0]+dx/dl*med*k,q2[a][1]+dy/dl*med*k];
        }
        rec(i+1,q2);
      }
    }
  };
  rec(0,xy);
  return out;
}
/* 所有悬挂环系的支点角偏差之和(旧代码只给 pivot>=0 的候选算, 全局候选恒 0)。 */
function _prpCrowdAng(qxy, adj, sysList){
  let total=0;
  for(const s of sysList){
    const piv=adj[s.ipso].find(a=>!s.S.has(a));
    if(piv===undefined) continue;
    const others=adj[piv].filter(a=>a!==s.ipso);
    if(others.length!==2) continue;
    for(const o of others) total+=_prpAngDev(qxy,o,piv,s.ipso);
    total+=_prpAngDev(qxy,others[0],piv,others[1]);
  }
  return total;
}
function _prpFixCrowding(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms|0;
  if (!(nA > 3)) return blk;
  const xy = _prpXYOf(P);
  if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return blk;
  const c0 = _prpCrossCount(xy, bonds);
  const nb0 = _prpMinNB(xy, bonds, nA);
  /* ★ 2026-11-26 扩展: 除了交叉, 也修"原子过近"(nb<0.40)。历史库 N-芳基邻位大取代基
   *   在 depictor 坐标里怼母核(nb=0.22~0.25), 旧版因 c0=0 直接返回, 全库约 9000 条中招。
   *   决定性验证: 这类分子都存在"翻面/外推"的全合格坐标(基于 A 坐标, 键长完美)。 */
  const NEAR = 0.40;
  if (!c0 && nb0 >= NEAR) return blk;                   // ← 绝大多数分子在这里原样返回
  const adj = _prpBuildAdj(P.bondLines, nA);
  const ds = bonds.map(([a, b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p, q) => p-q)[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  let sysList = [];
  try { sysList = _prpPendantSystems(adj, nA); } catch(e){ sysList = []; }
  if (!sysList.length) return blk;
  /* 交叉键涉及的重原子(供下方「单环系角度扫描」定位该扫哪个环系) */
  const crossAtoms = new Set();
  if (c0 > 0) for (let i = 0; i < bonds.length; i++) for (let j = i+1; j < bonds.length; j++){
    const [a, b] = bonds[i], [e, f] = bonds[j];
    if (a === e || a === f || b === e || b === f) continue;
    if (_prpSegX(xy[a], xy[b], xy[e], xy[f])){ crossAtoms.add(a); crossAtoms.add(b); crossAtoms.add(e); crossAtoms.add(f); }
  }
  const SWEEP_ANGLES = [-90,-60,-45,-30,-20,-10,10,20,30,45,60,90];
  const cands = [];
  for (const { S, ipso, ring } of sysList){
    const piv = adj[ipso].find(a => !S.has(a));
    if (piv === undefined) continue;
    const others = adj[piv].filter(a => a !== ipso);
    /* ★ 2026-11-26: base 先算"翻面"版(绕 ipso→环心轴镜像)。历史库 N-芳基邻位大取代基
     *   怼母核(nb=0.22)时, 只有"翻面 + 外推"组合才能同时做到 0 交叉 + 0 过近;
     *   旧版翻面与外推分开生成, 从不组合, 这类分子全部修不好。 */
    const bases = [{ xy: xy, flipped: false }];
    let cx = 0, cy = 0;
    for (const a of ring){ cx += xy[a][0]; cy += xy[a][1]; }
    cx /= ring.size; cy /= ring.size;
    const dx = cx - xy[ipso][0], dy = cy - xy[ipso][1], dl = Math.hypot(dx, dy);
    if (dl > 1e-6){
      const ux0 = dx/dl, uy0 = dy/dl;
      const f2 = xy.map(p => [p[0], p[1]]);
      let moved = 0;
      for (const a of S){
        const ux = xy[a][0] - xy[ipso][0], uy = xy[a][1] - xy[ipso][1];
        const t = ux*ux0 + uy*uy0;
        const nx = xy[ipso][0] + 2*ux0*t - ux, ny = xy[ipso][1] + 2*uy0*t - uy;
        if (Math.hypot(nx - xy[a][0], ny - xy[a][1]) > 1e-3) moved++;
        f2[a] = [nx, ny];
      }
      if (moved) bases.push({ xy: f2, flipped: true });
    }
    /* 外推 —— ★ 必须沿【系链键方向】推, 不能沿"母核质心→环系质心"(会把键角弄歪)。 */
    const configs = [{ ca: 1, sa: 0, deg: undefined }];   // 不摆角, 沿现有键轴推
    if (others.length === 2){
      const u1 = [xy[others[0]][0]-xy[piv][0], xy[others[0]][1]-xy[piv][1]];
      const u2 = [xy[others[1]][0]-xy[piv][0], xy[others[1]][1]-xy[piv][1]];
      const l1 = Math.hypot(u1[0], u1[1]), l2 = Math.hypot(u2[0], u2[1]);
      if (l1 > 1e-6 && l2 > 1e-6){
        const ideal = Math.atan2(-(u1[1]/l1 + u2[1]/l2), -(u1[0]/l1 + u2[0]/l2));
        const cur = Math.atan2(xy[ipso][1]-xy[piv][1], xy[ipso][0]-xy[piv][0]);
        const d = ideal - cur;
        configs.push({ ca: Math.cos(d), sa: Math.sin(d), deg: ideal });
      }
    }
    for (const bs of bases){
      for (const cfg of configs){
        const base = bs.xy.map(p => [p[0], p[1]]);
        if (cfg.ca !== 1 || cfg.sa !== 0){
          for (const a of S){
            const vx = bs.xy[a][0]-xy[piv][0], vy = bs.xy[a][1]-xy[piv][1];
            base[a] = [xy[piv][0] + cfg.ca*vx - cfg.sa*vy, xy[piv][1] + cfg.sa*vx + cfg.ca*vy];
          }
        }
        const ax = cfg.deg !== undefined ? cfg.deg : Math.atan2(base[ipso][1]-xy[piv][1], base[ipso][0]-xy[piv][0]);
        const ux0 = Math.cos(ax), uy0 = Math.sin(ax);
        for (const k of [0, 0.3, 0.6, 1.0, 1.6, 2.2]){
          if (!k && (bs.flipped || cfg.ca !== 1 || cfg.sa !== 0)) continue;   // 只翻面/摆角不推: 无意义
          const p2 = base.map(p => [p[0], p[1]]);
          if (k){
            const dk = med * k;
            for (const a of S){ p2[a] = [base[a][0] + ux0*dk, base[a][1] + uy0*dk]; }
          }
          cands.push({ b: _prpSetXY(blk, p2), pivot: (bs.flipped ? -1 : piv), others });
        }
      }
    }
    /* ★ 2026-12-04 单环系角度扫描: 旧版每个环系只试「理想 120° 对齐」这一个角度,
     *   系链方向本来就端正时等于没得选。CC-CN3BPj3tP / CC-q2c8w1lub (aza-Pudovik 双苄酯)
     *   的 N9-C10 × O26-C27 交叉就卡在这: 只需把苄基苯环绕 P-O 支点转 20~40° 就能消掉,
     *   但候选集里压根没有这个角度。只扫「交叉键涉及原子所在」的环系, 4 个环系也不会爆。 */
    if (c0 > 0 && [...S].some(a => crossAtoms.has(a)))
      for (const center of [piv, ipso]) for (const deg of SWEEP_ANGLES){
        const p2 = xy.map(p => [p[0], p[1]]);
        const th = deg * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
        const px = p2[center][0], py = p2[center][1];
        for (const a of S){
          const vx = p2[a][0]-px, vy = p2[a][1]-py;
          p2[a] = [px + ca*vx - sa*vy, py + sa*vx + ca*vy];
        }
        cands.push({ b: _prpSetXY(blk, p2), pivot: piv, others });
      }
  }
  /* 追加多环系联合候选(翻面 bitmask × 全体外推), 修"过近原子分属两个环系"的历史缺陷。 */
  try { for (const g of _prpGlobalCandidates(blk, xy, bonds, adj, sysList, med)) cands.push(g); } catch(e){}
  /* 追加卤代烷基( CF3/CCl3 )端基扭转候选, 修两个 CF3 的 F-F 冲突。 */
  if (nb0 < NEAR || c0 > 0){
    try { for (const g of _prpHaloTwistCandidates(blk, xy, P)) cands.push(g); } catch(e){}
  }
  /* 联合小角度旋转候选: 修"红框系链过长"——只转一个环系、只推另一个, 比两个一起推更短。 */
  try { for (const g of _prpJointRotateCandidates(blk, xy, bonds, adj, sysList, med)) cands.push(g); } catch(e){}
  /* 极端分子: 只旋转/外推冲突涉及的那两个环系, 6 个环系也不会组合爆炸。 */
  try { for (const g of _prpConflictRotateCandidates(blk, xy, bonds, adj, sysList, med)) cands.push(g); } catch(e){}
  /* ★ 2026-12-04 冲突键切分旋转: 交叉的那根键如果落在"链+环"取代基的**系链**上
   *   (如苄酯 P-O-CH2-Ph 的 O-CH2), 它既不在任何单点挂环体系里, 也不是端基 ——
   *   上面所有环系旋转都推不动它。CC-CN3BPj3tP 的 N8-C9 × O25-C26 就卡在这,
   *   单环系任意角度+外推穷举全部无解。
   *   做法: 沿该键把分子切成两半, 取较小的一半(通常就是那个取代基)绕键端旋转 ——
   *   键本身长度不变, 只把挡住的那部分整体转开。每个交叉键 144 档(72 角 × 2 端)。 */
  if (c0 > 0){
    const sideOf = (u, v) => {
      const seen = new Set([u]), st = [v];
      seen.add(v);
      while (st.length){
        const x = st.pop();
        for (const y of adj[x]) if (!seen.has(y)){ seen.add(y); st.push(y); }
      }
      seen.delete(u);
      return seen;
    };
    for (let i = 0; i < bonds.length; i++) for (let j = i+1; j < bonds.length; j++){
      const [a, b] = bonds[i], [e, f] = bonds[j];
      if (a === e || a === f || b === e || b === f) continue;
      if (!_prpSegX(xy[a], xy[b], xy[e], xy[f])) continue;
      for (const [u, v] of [[a, b], [e, f]]){
        const part = sideOf(u, v);
        if (!part.size || part.size > nA - part.size) continue;   // 只转小的一半
        /* 全圆 5° 扫描: CC-CN3BPj3tP 的正解恰好是 −130°, 15° 网格只取到 −135/−120,
         *   两者都把 nb 压到 0.60(过不了"不劣化 0.08"这一关), 于是全被淘汰。
         *   每个交叉键 72 档 × 2 端, 相对已有的 3790 条候选只是零头。 */
        for (let deg = -180; deg < 180; deg += 5){
          const p2 = xy.map(p => [p[0], p[1]]);
          const th = deg * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
          const px = p2[u][0], py = p2[u][1];
          for (const x of part){
            const vx = p2[x][0]-px, vy = p2[x][1]-py;
            p2[x] = [px + ca*vx - sa*vy, py + sa*vx + ca*vy];
          }
          cands.push({ b: _prpSetXY(blk, p2), pivot: u, others: [] });
        }
      }
    }
  }
  const keep = [];
  const nearCase = (c0 === 0 && nb0 < NEAR);          // 纯"原子过近"(无交叉)的分子
  for (const { b: cand, pivot, others } of cands){
    let Q; try { Q = _prpParseV2000(cand); } catch(e){ continue; }
    const qxy = _prpXYOf(Q);
    if (!qxy) continue;
    const cb = _prpCrossCount(qxy, bonds);
    const qnb = _prpMinNB(qxy, bonds, nA);
    if (nearCase){
      /* 过近分子: 候选必须不引入交叉、nb 明显改善且达标。 */
      if (cb > 0) continue;
      if (qnb < NEAR || qnb < nb0 + 0.05) continue;
    } else {
      /* 交叉分子: 必须严格减少交叉, 且 nb 不劣化(硬线 0.40 = 上线闸门线)。
       * ★ 2026-12-04 原为 `qnb < nb0 - 1e-6` 一律拒绝, 太死: 把交叉转开时相邻基团靠近
       *   0.01 就整条候选作废, 于是"交叉换微幅靠近"永远换不成。放开到最多 0.08 的劣化,
       *   硬线仍是闸门的 0.40。 */
      if (cb >= c0) continue;
      if (qnb < 0.40 || qnb < nb0 - 0.08) continue;
    }
    /* 外推的硬上限: 系链键拉到 >2.6 倍中位就是"游丝", 图上比原来的缺陷还难看。 */
    const cds = bonds.map(([a, c]) => Math.hypot(qxy[a][0]-qxy[c][0], qxy[a][1]-qxy[c][1]));
    const cmed = cds.slice().sort((p, q) => p-q)[(cds.length/2)|0] || 1;
    /* ★ 必须用真正的最长键, 不能写 cds[cds.length-1]: cds 没排序, 那只是"最后一根键"!
     *   2026-11-26 踩过: 写错后长键上限形同虚设, 3.2 倍"游丝键"被当合格坐标选中, GATE FAIL。 */
    const bmax = Math.max(...cds) / cmed;
    if (bmax > 2.59) continue;
    /* 同样不许把键压短(2026-12-04): 外推/翻面的位移只沿系链方向加长, 但翻面后相邻环系
     *   互相挤压会把某根键压到 0.6 倍 —— CC-JEHo8e40A 就是这样从 bmin=1.000 掉到 0.602 的。
     *   闸门 FAIL 线是 0.70, 这里提前拦掉。 */
    const bmin = Math.min(...cds) / cmed;
    if (bmin < 0.70) continue;
    let sc; try { sc = _prpScoreBlk(cand); } catch(e){ continue; }
    if (!(sc <= 600)) continue;                        // 极端扭曲(系链被拉爆)宁可不选
    /* 键角偏差: 所有悬挂环系支点处三个键与 120° 的差之和。用户明确要求"角度弄成120度"。 */
    const ang = _prpCrowdAng(qxy, adj, sysList);
    keep.push({ b: cand, cb, sc, ang, qnb, bmax });
  }
  if (!keep.length) return blk;
  /* ★ 字典序(2026-11-27): 交叉数 → 键角是否仍近似 120°(总偏差≤24°) → 最长键比(越短越好看)
   *   → 角偏差 → 总分。旧版把全局候选的 ang 当 0, 会为了 120° 选中 2.0 倍游丝键。 */
  /* ★ 2026-11-27 二次修正: 只看键长比会把 nb=0.404 的候选选上, 两个环贴到视觉相撞。
   *   先要求 nb>=0.50 才算"看得过去", 再要求支点角总偏差<=36°, 然后才比键长。 */
  const angRank = v => (v.ang <= 36 ? 0 : 1);
  const nbRank  = v => (v.qnb >= 0.50 ? 0 : 1);
  if (nearCase) keep.sort((x, y) => (x.cb - y.cb) || (nbRank(x)-nbRank(y)) || (angRank(x)-angRank(y)) || (y.qnb - x.qnb) || (x.ang - y.ang) || (x.sc - y.sc));
  else keep.sort((x, y) => (x.cb - y.cb) || (nbRank(x)-nbRank(y)) || (angRank(x)-angRank(y)) || (x.bmax-y.bmax) || (x.ang - y.ang) || (x.sc - y.sc));
  const best = keep[0];
  if (globalThis.__PRP_DBG) console.log('[prp] crowding: cross', c0, '->', best.cb, '| nb', nb0.toFixed(2), '->', best.qnb.toFixed(2), '| ang', best.ang.toFixed(1), '| score', _prpScoreBlk(blk).toFixed(1), '->', best.sc.toFixed(1));
  return best.b;
}

/* ★ 2026-11-28: 标签压线修复。常规指标(交叉/键长/原子间距/环角)全过时, 带字母的端基
 *   原子仍可能把字形压在邻环键线上 —— 实测 2,6-二甲基-4-联苯 DHP 的羰基 O 净空只有
 *   0.358×中位键长, 肉眼就是"遮挡严重"。纯靠 A/E 打分选坐标修不了: 两套坐标一套键长
 *   完美但压线, 另一套净空 0.699 却有 2.53 倍游丝键。
 *   做法: 只在净空 < 0.70 时启用, 把涉及冲突键的悬挂环系与其它环系成对做小角度旋转
 *   (绕 ipso 或支点), 逐候选复核净空/交叉/非键距离/键长/环角, 全部达标才换坐标。
 *   绝大多数分子净空 >= 0.70, 在这里零成本原样返回, 故不会动到历史渲染结果。 */
const LABEL_GAP_MIN = 0.68;   // 目标 0.70; 留 0.02 浮点余量, 否则 0.6999 会被误判不合格
function _prpFixLabelGap(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  if (!(nA > 3)) return blk;
  const xy = _prpXYOf(P);
  if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return blk;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const info = _prpLabelGapInfo(P, xy, med, adj, bonds);
  globalThis.__PRP_LAST_FIXINFO = { gap: +info.gap.toFixed(3), fixed: false };
  if (info.gap >= LABEL_GAP_MIN || !info.bond) return blk;
  let sysList = [];
  try { sysList = _prpPendantSystems(adj, nA); } catch(e){ sysList = []; }
  /* 无环系时后面仍可用"非环端基旋转"修复, 不能在这里提前返回。 */
  const infos = sysList.map(s => {
    const piv = adj[s.ipso].find(a => !s.S.has(a));
    return { S: s.S, ipso: s.ipso, piv, ring: s.ring };
  }).filter(d => d.piv !== undefined);
  if (!infos.length) return blk;
  /* 冲突键落在哪个环系上, 就只把它作为焦点与其他环系配对; 找不到焦点时退化为全体配对。 */
  const focus = new Set();
  for (const a of info.bond) for (let i = 0; i < infos.length; i++) if (infos[i].S.has(a)) focus.add(i);
  if (!focus.size) for (let i = 0; i < infos.length; i++) focus.add(i);
  const ops = [];
  const rot = (q, atoms, centerIdx, deg, shift) => {
    const th = deg * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
    /* 必须用 q 的当前支点: 两个嵌套环系连续旋转时, 第二个环系的 ipso 已被第一个旋转搬走,
     *   绕原始 xy 支点转会把键长/几何弄歪, 也搜不到"母核不动、只摆苯环"的平正解。 */
    const px = q[centerIdx][0], py = q[centerIdx][1];
    for (const a of atoms){
      const vx = q[a][0]-px, vy = q[a][1]-py;
      q[a] = [px+ca*vx-sa*vy + (shift ? shift[0] : 0), py+sa*vx+ca*vy + (shift ? shift[1] : 0)];
    }
  };
  const angles = [-90,-60,-45,-30,-20,-10,-5,5,10,20,30,45,60,90];
  const centers = ['ipso','piv'];
  /* 标准画法: 悬挂环系的挂键应落在支点两条环键的角平分线上(等价 120°)。
   * 先把每个环系"精确对齐"的旋转角算出来, 作为候选; 离散角度表容易差 5°~10°。 */
  const idealDeg = d => {
    if (!d.ring || d.ring.size < 5) return null;
    const others = adj[d.piv].filter(a => a !== d.ipso);
    if (others.length !== 2) return null;
    const u1 = [xy[others[0]][0]-xy[d.piv][0], xy[others[0]][1]-xy[d.piv][1]];
    const u2 = [xy[others[1]][0]-xy[d.piv][0], xy[others[1]][1]-xy[d.piv][1]];
    const l1 = Math.hypot(u1[0],u1[1]), l2 = Math.hypot(u2[0],u2[1]);
    if (!(l1 > 1e-6 && l2 > 1e-6)) return null;
    const ideal = Math.atan2(-(u1[1]/l1+u2[1]/l2), -(u1[0]/l1+u2[0]/l2));
    const cur = Math.atan2(xy[d.ipso][1]-xy[d.piv][1], xy[d.ipso][0]-xy[d.piv][0]);
    let delta = (ideal - cur) * 180 / Math.PI;
    while (delta > 180) delta -= 360;
    while (delta < -180) delta += 360;
    return delta;
  };
  const ideals = infos.map(d => ({ d, deg: idealDeg(d) })).filter(x => x.deg !== null && Math.abs(x.deg) > 1e-6);
  for (const { d, deg } of ideals)
    ops.push([{ atoms: d.S, center: d.piv, deg }]);
  for (let i = 0; i < ideals.length; i++) for (let j = i+1; j < ideals.length; j++)
    ops.push([{ atoms: ideals[i].d.S, center: ideals[i].d.piv, deg: ideals[i].deg },
              { atoms: ideals[j].d.S, center: ideals[j].d.piv, deg: ideals[j].deg }]);
  const sysOpt = (i, center, deg) => ({
    atoms: infos[i].S, center: center === 'ipso' ? infos[i].ipso : infos[i].piv, deg
  });
  /* 单环系旋转 */
  for (let i = 0; i < infos.length; i++) for (const center of centers) for (const deg of angles)
    ops.push([sysOpt(i, center, deg)]);
  /* 焦点环系 × 其他环系; 环系多时只取与标签原子最近的 4 个, 防组合爆炸。 */
  const others = infos.map((_,i)=>i).filter(i=>!focus.has(i))
    .sort((x,y)=>{
      const dx = Math.min(...[...infos[x].S].map(a=>Math.hypot(xy[a][0]-xy[info.atom][0],xy[a][1]-xy[info.atom][1])));
      const dy = Math.min(...[...infos[y].S].map(a=>Math.hypot(xy[a][0]-xy[info.atom][0],xy[a][1]-xy[info.atom][1])));
      return dx-dy;
    }).slice(0,4);
  for (const i of focus) for (const j of others) for (const c1 of centers) for (const c2 of centers) for (const d1 of angles) for (const d2 of angles)
    ops.push([sysOpt(i,c1,d1), sysOpt(j,c2,d2)]);
  /* ★★ 2026-12-04 焦点环系内部配对: 冲突原子(如酯羰基 O)不在任何环系里时 focus 会覆盖全部
   *   环系, 上面那条 `focus × others` 因为 others 为空而一条都不生成 —— 双环系分子由此白白
   *   浪费整个组合空间。实测 CC-cdCPXpuJx 正解是 sys1@ipso −10° + sys0@ipso −60°, 被这条漏洞
   *   吃掉后只能回退原坐标(净空 0.09, 闸门判死)。
   *   ★ 只在 others 为空时补 —— 否则含 6 个 CF3 的拥挤分子会多出上万条候选, 单张渲染从
   *   0.15 s 涨到 1.2 s, 卡片首屏直接卡住(实测分片 100)。others 非空时上面那条已经覆盖。 */
  const fArr = [...focus];
  if (!others.length && fArr.length >= 2)
    for (let x = 0; x < fArr.length; x++) for (let y = x+1; y < fArr.length; y++)
      for (const c1 of centers) for (const c2 of centers) for (const d1 of angles) for (const d2 of angles)
        ops.push([sysOpt(fArr[x],c1,d1), sysOpt(fArr[y],c2,d2)]);
  /* 旋转 + 沿挂键外推: 纯旋转对某些对称取代基无解, 小幅外推能把整个基团挪离键线。 */
  for (const d of infos){
    const ux = xy[d.ipso][0]-xy[d.piv][0], uy = xy[d.ipso][1]-xy[d.piv][1];
    const ul = Math.hypot(ux, uy);
    if (!(ul > 1e-6)) continue;
    for (const deg of angles) for (const k of [0.2,0.4,0.6,1.0]){
      const sh = [ux/ul*med*k, uy/ul*med*k];
      ops.push([{ atoms: d.S, center: d.ipso, deg, shift: sh }]);
    }
    /* 纯拉长(不旋转): 用户 2026-11-28 规则「拥挤的官能团拉长键来处理」——
     *   方向已经端正时, 宁可把挂键拉长, 也不要再转环。 */
    for (let k = 0.1; k <= 1.6; k += 0.1){
      const sh = [ux/ul*med*k, uy/ul*med*k];
      ops.push([{ atoms: d.S, center: d.ipso, deg: 0, shift: sh }]);
    }
  }
  /* ★ 非环端基旋转: 磺酸/酯/叔丁基等不在任何环系里, 环系旋转救不了它们。
   *   把"只通过一根键挂在环上的整个取代基"绕挂点(或取代基第一 atom)刚性旋转。 */
  const ringAtoms = new Set();
  for (const t of [5,6,7]){
    let rs; try { rs = _prpFindRings(adj, nA, t); } catch(e){ rs = []; }
    for (const r of rs) for (const a of r) ringAtoms.add(a);
  }
  const seen = new Set();
  for (let i = 0; i < nA; i++){
    if (ringAtoms.has(i) || seen.has(i)) continue;
    const comp = [], stack = [i]; seen.add(i);
    while (stack.length){
      const v = stack.pop(); comp.push(v);
      for (const w of adj[v]) if (!ringAtoms.has(w) && !seen.has(w)){ seen.add(w); stack.push(w); }
    }
    const attach = new Set();
    for (const a of comp) for (const w of adj[a]) if (ringAtoms.has(w)) attach.add(w);
    if (attach.size !== 1) continue;
    const anchor = [...attach][0];
    const first = adj[anchor].find(a => comp.indexOf(a) >= 0);
    for (const c of [anchor, first].filter(a => a !== undefined)) for (const deg of angles)
      ops.push([{ atoms: new Set(comp), center: c, deg }]);
    if (first !== undefined){
      const ux = xy[first][0]-xy[anchor][0], uy = xy[first][1]-xy[anchor][1];
      const ul = Math.hypot(ux, uy);
      if (ul > 1e-6) for (const deg of angles) for (const k of [0.2,0.4,0.6,1.0]){
        const sh = [ux/ul*med*k, uy/ul*med*k];
        ops.push([{ atoms: new Set(comp), center: first, deg, shift: sh }]);
      }
    }
  }
  /* 末端卤素/氧原子单独绕挂点扭转: Br/I 挂在与冲突键相邻的环碳上, 或 CF3 里的 F 互相
   *   贴住时, 整个基团刚性旋转不会改变内部相对位置, 只有把那一个端基自己转开才有解。 */
  const symOf = k => ((P.atomLines[k]||'').trim().split(/\s+/)[3] || '');
  /* ★ 2026-11-28 用户反馈「歪歪扭扭，主体结构平正一点」: 旧版只按总分选坐标, 会为了
   *   0.01 分的微弱优势把整个母核环转 60°。这里给每个候选记"主体环位移":
   *   中心性最高的环(环原子度数 + 杂原子加权最大的那个)位移必须优先小, 其次所有环的总位移。
   *   这样只转悬挂苯环/端基就能达标时, 绝不会去动母核。 */
  const allRings = [];
  for (const t of [5,6,7]){
    let rs; try { rs = _prpFindRings(adj, nA, t); } catch(e){ rs = []; }
    for (const r of rs) allRings.push(r);
  }
  let coreRing = null, coreScore = -1;
  for (const r of allRings){
    let sc = 0;
    for (const a of r){ sc += adj[a].length; const s = symOf(a); if (s && s !== 'C' && s !== 'H') sc += 3; }
    if (sc > coreScore){ coreScore = sc; coreRing = r; }
  }
  if (globalThis.__PRP_DBG) console.log('[prp] core ring', coreRing, 'score', coreScore,
    '| systems', infos.map(d => ({ ipso: d.ipso, piv: d.piv, ring: d.ring && d.ring.size })));
  const ringAtomsAll = new Set();
  for (const r of allRings) for (const a of r) ringAtomsAll.add(a);
  const shapeOf = q => {
    let core = 0, ring = 0;
    if (coreRing) for (const a of coreRing){
      const d = Math.hypot(q[a][0]-xy[a][0], q[a][1]-xy[a][1]) / med;
      if (d > core) core = d;
    }
    for (const a of ringAtomsAll){
      const d = Math.hypot(q[a][0]-xy[a][0], q[a][1]-xy[a][1]) / med;
      if (d > ring) ring = d;
    }
    return [core <= 0.02 ? 0 : (core <= 0.10 ? 1 : (core <= 0.30 ? 2 : 3)), +ring.toFixed(2)];
  };
  /* 轴向端正度: 悬挂环系的挂键越贴近水平/垂直轴越"端正"(用户手绘参照即竖直向上)。
   * 拥挤时先选轴向误差小的坐标, 再考虑拉长键, 最后才是总分。 */
  const axisOf = q => {
    let total = 0, n = 0;
    for (const d of infos){
      if (!d.ring || d.ring.size < 5) continue;
      const others = adj[d.piv].filter(a => a !== d.ipso);
      if (others.length !== 2) continue;
      const u1 = [q[others[0]][0]-q[d.piv][0], q[others[0]][1]-q[d.piv][1]];
      const u2 = [q[others[1]][0]-q[d.piv][0], q[others[1]][1]-q[d.piv][1]];
      const l1 = Math.hypot(u1[0],u1[1]), l2 = Math.hypot(u2[0],u2[1]);
      if (!(l1 > 1e-6 && l2 > 1e-6)) continue;
      const ix = -(u1[0]/l1+u2[0]/l2), iy = -(u1[1]/l1+u2[1]/l2), il = Math.hypot(ix,iy);
      const vx = q[d.ipso][0]-q[d.piv][0], vy = q[d.ipso][1]-q[d.piv][1], vl = Math.hypot(vx,vy);
      if (!(il > 1e-6 && vl > 1e-6)) continue;
      let cs = (ix*vx+iy*vy)/(il*vl);
      cs = Math.max(-1, Math.min(1, cs));
      total += Math.acos(cs) * 180 / Math.PI; n++;
    }
    return +(total / (n || 1)).toFixed(1);
  };
  for (let i = 0; i < nA; i++){
    const s = symOf(i);
    if (s === 'C' || s === 'H' || !s || adj[i].length !== 1) continue;
    for (const deg of angles) ops.push([{ atoms: new Set([i]), center: adj[i][0], deg }]);
  }
  if (!ops.length) return blk;
  /* ★★ 2026-12-04 两档兜底(修「整池丢弃退回原坐标」): 极端拥挤分子(1,4-DHP 母核 +
   *   3 个悬挂苯环 + 2 个羧基, 其中一环带邻位 CF3/卤素) 全局最优净空只有 0.55~0.68,
   *   旧版一旦够不到 0.68 就把整个候选池丢掉、原样返回初始坐标(实测 0.31, 闸门 0.50 判死)。
   *   现在先把全部候选的净空算一遍取极大值: 够 0.68 就仍按 0.68 选(行为与旧版逐字等价),
   *   够不到就降到 0.55 选 —— 只影响「原本一条都没修成」的分子, 已修到 ≥0.68 的一律不动。
   *   净空计算最贵(候选 3000+), 故缓存进 gaps[], 避免二档重算。 */
  const gaps = new Array(ops.length);
  let maxG = 0;
  for (let oi = 0; oi < ops.length; oi++){
    const q = xy.map(p => [p[0], p[1]]);
    for (const { atoms, center, deg, shift } of ops[oi]) rot(q, atoms, center, deg, shift);
    /* ★ 先在坐标层做净空预筛: 绝大多数候选一眼不合格, 不必构造/解析 molblock。
     *   2026-11-28 实测不预筛时每张缺陷分子要多花近 1 秒, 会拖慢卡片首屏。 */
    const g = _prpLabelGapInfo(P, q, med, adj, bonds).gap;
    gaps[oi] = g;
    if (g > maxG) maxG = g;
  }
  const floorMain0 = maxG >= LABEL_GAP_MIN ? LABEL_GAP_MIN : 0.55;
  /* ★★ 2026-12-04 逐级放宽: 旧版只有一个下限, 候选若全部倒在"交叉/过近/键长比/环角/总分"
   *   上就一条都留不下, 直接回退原坐标(净空 0.09, 闸门判死)。实测 CC-cdCPXpuJx 的全局最优
   *   零交叉解净空 0.525, 只差 0.025 被 0.55 挡死; CC-4qQIDzT8i 更是净空能到 0.859, 但那 7 条
   *   全带交叉 —— 一个固定下限对这两类分子都无解。而闸门硬线是 0.50。
   *   这里改成阶梯 [0.68 → 0.55 → 0.52 → 0.50], 高门槛先跑, 一个都没活下来才降一档;
   *   第一档找到解就 break, 与旧版逐字等价, 只有「旧版一条都没修成」的分子才会用到低档。
   * ★ 末尾再垫一档「尽力而为」: 下限 = 原净空 + 0.02。多氟 1,4-DHP 那种立体上就摆不开的分子
   *   (CC-Nd3HmXnUM 全局最优只有 0.498), 至少把 0.09 级灾难换成一等等的最优解;
   *   +0.02 的门槛保证「没改善就绝不改坐标」, 不会为了零点几分的净空把环白转一遍。 */
  const tiers = [LABEL_GAP_MIN, 0.55, 0.52, 0.50].filter(f => maxG >= f);
  const bestEffort = +(info.gap + 0.02).toFixed(3);
  if (bestEffort < 0.50 && maxG >= bestEffort) tiers.push(bestEffort);
  let best = null, bestKey = null, floorMain = floorMain0;
  const dbg = globalThis.__PRP_DBG ? { ops: ops.length, maxGap: +maxG.toFixed(3), floor: floorMain0, gap: 0, cross: 0, nb: 0, ratio: 0, ring: 0, score: 0, tiers: [] } : null;
  for (const floor of tiers){
    floorMain = floor;
    if (dbg) dbg.tiers.push({ floor, gap: 0, cross: 0, nb: 0, ratio: 0, ring: 0, score: 0 });
    const t = dbg ? dbg.tiers[dbg.tiers.length-1] : null;
    for (let oi = 0; oi < ops.length; oi++){
      const op = ops[oi], g = gaps[oi];
      const stretchOnly = op.every(o => !o.deg);
      if (g < (stretchOnly ? Math.min(0.55, floor) : floor)) continue;
      if (dbg){ dbg.gap++; t.gap++; }
      const q = xy.map(p => [p[0], p[1]]);
      for (const { atoms, center, deg, shift } of op) rot(q, atoms, center, deg, shift);
      if (_prpCrossCount(q, bonds) > 0) continue;
      if (dbg){ dbg.cross++; t.cross++; }
      if (_prpMinNB(q, bonds, nA) < 0.40) continue;
      if (dbg){ dbg.nb++; t.nb++; }
      const cand = _prpSetXY(blk, q);
      const ratios = _prpBondRatios(cand);
      if (ratios.max > 2.59 || ratios.min < 0.70) continue;
      if (dbg){ dbg.ratio++; t.ratio++; }
      if (_prpRingAngOf(cand) > 8.0) continue;
      if (dbg){ dbg.ring++; t.ring++; }
      let sc; try { sc = _prpScoreBlk(cand); } catch(e){ continue; }
      if (!(sc <= 600)) continue;
      if (dbg){ dbg.score++; t.score++; }
      const ang = _prpCrowdAng(q, adj, sysList);
      const [coreRank, ringShift] = shapeOf(q);
      const axis = axisOf(q);
      /* 字典序(2026-11-28 用户定则): 主体环原位 → 挂键轴向端正 → 纯拉长键优先
       *   → 全体环位移 → 总分 → 支点角 → 净空 → 最长键。
     * 「先端正、拥挤再拉长键」优先于零点几分的总分差。 */
    const key = [coreRank, axis, stretchOnly ? 0 : 1, ringShift, sc, ang, -g, ratios.max];
    const tol = [0, 2, 0, 0.02, 1e-6, 1e-6, 1e-6, 1e-6];
    let take = !bestKey;
    if (!take) for (let k = 0; k < key.length; k++){
      if (key[k] < bestKey[k] - tol[k]){ take = true; break; }
      if (key[k] > bestKey[k] + tol[k]) break;
    }
    if (take){ best = cand; bestKey = key; }
    }
    /* 净空没变好就别动坐标(2026-12-04): 旧版只要候选过门线就换, 会出现「原 0.60 → 换成 0.56」
     *   这种纯劣化 —— 净空更差、环还白转了一圈。要求严格变好才收, 否则降档继续找。 */
    if (best && -bestKey[6] <= info.gap + 1e-9){ best = null; bestKey = null; }
    if (best) break;   /* 本档已找到合格解, 不再降档 */
  }
  globalThis.__PRP_LAST_FIXINFO = {
    gap: +info.gap.toFixed(3), fixed: !!best,
    after: best ? +(-bestKey[6]).toFixed(3) : +info.gap.toFixed(3),
    floor: floorMain,
    coreRank: best ? bestKey[0] : null,
    axis: best ? bestKey[1] : null,
    stretchOnly: best ? bestKey[2] === 0 : null
  };
  if (dbg)
    console.log('[prp] label gap', info.gap.toFixed(3), '->', best ? (-bestKey[6]).toFixed(3) : 'NO FIX',
      '| floor', floorMain, '| key', best && bestKey, '| 候选', JSON.stringify(dbg));
  return best || blk;
}

/* ── CF3 缩写兜底(2026-12-04) ─────────────────────────────────────────────
 * 起因: 分片 100 的多氟 1,4-DHP 库 —— N-(2-硝基苯基)-2,6-双(三氟甲基)-4-芳基-
 *   1,4-二氢吡啶-3,5-双(三氟乙酰), 45 个原子里 19 个是带字母的杂原子(O/F/N)。
 *   240×190 的卡片上无论怎么翻环、外推、切键旋转都摆不开: 1797 个候选坐标的
 *   全局最优净空只有 0.03(渲染器目标 0.68, 闸门线 0.45), 还带 3 处键线交叉。
 *   这不是"再调调参就能救"的问题, 是 19 个字挤一屏的固有密度。
 * 结论: 这类分子在化学上本来就该写成 CF3 缩写(ChemDraw / CAS / 期刊一律如此),
 *   缩写不是省略结构, 而是标准画法。做法:
 *     ① 找「C 连 3 个端基 F」的基团(该判据自动排除环内碳: 环碳必有 ≥2 个非 F 邻居);
 *     ② 删掉 3 个 F 和 3 根 C–F 键, 保留碳作锚点, 其余键的键级/立体列逐字保留;
 *     ③ 属性行(M CHG / M RAD / M ISO)按新原子号重排 —— 漏掉就会把 [N+](=O)[O-]
 *        画成中性 N(五价), RDKit 直接解析失败;
 *     ④ 出图时用 get_svg_with_highlights 的 atomLabels 把锚点画成 "CF3",
 *        RDKit 自己会把键截短到字形边、并把标签排在原子位置上。
 * ★ 只在「展开画法净空 < 0.45」时才启用, 其余分子的写法一个像素都不变。
 *   缩写后原子数骤减, 再跑一遍拥挤/净空修复, 一般能到 0.6~1.4。 */
function _prpAbbrevCF3(blk){
  if (!blk) return null;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return null; }
  const nA = P.nAtoms | 0, nB = P.nBonds | 0;
  if (!(nA > 4)) return null;
  const L = blk.split('\n');
  const sym = [], xy = [];
  for (let i = 0; i < nA; i++){
    const t = (L[4+i] || '').trim().split(/\s+/);
    xy.push([+t[0], +t[1]]); sym.push(t[3] || '');
  }
  /* ★ 键表必须带上原始行字符串: _prpBondsOf 会把非法键滤掉, 一旦有滤掉的, 用数组下标去取
   *   bondLines[k] 就会整体错位 —— 那会把每根键的键级(单/双/三)张冠李戴。 */
  const bonds = [];
  for (let k = 0; k < (P.nBonds|0); k++){
    const s = P.bondLines[k] || '';
    const m = /^\s*(\d+)\s+(\d+)/.exec(s);
    if (!m) continue;
    const a = +m[1]-1, c = +m[2]-1;
    if (!(a >= 0 && a < nA && c >= 0 && c < nA) || a === c) continue;
    bonds.push({ a, b: c, raw: s });
  }
  const adj = Array.from({length: nA}, () => []);
  for (const t of bonds){ adj[t.a].push(t.b); adj[t.b].push(t.a); }
  /* ① 找 CF3 基团 */
  const groups = [];
  for (let i = 0; i < nA; i++){
    if (sym[i] !== 'C') continue;
    const nb = adj[i];
    if (nb.length !== 4) continue;
    const fs = nb.filter(j => sym[j] === 'F');
    if (fs.length !== 3) continue;
    if (!fs.every(j => adj[j].length === 1)) continue;   // 三个 F 必须都是端基
    groups.push({ c: i, fs });
  }
  if (!groups.length) return null;
  /* ② 删原子 + 重编号 */
  const del = new Set();
  for (const g of groups) for (const j of g.fs) del.add(j);
  const map = new Map(), keep = [];
  for (let i = 0; i < nA; i++){ if (del.has(i)) continue; map.set(i, keep.length); keep.push(i); }
  const keptBonds = [];
  for (const t of bonds){
    if (del.has(t.a) || del.has(t.b)) continue;
    keptBonds.push(t);
  }
  const out = [L[0], L[1], L[2]];
  out.push(String(keep.length).padStart(3) + String(keptBonds.length).padStart(3) + (L[3] || '').slice(6));
  for (const i of keep) out.push(L[4+i]);
  for (const t of keptBonds)
    out.push(String(map.get(t.a)+1).padStart(3) + String(map.get(t.b)+1).padStart(3) + (t.raw || '').slice(6));
  /* ③ 属性行重排(只认 CHG/RAD/ISO, 其余原样)。起点必须是"原子块+键块之后", 即 4+nA+nB */
  for (let i = 4 + nA + nB; i < L.length; i++){
    const s = L[i] || '';
    const m = /^M  (CHG|RAD|ISO)\s+(\d+)(.*)$/.exec(s);
    if (!m){ continue; }
    const n = +m[2], nums = m[3].trim().split(/\s+/).filter(Boolean);
    const pairs = [];
    for (let k = 0; k < n; k++){
      const a = +nums[k*2], v = +nums[k*2+1];
      if (!isFinite(a) || !map.has(a-1)) continue;
      pairs.push([map.get(a-1)+1, v]);
    }
    if (!pairs.length) continue;
    let line = 'M  ' + m[1] + String(pairs.length).padStart(3);
    for (const [a, v] of pairs) line += String(a).padStart(4) + String(v).padStart(4);
    out.push(line);
  }
  out.push('M  END');
  /* ④ 标签表(atomLabels 的键是 0 基原子号) */
  const labels = {};
  for (const g of groups) labels[map.get(g.c)] = 'CF3';
  return { blk: out.join('\n'), labels, n: groups.length };
}
/* 缩写标签的**字形盒**度量(RDKit 的 atomLabels 一律水平居中排布):
 *   实测墨迹尺寸 单字符 0.255~0.275 宽 × 0.425~0.465 高(×中位键长),
 *   "CF3" 三字符 ≈ 0.70~0.78 宽 → 半宽 0.40、半高 0.24; 单字半边 0.15。
 * 返回最差裕量(≥0 表示不压): 盒与「非键合键线段」相交记负值, 盒与「别的原子标签」相撞也记负值。
 * ★ 为什么要单独量: _prpLabelGapInfo 只看「原子中心 → 键线段」, 对单字符够用,
 *   但 "CF3" 横向伸出去 0.87 —— 实测 CC-a3npqwIMl 缩写后原子净空 0.594 很漂亮,
 *   字却压到了硝基的 O 上。 */
function _prpAbbrevBoxMargin(P, xy, med, bonds, labels){
  const nA = P.nAtoms | 0;
  /* 实测(RDKit 出图, 密集分子 240×190): 单字符字形 0.255~0.275 宽 × 0.425~0.465 高(×中位键长),
   *   "CF3" 三字符 ≈ 0.70~0.78 宽 → 半宽 0.40、半高 0.24; 单字半边取 0.15。
   *   (旧口径 0.58×0.66 / 半边 0.33 是含了 RDKit 标签内边距的框, 比实际墨迹大 1.5 倍, 会把好解判死。) */
  const HX = 0.40, HY = 0.24, GH = 0.15;
  let worst = 9;
  const seg = (p, a, b) => { const vx=b[0]-a[0], vy=b[1]-a[1], wx=p[0]-a[0], wy=p[1]-a[1];
    const c1=vx*wx+vy*wy; if(c1<=0) return Math.hypot(wx,wy);
    const c2=vx*vx+vy*vy; if(c2<=c1) return Math.hypot(wx-vx,wy-vy);
    const t=c1/c2; return Math.hypot(wx-t*vx, wy-t*vy); };
  const segX = (p1,p2,p3,p4) => { const d=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
    const d1=d(p3,p4,p1), d2=d(p3,p4,p2), d3=d(p1,p2,p3), d4=d(p1,p2,p4);
    return ((d1>0&&d2<0)||(d1<0&&d2>0))&&((d3>0&&d4<0)||(d3<0&&d4>0)); };
  const inside = (p, cx, cy) => Math.abs(p[0]-cx) < HX*med && Math.abs(p[1]-cy) < HY*med;
  for (const k of Object.keys(labels)){
    const i = +k, cx = xy[i][0], cy = xy[i][1];
    /* ① 盒 vs 非键合键线段: 端点落盒内, 或穿过盒的四条边(等价: 与盒的水平/垂直中线相交需谨慎,
     *   这里直接做「端点在内」+「与盒四边线段真相交」两种判据) */
    const c1 = [cx-HX*med, cy-HY*med], c2 = [cx+HX*med, cy-HY*med],
          c3 = [cx+HX*med, cy+HY*med], c4 = [cx-HX*med, cy+HY*med];
    for (const [a, b] of bonds){
      if (a === i || b === i) continue;
      let m;
      if (inside(xy[a], cx, cy) || inside(xy[b], cx, cy)) m = -1;
      else if (segX(xy[a], xy[b], c1, c2) || segX(xy[a], xy[b], c2, c3) ||
               segX(xy[a], xy[b], c3, c4) || segX(xy[a], xy[b], c4, c1)) m = -1;
      else {
        /* 未相交: 取线段中点到盒边的最短距离(近似, 只用于「差一点点」的排序) */
        const dx = Math.max(Math.abs(xy[a][0]-cx) - HX*med, Math.abs(xy[a][0]-cx) - HX*med);
        m = Math.min(seg(c1, xy[a], xy[b]), seg(c2, xy[a], xy[b]),
                     seg(c3, xy[a], xy[b]), seg(c4, xy[a], xy[b])) / med;
        void dx;
      }
      if (m < worst) worst = m;
    }
    /* ② 盒 vs 其它原子标签的字形盒(逐轴分离) */
    for (let j = 0; j < nA; j++){
      if (j === i) continue;
      const s = (P.atomLines[j] || '').trim().split(/\s+/)[3] || '';
      if (s === 'C' || s === 'H' || !s) continue;
      const ox = Math.abs(xy[j][0]-cx)/med - (HX + GH), oy = Math.abs(xy[j][1]-cy)/med - (HY + GH);
      const m = Math.max(ox, oy);
      if (m < worst) worst = m;
    }
  }
  return worst;
}

/* 缩写标签被挤住时, 沿自身键方向把锚点往外推(端基原子, 推它不动任何其它原子)。
 * 每步 0.12×中位键长, 最多推到 2.2 倍键长, 一旦字形盒清空就停。 */
function _prpPushAbbrevLabels(blk, labels){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length>>1)];
  if (!(med > 0.2)) return blk;
  for (const k of Object.keys(labels)){
    const i = +k;
    const nb = bonds.filter(([a,b]) => a === i || b === i);
    if (nb.length !== 1) continue;                 // 只推端基锚点
    const [a, b] = nb[0], pv = (a === i) ? b : a;
    const vx = xy[i][0]-xy[pv][0], vy = xy[i][1]-xy[pv][1];
    const L0 = Math.hypot(vx, vy); if (!(L0 > 1e-6)) continue;
    const ux = vx/L0, uy = vy/L0;
    /* 沿途逐档记录: 中途某一步可能"恰好压在"某根键上, 但再走两步就清空了 ——
     *   所以不能一见交叉就停(实测那样会把 0.429 的解砍回 0.342), 要走到头再挑。 */
    let pick = null;
    for (let step = 1; step <= 14; step++){
      const tx = xy[i][0] + ux*0.12*med, ty = xy[i][1] + uy*0.12*med;
      if (Math.hypot(tx-xy[pv][0], ty-xy[pv][1]) > 2.2*med) break;
      xy[i] = [tx, ty];
      if (_prpCrossCount(xy, bonds) > 0) continue;
      const margin = _prpAbbrevBoxMargin(P, xy, med, bonds, labels);
      /* ★ 光"盒清空"不够(2026-12-04 用户: "将键长尽量拉长"): RDKit 会把键截短到字形边,
       *   锚点只推到刚清空时, 看得见的那截线只有 0.65 倍中位键长, 像断了一截。
       *   所以要求锚点距吸附原子 ≥1.45×中位(截短半个字 ~0.35 之后可见线 ≈1.1×, 与其余键齐平)。 */
      const dNow = Math.hypot(tx-xy[pv][0], ty-xy[pv][1]);
      if (margin >= 0 && dNow >= 1.45*med){ pick = [tx, ty]; break; }
      if (margin >= 0 && !pick) pick = [tx, ty];    // 兜底: 至少盒是清的, 别因为够不到 1.45 就整条放弃
    }
    if (!pick){
      /* 一路都不清空: 退回原位置, 后面交给验收判死 */
      xy[i] = [xy[i][0] - ux*0, xy[i][1] - uy*0];
      continue;
    }
    xy[i] = pick;
    P.atomLines[i] = xy[i][0].toFixed(4).padStart(10) + xy[i][1].toFixed(4).padStart(10)
                   + (P.atomLines[i] || '').slice(20);
    blk = _prpSetXY(blk, xy);
  }
  return blk;
}

/* 兜底「只推那个压线的端基标签」: 净空最差的是一个端基杂原子(O/F/N)时, 沿它唯一那根键
 * 往外挪 —— 端基挪动不牵动任何其它原子, 也不改变任何键角, 是零风险的修法。
 * 上限 1.9 倍中位键长(再长就成游丝); 沿途逐档走, 只收「零交叉且净空确有改善」的那一档
 *   (中途某步恰好压在键上很常见, 一见交叉就停会把正解砍掉)。只给缩写兜底链路用。 */
function _prpPushLabeledOut(blk, floor){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length>>1)];
  if (!(med > 0.2)) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  for (let it = 0; it < 6; it++){
    const info = _prpLabelGapInfo(P, xy, med, adj, bonds);
    if (!(info.gap < floor)) break;
    const i = info.atom;
    if (i < 0) break;
    const nb = adj[i];
    if (!nb || nb.length !== 1) break;                 // 非端基标签推不动, 放弃
    const pv = nb[0];
    const vx = xy[i][0]-xy[pv][0], vy = xy[i][1]-xy[pv][1];
    const L0 = Math.hypot(vx, vy); if (!(L0 > 1e-6)) break;
    const ux = vx/L0, uy = vy/L0;
    let bestG = info.gap, pick = null;
    for (let step = 1; step <= 14; step++){
      const tx = xy[i][0] + ux*0.07*med, ty = xy[i][1] + uy*0.07*med;
      if (Math.hypot(tx-xy[pv][0], ty-xy[pv][1]) > 1.9*med) break;
      xy[i] = [tx, ty];
      if (_prpCrossCount(xy, bonds) > 0) continue;
      const g = _prpLabelGapInfo(P, xy, med, adj, bonds).gap;
      if (g > bestG + 1e-6){ bestG = g; pick = [tx, ty]; }
    }
    if (!pick) continue;
    xy[i] = pick;
    P.atomLines[i] = xy[i][0].toFixed(4).padStart(10) + xy[i][1].toFixed(4).padStart(10)
                   + (P.atomLines[i] || '').slice(20);
    blk = _prpSetXY(blk, xy);
  }
  return blk;
}

/* 缩写块上「可转单键整段扫角」: 净空最差的是羰基 O / 硝基 O 这类**非环端基取代基**时,
 * 沿它挂靠的那根单键把整段转过去, 比沿键外推有效得多(外推方向往往正对着冲突键)。
 * 只转小的一半(≤14 个原子), 全圆 15° 步长; 每一项都要 交叉=0 / 原子不贴 / 键长合规 / 净空变好。
 * ★ 只给缩写兜底链路用 —— 正常分子走 _prpFixCrowding/_prpFixLabelGap, 那里有更细的取舍规则。 */
function _prpSweepRotatable(blk, floor, step){
  const STEP = step || 15;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  const xy0 = _prpXYOf(P); if (!xy0) return blk;
  const bonds = [], order = [];
  for (let k = 0; k < (P.nBonds|0); k++){
    const s = P.bondLines[k] || '';
    const m = /^\s*(\d+)\s+(\d+)/.exec(s);
    if (!m) continue;
    const a = +m[1]-1, c2 = +m[2]-1;
    if (!(a >= 0 && a < nA && c2 >= 0 && c2 < nA) || a === c2) continue;
    bonds.push([a, c2]);
    order.push(parseInt(s.slice(6,9), 10) || 1);
  }
  if (!bonds.length) return blk;
  const adj = Array.from({length: nA}, () => []);
  for (const [a,b] of bonds){ adj[a].push(b); adj[b].push(a); }
  const ds = bonds.map(([a,b]) => Math.hypot(xy0[a][0]-xy0[b][0], xy0[a][1]-xy0[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length>>1)];
  if (!(med > 0.2)) return blk;
  const base = _prpLabelGapInfo(P, xy0, med, adj, bonds);
  const cross0 = _prpCrossCount(xy0, bonds);
  if (!(base.gap < floor) && cross0 === 0) return blk;   // 净空够且没交叉 -> 不用转
  /* 原坐标的原子间距基线: 转键只准换净空, 不准把原子挤得更近(否则会出现
   *   "标签不压线了、两个萘环却叠在一起"的假改善 —— 分片 64 实拍过)。 */
  const nb0 = _prpMinNB(xy0, bonds, nA);
  const sideOf = (u, v) => {
    const seen = new Set([u, v]); const st = [v];
    while (st.length){ const x = st.pop(); for (const y of adj[x]) if (!seen.has(y)){ seen.add(y); st.push(y); } }
    seen.delete(u);
    return seen;
  };
  let bestBlk = blk, bestGap = base.gap, bestCross = cross0;
  let nRot = 0, nTried = 0;
  for (let k = 0; k < bonds.length; k++){
    if ((order[k] || 1) !== 1) continue;                    // 只转单键
    const [a, b] = bonds[k];
    if (adj[a].length < 2 || adj[b].length < 2) continue;    // 端基键只影响一个原子, 交给外推
    for (const [u, v] of [[a, b], [b, a]]){
      const part = sideOf(u, v);
      if (part.size < 2 || part.size > 14 || part.size > nA - part.size) continue;
      nRot++;
      for (let deg = -180; deg < 180; deg += STEP){
        nTried++;
        const q = xy0.map(p => [p[0], p[1]]);
        const th = deg*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
        const px = q[u][0], py = q[u][1];
        for (const x of part){
          const vx = q[x][0]-px, vy = q[x][1]-py;
          q[x] = [px + ca*vx - sa*vy, py + sa*vx + ca*vy];
        }
        const cq = _prpCrossCount(q, bonds);
        if (cq > bestCross) continue;                          // 交叉更多, 直接放弃
        /* 原子间距守卫分两档 —— 这是两次踩坑换来的:
         * ① 起点已低于闸门线(0.40)时, "不许劣化"会把**所有**候选筛掉, 转角搜索直接空转
         *    (分片 89 CC-wKR7rvAm4: nb0=0.269, 一次都没被接受)。故低于线时改为"必须真的抬高"。
         * ② **消交叉与保间距要分开定价**: 原来不分档, 一律要求 nbq >= nb0-0.02。当分子本来很松
         *    (如 CC-qPnC538aQ nb0=0.675)时, 这等于要求 nb>=0.655 —— 而闸门线只有 0.40,
         *    "用一点间距冗余换掉一处交叉"这种唯一可行的路被白白堵死, 两套种子都卡在原地不动。
         *    故: 交叉变少的候选只要求"仍过闸门线"; 交叉不变的候选才用"不许劣化"。
         *    中间态一旦退回闸门线以下就再也回不来(只接受单调改善), 所以仍要卡 0.40。 */
        const nbLim = (cq < bestCross) ? 0.40
                    : ((nb0 < 0.40) ? nb0 : Math.max(0.40, nb0 - 0.02));
        const nbq = _prpMinNB(q, bonds, nA, nbLim - 1e-9);     // 带阈值: 踩线即返回, 省掉大半个 O(nA²)
        if (nbq < nbLim) continue;
        /* 净空放在"构建候选块 / 量键长 / 量环角"**之前**算 —— 它带阈值早退, 大多数候选死在这一步,
         *   而 _prpSetXY/_prpBondRatios/_prpRingAngOf 都是要真花钱的。
         *   ★ 顺手修掉这里原来每转一个角度就把整份 molblock 重新 _prpParseV2000 一遍的浪费:
         *     坐标变了但原子行/键行没变, 直接用外层那个 P。 */
        let gGap;
        if (cq === bestCross){
          const g = _prpLabelGapInfo(P, q, med, adj, bonds, bestGap + 1e-6);
          if (!(g.gap > bestGap + 1e-6)) continue;
          gGap = g.gap;
        } else {
          gGap = _prpLabelGapInfo(P, q, med, adj, bonds).gap;   // 交叉更少, 必须拿到真值
        }
        const cand = _prpSetXY(blk, q);
        const rr = _prpBondRatios(cand);
        if (rr.min < 0.70 || rr.max > 2.59) continue;
        if (_prpRingAngOf(cand) > 8.0) continue;
        /* 目标: 先消交叉(交叉多的不要), 交叉一样才比净空 */
        bestCross = cq; bestGap = gGap; bestBlk = cand;
      }
    }
  }
  if (globalThis.__PRP_DBG) console.log('[sweep] rot', nRot, 'tried', nTried, 'gap', +base.gap.toFixed(3), '->', +bestGap.toFixed(3), '| 交叉', cross0, '->', bestCross);
  return bestBlk;
}

/* 只在「展开画法确实摆不开」时才缩写(净空 < 闸门线 0.45), 并保证缩写后确实更好;
 * 缩写块上再跑一遍拥挤/净空修复 —— 少 12 个 F 之后可动空间大得多。 */
function _prpAbbrevCF3IfHopeless(blk){
  if (!blk) return null;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return null; }
  const nA = P.nAtoms | 0;
  if (!(nA > 12)) return null;                  // 小分子不可能挤, 省掉一次全量度量
  const xy = _prpXYOf(P); if (!xy) return null;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return null;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length>>1)];
  if (!(med > 0.2)) return null;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const info0 = _prpLabelGapInfo(P, xy, med, adj, bonds);
  /* 触发条件: 标签净空不过线, **或**已经出现键线交叉 / 原子叠在一起。
   * 后两种原本拦不住 —— 分片 89 CC-wKR7rvAm4(邻-CF3 的 N-苯基 + 另一苯基叠在一起, nb 0.269,
   *   交叉 2)净空 0.63 很宽, 旧判据直接跳过缩写, 而那三个 F 恰恰是可动的空间。 */
  if (info0.gap >= 0.45 && _prpCrossCount(xy, bonds) === 0 && _prpMinNB(xy, bonds, nA) >= 0.40) return null;
  const ab = _prpAbbrevCF3(blk);
  if (!ab) return null;
  /* 缩写后原子数从 45 降到 33, 但**坐标还是按含 F 的老布局留下的** —— 蜂窝状的 F 空位会让
   * 布局依旧偏挤(实测 CC-tdRsFE1iQ 只从 0.245 抬到 0.292, 仍然不合格)。
   * 所以把缩写块重新送进 RDKit 出两套新坐标(depictor / coordgen), 连同原坐标一起做候选。 */
  const cands = [ab.blk];
  try {
    const mk = (coordgen) => {
      let mm = null;
      try { mm = RDKit.get_mol(ab.blk); } catch(e){ return null; }
      if (!mm) return null;
      try {
        if (coordgen){ mm.set_new_coords(true); return mm.get_molblock(); }
        return mm.get_new_coords();
      } catch(e){ return null; }
      finally { try { mm.delete(); } catch(e){} }
    };
    const b1 = mk(false); if (b1) cands.push(b1);
    const b2 = mk(true);  if (b2) cands.push(b2);
  } catch(e){}
  let best = null;
  const origBad = (_prpCrossCount(xy, bonds) > 0) || (_prpMinNB(xy, bonds, nA) < 0.40);
  /* 代价控制(2026-12-04): 候选顺序是「同一套种子的浅链 → 深链」, 一过 0.68 立刻收工。
   *   分片 100 实测 21.8% 的分子 >1s —— 但那是这条链路本来就有的代价(缩写+重排+转键),
   *   不是今天的改动带来的; 已用找环缓存把每次打分的环查找降到近似零。 */
  const fixUp = (c0, deep) => {
    let b = c0;
    try { b = _prpFixCrowding(b); } catch(e){}
    try { b = _prpFixLabelGap(b); } catch(e){}
    try { b = _prpFinalizeAcridoneCarbonyls(b); } catch(e){}
    try { b = _prpPushAbbrevLabels(b, ab.labels); } catch(e){}
    if (deep){
      b = _prpSweepRounds(b, 3, 15);
      if (_prpStillBad(b)) b = _prpSweepRounds(b, 3, 5);
      try { b = _prpPushAbbrevLabels(b, ab.labels); } catch(e){}
    }
    return b;
  };
  for (const c0 of cands){
    for (const deep of [false, true]){
      const b = fixUp(c0, deep);
      const r = _prpAbbrevVerdict(b, ab.labels, info0.gap, origBad);
      if (r && (!best || r.gap > best.gap)) best = r;
      if (best && best.gap >= 0.68) return best;   // 已到渲染器目标, 不必再试
    }
  }
  return best;
}
/* 通用「标签压线」兜底(2026-12-04): 不是 CF3 的病, _prpFixLabelGap 也没救回来时,
 * 再上两招零风险的: ① 可转单键整段扫角(把整个酯基/芳基转开) ② 端基标签沿键外推。
 * 只会动"净空 < 0.45 的分子", 且验收要求全套指标都进闸门线, 所以对已合格的分子零影响。
 * 起因: 分片 64 的 N-(2-硝基苯基)-2,6-双(萘-2-基)-1,4-二氢吡啶-3,5-二甲酸二乙酯 一族,
 *   50 个原子、4 个酯基 O + 硝基, _prpFixLabelGap 停在 0.322; 转开一个酯基就到 0.476。 */
function _prpLabelFallback(blk){
  if (!blk) return null;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return null; }
  const nA = P.nAtoms | 0;
  if (!(nA > 12)) return null;
  const xy = _prpXYOf(P); if (!xy) return null;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return null;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length>>1)];
  if (!(med > 0.2)) return null;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const info0 = _prpLabelGapInfo(P, xy, med, adj, bonds);
  const cross0 = _prpCrossCount(xy, bonds);
  if (info0.gap >= 0.45 && cross0 === 0) return null;
  /* 单轮扫角只转一个片段; 有几个交叉就要好几轮, 每轮都从当前最好解出发再转。
   * 先 15° 粗扫(快), 仍不过闸门再 5° 细扫 —— 实测有解正好落在 5° 网格上而 15° 错过
   *   (分片 89 CC-kDgE80woA: 干净的 355° 位置, 15° 只能取 0 / -15 都压线)。 */
  let b = _prpSweepRounds(blk, 3, 15);
  if (_prpStillBad(b)) b = _prpSweepRounds(b, 4, 5);
  let P2; try { P2 = _prpParseV2000(b); } catch(e){ return null; }
  const nA2 = P2.nAtoms | 0;
  const xy2 = _prpXYOf(P2); if (!xy2) return null;
  const b2 = _prpBondsOf(P2.bondLines, nA2);
  const ds2 = b2.map(([a,c]) => Math.hypot(xy2[a][0]-xy2[c][0], xy2[a][1]-xy2[c][1]));
  const med2 = ds2.slice().sort((p,q)=>p-q)[(ds2.length>>1)];
  if (!(med2 > 0.2)) return null;
  const adj2 = _prpBuildAdj(P2.bondLines, nA2);
  const info2 = _prpLabelGapInfo(P2, xy2, med2, adj2, b2);
  const dbg = globalThis.__PRP_DBG;
  const rej = (why) => { if (dbg) console.log('[gapfix] REJECT', why, '| gap', +info0.gap.toFixed(3), '->', +info2.gap.toFixed(3)); return null; };
  if (info0.gap < 0.45 && info2.gap < 0.45) return rej('仍不到 0.45');
  if (info2.gap < info0.gap - 0.02) return rej('净空被搞差');
  if (_prpCrossCount(xy2, b2) > 0) return rej('有交叉');
  const rr = _prpBondRatios(b); if (rr.min < 0.70) return rej('短键' + rr.min.toFixed(2));
  if (rr.max > 2.59) return rej('长键' + rr.max.toFixed(2));
  const ang = _prpRingAngOf(b); if (ang > 8.0) return rej('环角' + ang.toFixed(1));
  if (_prpMinNB(xy2, b2, nA2) < 0.40) return rej('原子过近');
  return { blk: b, gap0: info0.gap, gap: info2.gap };
}

/* 按闸门口径给一张坐标做全套体检(交叉 / 原子间距 / 标签净空 / 键长比 / 环角)。
 * 与 render_gate.js::measure 同口径, 任一项不过返回 null 或交回数值由调用方判。 */
function _prpGateCheck(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return null; }
  const nA = P.nAtoms | 0;
  const xy = _prpXYOf(P); if (!xy) return null;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (!bonds.length) return null;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length>>1)];
  if (!(med > 0.2)) return null;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const info = _prpLabelGapInfo(P, xy, med, adj, bonds);
  const rr = _prpBondRatios(blk);
  return { blk, cross: _prpCrossCount(xy, bonds), nb: _prpMinNB(xy, bonds, nA),
           gap: info.gap, rrMin: rr.min, rrMax: rr.max, ang: _prpRingAngOf(blk) };
}
function _prpGatePass(g){
  return !!g && g.cross === 0 && g.nb >= 0.40 && g.gap >= 0.45
      && g.rrMin >= 0.70 && g.rrMax <= 2.59 && g.ang <= 8.0;
}
/* 反复「转键 + 端基外推」: 每轮只动一个片段, 有几个缺陷就要几轮, 每轮都从上一轮的最好解出发。
 * step=15 粗扫(快), step=5 细扫(慢 3 倍, 只在前者救不回来时才用)。 */
function _prpSweepRounds(b, rounds, step){
  for (let rd = 0; rd < rounds; rd++){
    const prev = b;
    try { b = _prpSweepRotatable(b, 0.52, step); } catch(e){}
    try { b = _prpPushLabeledOut(b, 0.52); } catch(e){}
    if (b === prev) break;
  }
  return b;
}
function _prpStillBad(blk){
  const g = _prpGateCheck(blk);
  if (!g) return true;
  return g.cross > 0 || g.nb < 0.40 || g.gap < 0.45;
}

/* 多引擎种子兜底(2026-12-04): 有些拥挤分子是"某一套布局天生排不开", 换引擎重排后走同一条修复链
 * 就能排干净 —— 实测 CC-P0j6ZfrMz / CC-SKSouT4rm(两个苄酯 + 一个苄氧基挤 1,4-DHP 母核):
 *   coordgen 种子无论怎么转键都留 1 处 C-O × C-O 交叉, 换成 depictor 种子后一次过闸门。
 * 只给"当前解已经过不了闸门"的分子用, 且候选必须**全套指标**都进闸门线才接管 —— 对已合格分子零影响。 */
function _prpSeedFallback(seeds, curBlk){
  const g0 = curBlk ? _prpGateCheck(curBlk) : null;
  if (_prpGatePass(g0)) return null;                  // 已合格, 绝不折腾
  let best = null;
  /* 两条路都试(2026-12-05): 带松弛 / 不带松弛。取"过闸门且净空更大"的那个。
   *   只对**已经过不了闸门**的分子多花一倍, 对合格分子零影响; 又不至于让原本靠老路径救回来的
   *   分子因为新加的松弛而换了画法。 */
  for (const useRelax of [true, false]){
  for (const s0 of seeds){
    if (!s0) continue;
    let b = s0;
    /* ★ 2026-12-05: 先做键长松弛 —— 这是全库 --full 扫描片38 抓到 4 条同族的关键一步。
     *   RDKit depictor 种子(blkE) 对「2,6-二甲氧基嘧啶-4-基」这类稠挤分子画得**净空很好**
     *   (gap 0.70、交叉 0、原子间距 0.70), 唯一毛病是环外端基键偏短(酯 C=O 0.55、甲氧基 C–O 0.63,
     *   中位键长标准下 < 0.70 判短键) —— 而本函数原来的链路里**没有松弛**, 于是这套好种子
     *   永远卡在 rrMin 0.63 过不了闸门, 只能退回 coordgen 种子(净空 0.069)再修到 0.443, 仍不合格。
     *   补上 _prpRelaxBonds 后四条全部一次过闸门(净空 0.521~0.626、交叉 0、rrMin 0.87~0.92)。
     *   只在本函数里加, 不动主链 —— 主链加会改动已合格分子的输出。 */
    if (useRelax){ try { b = _prpRelaxBonds(b); } catch(e){} }
    try { b = _prpFixCrowding(b); } catch(e){}
    try { b = _prpFixLabelGap(b); } catch(e){}
    try { b = _prpFinalizeAcridoneCarbonyls(b); } catch(e){}
    b = _prpSweepRounds(b, 3, 15);
    if (_prpStillBad(b)) b = _prpSweepRounds(b, 4, 5);
    /* ★ 最后一档 1° 细扫(2026-12-05): 15°/5° 只够把拥挤分子推到 0.438~0.448 这种"差一点点"的位置,
     *   而闸门是 0.45 硬线。实测 CC-PLX6OXHPZ(三芳基-4-苯甲酰吡咯+蒽) 15°/5°/3°/2° 分别只到
     *   0.438/0.438/0.448, 1° 才找到 0.473 且交叉 0、键长/环角全绿 —— 是真实几何改善, 不是放阈值。
     *   代价: 每个转键 360 档, 约几秒; 只有"过不了闸门"的分子才会走到这里(全库仅个位数)。 */
    if (_prpStillBad(b)) b = _prpSweepRounds(b, 3, 1);
    const g = _prpGateCheck(b);
    if (!_prpGatePass(g)) continue;
    if (!best || g.gap > best.gap) best = g;
  }
  }
  if (globalThis.__PRP_DBG) console.log('[seedfb]', best ? ('PASS gap ' + best.gap.toFixed(3)) : 'no better seed');
  return best ? best.blk : null;
}

/* 缩写候选的验收: 全套闸门指标 + 字形盒, 一项不过就整条丢掉(宁可保留原画法也不换个缺陷)。
 * origBad: 原解本来就有交叉/原子过近 —— 那时"净空要涨 0.10"这条不适用(该缺陷跟净空无关),
 *   只要缩写后全套指标进线即可, 否则会为空涨净空而白丢唯一能救的解。 */
function _prpAbbrevVerdict(b, labels, gap0, origBad){
  let P2; try { P2 = _prpParseV2000(b); } catch(e){ return null; }
  const nA2 = P2.nAtoms | 0;
  const xy2 = _prpXYOf(P2); if (!xy2) return null;
  const b2 = _prpBondsOf(P2.bondLines, nA2);
  const ds2 = b2.map(([a,c]) => Math.hypot(xy2[a][0]-xy2[c][0], xy2[a][1]-xy2[c][1]));
  const med2 = ds2.slice().sort((p,q)=>p-q)[(ds2.length>>1)];
  if (!(med2 > 0.2)) return null;
  const adj2 = _prpBuildAdj(P2.bondLines, nA2);
  const info2 = _prpLabelGapInfo(P2, xy2, med2, adj2, b2);
  const dbg = globalThis.__PRP_DBG;
  const rej = (why) => { if (dbg) console.log('[abbr] REJECT', why, '| gap0', +gap0.toFixed(3), 'gap2', +info2.gap.toFixed(3), '| 最差原子', info2.atom, info2.sym, '冲突键', JSON.stringify(info2.bond)); return null; };
  if (!origBad && info2.gap < gap0 + 0.10) return rej('净空没实质改善');
  if (info2.gap < 0.45) return rej('净空仍未过闸门线');
  if (_prpCrossCount(xy2, b2) > 0) return rej('仍有交叉');
  /* 缩写后必须全套指标都进闸门线 —— 否则等于把一个缺陷换成另一个缺陷 */
  const rr = _prpBondRatios(b); if (rr.min < 0.70) return rej('短键' + rr.min.toFixed(2));
  if (rr.max > 2.59) return rej('长键' + rr.max.toFixed(2));
  const ang = _prpRingAngOf(b); if (ang > 8.0) return rej('环角' + ang.toFixed(1));
  if (_prpMinNB(xy2, b2, nA2) < 0.40) return rej('原子过近');
  /* 字形盒必须清空, 否则宁可回到展开画法(那时至少还有一个真标签不压字) */
  const box = _prpAbbrevBoxMargin(P2, xy2, med2, b2, labels);
  if (box < 0) return rej('缩写标签自身压字' + box.toFixed(2));
  return { blk: b, labels, gap0, gap: info2.gap, box };
}

/* 清查「歪歪扭扭」的 9-芳基吖啶-1,8-二酮一类: 先把稠合母核的 N 摆到正上方,
 * 再把单点悬挂的芳基系链键摆到正下方; 只有摆正后仍压线/过近, 才沿系链方向纯拉长键。
 * 只认「2~3 个六元环稠合 + 环内 N + 2 个环外羰基 O」这套骨架; 含五元环的咪唑/吡唑二酮不碰。 */
function _prpUprightAcridinedione(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  if (!(nA > 3)) return blk;
  const xy0 = _prpXYOf(P);
  if (!xy0) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  const adj = _prpBuildAdj(P.bondLines, nA);
  if (bonds.length < 3) return blk;
  let sysList = [];
  try { sysList = _prpPendantSystems(adj, nA); } catch(e){ return blk; }
  if (!sysList.length) return blk;
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const coreRings = [];
  for (const t of [5, 6, 7]){
    let rs; try { rs = _prpFindRings(adj, nA, t); } catch(e){ rs = []; }
    for (const r of rs) coreRings.push({ t, r });
  }
  let core = null, coreN = -1, carbonyls = 0, coreRing6 = new Set();
  for (const s of sysList){
    if (s.S.size > 20) continue;
    let six = 0, other = 0;
    for (const { t, r } of coreRings){
      if (!r.every(a => s.S.has(a))) continue;
      if (t === 6) six++; else other++;
    }
    if (six < 2 || other) continue;              // 必须是全六元稠合母核, 不含五元/七元环
    const ring6 = new Set();
    for (const { t, r } of coreRings) if (t === 6 && r.every(a => s.S.has(a))) for (const a of r) ring6.add(a);
    let n = -1, o = 0, ringO = 0, nCount = 0;
    for (const a of s.S){
      if (sym(a) === 'N'){ nCount++; if (n < 0) n = a; }   // 母核必须只有一个环内 N, 排除 N-N 哒嗪酮
      /* 只数 C=O: 硝基 O 挂在 N 上, 羟基/甲氧基也不是羰基。至少一个羰基碳必须在六元环上,
       * 否则是 N-芳基二羧酸吡啶那类"两个挂在外面的羧酸", 不是吖啶二酮母核。 */
      if (sym(a) === 'C') for (const b of adj[a]) if (sym(b) === 'O' && adj[b].length === 1){
        o++; if (ring6.has(a)) ringO++;
      }
    }
    if (nCount === 1 && n >= 0 && o >= 2 && ringO >= 1){ core = s; coreN = n; carbonyls = o; coreRing6 = ring6; break; }
  }
  if (!core || carbonyls < 2) return blk;
  let cx = 0, cy = 0;
  for (const a of core.S){ cx += xy0[a][0]; cy += xy0[a][1]; }
  cx /= core.S.size; cy /= core.S.size;
  const vx = xy0[coreN][0] - cx, vy = xy0[coreN][1] - cy, vl = Math.hypot(vx, vy);
  if (!(vl > 1e-6)) return blk;
  const wrap = t => { while (t > Math.PI) t -= 2*Math.PI; while (t < -Math.PI) t += 2*Math.PI; return t; };
  const deg = t => t * 180 / Math.PI;

  /* ① 整分子刚性旋转: 母核 N 必须朝上(+y)。bond length / ring angle 一个数都不变。 */
  const dCore = wrap(Math.PI/2 - Math.atan2(vy, vx));
  let qCore = xy0.map(p => [p[0], p[1]]);
  if (Math.abs(deg(dCore)) > 2){
    const ca = Math.cos(dCore), sa = Math.sin(dCore);
    for (let i = 0; i < nA; i++){
      const ux = qCore[i][0]-cx, uy = qCore[i][1]-cy;
      qCore[i] = [cx + ca*ux - sa*uy, cy + sa*ux + ca*uy];
    }
  }
  const blkCore = _prpSetXY(blk, qCore);

  /* ② 单点悬挂的芳基环系: 系链键必须朝正下方(-y), 再谈拉长。 */
  let pend = null, piv = -1;
  for (const s of sysList){
    if (s === core || s.ring.size !== 6) continue;
    const p = adj[s.ipso].find(a => core.S.has(a));
    if (p !== undefined){ pend = s; piv = p; break; }
  }
  if (!pend) return blkCore;
  const dx = qCore[pend.ipso][0] - qCore[piv][0], dy = qCore[pend.ipso][1] - qCore[piv][1], dl = Math.hypot(dx, dy);
  if (!(dl > 1e-6)) return blkCore;
  const dPend = wrap(-Math.PI/2 - Math.atan2(dy, dx));
  const q = qCore.map(p => [p[0], p[1]]);
  if (Math.abs(deg(dPend)) > 2){
    const ca = Math.cos(dPend), sa = Math.sin(dPend), px = qCore[piv][0], py = qCore[piv][1];
    for (const a of pend.S){
      const ux = qCore[a][0]-px, uy = qCore[a][1]-py;
      q[a] = [px + ca*ux - sa*uy, py + sa*ux + ca*uy];
    }
  }

  const ds = bonds.map(([a,b]) => Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1]));
  const med0 = ds.slice().sort((a,b)=>a-b)[(ds.length/2)|0] || 1;
  const check = pts => {
    const cand = _prpSetXY(blk, pts);
    const r = _prpBondRatios(cand);
    if (r.max > 2.59 || r.min < 0.70) return null;
    if (_prpCrossCount(pts, bonds) > 0) return null;
    if (_prpMinNB(pts, bonds, nA) < 0.40) return null;
    if (_prpRingAngOf(cand) > 8.0) return null;
    const sc = _prpScoreBlk(cand);
    if (!(sc <= 600)) return null;
    const dd = bonds.map(([a,b]) => Math.hypot(pts[a][0]-pts[b][0], pts[a][1]-pts[b][1]));
    const med = dd.slice().sort((a,b)=>a-b)[(dd.length/2)|0] || 1;
    return { cand, gap: _prpLabelGapInfo(P, pts, med, adj, bonds).gap };
  };
  /* ④ 羰基 O 归位(2026-11-30 用户抓错): 环上 sp2 羰基碳的三条键应互成约 120°。
   *   RDKit 原始坐标常把 C=O 画成 139°/101° 或 154°/86°, 肉眼看就是"歪的"。
   *   只移动 O: 方向取两条环键单位向量之和的反方向(外角平分线), 键长保持不变。 */
  const fixCarbonyls = pts => {
    const out = pts.map(p => [p[0], p[1]]);
    let moved = 0;
    for (const c of coreRing6){
      if (sym(c) !== 'C') continue;
      const os = adj[c].filter(a => sym(a) === 'O' && adj[a].length === 1);
      if (os.length !== 1) continue;
      const nb = adj[c].filter(a => sym(a) === 'C' && coreRing6.has(a));
      if (nb.length !== 2) continue;
      const u1x = pts[nb[0]][0]-pts[c][0], u1y = pts[nb[0]][1]-pts[c][1], l1 = Math.hypot(u1x, u1y);
      const u2x = pts[nb[1]][0]-pts[c][0], u2y = pts[nb[1]][1]-pts[c][1], l2 = Math.hypot(u2x, u2y);
      if (!(l1 > 1e-6 && l2 > 1e-6)) continue;
      const sx = u1x/l1 + u2x/l2, sy = u1y/l1 + u2y/l2, sl = Math.hypot(sx, sy);
      const o = os[0], d = Math.hypot(pts[o][0]-pts[c][0], pts[o][1]-pts[c][1]);
      if (!(sl > 1e-6 && d > 1e-6)) continue;
      out[o] = [pts[c][0] - sx/sl*d, pts[c][1] - sy/sl*d];
      moved++;
    }
    return moved ? out : pts;
  };
  const finish = pts => {
    const fixed = fixCarbonyls(pts);
    const r = check(fixed);
    return r ? r.cand : _prpSetXY(blk, pts);
  };
  const base = check(q);
  if (base && base.gap >= LABEL_GAP_MIN) return finish(q);
  /* ③ 摆正后仍压线: 只沿系链轴外推整个悬挂环系, 不再旋转母核或苯环。 */
  let best = null, bestPts = null, bestK = Infinity;
  for (const floor of [LABEL_GAP_MIN, 0.55]){
    for (let k = 0.1; k <= 1.6001; k += 0.1){
      const pts = q.map(p => [p[0], p[1]]);
      const push = med0 * k;
      for (const a of pend.S) pts[a][1] -= push;
      const r = check(pts);
      if (r && r.gap >= floor && k < bestK){ best = r.cand; bestPts = pts; bestK = k; }
    }
    if (best) break;
  }
  if (best){
    if (globalThis.__PRP_DBG) console.log('[prp] upright acridone: core', deg(dCore).toFixed(1), 'pendant', deg(dPend).toFixed(1), 'stretch', bestK.toFixed(1));
    return finish(bestPts);
  }
  return finish(qCore);
}

/* 羰基角终检: label-gap 修复器会旋转端基, 可能把已摆好的 C=O 又转歪。
 * 在 molToSVG 最末端再跑一次, 只把这类母核环上的 C=O 放回两条环键的角平分线。 */
function _prpFinalizeAcridoneCarbonyls(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  if (!(nA > 3)) return blk;
  const xy = _prpXYOf(P);
  if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  const adj = _prpBuildAdj(P.bondLines, nA);
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const dbl = new Set();
  for (const line of P.bondLines){
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
    if (m && +m[3] === 2){ const a = +m[1]-1, c = +m[2]-1; dbl.add(a+'-'+c); dbl.add(c+'-'+a); }
  }
  const rings = [];
  for (const t of [5,6,7]){
    let rs; try { rs = _prpFindRings(adj, nA, t); } catch(e){ rs = []; }
    for (const r of rs) rings.push({ t, r });
  }
  let core6 = null, coreSys = null;
  let sysList = [];
  try { sysList = _prpPendantSystems(adj, nA); } catch(e){ sysList = []; }
  for (const s of sysList){
    if (s.S.size > 20) continue;
    let six = 0, other = 0;
    for (const { t, r } of rings) if (r.every(a => s.S.has(a))){ if (t === 6) six++; else other++; }
    if (six < 2 || other) continue;
    const r6 = new Set();
    for (const { t, r } of rings) if (t === 6 && r.every(a => s.S.has(a))) for (const a of r) r6.add(a);
    let nCount = 0, carbonyl = 0, ringCarbonyl = 0;
    for (const a of s.S){
      if (sym(a) === 'N') nCount++;
      if (sym(a) !== 'C') continue;
      for (const b of adj[a]) if (sym(b) === 'O' && dbl.has(a+'-'+b)){
        carbonyl++; if (r6.has(a)) ringCarbonyl++;
      }
    }
    if (nCount === 1 && carbonyl >= 2 && ringCarbonyl >= 1){ core6 = r6; coreSys = s; break; }
  }
  if (!core6 || !coreSys) return blk;
  /* 同一个分子里若悬挂环系自带环羰基(4-羟基喹啉、尿嘧啶等)也一并归位。 */
  const target6 = new Set();
  for (const { t, r } of rings) if (t === 6) for (const a of r) target6.add(a);
  let pend = null, piv = -1;
  for (const s of sysList){
    if (s === coreSys) continue;
    const p = adj[s.ipso].find(a => coreSys.S.has(a));
    if (p !== undefined){ pend = s; piv = p; break; }
  }
  const ds0 = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1])).sort((a,b)=>a-b);
  const med0 = ds0[(ds0.length/2)|0] || 1;
  let ux = 0, uy = 0;
  if (pend){
    const vx = xy[pend.ipso][0]-xy[piv][0], vy = xy[pend.ipso][1]-xy[piv][1], vl = Math.hypot(vx, vy);
    if (vl > 1e-6){ ux = vx/vl; uy = vy/vl; }
  }
  const make = k => {
    const q = xy.map(p => [p[0], p[1]]);
    let moved = 0;
    for (const c of target6){
      if (sym(c) !== 'C') continue;
      const os = adj[c].filter(a => sym(a) === 'O' && dbl.has(c+'-'+a));
      const nb = adj[c].filter(a => target6.has(a) && sym(a) !== 'O');
      if (os.length !== 1 || nb.length !== 2) continue;
      const u1x = xy[nb[0]][0]-xy[c][0], u1y = xy[nb[0]][1]-xy[c][1], l1 = Math.hypot(u1x, u1y);
      const u2x = xy[nb[1]][0]-xy[c][0], u2y = xy[nb[1]][1]-xy[c][1], l2 = Math.hypot(u2x, u2y);
      if (!(l1 > 1e-6 && l2 > 1e-6)) continue;
      const sx = u1x/l1 + u2x/l2, sy = u1y/l1 + u2y/l2, sl = Math.hypot(sx, sy);
      const o = os[0], d = Math.hypot(xy[o][0]-xy[c][0], xy[o][1]-xy[c][1]);
      if (!(sl > 1e-6 && d > 1e-6)) continue;
      q[o] = [xy[c][0] - sx/sl*d, xy[c][1] - sy/sl*d];
      moved++;
    }
    if (!moved) return null;
    if (k && pend && (ux || uy)) for (const a of pend.S) q[a] = [q[a][0] + ux*med0*k, q[a][1] + uy*med0*k];
    const cand = _prpSetXY(blk, q);
    const r = _prpBondRatios(cand);
    if (r.max > 2.59 || r.min < 0.70) return null;
    if (_prpCrossCount(q, bonds) > 0) return null;
    if (_prpMinNB(q, bonds, nA) < 0.40) return null;
    if (_prpRingAngOf(cand) > 8.0) return null;
    const ds = bonds.map(([a,b]) => Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1])).sort((a,b)=>a-b);
    const med = ds[(ds.length/2)|0] || 1;
    if (_prpLabelGapInfo(P, q, med, adj, bonds).gap < 0.50) return null;
    return cand;
  };
  const direct = make(0);
  if (direct) return direct;
  if (pend && (ux || uy)) for (let k = 0.1; k <= 1.6001; k += 0.1){
    const c = make(k);
    if (c) return c;
  }
  return blk;
}

/* ---------- 结构式绘制 ---------- */
const _SVG_CACHE = new Map();
/* W/H 默认 250×195(检索站卡片); 首页侧栏静态图要求 300×240, 由生成脚本传入。 */
function molToSVG(smiles, _w, _h){
  if (!RDKit || !smiles) return null;
  const W = _w || 250, H = _h || 195;
  const ck = W + 'x' + H + '|' + smiles;
  // 结果缓存: 现在一张图要试 A/E/C 三套坐标 + 三轮打分(约 30ms), 而同一个 SMILES 会被反复渲染
  //   (翻页、改筛选、来回切换分类), 缓存后重复渲染零成本。上限 400 条, 满了清最早的。
  const hit = _SVG_CACHE.get(ck);
  if (hit !== undefined){
    if (hit.blk) globalThis.__PRP_LASTBLK = hit.blk;   // 命中缓存也要把坐标还给审计钩子
    return hit.svg;
  }
  // 盐型 SMILES(含 '.') 优先用整体绘制; 若整体失败, 再按片段尝试, 但片段需按长度降序,
  // 优先绘制主分子而非反离子(如 [H+] / [Cl-]), 否则会只画出 H⁺ 等反离子。
  const parts = smiles.includes('.') ? smiles.split('.') : [smiles];
  const cands = [smiles].concat(parts.slice().sort((a, b) => b.length - a.length));
  for (const c of cands){
    let mol = null;
    try { mol = RDKit.get_mol(c); } catch(e){ mol = null; }
    if (!mol) continue;
    try {
      /* 坐标候选 A: RDKit 自带 depictor(get_new_coords) + 规范取向(straighten_depiction)。
       *   straighten 只是整体刚性旋转 —— 实测逐键长**一个数都不变**(0.797/1.5/1.5 前后完全一致), 环内角不变。 */
      let blkA = null;
      try { blkA = mol.get_new_coords(); } catch(e){ blkA = null; }
      if (blkA){
        try {
          const mt = RDKit.get_mol(blkA);
          if (mt){ try { mt.straighten_depiction(); blkA = mt.get_molblock() || blkA; } finally { mt.delete(); } }
        } catch(e){}
      }
      /* 坐标候选 E: coordgen 坐标(set_new_coords(true))。两套坐标各有胜负 ——
       *   RDKit depictor 偶发把端基键压成半截(如仲丁基吖啶二酮的双羰基一长一短);
       *   coordgen 则偶发把**非端基** C-C 拉到 2.5 倍(4-[2-烷氧基苯基亚甲基氨基]苯甲酸一族)。
       *   故两份都算、逐分子打分取优(_prpPickBlk), 不是固定用哪一个。 */
      let blkE = null;
      try { mol.set_new_coords(true); blkE = mol.get_molblock(); } catch(e){ blkE = null; }
      if (blkA) blkA = _prpLengthenTerminalBonds(blkA);
      if (blkE) blkE = _prpLengthenTerminalBonds(blkE);
      let blk = _prpPickBlk([blkA, blkE]);
      /* 候选 C: 在已选坐标上做"非环键键长松弛", 与 C 再比一次分 —— 专治非端基的过长/过短键。 */
      if (blk){
        let blkC = null;
        try { blkC = _prpRelaxBonds(blk); } catch(e){ blkC = null; }
        if (blkC) blk = _prpPickBlk([blk, blkC]);
      }
      /* ★ 短键兜底(2026-11-26): 若选中坐标有 <0.70 的短键(coordgen 对 N-芳基系链键天生画短,
       *   relax 又因防挤压修不动), 改用短键 ratios 最好的那套坐标 —— depictor 键长完美,
       *   其交叉/过近交给下面的 _prpFixCrowding 翻面+外推兜底。A/E 一套管键长、一套管间距。
       * ★ 长键同理(2026-12-04): coordgen 把 1-蒽基系链画成 2.84 倍中位的游丝(CC-EGwkeqREC),
       *   _prpPickBlk 因它零交叉仍选 E, 闸门按 >2.6 判 FAIL。这里把 >2.59 也纳入兜底触发,
       *   让 depictor 那套(键长完美, 仅 1 处交叉)顶上来, 交叉仍交给 _prpFixCrowding 处理。 */
      const shortBond = blk && _prpHasShortBond(blk, 0.70);
      const longBond = blk && _prpHasLongBond(blk, 2.59);
      const badAngle = blk && _prpRingAngOf(blk) > 8.0;
      if (shortBond || longBond || badAngle){
        const candBlks = [blkA, blkE, blk].filter(Boolean);
        /* 试过按「缺陷件数」择优(交叉 400 / 键长 200 计权), 实测更差: coordgen 那套的短键
         *   外推拉不回来(CC-JEHo8e40A 0.53、CC-cdCPXpuJx 0.49), 反而把已修好的净空打回。
         *   故仍按 短键/长键 优先、环角次之。 */
        const qual = (b) => {
          const r = _prpBondRatios(b), ang = _prpRingAngOf(b);
          // 短键/长键是硬伤(缺一整截 / 游丝); 环角次之。合格线 0.70<=bmin 且 bmax<=2.59 且 ang<=8
          const shortOK = r.min >= 0.70, longOK = r.max <= 2.59;
          return (shortOK && longOK ? 1 : 0) * 1000
            - (shortOK ? 0 : r.min*100)
            - (longOK ? 0 : r.max*100)
            - ang;
        };
        let bestB = blk, bestQ = qual(blk);
        for (const cb2 of candBlks){
          const q = qual(cb2);
          if (q > bestQ + 1e-6){ bestQ = q; bestB = cb2; }
        }
        blk = bestB;
      }
      /* 清查歪斜: 先把这类稠合母核 N 摆正、芳基系链摆到正下方, 必要时只拉长系链键。 */
      if (blk){ try { blk = _prpUprightAcridinedione(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] upright failed', e.message); } }
      /* 仍有键线交叉/原子过近时, 追加"悬挂环系翻面/外推"候选(2026-11-26)。 */
      if (blk){ try { blk = _prpFixCrowding(blk); } catch(e){} }
      /* 常规指标全过但带字母端基压在邻环键线上时, 追加"环系小角度旋转"候选(2026-11-28)。 */
      if (blk){ try { blk = _prpFixLabelGap(blk); } catch(e){} }
      /* 标签修复可能把 C=O 又转歪; 最后统一归位到环键角平分线。 */
      if (blk){ try { blk = _prpFinalizeAcridoneCarbonyls(blk); } catch(e){} }
      /* CF3 缩写兜底(2026-12-04): 展开画法净空 < 0.45 才启用, 见 _prpAbbrevCF3 注释。 */
      let atomLabels = null;
      if (blk){
        try {
          const ab = _prpAbbrevCF3IfHopeless(blk);
          if (ab){ blk = ab.blk; atomLabels = ab.labels; }
          else {
            /* 缩写用不上/没用(非 CF3 的拥挤)时, 再上一次通用兜底: 转键 + 端基外推 */
            const fb = _prpLabelFallback(blk);
            if (fb) blk = fb.blk;
            /* 还是过不了闸门就换引擎种子重排: 少数拥挤分子是某套布局天生排不开(见 _prpSeedFallback) */
            try {
              const sfb = _prpSeedFallback([blkE, blkA], blk);
              if (sfb) blk = sfb;
            } catch(e){}
          }
        } catch(e){}
      }
      // 调试/审计钩子: 让离线审计脚本能拿到"这一张图实际用的坐标"(浏览器控制台也可查)
      if (blk) globalThis.__PRP_LASTBLK = blk;
      globalThis.__PRP_LASTLABELS = atomLabels || null;

      // 关键修正(2026-11-05, C=N 交叉双键): RDKit 写 molblock 时会把"未指定 E/Z 的双键"
      //   标成 stereo=3(either), 再解析回来画图就会画成**交叉双键**(两条线在中点交叉成 X)——
      //   肟 C=N、腙 C=N、查尔酮 C=C 等库全部中招。清掉键的 stereo 字段即可恢复平行双线;
      //   原子手性(楔形键)不在键块这一列, 不受影响。
      if (blk) blk = _prpClearBondStereo(blk);
      let svg0 = null, molFromBlk = null;
      if (blk){ try { molFromBlk = RDKit.get_mol(blk); } catch(e){ molFromBlk = null; } }
      /* CF3 缩写只能用 get_svg_with_highlights 的 atomLabels 画(本版 MinimalLib 的
       *   get_svg 不支持第三个 details 参数, 调用会直接抛"invalid number of arguments")。
       *   拿不到就退回 get_svg —— 宁可少个标签, 也不能整张图出不来。 */
      try {
        if (molFromBlk && atomLabels && typeof molFromBlk.get_svg_with_highlights === 'function')
          svg0 = molFromBlk.get_svg_with_highlights(JSON.stringify({ width: W, height: H, atomLabels }));
        else svg0 = (molFromBlk || mol).get_svg(W, H);
      } catch(e){ svg0 = null; }
      if (svg0 == null) { try { svg0 = (molFromBlk || mol).get_svg(W, H); } catch(e){ svg0 = null; } }
      if (svg0 == null) svg0 = mol.get_svg(W, H);
      let svg = svg0;
      if (blk){ try { svg = postRotatePendantRings(svg0, blk); } catch(e){} }
      svg = stripStrayDots(svg);
      if (molFromBlk){ try{ molFromBlk.delete(); }catch(e){} }
      mol.delete();
      if (_SVG_CACHE.size >= 400) _SVG_CACHE.delete(_SVG_CACHE.keys().next().value);
      _SVG_CACHE.set(ck, {svg, blk});
      return svg;
    } catch(e){ if (mol) mol.delete(); }
  }
  return null;
}

/* ---------- 数据加载: 分片懒加载 ----------
 * 关键约束: 结构检索用 DATA[i] 与指纹库 FP_OFFSETS[i] 严格一一对应,
 * 故 DATA/BLOBS/ATOM_CNT 都是定长稀疏数组(长度=全库记录数), 按分片 offset 填槽,
 * 绝不压缩重排。未加载的位置保持 undefined, 遍历时跳过。
 */
function _buildBlob(r){
  return [
    r.n, r.e, r.f, r.s, r.g, r.r, r.a, r.d, r.o, r.c, r.code,
    r.x ? Object.values(r.x).join(' ') : ''
  ].filter(Boolean).join(' ').toLowerCase();
}
function _atomCount(r){
  const f = r.f || ''; let s = 0, m; const re = /([A-Z][a-z]?)(\d*)/g;
  while ((m = re.exec(f)) !== null){ if (m[1] === 'H') continue; s += (m[2] ? parseInt(m[2], 10) : 1); }
  return s;
}
function _setLoadingText(t){ const el = document.getElementById('loading-text'); if (el) el.textContent = t; }
function _setStatus(html){ const el = document.getElementById('status'); if (el) el.innerHTML = html; }
function _updateMeta(){
  const el = document.getElementById('meta');
  if (!el) return;
  const loaded = LOADED_SHARDS.size ? [...LOADED_SHARDS].reduce((s,n)=>s+(CATMAP && CATMAP.shardCounts ? CATMAP.shardCounts[n] : 0), 0) : 0;
  if (CURRENT_SCOPE){
    // ★ 2026-12-06: 首屏预览态 —— 只装了前 N 条, 不能写"已载 3 万条"糊弄人。
    const need = ((CATMAP && CATMAP.byCategory && CATMAP.byCategory[CURRENT_SCOPE]) || []);
    const pv = need.reduce((s, n) => s + (PREVIEW_LOADED[n] || 0), 0);
    const full = need.length > 0 && need.every(n => LOADED_SHARDS.has(n));
    if (pv > 0 && !full){
      if (FULL_PROGRESS && need.indexOf(FULL_PROGRESS.name) >= 0){ _paintFullProgress(); return; }
      el.textContent = `${CURRENT_SCOPE} · 首屏已显示 ${pv.toLocaleString()} 条预览 / 全库 ${TOTAL_COUNT.toLocaleString()} 条`;
      return;
    }
    // 分片里可能混有其他 g 的记录(如 products.2 混了 2411 条别的类别),
    // 用 stats 的类别计数才与下拉框标注一致, 不能用分片物理总数。
    const scoped = (STATS_GLOBAL && STATS_GLOBAL.by_category && STATS_GLOBAL.by_category[CURRENT_SCOPE] != null)
      ? STATS_GLOBAL.by_category[CURRENT_SCOPE] : loaded;
    el.textContent = `${CURRENT_SCOPE} · 已载 ${scoped.toLocaleString()} 条 / 全库 ${TOTAL_COUNT.toLocaleString()} 条`;
  } else if (loaded < TOTAL_COUNT){
    el.textContent = `已载 ${loaded.toLocaleString()} / ${TOTAL_COUNT.toLocaleString()} 条（搜索将自动补全）`;
  } else {
    el.textContent = '共 ' + TOTAL_COUNT.toLocaleString() + ' 条';
  }
}

/* 单个分片 fetch: 带重试。GitHub Pages/CDN 偶发 503(尤其连续拉 84 个分片时),
 * 旧版一次失败就弹"补全数据失败"把整轮检索废掉 —— 实测 products.41.json 8MB 被 503 命中,
 * 而实测该文件第三次请求耗时 36s, 说明 CDN 抖动可达几十秒, 短退避(350/700/1400ms)扛不住。
 * 改为 5 次重试 + 长退避 1s/2s/4s/8s/16s(累计 31s), 且对 503/429 再加抖动。 */
/* ★ 2026-12-05d: 分片 URL 必须带"内容指纹"(?v=<字节数>)。
 * 分片是**同名原地改内容**的: 重建某库、命名修复、删条目都直接覆盖同一个 products.N.json,
 * 而 Service Worker 对分片是 cache-first(见 sw.js)。URL 不变 => 缓存键不变 =>
 * 用户会长期拿着旧分片, 表现就是"下拉选了某个库, 匹配 0 条"(旧分片里根本没这个类别)。
 * manifest.bytes 与 manifest.shards 同序, 内容变了字节数几乎必变, 用它当指纹零额外请求。 */
function _dataURL(name){
  try {
    if (MANIFEST && Array.isArray(MANIFEST.shards) && Array.isArray(MANIFEST.bytes)){
      const k = MANIFEST.shards.indexOf(name);
      if (k >= 0 && MANIFEST.bytes[k] != null) return 'data/' + name + '?v=' + MANIFEST.bytes[k];
    }
  } catch(e){}
  return 'data/' + name;
}
/* 带超时的 fetch(2026-12-06)。
 * ★ 原实现没有任何超时: TCP 半开时单次 fetch 可以挂几分钟, 再叠加 6 次指数退避
 * (1+2+4+8+16=31s), 用户看到的就是"永远在转圈"。onProgress 用于大分片的字节进度。 */
async function _fetchT(url, ms, onProgress){
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { cache: 'force-cache', signal: ctl.signal });
    if (!onProgress || !r.ok || !r.body) return r;
    const total = Number(r.headers.get('content-length')) || 0;
    const reader = r.body.getReader();
    const chunks = [];
    let got = 0, last = 0;
    for (;;){
      const step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      got += step.value.length;
      const now = Date.now();
      if (now - last > 200){ last = now; onProgress(got, total); }
    }
    onProgress(got, total);
    return new Response(new Blob(chunks), { status: r.status, statusText: r.statusText });
  } catch(e){
    if (e && e.name === 'AbortError') throw new Error('TIMEOUT');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
async function _fetchShardWithRetry(name){
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++){
    try {
      const big = FULL_PROGRESS && FULL_PROGRESS.name === name;
      const r = await _fetchT(_dataURL(name), 90000, big ? (got, total) => {
        // 后台下载: 进度画到 meta 上(此时 loading 遮罩已隐藏, 写它没人看得见)
        FULL_PROGRESS.got = got;
        if (total) FULL_PROGRESS.total = total;
        _paintFullProgress();
      } : null);
      if (r.ok) return r;
      lastErr = new Error('分片 ' + name + ' HTTP ' + r.status);
      if (r.status < 500 && r.status !== 429) throw lastErr;   // 4xx(非429)重试无用, 立即失败
    } catch(e){
      lastErr = e;
      if (e && e.message && /HTTP 4\d\d/.test(e.message) && !/429/.test(e.message)) throw e;
      if (attempt < 5){
        const why = (e && e.message === 'TIMEOUT') ? '网络超时' : '网络中断';
        const tips = '「' + name + '」' + why + '，正在重试（' + (attempt + 2) + '/6）…';
        _setLoadingText(tips);
        if (FULL_PROGRESS && FULL_PROGRESS.name === name){
          FULL_PROGRESS.retry = attempt + 1;
          _paintFullProgress(tips);
        } else {
          _setStatus(tips);
        }
      }
    }
    if (attempt < 5) await new Promise(res => setTimeout(res, 1000 * Math.pow(2, attempt)));
  }
  throw lastErr || new Error('分片 ' + name + ' 加载失败');
}
/* 把一个分片的内容填进 DATA/BLOBS/ATOM_CNT(幂等)。失败不抛, 返回 false。 */
function _installShard(name, arr){
  const off = CATMAP.shardOffsets[name];
  if (typeof off !== 'number') return false;
  // 装进去的条数与库清单不符 => 这份分片是旧副本(分片被原地重建过, 浏览器/SW 给了旧缓存)。
  // 只登记不阻断, 由检索入口提示用户强制刷新; 见 search() 里的 stale 分支。
  const exp = CATMAP.shardCounts ? CATMAP.shardCounts[name] : null;
  if (typeof exp === 'number' && exp !== arr.length && SHARD_MISMATCH.indexOf(name) < 0){
    SHARD_MISMATCH.push(name);
  }
  for (let i = 0; i < arr.length; i++){
    const idx = off + i;
    DATA[idx] = arr[i];
    // BLOBS/ATOM_CNT 延后构建: 加载阶段只填槽, 搜索/结构检索用到时再惰性生成,
    // 避免一次性为 240 万条拼检索字符串阻塞主线程(实测 Node 侧直接 OOM)
    BLOBS[idx] = null;
    ATOM_CNT[idx] = null;
  }
  LOADED_SHARDS.add(name);
  return true;
}
/* 装预览片: 只填该分片的前 N 个槽位, **不登记 LOADED_SHARDS**(否则会被当成完整分片,
 * 选库校验、条数对账、_updateMeta 的"已载"全部错)。完整分片到达后由 _installShard 覆盖。 */
function _installPreview(name, arr){
  const off = CATMAP.shardOffsets[name];
  if (typeof off !== 'number') return false;
  let n = 0;
  for (let i = 0; i < arr.length; i++){
    const idx = off + i;
    if (DATA[idx]) continue;          // 完整数据已就位, 不回退覆盖
    DATA[idx] = arr[i];
    BLOBS[idx] = null;
    ATOM_CNT[idx] = null;
    n++;
  }
  PREVIEW_LOADED[name] = Math.max(PREVIEW_LOADED[name] || 0, arr.length);
  window.PREVIEW_LOADED = PREVIEW_LOADED;
  return n > 0;
}
/* 后台下载进度画到 meta(首屏遮罩已隐藏, 只能画这里) */
function _paintFullProgress(override){
  const g = FULL_PROGRESS;
  const el = document.getElementById('meta');
  if (!g || !el) return;
  if (!override){
    // 用户已切到别的库: 别把默认库的下载进度画到新库的 meta 上
    const cur = (CURRENT_SCOPE && CATMAP && CATMAP.byCategory && CATMAP.byCategory[CURRENT_SCOPE]) || [];
    if (cur.length && cur.indexOf(g.name) < 0) return;
  }
  if (override){ el.textContent = override; return; }
  const mb = (b) => (b / 1048576).toFixed(1);
  const pct = g.total ? Math.min(99, Math.floor(g.got / g.total * 100)) : null;
  const pv = PREVIEW_LOADED[g.name] || 0;
  const head = g.retry ? '重试 ' + g.retry + '/5 · ' : '';
  el.textContent = `${CURRENT_SCOPE} · 首屏已显示 ${pv.toLocaleString()} 条预览 · 完整库下载中 `
    + `${head}${mb(g.got)}${g.total ? ' / ' + mb(g.total) : ''} MB${pct != null ? ' · ' + pct + '%' : ''}`;
}
/* 首屏放行后, 后台把默认库的完整分片拉下来; 到齐自动重搜一次覆盖预览 */
function _loadFullInBackground(def){
  const names = ((CATMAP && CATMAP.byCategory && CATMAP.byCategory[def]) || [])
    .filter(n => n && !LOADED_SHARDS.has(n));
  if (!names.length) return;
  names.forEach(n => INFLIGHT_SHARDS.add(n));
  if (!FULL_PROGRESS){
    FULL_PROGRESS = { name: names[0], got: 0, total: 0, done: 0, all: names.length, retry: 0 };
  }
  window.FULL_READY = FULL_READY = loadShards(names, (a, b) => {
    if (FULL_PROGRESS){ FULL_PROGRESS.done = a; FULL_PROGRESS.all = b; }
  }).then(() => {
    names.forEach(n => INFLIGHT_SHARDS.delete(n));
    FULL_PROGRESS = null;
    _updateMeta();
    // 数据到齐: 用户没换库、还停在第 1 页时重跑一次 —— 把预览 2000 条扩到全量。
    // 有关键词也要重跑(否则他看到的永远是"预览里那几条"); 已翻页则不动, 免得把人踢回第 1 页。
    if (CURRENT_SCOPE === def && page === 0) search();
  }).catch((e) => {
    names.forEach(n => INFLIGHT_SHARDS.delete(n));
    FULL_PROGRESS = null;
    console.warn('[检索] 后台加载完整分片失败:', e && e.message);
    _updateMeta();
  });
}
// 加载指定分片(幂等); 返回是否实际发起请求。
// ★ 单个分片失败不再整轮报废: 记入 FAILED_SHARDS 继续其余分片, 最后集中二次重试。
let FAILED_SHARDS = [];
// 装进去的条数与 CATMAP.shardCounts 不符的分片(旧缓存副本)。检索入口据此提示强制刷新,
// 避免"下拉选了库 → 匹配 0 条"这种静默错误(2026-12-05d)。
let SHARD_MISMATCH = [];
window.SHARD_MISMATCH = SHARD_MISMATCH;
window.FAILED_SHARDS = FAILED_SHARDS;
async function loadShards(names, onProgress){
  const todo = names.filter(n => n && !LOADED_SHARDS.has(n));
  if (!todo.length){ if (onProgress) onProgress(1, 1); return false; }
  const pending = [];
  for (let k = 0; k < todo.length; k++){
    const name = todo[k];
    try {
      const r = await _fetchShardWithRetry(name);
      const arr = await r.json();
      if (!_installShard(name, arr)) pending.push(name);
    } catch(e){
      pending.push(name);
      if (e && e.message && /HTTP 4\d\d/.test(e.message) && !/429/.test(e.message)) throw e;
    }
    if (onProgress) onProgress(k + 1, todo.length);
  }
  // 第二轮: 把失败分片再整体重试一次, 每片之间留 1.5s 让 CDN 缓过来
  if (pending.length){
    const still = [];
    for (const name of pending){
      if (LOADED_SHARDS.has(name)) continue;
      try {
        await new Promise(res => setTimeout(res, 1500));
        const r = await _fetchShardWithRetry(name);
        const arr = await r.json();
        if (!_installShard(name, arr)) still.push(name);
      } catch(e){ still.push(name); }
    }
    FAILED_SHARDS = still;
    window.FAILED_SHARDS = still;
    if (still.length && window.console) console.warn('[检索] 以下分片加载失败, 结果将不完整:', still.join(', '));
  } else {
    FAILED_SHARDS = [];
    window.FAILED_SHARDS = [];
  }
  _updateMeta();
  return true;
}

// 全量加载(供全局搜索与结构检索调用); 并发合并, 带进度
window.ensureAllLoaded = async function ensureAllLoaded(forceText){
  if (!MANIFEST || !MANIFEST.shards) return;
  if (LOADED_SHARDS.size >= MANIFEST.shards.length) return;
  if (SHARD_LOADING) return SHARD_LOADING;
  if (forceText) _setLoadingText('正在补全全库数据…');
  let done = 0;
  const total = MANIFEST.shards.length - LOADED_SHARDS.size;
  SHARD_LOADING = loadShards(MANIFEST.shards, (a, b) => { done = a; })
    .finally(() => { SHARD_LOADING = null; });
  return SHARD_LOADING;
};

// 加载某个类别涉及的全部分片
// ★ 2026-12-06: 切库也走预览优先 —— 否则用户从下拉框选一个 22MB 的库, 还是干等完整分片,
//   生成再多预览片也用不上。装完预览立刻返回, 完整分片交给 _loadFullInBackground。
async function loadCategory(cat){
  if (!cat || !CATMAP || !CATMAP.byCategory[cat]) return false;
  const names = CATMAP.byCategory[cat];
  if (!FULL_PROGRESS){
    const pvShard = names.find(n => PREVIEW_MANIFEST && PREVIEW_MANIFEST[n] && !LOADED_SHARDS.has(n));
    if (pvShard){
      const pv = PREVIEW_MANIFEST[pvShard];
      try {
        _setStatus('正在加载「' + cat + '」预览（' + (pv.n || 0).toLocaleString() + ' 条）…');
        const pres = await _fetchT('data/preview/' + pv.file + '?v=' + pv.v, 20000);
        if (pres.ok){
          const arr = await pres.json();
          if (_installPreview(pvShard, arr)){
            CURRENT_SCOPE = cat;
            _updateMeta();
            _loadFullInBackground(cat);
            return true;
          }
        }
      } catch(e){
        console.warn('[检索] 切库预览失败, 回退全量:', e && e.message);
      }
    }
  }
  const changed = await loadShards(names);
  CURRENT_SCOPE = cat;
  _updateMeta();
  return changed;
}

async function load(){
  const loadingText = document.getElementById('loading-text');

  // 三份轻量元数据: manifest(17KB) + stats(58KB) + category_shards(62KB)
  // ★ 2026-12-06: 这三个请求原来都没有超时, 任一挂住页面就永远停在"正在加载结构引擎…"。
  try {
    const mres = await _fetchT('data/products.manifest.json', 15000);
    if (mres.ok) MANIFEST = await mres.json();
  } catch(e){ MANIFEST = null; }
  try {
    const sres = await _fetchT('data/stats.json', 15000);
    if (sres.ok) STATS_GLOBAL = await sres.json();
  } catch(e){ STATS_GLOBAL = null; }
  LIBRARY_ORDER = (STATS_GLOBAL && Array.isArray(STATS_GLOBAL.library_order)) ? STATS_GLOBAL.library_order : [];

  // 无映射文件(旧部署)则回退: 一次性全量加载, 行为与旧版一致
  let legacy = false;
  try {
    const cres = await _fetchT('data/category_shards.json', 15000);
    if (cres.ok) CATMAP = await cres.json();
  } catch(e){ CATMAP = null; }
  // 首屏预览片清单(可选): 缺失或读不到就走原全量逻辑, 不影响功能
  try {
    const pres = await _fetchT('data/preview/manifest.json', 10000);
    if (pres.ok) PREVIEW_MANIFEST = await pres.json();
  } catch(e){ PREVIEW_MANIFEST = null; }
  // 暴露给控制台排障(哪个库有预览片、分片怎么映射), 只读用途
  window.PREVIEW_MANIFEST = PREVIEW_MANIFEST;
  window.__CATMAP = CATMAP;
  if (!MANIFEST || !MANIFEST.shards || !CATMAP || !CATMAP.shardOffsets){ legacy = true; }

  TOTAL_COUNT = legacy ? (MANIFEST ? MANIFEST.count : 0) : CATMAP.count;
  DATA = new Array(TOTAL_COUNT);
  BLOBS = new Array(TOTAL_COUNT);
  ATOM_CNT = new Array(TOTAL_COUNT);

  if (legacy){
    _setLoadingText('正在加载产物库数据…');
    const res = await fetch('data/products.json');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const records = await res.json();
    TOTAL_COUNT = records.length;
    DATA = records;
    BLOBS = records.map(_buildBlob);
    ATOM_CNT = records.map(_atomCount);
    MANIFEST = { shards: [] };
  } else {
    // 默认展示 library_order 的第一个类别
    const def = CATMAP.default && CATMAP.byCategory[CATMAP.default] ? CATMAP.default : LIBRARY_ORDER[0];
    CURRENT_SCOPE = def;
    // ★ 2026-12-06 两阶段: 有预览片(前 2000 条, ~1.4MB)就先装预览立刻放行,
    //   完整分片(可达 22MB)交给 _loadFullInBackground 静默下载。
    //   注意 preview/manifest.json 的 key 是**分片名**(products.22.json), 不是类别名。
    const pvShard = (CATMAP.byCategory[def] || []).find(n => PREVIEW_MANIFEST && PREVIEW_MANIFEST[n]);
    if (pvShard){
      const pv = PREVIEW_MANIFEST[pvShard];
      try {
        _setLoadingText(`正在加载「${def}」预览（${(pv.n || 0).toLocaleString()} 条）…`);
        const pres = await _fetchT('data/preview/' + pv.file + '?v=' + pv.v, 20000);
        if (!pres.ok) throw new Error('HTTP ' + pres.status);
        const arr = await pres.json();
        if (_installPreview(pvShard, arr)){
          _buildCatFilter();
          _updateMeta();
          document.getElementById('loading').style.display = 'none';   // 首屏立即放行
          _loadFullInBackground(def);
          return TOTAL_COUNT;
        }
        throw new Error('预览片装了 0 条');
      } catch(e){
        console.warn('[检索] 预览片不可用, 回退全量加载:', e && e.message);
        delete PREVIEW_MANIFEST[pvShard];
      }
    }
    _setLoadingText(`正在加载默认库「${def}」…`);
    await loadShards(CATMAP.byCategory[def] || []);
  }

  _buildCatFilter();
  _updateMeta();
  return TOTAL_COUNT;
}
/* 分类下拉: 用 stats.json 的计数(不依赖已加载数据), 保证首屏即可选任意库。
 * 抽成函数是因为首屏预览分支要提前 return, 也必须把下拉框建好。 */
function _buildCatFilter(){
  const counts = (STATS_GLOBAL && STATS_GLOBAL.by_category) ? STATS_GLOBAL.by_category : {};
  let cats = Object.keys(counts);
  if (LIBRARY_ORDER.length){
    cats = LIBRARY_ORDER.filter(c => counts[c] != null);
    Object.keys(counts).forEach(c => { if (!cats.includes(c)) cats.push(c); });
  } else {
    cats.sort((a,b)=>counts[b]-counts[a]);
  }
  const sel = document.getElementById('catFilter');
  if (!sel) return;
  sel.innerHTML = '<option value="">全部分类</option>';
  // 下拉必须反映实际加载的默认库: CATMAP.default 可能为空(历史遗留),
  // 此时 load() 用的是 LIBRARY_ORDER[0]。若这里取 '' 会停在"全部分类",
  // 搜索时 cat='' 不过滤, 已加载分片的全部记录会被误当成当前库结果。
  const def = (CATMAP && CATMAP.default && CATMAP.byCategory[CATMAP.default])
    ? CATMAP.default : LIBRARY_ORDER[0];
  cats.forEach(c => {
    const o = document.createElement('option');
    o.value = c; o.textContent = `${c} (${(counts[c]||0).toLocaleString()})`;
    if (c === def) o.selected = true;
    sel.appendChild(o);
  });
}

/* ---------- 检索 ---------- */
let SEARCH_SEQ = 0;          // 后来者覆盖: 新输入作废旧检索, 不丢帧
async function search(){
  // 首屏/切库是否需要等完整分片, 由"当前库有没有预览片"自动决定(见下面 pvOnly), 不再需要开关参数
  const mySeq = ++SEARCH_SEQ;
  const t0 = performance.now();
  try {
    window.SIM_MAP = {};   // 文本检索时清除结构检索遗留的相似度标注
    const q = document.getElementById('search').value.trim().toLowerCase();
    const cat = document.getElementById('catFilter').value;
    const terms = q.split(/\s+/).filter(Boolean);
    const isCodeQuery = q.startsWith('cc-');   // 以 CC- 开头视为产品代码精确/前缀检索

    // 范围切换: 指定类别 -> 只加载该类别分片; 全部分类 -> 补全全库
    // ★ 但"空关键词 + 全部分类"是首屏状态, 不补全全库 —— 否则一打开就拉 84 个分片把页面卡死。
    //   只展示 load() 已加载的那个默认库; 用户真正输入关键词时才补全全库做跨库检索。
    if (cat){
      if (CURRENT_SCOPE !== cat){
        _setStatus('正在加载「' + cat + '」数据…');
        await loadCategory(cat);
        if (mySeq !== SEARCH_SEQ) return;
      }
      // ★ 2026-12-05d: 分片没装进去时必须明说, 不能静默给出"匹配 0 条"。
      //   旧行为: _updateMeta 用 stats 的类别计数显示"已载 17,176 条", 而实际分片
      //   加载失败/拿到陈旧副本 → 过滤全落空 → 用户看到"0 条", 误以为库里没有这条库。
      const need = (CATMAP && CATMAP.byCategory && CATMAP.byCategory[cat]) || [];
      // ★ 2026-12-06: 预览态(该库有预览片、完整分片还在后台下)先渲染预览结果, 不阻塞等 22MB;
      //   完整数据到齐后 _loadFullInBackground 自动重搜一次补齐。只有**没有预览**时才老实等。
      const hasPreview = need.some(n => PREVIEW_LOADED[n]);
      const pvOnly = hasPreview && !need.every(n => LOADED_SHARDS.has(n));
      if (!pvOnly){
        const inflight = need.filter(n => INFLIGHT_SHARDS.has(n));
        if (inflight.length && FULL_READY){
          _setStatus('正在加载「' + cat + '」完整数据（' + inflight.length + ' 片）…');
          try { await FULL_READY; } catch(e){}
          if (mySeq !== SEARCH_SEQ) return;
        }
      }
      const bad = pvOnly ? [] : need.filter(n => !LOADED_SHARDS.has(n));
      if (bad.length){
        _setStatus('「' + cat + '」数据未载入完整（' + bad.length + '/' + need.length
          + ' 片失败），请刷新页面重试' + (bad.length <= 3 ? '：' + bad.join('、') : '') + '。');
        return;
      }
      // 记录数与库清单对不上 = 本机缓存里的分片是旧副本(分片被原地重建过)。
      // 这种情况旧版会安静地给"0 条", 用户只会以为库里没有这个类。必须让他去强制刷新。
      const stale = need.filter(n => SHARD_MISMATCH.indexOf(n) >= 0);
      if (stale.length){
        _setStatus('本机缓存的「' + cat + '」分片与库清单版本不一致（' + stale.join('、')
          + '），请按 <b>Ctrl+F5</b> 强制刷新后重试。');
        return;
      }
    } else if (!terms.length){
      // 首屏(cat=默认库)走上面的 if(cat)。这里只可能是用户主动切到"全部分类",
      // 必须清掉旧 scope, 否则下拉是"全部分类"却显示"当前库 XXX"且不过滤。
      if (CURRENT_SCOPE) CURRENT_SCOPE = '';
      _updateMeta();
    } else {
      /* 有关键词 + 全部分类: 两段式。
       * 先立刻在"已加载"的分片里搜, 用户马上看到结果、页面不卡;
       * 再后台静默补全全库, 补完后自动重搜一次把结果扩展到全库。 */
      const needFull = CATMAP && CATMAP.shardOffsets && LOADED_SHARDS.size < MANIFEST.shards.length;
      if (needFull && !window._bgLoading){
        window._bgLoading = true;
        window.ensureAllLoaded().then(() => {
          window._bgLoading = false;
          if (mySeq === SEARCH_SEQ) return;      // 用户已在补全新输入, 让它自己搜
          search();                              // 补全完成, 自动重搜扩展到全库
        }).catch(() => { window._bgLoading = false; });
      }
      if (!needFull){ CURRENT_SCOPE = ''; _updateMeta(); }
    }

    const out = [];
    // 时间切片: 每 2 万条让出主线程, 全库检索时输入框不再冻结。
    // 不用 Web Worker 的原因: DATA 是 240 万条定长稀疏数组, 结构化克隆到 Worker
    // 的成本(内存翻倍+秒级拷贝)远大于收益; 且 Worker 内无法直接共享 BLOBS 缓存。
    const SLICE = 20000;
    for (let start = 0; start < DATA.length; start += SLICE){
      const end = Math.min(start + SLICE, DATA.length);
      for (let i = start; i < end; i++){
        const rec = DATA[i];
        if (!rec) continue;                    // 跳过未加载分片
        if (cat && rec.g !== cat) continue;
        let ok = true;
        if (isCodeQuery){
          const code = (rec.code || '').toLowerCase();
          if (!code.startsWith(q)) ok = false;
        } else if (terms.length){
          let blob = BLOBS[i];
          if (blob == null) blob = BLOBS[i] = _buildBlob(rec);
          for (const t of terms){ if (!blob.includes(t)){ ok = false; break; } }
        }
        if (ok) out.push(i);
      }
      if (end < DATA.length){
        await new Promise(r => setTimeout(r, 0));
        if (mySeq !== SEARCH_SEQ) return;      // 已被新输入取代, 丢弃本次结果
      }
    }
    if (mySeq !== SEARCH_SEQ) return;
    MATCHED = out;
    applySort();
    page = 0;
    const dt = (performance.now() - t0).toFixed(0);
    const modeHint = isCodeQuery ? '（按产品代码精确检索）' : '';
    // 预览态提示: 别让用户以为"就这些"
    const scopeShards = (CURRENT_SCOPE && CATMAP && CATMAP.byCategory && CATMAP.byCategory[CURRENT_SCOPE]) || [];
    const pvNow = scopeShards.reduce((s, n) => s + (PREVIEW_LOADED[n] || 0), 0);
    const pvOnly = pvNow > 0 && !scopeShards.every(n => LOADED_SHARDS.has(n));
    const scopeHint = pvOnly
      ? ' · 首屏预览 ' + pvNow.toLocaleString() + ' 条（完整库后台下载中，到齐自动刷新）'
      : (!cat && LOADED_SHARDS.size < MANIFEST.shards.length)
        ? ' · 已载 ' + LOADED_SHARDS.size + '/' + MANIFEST.shards.length + ' 分片'
          + (terms.length ? '（后台补全中，稍后自动扩展到全库）' : '（输入关键词或选类别以扩展）')
        : (CURRENT_SCOPE ? ' · 当前库：' + CURRENT_SCOPE : '');
    _setStatus('匹配 <b>' + FILTERED.length.toLocaleString() + '</b> 条 · 用时 ' + dt + ' ms' + modeHint + scopeHint);
    render();
  } catch(e){
    console.error('检索失败:', e);
    _setStatus('检索失败：' + e.message);
  }
}

/* ---------- 排序(前端, 仅影响显示顺序) ---------- */
function cmpNum(x, y){
  const xn = Number(x), yn = Number(y);
  const ax = isNaN(xn), ay = isNaN(yn);
  if (ax && ay) return 0;
  if (ax) return 1;   // 缺值排末尾
  if (ay) return -1;
  return xn - yn;
}
function applySort(){
  const field = document.getElementById('sortField').value;
  const dir = document.getElementById('sortDir').value === 'desc' ? -1 : 1;
  if (field === 'default'){
    // 默认: 按产物库顺序分组排列(同源 stats.json.library_order)
    if (LIBRARY_ORDER.length){
      const pos = c => { const i = LIBRARY_ORDER.indexOf(c); return i < 0 ? 1e9 : i; };
      FILTERED = MATCHED.slice().sort((a, b) => pos(DATA[a].g) - pos(DATA[b].g));
    } else {
      FILTERED = MATCHED.slice();
    }
    return;
  }
  FILTERED = MATCHED.slice().sort((a, b) => {
    const va = DATA[a], vb = DATA[b];
    let x, y;
    switch (field){
      case 'name':    x = va.n || ''; y = vb.n || ''; return dir * x.localeCompare(y, 'zh');
      case 'name_en': x = va.e || ''; y = vb.e || ''; return dir * x.localeCompare(y, 'zh');
      case 'formula': x = va.f || ''; y = vb.f || ''; return dir * x.localeCompare(y, 'zh');
      case 'cas':     x = va.c || ''; y = vb.c || ''; return dir * x.localeCompare(y, 'zh');
      case 'cat':     x = va.g || ''; y = vb.g || ''; return dir * x.localeCompare(y, 'zh');
      case 'src':     x = va.r || ''; y = vb.r || ''; return dir * x.localeCompare(y, 'zh');
      case 'mw':      return dir * cmpNum(va.m, vb.m);
      default:        return 0;
    }
  });
}
function onSortChange(){
  applySort();
  render();
}

/* ---------- 渲染 ---------- */
function cardHTML(r, idx){
  const qi = (idx != null) ? idx : -1;
  const f = r.f || '';
  const realName = (r.n && r.n.trim() && r.n.trim() !== f.trim()) ? r.n.trim() : '';
  const cnameHTML = realName ? escapeHTML(realName) : (f ? fmtFormula(f) : '未命名产物');
  const formula = (f && realName) ? `<span class="formula">${fmtFormula(f)}</span>` : '';
  const mw = (r.m != null) ? `<span class="mw">MW ${r.m}</span>` : '';
  const cas = r.c ? `<span class="tag">CAS ${escapeHTML(r.c)}</span>` : '';
  const ename = (r.e && r.e.trim()) ? `<div class="ename">${escapeHTML(r.e.trim())}</div>` : '';
  const sim = (window.SIM_MAP && r.i != null && window.SIM_MAP[r.i] != null) ? window.SIM_MAP[r.i] : null;
  const simHTML = (sim != null) ? `<div class="sim">相似度 ${Math.round(sim * 100)}%</div>` : '';
  const tags = [`<span class="tag">${escapeHTML(r.g)}</span>`];
  if (r.o) tags.push(`<span class="tag">母体 ${escapeHTML(r.o)}</span>`);
  const codeHTML = r.code
    ? `<div class="pcode" title="点击复制产品代码" data-code="${escapeHTML(r.code)}">`
      + `<span class="pk">产品代码</span><code>${escapeHTML(r.code)}</code>`
      + `<span class="pcopy">复制</span></div>`
    : '';
  const reagents = r.a ? `<div class="kv"><span class="k">试剂</span><span>${escapeHTML(r.a)}</span></div>` : '';
  const ccdc = r.d ? `<div class="ccdc">CCDC：${escapeHTML(r.d)}</div>` : '';
  let extra = '';
  if (r.x && Object.keys(r.x).length){
    /* 只渲染有信息量的字段(白名单 = EXTRA_LABEL 的键, 含 inchikey)。
     * 建库内部断言字段(rings/arom_rings/carbonyls/esters/n_nitrogen/ortho_sub/amine_class
     * /ester_type/p/rxn/路线/关环位点依据…) 一律不显示 —— 用户要求卡片统一成简洁样式。 */
    const items = Object.entries(r.x).filter(([k,v]) => (k in EXTRA_LABEL) && v !== '' && v != null);
    if (items.length){
      extra = '<div class="extra">' + items.map(([k,v])=>{
        const label = EXTRA_LABEL[k];
        return `<div class="kv"><span class="k">${escapeHTML(label)}</span><span>${escapeHTML(v)}</span></div>`;
      }).join('') + '</div>';
    }
  }
  const src = `<div class="kv"><span class="k">来源</span><span>${escapeHTML(r.r)}</span></div>`;
  const quoted = (globalThis.QuoteStore && r.code && QuoteStore.has(r.code));
  const qbtn = r.code
    ? `<button class="qadd${quoted ? ' added' : ''}" data-qidx="${qi}" type="button"${quoted ? ' disabled' : ''}>${quoted ? '✓ 已在清单' : '＋ 加入询价清单'}</button>`
    : '';
  return `<div class="card">
    <div class="struct"></div>
    <div class="cname">${cnameHTML}</div>
    ${ename}
    ${simHTML}
    ${codeHTML}
    <div class="crow">${formula}${mw}${cas}</div>
    <div class="tags">${tags.join('')}</div>
    ${reagents}
    ${ccdc}
    ${extra}
    ${src}
    ${qbtn}
  </div>`;
}

function drawStructures(slice){
  const nodes = document.getElementById('grid').querySelectorAll('.struct');
  slice.forEach((idx, k) => {
    const node = nodes[k];
    if (!node) return;
    const r = DATA[idx];
    if (r.s && RDKit){
      const svg = molToSVG(r.s);
      node.innerHTML = svg ? svg : `<div class="noimg">结构渲染失败<br>${fmtFormula(r.f||'')}</div>`;
    } else if (r.s && !RDKit){
      node.innerHTML = '<div class="noimg">结构引擎加载中…</div>';
    } else {
      node.innerHTML = `<div class="noimg">源数据无 SMILES<br>分子式：${fmtFormula(r.f||'—')}</div>`;
    }
  });
}

function render(){
  const grid = document.getElementById('grid');
  const pager = document.getElementById('pager');
  const empty = document.getElementById('empty');
  const total = FILTERED.length;
  if (total === 0){
    grid.innerHTML = '';
    empty.style.display = 'block';
    pager.innerHTML = '';
    return;
  }
  empty.style.display = 'none';
  const pages = Math.ceil(total / PER_PAGE);
  if (page >= pages) page = pages - 1;
  const start = page * PER_PAGE;
  const end = Math.min(start + PER_PAGE, total);
  const slice = FILTERED.slice(start, end);
  grid.innerHTML = slice.map((idx, k) => cardHTML(DATA[idx], start + k)).join('');
  drawStructures(slice);
  renderPager(pages, start, end, total);
}

function renderPager(pages, start, end, total){
  const pager = document.getElementById('pager');
  const sizes = [24, 50, 100, 200, 500];
  const selOpts = sizes.map(v =>
    `<option value="${v}"${v === PER_PAGE ? ' selected' : ''}>${v}</option>`).join('');
  let html = `<span class="pgsize-wrap">每页 <select id="pageSize" class="pgsize">${selOpts}</select> 条</span>`;
  html += `<button id="prev"${page<=0?' disabled':''}>上一页</button>`;
  html += `<span class="pginfo">第 ${page+1} / ${pages} 页 · 显示 ${start+1}-${end} / ${total.toLocaleString()}</span>`;
  html += `<button id="next"${page>=pages-1?' disabled':''}>下一页</button>`;
  pager.innerHTML = html;
  const ps = document.getElementById('pageSize');
  if (ps) ps.onchange = () => { PER_PAGE = parseInt(ps.value, 10) || 24; page = 0; render(); };
  const prev = document.getElementById('prev');
  const next = document.getElementById('next');
  if (prev && page > 0) prev.onclick = () => { page--; render(); window.scrollTo({top:0,behavior:'smooth'}); };
  if (next && page < pages-1) next.onclick = () => { page++; render(); window.scrollTo({top:0,behavior:'smooth'}); };
}

/* ---------- 启动 ---------- */
window.addEventListener('DOMContentLoaded', async () => {
  initRDKit();
  try{
    await load();
  }catch(e){
    document.getElementById('loading-text').textContent = '数据加载失败：' + e.message;
    console.error(e);
    return;
  }
  document.getElementById('loading').style.display = 'none';
  document.getElementById('search').addEventListener('input', debounce(search, 180));
  document.getElementById('catFilter').addEventListener('change', search);
  document.getElementById('sortField').addEventListener('change', onSortChange);
  document.getElementById('sortDir').addEventListener('change', onSortChange);
  // 产品代码: 点击卡片上的代码徽标即复制到剪贴板
  const grid = document.getElementById('grid');
  grid.addEventListener('click', (e) => {
    // 加入询价清单（纯前端 localStorage, 不涉及价格）
    const qb = e.target.closest('.qadd');
    if (qb){
      const qi = parseInt(qb.getAttribute('data-qidx'), 10);
      const r = DATA[FILTERED[qi]];
      if (r && globalThis.QuoteStore && QuoteStore.add(r)){
        qb.textContent = '✓ 已在清单'; qb.classList.add('added'); qb.disabled = true;
      }
      return;
    }
    const pc = e.target.closest('.pcode');
    if (!pc) return;
    const code = pc.getAttribute('data-code') || '';
    if (!code) return;
    navigator.clipboard.writeText(code).then(() => {
      pc.classList.add('copied');
      const lbl = pc.querySelector('.pcopy');
      if (lbl) lbl.textContent = '已复制';
      setTimeout(() => { pc.classList.remove('copied'); if (lbl) lbl.textContent = '复制'; }, 1100);
    }).catch(() => {});
  });
  search();   // 首屏: 有预览片就直接画, 不等完整分片(由 pvOnly 自动判断)
});
