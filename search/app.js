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
let CATMAP_STALE = null;          // {got,want}: 库索引与 stats 总数对不上 = 本地缓存是旧版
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
// ★ 2026-12-14: wasm URL 带版本号, 与 index.html 的 <link rel=preload> 完全一致才能命中预取;
//   顺带破 CDN 缓存(内容不变, 回访应直接命中 SW/浏览器缓存)。
async function initRDKit(){
  if (typeof initRDKitModule !== 'function'){
    console.warn('RDKit 脚本未加载');
    return;
  }
  try{
    const WASM_V = '?v=2';
    RDKit = await initRDKitModule({
      locateFile: (f) => 'lib/rdkit/' + f + (f.endsWith('.wasm') ? WASM_V : '')
    });
    RDKit.prefer_coordgen(true);   // 强制使用新版坐标生成器: 与首页侧栏结构图同一画法(取向规范、自适应居中、大小一致)
    console.log('RDKit 就绪');
    if (DATA.length) render();   // 数据已就绪则重绘当前页结构式
  }catch(e){
    console.warn('RDKit 初始化失败:', e);
    RDKit = null;
  }
}
// ★ 2026-12-15: 不再脚本顶部立刻下载 WASM。原来 preload + 顶部 kickRDKit 让 7MB wasm
//   在 head 解析时就抢跑, 慢网上和 app.js/元数据/预览片争带宽, 首屏放行拖到 50+s。
//   首屏放行不依赖 RDKit(卡片先显示"结构引擎加载中+分子式", 就绪后 render() 补画),
//   故推迟到 DOMContentLoaded 里 await load() 首屏放行之后再 kick。
let _rdkitInitStarted = false;
function kickRDKit(){ if (!_rdkitInitStarted){ _rdkitInitStarted = true; initRDKit(); } }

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
/* 2026-12-07g 调试用: 在流程各节点打印硝基 O–N–O。
 *   硝基被压扁(path: 60°/89°)时, 只有逐个节点测量才能定位是哪一步动了环原子却没带上端基 O。 */
/* 2026-12-08 调试用: 只在该步**引入了交叉**时打印, 用来定位是哪一步产生交叉(输出极短)。 */
function _prpDbgCross(blk, tag){
  if (!globalThis.__PRP_DBG || !blk) return;
  try {
    const P = _prpParseV2000(blk), nA = P.nAtoms|0, xy = _prpXYOf(P);
    if (!xy) return;
    const bonds = _prpBondsOf(P.bondLines, nA);
    if (!bonds.length) return;
    const c = _prpCrossCount(xy, bonds);
    if (c) console.log('[prp] cross ' + tag + ' = ' + c);
  } catch(e){}
}
function _prpDbgONO(blk, tag){
  if (!globalThis.__PRP_DBG || !blk) return;
  try {
    const P = _prpParseV2000(blk), nA = P.nAtoms|0, xy = _prpXYOf(P);
    if (!xy) return;
    const adj = _prpBuildAdj(P.bondLines, nA);
    const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3]||'');
    const out = [];
    for (let i=0;i<nA;i++){
      if (sym(i)!=='N') continue;
      const os = adj[i].filter(j=>sym(j)==='O');
      if (os.length!==2) continue;
      const v1=[xy[os[0]][0]-xy[i][0],xy[os[0]][1]-xy[i][1]], v2=[xy[os[1]][0]-xy[i][0],xy[os[1]][1]-xy[i][1]];
      const l1=Math.hypot(...v1), l2=Math.hypot(...v2);
      if (!(l1>1e-6 && l2>1e-6)) continue;
      const c = Math.max(-1,Math.min(1,(v1[0]*v2[0]+v1[1]*v2[1])/(l1*l2)));
      out.push('N'+(i+1)+'='+(Math.acos(c)*180/Math.PI).toFixed(1)+'°');
    }
    if (out.length) console.log('[ONO] '+tag+'  '+out.join('  '));
  } catch(e){}
}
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
    /* ★★ 2026-12-07g 硝基的 N–O 端基只许**沿原方向**伸缩, 不许改指向。
     *   实际链条(610,236 条全交叉实测, 511 条不合格由此而来):
     *   RDKit 描绘器把硝基一根 N–O 画成 0.98(中位 1.50) ⇒ 越过 0.85~1.25 区间 ⇒ 本函数来修;
     *   而该键是**单键**, 旧判据给它 MAX_DEG=180 ⇒ 为了躲拥挤把这个 O 绕 N 偏转,
     *   O–N–O 从 113.0° 直接掉到 89.0°, 再被 _prpSquareRings 的网格归位压到 60.0°。
     *   硝基 N 是 sp2, 两个 N–O 的相对方位由杂化固定, 与"单键可自由旋转"不是一回事。
     *   其它单键端基(C/F/Cl/Br)照旧放开: 绕单键转只改二面角, 不改内角。 */
    const symOfAt0 = q => (((L[4+q]||'').trim().split(/\s+/)[3]) || '');
    let nTermO = 0;
    if (symOfAt0(j) === 'N'){
      for (let t = 0; t < nA; t++) if (nb[t].length === 1 && nb[t][0] === j && symOfAt0(t) === 'O') nTermO++;
    }
    const MAX_DEG = (nTermO >= 2) ? 12 : (isMulti ? 30 : 180);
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
  /* ⑥ 端基构型(2026-12-07g): 硝基 N 是 sp2, 两个 N–O 的相对方位由杂化定死, 不是排版参数。
   *   实测 1,2-二硝基苯基: coordgen(A) 把一根 N=O 摆成 O–N–O 82°, depictor(E) 是 121.7°,
   *   而 A/E 择优此前只看交叉/键长/净空/压线 ⇒ 选了"版式更顺、化学错"的 A, 下游所有
   *   方正/兜底都在错的坐标上继续加工。每条硝基变形罚 400: 压过交叉(80/处)与压线
   *   (上限约 300), 但不至于盖过键长崩塌。化学正确必须优先于版式好看。 */
  let nitroPen = 0;
  if (nA <= 140){
    const sl = k => ((P.atomLines[k]||'').trim().split(/\s+/)[3] || '');
    for (let i = 0; i < nA; i++){
      if (sl(i) !== 'N') continue;
      const os = adj[i].filter(k => sl(k) === 'O' && adj[k].length === 1);
      if (os.length !== 2) continue;
      const v1 = [xy[os[0]][0]-xy[i][0], xy[os[0]][1]-xy[i][1]];
      const v2 = [xy[os[1]][0]-xy[i][0], xy[os[1]][1]-xy[i][1]];
      const l1 = Math.hypot(v1[0], v1[1]) || 1, l2 = Math.hypot(v2[0], v2[1]) || 1;
      const c = (v1[0]*v2[0] + v1[1]*v2[1]) / (l1*l2);
      const ono = Math.acos(Math.max(-1, Math.min(1, c))) * 180/Math.PI;
      if (ono < 90) nitroPen += 400;
    }
  }
  /* ★ 羰基 sp2 构型(2026-12-14): 与硝基同理, C=O 端基不该为了版式把键角压到 90°。
   *   实测 9-(2,4-二氧嘧啶-5-基)八氢吖啶二酮: depictor 把尿嘧啶环羰基压成 89/120/151,
   *   coordgen 是 117/120/123, 旧评分却选了 depictor。 */
  let carbonylPen = 0;
  if (nA <= 140){
    const sl = k => ((P.atomLines[k]||'').trim().split(/\s+/)[3] || '');
    const dbl = new Set();
    for (const line of P.bondLines){
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
      if (m && +m[3] === 2){ const a = +m[1]-1, b = +m[2]-1; dbl.add(a+'-'+b); dbl.add(b+'-'+a); }
    }
    for (let i = 0; i < nA; i++){
      if (sl(i) !== 'C' || adj[i].length !== 3) continue;
      const os = adj[i].filter(k => sl(k) === 'O' && adj[k].length === 1 && dbl.has(i+'-'+k));
      if (os.length !== 1) continue;
      const oth = adj[i].filter(k => k !== os[0]);
      const v = k => [xy[k][0]-xy[i][0], xy[k][1]-xy[i][1]];
      const a = v(oth[0]), b = v(oth[1]), c = v(os[0]);
      const an = (u, w) => {
        const l1 = Math.hypot(u[0],u[1])||1, l2 = Math.hypot(w[0],w[1])||1;
        return Math.acos(Math.max(-1,Math.min(1,(u[0]*w[0]+u[1]*w[1])/(l1*l2))))*180/Math.PI;
      };
      const mn = Math.min(an(a,b), an(a,c), an(b,c));
      if (mn < 100) carbonylPen += (100 - mn) * 25;
    }
  }
  return 100*bondPen + 2*angMean + 20*overPen + crossPen + labelPen + nitroPen + carbonylPen;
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
    /* ★ 触发条件不只"ipso 夹角不对"(2026-12-08): 六边形本身被拉歪/转歪时 ipso 夹角
     *   却可能正好 120 —— 实测 CC-ZZPmhobuK 的 2-羧基苯基 ipso 120/120 精确, 但整片
     *   环边离 0/60 网格中位 5°, 用户一眼看出"斜得不对"。所以再加一条: 环自身的方正度。 */
    let ehDev = 0;
    { let s2 = 0, c2 = 0;
      for (let k = 0; k < n; k++){
        const p = pos[j.cyc[k]], q3 = pos[j.cyc[(k+1)%n]];
        if (!p || !q3) continue;
        let an = Math.atan2(q3[1]-p[1], q3[0]-p[0]) * 180/Math.PI;
        let mm = ((an % 60) + 60) % 60; if (mm > 30) mm -= 60;
        s2 += mm; c2++;
      }
      if (c2) ehDev = Math.abs(s2/c2);
    }
    if(Math.abs(a1-target)<2 && Math.abs(a2-target)<2 && ehDev < 1.5) continue;   // 已达标, 不动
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
    /* ★ 画布尺寸必须用本次请求的 W/H(2026-12-07): 写死 250×195 时, 大图(900×690 等)
     *   会被按 250×195 反算出 0.28 的缩放, 整张图缩成画布左上角一小块。 */
    const _W=W,_H=H,_mg=10;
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

/* ★ 2026-12-13: 环外 sp² 二配位碳被后处理拧成尖角的收尾守卫。
 * 起因: 用户圈出滚动卡 CC-NxkqqP9ZL —— `C(=C-吲哚)` 的环外亚甲基碳(度2, 一单一双)
 *   源头 coordgen 画的是标准 120°, 但收短/净空兜底之后被推到 84.8°(肉眼明显不对),
 *   而渲染闸门只查"环内角平均偏差", 这类环外碳根本不在环里 ⇒ 五个判据全绿也没拦住。
 * 修法: 扫所有「非环 + 度2 + 恰一根双键 + 角度 <100° 或 >140°」的碳, 旋转其中一侧子树
 *   把夹角归位到 120°, 每侧都试、两侧子树都试, 取第一个让 _prpGateQuick 达标(或不倒退)
 *   且没有把任何原本合格的角弄坏的候选。放在所有几何修复之后、旋正之前 —— 旋正是刚体不改角度。 */
function _prpFixExocyclicSp2Angle(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const bOrder = new Map();
  for (const bl of P.bondLines){ const m = bl.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/); if (m) bOrder.set((+m[1]-1)+','+(+m[2]-1), +m[3]); }
  const ord = (a,b) => bOrder.get(a+','+b) || bOrder.get(b+','+a) || 1;
  /* 环外桥碳判据: 两个邻居彼此**不**直接相连(环内碳的两个相邻环原子必有 a-b 边)。
   * 不用"度≤1剥离"——稠环图里它会把环外的 =C 桥误留在环骨架(实测 CC-NxkqqP9ZL)。 */
  const linked = (a,b) => adj[a].includes(b);
  const isExoBridge = h => {
    if (adj[h].length!==2) return false;
    const [a,b]=adj[h];
    return !linked(a,b);
  };
  const angAt = (q,h,a,b) => {
    const ux=q[a][0]-q[h][0], uy=q[a][1]-q[h][1], vx=q[b][0]-q[h][0], vy=q[b][1]-q[h][1];
    return Math.abs(Math.atan2(ux*vy-uy*vx, ux*vx+uy*vy) * 180/Math.PI);
  };
  const reach = (fr, avoid) => {
    const S = new Set([fr]), st=[fr];
    while (st.length){ const v=st.pop(); for (const w of adj[v]){ if (w===avoid||S.has(w)) continue; S.add(w); st.push(w); } }
    return S;
  };
  const spin = (q, S, h, d) => {
    const c=Math.cos(d*Math.PI/180), s=Math.sin(d*Math.PI/180);
    for (const w of S){ const ox=q[w][0]-q[h][0], oy=q[w][1]-q[h][1];
      q[w]=[q[h][0]+c*ox-s*oy, q[h][1]+s*ox+c*oy]; }
  };
  /* 统计"尖角"数量(度2原子 <100° 或 >140°), 防止修一处却把别处拧成尖角。
   * 不能数"合格角": 旋转子树会带动环上原子的角在 108~132 之间漂移, 那是正常的, 不该否决。 */
  const badCount = q => {
    let g=0;
    for (let h=0;h<nA;h++){
      if (adj[h].length!==2) continue;
      const [a,b]=adj[h];
      const v=angAt(q,h,a,b);
      if (v<100 || v>140) g++;
    }
    return g;
  };
  const baseBad = badCount(xy);
  const baseGate = _prpGateQuick(blk);
  let cur = blk, curXY = xy, fixed = 0;
  for (let h=0;h<nA;h++){
    if (sym(h)!=='C' || !isExoBridge(h) || adj[h].length!==2) continue;
    const [a,b]=adj[h];
    let nDouble=0; for (const w of adj[h]) if (ord(h,w)===2) nDouble++;
    if (nDouble!==1) continue;                 // 只修一单一双的 sp²; 两根双键是累积二烯应 180
    const ang = angAt(curXY,h,a,b);
    if (ang>=100 && ang<=140) continue;        // 本来就合格不动
    const SA=reach(a,h), SB=reach(b,h);
    if (SA.size>160 || SB.size>160) continue;  // 子树过大不动(风险高)
    const signed = (()=>{ const ux=curXY[a][0]-curXY[h][0], uy=curXY[a][1]-curXY[h][1],
      vx=curXY[b][0]-curXY[h][0], vy=curXY[b][1]-curXY[h][1];
      return Math.atan2(ux*vy-uy*vx, ux*vx+uy*vy)*180/Math.PI; })();
    let best=null;
    for (const [nm,S] of [['A',SA],['B',SB]]){
      for (const d of [120-Math.abs(signed), -(120-Math.abs(signed)), 120+Math.abs(signed), -(120+Math.abs(signed))]){
        if (!isFinite(d) || Math.abs(d)<1e-6) continue;
        const q=curXY.map(p=>[p[0],p[1]]);
        spin(q,S,h,d);
        const na2=angAt(q,h,a,b);
        if (na2<109 || na2>125) continue;      // 没修好
        if (badCount(q) > baseBad) continue;   // 尖角数不能增加(不能弄坏别处)
        const nb2=_prpSetXY(cur, q);
        if (!nb2 || !_prpGateQuick(nb2)) continue; // 守门不过(原本就不过的也不放行, 保守)
        if (baseGate && !_prpGateQuick(nb2)) continue;
        best={blk:nb2,xy:q}; break;
      }
      if (best) break;
    }
    if (best){ cur=best.blk; curXY=best.xy; fixed++;
      if (globalThis.__PRP_DBG) console.log('[prp] exocyclic sp2 angle', sym(h)+(h+1), ang.toFixed(0)+'→'+angAt(curXY,h,a,b).toFixed(0)); }
  }
  return fixed ? cur : blk;
}

/* ★ 2026-12-13: 残余端基缺陷收尾守卫(羰基白偏 / 字母端基压线)。
 * 与 render_gate.js 独立实现同口径: _prpGateQuick 与本闸门判据有差异, 不用它做裁决。
 * 只对明确有缺陷的卡动手, 且修完必须"全套指标不倒退 + 目标缺陷显著改善"。
 * ① 羰基白偏: C(=O) 且 O 偏离外角平分线>12°, 把 O 旋到平分线(保持键长)。
 * ② 端基压线: 字母端基到非键合键段<0.40, 以压线键两端为轴旋转其子树扫角。 */
function _prpFixResidualTerm(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const bOrder = new Map();
  for (const bl of P.bondLines){ const m = bl.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/); if (m) bOrder.set((+m[1]-1)+'|'+(+m[2]-1), +m[3]); }
  const ord = (a,b) => bOrder.get(a+'|'+b) || bOrder.get(b+'|'+a) || 1;
  const U = (q,a,b) => { const dx=q[a][0]-q[b][0], dy=q[a][1]-q[b][1], d=Math.hypot(dx,dy)||1; return [dx/d,dy/d]; };
  const ang = (u,v) => Math.acos(Math.max(-1,Math.min(1,u[0]*v[0]+u[1]*v[1])))*180/Math.PI;
  const reach = (fr,av) => { if(fr==null||!adj[fr])return new Set(); const S=new Set([fr]),st=[fr]; while(st.length){const v=st.pop();if(!adj[v])continue;for(const w of adj[v]){if(w===av||S.has(w))continue;S.add(w);st.push(w);}}return S; };
  const spin = (q,S,h,d) => { const c=Math.cos(d*Math.PI/180),s=Math.sin(d*Math.PI/180);for(const w of S){const ox=q[w][0]-q[h][0],oy=q[w][1]-q[h][1];q[w]=[q[h][0]+c*ox-s*oy,q[h][1]+s*ox+c*oy];} };
  const ptSeg = (p,a,b) => { const dx=b[0]-a[0],dy=b[1]-a[1],L=dx*dx+dy*dy;if(!L)return Math.hypot(p[0]-a[0],p[1]-a[1]);let t=((p[0]-a[0])*dx+(p[1]-a[1])*dy)/L;t=Math.max(0,Math.min(1,t));return Math.hypot(p[0]-(a[0]+t*dx),p[1]-(a[1]+t*dy)); };
  const medOf = q => { const ds=bonds.map(([a,b])=>Math.hypot(q[a][0]-q[b][0],q[a][1]-q[b][1])).sort((p,r)=>p-r); return ds[(ds.length>>1)]; };
  /* 全套指标快照: cross / 最小非键 / 最小键长比 / 最大键长比 / 环角 / 最小标签净空 */
  const snap = q => {
    const med=medOf(q), ds=bonds.map(([a,b])=>Math.hypot(q[a][0]-q[b][0],q[a][1]-q[b][1]));
    let nb=9,gap=9;
    for(let i=0;i<nA;i++)for(let j=i+1;j<nA;j++){ if(adj[i].includes(j))continue; const d=Math.hypot(q[i][0]-q[j][0],q[i][1]-q[j][1])/med; if(d<nb)nb=d; }
    for(let i=0;i<nA;i++){ const s=sym(i); if(!s||s==='C'||s==='H')continue; for(const[a,b] of bonds){ if(a===i||b===i||adj[i].includes(a)||adj[i].includes(b))continue; const g=ptSeg(q[i],q[a],q[b])/med; if(g<gap)gap=g; } }
    return { cross:_prpCrossCount(q,bonds), nb, rrMin:Math.min(...ds)/med, rrMax:Math.max(...ds)/med, gap };
  };
  const okSnap = (s,base) => s.cross<=base.cross && s.nb>=base.nb-0.01 && s.rrMin>=base.rrMin-0.01
      && s.rrMax<=base.rrMax+0.01 && s.gap>=base.gap-0.01;
  const baseSnap=snap(xy);
  let cur=blk,curXY=xy,fixed=0;

  /* ① 羰基白偏 */
  for(let c=0;c<nA;c++){
    if(sym(c)!=='C')continue;
    const hv=adj[c].filter(k=>sym(k)&&sym(k)!=='H'); if(hv.length!==3)continue;
    const os=hv.filter(k=>sym(k)==='O'&&adj[k].length===1&&ord(c,k)===2); if(os.length!==1)continue;
    const o=os[0],oth=hv.filter(k=>k!==o);
    const u=U(curXY,oth[0],c),v=U(curXY,oth[1],c);
    const bx=-(u[0]+v[0]),by=-(u[1]+v[1]),bl=Math.hypot(bx,by);if(!(bl>1e-6))continue;
    const dev=ang([bx/bl,by/bl],U(curXY,o,c)); if(dev<=15)continue;
    const r=Math.hypot(curXY[o][0]-curXY[c][0],curXY[o][1]-curXY[c][1]);
    const q=curXY.map(p=>[p[0],p[1]]); q[o]=[curXY[c][0]+bx/bl*r,curXY[c][1]+by/bl*r];
    const sn=snap(q); if(!okSnap(sn,baseSnap))continue;
    const nb2=_prpSetXY(cur,q); if(!nb2)continue;
    cur=nb2;curXY=q;fixed++;
    if(globalThis.__PRP_DBG)console.log('[prp] residual carbonyl',sym(c)+'C'+(c+1),dev.toFixed(0)+'→0');
  }
  /* ② 端基压线 */
  for(let i=0;i<nA;i++){
    const s=sym(i); if(!s||s==='C'||s==='H'||adj[i].length!==1)continue;
    const nbr=adj[i][0],med=medOf(curXY);
    let worst={g:9,bond:null};
    for(const[a,b] of bonds){if(a===i||b===i||a===nbr||b===nbr)continue;const g=ptSeg(curXY[i],curXY[a],curXY[b])/med;if(g<worst.g)worst={g,bond:[a,b]};}
            if(worst.g>=0.40||!worst.bond)continue;
    let best=null;
    for(const axis of worst.bond){
      const other=worst.bond[0]===axis?worst.bond[1]:worst.bond[0];
      const S=reach(axis,other);if(S.size>70)continue;
      for(let d=-180;d<180;d+=5){if(d===0)continue;
        const q=curXY.map(p=>[p[0],p[1]]);spin(q,S,axis,d);
        let g=9;for(const[a,b] of bonds){if(a===i||b===i||a===nbr||b===nbr)continue;const gg=ptSeg(q[i],q[a],q[b])/med;if(gg<g)g=gg;}
        if(g<0.42)continue;
        const sn=snap(q);const nb2=_prpSetXY(cur,q);
        if(!okSnap(sn,baseSnap))continue;
        if(nb2){best={q,blk:nb2,g};break;}
      }
      if(best)break;
    }
    if(best){cur=best.blk;curXY=best.q;fixed++;
      if(globalThis.__PRP_DBG)console.log('[prp] residual labelgap',s+(i+1),worst.g.toFixed(2)+'→'+best.g.toFixed(2));}
  }
  return fixed?cur:blk;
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
  /* ★ 2026-12-14: 稠合母核不能从 _prpPendantSystems 里找 —— 那函数只返回"单点悬挂系",
   *   八氢吖啶-1,8-二酮这种双环己烯酮+N 的稠合核心被拆成两个悬挂苯环(7/12), 核心永远找不到 ⇒
   *   两个环羰基停在 95°/145°, =O 压到 9-芳基键上。改为直接按"共享≥2 原子的环组"识别母核。 */
  const ringGroups = [];
  {
    const par = rings.map((_, i) => i);
    const find = i => { while (par[i] !== i){ par[i] = par[par[i]]; i = par[i]; } return i; };
    for (let i = 0; i < rings.length; i++) for (let j = i + 1; j < rings.length; j++){
      let sh = 0; for (const a of rings[i].r) if (rings[j].r.indexOf(a) >= 0) sh++;
      if (sh >= 2){ const x = find(i), y = find(j); if (x !== y) par[x] = y; }
    }
    const gm = new Map();
    rings.forEach((o, i) => { const k = find(i); if (!gm.has(k)) gm.set(k, []); gm.get(k).push(o); });
    for (const grp of gm.values()) ringGroups.push(grp);
  }
  for (const grp of ringGroups){
    const S = new Set(); for (const { r } of grp) for (const a of r) S.add(a);
    let six = 0, other = 0;
    for (const { t } of grp){ if (t === 6) six++; else other++; }
    if (six < 2 || other) continue;
    const r6 = new Set();
    for (const { t, r } of grp) if (t === 6) for (const a of r) r6.add(a);
    let nCount = 0, carbonyl = 0, ringCarbonyl = 0;
    for (const a of S){
      if (sym(a) === 'N') nCount++;
      if (sym(a) !== 'C') continue;
      for (const b of adj[a]) if (sym(b) === 'O' && dbl.has(a+'-'+b)){
        carbonyl++; if (r6.has(a)) ringCarbonyl++;
      }
    }
    if (nCount === 1 && carbonyl >= 2 && ringCarbonyl >= 1){ core6 = r6; coreSys = { S }; break; }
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

/* ★ 2026-12-07 v2 用户定则重写: 稠合母核的"方正"= 共享键竖直, 不是"对边水平"。
 *
 *   用户两问的实测根因(_diag_fuse.js / _diag_grid.js, 5 条截图分子):
 *   ① 稠合环对的共享键一律 60°/120°, 离竖直恒差 **30°**, 两环沿 ±30° 斜串
 *      —— 这就是"主体结构斜成 60 度"。对稠合环, "对边水平"(相位 0) 恰恰使共享键落在 60°;
 *         只有相位 30(网格 30/90/150) 才让共享键竖直、两环左右并列。
 *   ② 原 B 段让每个悬挂环各自"补回网格"(相位恒归于 0), 与母核网格**无关联** ⇒ 环-环连键
 *      被夹在两种网格之间, 实测偏差 1.5~10°(DGB000020 R3 连键 -56.3°±3.7)。
 *      —— 这就是"你能成 60/120 的你不保持住"。
 *   ③ 更深一层: 方正度根本没进 evalPts 评分项, 所以 B 段算出的转角即使更方正也不会被采纳
 *      (只要拥挤指标没变好就被 betterK 判负) ⇒ 环相位随机残留。
 *
 *   本版把方正度做成**构造性约束**, 不再靠评分搜索:
 *     A) 整图刚性旋转, 让主稠合体系的共享键 → 90°(竖直); 无稠合时主环相位 → 0°(对边水平)。
 *     B) 按"环-环单键图"BFS 定父子, 每个子环绕自身 ipso 自转, 相位对齐同一网格
 *        (TARGET + 60°k, k=0..5 全部合法, 取向不同), 在 6 个等价解里挑拥挤最小者。
 *        父环相位已对齐 ⇒ 芳香环的环外键天然在角平分线上(±60°) ⇒ 连键自动落回网格。
 *     C) 6 个解全不达标才沿连键轴**纯外推**(k×中位键长, 拉长键疏散) —— 绝不动环内几何。
 *
 *   全程只做刚性运动(整图旋转/绕原子旋转/平移), 键长、键角、环内角一个数都不变。
 *   评分优先序沿用候选排序铁律: 键线交叉 → 原子贴太近(<0.40) → 键贴原子(<0.45)
 *     → 标签净空(<LABEL_GAP_MIN) → 超长键(>2.59) → 键贴原子/净空综合越大越好 → 最长键比越小越好
 */
/* ============ 稠环几何重建(2026-12-07) ============
 * 问题: RDKit/coordgen 给 5-6 稠合体系(苯并噻唑/苯并咪唑/苯并三唑/吡唑并吡啶/DOPO/茚二酮…)
 *   的坐标**本身就不是正多边形** —— 同一个苯并六元环六条边偏离 30° 网格 0.2~6° 不等。
 *   这种形状任何刚性旋转都救不回来(实测 BZT000001: 原始 0.18°, 我们转完反而 6°)。
 * 做法: 把稠环体系按**理想多边形**重排 —— 六元环正六边形(边长 = 体系中位键长), 五元环正五边形
 *   (与母环共用一条边), 再把每个取代基**整块刚性转**到新位置(用该原子环外键角平分线的增量)。
 * 只处理"含 5 元环且六元环确实不规则(>2°)"的体系, 其余原样返回 —— 把影响面压到最小。
 */
function _prpRebuildFused(pts, rings, adj, inRing){
  const Ang = (a, b) => Math.atan2(b[1]-a[1], b[0]-a[0]) * 180/Math.PI;
  const dist = (a, b) => Math.hypot(b[0]-a[0], b[1]-a[1]);
  const m = rings.length;
  if (m < 2) return null;
  const par = Array.from({length:m}, (_, i) => i);
  const find = i => { while (par[i] !== i){ par[i] = par[par[i]]; i = par[i]; } return i; };
  const uni = (i, j) => { const a = find(i), b = find(j); if (a !== b) par[a] = b; };
  for (let i = 0; i < m; i++) for (let j = i+1; j < m; j++){
    let sh = 0; for (const a of rings[i].ring) if (rings[j].ring.includes(a)) sh++;
    if (sh >= 2) uni(i, j);
  }
  const groups = new Map();
  for (let i = 0; i < m; i++){ const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); }

  /* 各稠合体系自己的环原子: 跨体系的取代基**不许刚性搬**(由它自己的体系重建),
   *   否则后一个体系刚摆好的网格会被前一个体系的"整块旋转"抹掉(实测核心 0° → 18°)。 */
  const grpAtoms = new Map();
  for (const [r0, list] of groups){
    const st = new Set(); for (const i of list) rings[i].ring.forEach(a => st.add(a));
    grpAtoms.set(r0, st);
  }
  /* 只有"含 5-6 稠合、会被自己重建"的体系才拦着不让别人搬; 单纯六元环体系
   *   (悬挂苯环)不重建, 必须跟着搬, 否则会留在原处和新骨架撞在一起(实测 AB/G 双 0.22)。 */
  const rebuildGrpAtoms = new Set();
  for (const [r0, list] of groups){
    const sz = list.map(i => rings[i].size);
    if (!sz.includes(5) || !sz.includes(6)) continue;
    grpAtoms.get(r0).forEach(a => rebuildGrpAtoms.add(a));
  }

  const newPos = new Map();
  let moved = 0;
  const okGrp = new Set();     // 真的重建成功(验收过)的环 —— B/D1 禁令只对它们生效

  for (const idxs of groups.values()){
    /* ★ base 必须**每个体系重新取一次**(2026-12-07 实测): 两个稠合体系常互相嵌在对方的
     *   取代基里(核心 ↔ 苯并咪唑), 前面体系刚摆好的坐标若不在后一个体系的 base 里,
     *   后一个体系会用**原始坐标**重摆并写回, 把前一个的成果直接抹掉(实测核心环 0° → 12°)。 */
    const base = pts.map(p => [p[0], p[1]]);
    const _T = (m) => { if (globalThis.__PRP_TRACE) console.log('[sq] G', idxs.map(i=>i+':'+rings[i].size).join(','), m); };
    const sizes = idxs.map(i => rings[i].size);
    if (!sizes.includes(5) || !sizes.includes(6)){ _T('skip 非5-6'); continue; }
    const sysAtoms = new Set(); idxs.forEach(i => rings[i].ring.forEach(a => sysAtoms.add(a)));
    /* 规则度: 体系里六元环边偏离 30° 网格的最大值 */
    let maxDev = 0;
    for (const i of idxs){
      if (rings[i].size !== 6) continue;
      const r = rings[i].ring;
      for (let k = 0; k < r.length; k++){
        let d = Ang(base[r[k]], base[r[(k+1) % r.length]]) % 30;
        d = Math.min(Math.abs(d), 30 - Math.abs(d));
        if (d > maxDev) maxDev = d;
      }
    }
    if (maxDev <= 2.0){ _T('skip 已方正 '+maxDev.toFixed(2)); continue; }
    /* 体系键长中位数 */
    const lens = [];
    for (const i of idxs){ const r = rings[i].ring; for (let k = 0; k < r.length; k++) lens.push(dist(base[r[k]], base[r[(k+1) % r.length]])); }
    lens.sort((a, b) => a - b);
    const L = lens[(lens.length/2) | 0] || 1.4;
    /* 外部碎片: 必须每个只通过一根键挂在体系上, 否则放弃该体系(免得撕裂) */
    const extOf = new Map();      // 体系原子 -> [{ atoms:Set }]
    let bad = false;
    const seenExt = new Set();
    for (const A of sysAtoms){
      for (const X of adj[A]){
        if (sysAtoms.has(X) || seenExt.has(X)) continue;
        const comp = new Set([X]); const st = [X];
        while (st.length){
          const v = st.pop();
          for (const w of adj[v]){ if (w === A || comp.has(w)) continue; if (sysAtoms.has(w)){ bad = true; continue; } comp.add(w); st.push(w); }
        }
        if (bad) break;
        comp.forEach(a => seenExt.add(a));
        if (!extOf.has(A)) extOf.set(A, []);
        extOf.get(A).push(comp);
      }
      if (bad) break;
    }
    if (bad){ _T('skip 碎片多挂'); continue; }

    const np = new Map();
    const done = new Set();
    /* ===== 摆位: 六元环优先上 30° 网格, 五元环最后"收口" =====
     *   正则五边形的两条非邻边夹角只有 144°, 不可能同时落在 30° 网格上 ⇒ 若拿五元环当
     *   中间体去推六元环, 六元环必然被拧偏 6°(BZT000001 实测: 苯并环与嘧啶环一正一负
     *   各 3°, 整图回转按**平均**偏差转 ⇒ 永远回不到网格)。所以顺序反转: 六元环全部先
     *   按网格摆好, 五元环只负责用"圆交"补上剩下的顶点 —— 五元环略不规整是可接受的
     *   (ChemDraw 画苯并噻唑就是这样), 六元环必须方正。 */
    const six = idxs.filter(i => rings[i].size === 6);
    const rest = idxs.filter(i => rings[i].size !== 6);
    if (!six.length){ _T('skip 无六元环'); continue; }
    /* 根环 = 六元环里与别的环牵连最多的那个 */
    const nRel = i => idxs.reduce((s, j) => {
      if (j === i) return s;
      const sh = rings[j].ring.filter(a => rings[i].ring.includes(a)).length;
      if (sh >= 2) return s + 1;
      return s + (rings[j].ring.some(a => adj[a].some(w => rings[i].ring.includes(w))) ? 0.5 : 0);
    }, 0);
    let root = six[0];
    for (const i of six) if (nRel(i) > nRel(root)) root = i;
    {
      /* ★ 根六边形不能"逐原子各自取整": 原始坐标本身不规则时, 相邻两原子的角度可能落到
       *   同一个 60° 格上(实测 18/19 撞成同一点, 边长 0.00)。必须按环序**统一步进 60°**,
       *   只把起始角取整 —— 这是构造性约束, 不是拟合。 */
      const r = rings[root].ring, nv = r.length;
      let cx = 0, cy = 0; r.forEach(a => { cx += base[a][0]; cy += base[a][1]; }); cx /= r.length; cy /= r.length;
      const angs = r.map(a => Ang([cx, cy], base[a]));
      let wind = 0;
      for (let k = 0; k < nv; k++){
        let d = angs[(k+1) % nv] - angs[k];
        d = ((d + 180) % 360 + 360) % 360 - 180;
        wind += d;
      }
      const sgn = wind >= 0 ? 1 : -1;
      const th0 = Math.round(angs[0] / (360/nv)) * (360/nv);
      for (let k = 0; k < nv; k++){
        const t = (th0 + sgn*k*360/nv) * Math.PI/180;
        np.set(r[k], [cx + L*Math.cos(t), cy + L*Math.sin(t)]);
      }
      done.add(root);
    }
    /* 已摆原子的重心(不含某环自己的原子): 判"新环该放哪一侧" */
    const centroidExcept = (rj) => {
      const own = new Set(rings[rj].ring);
      let cx = 0, cy = 0, n = 0;
      for (const [a, p] of np){ if (own.has(a)) continue; cx += p[0]; cy += p[1]; n++; }
      return n ? [cx/n, cy/n] : null;
    };
    /* 共边贴合: rj 与已摆环共边 (A,B), 按正多边形铺到"另一侧" */
    const placeOn = (rj, A, B) => {
      const nv = rings[rj].ring.length;
      const P1 = np.get(A), P2 = np.get(B);
      if (!P1 || !P2) return false;
      const Le = dist(P1, P2);
      const R = Le / (2 * Math.sin(Math.PI / nv));
      const mid = [(P1[0]+P2[0])/2, (P1[1]+P2[1])/2];
      let nx = -(P2[1]-P1[1]), ny = (P2[0]-P1[0]);
      const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
      const cc = centroidExcept(rj);
      if (cc && (cc[0]-mid[0])*nx + (cc[1]-mid[1])*ny > 0){ nx = -nx; ny = -ny; }
      const h = R * Math.cos(Math.PI / nv);
      const C = [mid[0] + nx*h, mid[1] + ny*h];
      const aA = Math.atan2(P1[1]-C[1], P1[0]-C[0]);
      const aB = Math.atan2(P2[1]-C[1], P2[0]-C[0]);
      const dA = ((aB - aA) % (2*Math.PI) + 2*Math.PI) % (2*Math.PI);
      const stepAng = 2*Math.PI/nv;
      const sgn = Math.abs(dA - stepAng) <= Math.abs(dA - (2*Math.PI - stepAng)) ? 1 : -1;
      const r = rings[rj].ring;
      const ia = r.indexOf(A);
      const stepIdx = (r[(ia+1) % nv] === B) ? 1 : -1;
      for (let k = 0; k < nv; k++){
        const p = [C[0] + R*Math.cos(aA + sgn*stepAng*k), C[1] + R*Math.sin(aA + sgn*stepAng*k)];
        const atom = r[((ia + stepIdx*k) % nv + nv) % nv];
        if (!np.has(atom)) np.set(atom, p);
      }
      return true;
    };
    /* 单键贴合: A 已摆, rj 经 A—B 挂上去。
     *   ★ 不能只按"桥键落角平分线 + 六元环上网格"硬拼(2026-12-07 实测): 苯并噻唑并嘧啶
     *     这类体系里, 18 号碳同时连 10/19/17 三根环键, 桥键落角平分线后五元环的
     *     |10−12| 只能是 L 或 2L —— 前者两环叠一起, 后者五元环退化成一条直线
     *     (原子正落在键上: AB 0.00 / X 交叉 / G 0.00 全爆)。
     *     真实图解里桥键与六元环相位是**联合**定的: 枚举 (桥键方向 ψ, 子环相位 φ),
     *     要求五元环对角距 ≈1.618L(正五边形), 取最接近的那个。 */
    const placeByBond = (rj, A, B) => {
      const pA = np.get(A);
      if (!pA) return false;
      if (np.has(B)) return true;
      const nbrs = adj[A].filter(w => inRing.has(w) && w !== B);
      let bis = null;
      if (nbrs.length === 2){
        let ux = 0, uy = 0;
        for (const w of nbrs){ const p = np.get(w) || base[w]; const l = dist(pA, p) || 1;
          ux += (p[0]-pA[0])/l; uy += (p[1]-pA[1])/l; }
        bis = Math.atan2(-uy, -ux) * 180/Math.PI;
        bis = Math.round(bis / 30) * 30;
      }
      const r = rings[rj].ring, nv = r.length, ia = r.indexOf(B);
      const others = [];
      for (const [a, p] of np) if (a !== B && !r.includes(a)) others.push(p);
      /* 需要靠这个环"收口"的五元环: 摆完后只剩一个顶点、且它的两个邻居都已定 */
      const closers = [];
      for (const ri of rest) closers.push(ri);
      let best = null, bestS = Infinity;
      /* ψ(桥键方向)允许 15° 步长: 该原子常有三根环键(苯并/噻唑的稠合碳), 没有"环外键落角平分线"
       *   的约束; 卡死 30° 会让五元环永远只能取 120° 那档(内角挤出 90/126, 用户判"变形")。
       *   六元环自身的相位 φ 仍然只走 30° 步长 —— 环方正才是硬指标。 */
      for (let ks = 0; ks < 24; ks++){
        const psi = ks*15;
        const pB = [pA[0] + L*Math.cos(psi*Math.PI/180), pA[1] + L*Math.sin(psi*Math.PI/180)];
        for (const wdir of [1, -1]){
        for (let k = 0; k < 12; k++){
          const phi = k*30;
          /* ★ 环的**走向**必须两种都试(2026-12-07 实测): 环原子表若是顺时针存的,
           *   一律按 +60 步进会摆出"镜像"的环 —— 六边形本身没错, 但顶点标签镜像,
           *   B 的邻居落到另一侧, 五元环就永远收不拢(best none, 该库 57% 相位不达标)。 */
          const arr = []; let p = pB;
          for (let q = 0; q < nv; q++){
            arr.push([r[((ia + wdir*q) % nv + nv) % nv], [p[0], p[1]]]);
            const t = (phi + wdir*q*(360/nv)) * Math.PI/180;
            p = [p[0] + L*Math.cos(t), p[1] + L*Math.sin(t)];
          }
          let s = 0, dead = false;
          for (const [a, pp] of arr){
            const dd = Math.hypot(pp[0]-base[a][0], pp[1]-base[a][1]) / L;
            s += 0.02*dd*dd;
          }
          for (const [a, pp] of arr){
            for (const oz of others){
              if (Math.hypot(pp[0]-oz[0], pp[1]-oz[1]) / L < 0.70){ dead = 1; break; }
            }
            if (dead) break;
          }
          if (dead) continue;
          if (bis !== null){
            let dv = Math.abs(((psi - bis) % 360 + 540) % 360 - 180);   // 桥键偏离角平分线
            if (dv > 90) dv = 180 - dv;
            s += 0.35 * dv / 30;
          }
          /* 五元环闭合性: 光卡"对角 ≈1.618L"不够(2026-12-07 用户红框: 噻唑环变形)。
           *   实测对角都对得差不多, 内角却是 106/98/126/90/120 —— 90 与 126 相邻, 看着就是折了。
           *   根因: 两条共用边在 30° 网格上只能取到 120° 或 150°, 而正五边形要 144°;
           *   取 120° 那档就会挤出 90/126。所以评分必须**直接按内角偏离 108° 罚**,
           *   让搜索去挑那档 150°(≈144°)的摆法。 */
          for (const ri of closers){
            const rr = rings[ri].ring;
            const pos = new Map();
            for (const [a, pp] of arr) pos.set(a, pp);
            for (const a of rr) if (!pos.has(a) && np.has(a)) pos.set(a, np.get(a));
            const room = rr.filter(a => !pos.has(a));
            if (room.length !== 1) continue;
            /* ★ 收口点的两个邻居必须按**环序**取前后两项(2026-12-07 实测): 用"剩下的前两个"
             *   只是巧合在五元环第 2 位成立, 顶点排在别处就取到不相邻的原子, 圆交半径全错
             *   ⇒ 该库 57% 的分子被判"摆不下"直接放弃重建。 */
            const idx0 = rr.indexOf(room[0]), nrr = rr.length;
            const n1 = rr[(idx0 - 1 + nrr) % nrr], n2 = rr[(idx0 + 1) % nrr];
            if (!pos.has(n1) || !pos.has(n2)) continue;
            const avoid = rr.filter(x => x !== room[0] && x !== n1 && x !== n2).map(x => pos.get(x)).filter(Boolean);
            pos.set(room[0], circleClose(room[0], pos.get(n1), pos.get(n2), avoid));
            /* 边长剑走样直接否掉 */
            for (let u = 0; u < nrr; u++){
              const p1 = pos.get(rr[u]), p2 = pos.get(rr[(u+1) % nrr]);
              if (!p1 || !p2) continue;
              const de = Math.hypot(p1[0]-p2[0], p1[1]-p2[1]) / L;
              if (de > 1.30 || de < 0.72){ dead = 3; break; }
            }
            if (dead) break;
            /* 内角罚: 目标 108°, 超出 [88,128] 直接否掉 */
            let angSum = 0;
            for (let u = 0; u < nrr; u++){
              const A = pos.get(rr[(u+nrr-1) % nrr]), B = pos.get(rr[u]), C = pos.get(rr[(u+1) % nrr]);
              if (!A || !B || !C) continue;
              const ux = A[0]-B[0], uy = A[1]-B[1], vx = C[0]-B[0], vy = C[1]-B[1];
              const lu = Math.hypot(ux, uy) || 1, lv = Math.hypot(vx, vy) || 1;
              const ang = Math.acos(Math.max(-1, Math.min(1, (ux*vx+uy*vy)/(lu*lv)))) * 180/Math.PI;
              if (ang < 88 || ang > 128){ dead = 4; break; }
              angSum += Math.abs(ang - 108);
            }
            if (dead) break;
            s += 0.35 * angSum;
          }
          if (dead) continue;
          if (s < bestS){ bestS = s; best = arr; }
        }
        }
      }
      if (globalThis.__PRP_DBG && globalThis.__PRP_TRACE)
        console.log('[sq] T3 placeByBond', (A+1)+'-'+(B+1), 'best', best?bestS.toFixed(2):'none', 'closers', closers.length);
      if (!best) return false;
      for (const [a, pp] of best) if (!np.has(a)) np.set(a, pp);
      return true;
    };
    /* 圆交收口: a 只剩这一个顶点, 用两个已定邻居 p、q 各作半径 L 的圆求交。
     *   ★ 两个交点必须选"离环上其他原子更远"的那个(即 10-12 连线的外侧): 按"离原位近"
     *     选会挑到环内侧那点, 收口原子直接贴在隔一个位置的环原子上(实测 11-17 只有 0.42L)。 */
    const circleClose = (a, p, q, avoid) => {
      const d = dist(p, q) || 1e-6;
      const r = Math.min(L*1.35, Math.max(L, d/2*1.02));
      const h = Math.sqrt(Math.max(0, r*r - d*d/4));
      const mx = (p[0]+q[0])/2, my = (p[1]+q[1])/2;
      const ux = (q[0]-p[0])/d, uy = (q[1]-p[1])/d;
      const c1 = [mx - uy*h, my + ux*h], c2 = [mx + uy*h, my - ux*h];
      if (avoid && avoid.length){
        const md = c => { let m = 9; for (const oz of avoid) m = Math.min(m, dist(c, oz)); return m; };
        return md(c1) >= md(c2) ? c1 : c2;
      }
      return dist(c1, base[a]) <= dist(c2, base[a]) ? c1 : c2;
    };
    let guard = 0, prog = true;
    while (prog && guard++ < 30){
      prog = false;
      /* ① 六元环: 先共边, 再单键 */
      for (const rj of six){
        if (done.has(rj)) continue;
        for (const ri of six){
          if (!done.has(ri)) continue;
          const sh = rings[rj].ring.filter(a => rings[ri].ring.includes(a));
          if (sh.length !== 2 || !np.has(sh[0]) || !np.has(sh[1])) continue;
          if (placeOn(rj, sh[0], sh[1])){ done.add(rj); prog = true; break; }
        }
        if (done.has(rj)) continue;
        /* ★ 支撑原子不能只在别的六元环里找(2026-12-07 实测): 噻唑并嘧啶并苯并这类体系,
         *   两个六元环之间**没有直接键**, 全靠五元环的 S/N 桥接 —— 只在六元环之间找就找不到
         *   支撑原子, 于是退化成"先用正则五边形铺开", 五元环两条非邻边夹角 144° 不在网格上,
         *   第二个六元环被拖偏 6°(BZT 实测该拓扑相位 100% 不达标)。改为"任意已摆原子"作支撑。 */
        {
          const ks = [];
          for (const a of np.keys()) for (const b of rings[rj].ring)
            if (adj[a].includes(b) && !np.has(b)) ks.push([a, b]);
          /* ★ 支撑不止一根时要逐个试, 不能"只认唯一支撑"(2026-12-07 实测 BZT 5-6-6 三环稠合):
           *   苯并噻唑的苯并环与二氢嘧啶环之间**没有直接共边**, 全靠噻唑环的 C2/N2 桥接,
           *   第二个六元环能挂上的支撑往往有 2 根以上 ⇒ 卡 ks.length===1 就整块摆不上,
           *   验收不过 ⇒ 体系放弃 ⇒ 骨架永远歪着(BZT005251 PH 18 条边)。 */
          for (const [ka, kb] of ks){ if (placeByBond(rj, ka, kb)){ done.add(rj); prog = true; break; } }
          if (done.has(rj)) continue;
        }
      }
      /* ② 五元环(及其他非六元环): 能圆交就圆交, 否则按共边正多边形铺 */
      for (const rj of rest){
        if (done.has(rj)) continue;
        const r = rings[rj].ring;
        const room = r.filter(a => !np.has(a));
        if (room.length === 1){
          const i0 = r.indexOf(room[0]), nr = r.length;
          const m1 = r[(i0 - 1 + nr) % nr], m2 = r[(i0 + 1) % nr];
          if (np.has(m1) && np.has(m2)){
            const av = r.filter(x => x !== room[0] && x !== m1 && x !== m2).map(x => np.get(x)).filter(Boolean);
            np.set(room[0], circleClose(room[0], np.get(m1), np.get(m2), av));
            done.add(rj); prog = true; }
          continue;
        }
        for (let k = 0; k < r.length; k++){
          const A = r[k], B = r[(k+1) % r.length];
          if (np.has(A) && np.has(B) && placeOn(rj, A, B)){ done.add(rj); prog = true; break; }
        }
      }
    }
    /* 验收: 全部原子摆齐、环边长度 ≈L、无重叠, 否则放弃该体系(宁可不动, 不能撕图) */
    {
      let ok = true;
      for (const i of idxs){
        const r = rings[i].ring;
        for (let k = 0; k < r.length; k++){
          const p = np.get(r[k]), q = np.get(r[(k+1) % r.length]);
          if (!p || !q){ ok = false; break; }
          const d = dist(p, q) / L;
          if (d < 0.80 || d > 1.28){ ok = false; break; }
        }
        if (!ok) break;
      }
      if (ok){
        const at = [...np];
        for (let i = 0; i < at.length && ok; i++) for (let j = i+1; j < at.length; j++){
          if (adj[at[i][0]].includes(at[j][0])) continue;
          if (dist(at[i][1], at[j][1]) / L < 0.72){
            ok = false;
            if (globalThis.__PRP_DBG && globalThis.__PRP_TRACE) console.log('[sq] 重建重叠', (at[i][0]+1)+'-'+(at[j][0]+1), (dist(at[i][1],at[j][1])/L).toFixed(2));
            break; }
        }
      }
      /* ★ 五元环不得比原始坐标更变形(2026-12-07 实测 BZT030025): 验收只卡 [88,128],
       *   98.7°/115.6° 这种"肉眼就是折了"的档位照样放行 —— 而用户看五元环的唯一判据就是
       *   "正五边形"。这里直接跟 RDKit 原始内角比, 变差就放弃整个体系(宁可不动)。
       *   TRZA060751 实测: 原坐标本来就是 108.0×5, 重建后反而 115.6/98.7 就是这条没卡。 */
      if (ok){
        for (const i of idxs){
          const r = rings[i].ring;
          if (r.length !== 5) continue;
          const devOf = (get) => {
            let s0 = 0;
            for (let u = 0; u < r.length; u++){
              const A = get(r[(u + r.length - 1) % r.length]), B = get(r[u]), C = get(r[(u + 1) % r.length]);
              if (!A || !B || !C) return 1e9;
              const ux = A[0]-B[0], uy = A[1]-B[1], vx = C[0]-B[0], vy = C[1]-B[1];
              const lu = Math.hypot(ux, uy) || 1, lv = Math.hypot(vx, vy) || 1;
              s0 += Math.abs(Math.acos(Math.max(-1, Math.min(1, (ux*vx + uy*vy) / (lu*lv)))) * 180/Math.PI - 108);
            }
            return s0;
          };
          const dNew = devOf(a => np.get(a)), dOld = devOf(a => base[a]);
          if (dNew > dOld + 1.5){
            ok = false;
            if (globalThis.__PRP_DBG && globalThis.__PRP_TRACE) console.log('[sq] 重建五元环变差', i, dOld.toFixed(1), '→', dNew.toFixed(1));
            break;
          }
        }
      }
      if (!ok){
        _T('skip 验收不过');
        if (globalThis.__PRP_DBG && globalThis.__PRP_TRACE){
          const bad = [];
          for (const i of idxs){ const r = rings[i].ring;
            for (let k = 0; k < r.length; k++){ const a=r[k], b=r[(k+1)%r.length];
              const pp=np.get(a), qq=np.get(b);
              if (!pp||!qq){ bad.push('miss'+a); continue; }
              const dd = dist(pp,qq)/L; if (dd<0.80||dd>1.28) bad.push((a+1)+'-'+(b+1)+':'+dd.toFixed(2)); } }
          console.log('[sq] 重建验收不过', bad.slice(0,12).join(' '));
        }
        continue;
      }
    }
    /* 取代基整块刚性搬过去: 用"环外键角平分线"的增量 */
    /* ★ 环内邻居必须排除"要搬走的那个碎片": 挂的若是另一个环(联苯), 该环原子也在 inRing 里,
     *   不排除就会数出 3 个环内邻居 ⇒ 返回 null ⇒ 整个取代基原地不动, 与新骨架撞在一起
     *   (BZT000001 实测: 酯基的 O 直接压在苯环的连接键上, AB 0.00 / G 0.00)。 */
    const bisOf = (A, getP, excl) => {
      const rn = adj[A].filter(w => inRing.has(w) && !(excl && excl.has(w)));
      if (rn.length !== 2) return null;
      const p0 = getP(rn[0]), p1 = getP(rn[1]), pa = getP(A);
      if (!p0 || !p1 || !pa) return null;
      const u1 = [p0[0]-pa[0], p0[1]-pa[1]], u2 = [p1[0]-pa[0], p1[1]-pa[1]];
      const l1 = Math.hypot(u1[0], u1[1]) || 1, l2 = Math.hypot(u2[0], u2[1]) || 1;
      return Math.atan2(-(u1[1]/l1 + u2[1]/l2), -(u1[0]/l1 + u2[0]/l2)) * 180/Math.PI;
    };
    const myAtoms = grpAtoms.get(find(idxs[0])) || new Set();
    for (const [A, comps] of extOf){
      const pa0 = base[A], pa1 = np.get(A);
      if (!pa1) continue;
      for (const comp of comps){
        let cross = false;
        for (const a of comp) if (rebuildGrpAtoms.has(a) && !myAtoms.has(a)){ cross = true; break; }
        if (cross) continue;                       // 跨体系: 交给它自己的体系重建
        const b0 = bisOf(A, i => base[i], comp);
        /* ★ 新位置必须**两个邻居都在 np 里**才可用: 混用 base 坐标算出的增量是个乱角,
         *   整块取代基会被甩到画布外(实测 bbox 从 855 撑到 3169, 图缩成左下角一小块)。 */
        const b1 = bisOf(A, i => np.get(i), comp);
        if (b0 === null || b1 === null) continue;
        const del = (b1 - b0) * Math.PI/180, ca = Math.cos(del), sa = Math.sin(del);
        for (const a of comp){
          const ux = base[a][0]-pa0[0], uy = base[a][1]-pa0[1];
          np.set(a, [pa1[0] + ca*ux - sa*uy, pa1[1] + sa*ux + ca*uy]);
        }
      }
    }
    _T('OK 摆 '+np.size);
    idxs.forEach(i => okGrp.add(i));
    for (const [a, p] of np){ pts[a] = [p[0], p[1]]; moved++; }
  }
  if (!moved) return null;
  return { changed: true, moved, ok: okGrp };
}

/* 上线闸门的六条判据, 在渲染器内部各用一次: 用来做「最后一道兜底」的取舍。
 *   交叉=0 / 键长 0.70~2.60 / 非键≥0.40 / 标签净空≥0.42 / 环角≤8°。 */
function _prpGateQuick(blk){
  if (!blk) return false;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return false; }
  const nA = P.nAtoms | 0;
  if (!(nA > 3)) return false;
  const xy = _prpXYOf(P); if (!xy) return false;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return false;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length/2)|0];
  if (!(med > 0.2)) return false;
  const adj = _prpBuildAdj(P.bondLines, nA);
  if (_prpCrossCount(xy, bonds) > 0) return false;
  if (_prpMinNB(xy, bonds, nA) < 0.40) return false;
  if (_prpLabelGapInfo(P, xy, med, adj, bonds, 0.41).gap < 0.42) return false;
  if (Math.max(...ds)/med > 2.60 || Math.min(...ds)/med < 0.70) return false;
  if (_prpRingAngOf(blk) > 8.0) return false;
  /* ★ 端基构型守卫(2026-12-07g): 本函数是「方正版 vs 方正前版」二者择优的裁决者,
   *   而它此前只看几何指标 —— 实测 30 条二硝基分子因此被换回方正前的版本, 硝基 O–N–O
   *   80~82°(化学上 sp2 硝基不可能), 只因为那一版净空好 0.001。硝基 N 的杂化定死两个
   *   N–O 的相对方位, 属硬错误, 必须与几何指标同级, 不准被"净空更好"抵掉。 */
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  if (!_prpNitroOk(xy, adj, nA, sym)) return false;
  return true;
}
/* 硝基构型快速判据: O–N–O ≥90° 且 平分线与 C–N 反向 ≥155°(与 render_gate.js::termGeom 同口径) */
/* 硝基"好坏"的单一标量(2026-12-08): min(O–N–O, 平分线偏差)。
 *   用途: 两个候选都过闸门线时该选哪个 —— 按用户铁律「角度第一」, 取这个数更大的。
 *   正确硝基 ≈ min(120,180)=120; 被压扁的 91°/165° 只有 91。无硝基返回 999(不参与比较)。 */
function _prpTermScore(blk){
  if (!blk) return 999;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return 999; }
  const nA = P.nAtoms | 0;
  let xy; try { xy = _prpXYOf(P); } catch(e){ return 999; }
  if (!xy) return 999;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  let sc = 999;
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'N') continue;
    const os = adj[i].filter(j => sym(j) === 'O' && adj[j].length === 1);
    if (os.length !== 2) continue;
    const cs = adj[i].filter(j => sym(j) === 'C');
    if (cs.length !== 1) continue;
    const v1 = [xy[os[0]][0]-xy[i][0], xy[os[0]][1]-xy[i][1]];
    const v2 = [xy[os[1]][0]-xy[i][0], xy[os[1]][1]-xy[i][1]];
    const l1 = Math.hypot(v1[0], v1[1]) || 1, l2 = Math.hypot(v2[0], v2[1]) || 1;
    const ono = Math.acos(Math.max(-1, Math.min(1, (v1[0]*v2[0]+v1[1]*v2[1])/(l1*l2)))) * 180/Math.PI;
    const bx = v1[0]+v2[0], by = v1[1]+v2[1];
    const rx = xy[cs[0]][0]-xy[i][0], ry = xy[cs[0]][1]-xy[i][1];
    const lb = Math.hypot(bx, by) || 1, lr = Math.hypot(rx, ry) || 1;
    const dev = Math.acos(Math.max(-1, Math.min(1, (bx*rx+by*ry)/(lb*lr)))) * 180/Math.PI;
    sc = Math.min(sc, Math.min(ono, dev));
  }
  return sc;
}
function _prpNitroOk(xy, adj, nA, sym){
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'N') continue;
    const os = adj[i].filter(j => sym(j) === 'O' && adj[j].length === 1);
    if (os.length !== 2) continue;
    const cs = adj[i].filter(j => sym(j) === 'C');
    if (!cs.length) continue;
    const v1 = [xy[os[0]][0]-xy[i][0], xy[os[0]][1]-xy[i][1]];
    const v2 = [xy[os[1]][0]-xy[i][0], xy[os[1]][1]-xy[i][1]];
    const l1 = Math.hypot(v1[0], v1[1]) || 1, l2 = Math.hypot(v2[0], v2[1]) || 1;
    const c = (v1[0]*v2[0] + v1[1]*v2[1]) / (l1*l2);
    if (Math.acos(Math.max(-1, Math.min(1, c))) * 180/Math.PI < 90) return false;
    const bx = v1[0]/l1 + v2[0]/l2, by = v1[1]/l1 + v2[1]/l2;
    const cn = [xy[cs[0]][0]-xy[i][0], xy[cs[0]][1]-xy[i][1]];
    const bl = Math.hypot(bx, by), cl = Math.hypot(cn[0], cn[1]);
    if (bl > 1e-6 && cl > 1e-6){
      const cb = (bx*cn[0] + by*cn[1]) / (bl*cl);
      if (Math.acos(Math.max(-1, Math.min(1, cb))) * 180/Math.PI < 155) return false;
    }
  }
  return true;
}
/* ★ 2026-12-07 末端兜底：方正终段会把悬挂环系重新摆回 60° 网格，ortho,ortho′-二取代
 *   N-芳基（2,6-二乙基苯基 / 2,5-二甲氧基苯基）因此又被顶回母核内酯 O 上，净空卡 0.41。
 *   方正规则只允许「60° 整数倍转动 + 拉长系链」，这两招都改不了「横向让位」。
 *   这里在它之后补一道：把整个悬挂环系沿**垂直于挂键**方向刚性平移（挂键掰弯 ≤20°，
 *   在用户允许的 30° 贴靠内），同时允许沿轴收/放。只接受全部闸门指标达标的候选。
 *   触发条件：净空 <0.45 或最长键 >2.45 —— 其余分子零成本原样返回。 */
function _prpFinalSlipRescue(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  if (!(nA > 3)) return blk;
  const xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return blk;
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((p,q)=>p-q)[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const g0 = _prpLabelGapInfo(P, xy, med, adj, bonds, -1);
  const bmax0 = Math.max(...ds) / med;
  if (g0.gap >= 0.45 && bmax0 <= 2.45) return blk;      // 没病，原样返回
  let sysList = [];
  try { sysList = _prpPendantSystems(adj, nA); } catch(e){ sysList = []; }
  if (!sysList.length) return blk;
  const check = (q) => {
    if (_prpCrossCount(q, bonds) > 0) return null;
    if (_prpMinNB(q, bonds, nA) < 0.40) return null;
    const cds = bonds.map(([a,b]) => Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1]));
    const cm = cds.slice().sort((p,q2)=>p-q2)[(cds.length/2)|0] || 1;
    const mx = Math.max(...cds) / cm, mn = Math.min(...cds) / cm;
    if (mx > 2.50 || mn < 0.70) return null;
    const g = _prpLabelGapInfo(P, q, med, adj, bonds, -1).gap;
    if (g < 0.50) return null;
    return { gap: g, mx, mn };
  };
  const best = [];
  for (const sys of sysList){
    const S = sys.S, ipso = sys.ipso;
    const piv = adj[ipso].find(a => !S.has(a));
    if (piv === undefined) continue;
    const ux = xy[ipso][0]-xy[piv][0], uy = xy[ipso][1]-xy[piv][1], ul = Math.hypot(ux, uy);
    if (!(ul > 1e-6)) continue;
    const nx = -uy/ul, ny = ux/ul;                       // 垂直单位向量
    const ax = ux/ul, ay = uy/ul;                        // 轴向单位向量
    const ks = [0.2, -0.2, 0.35, -0.35, 0.5, -0.5, 0.65, -0.65, 0.8, -0.8];
    /* 轴向按「目标键长比」直接算位移, 而不是给固定增量: 3.55 倍的游丝键要靠固定步长
     *   一步步凑, 且一旦某步被判定不达标就整条链路断掉。直接取 1.05~2.3 的目标比更稳。 */
    const r0 = Math.hypot(xy[ipso][0]-xy[piv][0], xy[ipso][1]-xy[piv][1]) / med;
    const kxs = [0, 1.05, 1.2, 1.4, 1.7, 2.0, 2.3].map(t => t - r0);
    for (const kx of kxs) for (const k of ks){
      const dx = (nx*k + ax*kx) * med, dy = (ny*k + ay*kx) * med;
      const q = xy.map(p => [p[0], p[1]]);
      for (const a of S) q[a] = [q[a][0]+dx, q[a][1]+dy];
      const r = check(q);
      if (r) best.push({ k, kx, r, q });
    }
    /* 收短游丝键时, 邻位大取代基(2,6-二乙基)会撞回母核 —— 单纯往里拉必被 nb 否掉。
     *   先把这个环系绕支点整转 30°/60°(方正终段允许的 60° 整数倍), 再把系链收到目标长度。 */
    for (const deg of [-60,-30,30,60]) for (const kx of kxs){
      if (!kx) continue;
      const th = deg*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
      const q = xy.map(p => [p[0], p[1]]);
      const px = xy[piv][0], py = xy[piv][1];
      for (const a of S){
        const vx = xy[a][0]-px, vy = xy[a][1]-py;
        q[a] = [px + ca*vx - sa*vy + ax*kx*med, py + sa*vx + ca*vy + ay*kx*med];
      }
      const r = check(q);
      if (r) best.push({ k: 0.5 + Math.abs(deg)/120 + Math.abs(kx)*0.2, kx, r, q });
    }
  }
  /* ★★ 2026-12-07d 删掉「端基卤素/氧单独绕挂点扭转」这一招 —— 它是化学错误, 已上线并被抓。
   *   由 8 张对照图实证: 硝基 a30(O) 绕 N 转 30° 后, O–N–O 由对称的 100.7° 塌成 70.7°,
   *   两个 N–O 不再关于 C–N 对称 ⇒ 用户一眼看出"硝基变形"; 同理羰基 O 被转离外角平分线。
   *   键长仍是 1.00, 所以当时的闸门(净空/键长/交叉/环角)一条都没拦住。
   *   铁律: 端基的键**方向**由杂化与环几何决定, 不是可调参数。sp2 端基(=O/≡N 上那根)
   *   只能落在外角平分线上, 硝基的 O–N–O 角平分线必须与 C–N 反向。
   *   所以只保留"整组刚性搬移/转动"(环系连同其上所有取代基一起动), 单个原子绝不单独转。 */
  if (sysList.length >= 2 && sysList.length <= 4){
    const g = [];
    for (const sys of sysList){
      const piv = adj[sys.ipso].find(a => !sys.S.has(a));
      if (piv === undefined) continue;
      const ux = xy[sys.ipso][0]-xy[piv][0], uy = xy[sys.ipso][1]-xy[piv][1], ul = Math.hypot(ux,uy);
      if (!(ul > 1e-6)) continue;
      const r0s = Math.hypot(xy[sys.ipso][0]-xy[piv][0], xy[sys.ipso][1]-xy[piv][1]) / med;
      g.push({ S: sys.S, nx: -uy/ul, ny: ux/ul, ax: ux/ul, ay: uy/ul,
               kxs: [0, 1.3 - r0s, 1.7 - r0s, 2.1 - r0s] });
    }
    /* 联动时两端都带轴向目标: 3.45 倍游丝键的分子单靠一端收短会撞回母核,
     *   必须"这一端收短 + 另一端让位"同时做才有解。 */
    for (let x = 0; x < g.length; x++) for (let y = x+1; y < g.length; y++)
      for (const kx1 of g[x].kxs) for (const kx2 of g[y].kxs)
      for (const k1 of [0,-0.5,-0.35,0.35,0.5]) for (const k2 of [0,-0.5,-0.35,0.35,0.5]){
        if (!kx1 && !kx2 && !k1 && !k2) continue;
        const q = xy.map(p => [p[0], p[1]]);
        for (const a of g[x].S) q[a] = [q[a][0]+(g[x].nx*k1+g[x].ax*kx1)*med, q[a][1]+(g[x].ny*k1+g[x].ay*kx1)*med];
        for (const a of g[y].S) q[a] = [q[a][0]+(g[y].nx*k2+g[y].ax*kx2)*med, q[a][1]+(g[y].ny*k2+g[y].ay*kx2)*med];
        const r = check(q);
        if (r) best.push({ k: Math.abs(k1)+Math.abs(k2)+0.4*(Math.abs(kx1)+Math.abs(kx2)), kx: 0, r, q });
      }
  }
  if (!best.length) return blk;
  /* 排序：先保「净空≥0.55」这一档，再要位移小（挂键掰得少），再看净空与最长键。 */
  best.sort((A, B) => {
    const ra = (A.r.gap >= 0.55 ? 0 : 1), rb = (B.r.gap >= 0.55 ? 0 : 1);
    if (ra !== rb) return ra - rb;
    const da = Math.abs(A.k) + Math.abs(A.kx)*0.5, db = Math.abs(B.k) + Math.abs(B.kx)*0.5;
    if (Math.abs(da-db) > 1e-6) return da - db;
    if (Math.abs(B.r.gap - A.r.gap) > 1e-6) return B.r.gap - A.r.gap;
    return A.r.mx - B.r.mx;
  });
  const win = best[0];
  if (win.r.gap <= g0.gap + 0.02) return blk;             // 没实质改善就不动
  if (globalThis.__PRP_DBG) console.log('[prp] slip rescue: gap', g0.gap.toFixed(3), '->',
    win.r.gap.toFixed(3), '| k', win.k, 'kx', win.kx, '| bondMax', bmax0.toFixed(2), '->', win.r.mx.toFixed(2));
  return _prpSetXY(blk, win.q);
}
/* 端基归位(2026-12-07e): sp2 羰基的 O 必须落在外角平分线上 —— 方向由环/链几何决定,
 *   不是可调参数。回归集抓出 CC-LS9z7HLjA 的酯羰基偏 61°(旧基线就有, 历史遗留)。
 *   这里只做"把 O 放回它本来该在的方向", 与 2026-12-07d 删掉的"单原子转开"正相反:
 *   那次是为了让净空好看而主动破坏对称(错), 这次是修复被前面步骤带偏的端基。
 *   守卫: 只在偏角 >5° 时动; 逐原子判"归位后不撞别的原子"(非键 ≥0.40×中位键长),
 *   撞了就跳过这一个, **不做整体回退** —— 整体回退会把几何问题掩盖成排版问题
 *   (首版就是这么写的, 回归集 17 条白偏 13°/19° 因为一处归位连带全不动)。 */
function _prpSnapCarbonyls(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  if (!(nA > 3)) return blk;
  const xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (!bonds.length) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const dbl = new Set();
  for (const line of P.bondLines){
    const m = (line||'').match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
    /* ★ 双向都要登记(2026-12-08): molblock 的键行不保证小号在前, 只登记 a-b 时,
     *   若某根 C=O 写成 "O C 2", 下面 `dbl.has(i+'-'+k)` 就永远查不到 ⇒ 这个羰基被静默跳过,
     *   61° 白偏一路留到闸门(实测 CC-LS9z7HLjA)。 */
    if (m && +m[3] === 2){ const A = +m[1]-1, B = +m[2]-1; dbl.add(A+'-'+B); dbl.add(B+'-'+A); }
  }
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((x,y)=>x-y)[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const q = xy.map(p => [p[0], p[1]]);
  let moved = 0;
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'C') continue;
    const hv = adj[i].filter(k => { const s = sym(k); return s && s !== 'H'; });
    if (hv.length !== 3) continue;
    const os = hv.filter(k => sym(k) === 'O' && adj[k].length === 1 && dbl.has(i+'-'+k));
    if (os.length !== 1) continue;
    const o = os[0];
    const oth = hv.filter(k => k !== o);
    if (oth.length !== 2) continue;
    const u = [q[oth[0]][0]-q[i][0], q[oth[0]][1]-q[i][1]];
    const v = [q[oth[1]][0]-q[i][0], q[oth[1]][1]-q[i][1]];
    const lu = Math.hypot(u[0],u[1]) || 1, lv = Math.hypot(v[0],v[1]) || 1;
    const bx = -(u[0]/lu + v[0]/lv), by = -(u[1]/lu + v[1]/lv);
    const bl = Math.hypot(bx, by);
    if (!(bl > 0.35)) continue;                 // 两条邻键近乎同向(小环), 平分线无意义
    const r = Math.hypot(q[o][0]-q[i][0], q[o][1]-q[i][1]);
    if (!(r > 0.2)) continue;
    const dx = bx/bl, dy = by/bl;
    const cdev = Math.acos(Math.max(-1, Math.min(1,
      ((q[o][0]-q[i][0])*dx + (q[o][1]-q[i][1])*dy) / r))) * 180/Math.PI;
    if (cdev <= 5) continue;
    const tx = q[i][0] + dx*r, ty = q[i][1] + dy*r;
    /* ★ 逐原子守卫: 归位后不能撞别的原子(非键最近 ≥0.40×中位键长)。
     *   只卡这一条 —— 净空变化交给闸门事后判, 不在这里用"整体回退"把几何问题
     *   掩盖成排版问题(那正是 2026-12-07 犯错的路子)。 */
    let ok = true;
    for (let j = 0; j < nA; j++){
      if (j === o || adj[o].indexOf(j) >= 0) continue;
      /* 0.395 而非 0.40: 闸门按 2 位小数打印/判定, 归位后最近非键正好 0.3999 时
       *   这里按 <0.40 弃、闸门却看到 0.40 判"归位不撞却不正"(实测 CC-Zi2wcpALk 13°)。 */
      if (Math.hypot(tx-xy[j][0], ty-xy[j][1]) / med < 0.395){ ok = false; break; }
    }
    if (!ok) continue;
    q[o] = [tx, ty];
    moved++;
  }
  if (!moved) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] snapCarbonyls moved', moved);
  return _prpSetXY(blk, q);
}
/* ★ 超长联芳键收短(2026-12-09, 用户: "芳环立在长杆上")
 *   病灶: 大芳基(邻位双取代苯等)挂不下时, 前面各段按档外推 + 净空兜底会把连接键一路推到
 *   2.0~2.44×(片548 抽 600 条 6 条 >2.0×, 最差 CC-Uvv6maDgb 2.44×), 图上就是"芳环立在长杆上"。
 *   ★ 手段只有**沿键轴纯平移**: 不改任何键长/键角/环内角, 只把这根键缩短。
 *   ★ 镜像换边(绕键轴镜射, 六边形仍精确 120/120)已实现过并实测否决: 本片最需要它的
 *     CC-Uvv6maDgb 镜射后原子-键线净空 0.513→0.392, 直接压线 —— 守卫必拦, 等于不生效,
 *     留着只会给别的库带来"环被翻到另一边"的外观突变风险, 故只保留纯平移。
 *   守卫全部与闸门同口径且只许"不比现状差": 交叉不增、非键 ≥min(现状,0.40)、
 *   原子-键线 ≥min(现状,0.45)、标签净空 ≥min(现状,0.40); 且必须比现状短 0.15× 以上才采纳。
 *   实测(片548 600 抽样): >2.0× 6→3 条, >1.65× 38→35 条, 逐条对比 0 条变长、
 *   闸门 WARN 84→81、回归集 1237 条 WARN 69→66、不合格均 0。 */
function _prpShrinkBiaryl(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 5)) return blk;
  const xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA); if (!bonds.length) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const ds0 = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const srt = [...ds0].sort((p,q) => p-q);
  const med = srt[(srt.length/2)|0] || 1;
  const cand = bonds.map(([a,b], k) => ({ a, b, k, r: ds0[k]/med }))
                    .filter(o => o.r > 1.90).sort((x,y) => y.r - x.r).slice(0, 3);
  if (!cand.length) return blk;

  /* i 是否在 t 元环上: 去掉 i 后, 两个不同邻居间存在长度 t-2 的路径 */
  const inRingN = (i, t) => {
    const nbs = adj[i] || [];
    for (let x = 0; x < nbs.length; x++) for (let y = x+1; y < nbs.length; y++){
      const s = nbs[x], g = nbs[y];
      const seen = new Set([i, s]); const st = [[s, 0]];
      while (st.length){
        const [v, d] = st.pop();
        if (d === t-2){ if (v === g) return true; continue; }
        for (const w of adj[v]){ if (seen.has(w)) continue; seen.add(w); st.push([w, d+1]); }
      }
    }
    return false;
  };
  const reach = (from, avoid) => {
    const S = new Set([from]); const st = [from];
    while (st.length){ const v = st.pop();
      for (const w of adj[v]){ if (w === avoid || S.has(w)) continue; S.add(w); st.push(w); } }
    return S;
  };
  const measure = q => {
    let cross = 0; try { cross = _prpCrossCount(q, bonds); } catch(e){ cross = 0; }
    let nb = 9, ab = 9;
    for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
      if (adj[i].indexOf(j) >= 0) continue;
      const d = Math.hypot(q[i][0]-q[j][0], q[i][1]-q[j][1]) / med;
      if (d < nb) nb = d;
    }
    for (let i = 0; i < nA; i++) for (const [a,b] of bonds){
      if (i === a || i === b || adj[i].indexOf(a) >= 0 || adj[i].indexOf(b) >= 0) continue;
      const d = _prpPtSegDist(q[i], q[a], q[b]) / med;
      if (d < ab) ab = d;
    }
    let gap = 9; try { gap = _prpLabelGapInfo(P, q, med, adj, bonds).gap; } catch(e){ gap = 9; }
    return { cross, nb, ab, gap };
  };

  let cur = xy.map(p => [p[0], p[1]]);
  let moved = 0;
  for (const C of cand){
    const A = C.a, B = C.b;
    const rNow = Math.hypot(cur[A][0]-cur[B][0], cur[A][1]-cur[B][1]) / med;
    if (rNow <= 1.90) continue;
    /* 取代基侧 = 连在六元环上的一侧; 只对芳环做, 免得把普通链也拽进来 */
    for (const [anchor, ipso] of [[A, B], [B, A]]){
      if (!inRingN(ipso, 6)) continue;
      const side = reach(ipso, anchor);
      if (!side || side.size > 90) continue;
      const ax = cur[anchor][0]-cur[ipso][0], ay = cur[anchor][1]-cur[ipso][1];
      const al = Math.hypot(ax, ay) || 1;
      const ux = ax/al, uy = ay/al;
      const base = cur.map(p => [p[0], p[1]]);
      const b0 = measure(base);
      let bestQ = null, bestR = rNow, bestS = -(Math.min(b0.ab, 1.6) + Math.min(b0.gap, 1.2));
      for (let k = 0; k <= 12; k++){
        const L = (al - k*0.10*med) / med;
        if (L < 1.25) break;
        const q = base.map(p => [p[0], p[1]]);
        if (k > 0) for (const w of side) q[w] = [base[w][0] + ux*k*0.10*med, base[w][1] + uy*k*0.10*med];
        const m = measure(q);
        if (m.cross > b0.cross) break;
        if (m.nb   < Math.min(b0.nb, 0.40) - 0.01) break;
        if (m.ab   < Math.min(b0.ab, 0.45) - 0.01) break;
        if (m.gap  < Math.min(b0.gap, 0.40) - 0.01) break;
        const s = -(Math.min(m.ab, 1.6) + Math.min(m.gap, 1.2));
        if (L < bestR - 1e-9){ bestR = L; bestQ = q; bestS = s; }
        else if (Math.abs(L - bestR) < 1e-9 && s < bestS - 1e-9){ bestQ = q; bestS = s; }
      }
      if (bestQ && bestR < rNow - 0.15){
        cur = bestQ; moved++;
        if (globalThis.__PRP_DBG) console.log('[prp] 联芳收短 ' + (A+1) + '-' + (B+1) + ' ' + rNow.toFixed(2) + '→' + bestR.toFixed(2));
        break;
      }
    }
  }
  if (!moved) return blk;
  try { return _prpSetXY(blk, cur); } catch(e){ return blk; }
}
/* ★ 羰基碳"三键展开"修复(2026-12-08 修 CC-9bIMwW4kw/CC-9XC905WeO):
 *   外键归位曾把羰基碳的两根 C 键推成 180° 共线, 此时外角平分线退化(两单位向量和≈0),
 *   _prpSnapCarbonyls 的 `bl>0.35` 守卫直接跳过, O 只能歪在 150° ⇒ 闸门"羰基白偏150"。
 *   这里只对这种病态(sp2 碳的两根单键夹角 >140°)动手: 把**非环**那根 substituent 绕羰基碳
 *   刚性转到 120°(刚体旋转不改它内部任何键长键角), 再把 O 归到新的平分线。全部过
 *   非键/交叉/净空三道守卫才采纳。 */

/* ★ 双环取代羰基的平分线退化修复（2026-12-12，存量坏卡 8 张）：
 *   羰基碳在环外、两根单键各连一个环（芳甲酰基 / 乙酰基连在稠环上），两键夹角 164~180°，
 *   _prpSnapCarbonyls 的 bl>0.35 守卫跳过；_prpFixCarbonylSpread / _prpFixDegenerateCarbonyl
 *   又都要求「至少一侧不在环里」⇒ 两者全跳过，O 只能歪着，闸门判白偏。
 *   这里把其中一侧**整个环系**绕羰基碳刚性转到 120°（不改环内任何键长键角），
 *   再把 O 放回新外角平分线；拥挤时沿该键逐档外推（只改一根键长），角度绝不妥协。 */
function _prpFixBiRingCarbonyl(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 3)) return blk;
  const xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA), adj = _prpBuildAdj(P.bondLines, nA);
  if (!bonds.length) return blk;
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const ord = new Map();
  for (const l of P.bondLines){
    const m = (l||'').match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
    if (m){ const a=+m[1]-1, b=+m[2]-1; ord.set(a+','+b,+m[3]); ord.set(b+','+a,+m[3]); }
  }
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((a,b)=>a-b)[(ds.length/2)|0] || 1;
  if (!(med > 0.2)) return blk;
  const rings = [];
  for (const t of [3,4,5,6,7]){ try { for (const r of _prpFindRings(adj,nA,t)) rings.push(r); } catch(e){} }
  const inRing = new Set(); for (const r of rings) for (const v of r) inRing.add(v);
  const ringOf = new Map();
  rings.forEach((r,ri)=>{ for (const v of r){ if (!ringOf.has(v)) ringOf.set(v,[]); ringOf.get(v).push(ri); } });
  const norm = d => { while (d > Math.PI) d -= 2*Math.PI; while (d <= -Math.PI) d += 2*Math.PI; return d; };
  const ang = (p,a,v) => Math.atan2(p[v][1]-p[a][1], p[v][0]-p[a][0]);
  const sep = (A,B) => { const t = Math.abs(norm(A-B))*180/Math.PI; return t > 180 ? 360-t : t; };
  let cur = xy, changed = 0;
  let gBase = 9; try { gBase = _prpLabelGapInfo(P,cur,med,adj,bonds).gap; } catch(e){}
  const crossBase = _prpCrossCount(cur,bonds);
  for (let c=0; c<nA; c++){
    if (sym(c)!=='C' || inRing.has(c)) continue;
    const hv = adj[c].filter(k => sym(k) && sym(k)!=='H');
    if (hv.length!==3) continue;
    const os = hv.filter(k => sym(k)==='O' && adj[k].length===1 && ord.get(c+','+k)===2);
    if (os.length!==1) continue;
    const o = os[0], oth = hv.filter(k=>k!==o);
    if (oth.length!==2) continue;
    if (sep(ang(cur,c,oth[0]), ang(cur,c,oth[1])) < 140) continue;
    if (!oth.every(k=>inRing.has(k))) continue;             // 两侧都在环里才需要这里
    if (oth.some(k => (ringOf.get(k)||[]).some(ri => rings[ri].indexOf(c)>=0))) continue; // 环含羰基碳 ⇒ 不能整侧旋转
    let pick = null;
    for (const wi of [0,1]){
      const w = oth[wi], fixed = oth[1-wi];
      const side = new Set([w]), st = [w];
      while (st.length){ const x=st.pop(); for (const y of adj[x]){ if (y===c||side.has(y)) continue; side.add(y); st.push(y); } }
      if ([...side].some(v => v!==w && adj[v].indexOf(c)>=0)) continue;  // 侧翼不许绕回 c
      const L0 = Math.hypot(cur[w][0]-cur[c][0], cur[w][1]-cur[c][1]);
      if (!(L0>0.2)) continue;
      const aw = ang(cur,c,w), af = ang(cur,c,fixed);
      for (const sgn of [1,-1]){
        const delta = norm(af + sgn*2*Math.PI/3 - aw);
        if (Math.abs(delta) < 0.05) continue;
        const C = Math.cos(delta), S = Math.sin(delta);
        const rot = cur.map(p=>p.slice());
        for (const t of side){ const dx=cur[t][0]-cur[c][0], dy=cur[t][1]-cur[c][1];
          rot[t]=[cur[c][0]+dx*C-dy*S, cur[c][1]+dx*S+dy*C]; }
        const ux=(rot[w][0]-rot[c][0])/L0, uy=(rot[w][1]-rot[c][1])/L0;
        for (const f of [1.00,1.15,1.30,1.45,1.60,1.80]){
          if (L0*f/med > 2.45) break;
          const sh=(f-1)*L0, q=rot.map(p=>p.slice());
          for (const t of side) q[t]=[rot[t][0]+ux*sh, rot[t][1]+uy*sh];
          const u=[q[fixed][0]-q[c][0], q[fixed][1]-q[c][1]], v=[q[w][0]-q[c][0], q[w][1]-q[c][1]];
          const lu=Math.hypot(u[0],u[1])||1, lv=Math.hypot(v[0],v[1])||1;
          const bx=-(u[0]/lu+v[0]/lv), by=-(u[1]/lu+v[1]/lv), bl=Math.hypot(bx,by);
          if (!(bl>0.9)) continue;
          const r=Math.hypot(cur[o][0]-cur[c][0], cur[o][1]-cur[c][1]);
          q[o]=[q[c][0]+bx/bl*r, q[c][1]+by/bl*r];
          let mn=999; const hh=[fixed,w,o];
          for (let x=0;x<3;x++) for (let y=x+1;y<3;y++){ const t=sep(ang(q,c,hh[x]),ang(q,c,hh[y])); if(t<mn) mn=t; }
          if (mn<100) continue;                             // 角度铁律不让步
          if (_prpMinNB(q,bonds,nA) < 0.41) continue;
          if (_prpCrossCount(q,bonds) > crossBase) continue;
          let g=9; try { g=_prpLabelGapInfo(P,q,med,adj,bonds).gap; } catch(e){}
          if (g < Math.min(gBase,0.42)-0.02) continue;
          let mx=0; for (const [a,b] of bonds){ const d=Math.hypot(q[a][0]-q[b][0],q[a][1]-q[b][1]); if(d>mx) mx=d; }
          if (mx/med > 2.45) continue;
          if (!pick || mn>pick.mn) pick={q,mn};
          break;                                            // 最短够用
        }
      }
    }
    if (pick){ cur=pick.q; changed++; if(globalThis.__PRP_DBG) console.log('[prp] fixBiRingCarbonyl',c+1,pick.mn.toFixed(0)); }
  }
  if (!changed) return blk;
  return _prpSetXY(blk,cur);
}

function _prpFixCarbonylSpread(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 3)) return blk;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA), adj = _prpBuildAdj(P.bondLines, nA);
  if (!bonds.length) return blk;
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const ord = new Map();
  for (const l of P.bondLines){
    const m = (l||'').match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
    if (m){ const a = +m[1]-1, b = +m[2]-1; ord.set(a+','+b, +m[3]); ord.set(b+','+a, +m[3]); }
  }
  const rings = [];
  for (const t of [3,4,5,6,7]){ try { for (const r of _prpFindRings(adj, nA, t)) rings.push(r); } catch(e){} }
  const inRing = new Set(); for (const r of rings) for (const v of r) inRing.add(v);
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((a,b)=>a-b)[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const ang = (pts, a, v) => Math.atan2(pts[v][1]-pts[a][1], pts[v][0]-pts[a][0]);
  const sepOf = (A, B) => { let t = Math.abs(A-B)*180/Math.PI; t = ((t%360)+360)%360; return t>180 ? 360-t : t; };
  let cur = xy, changed = 0;
  let gBase = 9; try { gBase = _prpLabelGapInfo(P, cur, med, adj, bonds).gap; } catch(e){}
  const crossBase = _prpCrossCount(cur, bonds);
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'C') continue;
    const hv = adj[i].filter(k => sym(k) && sym(k) !== 'H');
    if (hv.length !== 3) continue;
    const os = hv.filter(k => sym(k) === 'O' && adj[k].length === 1 && ord.get(i+','+k) === 2);
    if (os.length !== 1) continue;
    const oth = hv.filter(k => k !== os[0]);
    if (sepOf(ang(cur,i,oth[0]), ang(cur,i,oth[1])) < 140) continue;
    let pick = null;
    for (const wi of [0,1]){
      const w = oth[wi]; if (inRing.has(w)) continue;        /* 环内邻居不能单独转 */
      const fixed = oth[1-wi];
      const aw = ang(cur,i,w), af = ang(cur,i,fixed);
      for (const sgn of [1,-1]){
        let delta = af + sgn*2*Math.PI/3 - aw;
        while (delta >  Math.PI) delta -= 2*Math.PI;
        while (delta <= -Math.PI) delta += 2*Math.PI;
        if (Math.abs(delta) < 1e-4) continue;
        const C = Math.cos(delta), S = Math.sin(delta);
        const sub = new Set([w]), st = [w];
        while (st.length){ const x = st.pop(); for (const y of adj[x]){ if (y === i || sub.has(y)) continue; sub.add(y); st.push(y); } }
        const rot0 = cur.map(p => p.slice());
        for (const a of sub){
          const dx = cur[a][0]-cur[i][0], dy = cur[a][1]-cur[i][1];
          rot0[a] = [cur[i][0]+dx*C-dy*S, cur[i][1]+dx*S+dy*C];
        }
        const L0 = Math.hypot(rot0[w][0]-rot0[i][0], rot0[w][1]-rot0[i][1]);
        if (!(L0 > 0.2)) continue;
        const o = os[0], r = Math.hypot(cur[o][0]-cur[i][0], cur[o][1]-cur[i][1]);
        if (!(r > 0.2)) continue;
        /* ★ 用户死规则: 转过去就撞 ⇒ 沿新键轴逐档拉长, 首个通过即停(刚性平移, 不改任何角) */
        const ux = (rot0[w][0]-rot0[i][0])/L0, uy = (rot0[w][1]-rot0[i][1])/L0;
        for (const f of [1.00, 1.15, 1.30, 1.45, 1.60, 1.80]){
          if (f > 1 && L0*f/med > 2.45) break;
          const sh = (f-1)*L0;
          const nx = rot0.map(p => p.slice());
          for (const a of sub) nx[a] = [rot0[a][0]+ux*sh, rot0[a][1]+uy*sh];
          const u = [nx[fixed][0]-nx[i][0], nx[fixed][1]-nx[i][1]];
          const v = [nx[w][0]-nx[i][0], nx[w][1]-nx[i][1]];
          const lu = Math.hypot(u[0],u[1])||1, lv = Math.hypot(v[0],v[1])||1;
          const bx = -(u[0]/lu+v[0]/lv), by = -(u[1]/lu+v[1]/lv), bl = Math.hypot(bx,by);
          if (!(bl > 0.35)) continue;
          nx[o] = [nx[i][0]+bx/bl*r, nx[i][1]+by/bl*r];
          const _nbx = _prpMinNB(nx, bonds, nA);
            const _crx = _prpCrossCount(nx, bonds);
          if (_crx > crossBase){ if (globalThis.__PRP_DBG>=2) console.log('   [fx] cross', _crx, '>', crossBase); continue; }
          let g = 9; try { g = _prpLabelGapInfo(P, nx, med, adj, bonds).gap; } catch(e){}
          if (g < Math.min(gBase, 0.42) - 0.02) continue;
          let mn = 999;
          for (let x = 0; x < 3; x++) for (let y = x+1; y < 3; y++){
            const hh = [fixed, w, o];
            const t = sepOf(ang(nx,i,hh[x]), ang(nx,i,hh[y]));
            if (t < mn) mn = t;
          }
          if (mn < 100) continue;
          if (!pick || mn > pick.mn) pick = { nx: nx, mn: mn };
          break;   // 最短够用
        }
      }
    }
    if (pick){ cur = pick.nx; changed++; if (globalThis.__PRP_DBG) console.log('[prp] fixCarbonylSpread', i+1, pick.mn.toFixed(0)); }
  }
  if (!changed) return blk;
  return _prpSetXY(blk, cur);
}

/* ★ 羰基碳两根单键共线(≈180°)时的整组修复(2026-12-08 补 CC-oOZ0BDUY2):
 *   _prpFixCarbonylSpread 只转非环那一根 ⇒ 另一根 =O 落在退化平分线上仍是 30°/150° 白偏;
 *   把该碳的**整个端基侧**(两个 O 及其子树)绕自身刚性转到 ±120°, 再沿锚键逐档拉长
 *   (只改一根键长, 不改任何键角/环几何), 才符合用户铁律「角度 > 键长 > 遮挡」。 */
function _prpFixDegenerateCarbonyl(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 3)) return blk;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA), adj = _prpBuildAdj(P.bondLines, nA);
  if (!bonds.length) return blk;
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const dbl = new Set();
  for (const l of P.bondLines){
    const m = (l||'').match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
    if (m && +m[3] === 2){ const a = +m[1]-1, b = +m[2]-1; dbl.add(a+','+b); dbl.add(b+','+a); }
  }
  const rings = [];
  for (const t of [3,4,5,6,7]){ try { for (const r of _prpFindRings(adj, nA, t)) rings.push(r); } catch(e){} }
  const inRing = new Set(); for (const r of rings) for (const v of r) inRing.add(v);
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]));
  const med = ds.slice().sort((a,b)=>a-b)[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const ang = (pts,a,v) => Math.atan2(pts[v][1]-pts[a][1], pts[v][0]-pts[a][0]);
  const sepOf = (A,B) => { let t = Math.abs(A-B)*180/Math.PI; t = ((t%360)+360)%360; return t>180 ? 360-t : t; };
  const norm = d => { while (d > Math.PI) d -= 2*Math.PI; while (d <= -Math.PI) d += 2*Math.PI; return d; };
  const devOf = (pts,c,o,anc,other) => {
    /* 锚键与另一根单键的外角平分线(=O 该去的方向), 只在两键不平行的退化消除后使用 */
    const u = [pts[anc][0]-pts[c][0], pts[anc][1]-pts[c][1]];
    const v = [pts[other][0]-pts[c][0], pts[other][1]-pts[c][1]];
    const lu = Math.hypot(u[0],u[1])||1, lv = Math.hypot(v[0],v[1])||1;
    const bx = -(u[0]/lu+v[0]/lv), by = -(u[1]/lu+v[1]/lv), bl = Math.hypot(bx,by);
    if (!(bl > 0.35)) return 999;
    const r = Math.hypot(pts[o][0]-pts[c][0], pts[o][1]-pts[c][1]);
    if (!(r > 0.2)) return 999;
    return Math.acos(Math.max(-1,Math.min(1,((pts[o][0]-pts[c][0])*bx+(pts[o][1]-pts[c][1])*by)/(r*bl))))*180/Math.PI;
  };
  let cur = xy, changed = 0;
  let gBase = 9; try { gBase = _prpLabelGapInfo(P, cur, med, adj, bonds).gap; } catch(e){}
  const crossBase = _prpCrossCount(cur, bonds);
  for (let c = 0; c < nA; c++){
    if (sym(c) !== 'C' || inRing.has(c)) continue;
    const hv = adj[c].filter(k => sym(k) && sym(k) !== 'H');
    if (hv.length !== 3) continue;
    const os = hv.filter(k => sym(k) === 'O' && adj[k].length === 1 && dbl.has(c+','+k));
    if (os.length !== 1) continue;
    const o = os[0], oth = hv.filter(k => k !== o);
    if (sepOf(ang(cur,c,oth[0]), ang(cur,c,oth[1])) < 165) continue;  // 只管共线退化
    /* 锚 = 环上那一根; 两边都在环里(环酮)不能转, 跳过 */
    const ri = oth.filter(k => inRing.has(k));
    if (ri.length !== 1) continue;
    const anc = ri[0], other = oth.find(k => k !== anc);
    const L0 = Math.hypot(cur[c][0]-cur[anc][0], cur[c][1]-cur[anc][1]);
    if (!(L0 > 0.2)) continue;
    const side = new Set(); const st = [];
    for (const k of adj[c]) if (k !== anc){ side.add(k); st.push(k); }
    while (st.length){ const x = st.pop(); for (const y of adj[x]){ if (y === c || side.has(y)) continue; side.add(y); st.push(y); } }
    if (!side.has(o) || !side.has(other)) continue;
    const ux = (cur[c][0]-cur[anc][0])/L0, uy = (cur[c][1]-cur[anc][1])/L0;
    const a = ang(cur,c,anc), p1 = ang(cur,c,o), p2 = ang(cur,c,other);
    /* 两个 O 谁去 +120、谁去 -120 都试; 把端基组整体刚性转过去, 内部键长键角不变 */
    const dsTry = [norm(a+2*Math.PI/3-p1), norm(a-2*Math.PI/3-p1),
                   norm(a+2*Math.PI/3-p2), norm(a-2*Math.PI/3-p2)];
    let pick = null;
    for (const dphi of dsTry){
      if (Math.abs(dphi) < 1e-4) continue;
      const C = Math.cos(dphi), S = Math.sin(dphi);
      const rot = cur.map(p => p.slice());
      for (const t of side){
        const dx = cur[t][0]-cur[c][0], dy = cur[t][1]-cur[c][1];
        rot[t] = [cur[c][0]+dx*C-dy*S, cur[c][1]+dx*S+dy*C];
      }
      for (const f of [1.00, 1.15, 1.30, 1.45, 1.60, 1.80, 2.00]){
        if (L0*f/med > 2.45) break;                 // 闸门键长红线留余量
        const sh = (f-1)*L0, q = rot.map(p => p.slice());
        q[c] = [rot[c][0]+ux*sh, rot[c][1]+uy*sh];
        for (const t of side) q[t] = [rot[t][0]+ux*sh, rot[t][1]+uy*sh];
        const dev = devOf(q,c,o,anc,other);
        if (!(dev <= 5)) continue;                  // 角度必须真摆正, 不许近似蒙混
        const nb = _prpMinNB(q, bonds, nA);
        if (!(nb >= 0.41)) continue;
        if (_prpCrossCount(q, bonds) > crossBase) continue;
        let g = 9; try { g = _prpLabelGapInfo(P, q, med, adj, bonds).gap; } catch(e){}
        if (g < Math.min(gBase, 0.42) - 0.02) continue;
        if (!pick || f < pick.f) pick = { q: q, f: f };
        break;                                      // 最短够用档
      }
    }
    if (pick){ cur = pick.q; changed++; if (globalThis.__PRP_DBG) console.log('[prp] fixDegenerateCarbonyl C'+(c+1)+' push'+pick.f); }
  }
  if (!changed) return blk;
  return _prpSetXY(blk, cur);
}

/* ★★ 2026-12-07g 非键间距兜底: 端基/取代基与别的原子贴到 0.40 线时, 把**对方所在的悬挂基团**
 *   绕其 ipso 键做 0.5~3° 的微转, 取"最近非键距离变大且不新增交叉"的那一档。
 *   为什么必须动悬挂基团而不是动端基: 实测那 55 条里贴住的碳位于端基的**外推方向**上,
 *   把端基往外推只会更近(上一版就栽在这)。
 *   为什么是小角度: 0.5~3° 在卡片尺度上位移 ≈0.02~0.13 个键长, 肉眼不可辨,
 *   而流程原本**只优化标签净空, 从来不优化非键最近距离**, 所以这类分子一直卡在 0.396~0.400。
 *   调用点: _prpSnapCarbonyls 之后, 最后一步。 */
function _prpMinNBRescue(blk, floor){
  if (!blk) return blk;
  const T = floor || 0.44;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  if (!(nA > 5)) return blk;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 2) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  let sysList = []; try { sysList = _prpPendantSystems(adj, nA); } catch(e){ sysList = []; }
  if (!sysList.length) return blk;
  /* ★ 每个悬挂环系要连**挂在环上的取代基**一起转: _prpPendantSystems 的 S 只含环原子,
   *   直接转 S 会把硝基 N 带走而不带两个 O ⇒ O–N–O 立刻被压扁(实测 82°×30 条)。
   *   刚性旋转的正确集合 = "从 ipso 的母核侧进不去的全部原子":
   *   从 pivot 出发、不进 S 做 BFS 得到母核侧, 其余即 S + 其上所有取代基。 */
  for (const sy of sysList){
    const piv0 = adj[sy.ipso].find(a => !sy.S.has(a));
    if (piv0 === undefined){ sy.ext = sy.S; continue; }
    const outside = new Set([piv0]);
    const st = [piv0];
    while (st.length){
      const v = st.pop();
      for (const w of adj[v]) if (!sy.S.has(w) && !outside.has(w)){ outside.add(w); st.push(w); }
    }
    const ext = new Set();
    for (let a = 0; a < nA; a++) if (!outside.has(a)) ext.add(a);
    sy.ext = ext;
  }
  const medOf = p => {
    const d = bonds.map(([a,b]) => Math.hypot(p[a][0]-p[b][0], p[a][1]-p[b][1])).sort((x,y)=>x-y);
    return d[(d.length/2)|0] || 1;
  };
  let acts = 0;
  for (let round = 0; round < 4; round++){
    const med = medOf(xy);
    let mn = 9, pr = null;
    for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
      if (adj[i].indexOf(j) >= 0) continue;
      const d = Math.hypot(xy[i][0]-xy[j][0], xy[i][1]-xy[j][1]) / med;
      if (d < mn){ mn = d; pr = [i, j]; }
      }
    if (!pr || mn >= T) break;
    let best = null;
    for (const s of sysList){
      if (s.S.size > 40) continue;
      if (s.S.has(pr[0]) === s.S.has(pr[1])) continue;     // 两点必须在基团内外两侧
      for (const deg of [0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2, 3, -3]){
        const th = deg * Math.PI / 180, ca = Math.cos(th), sa = Math.sin(th);
        const bx = xy[s.ipso][0], by = xy[s.ipso][1];
        const q = xy.map(p => [p[0], p[1]]);
        for (const a of (s.ext || s.S)){
          const ux = xy[a][0]-bx, uy = xy[a][1]-by;
          q[a] = [bx + ca*ux - sa*uy, by + sa*ux + ca*uy];
        }
        const nb = _prpMinNB(q, bonds, nA);              // 不传 thr —— 要真最小值, 传了会早退
        if (!(nb > mn + 1e-6)) continue;
        if (_prpCrossCount(q, bonds) > 0) continue;
        if (!best || nb > best.nb) best = { nb, q };
        break;                                           // 每个基团取最小可行角
      }
    }
    if (!best) break;
    xy = best.q; acts++;
  }
  if (!acts) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] minNBRescue acts', acts);
  return _prpSetXY(blk, xy);
}
/* ★★ 标签压线兜底（2026-12-08 第二版）—— 用户定则:
 *   "先应该拉长单键，拉长后还不行，允许小部分重叠。不建议为了不遮挡而扭曲。"
 *   第一版是**绕挂接键转整个取代基**去躲开键线, 实测把异丙基扭成
 *   "一根甲基与主链共线、另一根偏 20°"的怪角度, 用户直接驳回。
 *   现在只做**平移式拉长**: 把拥挤一侧的原子沿某根可转单键方向整体推远(键变长, 角度一个不动),
 *   按 1.08→1.45 倍逐档试; 拉到上限仍不够就让净空停在"小部分重叠"上,
 *   取过程中最好的一档(用户明确允许)。绝不转动任何基团。
 *   只处理 gap < 0.40 的分子(全库约 0.5%), 对正常卡零开销。 */

/* ★ 非键贴合兜底（2026-12-12，存量坏卡 8 张，最近距离 0.00~0.21）：
 *   _prpMinNBRescue 只把整个悬挂环系微转 0.5~3°，两个末端甲基/甲基与稠环碳贴在一起时
 *   那点角度根本挪不开。这里按用户铁律「角度 > 键长 > 遮挡」只做**沿单键轴纯平移**：
 *   把贴合原子所在的整侧（内部键长键角一个不动）沿该键推远，取首个达标档。 */
function _prpNearPairStretch(blk){
  if (!blk) return blk;
  let P; try { P=_prpParseV2000(blk); } catch(e){ return blk; }
  const nA=P.nAtoms|0; if (!(nA>5)) return blk;
  const xy=_prpXYOf(P); if (!xy) return blk;
  const bonds=_prpBondsOf(P.bondLines,nA), adj=_prpBuildAdj(P.bondLines,nA);
  if (bonds.length<2) return blk;
  const medOf=p=>{ const d=bonds.map(([a,b])=>Math.hypot(p[a][0]-p[b][0],p[a][1]-p[b][1])).sort((x,y)=>x-y); return d[(d.length/2)|0]||1; };
  const med=medOf(xy); if (!(med>0.2)) return blk;
  let mn=9, pr=null;
  for (let i=0;i<nA;i++) for (let j=i+1;j<nA;j++){
    if (adj[i].indexOf(j)>=0) continue;
    const d=Math.hypot(xy[i][0]-xy[j][0],xy[i][1]-xy[j][1])/med;
    if (d<mn){ mn=d; pr=[i,j]; }
  }
  if (!pr || mn>=0.40) return blk;
  const ringBond=new Set();
  for (const t of [3,4,5,6,7]){
    let rs=[]; try { rs=_prpFindRings(adj,nA,t); } catch(e){}
    for (const r of rs) for (const v of r){ const w=r[(r.indexOf(v)+1)%r.length]; ringBond.add(Math.min(v,w)+','+Math.max(v,w)); }
  }
  const crossBase=_prpCrossCount(xy,bonds);
  let gBase=9; try { gBase=_prpLabelGapInfo(P,xy,med,adj,bonds).gap; } catch(e){}
  let best=null;
  /* 枚举所有**非环桥键**（含末端甲基键、环系接母核的系链键）：把贴死原子所在那一侧整体沿键轴推远。 */
  for (const [a,b] of bonds){
    if (ringBond.has(Math.min(a,b)+','+Math.max(a,b))) continue;
    for (const [t, anc] of [[a,b],[b,a]]){
      const side=new Set([t]), st=[t];
      while(st.length){ const x=st.pop(); for(const y of adj[x]) if(y!==anc&&!side.has(y)){side.add(y);st.push(y);} }
      const hasA=side.has(pr[0]), hasB=side.has(pr[1]);
      if (hasA===hasB) continue;                 // 必须只含贴死对中的一个
      const L=Math.hypot(xy[t][0]-xy[anc][0],xy[t][1]-xy[anc][1]);
      if (!(L>0.2)) continue;
      const ux=(xy[t][0]-xy[anc][0])/L, uy=(xy[t][1]-xy[anc][1])/L;
      for (const f of [1.08,1.15,1.25,1.35,1.45,1.60,1.80,2.00,2.30]){
        if (L*f/med>2.45) break;
        const sh=(f-1)*L, q=xy.map(p=>p.slice());
        for (const v of side) q[v]=[q[v][0]+ux*sh,q[v][1]+uy*sh];
        const nb=_prpMinNB(q,bonds,nA);
        if (nb<0.41) continue;
        const cr=_prpCrossCount(q,bonds);
        if (cr>Math.max(1,crossBase+1)) continue;
        let g=9; try { g=_prpLabelGapInfo(P,q,med,adj,bonds).gap; } catch(e){}
        if (g<Math.min(gBase,0.42)-0.02) continue;
        let mx=0; for(const [x,y] of bonds){ const d=Math.hypot(q[x][0]-q[y][0],q[x][1]-q[y][1]); if(d>mx) mx=d; }
        if (mx/med>2.45) continue;
        /* 先零交叉、再最小拉伸；单处交叉按用户定则只记 WARN */
        const score=cr*10+f;
        if (!best || score<best.score) best={q,nb,score,f,cr};
        break;                                  // 同一根键取首个够用档
      }
    }
  }
  if (!best) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] nearPairStretch',mn.toFixed(2),'->',best.nb.toFixed(2),'×'+best.f,'cross',best.cr);
  return _prpSetXY(blk,best.q);
}
function _prpLabelGapRescue(blk, floor){
  if (!blk) return blk;
  const FL = (typeof floor === 'number') ? floor : 0.40;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 5)) return blk;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA); if (bonds.length < 2) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const medOf = p => {
    const d = bonds.map(([a,b]) => Math.hypot(p[a][0]-p[b][0], p[a][1]-p[b][1])).sort((x,y)=>x-y);
    return d[(d.length/2)|0] || 1;
  };
  const gapOf = p => {
    let g; try { g = _prpLabelGapInfo(P, p, medOf(p), adj, bonds); } catch(e){ g = null; }
    return (g && isFinite(g.gap)) ? g : null;
  };
  const g0 = gapOf(xy);
  if (!g0 || g0.gap >= FL) return blk;
  const rings = [];
  for (const t of [3,4,5,6,7,8]){ try { for (const r of _prpFindRings(adj, nA, t)) rings.push(r); } catch(e){} }
  const rset = new Set();
  for (const R of rings) for (let i = 0; i < R.length; i++){
    const a = R[i], b = R[(i + 1) % R.length];
    rset.add(a < b ? a + '-' + b : b + '-' + a);
  }
  /* 可拉伸的单键: 非环键。两侧各是一个整体, 拉长 = 把一侧沿键方向平移 delta。 */
  const sticks = [];
  for (const [u, v] of bonds){
    if (rset.has(u < v ? u + '-' + v : v + '-' + u)) continue;
    const sideOf = (from, thru) => {
      const seen = new Set([from]), st = [from];
      while (st.length){
        const x = st.pop();
        for (const y of adj[x]){ if (y === thru || seen.has(y)) continue; seen.add(y); st.push(y); }
      }
      return seen;
    };
    sticks.push({ u: u, v: v, A: sideOf(v, u), B: sideOf(u, v), L: Math.hypot(xy[v][0]-xy[u][0], xy[v][1]-xy[u][1]) });
  }
  if (!sticks.length) return blk;
  const sym = i => ((P.atomLines[i] || '').trim().split(/\s+/)[3] || '');
  /* 端基朝向守卫(与 render_gate::termGeom 同口径, 理想值 0): 拉长不该改变任何端基朝向,
   *   但为了防"顺手把整个基团推歪"的数值意外, 仍逐次复核。 */
  const termDev = pts => {
    let m = 0;
    for (let i = 0; i < nA; i++){
      const nb = adj[i];
      if (sym(i) === 'N'){
        const os = nb.filter(v => sym(v) === 'O' && adj[v].length === 1);
        const cs = nb.filter(v => sym(v) === 'C');
        if (os.length !== 2 || cs.length !== 1) continue;
        const u = [pts[os[0]][0]-pts[i][0], pts[os[0]][1]-pts[i][1]];
        const v = [pts[os[1]][0]-pts[i][0], pts[os[1]][1]-pts[i][1]];
        const lu = Math.hypot(u[0],u[1]), lv = Math.hypot(v[0],v[1]);
        if (!(lu > 1e-6 && lv > 1e-6)) continue;
        const bx = (u[0]/lu + v[0]/lv), by = (u[1]/lu + v[1]/lv);
        if (!(Math.hypot(bx,by) > 1e-6)) continue;
        const c = [pts[cs[0]][0]-pts[i][0], pts[cs[0]][1]-pts[i][1]];
        let d = Math.abs(Math.atan2(by,bx) - Math.atan2(c[1],c[0])) * 180 / Math.PI;
        d = ((d % 360) + 360) % 360; if (d > 180) d = 360 - d;
        if (d > m) m = d;
      } else if (sym(i) === 'C'){
        const os = nb.filter(v => sym(v) === 'O' && adj[v].length === 1);
        const cs = nb.filter(v => sym(v) !== 'O');
        if (os.length !== 1 || cs.length !== 2) continue;
        const u = [pts[cs[0]][0]-pts[i][0], pts[cs[0]][1]-pts[i][1]];
        const v = [pts[cs[1]][0]-pts[i][0], pts[cs[1]][1]-pts[i][1]];
        const lu = Math.hypot(u[0],u[1]), lv = Math.hypot(v[0],v[1]);
        if (!(lu > 1e-6 && lv > 1e-6)) continue;
        const bx = -(u[0]/lu + v[0]/lv), by = -(u[1]/lu + v[1]/lv);
        if (!(Math.hypot(bx,by) > 1e-6)) continue;
        const e = [pts[os[0]][0]-pts[i][0], pts[os[0]][1]-pts[i][1]];
        let d = Math.abs(Math.atan2(by,bx) - Math.atan2(e[1],e[0])) * 180 / Math.PI;
        d = ((d % 360) + 360) % 360; if (d > 180) d = 360 - d;
        if (d > m) m = d;
      }
    }
    return m;
  };
  const termDev0 = termDev(xy);
  const cross0 = _prpCrossCount(xy, bonds);
  const F = [1.08, 1.16, 1.26, 1.36, 1.45];
  let acts = 0;
  for (let round = 0; round < 3; round++){
    const cur = gapOf(xy);
    if (!cur || cur.gap >= FL) break;
    let best = null;
    for (const s of sticks){
      const med = medOf(xy);
      /* 两个方向各试: 推 A 侧或推 B 侧 */
      for (const dir of [0, 1]){
        /* dir=0: 推 v 那一侧, 方向 = v 减去 u(远离另一端) ⇒ u–v 变长;
         * ★ 第一版写成 (u−v) 方向去推 v 侧, 等于把两侧往中间挤: 实测把 C=O 从 1.00 压到 0.78。 */
        const side = dir ? s.B : s.A;
        const stick = dir ? [s.v, s.u] : [s.u, s.v];
        const ux = xy[stick[1]][0]-xy[stick[0]][0], uy = xy[stick[1]][1]-xy[stick[0]][1];
        const L0 = Math.hypot(ux, uy); if (!(L0 > 1e-6)) continue;
        for (const f of F){
          const L = L0 * f;
          if (L / med > 2.45) continue;
          const dx = ux * (L/L0 - 1), dy = uy * (L/L0 - 1);
          const q = xy.map(p => [p[0], p[1]]);
          for (const a of side) q[a] = [xy[a][0] + dx, xy[a][1] + dy];
          if (_prpMinNB(q, bonds, nA) < 0.40) continue;
          if (_prpCrossCount(q, bonds) > cross0) continue;
          if (termDev(q) > termDev0 + 2) continue;
          const gq = gapOf(q);
          if (!gq || !(gq.gap > cur.gap + 0.02)) continue;
          if (!best || gq.gap > best.gap) best = { gap: gq.gap, q: q };
          break;                            /* 该键该方向取最小的够用拉伸量 */
        }
        if (best && best.gap >= FL) break;
      }
      if (best && best.gap >= FL) break;
    }
    if (!best) break;
    xy = best.q; acts++;
  }
  if (!acts) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] labelGapRescue(拉长) acts', acts, g0.gap.toFixed(2), '->', gapOf(xy).gap.toFixed(2));
  return _prpSetXY(blk, xy);
}

/* ★★ 非环 sp3 碳的取代基分布（2026-12-08 用户："角度都不对，你先应该拉长单键，拉长后还不行，
 *   允许小部分重叠。不建议为了不遮挡而扭曲。"）
 *   症状（CC-QvNtn8FxW 异丙基，实测最终坐标）: 两根甲基 60°、其中一根与主链键成 **180°**
 *   —— 一条直线穿过碳。起因是方正段 D 的"60° 网格逐根独立吸附": 每根键各找最近的网格方向,
 *   互不相干 ⇒ 两根甲基可以各自落到 60/180 这种非化学角度。
 *   规则（ChemDraw 画法约定）: 以"伸向母核那根"为锚,
 *     2 个端基 → 锚 ±120（异丙基的 Y）；3 个 → 锚 −120/+180/+120（叔丁基的"鸡爪", 直通那根合法）。
 *   只做"绕该原子刚性旋转各取代基子树", 键长/环内角/端基朝向一律不变。
 *   守卫与其它后处理同口径: 交叉不增、非键 ≥0.40、标签净空不破、不比原角度更差。 */
function _prpSp3Spread(blk){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 5)) return blk;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA); if (bonds.length < 2) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const order = new Map();
  for (const L of P.bondLines){
    const t = String(L).trim().split(/\s+/); const a = (+t[0]) - 1, b = (+t[1]) - 1, o = +t[2] || 1;
    const k = a < b ? a + ',' + b : b + ',' + a;
    if (!order.has(k) || order.get(k) < o) order.set(k, o);
  }
  const bo = (u, v) => order.get(u < v ? u + ',' + v : v + ',' + u) || 1;
  const medOf = p => {
    const d = bonds.map(([a,b]) => Math.hypot(p[a][0]-p[b][0], p[a][1]-p[b][1])).sort((x,y)=>x-y);
    return d[(d.length/2)|0] || 1;
  };
  const rings = [];
  for (const t of [3,4,5,6,7]){ try { for (const r of _prpFindRings(adj, nA, t)) rings.push(r); } catch(e){} }
  if (!rings.length) return blk;
  const inRing = new Set();
  for (const R of rings) for (const v of R) inRing.add(v);
  const angAt = (p, v, a, b) => {
    const a1 = Math.atan2(p[a][1]-p[v][1], p[a][0]-p[v][0]);
    const a2 = Math.atan2(p[b][1]-p[v][1], p[b][0]-p[v][0]);
    let t = (a1 - a2) * 180 / Math.PI; t = ((t % 360) + 360) % 360;
    return t > 180 ? 360 - t : t;
  };
  const sideOf = (from, thru) => {
    const seen = new Set([from]), st = [from];
    while (st.length){
      const x = st.pop();
      for (const y of adj[x]){ if (y === thru || seen.has(y)) continue; seen.add(y); st.push(y); }
    }
    return seen;
  };
  /* 惰性求值: 没有候选原子时一次 O(n²) 都不做(渲染要跑的分子成千上万, 别为了守门先付费) */
  let _c0 = null, _g0 = null;
  const cross0Of = () => (_c0 === null ? (_c0 = _prpCrossCount(xy, bonds)) : _c0);
  const gap0Of = () => {
    if (_g0 === null){ try { _g0 = _prpLabelGapInfo(P, xy, medOf(xy), adj, bonds).gap; } catch(e){ _g0 = 9; } }
    return _g0;
  };
  const rotBy = (base, c, S, deg) => {
    const th = deg * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
    const q = base.map(p => [p[0], p[1]]);
    for (const a of S){
      const ux = base[a][0]-base[c][0], uy = base[a][1]-base[c][1];
      q[a] = [base[c][0] + ca*ux - sa*uy, base[c][1] + sa*ux + ca*uy];
    }
    return q;
  };
  const perm = arr => {
    if (arr.length <= 1) return [arr.slice()];
    const out = [];
    for (let i = 0; i < arr.length; i++){
      const rest = arr.slice(0, i).concat(arr.slice(i+1));
      for (const p of perm(rest)) out.push([arr[i]].concat(p));
    }
    return out;
  };
  let acts = 0;
  for (let c = 0; c < nA; c++){
    if (inRing.has(c)) continue;
    const nb = adj[c]; if (nb.length < 3 || nb.length > 4) continue;
    if (!nb.every(w => bo(c, w) === 1)) continue;             /* 只治全单键的 sp3 碳 */
    let mn = 999, mx = 0;
    for (let x = 0; x < nb.length; x++) for (let y = x+1; y < nb.length; y++){
      const t = angAt(xy, c, nb[x], nb[y]);
      if (t < mn) mn = t; if (t > mx) mx = t;
    }
    if (mn >= 95 && mx <= 148) continue;                      /* 已合理(120 一族), 不动 */
    if (globalThis.__PRP_DBG) console.log('[sp3] cand c='+(c+1)+' mn='+mn.toFixed(1)+' mx='+mx.toFixed(1)+' nb='+nb.length);
    let anchor = nb[0], bestSz = -1;
    for (const w of nb){ const sz = sideOf(w, c).size; if (sz > bestSz){ bestSz = sz; anchor = w; } }
    const others = nb.filter(w => w !== anchor);
    if (others.length > 3) continue;
    const a0 = Math.atan2(xy[anchor][1]-xy[c][1], xy[anchor][0]-xy[c][0]) * 180/Math.PI;
    const offs = (others.length === 1) ? [120]
               : (others.length === 2) ? [-120, 120] : [-120, 180, 120];
    const rel = others.map(w => {
      let r = Math.atan2(xy[w][1]-xy[c][1], xy[w][0]-xy[c][0]) * 180/Math.PI - a0;
      return ((r % 360) + 540) % 360 - 180;
    });
    /* 映射取"转动总量最小"的那个排列(保住手性观感) */
    let bestP = null, bestCost = 1e9;
    for (const pm of perm(offs.slice())){
      let cost = 0;
      for (let i = 0; i < rel.length; i++){
        let d = pm[i] - rel[i];
        d = ((d % 360) + 540) % 360 - 180;
        cost += Math.abs(d);
      }
      if (cost < bestCost){ bestCost = cost; bestP = pm; }
    }
    if (!bestP || bestCost < 0.8) continue;                   /* 已经在位 */
    /* 期望的成对角度(含锚 0°): 5 元与 4 元通吃, 直接由 offs 生成 */
    const expAng = [];
    {
      const dirs = [0].concat(bestP);
      for (let x = 0; x < dirs.length; x++) for (let y = x+1; y < dirs.length; y++){
        let t = Math.abs(dirs[x] - dirs[y]) % 360; if (t > 180) t = 360 - t;
        expAng.push(t);
      }
    }
    let pick = null;
    /* ★ 摆不正就拉长(用户 2026-12-08 死规则): "转不动得拉长键以使拥挤基团能舒展"。
     *   这里拉长的是 **c→锚** 那根键(= 把整个取代基沿锚键推离母核), 刚性平移不改任何角度,
     *   只是腾出扇形的位置; 从 1.00 倍开始逐档试, 首个通过即停, 不多拉一分。 */
    const medX = medOf(xy);
    const axv = [xy[c][0]-xy[anchor][0], xy[c][1]-xy[anchor][1]];
    const L0 = Math.hypot(axv[0], axv[1]) || 1;
    const grpS = sideOf(c, anchor);
    for (const F of [1.00, 1.08, 1.16, 1.26, 1.36, 1.45]){
      if (F > 1.0 && L0*F/medX > 2.45) break;
      const sh = (F - 1.0) * L0;
      const base = (F === 1.0) ? xy
        : xy.map((p, i) => grpS.has(i) ? [p[0] + axv[0]/L0*sh, p[1] + axv[1]/L0*sh] : [p[0], p[1]]);
      let bestF = null;
      for (const pm of perm(offs.slice())){
        let q = base, cost = 0;
        for (let i = 0; i < others.length; i++){
          let d = pm[i] - rel[i];
          d = ((d % 360) + 540) % 360 - 180;
          cost += Math.abs(d);
          if (Math.abs(d) < 0.4) continue;
          q = rotBy(q, c, sideOf(others[i], c), d);
        }
        if (_prpCrossCount(q, bonds) > cross0Of()){ if (globalThis.__PRP_DBG) console.log('[sp3] 弃 cross '+_prpCrossCount(q,bonds)); continue; }
        if (_prpMinNB(q, bonds, nA) < 0.40){ if (globalThis.__PRP_DBG) console.log('[sp3] 弃 nb '+_prpMinNB(q,bonds,nA).toFixed(2)); continue; }
        let gq = 9; try { gq = _prpLabelGapInfo(P, q, medOf(q), adj, bonds).gap; } catch(e){ gq = 9; }
        if (gq < Math.min(gap0Of(), 0.42) - 0.02) continue;
        /* 逐对核对: 实际成对角度必须与期望表一一对上(容差 12°) */
        const act = [];
        for (let x = 0; x < nb.length; x++) for (let y = x+1; y < nb.length; y++) act.push(angAt(q, c, nb[x], nb[y]));
        act.sort((p1,p2) => p1-p2);
        const ex = expAng.slice().sort((p1,p2) => p1-p2);
        if (act.length !== ex.length) continue;
        let bad = false;
        for (let i = 0; i < act.length; i++) if (Math.abs(act[i] - ex[i]) > 12){ bad = true; break; }
        if (bad) continue;
        if (!bestF || cost < bestF.cost) bestF = { q: q, cost: cost, g: gq, f: F };
      }
      if (bestF){ pick = bestF; break; }          /* 最短够用的拉长量 */
    }
    if (!pick){
      if (globalThis.__PRP_DBG) console.log('[sp3] no pick c='+(c+1)+' mn='+mn.toFixed(1)+' mx='+mx.toFixed(1)+' others='+others.length+' cross0='+cross0Of()+' nb0='+_prpMinNB(xy,bonds,nA).toFixed(2)+' gap0='+gap0Of().toFixed(2));
      continue;
    }
    xy = pick.q; acts++;
    if (globalThis.__PRP_DBG) console.log('[prp] sp3Spread '+(c+1)+' 锚'+(anchor+1)+' 目标'+bestP.join('/')+' gap '+gap0Of().toFixed(2)+'->'+pick.g.toFixed(2));
  }
  if (!acts) return blk;
  return _prpSetXY(blk, xy);
}

/* ★★ 环外键归位到外角平分线（2026-12-08 用户："最右上那个萘环键角不对"）
 *   实测（CC-s1Zu4zpcU，喹啉-吡啶那根连接键）:
 *     改动前 萘侧 C 内角 38.2°/158.2°、吡啶侧 98.2°/141.8° —— **两端都歪**。
 *   只把键摆到母核那端的平分线（第一版做法）会把另一头推到 60°/180°（键与环边成一条直线），
 *   比原来更难看；纯平移也救不了。关键恒等式: 两端偏差之和 = 60.0° —— 两个环的朝外平分线
 *   方向**恰好差一个整 60°**。
 *   ⇒ 正确做法: 把取代基**绕挂接原子 j 自转 60°**（不是绕 i 平移）。
 *     六边形转 60° 环边方向不变(仍斜 60 度), 但挂接原子处的朝外平分线正好转到与母核平分线共线,
 *     于是**两端同时**回到 120°/120°。转完再沿射线平移把键长摆回原值。
 *     长度阶梯 1.0→1.45 倍逐一试, 取第一个"非键不压(≥0.41)、交叉不增、标签净空不破(≥0.42)"的
 *     —— 拥挤时只能把键拉长(用户 2026-12-08: "这种的只能将键拉长吧")。
 *   挂接原子 j 不是环顶点(Cl/CH3/OMe 等端基)时没有"它自己的平分线", 退化为纯平移对齐。 */
/* ★ 邻位取代联芳基判定(2026-12-08): 存在一根**环-环单键** (a,b), 且 a 或 b 的**邻位环碳**
 *   上还挂着环外取代基 —— 这类卡把连键摆到角平分线时, 邻位取代基必然与对面环撞/压线,
 *   属"物理上摆不开", 用户 2026-12-08 明确允许这种情形让步("实在不行可部分基团重叠")。
 *   判据只用**结构**(拓扑), 不看渲染结果, 与硝基拥挤豁免同一路子。 */
function _prpOrthoBiaryl(bonds, adj, rings){
  const inRing = new Set();
  for (const R of rings) for (const v of R) inRing.add(v);
  const rb = new Set();
  for (const R of rings) for (let i = 0; i < R.length; i++){
    const a = R[i], b = R[(i + 1) % R.length];
    rb.add(a < b ? a + '-' + b : b + '-' + a);
  }
  const isRB = (u, v) => rb.has(u < v ? u + '-' + v : v + '-' + u);
  for (const [a, b] of bonds){
    if (!inRing.has(a) || !inRing.has(b) || !isRB(a, b)) continue;
    for (const [x, y] of [[a, b], [b, a]]){
      for (const o of adj[x]){
        if (o === y || !inRing.has(o) || !isRB(x, o)) continue;   /* o = x 的邻位环原子 */
        if (adj[o].some(w => !inRing.has(w))) return true;
      }
    }
  }
  return false;
}
function _prpBisectorSnap(blk, minDev){
  const TH = (typeof minDev === 'number') ? minDev : 6;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 4)) return blk;
  const symOf = k => ((P.atomLines[k]||'').trim().split(/\s+/)[3] || '');
  let cur = _prpXYOf(P); if (!cur) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const bl = _prpBondsOf(P.bondLines, nA);
  if (!bl.length) return blk;
  const ds = bl.map(([a, b]) => Math.hypot(cur[a][0]-cur[b][0], cur[a][1]-cur[b][1]));
  const med = ds.slice().sort((p, q) => p - q)[(ds.length/2)|0];
  if (!(med > 0.2)) return blk;
  const rings = [];
  for (const t of [5, 6, 7]){ try { for (const r of _prpFindRings(adj, nA, t)) rings.push(r); } catch(e){} }
  if (!rings.length) return blk;
  const rset = new Set();
  for (const R of rings) for (let i = 0; i < R.length; i++){
    const a = R[i], b = R[(i + 1) % R.length];
    rset.add(a < b ? a + '-' + b : b + '-' + a);
  }
  const ringNbOf = i => adj[i].filter(v => rset.has(i < v ? i + '-' + v : v + '-' + i));
  /* 朝**环外**的角平分线: 两根环键单位向量之和指向环内, 取反才是取代基该走的方向。 */
  const bisOut = (i, pts) => {
    const Q = pts || cur;
    const rn = ringNbOf(i);
    if (rn.length !== 2) return null;
    const lu = Math.hypot(Q[rn[0]][0]-Q[i][0], Q[rn[0]][1]-Q[i][1]);
    const lv = Math.hypot(Q[rn[1]][0]-Q[i][0], Q[rn[1]][1]-Q[i][1]);
    if (!(lu > 1e-6 && lv > 1e-6)) return null;
    const bx = -((Q[rn[0]][0]-Q[i][0])/lu + (Q[rn[1]][0]-Q[i][0])/lv);
    const by = -((Q[rn[0]][1]-Q[i][1])/lu + (Q[rn[1]][1]-Q[i][1])/lv);
    if (!(Math.hypot(bx, by) > 1e-6)) return null;
    return Math.atan2(by, bx);
  };
  /* ★ 邻位取代联芳基(结构判据): 只有这类卡才试"镜像让路" —— 见下面 ③。
   *   普通卡乱镜像会把取代基画到不自然的一侧, 白白多一种画法。 */
  let orthoB = false;
  try { orthoB = _prpOrthoBiaryl(bl, adj, rings); } catch(e){ orthoB = false; }
  /* 单点偏差量具(与下面候选同一口径), 用来做"这次搬动有没有在别处造出新歪键"的守卫。
   * ★ 必须逐次复检: 搬 A 处的键要绕挂接原子转整个取代基, 会把同一个取代基里**别处**
   *   本来正好的环外键带歪 —— 实测 `CC-g0ToGel2y` 就因此从 0° 变 15°。 */
  const devAt = (pts, i) => {
    const rn = ringNbOf(i);
    if (rn.length !== 2) return null;
    const ext = adj[i].filter(v => !rn.includes(v));
    if (ext.length !== 1) return null;
    const lu = Math.hypot(pts[rn[0]][0]-pts[i][0], pts[rn[0]][1]-pts[i][1]);
    const lv = Math.hypot(pts[rn[1]][0]-pts[i][0], pts[rn[1]][1]-pts[i][1]);
    if (!(lu > 1e-6 && lv > 1e-6)) return null;
    const bx = -((pts[rn[0]][0]-pts[i][0])/lu + (pts[rn[1]][0]-pts[i][0])/lv);
    const by = -((pts[rn[0]][1]-pts[i][1])/lu + (pts[rn[1]][1]-pts[i][1])/lv);
    if (!(Math.hypot(bx, by) > 1e-6)) return null;
    let d = Math.abs(Math.atan2(by, bx) - Math.atan2(pts[ext[0]][1]-pts[i][1], pts[ext[0]][0]-pts[i][0])) * 180 / Math.PI;
    d = ((d % 360) + 360) % 360; if (d > 180) d = 360 - d;
    return d;
  };
  const devMax = pts => {
    let m = 0;
    for (let i = 0; i < nA; i++){ const d = devAt(pts, i); if (d !== null && d > m) m = d; }
    return m;
  };
  /* ★ 偏斜**总量**(2026-12-08): 只看 devMax 会让"修这一端、歪那一端"的搬动全部过关
   *   —— 搬完最大值不变, 却多出一根歪键。实测 CC-kR00hPasi: 把 N-苯基摆到 ipso 平分线后
   *   ipso 从 29.9°→0°, 而 N 从 0°→29.8°, 总量一分没少, 用户看到的仍是一根歪键。
   *   所以采纳条件改为"总量必须真的下降"。 */
  const devSum = pts => {
    let m = 0;
    for (let i = 0; i < nA; i++){ const d = devAt(pts, i); if (d !== null) m += d; }
    return m;
  };
  const cand = [];
  /* 侧大小: 从 j 出发(不经 i)能走到的原子数 = 被搬动那一侧。用来决定 q 的先后 ——
   *   ★ 联芳基连键两端各是一个环, **后处理的那个端点是精确 120/120, 先处理的会被带歪**。
   *     而 SVG 末段的 `postRotatePendantRings` 会把**悬挂环**按连键轴重投影成正六边形,
   *     所以必须让**母核那一侧**最后落位(精确), 悬挂环侧交给重投影 —— 两端才都是 120/120。
   *     实测 CC-ZZPmhpouK: 按 dev 从大到小排时母核先落位、被苯基侧覆盖, 母核处成 125/115。 */
  const sideFrom = (a, b) => {
    const seen = new Set([a]), st = [a];
    while (st.length){ const x = st.pop(); for (const y of adj[x]){ if (y === b || seen.has(y)) continue; seen.add(y); st.push(y); } }
    return seen.size;
  };
  for (let i = 0; i < nA; i++){
    const rn = ringNbOf(i);
    if (rn.length !== 2) continue;
    const ext = adj[i].filter(v => !rn.includes(v));
    if (ext.length !== 1) continue;
    const j = ext[0];
    /* ★ 环内羰基的 C=O 不是普通"环外取代键"(2026-12-09 修 CC-MBG0H25HF/CC-9quyvAnFf):
     *   O 是端基(度 1), 本函数把它当悬挂基沿平分线归位, 全档拉长到 1.90×中位键长,
     *   把 O 推到旁边吲哚环键上 ⇒ 用户看到的"羰基键过长+压线"。
     *   那个 120/120 是"把 O 推远"换来的量具假象 —— 两根环键在非正六元环里本就不等角。
     *   羰基角度由 _prpSnapCarbonyls 按 sp2 几何管; 端基 O 一律跳过, 不参与拉长让位。
     *   镜像让路实测会让分子内非键从 0.628 掉到 0.303(原子重叠), 比偏角更糟, 故不采用。 */
    if (symOf(j) === 'O' && adj[j].length === 1) continue;
    /* ★ 四配位中心(P/S)的键角归 _prpSquareRings 末段的 tidyTetraX 管 —— 这里把它当普通取代基
     *   沿环平分线搬/拉长, 会把刚摆好的十字拽塌(实测邻二磺基苯: 80° → 38°)。2026-12-14 */
    if (symOf(j) === 'P' || symOf(j) === 'S') continue;
    if (symOf(i) === 'P' || symOf(i) === 'S') continue;
    const dev = devAt(cur, i);
    if (dev === null || dev < TH) continue;
    /* sideCore = 与 i 同侧(被保留那侧)的原子数; 大者=母核, 排后面 */
    const sz = sideFrom(j, i);                 /* 被搬那侧(从 j 出发、不经 i)的原子数 */
    cand.push({ i: i, j: j, dev: dev, small: sz <= nA - sz });
  }
  if (!cand.length) return blk;
  const devMax0 = devMax(cur);
  const devSum0 = devSum(cur);
  /* 小侧(搬悬挂环)优先; 小侧全灭才允许搬大侧(搬母核) —— 整幅图会平移, 但 SVG 会重新居中,
   *   几何上完全等价, 而母核那侧的平分线常常正好躲开邻位取代基(实测 CC-ZZPmhpouK 就是)。 */
  cand.sort((a, b) => (b.small ? 1 : 0) - (a.small ? 1 : 0) || b.dev - a.dev);
  const cross0 = _prpCrossCount(cur, bl);
  const STEPS = [1.0, 1.08, 1.16, 1.26, 1.36, 1.45, 1.60, 1.75, 1.90];
  const rot = (pts, px, py, th) => {
    const C = Math.cos(th), S = Math.sin(th);
    return pts.map(p => {
      const dx = p[0] - px, dy = p[1] - py;
      return [dx * C - dy * S + px, dx * S + dy * C + py];
    });
  };
  let changed = 0;
  for (const c of cand){
    const tg = cur ? bisOut(c.i) : null; if (tg === null) continue;
    const seen = new Set([c.j]), st = [c.j];
    while (st.length){
      const x = st.pop();
      for (const y of adj[x]){ if (y === c.i || seen.has(y)) continue; seen.add(y); st.push(y); }
    }
    const L0 = Math.hypot(cur[c.j][0]-cur[c.i][0], cur[c.j][1]-cur[c.i][1]);
    if (!(L0 > 1e-6)) continue;
    /* ★ 侧的选择(2026-12-08): 默认搬**小侧**(悬挂环); 小侧摆不下时才允许搬大侧(母核)。
     *   搬母核只是整幅图平移, SVG 会重新居中, 几何等价 —— 但母核那侧的平分线常常正好
     *   避开邻位取代基(实测 CC-ZZPmhpouK: 小侧 nb 0.15 摆不下, 大侧零碰撞)。
     *   反过来若两端都动会互相打架(实测 135/105 + 145/95), 所以 big 侧只在"尚无改动"时才试。 */
    const isBig = seen.size > nA - seen.size;
    if (isBig && changed > 0) continue;
    /* ① 绕挂接原子 j 自转, 让它自己的朝外平分线指向 j→i —— 两端才能同时 120/120。 */
    const rnj = ringNbOf(c.j);
    let phis = [0];
    if (!isBig && rnj.length === 2 && !rnj.includes(c.i)){
      const bj = bisOut(c.j);
      if (bj !== null){
        let phi = (tg + Math.PI) - bj;
        while (phi > Math.PI) phi -= 2 * Math.PI;
        while (phi <= -Math.PI) phi += 2 * Math.PI;
        const deg = phi * 180 / Math.PI;
        const near = Math.round(deg / 60) * 60;
        if (Math.abs(deg - near) < 3) phi = near * Math.PI / 180;
        if (Math.abs(phi) > 1e-4) phis = [0, phi];
      }
    }
    /* ③ 镜像"让路"(2026-12-08): 悬挂环以**连键为轴**镜像。
     *   ★ 关键性质: 正六边形绕"顶点+过该点的键轴"镜像, 环仍是正六边形、ipso 端仍精确 120/120
     *     (等距变换, det=-1, 键长键角一个不改), 只是**邻位取代基换到连键另一侧** ——
     *     这正是 ChemDraw 里把环"画到另一边"的等价操作, 也是邻位取代联芳基唯一不扭曲的出路。
     *   实测 CC-ZZPmhpouK: 2-羧基苯基摆到吡啶平分线时, 邻位 COOH 实体压在母核取代基上
     *   (各档 nb 0.15/0.00/0.33); 镜像后 COOH 让到另一侧, 位置立刻腾出来。 */
    const mirrorSide = (pts) => {
      const ax = pts[c.i][0]-pts[c.j][0], ay = pts[c.i][1]-pts[c.j][1];
      const L = Math.hypot(ax, ay); if (!(L > 1e-9)) return null;
      const ux = ax/L, uy = ay/L;
      const out = pts.map(p => p.slice());
      for (const a of seen){
        const dx = pts[a][0]-pts[c.j][0], dy = pts[a][1]-pts[c.j][1];
        const t = dx*ux + dy*uy;                       /* 沿轴分量(不变) */
        out[a] = [pts[c.j][0] - dx + 2*t*ux, pts[c.j][1] - dy + 2*t*uy];   /* 垂直分量取反 */
      }
      return out;
    };
    const mkBase = (ph0, mir) => {
      let pts = cur.map(p => p.slice());
      if (mir){ const r = mirrorSide(pts); if (!r) return null; pts = r; }
      if (Math.abs(ph0) > 1e-4){
        const rp = rot(pts, pts[c.j][0], pts[c.j][1], ph0);
        const pts2 = pts.map(p => p.slice());
        for (const a of seen) pts2[a] = rp[a];
        pts = pts2;
      }
      return pts;
    };
    const baseSet = [];
    let nitroRotBase = null;
    {
      const isNitroN = v => symOf(v) === 'N' && adj[v].filter(w => symOf(w) === 'O' && adj[w].length === 1).length === 2;
      if (!isBig && isNitroN(c.j)){
        const angNow = Math.atan2(cur[c.j][1] - cur[c.i][1], cur[c.j][0] - cur[c.i][0]);
        let dphi = tg - angNow;
        while (dphi > Math.PI) dphi -= 2 * Math.PI;
        while (dphi <= -Math.PI) dphi += 2 * Math.PI;
        if (Math.abs(dphi) > 1e-4){
          const pts = cur.map(p => p.slice());
          const rp = rot(pts, cur[c.i][0], cur[c.i][1], dphi);
          const pts2 = pts.map(p => p.slice());
          for (const a of seen) pts2[a] = rp[a];
          nitroRotBase = pts2;
        }
      }
    }
    if (nitroRotBase) baseSet.push(nitroRotBase);
    else for (const ph0 of phis){ const b0 = mkBase(ph0, false); if (b0) baseSet.push(b0); }

    /* 镜像基座只跟 phi=0 走: 镜像本身已把 ipso 端 120/120 保住, 再绕 j 转 phi 反而会
     *   让环变成"非正六边形", 触发 SVG 末段的悬挂环重投影把镜像又抹回去。 */
    if (orthoB){ const b1 = mkBase(0, true); if (b1) baseSet.push(b1); }
    /* ② 沿射线平移, 让键落在 i 的平分线上。
     *   ★ 用户死规则: 转不动就得**拉长键**让拥挤基团舒展; 逐档拉长直到舒展够(净空 ≥0.48),
     *     全都舒展不了就取最松的那一档。 */
    /* ★ 交叉额度: 只有**歪得厉害**(≥20°)的键才允许拿"多 1 处交叉"去换角度 ——
     *   6~20° 的小偏角不值得, 实测 1184 回归里 2,6-二乙基苯基整族会因此多出 15 处交叉。 */
    const xLim = (c.dev >= 20) ? cross0 + 1 : cross0;
    /* 全档搜索: 基座(原样/绕 j 自转/镜像) × 拉长档 × 门槛。
     *   返回"最舒展"(min(nb,gap) 最大)的那个落位; sc ≥0.48 视为够舒展, 提前收工。 */
    const runLadder = (nbMin, gapMin, xl, okSc) => {
      let best = null;
      for (const base of baseSet){
        for (const k of STEPS){
          const L = L0 * k;
          /* 闸门红线是 2.60×中位键长, 这里自留 2.45 的余量(与 _prpShortenLongChains 同口径):
           *   本来就连得很长的键不再往上加, 免得"修角度"把卡修成不合格。 */
          if (k > 1.0 && L / med > 2.45) continue;
          const tx = cur[c.i][0] + Math.cos(tg) * L, ty = cur[c.i][1] + Math.sin(tg) * L;
          const dx = tx - base[c.j][0], dy = ty - base[c.j][1];
          /* ★ 必须**先量化到 4 位小数**再校验: _prpSetXY 落盘就是 toFixed(4)。
           *   不量化就会出这种事: 校验时某原子离键线 0.00001(不算交叉), 写出去取整后被推到
           *   线的另一侧, 闸门判交叉 1 —— 实测 1184 回归里 5 条就是这么挂的。 */
          const q4 = v => Math.round(v * 1e4) / 1e4;
          const nx = base.map(p => [q4(p[0]), q4(p[1])]);
          for (const a of seen) nx[a] = [q4(base[a][0] + dx), q4(base[a][1] + dy)];
          /* 三道复检, 与闸门同口径: 非键最近 / 交叉不增加 / 标签净空 */
          const nb = _prpMinNB(nx, bl, nA);
          if (!(nb >= nbMin)) continue;
          if (_prpCrossCount(nx, bl) > xl) continue;
          let info; try { info = _prpLabelGapInfo(P, nx, med, adj, bl); } catch(err){ info = null; }
          const gp = info ? info.gap : 9;
          if (!(gp >= gapMin)) continue;
          /* 别在别处造出更歪的键, 且**总偏斜必须真的下降**(见 devSum 注释) */
          if (devMax(nx) > devMax0 + 0.5) continue;
          if (devSum(nx) > devSum0 - 0.5) continue;
          const sc = Math.min(nb, gp);
          if (!best || sc > best.sc + 1e-9) best = { nx: nx, sc: sc };
          /* okSc: 够干净就收工, 不再继续拉长/换转法。tier1 要 0.48(舒展),
           *   tier2 只要 0.42(=闸门历史线, 已高于拥挤豁免的 0.35) —— 按"角度 > 键长 > 遮挡"
           *   的次序, 摆正后不该为了多几个 0.01 的净空把键拉得更长。 */
          if (sc >= okSc) return best;
        }
      }
      return best;
    };
    let pickTry = runLadder(0.41, 0.42, xLim, 0.48);
    /* ★ tier2(2026-12-08, 只给邻位取代联芳基): 用户铁律「角度 > 键长 > 遮挡」。
     *   这类卡把连键摆到平分线时, 邻位取代基与对面环的取代基**物理上摆不开**
     *   (实测 CC-ZZPmhpouK: 拉到 1.85 倍仍 nb 0.33 / gap 0.34 / 多 1 处交叉)。
     *   按铁律**不许为了不遮挡而留一个歪角**, 所以 tier1 全灭时接受"角度正确 + 少量压线/交叉"。 */
    if (!pickTry && orthoB){
      /* ★ 2026-12-08 二次修正: 原门槛 nb≥0.33/gap≥0.32 比闸门给「邻位取代芳基拥挤」的
       *   豁免线 0.35 还低 —— 渲染器主动采纳了闸门必判不合格的落位(511 片抽样 38 条全挂)。
       *   门槛必须≥闸门口径并留余量; 拿不到就放弃这次摆角(歪角不判 FAIL, 压线判 FAIL)。 */
      pickTry = runLadder(0.40, 0.40, cross0 + 1, 0.42);
      if (pickTry && globalThis.__PRP_DBG) console.log('[prp] bisSnap tier2 让路', c.i + 1, 'sc', pickTry.sc.toFixed(2));
    }
    if (pickTry){ cur = pickTry.nx; changed++; }
    else if (globalThis.__PRP_DBG) console.log('[prp] bisSnap skip', c.i + 1, c.dev.toFixed(1));
  }
  if (!changed) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] bisectorSnap', changed);
  return _prpSetXY(blk, cur);
}

function _prpOrientCore(blk, _w, _h){
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 4)) return blk;
  const xy = _prpXYOf(P); if (!xy) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const rings = [];
  for (const t of [5, 6, 7]){ try { for (const r of _prpFindRings(adj, nA, t)) rings.push(r); } catch(e){} }
  if (!rings.length) return blk;
  const par = rings.map((_, i) => i);
  const find = i => { while (par[i] !== i){ par[i] = par[par[i]]; i = par[i]; } return i; };
  for (let i = 0; i < rings.length; i++) for (let j = i + 1; j < rings.length; j++){
    let sh = 0; for (const a of rings[i]) if (rings[j].indexOf(a) >= 0) sh++;
    if (sh >= 2){ const x = find(i), y = find(j); if (x !== y) par[x] = y; }
  }
  const grp = new Map();
  const grpN = new Map();          // 组内环数: >1 即稠合/桥连, 不能整分子转(会破坏"共享键竖直")
  for (let i = 0; i < rings.length; i++){
    const k = find(i);
    if (!grp.has(k)){ grp.set(k, new Set()); grpN.set(k, 0); }
    grpN.set(k, grpN.get(k) + 1);
    for (const a of rings[i]) grp.get(k).add(a);
  }
  const extOf = S => { const e = []; for (const a of S) for (const b of adj[a]) if (!S.has(b)) e.push([a, b]); return e; };
  /* "实质挂键" = 挂过去那截不是单原子端基(F/Cl/Br/I/CH3/OH/NH2 都算端基)。
   * ★ 2026-12-08 加: 母核只能按"挂了几根实质键"选, 不能按挂键总数选 —— 否则
   *   2,3,4,5-四氟苯基(1 根连骨架 + 4 根 C–F) 会因为 5>3 被当成"母核", 整张图
   *   被转成"让一根 C–F 竖直"; 实测就有 186 条(2.2%)因此变得更歪。 */
  const compOf = (S, b) => {
    const seen = new Set([b]), st = [b];
    while (st.length){
      const v = st.pop();
      for (const w of adj[v]) if (!seen.has(w) && !S.has(w)){ seen.add(w); st.push(w); }
    }
    return seen.size;
  };
  const heavyCnt = S => { let c = 0; for (const [a, b] of extOf(S)) if (compOf(S, b) >= 2) c++; return c; };
  let core = null, bestHeavy = -1, bestExt = -1, coreK = null;
  for (const k of [...grp.keys()]){
    const S = grp.get(k), e = extOf(S), h = heavyCnt(S);
    if (h > bestHeavy
        || (h === bestHeavy && e.length > bestExt)
        || (h === bestHeavy && e.length === bestExt && core && S.size > core.size)){
      bestHeavy = h; bestExt = e.length; core = S; coreK = k;
    }
  }
  if (!core || !bestExt) return blk;
  /* ★ 旧版这里是 `bestHeavy < 2 ⇒ 不动`, 已放宽到 1 (2026-12-08)。
   *   理由: 斜 60 度是**全库统一**要求, 与"母核挂了几根键"无关。实测残留 96 条(1.8%)
   *   全是 `heavy=1`(一根实链 + 若干 F/Cl/CH3/OH 端基)被打回, eh 卡在 30°。
   *   "转了会把别的部分转歪"这个顾虑现在由下面 scoreAt 里的 nFlat 项处理:
   *   候选评分要数**全部分子孤立六元环**有几张是方正, 母核权重 ×2 —— 转歪别的环会掉分。 */
  if (bestHeavy < 1) return blk;
  /* ★ 只转"孤立单环"母核。稠合母核的方正判据是「共享键竖直」(2026-12-07 定则),
   *   整分子转 30° 会把那条共享键转斜 —— 那是拿一个歪换另一个歪。 */
  if ((grpN.get(coreK) || 1) > 1) return blk;
  /* ★ 只转六元环母核(2026-12-08)。搜索网格是 30° 步长, 与六边形边缘方向 60° 对称严格对齐;
   *   五元环边缘相隔 72°、七元环相隔 51.4°, 按 30° 转过去只会把"平边朝下"转成随机斜角,
   *   越修越歪。宁可不动。 */
  if (core.size !== 6) return blk;
  const ext = extOf(core);
  const sym = i => ((P.atomLines[i] || '').trim().split(/\s+/)[3] || '');
  const isHet = i => /^(N|O|S|P)$/.test(sym(i));
  const compSize = b => compOf(core, b);
  const hetB = ext.filter(([a]) => isHet(a));
  let cand = ext.filter(([a]) => !isHet(a));
  /* 挂键全部来自环上杂原子时(如 2-氨基嘧啶两根 N–C), 仍要挑一根"朝上"的当基准,
   *   否则本函数对这种母核直接放弃, 卡片就停在 RDKit 的平边朝上下(30° 歪)。 */
  if (!cand.length) cand = ext.slice();
  if (!cand.length) return blk;
  let big = cand[0], bigN = -1;
  for (const t of cand){ const s = compSize(t[1]); if (s > bigN){ bigN = s; big = t; } }
  const cx = xy.reduce((s, p) => s + p[0], 0) / nA, cy = xy.reduce((s, p) => s + p[1], 0) / nA;
  /* 环边方向 —— 判"斜 60 度"(平边朝上下)用。
   * ★ 用户 2026-12-08 定的统一口径: **六元环一律画成"斜 60 度"** —— 环边落在
   *   0°/±60°(上下两条水平边, 四条 60° 斜边), 环外挂键落在水平与 ±60°, 全库一致。
   *   另一种"尖顶朝上"(环边 ±30°/90°, 两根挂键竖直)是少数派(实测仅 17%), 不许用。 */
  const edgeDirs = [];
  for (const a of core){
    for (const b of adj[a]){
      if (!core.has(b) || a > b) continue;
      const vx = xy[b][0] - xy[a][0], vy = xy[b][1] - xy[a][1], L = Math.hypot(vx, vy) || 1;
      edgeDirs.push([vx / L, vy / L]);
    }
  }
  /* 屏幕下 = 分子坐标 −y（RDKit 出图时 y 翻向），所以"朝下"取 sin<0、"朝上"取 sin>0 */
  const edgeMax = deg => {           /* 环边离水平轴的最大 |cos|: 1 = 有水平边 = 斜60度 */
    const th = deg * Math.PI / 180, C = Math.cos(th), S = Math.sin(th);
    let m = 0;
    for (const [vx, vy] of edgeDirs){ const r = Math.abs(C * vx - S * vy); if (r > m) m = r; }
    return m;
  };
  /* 每个孤立六元环的自身倾角: 整个分子转 deg 之后, 该环的残余倾角 = 折60(自身倾角+deg)。
   * 用来在 6 个等价候选里挑"顺带把别的环也摆正"的那个 —— 母核权重 ×2。 */
  const gDlt = [];
  for (const k of [...grp.keys()]){
    const S = grp.get(k);
    if (S.size !== 6 || (grpN.get(k) || 1) > 1) continue;
    const ee = [];
    for (const a of S) for (const b of adj[a]){
      if (!S.has(b) || a > b) continue;
      const an = Math.atan2(xy[b][1] - xy[a][1], xy[b][0] - xy[a][0]) * 180 / Math.PI;
      let m = ((an % 60) + 60) % 60; if (m > 30) m -= 60;
      ee.push(m);
    }
    if (!ee.length) continue;
    ee.sort((x, y) => x - y);
    gDlt.push({ d: ee[(ee.length / 2) | 0], w: (grp.get(k) === core) ? 2 : 1 });
  }
  const nFlat = deg => {
    let n = 0;
    for (const g of gDlt){
      let r = ((g.d + deg) % 60 + 60) % 60; if (r > 30) r -= 60;
      if (Math.abs(r) < 1.0) n += g.w;
    }
    return n;
  };
  const scoreAt = deg => {
    const th = deg * Math.PI / 180, C = Math.cos(th), S = Math.sin(th);
    const ang = (a, b) => {
      const vx = xy[b][0] - xy[a][0], vy = xy[b][1] - xy[a][1];
      return Math.atan2(S * vx + C * vy, C * vx - S * vy);
    };
    /* ★★ 主判据 = 环边是否落在水平/±60°, 即"斜 60 度"(用户 2026-12-08 统一要求)。
     *   判据取"有没有一条环边贴着水平轴": 斜60度=有(|cos|=1), 尖顶=没有(最大 |cos|=0.866)。
     *   ★ 别再用 |cos| 当「挂键贴轴」的加分项: 它把横着的挂键也算满分, 等于把判据搅浑。 */
    let s = 0;
    if (edgeMax(deg) > 0.981) s += 3;
    s += 1.2 * nFlat(deg);            /* 其余环也别转歪 */
    for (const [a, b] of hetB) s += 2 * Math.max(0, -Math.sin(ang(a, b)));
    s += 2 * Math.max(0, Math.sin(ang(big[0], big[1])));
    for (const [a, b] of ext){ const sv = Math.sin(ang(a, b)); s += 0.3 * sv * sv; }
    return s;
  };
  /* ★★ 对齐量必须**连续**算, 不能用 30° 网格(2026-12-08 第二次修正)。
   *   RDKit 出图时环不一定落在 30° 网格上: 实测 `CC-q4v2foQs3` 的环边是 18°/78°/138°
   *   (整体斜 18°), `CC-11Szj1MOz` 是 35°/95°/155°(斜 5°)。按 30° 转完还剩 12°/5° 的斜,
   *   用户一眼就看出"那个键不在角平分线上"。所以直接量环边相对水平(折到 ±30°)的中位倾角,
   *   转到它归零 —— 六边形 60° 对称, 剩下的自由度就是 60° 的整数倍。 */
  const e60 = [];
  for (const [vx, vy] of edgeDirs){
    let a = Math.atan2(vy, vx) * 180 / Math.PI;
    let m = ((a % 60) + 60) % 60;
    if (m > 30) m -= 60;
    e60.push(m);
  }
  e60.sort((x, y) => x - y);
  const dlt = e60.length ? e60[(e60.length / 2) | 0] : 0;
  /* |dlt| < 1° ⇒ 已经是斜 60 度, 不动(实测 83% 属此类, 动了只是把取代基换个钟点位置)。 */
  if (!isFinite(dlt) || Math.abs(dlt) < 1.0) return blk;
  const base = scoreAt(0);
  /* ★ 填充率只用来**在同样朝向的候选里挑更饱满的那个**, 不当否决条件(2026-12-08)。
   *   旧版有一道 `pickU < 0.92*fillOf(0) ⇒ 不转` 的守卫, 理由是"转 30° 后 bbox 变大
   *   ⇒ RDKit 缩放变小 ⇒ 键变短 ⇒ 端基净空从 0.52 掉到 0.40"。**该理由不成立**:
   *   闸门全部度量(交叉/键长比/非键最近/标签净空/环内角)都以中位键长归一, 刚体旋转
   *   一个数都不改 —— 解析可证, 四版实测逐 code 一致(1184 回归 + 3600 条 DHP 用例)。
   *   它真实的代价: 分片 458 抽样 40 条里 40% 卡在歪斜上转不动。 */
  const W = _w || 250, H = _h || 195;
  const fillOf = deg => {
    const th = deg * Math.PI / 180, C = Math.cos(th), S = Math.sin(th);
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const [x, y] of xy){
      const dx = x - cx, dy = y - cy;
      const rx = dx * C - dy * S, ry = dx * S + dy * C;
      if (rx < x0) x0 = rx; if (rx > x1) x1 = rx;
      if (ry < y0) y0 = ry; if (ry > y1) y1 = ry;
    }
    const w = Math.max(1e-6, x1 - x0), h = Math.max(1e-6, y1 - y0);
    return Math.min(W / w, H / h);
  };
  /* 6 个等价合格朝向: 转 -dlt 之后每加 60° 仍水平 */
  const cands = [];
  for (let k = 0; k < 6; k++){ let d = (-dlt + 60 * k) % 360; if (d < 0) d += 360; cands.push(d); }
  let best = base;
  for (const d of cands){ const v = scoreAt(d); if (v > best + 1e-6) best = v; }
  /* ★ 这里原来还有一道 `best - base < 0.30 ⇒ 不转`, 已删。它拿"有取代基加分的现状"去比
   *   "虽然对齐但取代基位置差的候选", 于是母核挂得多的卡(2-3 根, 现状能拿 5.8 分)永远赢:
   *   实测残留 96 条(2%)本可对齐却因这道门槛原地不动。对齐是**硬要求**, 不是"有收益才做"。 */
  /* 在"得分够高"的候选里挑**转得最少**的那个, 免得一张只斜 2° 的卡被翻 180° */
  let pick = 0, pickAbs = 1e9, pickU = -1;
  for (const d of cands){
    const s = scoreAt(d);
    if (s < best - 0.35) continue;
    const abs = d > 180 ? 360 - d : d;
    if (abs < pickAbs - 1e-9 || (Math.abs(abs - pickAbs) < 1e-9 && fillOf(d) > pickU)){
      pickAbs = abs; pick = d; pickU = fillOf(d);
    }
  }
  if (!pick) return blk;
  const rotBy = deg => {
    const th = deg * Math.PI / 180, C = Math.cos(th), S = Math.sin(th);
    const q4 = v => Math.round(v * 1e4) / 1e4;
    return xy.map(([x, y]) => {
      const dx = x - cx, dy = y - cy;
      return [q4(dx * C - dy * S + cx), q4(dx * S + dy * C + cy)];
    });
  };
  let bdeg = pick, out = rotBy(bdeg);
  /* ★ 旋转是刚体, 交叉数本该一个不变 —— 但库里有极少数"某原子正好压在某根键的线上"
   *   的退化构型(实测 5/1184, 最近距离 0.0000)。这种构型在旋转 + 4 位小数取整后会被推到
   *   线的另一侧, 凭空多出一个交叉。判据改用"换一个等价朝向", 而不是去动几何。 */
  const bl = _prpBondsOf(P.bondLines, nA);
  if (bl.length){
    const c0 = _prpCrossCount(xy, bl);
    if (_prpCrossCount(out, bl) > c0){
      const alt = cands.slice().sort((p, q) => (p > 180 ? 360-p : p) - (q > 180 ? 360-q : q));
      for (const d of alt){
        if (!d) continue;
        const o = rotBy(d);
        if (_prpCrossCount(o, bl) <= c0){ bdeg = d; out = o; break; }
      }
      if (globalThis.__PRP_DBG) console.log('[prp] orient 退化交叉规避 -> ', bdeg + '°');
    }
  }
  if (globalThis.__PRP_DBG) console.log('[prp] orient core rot', bdeg + '°', (best - base).toFixed(2), 'fill', pickU.toFixed(3));
  return _prpSetXY(blk, out);
}

/* ★★ 2026-12-08 硝基几何归一: 描绘器偶尔给出 O–N–O=91°、平分线偏 35° 的硝基(实测
 *   CC-R302gT0J6 = 91°/145°), 化学上不成立 —— 硝基是 sp2 平面三角, 就该 120°/对称。
 *   闸门对硝基只有两条硬约束(ONO ≥90、平分线 vs C–N 反向 ≥155), 但"刚好压线过"不算修好,
 *   用户看的是图。所以这里直接**重建**: 平分线摆到 C–N 反向、半角 60°(=ONO 120°)、
 *   N–O 键长保留原值(不动键长就不动版面尺度)。
 *   摆不下时按 0/±6/±12/±18/±22° 顺序把整组分平线外偏 —— 偏角优先小的, 兜底才让路,
 *   但一律 ≥158°(闸门 155 留 3° 余量)且 ONO 96~144。
 *   ★ 这里**不管交叉**: 归一化本身可能把邻位双硝基的 O 送进同一片空间, 那是下一步
 *     _prpFixNitroCross 的活(它做对称反向旋转)。所以调用点必须紧跟 fixNitroCross 并整体
 *     回退(见 _prpTidyNitro)。 */
function _prpNormNitro(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 3)) return blk;
  const xy0 = _prpXYOf(P); if (!xy0) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (!bonds.length) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const ds = bonds.map(([a,b]) => Math.hypot(xy0[a][0]-xy0[b][0], xy0[a][1]-xy0[b][1])).sort((p,q)=>p-q);
  const med = ds[(ds.length/2)|0]; if (!(med > 0.2)) return blk;
  const gs = [];
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'N') continue;
    const os = adj[i].filter(j => sym(j) === 'O' && adj[j].length === 1);
    if (os.length !== 2) continue;
    const cs = adj[i].filter(j => sym(j) === 'C');
    if (cs.length !== 1) continue;            // 硝酸酯/硝胺之类不碰
    gs.push({ n: i, os: os, c: cs[0] });
  }
  if (!gs.length) return blk;
  const R2D = 180/Math.PI;
  const geom = (q, g) => {
    const n = q[g.n], o1 = q[g.os[0]], o2 = q[g.os[1]], c = q[g.c];
    let bx = (o1[0]-n[0]) + (o2[0]-n[0]), by = (o1[1]-n[1]) + (o2[1]-n[1]);
    const lb = Math.hypot(bx, by);
    const rx = c[0]-n[0], ry = c[1]-n[1];
    const lr = Math.hypot(rx, ry);
    if (!(lb > 1e-6) || !(lr > 1e-6)) return null;
    const dev = Math.acos(Math.max(-1, Math.min(1, (bx*rx+by*ry)/(lb*lr)))) * R2D;
    const v1x = o1[0]-n[0], v1y = o1[1]-n[1], v2x = o2[0]-n[0], v2y = o2[1]-n[1];
    const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
    if (!(l1 > 1e-6) || !(l2 > 1e-6)) return null;
    const ono = Math.acos(Math.max(-1, Math.min(1, (v1x*v2x+v1y*v2y)/(l1*l2)))) * R2D;
    return { dev: dev, ono: ono };
  };
  /* 归一化只挑「不贴原子、不撞键长红线」的解; 交叉留给 _prpFixNitroCross */
  const okQ = q => {
    if (_prpMinNB(q, bonds, nA) < 0.41) return false;
    const d2 = bonds.map(([a,b]) => Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1])).sort((p,r)=>p-r);
    const m2 = d2[(d2.length/2)|0]; if (!(m2 > 0.2)) return false;
    for (const [a,b] of bonds){
      const r = Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1]) / m2;
      if (r > 2.60 || r < 0.70) return false;
    }
    return true;
  };
  const q4 = v => Math.round(v * 1e4) / 1e4;
  let xy = xy0, changed = 0;
  for (const g of gs){
    const g0 = geom(xy, g);
    if (g0 && g0.dev >= 176 && g0.ono >= 112 && g0.ono <= 128) continue;   // 已是标准构型, 不动
    const n = xy[g.n], c = xy[g.c];
    let ux = n[0]-c[0], uy = n[1]-c[1];
    const lr = Math.hypot(ux, uy); if (!(lr > 1e-6)) continue;
    ux /= lr; uy /= lr;                       // u = C→N 延长方向(平分线该走这里)
    const L1 = Math.hypot(xy[g.os[0]][0]-n[0], xy[g.os[0]][1]-n[1]);
    const L2 = Math.hypot(xy[g.os[1]][0]-n[0], xy[g.os[1]][1]-n[1]);
    if (!(L1 > 1e-6) || !(L2 > 1e-6)) continue;
    let picked = null;
    for (const tilt of [0, 6, -6, 12, -12, 18, -18, 22, -22]){
      if (picked) break;
      for (const half of [60, 57, 63, 54, 66]){
        const th = tilt*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
        const bx = ux*ca - uy*sa, by = ux*sa + uy*ca;
        const px = -by, py = bx;
        const ha = half*Math.PI/180, ch = Math.cos(ha), sh = Math.sin(ha);
        const q = xy.map(p => [p[0], p[1]]);
        q[g.os[0]] = [q4(n[0] + L1*(ch*bx + sh*px)), q4(n[1] + L1*(ch*by + sh*py))];
        q[g.os[1]] = [q4(n[0] + L2*(ch*bx - sh*px)), q4(n[1] + L2*(ch*by - sh*py))];
        const gg = geom(q, g);
        if (!gg || gg.dev < 158 || gg.ono < 96 || gg.ono > 144) continue;
        if (!okQ(q)) continue;
        picked = q; break;
      }
    }
    if (picked){ xy = picked; changed++; }
    else if (globalThis.__PRP_DBG) console.log('[prp] normNitro skip N' + (g.n+1));
  }
  if (!changed) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] normNitro', changed);
  try { return _prpSetXY(blk, xy); } catch(e){ return blk; }
}

/* ★★ 2026-12-08 硝基交叉自愈: 2,6-二硝基苯基(邻位双硝基) + 母核硝基这一族, 方正段的
 *   sp2 归位把每个硝基的平分线都钉在"C–N 反向"上, 邻位那两颗硝基的 O 就伸进同一片空间,
 *   两根 N–O 线段直接相交(实测 511 片 20 条, 原图 0 交叉)。
 *   闸门对"平分线 vs 反向 C–N"只要求 ≥155°(= 允许偏 25°), 这段余量足够把**整颗硝基绕 N
 *   转开**: 两个 O 同步转同一角度 ⇒ O–N–O 仍是 120°(化学构型不变), 只有平分线朝向在容差内
 *   偏一点。这就是"构型正确"和"线段不相交"能同时成立的原因。
 *   ★ 优先**两颗对称反向各转 d/2**: 单颗转 65° 时那一颗的平分线只剩 115°(正压豁免线,
 *     浮点误差就掉出去, 实测 511 片 23 条就这么挂的), 而且一颗正一颗斜看着不对称。
 *     对称反向各转 32.5° ⇒ 两颗都是 147.5°, 余量足、视觉也对称。
 *   验收与 _prpGateQuick 同级: 交叉数必须下降、非键 ≥0.41、该硝基平分线 ≥122°。 */
function _prpFixNitroCross(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 3)) return blk;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (!bonds.length) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const sym = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const nitros = [];
  for (let i = 0; i < nA; i++){
    if (sym(i) !== 'N') continue;
    const os = adj[i].filter(j => sym(j) === 'O' && adj[j].length === 1);
    if (os.length !== 2) continue;
    if (!adj[i].some(j => sym(j) === 'C')) continue;
    nitros.push({ n: i, os });
  }
  if (!nitros.length) return blk;
  const R2D = 180/Math.PI;
  const devOf = (q, nt) => {
    const os = nt.os, cs = adj[nt.n].filter(j => sym(j) === 'C');
    if (!cs.length) return 180;
    const bx = (q[os[0]][0]-q[nt.n][0]) + (q[os[1]][0]-q[nt.n][0]);
    const by = (q[os[0]][1]-q[nt.n][1]) + (q[os[1]][1]-q[nt.n][1]);
    const lb = Math.hypot(bx, by) || 1;
    const rx = q[cs[0]][0]-q[nt.n][0], ry = q[cs[0]][1]-q[nt.n][1];
    const lr = Math.hypot(rx, ry) || 1;
    return Math.acos(Math.max(-1, Math.min(1, (bx*rx+by*ry)/(lb*lr)))) * R2D;
  };
  const rotNitro = (q, nt, deg) => {
    const th = deg*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
    const nx = q[nt.n][0], ny = q[nt.n][1];
    for (const o of nt.os){
      const vx = q[o][0]-nx, vy = q[o][1]-ny;
      q[o] = [nx + ca*vx - sa*vy, ny + sa*vx + ca*vy];
    }
    return q;
  };
  const crossedNitro = q => {
    for (const nt of nitros){
      for (const o of nt.os){
        for (const [a,b] of bonds){
          if (a === nt.n || b === nt.n || a === o || b === o) continue;
          if (_prpSegX(q[o], q[nt.n], q[a], q[b])) return nt;
        }
      }
    }
    return null;
  };
  /* 找"两颗硝基之间"的 N–O 线段交叉对; 找到就走对称反向旋转 */
  const crossedPair = q => {
    for (let x = 0; x < nitros.length; x++) for (let y = x+1; y < nitros.length; y++){
      const A = nitros[x], B = nitros[y];
      for (const oa of A.os) for (const ob of B.os){
        if (_prpSegX(q[oa], q[A.n], q[ob], q[B.n])) return [A, B];
      }
    }
    return null;
  };
  const c0all = _prpCrossCount(xy, bonds);
  let acted = 0;
  for (let pass = 0; pass < 6; pass++){
    const pair = crossedPair(xy);
    const nt = pair ? null : crossedNitro(xy);
    if (!pair && !nt) break;
    const c0 = _prpCrossCount(xy, bonds);
    let best = null;
    /* ① 对称反向: 两颗各转一半。平分线同步掉同样角度 ⇒ 视觉对称。
     *   实测 2,6-二硝基苯基要各转 35° 才解开, 但那时两簇 O 只差 0.02×中位(等于叠在一起),
     *   所以这里用更严的 0.45 净空, 通不过就落到 ②。 */
    if (pair){
      for (let half = 2.5; half <= 11 && !best; half += 2.5){
        for (const sg of [[1,-1], [-1,1]]){
          const q = rotNitro(rotNitro(xy.map(p => [p[0], p[1]]), pair[0], half*sg[0]), pair[1], half*sg[1]);
          if (_prpCrossCount(q, bonds) >= c0) continue;
          if (_prpMinNB(q, bonds, nA) < 0.45) continue;
          if (devOf(q, pair[0]) < 158 || devOf(q, pair[1]) < 158) continue;
          best = q;
          if (globalThis.__PRP_DBG) console.log('[prp] nitroPair N'+(pair[0].n+1)+'/'+(pair[1].n+1)+' ∓'+half+'° cross '+c0+'→'+_prpCrossCount(q,bonds));
          break;
        }
      }
    }
    /* ② 单颗转: 实测 2,6-二硝基苯基最终就是这条 —— N–O 键绕 N 转 61° 才彻底避开邻位那颗,
     *   平分线剩 119°(闸门拥挤线 115 之上留 4°)。上限 70°, 对应平分线 ≥110, 再大就不像硝基了。 */
    if (!best){
      const tgt = nt || pair[0];
      for (let dd = 2; dd <= 22 && !best; dd += 1){
        for (const sgn of [1, -1]){
          const q = rotNitro(xy.map(p => [p[0], p[1]]), tgt, dd*sgn);
          if (_prpCrossCount(q, bonds) >= c0) continue;
          if (_prpMinNB(q, bonds, nA) < 0.41) continue;
          if (devOf(q, tgt) < 158) continue;
          best = q;
          if (globalThis.__PRP_DBG) console.log('[prp] nitroCross N'+(tgt.n+1)+' 转'+(dd*sgn)+'° cross '+c0+'→'+_prpCrossCount(q, bonds));
          break;
        }
      }
    }
    if (!best) break;
    xy = best; acted++;
  }
  if (!acted) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] nitroFix acted', acted, 'cross', c0all, '→', _prpCrossCount(xy, bonds));
  try { return _prpSetXY(blk, xy); } catch(e){ return blk; }
}

/* ★★ 硝基总收口(2026-12-08): 归一化 + 交叉自愈必须**成对**使用并整体验收 ——
 *   归一化可能把邻位双硝基的 O 推进同一片空间, 修交叉又可能把平分线转过余量。
 *   所以: 备份 → 归一化 → 修交叉 → 复算(交叉不得多于原来, 非键 ≥0.41, 硝基平分线 ≥156°),
 *   全过才采用, 否则整体退回备份。绝不"两步各改一半"把分子改坏还留在流水线上。 */
/* ★★ 残留交叉的最后一级修复(2026-12-08 用户三级铁律第②级)—— "挤就优先拉长个别键长"。
 *
 * 用户定则: **角度 > 拉长键 > 允许重叠**。前面所有几何修复跑完后若仍剩交叉, 这里只用
 *   "拉长一根键"疏散: 把该键的一侧子树沿**这根键自身的方向**整体平移。
 *   ⇒ 两端所有键角、环内角、子树内部几何**一度都不变**, 变的只有这一根键的长度,
 *     所以是"用一个键长换一个交叉", 不违反角度优先。
 *
 * 为什么不能靠旋转(实测量据, 别退回去):
 *   CC-cM8MlHKVT / CC-R4hKaDtXZ 的交叉是乙基 C–C 与硝基 N–O 的**横穿**:
 *   绕端点转端基要 ±90°(等于把 109° 掰成 19°), 绕 N 拧硝基 >22°(平分线跌破 156°),
 *   都是拿角度换 ⇒ 按定则不许。而把 C–NO2 拉长到 1.6× 即解干净, 净空 0.65。
 * 也不能靠继续收短: 横穿点落在两段中部时, 缩短只是把交点挪个位置, 交叉照样在。
 *
 * 只在 cross>0 时进入(绝大多数分子零成本); 档位升序找最小代价, 同档优先动原子数最少的子树。
 */
function _prpCrossEscape(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 3)) return blk;
  let xy; try { xy = _prpXYOf(P); } catch(e){ return blk; }
  if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (bonds.length < 3) return blk;
  const c0 = _prpCrossCount(xy, bonds);
  if (c0 === 0) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const ds = bonds.map(([a,b]) => Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1])).sort((p,q) => p-q);
  const med = ds[(ds.length/2)|0] || 1;
  if (!(med > 0.2)) return blk;
  /* ★ 两级档位(2026-12-08 实测定案):
   *   ① 短档 1.15~1.65 —— 常规首选, 是用户"看不出被拉长"的范围。
   *   ② 长档 1.80~2.30 —— **只在短档救不了时**才用, 且必须换来 g1≥0.48 的干净净空。
   *   起因: CC-cM8MlHKVT 一族(邻位乙基顶着硝基)短档要到 1.55 才解交叉, 而那时净空只有 0.39
   *   —— 渲染出来 O⁻ 正好压在乙基的 C–C 键线上, 读起来像"CH₂–O⁻"(**结构读错**, 不是难看);
   *   长档 2.10 则净空 0.55、硝基清清楚楚挂在苯环上。此处**长键可让, 读错不可让**。 */
  const TIERS = [
    { rat: [1.15, 1.25, 1.35, 1.45, 1.55, 1.65], cap: 1.65, gMin: 0 },
    { rat: [1.80, 1.95, 2.10, 2.30], cap: 2.30, gMin: 0.48 }
  ];
  let g0 = 9; try { g0 = _prpLabelGapInfo(P, xy, med, adj, bonds, 0.40).gap; } catch(e){ g0 = 9; }
  /* ★ 环键一律不许当"可平移侧"(2026-12-08 修): 环键 a–b 的 b 侧 = 环的其余部分 + 分子其余部分,
   *   a 侧只剩 a 和它的取代基 —— 平移 a 侧会把 a 的**另一根环键**一起拉长, 六边形被压成
   *   62.7°/177.5° 的菱形(实测 CC-kR00hPasi 的苯环就这么塌的)。交叉只能靠拉环外键解。
   *   原判据是"seen 覆盖全图就跳过", 只在 a 没有任何其它取代基时才成立, 故补此判据。 */
  const ringBondSet = new Set();
  for (const t of [3,4,5,6,7,8]){
    let rs = []; try { rs = _prpFindRings(adj, nA, t); } catch(e){ rs = []; }
    for (const r of rs) for (let k = 0; k < r.length; k++){
      const u = r[k], v = r[(k+1)%r.length]; ringBondSet.add(u < v ? u+'-'+v : v+'-'+u);
    }
  }
  /* 每根键的"可平移侧": 只收能被该键真正切断的一侧; 环键切不断(见上)⇒ 跳过 */
  const items = [];
  for (const [a,b] of bonds){
    if (ringBondSet.has(a < b ? a+'-'+b : b+'-'+a)) continue;
    /* ★ 起点 b 只能由下面的循环 push 一次: 早先写成 side=[b] 再在循环里 push(b),
     *   结果是 b 出现两次 ⇒ 平移时被外推两倍 ⇒ 硝基 N 跑得比 O 远, ONO 从 120° 变 173°
     *   (2026-12-08 实测 CC-nianAhDbu / CC-cM8MlHKVT 就是这么被判"硝基构型"的)。 */
    const seen = new Set([a]); const st = [b]; const side = [];
    while (st.length){ const u = st.pop(); if (seen.has(u)) continue; seen.add(u); side.push(u); for (const v of adj[u]) if (!seen.has(v)) st.push(v); }
    if (seen.size >= nA) continue;
    const other = []; for (let i = 0; i < nA; i++) if (!seen.has(i)) other.push(i);
    const small = side.length <= other.length;
    const mv = small ? side : other, anc = small ? a : b, tip = small ? b : a;
    const L0 = Math.hypot(xy[tip][0]-xy[anc][0], xy[tip][1]-xy[anc][1]);
    if (!(L0 > 0.2)) continue;
    items.push({ a, b, mv, L0, ux: (xy[tip][0]-xy[anc][0])/L0, uy: (xy[tip][1]-xy[anc][1])/L0 });
  }
  if (!items.length) return blk;
  let best = null;
  for (const T of TIERS){
    for (const r of T.rat){
      const hits = [];
      for (const it of items){
        if (!(it.L0 * r / med <= T.cap)) continue;
        const q = xy.map(p => [p[0], p[1]]);
        const d = it.L0 * (r - 1);
        for (const k of it.mv){ q[k][0] += it.ux * d; q[k][1] += it.uy * d; }
        if (_prpCrossCount(q, bonds) >= c0) continue;
        if (_prpMinNB(q, bonds, nA) < 0.40) continue;
        let g1 = 9; try { g1 = _prpLabelGapInfo(P, q, med, adj, bonds, 0.40).gap; } catch(e){ g1 = 9; }
        /* ★ 闸门对净空是硬线 0.40: 拉长若把净空压到 0.40 以下, **宁可留着那处交叉**
         *   (交叉=1 不计不合格, 净空 0.39 会 FAIL) —— 更不能拆成"解了交叉多了个不合格"。 */
        const need = T.gMin > 0 ? T.gMin : Math.min(g0, 0.40);
        if (g1 < need - 1e-9) continue;
        hits.push({ q, n: it.mv.length, a: it.a, b: it.b, g: g1 });
      }
      if (hits.length){ hits.sort((p,q) => p.n - q.n); best = hits[0]; best.r = r; break; }
    }
    if (best) break;
  }
  if (!best) return blk;
  if (globalThis.__PRP_DBG) console.log('[prp] crossEscape 键' + (best.a+1) + '-' + (best.b+1) + ' 拉长×' + best.r + ' 动' + best.n + '原子 cross ' + c0 + '→' + _prpCrossCount(best.q, bonds));
  try { return _prpSetXY(blk, best.q); } catch(e){ return blk; }
}

function _prpTidyNitro(blk){
  if (!blk) return blk;
  let P0; try { P0 = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA0 = P0.nAtoms | 0;
  const b0 = _prpBondsOf(P0.bondLines, nA0);
  const xy0 = _prpXYOf(P0); if (!xy0 || !b0.length) return blk;
  const cross0 = _prpCrossCount(xy0, b0);
  // 有硝基才走这一趟(绝大多数分子直接返回, 不加成本)
  { const sy = i => ((P0.atomLines[i]||'').trim().split(/\s+/)[3] || '');
    const ad = _prpBuildAdj(P0.bondLines, nA0);
    let has = false;
    for (let i = 0; i < nA0 && !has; i++){
      if (sy(i) !== 'N') continue;
      if (ad[i].filter(j => sy(j) === 'O' && ad[j].length === 1).length === 2) has = true;
    }
    if (!has) return blk; }
  let t; try { t = _prpNormNitro(blk); } catch(e){ t = blk; }
  try { t = _prpFixNitroCross(t); } catch(e){}
  let P1, xy1;
  try { P1 = _prpParseV2000(t); xy1 = _prpXYOf(P1); } catch(e){ return blk; }
  if (!xy1) return blk;
  const b1 = _prpBondsOf(P1.bondLines, P1.nAtoms|0);
  if (_prpCrossCount(xy1, b1) > cross0) return blk;
  if (_prpMinNB(xy1, b1, P1.nAtoms|0) < 0.41) return blk;
  /* 终检: 每颗硝基的平分线 —— 拥挤分子(有硝基挤在一起)按 122°, 其余按 156° */
  const sy = i => ((P1.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const ad = _prpBuildAdj(P1.bondLines, P1.nAtoms|0);
  const ds = b1.map(([a,b]) => Math.hypot(xy1[a][0]-xy1[b][0], xy1[a][1]-xy1[b][1])).sort((p,q)=>p-q);
  const med = ds[(ds.length/2)|0] || 1;
  const ns = [];
  for (let i = 0; i < P1.nAtoms; i++){
    if (sy(i) !== 'N') continue;
    const os = ad[i].filter(j => sy(j) === 'O' && ad[j].length === 1);
    if (os.length !== 2) continue;
    const cs = ad[i].filter(j => sy(j) === 'C');
    if (cs.length !== 1) continue;
    ns.push({ n: i, os: os, c: cs[0] });
  }
  if (!ns.length) return t;
  let crowded = false;
  for (let a = 0; a < ns.length && !crowded; a++) for (let b = a+1; b < ns.length; b++){
    const d = Math.hypot(xy1[ns[a].n][0]-xy1[ns[b].n][0], xy1[ns[a].n][1]-xy1[ns[b].n][1]) / med;
    if (d < 3.2){ crowded = true; break; }
  }
  /* ★ 2026-12-08 用户硬规则: **角度一定要对**。拥挤不再是放宽理由 ——
   *   挤就拉长键, 再不行允许重叠, 但平分线必须回到 C–N 反向(≥156°)。 */
  const floor = 156;
  for (const g of ns){
    const bx = (xy1[g.os[0]][0]-xy1[g.n][0]) + (xy1[g.os[1]][0]-xy1[g.n][0]);
    const by = (xy1[g.os[0]][1]-xy1[g.n][1]) + (xy1[g.os[1]][1]-xy1[g.n][1]);
    const lb = Math.hypot(bx, by) || 1;
    const rx = xy1[g.c][0]-xy1[g.n][0], ry = xy1[g.c][1]-xy1[g.n][1];
    const lr = Math.hypot(rx, ry) || 1;
    const dev = Math.acos(Math.max(-1, Math.min(1, (bx*rx+by*ry)/(lb*lr)))) * 180/Math.PI;
    if (dev < floor) return blk;         // 修完还不如原来, 整体退回
  }
  /* ★ 2026-12-11 硝基 O 压到非键合键线的定向救援:
   * 2,2-二取代四氢喹啉这类拥挤骨架, RDKit 原始坐标会把硝基 O 摆到对面芳环 C–C 键线上
   * (实测净空 0.001)。_prpNormNitro 见构型已标准就不再动, _prpLabelGapRescue 的拉伸上限
   * 只有 1.45× 也救不到。按用户定则「角度一定要对 → 挤就拉长键」, 这里只沿 C–NO2 轴
   * 把整颗硝基刚性外推, ONO/平分线一律不变, 逐档验收取最小够用的一档。 */
  {
    const gapNitro = (q, mq) => {
      let w = 99;
      for (const gg of ns) for (const o of gg.os) for (const [a, b] of b1){
        if (a === o || b === o) continue;
        if (ad[o].indexOf(a) >= 0 || ad[o].indexOf(b) >= 0) continue;
        const gp = _prpPtSegDist(q[o], q[a], q[b]) / mq;
        if (gp < w) w = gp;
      }
      return w;
    };
    if (gapNitro(xy1, med) < 0.42){
      const cr0 = _prpCrossCount(xy1, b1);
      let picked = null;
      for (const g of ns){
        if (picked) break;
        const rx = xy1[g.c][0]-xy1[g.n][0], ry = xy1[g.c][1]-xy1[g.n][1];
        const lr = Math.hypot(rx, ry); if (!(lr > 1e-6)) continue;
        const ux = -rx/lr, uy = -ry/lr;            // C → N 延长方向
        const mov = [g.n].concat(g.os);
        for (let k = 0.05; k <= 1.05; k += 0.05){
          const q = xy1.map(p => [p[0], p[1]]);
          for (const a of mov) q[a] = [q[a][0]+ux*med*k, q[a][1]+uy*med*k];
          const dl = b1.map(([a,b]) => Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1])).sort((x,y)=>x-y);
          const m2 = dl[(dl.length/2)|0] || 1; if (!(m2 > 0.2)) continue;
          if (dl[dl.length-1]/m2 > 2.55) continue;
          if (_prpMinNB(q, b1, P1.nAtoms|0) < 0.40) continue;
          if (_prpCrossCount(q, b1) > cr0) continue;
          if (gapNitro(q, m2) >= 0.42){ picked = q; break; }
        }
      }
      if (picked){ try { t = _prpSetXY(t, picked); } catch(e){} }
    }
  }
  return t;
}

/* ★★ 2026-12-08 过长系链收短: RDKit 对 2,6-二硝基苯基这类"邻位双位阻挂基"会**主动**
 *   把系链键画到 3.58×中位(实测 coordgen 与 depictor 两套原始坐标一模一样), 方正段
 *   沿用它再把整图归一, 结果落在 2.60× —— 正好压在闸门 FAIL 线上(511 片实测 2 条)。
 *   但实测把系链收到 2.30× 后: 交叉 0、非键最近反而 0.77(拉开时是贴着的) ⇒ 那段拉长
 *   是描绘器的保守估计, 不是几何必需。**拉长不是唯一的疏散手段, 收短 + 绕系链轴旋转
 *   悬挂基才是**(转开邻位硝基朝向后, 短系链根本不撞)。
 *   做法: 逐根处理 >cap 的非环单键 —— 沿键轴把下游整段平移收短到 cap, 若不通过再叠加
 *   ±15°~±60° 旋转下游重试(旋转围绕系链轴, 保持 S 内部几何不变)。
 *   验收与 _prpGateQuick 同级: 交叉 0 / 非键 ≥0.40 / 键长 ≤2.60 且 ≥0.70。
 *   调用点: _prpFinalSlipRescue 之后(它管平移让位, 这里管收短), _prpSnapCarbonyls 之前。 */
function _prpShortenLongChains(blk, cap){
  if (!blk) return blk;
  const CAP = cap || 2.45;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0; if (!(nA > 3)) return blk;
  let xy = _prpXYOf(P); if (!xy) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  if (!bonds.length) return blk;
  const adj = _prpBuildAdj(P.bondLines, nA);
  const ordMap = new Map();
  for (const ln of P.bondLines){
    const m = (ln||'').match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
    if (m) ordMap.set((+m[1]-1)+'-'+(+m[2]-1), +m[3]);
  }
  const ordOf = (a, b) => ordMap.get(a+'-'+b) || ordMap.get(b+'-'+a) || 1;
  /* 环边: 5/6/7 元环上相邻的一对。环边一律不动(收短就毁环) */
  const ringBond = new Set();
  const ringAtom = new Set();
  for (const t of [5, 6, 7]){
    let rs = []; try { rs = _prpFindRings(adj, nA, t); } catch(e){ rs = []; }
    for (const r of rs) for (let k = 0; k < t; k++){
      const a = r[k], b = r[(k+1)%t];
      ringBond.add(Math.min(a,b)+'-'+Math.max(a,b));
      ringAtom.add(a);
    }
  }
  const medOf = q => {
    const d = bonds.map(([a,b]) => Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1])).sort((x,y)=>x-y);
    return d[(d.length/2)|0] || 1;
  };
  /* ★ 基线交叉数: 邻位双硝基按标准画法必然互相压叠(用户 2026-12-08 允许), 那是已有状态,
   *   不是收短造成的 —— 所以判据改"不得比基线更多", 否则这族一根键都收不动(实测 2.50 原样留着)。 */
  const cross0 = _prpCrossCount(xy, bonds);
  /* ★ 2026-12-08 全量闸门反打: 收短触发线降到 1.30 后, 511 片那批拥挤吖啶二酮被一路收到
   *   键长合规, 却把标签净空从 0.43 挤到 0.33(38 条抽样全挂)。原注释说"每采纳一个候选就
   *   复算 _prpLabelGapInfo、<0.42 弃", 实际代码只有 crowdOf —— 补丁漏了。
   *   这里补回, 但用**相对判据**(多硝基分子基线本就≈0.01, 绝对 0.42 会把所有候选一票否决)。 */
  let gap0 = 9;
  try { gap0 = _prpLabelGapInfo(P, xy, medOf(xy), adj, bonds, 0.40).gap; } catch(e){ gap0 = 9; }
  const evalQ = q => {
    if (_prpCrossCount(q, bonds) > cross0) return null;
    if (_prpMinNB(q, bonds, nA) < 0.40) return null;
    const m = medOf(q); if (!(m > 0.2)) return null;
    let g1 = 9; try { g1 = _prpLabelGapInfo(P, q, m, adj, bonds, 0.40).gap; } catch(e){ g1 = 9; }
    if (g1 < Math.min(gap0, 0.40) - 0.02) return null;
    for (const [a,b] of bonds){
      const r = Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1]) / m;
      if (r > 2.60 || r < 0.70) return null;
    }
    return m;
  };
  /* 0.60×中位内的非键原子对数量 —— "看着挤"的量化代理。收短只许不让它变大。 */
  const crowdOf = q => {
    const m = medOf(q); if (!(m > 0.2)) return 1e9;
    const bonded = new Set();
    for (const [a,b] of bonds) bonded.add(a < b ? a+'-'+b : b+'-'+a);
    let n = 0;
    for (let i = 0; i < nA; i++) for (let j = i+1; j < nA; j++){
      if (bonded.has(i+'-'+j)) continue;
      if (Math.hypot(q[i][0]-q[j][0], q[i][1]-q[j][1]) / m < 0.60) n++;
    }
    return n;
  };
  const sideOf = (from, avoid) => {
    const S = new Set([from]), st = [from];
    while (st.length){
      const v = st.pop();
      for (const w of adj[v]) if (w !== avoid && !S.has(w)){ S.add(w); st.push(w); }
    }
    return S;
  };
  /* ★★ 2026-12-08 第二版(用户第二次截图裁定): 原先只有 >2.45 的键才动, 下限也卡在 1.65,
   *   于是 1.65× 这一档成了"看得出的长键"——用户圈了 2,6-二硝基苯基那族的
   *   C(母核)–C(吲哚) 与 N(吲哚)–CH2, 说"画框的键太长了, 不行"。
   *   1.65× 中位意味着比邻键长 65%(C–C 1.55 Å 画成 2.5 Å), 化学上就不成立。
   *   改法两条:
   *     ① 触发线从 2.45 降到 **1.30** —— 比邻键长三成才值得动;
   *     ② 阶梯从 **1.00** 起(而不是 1.65), 收得动就一直收到位, 收不动再一档档放长。
   *   为什么之前不敢往 1.15 以下: 三条系链同时收到 1.15 整图塌陷。那次塌陷的真正原因是
   *   **只看交叉/非键/键长, 没看标签净空** —— 原子没撞但字压字。现在每采纳一个候选就复算
   *   `_prpLabelGapInfo`, 净空 <0.42 直接弃, 塌陷会被这一条挡住。
   *   ★ 收不动的键不再 `break` 整段(那会让一根死键拖住全分子), 记进 skip 换下一根。 */
  const TRIG = 1.30;
  const FLOOR = +(globalThis.__PRP_SHORTEN_FLOOR || 1.15);   // 临时可调, 定稿后写死
  const LADDER = [FLOOR, 1.25, 1.35, 1.45, 1.55, 1.70, 1.85, 2.05, 2.25, CAP].filter(v => v >= FLOOR);
  const skip = new Set();
  const crowd0 = crowdOf(xy);
  let acted = 0;
  for (let pass = 0; pass < 8; pass++){
    const med = medOf(xy);
    let wi = -1, wR = TRIG;
    for (let i = 0; i < bonds.length; i++){
      if (skip.has(i)) continue;
      const [a,b] = bonds[i];
      if (ordOf(a,b) !== 1) continue;
      if (ringBond.has(Math.min(a,b)+'-'+Math.max(a,b))) continue;
      const r = Math.hypot(xy[a][0]-xy[b][0], xy[a][1]-xy[b][1]) / med;
      if (r > wR){ wR = r; wi = i; }
    }
    if (wi < 0) break;
    const [ea, eb] = bonds[wi];
    let S = sideOf(eb, ea), pa = ea, pb = eb;
    const S2 = sideOf(ea, eb);
    if (S2.size < S.size){ S = S2; pa = eb; pb = ea; }
    if (S.size >= nA - 1){ if (globalThis.__PRP_DBG) console.log('[prp] shorten skip-whole', (ea+1)+'-'+(eb+1)); skip.add(wi); continue; }     // 整分子, 无从下手
    const px = xy[pa][0], py = xy[pa][1];
    let ux = xy[pb][0]-px, uy = xy[pb][1]-py;
    const ul = Math.hypot(ux, uy);
    if (!(ul > 1e-6)){ skip.add(wi); continue; }
    ux /= ul; uy /= ul;
    let best = null, bestR = 0;
    for (const tr of LADDER){
      if (tr >= wR) break;                              // 不比现状短就没有意义
      const tgt = tr * med;
      let found = null;
      /* ★ 2026-12-14: 绕挂接原子 pa 转 ±60° 只在 pa 不是环原子时成立 —— pa 在环里时,
       *   这 60° 改的是"环外键 ↔ 两根环键"的夹角(120/120 → 60/180), 联苯那族截图就是这么坏的。
       *   环上的挂接键改用**绕连键轴镜像**: 保持挂接处角度不变, 只把取代基翻到另一侧腾地方。 */
      const variants = ringAtom.has(pa) ? [[0,false],[0,true]] : [[0,false],[-60,false],[60,false]];
      for (const [deg, mir] of variants){
        const th = deg*Math.PI/180, c0 = Math.cos(th), s0 = Math.sin(th);
        const q = xy.map(p => [p[0], p[1]]);
        if (deg){
          for (const a2 of S){
            const vx = xy[a2][0]-px, vy = xy[a2][1]-py;
            q[a2] = [px + c0*vx - s0*vy, py + s0*vx + c0*vy];
          }
        }
        if (mir){
          const mx = q[pb][0]-px, my = q[pb][1]-py, ml = Math.hypot(mx,my);
          if (ml > 1e-9){
            const hx = mx/ml, hy = my/ml;
            for (const a2 of S){
              const dx = q[a2][0]-px, dy = q[a2][1]-py, t = dx*hx + dy*hy;
              q[a2] = [px - dx + 2*t*hx, py - dy + 2*t*hy];
            }
          }
        }
        /* 沿当前 pa→pb 方向整体平移 S 到目标键长(内部几何不变) */
        let dx = q[pb][0]-px, dy = q[pb][1]-py;
        const dl = Math.hypot(dx, dy) || 1;
        const sh = tgt - dl;
        const nx = dx/dl, ny = dy/dl;
        for (const a2 of S) q[a2] = [q[a2][0] + nx*sh, q[a2][1] + ny*sh];
        if (evalQ(q) === null) continue;
        /* ★ 拥挤对计数不得增加(阈值 0.60×中位键长)。
         *   这里不能用 _prpLabelGapInfo 的绝对值: 多硝基/多羰基分子的基线本身就常是 0.01
         *   (某个 O 离别的键线极近), 拿 0.42 当门槛等于把所有候选一票否决(实测 11-10 全档被拒)。
         *   改成"只许不变坏": 数有多少对非键原子挤在 0.60 以内, 超过基线就弃。 */
        if (crowdOf(q) > crowd0) continue;
        found = q; break;
      }
      if (found){ best = found; bestR = tr; break; }
    }
    if (!best){ if (globalThis.__PRP_DBG) console.log('[prp] shorten fail', (pa+1)+'-'+(pb+1), wR.toFixed(2), 'S'+S.size); skip.add(wi); continue; }   // 这根收不动, 换下一根
    xy = best; acted++;
    if (globalThis.__PRP_DBG) console.log('[prp] shortenChain', (pa+1)+'-'+(pb+1),
      wR.toFixed(2) + '→' + bestR.toFixed(2), 'S' + S.size);
  }
  if (!acted) return blk;
  try { return _prpSetXY(blk, xy); } catch(e){ return blk; }
}

function _prpSquareRings(blk){
  if (!blk) return blk;
  let P; try { P = _prpParseV2000(blk); } catch(e){ return blk; }
  const nA = P.nAtoms | 0;
  if (!(nA > 6)) return blk;
  const xy0 = _prpXYOf(P); if (!xy0) return blk;
  const bonds = _prpBondsOf(P.bondLines, nA);
  const adj = _prpBuildAdj(P.bondLines, nA);
  /* ★★ 2026-12-07g 硝基氮的端基键不得参与「外键角度网格归位」。
   *   实测(香豆素路线D 610,236 条全交叉, 缺陷 1,065 条): 该步把 N–O 单键从 -59° 吸附到网格
   *   -90°, 而另一个 O 在 -30° ⇒ O–N–O 塌成 60.0°(正常 120.0°); 另有 89.0° 一批同因。
   *   N 是 sp2, 两个 N–O 的相对方位由杂化决定, 不是排版可调参数 ——
   *   网格归位只该动"能自由旋转"的键。这类变形键长仍 1.00、无交叉、无过近,
   *   旧五条判据(交叉/键长/非键/净空/环角)一条都不会响, 全靠 2026-12-07 新加的端基构型判据才抓到。 */
  const symAt = i => ((P.atomLines[i]||'').trim().split(/\s+/)[3] || '');
  const nitroN = new Set();
  for (let a = 0; a < nA; a++){
    if (symAt(a) !== 'N') continue;
    const to = adj[a].filter(j => symAt(j) === 'O' && adj[j].length === 1);
    if (to.length >= 2) nitroN.add(a);
  }
  const medOf = pts => {
    const d = bonds.map(([a,b]) => Math.hypot(pts[a][0]-pts[b][0], pts[a][1]-pts[b][1])).sort((x,y)=>x-y);
    return d[(d.length/2)|0] || 1;
  };

  /* ---- 环收集(去重): 5/6/7 元环全部纳入, 稠合与悬挂都按 6 元处理 ---- */
  const rSeen = new Set(), rings = [];
  for (const t of [5, 6, 7]){
    let rs = []; try { rs = _prpFindRings(adj, nA, t); } catch(e){ rs = []; }
    for (const r of rs){
      const k = [...r].sort((a,b)=>a-b).join(',');
      if (rSeen.has(k)) continue;
      rSeen.add(k); rings.push({ ring: r.slice(), size: t });
    }
  }
  if (!rings.length) return blk;

  const inRing = new Set();
  rings.forEach(R => R.ring.forEach(a => inRing.add(a)));
  /* 环原子上的环外键, 目标方向 = 环内两键的**角平分线外侧**(2D 化学绘制约定)。
   *   ★ 不能用"最近 60° 网格"(2026-12-07 实测 DGB000019 踩坑): RDKit depictor 对多取代苯
   *     把外键画偏 5~20°, 于是联苯内环上相邻两根外键(C28→母核、C33→外环)夹角成了 70° 而非 60°,
   *     一根归到网格另一根必偏 10° —— 无论转多少次都只能二选一。
   *     正六边形邻位两外键的夹角**必然**是 60°, 所以按角平分线放, 两根能同时落在网格上。 */
  /* 一侧可达集: 从 from 出发、不经 blocked 能走到的全部原子。
   *   ★ 旋转方向必须永远转"较小的那一侧"(2026-12-07 实测 DGB000023 踩坑):
   *     苯氧基的 O-C(芳基) 键若把"母核+内环"那一侧当子树来转, 整图会被拧 5°,
   *     环相位从 30 掉到 25 —— 一张图就废了。按大小选侧是唯一稳妥的判据。 */
  const reachSet = (from, blocked) => {
    const S = new Set([from]); const st = [from];
    while (st.length){
      const v = st.pop();
      for (const w of adj[v]){ if (w === blocked || S.has(w)) continue; S.add(w); st.push(w); }
    }
    return S;
  };
  const elemOf = (i) => {
    try { const f = P.atomLines[i].trim().split(/\s+/); return (f[3] || 'C').replace(/[^A-Za-z]/g, '') || 'C'; }
    catch(e){ return 'C'; }
  };
  const extTgt = (q, a) => {
    /* ★ 只认"与 a 同属一个环"的邻居(2026-12-07 实测 BZT030025): 吲哚 27C 的三个邻居
     *   (26C 母核 / 28C / 36C) 全都在环内 ⇒ 旧判据数出 3 个"环内邻居" ⇒ 直接返回 null ⇒
     *   那根偏 35°(90.8/161.2)的环外键永远没人管, 用户圈出来就是这个折角。
     *   环外键的角平分线只由**本环**的两条边定, 跨环邻居必须排除。 */
    const own = rings.find(R => R.ring.includes(a));
    const rn = adj[a].filter(w => own ? own.ring.includes(w) : inRing.has(w));
    if (rn.length === 2){
      const u1 = [q[rn[0]][0]-q[a][0], q[rn[0]][1]-q[a][1]];
      const u2 = [q[rn[1]][0]-q[a][0], q[rn[1]][1]-q[a][1]];
      const l1 = Math.hypot(u1[0],u1[1])||1, l2 = Math.hypot(u2[0],u2[1])||1;
      const bx = -(u1[0]/l1 + u2[0]/l2), by = -(u1[1]/l1 + u2[1]/l2);
      if (Math.hypot(bx,by) > 1e-6) return Math.atan2(by,bx)*180/Math.PI;
    }
    return null;
  };

  /* 键级表(V2000 第 3 列): 只有单键可自由旋转, 双键/芳香键不动 */
  const bOrder = new Map();
  for (const b of P.bondLines){
    const m = b.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/); if (!m) continue;
    const x = +m[1]-1, y = +m[2]-1, o = +m[3];
    bOrder.set(x+','+y, o); bOrder.set(y+','+x, o);
  }

  /* 环相位(度, 取 [0,60) 平均): 六边形 6 条键方向 mod 60 应相等,
   *   phase≈0  → 网格 0/60/120(有对边水平, "平躺")
   *   phase≈30 → 网格 30/90/150(有对边竖直, "竖立") */
  const phaseOf = (q, r) => {
    let s = 0;
    for (let i = 0; i < r.length; i++){
      const a = r[i], b = r[(i+1)%r.length];
      const ang = Math.atan2(q[b][1]-q[a][1], q[b][0]-q[a][0]) * 180/Math.PI;
      s += ((ang % 60) + 60) % 60;
    }
    return s / r.length;
  };
  const centroidOf = q => { let x = 0, y = 0; for (const p of q){ x += p[0]; y += p[1]; } return [x/q.length, y/q.length]; };
  /* 链上杂原子键角归位函数: 定义在更深的作用域里, 用这个函数级变量把它提出来,
   *   以便"收口/收短"之后再补跑一次(那两段按净空外推, 会把 O/N/S 又推离 120°)。 */
  let _fixChain120 = null;
  /* 四配位中心(P/S)集合: 在 runJobs 之前填充, 终段 tidyTetraX 还要用 ⇒ 提到函数级 */
  let tetraX = new Set();
  const rotAll = (q, deg, c) => {
    const th = deg * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
    return q.map(p => { const ux = p[0]-c[0], uy = p[1]-c[1];
      return [c[0] + ca*ux - sa*uy, c[1] + sa*ux + ca*uy]; });
  };
  /* 相位差归到 (-30, 30]: 因为网格周期 60, 超过 30 就该往另一边转 */
  const wrap30 = d => { d = ((d % 60) + 60) % 60; return d > 30 ? d - 60 : d; };

  let pts = xy0.map(p => [p[0], p[1]]);
  let changed = false;

  /* ---- 环-环之间是否共享原子 / 单键相连 ----
   *   ★ 环内边必须排除(2026-12-07 血案): 苯并噻唑并嘧啶里, 5 元环的边 17-18 两端分属
   *    两个 6 元环 —— 若按"两环间有相邻原子对"认成环-环连键, D1 就会绕 18 把这根
   *    **5 元环自己的边**转 12°, 直接把刚重建好的稠合结拧歪 6°, 而且只歪一边,
   *    收尾整图回转按平均偏差转回来 ⇒ 两环一正一负, 永远回不到网格。
   *    判据: 一根键属于某个环的边 ⇒ 它不是"桥键", 不许拿来做公转/自转。 */
  const ringEdge = new Set();
  for (const R of rings){
    for (let i = 0; i < R.ring.length; i++){
      const a = R.ring[i], b = R.ring[(i+1)%R.ring.length];
      ringEdge.add(Math.min(a,b)+','+Math.max(a,b));
    }
  }
  const fusePairs = [], linkPairs = [];
  for (let i = 0; i < rings.length; i++) for (let j = i+1; j < rings.length; j++){
    const sh = rings[i].ring.filter(a => rings[j].ring.includes(a));
    if (sh.length >= 2){ fusePairs.push({ i, j, sh }); continue; }
    const ks = [];
    for (const a of rings[i].ring) for (const b of rings[j].ring)
      if (adj[a].includes(b) && !ringEdge.has(Math.min(a,b)+','+Math.max(a,b))) ks.push([a, b]);
    if (ks.length === 1) linkPairs.push({ i, j, a: ks[0][0], b: ks[0][1],
      order: bOrder.get(ks[0][0]+','+ks[0][1]) || 1 });
  }

  /* 稠合体系里的环(与任何环共享 ≥2 原子): 由 _prpRebuildFused 统一按网格摆好,
   *   B/D1 一律不许再转它们 —— 绕一个共用原子转另一半会把稠合结拧歪(实测 ±3° 互相抵消,
   *   收尾整图回转按平均偏差转, 永远回不到网格)。 */
  const ringFused = new Set();
  for (const F of fusePairs){
    /* 只有"含五元环"的稠合体系才由 _prpRebuildFused 统一摆位、不许 B/D1 再转;
     *   纯 6-6 稠合(二氢吡啶并二酮、萘、喹啉)本来就没有几何病, B/D1 的旋转是有用的 ——
     *   一刀切会把 023/024 的净空从 0.55 压到 0.52。 */
    if (rings[F.i].size === 5 || rings[F.j].size === 5){ ringFused.add(F.i); ringFused.add(F.j); }
  }

  /* 主稠合体系 = 共享原子最多的环对 */
  let fuse = null;
  for (const F of fusePairs) if (!fuse || F.sh.length > fuse.sh.length) fuse = F;

  /* TARGET 相位: 稠合体系要求共享键竖直 ⇒ 90° 必然落在网格 30/90/150 ⇒ 相位 30;
   *   无稠合(独立单环/多环各自悬挂) 时无需竖直约束, 沿用"对边水平"相位 0。 */
  const TARGET = fuse ? 30 : 0;

  /* ===== 环图 BFS(先算好, 供 A/D1/B 共用): 父先子后, 转父环时子环随动 ===== */
  const ringAdj = rings.map(() => []);
  for (const L of linkPairs){
    ringAdj[L.i].push({ to: L.j, L }); ringAdj[L.j].push({ to: L.i, L });
  }
  let roots;
  if (fuse) roots = [fuse.i, fuse.j];
  else { let best = 0; for (let i = 1; i < rings.length; i++) if (ringAdj[i].length > ringAdj[best].length) best = i; roots = [best]; }
  const parentOf = new Array(rings.length).fill(-1);
  const order = [], visR = new Set(roots), q1 = roots.slice();
  while (q1.length){
    const u = q1.shift();
    for (const e of ringAdj[u]){
      if (visR.has(e.to)) continue;
      visR.add(e.to); parentOf[e.to] = u; order.push(e.to); q1.push(e.to);
    }
  }

  /* ===== 稠合 5-6 体系按理想多边形重建(RDKit 原始坐标本身就不规则, 旋转救不回来) ===== */
  try {
    const rb = _prpRebuildFused(pts, rings, adj, inRing);
    if (rb && rb.changed){ changed = true; if (globalThis.__PRP_DBG) console.log('[sq] 稠环重建 原子', rb.moved); }
  } catch(e){ if (globalThis.__PRP_DBG) console.log('[sq] 稠环重建失败', e.message); }
  /* ================= A. 整图旋正 ================= */
  if (fuse){
    const [a, b] = fuse.sh;
    const beta = Math.atan2(pts[b][1]-pts[a][1], pts[b][0]-pts[a][0]) * 180/Math.PI;
    /* 共享键的 180° 周期内只有 90/270 是竖直, 故按 180 取最小旋转量 */
    let delta = ((90 - beta) % 180 + 270) % 180 - 90;
    if (Math.abs(delta) > 0.05){
      pts = rotAll(pts, delta, centroidOf(pts)); changed = true;
      if (globalThis.__PRP_DBG) console.log('[sq] A delta', delta.toFixed(1), 'share β', beta.toFixed(1));
    }
  } else {
    let core = null;
    for (const R of rings) if (R.size === 6 && (!core || R.ring.length > core.ring.length)) core = R;
    if (core){
      const d = wrap30(phaseOf(pts, core.ring));
      if (Math.abs(d) > 0.05){ pts = rotAll(pts, -d, centroidOf(pts)); changed = true; }
    }
  }

  /* 旋正后再核一次: 主环相位必须 ≈TARGET, 否则说明该分子环本身不是正六边形(键角畸形), 交给后续闸门 */
  if (globalThis.__PRP_DBG){
    const chk = fuse ? rings[fuse.i] : null;
    if (chk) console.log('[sq] A 后主环相位', phaseOf(pts, chk.ring).toFixed(1), '(目标', TARGET + ')');
  }


  /* ================= 评分(与候选排序铁律一致) ================= */
  const evalPts = q => {
    const med = medOf(q);
    let cross = 0;
    try { cross = _prpCrossCount(q, bonds); } catch(e){ cross = 0; }
    let nb = 9, ab = 9, rmax = 0;
    for (let i = 0; i < nA; i++){
      for (let j = i+1; j < nA; j++){
        if (adj[i].includes(j)) continue;
        const d = Math.hypot(q[i][0]-q[j][0], q[i][1]-q[j][1]);
        if (d < nb) nb = d;
      }
    }
    for (let i = 0; i < nA; i++){
      for (const [a,b] of bonds){
        if (i === a || i === b || adj[i].includes(a) || adj[i].includes(b)) continue;
        const d = _prpPtSegDist(q[i], q[a], q[b]);
        if (d < ab) ab = d;
      }
    }
    for (const [a,b] of bonds){
      const d = Math.hypot(q[a][0]-q[b][0], q[a][1]-q[b][1]) / med;
      if (d > rmax) rmax = d;
    }
    let gap = 0;
    try { gap = _prpLabelGapInfo(P, q, med, adj, bonds).gap; } catch(e){ gap = 0; }
    /* 环内角不逐候选重算: 本段所有变换都是刚性运动, 环内角恒定不变 */
    /* ★ 必须归一化(2026-12-07 实测): nb/ab 上面是按原始坐标(deposit 单位)量的, 而审计
     *   判据(0.40/0.45)是**除以中位键长**的口径。R 基团的 molblock 键长 ≈1.5, 直接拿绝对
     *   距离比 0.45 等于把闸门放宽 1.5 倍 —— TRZA062251 的 nb 0.33(归一化)就这样溜了过去。 */
    const nbN = nb / med, abN = ab / med;
    return [cross, nbN < 0.40 ? 1 : 0, abN < 0.45 ? 1 : 0,
            gap < LABEL_GAP_MIN ? 1 : 0, rmax > 2.59 ? 1 : 0,
            -(Math.min(abN, 1.6) + Math.min(gap, 1.2)), rmax];
  };
  const betterK = (x, y) => {
    for (let i = 0; i < x.length; i++){
      if (x[i] < y[i] - 1e-9) return true;
      if (x[i] > y[i] + 1e-9) return false;
    }
    return false;
  };
  const hardOK = k => k[0] === 0 && !k[1] && !k[2];
  const allOK  = k => k[0] === 0 && !k[1] && !k[2] && !k[3] && !k[4];


  /* ★ 两轮(B 定相位 → D1 归位环-环连键 → B 再修相位):
   *   D1 绕父环原子公转, 会把子环整体带偏 10°(相位 30→40); 但只要**绕子环自己的 ipso 自转**,
   *   相位能转回 30 而连键方向一个数都不变(自转不移动 ipso)。两件事可以兼得, 但有先后依赖:
   *   修 R3 相位会移动 R3 上的另一根外键(C33) ⇒ 必须交替多轮收敛, 直到 B 与 D1 都不再改动。
   *   DGB000019 实测: 3 轮后 5 个环相位全 30°、三根连键全落在角平分线。 */
  for (let pass = 0; pass < 3; pass++){
  for (const child of order){
    const par = parentOf[child];
    if (par < 0) continue;
    if (ringFused.has(child)) continue;           // 稠合环由重建统一摆, 不许再转
    /* ★ 2026-12-14: 本段的 6 个等价解按 60° 网格转, 只对六元环成立。五元/七元环的旋转
     *   对称是 72°/51.4°, 按 60° 转会把 ipso 端外键角压成 72/180(溴呋喃/溴噻吩截图)。
     *   非六元环端一律不转 —— 角度优先于相位方正。 */
    if (rings[child].size !== 6) continue;
    const e = ringAdj[child].find(x => x.to === par);
    if (!e || e.L.order !== 1) continue;          // 双键连出去的环(少见)不转
    const ipso  = (e.L.i === child) ? e.L.a : e.L.b;   // 子环上的连接原子
    const pAtom = (e.L.i === child) ? e.L.b : e.L.a;   // 父环上的连接原子

    /* 子树 = 从 ipso 出发、不经 pAtom 可达的全部原子(环 + 其取代基 + 下游环) */
    const S = new Set([ipso]); const st = [ipso];
    while (st.length){
      const v = st.pop();
      for (const w of adj[v]){ if (w === pAtom || S.has(w)) continue; S.add(w); st.push(w); }
    }
    if (S.size > 90) continue;                     // 超大子树不折腾

    const px = pts[ipso][0], py = pts[ipso][1];
    const base = TARGET - phaseOf(pts, rings[child].ring);   // 使其相位 → TARGET
    const bc0 = evalPts(pts);
    /* 已方正且无硬伤 ⇒ 保留原取向(不为了"更好"而翻动已合格的图) */
    if (Math.abs(wrap30(base)) <= 1.5 && hardOK(bc0)) continue;

    /* 母核(子树以外的原子)重心: 用于"展开度"判据 */
    let coreCx = 0, coreCy = 0, coreN = 0;
    for (let i = 0; i < pts.length; i++){
      if (S.has(i)) continue;
      coreCx += pts[i][0]; coreCy += pts[i][1]; coreN++;
    }
    if (coreN) { coreCx /= coreN; coreCy /= coreN; }

    /* 6 个等价解: base + 60k 全落在同一网格, 只是取代基朝向不同。
     *   ★ 方正**优先于**拥挤(用户定则"确保骨架方正的前提下, 拉长键使结构舒展"):
     *     这里必须无条件采纳 6 个解中评分最好的一个 —— 若仍按 "评分变好才采纳",
     *     方正度不在 evalPts 里 ⇒ 转角一律被判负 ⇒ 环相位随机残留(2026-12-07 实测 R3 停在 10°)。
     *     转完若不合格, 由下面的 C 段纯外推(拉长连键)兜底。 */
    const cand = [];
    for (let k = 0; k < 6; k++){
      const th = (base + 60*k) * Math.PI/180;
      const ca = Math.cos(th), sa = Math.sin(th);
      const q = pts.map(p => [p[0], p[1]]);
      for (const a of S){
        const ux = pts[a][0]-px, uy = pts[a][1]-py;
        q[a] = [px + ca*ux - sa*uy, py + sa*ux + ca*uy];
      }
      const r = evalPts(q);
      /* ★ 展开度(2026-12-07 用户红框): 6 个等价解在方正度上完全并列, 但朝向差 60° 就决定
       *   取代环是"朝外舒展"还是"折回压向母核"。加一项"子树重心离母核重心越远越好",
       *   让联苯/苯氧基/甲酯一律向外张, 而不是叠在母核身上。 */
      /* 环心必须落在连键轴线上(否则联苯会"折"一个角, 实测 019 折 19°)。 */
      const cR = rings[child].ring;
      let cx2 = 0, cy2 = 0;
      for (const a of cR){ cx2 += q[a][0]; cy2 += q[a][1]; }
      cx2 /= cR.length; cy2 /= cR.length;
      const aC = Math.atan2(cy2 - q[ipso][1], cx2 - q[ipso][0]) * 180/Math.PI;
      const aL = Math.atan2(q[ipso][1]-q[pAtom][1], q[ipso][0]-q[pAtom][0]) * 180/Math.PI;
      const dA = Math.abs(((aC - aL) % 360 + 540) % 360 - 180);
      r.push(-dA);
      if (coreN){
        let sx2 = 0, sy2 = 0;
        for (const a of S){ sx2 += q[a][0]; sy2 += q[a][1]; }
        r.push(-Math.hypot(sx2/S.size - coreCx, sy2/S.size - coreCy));
      } else r.push(0);
      cand.push({ q, r, dA });
    }
    /* ★ 先按"环心落在连键轴上"筛(≤6°), 再在其中比拥挤/展开度。
     *   否则拥挤项会抢先分出胜负, 联苯外环就一直折 19°(019 实测)。 */
    const nearC = cand.filter(c => c.dA <= 6);
    const pool = nearC.length ? nearC : cand;
    let bc = null, bx = null;
    for (const c of pool){ if (!bc || betterK(c.r, bc)){ bc = c.r; bx = c.q; } }
    if (bx){ pts = bx; changed = true; }

    /* C. 6 个解都不合格 ⇒ 沿连键轴纯外推(拉长系链键), 继续保持方正。
     *   ★ 只对"环-链"外推, **禁止拉长环-环连键**(2026-12-07 用户红框指出):
     *     母核→4-芳基 是主体骨架的一部分, 拉到 2.0×中位键长会变成"一根长线吊着苯环",
     *     019 从 1.10× 被我拉到 2.00×、023/024 从 1.69× 到 2.00×, 视觉上比歪更难看。
     *     环-环之间只靠旋转取向解决, 挤就让它挤, 交给闸门报出来。 */
    const ringRingLink = inRing.has(ipso) && inRing.has(pAtom);
    /* 环-环连键的"拉长"统一交给 D1 的按需外推(见下), 这里只处理链键, 免得两处叠加。 */
    if (!allOK(bc) && !ringRingLink){
      const ks = [0.3, 0.6, 0.9];
      const dx = pts[ipso][0]-pts[pAtom][0], dy = pts[ipso][1]-pts[pAtom][1];
      const dl = Math.hypot(dx, dy) || 1;
      const medNow = medOf(pts);
      const curL = dl / medNow;                       // 当前连键长度(以中位键为单位)
      const maxL = 2.55;                              // 链键可到 2.5×
      for (const kk of ks){
        /* ★ 按"目标长度"而不是"累加"外推(2026-12-07): 逐轮累加会把 27-28 推到 1.85/2.40×,
         *   正是用户红框里"一根长线吊着苯环"的样子。到封顶就停止。 */
        const want = Math.min(curL + kk, maxL);
        if (want <= curL + 1e-6) continue;
        const sh = (want - curL) * medNow;
        const ox = (dx/dl)*sh, oy = (dy/dl)*sh;
        const q = pts.map(p => [p[0], p[1]]);
        for (const a of S) q[a] = [pts[a][0]+ox, pts[a][1]+oy];
        const r = evalPts(q);
        { const cR = rings[child].ring; let cx2 = 0, cy2 = 0;
          for (const a of cR){ cx2 += q[a][0]; cy2 += q[a][1]; }
          cx2 /= cR.length; cy2 /= cR.length;
          const aC = Math.atan2(cy2 - q[ipso][1], cx2 - q[ipso][0]) * 180/Math.PI;
          const aL = Math.atan2(q[ipso][1]-q[pAtom][1], q[ipso][0]-q[pAtom][0]) * 180/Math.PI;
          r.push(-Math.abs(((aC - aL) % 360 + 540) % 360 - 180)); }
        if (coreN){
          let sx2 = 0, sy2 = 0;
          for (const a of S){ sx2 += q[a][0]; sy2 += q[a][1]; }
          r.push(-Math.hypot(sx2/S.size - coreCx, sy2/S.size - coreCy));
        } else r.push(0);
        if (betterK(r, bc)){ bc = r; bx = q; changed = true; pts = q; }
      }
    }
  }


  /* ============ D1. 环-环连键归位到角平分线(pass 0 的 B 之后) ============
   *   绕 ipso 自转永远改不了连键方向(键 a-b 的方向只由 a、b 两点决定), 要归位连键只能
   *   绕**父环端** pAtom 公转整棵子环系 —— 该公转让子环相位偏移 10°, 由第二轮 B 修回。
   */
  for (const L of linkPairs){
    if (L.order !== 1) continue;
    /* ★ 只在"两环确实同属一个稠合体系(共享原子)"时才禁用(2026-12-07 实测 BZT030025):
     *   母核与吲哚是两个**独立稠合体系**, 它们之间的连键(26C–27C)转过去并不动任一体系内部
     *   几何, 却被旧条件一并禁掉 ⇒ 那根键两端各偏 23°/35°(96.8-143.2 / 90.8-161.2),
     *   用户直接圈出来。连键不共享原子, 用这个判据区分。 */
    if (ringFused.has(L.i) && ringFused.has(L.j) &&
        rings[L.i].ring.some(a => rings[L.j].ring.includes(a))) continue;
    /* 取"较小的那一侧"作为被公转的子树, 另一端为支点 */
    const SA = reachSet(L.a, L.b), SB = reachSet(L.b, L.a);
    let pAtom, ipso, S;
    if (SB.size <= SA.size){ pAtom = L.a; ipso = L.b; S = SB; }
    else { pAtom = L.b; ipso = L.a; S = SA; }
    const sx = pts[pAtom][0], sy = pts[pAtom][1];
    const ang = Math.atan2(pts[ipso][1]-sy, pts[ipso][0]-sx) * 180/Math.PI;
    let tgt = extTgt(pts, pAtom);
    if (tgt === null) tgt = Math.round((ang - TARGET)/60)*60 + TARGET;
    let d = tgt - ang;
    if (d > 180) d -= 360; else if (d < -180) d += 360;
    /* ★ 子树里若含"稠合六元环", 公转角必须落在 30° 的整数倍上(2026-12-07 全库实测):
     *   任意角的公转会把那个环整体带离 30° 网格 ⇒ 相位判据直接崩(旧注释指望"第二轮 B 修回",
     *   实测修不回, 全库 PH 2.28%→3.98% 就是这笔账)。环端归位交给 D1c 的自转去做。
     *   ★ 保留理论: 纯碳六元环的方正与连键角平分线在 30° 网格上本就有 30° 的离散,
     *     任意角公转只是把误差从"键"挪到"环"。 */
    let _hasCore6 = false;
    for (const R of rings){
      if (R.size !== 6 || !R.ring.some(x => S.has(x))) continue;
      if (rings.some(o => o !== R && o.ring.filter(x => R.ring.includes(x)).length >= 2)){ _hasCore6 = true; break; }
    }
    if (_hasCore6) d = Math.round(d/30)*30;
    if (Math.abs(d) < 0.6) continue;                        // 已归位
    if (S.size > 90) continue;
    /* ★ 原来这里硬卡"转角 > 45° 就不动"(2026-12-07 实测代价太大): 环-环连键偏 18°
     *   的相当普遍(IMDA/TRZA 整库 39/40 都是同一根键 138/102), 卡死后就永远歪着。
     *   改成"转了之后按硬指标验收, 变差才回滚" —— 转角大小本身不是风险, 撞车才是。 */
    const th = d * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
    const q = pts.map(p => [p[0], p[1]]);
    for (const a of S){
      const ux = pts[a][0]-sx, uy = pts[a][1]-sy;
      q[a] = [sx + ca*ux - sa*uy, sy + sa*ux + ca*uy];
    }
    { const k0 = evalPts(pts), k1 = evalPts(q);
      if (k1[0] > k0[0] || (k1[1] && !k0[1]) || (k1[2] && !k0[2]) || (k1[3] && !k0[3])) continue; }
    pts = q; changed = true;

    /* ★ 按需拉长(用户 2026-12-07: "你把连接二氢吡啶母环那根键拉长不就可以了"):
     *   母核 C=O 与上方邻位芳基的取代基抢同一块空间时, 旋转无解, 只能把芳基整体推开。
     *   判据 = 子环系与母核之间**涉及杂原子**的最近距离 ≥ 0.95×中位键长:
     *   纯碳-碳贴近是联苯的正常形态, 不该为它拉长(否则会拉成"一根长线吊着苯环")。
     *   档位 1.25/1.45/1.65/1.85: 再长就该换手段了。真需要更长(020 的邻位甲酯两侧都撞)
     *   由 D2 的 sp2 归位按需触发 —— 那里有实测的 ab/gap, 拉到站得正就停。 */
    {
      const med0 = medOf(pts);
      const outer = [];
      for (let i = 0; i < pts.length; i++) if (!S.has(i)) outer.push(i);
      let curL = Math.hypot(pts[ipso][0]-pts[pAtom][0], pts[ipso][1]-pts[pAtom][1]) / med0;
      for (const target of [1.25, 1.45, 1.65, 1.85]){
        if (target <= curL + 0.02) continue;
        let md = 9;
        for (const ii of S){
          const hi = elemOf(ii) !== 'C';
          for (const jj of outer){
            if ((ii === ipso && jj === pAtom) || (ii === pAtom && jj === ipso)) continue;
            if (!hi && elemOf(jj) === 'C') continue;
            const dd = Math.hypot(pts[ii][0]-pts[jj][0], pts[ii][1]-pts[jj][1]) / med0;
            if (dd < md) md = dd;
          }
        }
        if (md >= 0.95) break;
        const sh = (target - curL) * med0;
        const dx = pts[ipso][0]-pts[pAtom][0], dy = pts[ipso][1]-pts[pAtom][1];
        const dl = Math.hypot(dx, dy) || 1;
        for (const a of S){ pts[a] = [pts[a][0] + dx/dl*sh, pts[a][1] + dy/dl*sh]; }
        curL = target; changed = true;
      }
    }
    if (globalThis.__PRP_DBG) console.log('[sq] D1', (pAtom+1)+'-'+(ipso+1), ang.toFixed(1), '→', (ang+d).toFixed(1));
    /* ★ 补 e 端(2026-12-07 实测 BZT030025): 环-环连键两端各是一个独立自由度, D1 只把
     *   支点 s 端转到角平分线, 另一端(e, 吲哚 27C)仍偏 35°(90.8/161.2) —— 画面上就是
     *   "一根键斜插进五元环", 用户直接圈出来。这里绕 s 再把 e 侧子树转一次, 让它也达标;
     *   代价是 e 侧体系整体转一个非 30° 倍数(本分子 11°, 即用户允许的"悬挂环可以斜")。 */

  }

  }

  /* ============ D. 环外键 / 链键归位到同一 60° 网格 ============
   *   用户第二问"你能成 60°或 120° 的你不保持住" —— 实测残留偏差**不在环内**(环内已全部 0.0°),
   *   而在环外伸出的键: C27-C28(4-位 sp3 碳连芳基) 偏 10°、C33-N34(苯胺) 偏 29°、
   *   C34-O35(甲酯末端) 偏 29°、乙酯 O-CH2 偏 10°、联苯内外环连键偏 15°。
   *   几何事实: 键 a-b 的方向只由 a、b 两点坐标决定, 绕 a 或绕 b 单独转都不改变它 ⇒
   *   必须"绕起点 a 转整棵 e 侧子树"。纯刚性旋转, 键长与环内角不变; 改的只是 a 处
   *   环外键与环内键的夹角 —— 而 2D 绘制约定本就是"环外键沿环内两键的角平分线",
   *   角平分线在相位 30 的网格上恰好也是 30/90/150, 所以归位后视觉才是正的。
   *   双重保险: 归位不得让 交叉/原子过近/键贴原子 恶化, 且标签净空不得跌破 0.48(闸门线 0.45)。
   */
  {
    /* 环外 BFS 深度: 离环近的一端先转, 下游以已归位的方向为基准 */
    const depth = new Map(), q2 = [];
    for (const a of inRing){ depth.set(a, 0); q2.push(a); }
    while (q2.length){
      const v = q2.shift();
      for (const w of adj[v]){ if (depth.has(w)) continue; depth.set(w, depth.get(v)+1); q2.push(w); }
    }
    const jobs = [];
    /* 环-环连键已由 D1 处理, 这里只管链键: 环外单键, 按离环深度由内向外 */
    for (const [a, b] of bonds){
      if (inRing.has(a) && inRing.has(b)) continue;       // 环-环已由 ① 处理
      if ((bOrder.get(a+','+b) || 1) !== 1) continue;      // 只动单键; 双键方向由几何决定, 转了就毁 120°
      const da = depth.get(a), db = depth.get(b);
      if (da === undefined || db === undefined) continue;
      if (da <= db) jobs.push([a, b, da]); else jobs.push([b, a, db]);
    }

    /* 同一环原子上有 2 根环外键时(如 7,7-二甲基), 必须**对称**分到角平分线两侧各 60°;
     *   否则 RDKit 给的两根甲基夹角实测只有 40°(C23-C25 170° / C23-C24 -150°), V 形挤成一条缝。
     *   理想: 夹角 120°, 各在相邻环内键外侧 60°。 */
    const extPlan = new Map();
    for (const a of inRing){
      const outs = adj[a].filter(w => !inRing.has(w) && (bOrder.get(a+','+w) || 1) === 1);
      if (!outs.length) continue;
      const bis = extTgt(pts, a);
      if (bis === null) continue;
      if (outs.length === 1){ extPlan.set(a+','+outs[0], bis); continue; }
      const rel = outs.map(w => {
        const g = Math.atan2(pts[w][1]-pts[a][1], pts[w][0]-pts[a][0])*180/Math.PI;
        return { w, r: ((g - bis) % 360 + 540) % 360 - 180 };
      }).sort((x,y) => x.r - y.r);
      /* ★ 偏 ±40(2026-12-07 用户给出参考图并明确"角度过小"):
       *   环内两键恒在 bis±120 ⇒ 外键偏 ±60 就是它们的**反向延长线**, 画出"一条直线穿过碳";
       *   偏 ±30 又太窄(两甲基只差 60°, 用户判"角度过小")。
       *   参考图实测: 环内键 84°/330°, 两甲基 170°/256° ⇒ 在角平分线 207° 两侧各 ±43°。
       *   ChemDraw 对 sp3 碳的两个取代基正是把剩余 240° 三等分(每份 80°) ⇒ ±40 就是这个形态。 */
      rel.forEach((o, i) => {
        const k = (rel.length === 2) ? (i ? 1 : -1) : (i - (rel.length-1)/2) * 0.75;
        extPlan.set(a+','+o.w, bis + k*40);
      });
    }

    let base0 = evalPts(pts);
    /* 基准净空: 判"变差"要用相对口径 —— 某个分子天生就已 net 0.01(019 母核酮 O 压在外环苯键上),
     *   若按绝对 0.48 卡, 会把它身上所有无关的外键归位全部否掉, 甲基就永远停在 80°。 */
    let baseGap = 9;
    try { baseGap = _prpLabelGapInfo(P, pts, medOf(pts), adj, bonds).gap; } catch(e){ baseGap = 9; }
    /* 环-环连键两侧的子环系(供 sp2 归位"站不正就推开"用) */
    const pushSets = [];
    for (const L of linkPairs){
      if (L.order !== 1) continue;
      const SA = reachSet(L.a, L.b), SB = reachSet(L.b, L.a);
      if (SB.size <= SA.size) pushSets.push({ pAtom: L.a, ipso: L.b, S: SB });
      else pushSets.push({ pAtom: L.b, ipso: L.a, S: SA });
    }
    /* ★★ 四配位中心(P/S 等)的键不得参与「最近 60° 网格」归位(2026-12-14)。
     *   膦酸酯 P(=O)(OR)2C 的 depictor/coordgen 原始坐标是干净的十字(邻键 90°、对键 180°),
     *   但 job 只按**单根键方向**吸附网格: P=O 是双键(jobs 里没有), 其余三根单键各自被吸到
     *   30+60k 网格 ⇒ 三根挤进 60° 扇区, 实测 ∠O–P–O = 60.0°(用户圈出"磷酸基角度好奇怪")。
     *   抽样 720 条含 P 记录: 最小角中位数 60.0°、98% < 88°, 只有 18% 还是 90° 十字。
     *   同因受害的还有砜 S(=O)2R2、膦𬭩 P+R4 一类四配位中心 —— 一律豁免。
     *   判据只看"重原子邻居 ≥4", 环内环外都算: 环内四配位(如 DOPO 的 P 带 =O + 取代基)
     *   被这条规则把两根环外键挤成 40°, 同样要豁免(它的环外键另由 tidyTetraX 摆)。 */
    tetraX = new Set();
    for (let a = 0; a < nA; a++){
      if (adj[a].filter(w => elemOf(w) !== 'H').length >= 4) tetraX.add(a);
    }
    /* ★ 做成可重跑(2026-12-07): sp2 重整会把 =O / -O- 整体转到别处, 原来因为"转过去就撞"
     *   被否掉的外键, 换过 sp2 摆法之后可能就站得正了 —— 020 的 33C→酯碳那根正是如此
     *   (首轮 10° 归位 ab 0→1 被拒, sp2 把 =O 挪到 -100° 后再转就不撞了)。
     *   所以第一轮放宽到 45°, sp2 / 环羰基之后用 maxD=16 再补跑一轮(只补小角度, 不重构)。 */
    const runJobs = (maxD) => {
    for (const [j0, j1] of jobs){
      /* 硝基 N–O 键跳过: 见本函数开头 nitroN 的说明(会把 ONO 塌成 60°)。 */
      if (nitroN.has(j0) || nitroN.has(j1)) continue;
      /* 四配位中心键跳过: 见上面 tetraX 的说明(会把十字塌成 60° 扇区)。 */
      if (tetraX.has(j0) || tetraX.has(j1)) continue;
      /* ★ 只转"较小一侧"(e), 支点 = 另一侧端点(s)。
       *   不能反过来按"环原子端"选侧(2026-12-07 实测 DGB000023 苯氧基 O-C(芳基) 键):
       *   O 同时连着内环与外环, 绕芳环端转会把"母核+内环"34 个原子当子树, 整图被拧 5°,
       *   环相位 30°→25° —— 一张图就废了。按大小选侧才是唯一稳妥判据。
       *   目标角: 若被转端 e 在环内 → 用 e 的角平分线 +180(从 s 看 e 的方向);
       *          否则 s 在环内 → 用 s 的角平分线(从 s 指向环外)。 */
      const SA = reachSet(j0, j1), SB = reachSet(j1, j0);
      let s, e, S;
      if (SB.size <= SA.size){ s = j0; e = j1; S = SB; } else { s = j1; e = j0; S = SA; }
      if (S.size > 90) continue;
      const sx = pts[s][0], sy = pts[s][1];
      const ang = Math.atan2(pts[e][1]-sy, pts[e][0]-sx) * 180/Math.PI;
      let tgt = null;
      if (extPlan.has(s+','+e)) tgt = extPlan.get(s+','+e);
      else if (inRing.has(e) && !inRing.has(s)){ const t2 = extTgt(pts, e); if (t2 !== null) tgt = t2 + 180; }
      else if (inRing.has(s)) tgt = extTgt(pts, s);
      if (tgt === null || tgt === undefined) tgt = Math.round((ang - TARGET)/60)*60 + TARGET;   // 非环起点: 最近网格
      let d = tgt - ang;
      if (d > 180) d -= 360; else if (d < -180) d += 360;
      if (Math.abs(d) < 0.6) continue;                             // 已归位
      if (Math.abs(d) > maxD) continue;                             // 大改风险高, 留着(宁歪不乱)
      /* ★ 转过去会撞就先推开(用户 2026-12-07: "NH2 要成 120 度, 太拥挤你就拉长那根与
       *   二氢吡啶相连的键")。021 的邻位 NH2 只能偏 31°(实测 89/151), 就是因为转到
       *   角平分线 210° 会压到母核 5-酮的 O —— 把整个子环系沿连键轴推开就站得正了。 */
      const subS = pushSets.find(U => U.S.has(s));
      /* 只为"大角度"付拉长的代价: 10° 以内的归位肉眼几乎看不出, 却可能把芳基推远一大截
       *   (020 实测: 33-34 那 10° 换了 0.45 的中位键长), 不划算。 */
      const maxPull = (Math.abs(d) > 6) ? 12 : 0;
      let done = false;
      for (let k = 0; k <= maxPull && !done; k++){
        let q0 = pts;
        if (k){
          /* ★ 推开的目标不再只认 subS(环-环连键派生, 覆盖不全): 实测 TRZA022501 的
           *   12-10 那根 36.9° 归位就是 "subS 为空 ⇒ break ⇒ 永远歪着"。
           *   用户定则本来就是"太拥挤就把那根键拉长", 与键是谁连着无关 ——
           *   没 subS 时直接沿 s→e 轴外推被转的那一侧子树, 按需最短(首次通过即停)。
           *   ★ 但拉长的是**普通键**, 硬上限 1.40×中位键长(审计 LEN 判据), 不是环-环
           *   连键的 2.80 —— 188/196 实测一次推到 1.69 就被判"键太长"。 */
          const mm = medOf(pts);
          let ax, ay, S2, Lk;
          if (subS){ ax = pts[subS.ipso][0]-pts[subS.pAtom][0]; ay = pts[subS.ipso][1]-pts[subS.pAtom][1]; S2 = subS.S;
                     Lk = Math.hypot(ax, ay) / mm; }
          else     { ax = pts[e][0]-pts[s][0];              ay = pts[e][1]-pts[s][1];              S2 = S;
                     Lk = Math.hypot(ax, ay) / mm; }
          /* ★ 上限不能再写死(2026-12-07 用户: "规则不是说了吗? 实在拥挤排不开就拉长,
           *   这不是写死了吗")。用户定则本来就是"排不开就拉长, 按需最短" —— 之前为了躲
           *   审计的 LEN 1.40 硬性把 cap 压到 1.38, 结果就是角度永远歪着, 本末倒置。
           *   现在只留物理上限 2.60(与环-环连键一致), 首次通过即停; LEN 的 1.40 阈值
           *   在审计侧改成"有意拉长不算缺陷"(见 _audit_square.js)。 */
          const step = 0.15;
          const cap  = 2.60;
          if (Lk + k*step > cap) break;
          const sh = k * step * mm;
          const al = Math.hypot(ax, ay) || 1;
          q0 = pts.map(p => [p[0], p[1]]);
          for (const a of S2) q0[a] = [pts[a][0] + ax/al*sh, pts[a][1] + ay/al*sh];
        }
        const bx = q0[s][0], by = q0[s][1];
        const th = d * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
        const q = q0.map(p => [p[0], p[1]]);
        for (const a of S){
          const ux = q0[a][0]-bx, uy = q0[a][1]-by;
          q[a] = [bx + ca*ux - sa*uy, by + sa*ux + ca*uy];
        }
        /* ★ 支点原子的键角不许被转坏(2026-12-08 修 CC-9bIMwW4kw/CC-9XC905WeO):
         *   外键归位原本只查交叉/非键/净空, 于是能把 s 处另一根键转到与 e 共线 ——
         *   羰基碳两根 C 键成 -90°/90°(180°), O 只能歪到 150°, 闸门判"羰基白偏150"。
         *   三配位(s 有 3 个重邻居)必须是展开的 Y 形, 支点最小夹角不得恶化。 */
        const hvs = adj[s].filter(v => elemOf(v) !== 'H');
        if (hvs.length === 3){
          const minAt = (Pts) => {
            let mn = 999;
            for (let x = 0; x < 3; x++) for (let y = x + 1; y < 3; y++){
              const a1 = Math.atan2(Pts[hvs[x]][1]-Pts[s][1], Pts[hvs[x]][0]-Pts[s][0]);
              const a2 = Math.atan2(Pts[hvs[y]][1]-Pts[s][1], Pts[hvs[y]][0]-Pts[s][0]);
              let t = Math.abs(a1 - a2) * 180/Math.PI; t = ((t % 360) + 360) % 360; if (t > 180) t = 360 - t;
              if (t < mn) mn = t;
            }
            return mn;
          };
          const mn0 = minAt(pts), mn1 = minAt(q);
          if (mn1 < mn0 - 0.5){
            if (globalThis.__PRP_DBG) console.log('[sq] 外键弃 '+(s+1)+'-'+(e+1)+' k'+k+' 支点角 '+mn0.toFixed(0)+'→'+mn1.toFixed(0));
            continue;
          }
        }
        const r = evalPts(q);
        /* 硬指标不得恶化 */
        if (r[0] > base0[0] || (r[1] && !base0[1]) || (r[2] && !base0[2])){
          if (globalThis.__PRP_DBG) console.log('[sq] 外键弃 '+(s+1)+'-'+(e+1)+' k'+k+' 目标'+tgt.toFixed(1)+' d='+d.toFixed(1)+
            ' cross '+base0[0]+'→'+r[0]+' nb '+base0[1]+'→'+r[1]+' ab '+base0[2]+'→'+r[2]);
          continue;
        }
        let gapNow = 9, gi = null;
        try { gi = _prpLabelGapInfo(P, q, medOf(q), adj, bonds); gapNow = gi.gap; } catch(e){ gapNow = 9; }
        if (gapNow < 0.48 && gapNow < baseGap - 0.03){
          if (globalThis.__PRP_DBG) console.log('[sq] 外键弃 '+(s+1)+'-'+(e+1)+' k'+k+' 目标'+tgt.toFixed(1)+' d='+d.toFixed(1)+' gap '+gapNow.toFixed(2)+
            (gi?' 罪魁 '+gi.sym+(gi.atom+1)+' 键'+gi.bond.map(x=>x+1).join('-'):''));
          continue;
        }
        if (globalThis.__PRP_DBG) console.log('[sq] 外键采纳 '+(s+1)+'-'+(e+1)+(k?(' 推开'+k+'档'):'')+' 目标'+tgt.toFixed(1)+' d='+d.toFixed(1)+' gap '+gapNow.toFixed(2));
        pts = q; changed = true; base0 = r; baseGap = Math.max(baseGap, gapNow); done = true;
      }
    }
    };
    runJobs(45);

    /* 链上 sp2 碳(酯/羧基的羰基碳)三键重整。
     *   实测 020 甲酯被 RDKit 压成 60/151/149(应 120/120/120): 一根 =O 与环上 C 只差 60°,
     *   视觉上就是"羧基外角不是 120"。这里以**连向环的那根键**为锚, 把 =O 与 -O- 摆到锚的 ±120。
     *   锚方向不动 ⇒ 环侧不受影响; 全部刚性旋转, 只改 C 处键角(2D 绘制约定)。 */
    for (let cAt = 0; cAt < nA; cAt++){
      if (inRing.has(cAt)) continue;
      const nb = adj[cAt];
      if (nb.length !== 3) continue;
      let oAt = -1; const oth = [];
      for (const w of nb){
        if ((bOrder.get(cAt+','+w) || 1) === 2 && adj[w].length === 1) oAt = w;
        else oth.push(w);
      }
      if (oAt < 0 || oth.length !== 2) continue;
      /* 锚 = 离环更近的邻居(即连回骨架的那根) */
      const dep = (v) => (depth.has(v) ? depth.get(v) : 99);
      let anc = oth[0], far = oth[1];
      if (dep(oth[1]) < dep(oth[0])){ anc = oth[1]; far = oth[0]; }
      const angA = Math.atan2(pts[anc][1]-pts[cAt][1], pts[anc][0]-pts[cAt][0]) * 180/Math.PI;
      const angO = Math.atan2(pts[oAt][1]-pts[cAt][1], pts[oAt][0]-pts[cAt][0]) * 180/Math.PI;
      const nrm = d => ((d % 360) + 540) % 360 - 180;
      /* ★ 锚键自身可能就不在环的角平分线上(020 的 33C→34C 实测 110/130, 偏 10°)。
       *   只摆 =O/-O- 永远修不到它 —— 必须把**整组绕锚原子刚性旋转** rot 才动得了锚键方向
       *   (组内 120/120/120 不变, 纯旋转)。代价是 =O 跟着转过去, 可能正对别的 O, 所以
       *   把 rot 也列进搜索, 并且**优先**取"锚键方正(≤2°)"的解; 一个都没有才退回老做法。 */
      let rots = [0];
      if (inRing.has(anc)){
        const tbA = extTgt(pts, anc);
        if (tbA !== null){
          const dev = nrm(tbA - (angA + 180));
          if (Math.abs(dev) >= 1.0 && Math.abs(dev) <= 15) rots = [dev, 0];
        }
      }
      /* ★ 站不正就把整个子环系沿连键轴推开(用户 2026-12-07: "你把连接二氢吡啶母环那根键拉长
       *   不就可以了")。020 的甲酯 =O 两种摆法都压着母核 5-酮 O(实测 ab 0.276 / 0.065),
       *   转动无解, 只能整体外推。每档 0.15×中位键长, 一到位立刻停, 不多拉一分。 */
      const sub = pushSets.find(U => U.S.has(cAt));
      /* 锚键方正度(以 pts 为基准; 环不动, 拼 push 平移也不改它) */
      const anchorDev = inRing.has(anc) && extTgt(pts, anc) !== null ? nrm(extTgt(pts, anc) - (angA + 180)) : 0;
      let adopted = false;
      /* 外层"推开几档", 中层"整组转不转", 内层"两种摆法"(就近优先)。
       *   2026-12-07 修正过两次: 只有这个顺序才能保证"最短的连键 / 最小的转动"先被选中。 */
      const trySp2 = (needSquare) => {
        for (let k = 0; k <= 8; k++){
          let base = pts;
          if (k && sub){
            const mm = medOf(pts);
            const ax = pts[sub.ipso][0]-pts[sub.pAtom][0], ay = pts[sub.ipso][1]-pts[sub.pAtom][1];
            const al = Math.hypot(ax, ay) || 1;
            const sh = k * 0.15 * mm;
            base = pts.map(p => [p[0], p[1]]);
            for (const a of sub.S) base[a] = [pts[a][0] + ax/al*sh, pts[a][1] + ay/al*sh];
          }
          for (const rot of rots){
            /* 方正档只认转到位的; 退回档不卡这一条 */
            if (needSquare && Math.abs(nrm(anchorDev - rot)) > 2) continue;
            let b2 = base;
            if (rot){
              const th0 = rot*Math.PI/180, c0 = Math.cos(th0), s0 = Math.sin(th0);
              const ox = base[anc][0], oy = base[anc][1];
              const SG = reachSet(cAt, anc);
              b2 = base.map(p => [p[0], p[1]]);
              for (const a of SG){
                const ux = base[a][0]-ox, uy = base[a][1]-oy;
                b2[a] = [ox + c0*ux - s0*uy, oy + s0*ux + c0*uy];
              }
            }
            const aA = angA + rot;
            const t1 = aA + 120, t2 = aA - 120;
            const oR = angO + rot;
            const dOO = Math.abs(nrm(oR - t1)) <= Math.abs(nrm(oR - t2));
            const planA = { o: dOO ? t1 : t2, f: dOO ? t2 : t1, name: '就近' };
            const planB = { o: planA.f, f: planA.o, name: '互换' };
            for (const pl of [planA, planB]){
              let q = b2.map(p => [p[0], p[1]]), ok = true;
              for (const [e, tg] of [[oAt, pl.o], [far, pl.f]]){
                const cur = Math.atan2(q[e][1]-q[cAt][1], q[e][0]-q[cAt][0]) * 180/Math.PI;
                let d = tg - cur;
                if (d > 180) d -= 360; else if (d < -180) d += 360;
                if (Math.abs(d) < 1.5) continue;
                const S2 = reachSet(e, cAt);
                if (S2.size > 30){ ok = false; break; }
                const th = d*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
                const sx = q[cAt][0], sy = q[cAt][1];
                for (const a of S2){
                  const ux = q[a][0]-sx, uy = q[a][1]-sy;
                  q[a] = [sx + ca*ux - sa*uy, sy + sa*ux + ca*uy];
                }
              }
              if (!ok) continue;
              const r = evalPts(q);
              if (r[0] > base0[0] || (r[1] && !base0[1]) || (r[2] && !base0[2])){
                if (globalThis.__PRP_DBG) console.log('[sq] sp2 C'+(cAt+1)+' '+pl.name+' 转'+rot.toFixed(1)+' 弃 cross '+base0[0]+'→'+r[0]+
                  ' nb '+base0[1]+'→'+r[1]+' ab '+base0[2]+'→'+r[2]);
                continue;
              }
              let gp = 9; try { gp = _prpLabelGapInfo(P, q, medOf(q), adj, bonds).gap; } catch(err){ gp = 9; }
              if (gp < 0.45 && gp < baseGap - 0.03){ if (globalThis.__PRP_DBG) console.log('[sq] sp2 C'+(cAt+1)+' '+pl.name+' 转'+rot.toFixed(1)+' 弃 gap '+gp.toFixed(2)); continue; }
              if (globalThis.__PRP_DBG) console.log('[sq] sp2 C'+(cAt+1)+' '+pl.name+(rot?(' 整组转'+rot.toFixed(1)):'')+(k?(' 推开'+k+'档'):'')+' 采纳 =O'+(oAt+1)+'→'+pl.o.toFixed(0)+' -O'+(far+1)+'→'+pl.f.toFixed(0)+' 锚偏'+nrm(anchorDev-rot).toFixed(1)+' gap '+gp.toFixed(2));
              pts = q; changed = true; base0 = r; baseGap = Math.max(baseGap, gp);
              return true;
            }
          }
        }
        return false;
      };
      /* rots 只有一个 0 时, 方正档与退回档完全等价 —— 别白跑两遍(实测这一步能吃掉 20% 时间) */
      adopted = (rots.length > 1 ? trySp2(true) : false) || trySp2(false);
    }

    /* 环上末端羰基 C=O: 只把 O 原子绕 C 转到角平分线(单原子位移, 不牵动任何子树)。
     *   实测 DGB000019 母核 5-酮的 C=O 贴着环内键只差 12°, 视觉上氧几乎压线;
     *   _prpFinalizeAcridoneCarbonyls 只管吖啶二酮型母核, 这一类它不碰, 在这里补齐。 */
    for (const [a, b] of bonds){
      if ((bOrder.get(a+','+b) || 1) !== 2) continue;
      let cAt = -1, oAt = -1;
      if (inRing.has(a) && !inRing.has(b)){ cAt = a; oAt = b; }
      else if (inRing.has(b) && !inRing.has(a)){ cAt = b; oAt = a; }
      if (cAt < 0) continue;
      if (adj[oAt].length !== 1) continue;              // 只处理末端 =O
      /* 羰基碳不一定在环上(甲酯 C(=O)OMe 的碳就在链上) —— 此时用它另外两个邻居的角平分线 */
      let tgt = extTgt(pts, cAt);
      if (tgt === null){
        const oth = adj[cAt].filter(w => w !== oAt);
        if (oth.length !== 2) continue;
        const u1 = [pts[oth[0]][0]-pts[cAt][0], pts[oth[0]][1]-pts[cAt][1]];
        const u2 = [pts[oth[1]][0]-pts[cAt][0], pts[oth[1]][1]-pts[cAt][1]];
        const l1 = Math.hypot(u1[0],u1[1])||1, l2 = Math.hypot(u2[0],u2[1])||1;
        const bx = -(u1[0]/l1 + u2[0]/l2), by = -(u1[1]/l1 + u2[1]/l2);
        if (Math.hypot(bx,by) < 1e-6) continue;
        tgt = Math.atan2(by,bx)*180/Math.PI;
      }
      const cur = Math.atan2(pts[oAt][1]-pts[cAt][1], pts[oAt][0]-pts[cAt][0])*180/Math.PI;
      let d = tgt - cur;
      if (d > 180) d -= 360; else if (d < -180) d += 360;
      if (globalThis.__PRP_DBG) console.log('[sq] 环羰基 C'+(cAt+1)+'=O'+(oAt+1)+' 现'+cur.toFixed(1)+'→'+tgt.toFixed(1)+' d='+d.toFixed(1));
      if (Math.abs(d) < 0.6 || Math.abs(d) > 60) continue;
      const th = d*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
      const sx = pts[cAt][0], sy = pts[cAt][1];
      const ux = pts[oAt][0]-sx, uy = pts[oAt][1]-sy;
      const q = pts.map(p => [p[0], p[1]]);
      q[oAt] = [sx + ca*ux - sa*uy, sy + sa*ux + ca*uy];
      const r = evalPts(q);
      if (r[0] > base0[0] || (r[1] && !base0[1]) || (r[2] && !base0[2])){
        if (globalThis.__PRP_DBG) console.log('    ↳ 弃 cross '+base0[0]+'→'+r[0]+' nb '+base0[1]+'→'+r[1]+' ab '+base0[2]+'→'+r[2]);
        continue;
      }
      if (globalThis.__PRP_DBG) console.log('    ↳ 采纳 d='+d.toFixed(1)+' cross '+r[0]+' nb '+r[1]+' ab '+r[2]);
      pts = q; changed = true; base0 = r;
    }

    /* ===== 补跑一轮外键归位(maxD=16): 只补"sp2 换了摆法之后才站得正"的小角度,
     *   不许借这轮做重构 —— 大角度首轮已经处理过, 这里再动就是来回拉锯。 */
    runJobs(16);

    /* ===== 链上两配位杂原子 O/N/S 的键角 → 120°(2026-12-07, 全库第二大缺陷 19.7%) =====
     *   D 段的 job 只把**键方向**归到 60° 网格; 而 P–O–C 这类杂原子的另一根键在 P 上,
     *   P 的四根键本身就不是网格方向 ⇒ 角度只能落到 150(膦酸酯实测), job 怎么调都对不上。
     *   这里直接按**角度**修: 绕杂原子刚性旋转它一侧的子树, 把夹角转到 120。
     *   整段是"叶子侧"操作(子树在下游), 不动上游; 两个方向都试, 按硬指标择优。 */
    _fixChain120 = () => {
    /* 绕锚点 h 刚性旋转子树 S */
    const spin = (q, S, h, deg) => {
      const c = Math.cos(deg*Math.PI/180), sn = Math.sin(deg*Math.PI/180);
      for (const w of S){
        const ox = q[w][0]-q[h][0], oy = q[w][1]-q[h][1];
        q[w] = [q[h][0] + c*ox - sn*oy, q[h][1] + sn*ox + c*oy];
      }
    };
    for (let h = 0; h < nA; h++){
      if (inRing.has(h)) continue;
      const e = elemOf(h);
      /* ★ 2026-12-09: 链**碳**也要修。原来只修两配位 O/N/S, 于是被方正段挤歪的烷基链
       *   一路留到成品图: 实测 1-(5-甲基-2-氧代嘧啶基)-2,6-二甲基-4-(2-丙基苯基)二酯,
       *   丙基 CH2 处 ∠=90.0°、末端 ∠=145.0°(用户圈出"这个角度不对"), 而五条闸门判据全绿。
       *   链碳只收 sp3: 含三键或两根重键的是炔/累积二烯, 本来就该 180°, 拉成 120 是错的。
       *   单侧刚性旋转子树, 角度合格区间与杂原子同一口径(108.5~125.5)。 */
      if (e === 'C'){
        let nMul = 0, tri = false;
        for (const w of adj[h]){
          const o = bOrder.get(h + ',' + w) || 1;
          if (o === 3) tri = true;
          if (o === 2) nMul++;
        }
        if (tri || nMul >= 2) continue;
      } else if (e !== 'O' && e !== 'N' && e !== 'S') continue;
      const nb = adj[h].filter(w => elemOf(w) !== 'H');
      if (nb.length !== 2) continue;
      const [a, b] = nb;
      /* 判据与闸门同口径(108~126°), 合规的一律不动 */
      const angAt = q => {
        const ux = q[a][0]-q[h][0], uy = q[a][1]-q[h][1];
        const vx = q[b][0]-q[h][0], vy = q[b][1]-q[h][1];
        return Math.abs(Math.atan2(ux*vy - uy*vx, ux*vx + uy*vy) * 180/Math.PI);
      };
      const ang = angAt(pts);
      /* 留 1° 内缩余量: 审计侧用 atan2 差值量角, 与这里差 1e-13 就能把 126.0 判成超界
       *   (实测 _ttz_clk 一条 126.0000001 卡在边界上反复判 FAIL)。 */
      if (ang > 108.5 && ang < 125.5) continue;
      const reach = (from, avoid) => {
        const S = new Set([from]); const st = [from];
        while (st.length){
          const v = st.pop();
          for (const w of adj[v]){ if (w === avoid || S.has(w)) continue; S.add(w); st.push(w); }
        }
        return S;
      };
      const SA = reach(a, h), SB = reach(b, h);
      if (SA.size > 160 || SB.size > 160) continue;
      const hasRing = S => { for (const w of S) if (inRing.has(w)) return true; return false; };
      const ringA = hasRing(SA), ringB = hasRing(SB);
      const ux = pts[a][0]-pts[h][0], uy = pts[a][1]-pts[h][1];
      const vx = pts[b][0]-pts[h][0], vy = pts[b][1]-pts[h][1];
      const th = Math.atan2(ux*vy - uy*vx, ux*vx + uy*vy) * 180/Math.PI;   // 带符号
      const base0 = evalPts(pts);
      /* 候选: 旋转量在 a/b 两侧按 ρ 分配(δa + δb = 缺口)。ρ=0/1 即"只动一侧"(旧行为),
       *   ρ=0.5 两侧各担一半 —— 二配位 S 两侧子树都大时(巯基点击产物), 单侧刚性旋转必撞,
       *   分摊到两侧才站得住。正负两套符号都生成, 最终由 angAt(q) 实测角度把关(不靠符号推导)。
       * ★ 两阶段(2026-12-07 性能): evalPts 是 O(n²+净空扫描), 实测 ttc 库全量多付 44%。
       *   stage 0 只试 4 个"单侧"候选(≈旧行为, 苯甲醚/甲氧基这类绝大多数在此收敛);
       *   全失败才进 stage 1 摊两侧 —— 只有二配位 S 那种真僵局才付这个代价。 */
      const _offGrid = d => { const m = ((d % 30) + 45) % 30 - 15; return Math.abs(m) > 3; };
      const cands = [];
      const push = (D, stage) => {
        for (const rho of (stage ? [0.25, 0.5, 0.75] : [0, 1])){
          for (const s of [1, -1]){
            const da = s*rho*D, db = -s*(1-rho)*D;
            let w = Math.abs(da)*SA.size + Math.abs(db)*SB.size;
            if (ringA && _offGrid(da)) w += 150;      // 带环的一侧尽量留在 30° 网格上(方正)
            if (ringB && _offGrid(db)) w += 150;
            cands.push({ da, db, w, stage });
          }
        }
      };
      push(th - 120, 0); push(th + 120, 0);          // 两个镜像解都试
      push(th - 120, 1); push(th + 120, 1);          // 僵局才摊到两侧
      cands.sort((x, y) => x.stage - y.stage || x.w - y.w);
      const tried = new Set();
      let bestQ = null;
      for (const c of cands){
        const key = c.da.toFixed(1) + ',' + c.db.toFixed(1);
        if (tried.has(key)) continue; tried.add(key);
        if (Math.abs(c.da) < 1e-6 && Math.abs(c.db) < 1e-6) continue;
        const q = pts.map(p => [p[0], p[1]]);
        if (Math.abs(c.da) > 1e-6) spin(q, SA, h, c.da);
        if (Math.abs(c.db) > 1e-6) spin(q, SB, h, c.db);
        const aq = angAt(q);
        if (aq < 109 || aq > 125) continue;          // 角度没修好, 免谈
        const k = evalPts(q);
        if (k[0] > base0[0] || (k[1] && !base0[1]) || (k[2] && !base0[2]) || (k[3] && !base0[3])) continue;
        /* 软指标也不许倒退: k[5] = -(min(ab,1.6)+min(gap,1.2)), 越小越好 */
        if (k[5] > base0[5] + 0.02) continue;
        bestQ = q; break;                            // 已按代价升序, 第一个过闸即最小改动解
      }
      if (bestQ){
        pts = bestQ; changed = true;
        if (globalThis.__PRP_DBG) console.log('[sq] 链角', e+(h+1), '∠'+ang.toFixed(0), '→'+angAt(pts).toFixed(0));
      }
    }

    };
    _fixChain120();

    /* ===== 末端三取代碳(CF3 / CMe3 / CCl3)的三根末端键均分 120°(2026-12-07 用户红框) =====
     *   RDKit 原始坐标把三根 C–F 挤在 90° 扇区(实测 60/150/90), 方正段又摆成 X 形
     *   (两根共线 180° + 另两根 120/60) —— 用户直接指"这个角度不对"。
     *   ★ 相位不是"一根与锚键共线"(2026-12-07 用户第二次退回): "这里根本不能存在直线
     *     的情况" —— 四配位碳不可能有 180° 的键角, 画成直线还会让 C–F 看起来是环键的延长线。
     *   ★ 相位 = 反侧扇开(2026-12-07 用户第五次定案, 以他圈定的样张为准):
     *     取 锚+90 / 锚+170 / 锚+265 ⇒ 与锚键 90/95/170, F–C–F 80/95/175。
     *   ★★ 这一条是**权衡后的唯一解**, 别再试图"既要等角又要没有任何近直线":
     *     四根键从一点射出, 三根若要避开"环键反方向 ±60 的像直线区", 就只能挤在环的反侧
     *     约 240° 扇区里, 那剩下那个夹角必然 ≥155°(上一版实测 175, 用户"这也不对");
     *     要均分 120, 就必然有一根落在离锚键 30° 的位置。用户选了后者(接受 30° 贴靠)。
     *   为什么不能"互差 120°": 三条互差 120° 的射线把圆周切成三个 120° 扇区, 锚键必然落进
     *     其一 ⇒ 必然与某根 C–F 共线(180°) 或只差 30°。用户两次否掉的正是这两档:
     *     "这个角度不对"(180) / "这里根本不能存在直线的情况"。所以必须放弃等角。
     *   判据见 search/_audit_square.js 的 ANG 项, 与这里完全同口径。
     *   注意: 那个 150° 是离"直线"30° 的位置, 视觉上仍偏直 —— 这是用户已接受的代价;
     *   真挤不开时下面的"按需拉长"会兜底。
     *   三根末端都没有子树, 直接按极坐标重摆, 键长沿用原值; evalPts 验收不过就弃。 */
    for (let cAt = 0; cAt < nA; cAt++){
      if (inRing.has(cAt)) continue;
      const nb = adj[cAt].filter(w => elemOf(w) !== 'H');
      if (nb.length !== 4) continue;
      const term = nb.filter(w => adj[w].filter(x => elemOf(x) !== 'H').length === 1);
      if (term.length !== 3) continue;
      const anc = nb.find(w => term.indexOf(w) < 0);
      if (anc === undefined) continue;
      const angA = Math.atan2(pts[anc][1]-pts[cAt][1], pts[anc][0]-pts[cAt][0]) * 180/Math.PI;
      const curA = term.map(w => Math.atan2(pts[w][1]-pts[cAt][1], pts[w][0]-pts[cAt][0]) * 180/Math.PI);
      const curL = term.map(w => Math.hypot(pts[w][0]-pts[cAt][0], pts[w][1]-pts[cAt][1]));
      /* 现有角度已互差 120°(±2)就跳过 —— 不许无谓搬动 */
      const gaps = [0,1,2].map(i => {
        const a = curA[i], b = curA[(i+1)%3];
        return Math.abs((((b - a) % 360) + 540) % 360 - 180);
      }).sort((x,y) => x-y);
      /* 已合格 = 无 180° 直线(末端之间 / 末端与锚键都算) 且最近夹角 ≥70 */
      const _n = v => ((v % 360) + 540) % 360 - 180;
      const okNow = curA.every(v => { const g = Math.abs(_n(v - angA)); return g >= 70 && g <= 170; })
        && gaps.every(g => g >= 70 && g <= 175);
      if (okNow) continue;
      const tgt = [angA + 90, angA + 170, angA + 265];
      let bestQ = null, bestCost = 1e9;
      const perm = [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
      for (const pm of perm){
        let cost = 0;
        for (let i = 0; i < 3; i++){
          let dv = (((tgt[pm[i]] - curA[i]) % 360) + 540) % 360 - 180;
          cost += Math.abs(dv);
        }
        if (cost >= bestCost) continue;
        const q = pts.map(p => [p[0], p[1]]);
        for (let i = 0; i < 3; i++){
          const t = tgt[pm[i]] * Math.PI/180;
          q[term[i]] = [pts[cAt][0] + curL[i]*Math.cos(t), pts[cAt][1] + curL[i]*Math.sin(t)];
        }
        const r = evalPts(q);
        /* ★ 只卡"交叉"与"原子重叠"两个硬伤(2026-12-07): 用户选定的 120 均分必然让一根
         *   C–F 贴到环键旁 30°, 此时净空/原子-键必然比原来差一点 —— 全卡就等于永远退回
         *   那个 X 形(实测就是 180/60/120 的折线)。这两项是"画错", 那两项只是"画紧"。 */
        if (r[0] > 0 || r[1]) continue;
        bestCost = cost; bestQ = q;
      }
      if (bestQ){
        pts = bestQ; changed = true;
        if (globalThis.__PRP_DBG) console.log('[sq] 三取代碳', cAt+1, '均分120');
      }
    }

    /* ===== 收口: 前面几段互相牵动(尤其"环羰基归位"会把 O 转回角平分线),
     *   可能把已经合格的净空/间距又压回去(021 实测: 采纳时 gap 够, 收尾掉到 0.40)。
     *   这里在**全部分段跑完之后**再量一次, 真有不达标的, 就对可推开子环系逐档外推,
     *   一达标立刻停 —— 这就是用户说的"太拥挤就把那根键拉长"。 */
    {
      const probe = (q) => {
        const mm = medOf(q);
        let nb = 9;
        for (let i = 0; i < nA; i++){
          for (let j = i+1; j < nA; j++){ if (adj[i].includes(j)) continue;
            const d = Math.hypot(q[i][0]-q[j][0], q[i][1]-q[j][1])/mm; if (d < nb) nb = d; }
        }
        let gp = 9;
        try { gp = _prpLabelGapInfo(P, q, mm, adj, bonds).gap; } catch(e){ gp = 9; }
        return (nb < 0.45 || gp < 0.50) ? (1.0 - Math.min(nb, 0.45)/0.45) + (1.0 - Math.min(gp, 0.50)/0.50) : 0;
      };
      if (probe(pts) > 0){
        for (const U of pushSets){
          const ax = pts[U.ipso][0]-pts[U.pAtom][0], ay = pts[U.ipso][1]-pts[U.pAtom][1];
          const al = Math.hypot(ax, ay) || 1;
          let bestQ = null, bestS = probe(pts);
          for (let k = 1; k <= 8; k++){
            const mm = medOf(pts), sh = 0.15*mm;
            const q = pts.map(p => [p[0], p[1]]);
            for (const a of U.S) q[a] = [pts[a][0] + ax/al*sh*k, pts[a][1] + ay/al*sh*k];
            const sc = probe(q);
            if (sc < bestS - 1e-9){ bestS = sc; bestQ = q; }
            if (sc === 0) break;
          }
          if (bestQ){ pts = bestQ; changed = true; }
          if (probe(pts) === 0) break;
        }
      }

      /* ===== 收短(2026-12-07 用户: "框处太空, 这是连接二氢吡啶那根键太长了, 可以适当缩短一点")
       *   收口只会"不够就推开", 而推开与各段的按档外推是**累加**的(020 推到 4 档,
       *   024 明明 gap 还有 0.85 也被推到 1.85×)。这里反向逐档收回: 只要硬指标
       *   (交叉/最近原子/原子-键/gap)不破就一直收 —— 缩短是纯平移, 两端键角一个都不变。 */
      for (const U of pushSets){
        const base = pts.map(p => [p[0], p[1]]);
        const r0 = evalPts(base);
        const ax = base[U.ipso][0]-base[U.pAtom][0], ay = base[U.ipso][1]-base[U.pAtom][1];
        const al = Math.hypot(ax, ay) || 1;
        const L0 = al / medOf(base);
        let bestQ = null;
        for (let k = 1; k <= 10; k++){
          if (L0 - k*0.15 < 1.02) break;
          const mm = medOf(base), sh = k*0.15*mm;
          const q = base.map(p => [p[0], p[1]]);
          for (const a of U.S) q[a] = [base[a][0] - ax/al*sh, base[a][1] - ay/al*sh];
          const r = evalPts(q);
          if (r[0] > r0[0] || (r[1] && !r0[1]) || (r[2] && !r0[2])) break;
          let gp = 9; try { gp = _prpLabelGapInfo(P, q, medOf(q), adj, bonds).gap; } catch(e){ gp = 9; }
          if (gp < 0.55) break;                 // 留余量, 不收到压线
          bestQ = q;
        }
        if (bestQ){ pts = bestQ; changed = true; }
      }
    }
  }

  /* ===== 终校: 整图刚性旋回网格(2026-12-07) =====
   *   D1 公转的是"较小的那一侧", 若那一侧恰好是整个稠合体系, 主环就被拧偏 6~20°
   *   (BZT 实测: RDKit 原始坐标苯并环只差 0.18°, 输出却差 6°)。整图旋转是刚性操作,
   *   所有键角、环内角、净空、交叉**全都不变**, 只改整体朝向 —— 所以收尾按主环带符号偏差转回来。 */
  if (fuse){
    let sD = 0, nD = 0;
    const coreA = new Set(rings[fuse.i].ring);
    for (const R of rings){
      if (R.size !== 6) continue;
      if (!R.ring.some(a => coreA.has(a))) continue;
      for (let i = 0; i < R.ring.length; i++){
        const a = R.ring[i], b = R.ring[(i+1)%R.ring.length];
        let d = Math.atan2(pts[b][1]-pts[a][1], pts[b][0]-pts[a][0]) * 180/Math.PI % 30;
        if (d > 15) d -= 30; else if (d < -15) d += 30;
        sD += d; nD++;
      }
    }
    const dev = nD ? sD / nD : 0;
    if (globalThis.__PRP_DBG && globalThis.__PRP_TRACE){
      console.log('[sq] TRACE 终校 core', [...coreA].map(a=>a+1).join('-'), 'rings', rings.map((R,i)=>i+':'+R.size+':'+R.ring.map(a=>a+1).join('-')+(R.ring.some(a=>coreA.has(a))?'*':'')).join(' | '), 'dev', dev.toFixed(2));
    }
    if (Math.abs(dev) > 0.5){
      pts = rotAll(pts, -dev, centroidOf(pts)); changed = true;
      if (globalThis.__PRP_DBG) console.log('[sq] 终校 整图回转', (-dev).toFixed(1));
      {
        let s2 = 0, n2 = 0;
        for (const R of rings){ if (R.size!==6 || !R.ring.some(a=>coreA.has(a))) continue;
          for (let i=0;i<R.ring.length;i++){ const a=R.ring[i], b=R.ring[(i+1)%R.ring.length];
            let d = Math.atan2(pts[b][1]-pts[a][1], pts[b][0]-pts[a][0])*180/Math.PI % 30;
            if (d > 15) d -= 30; else if (d < -15) d += 30; s2 += d; n2++; } }
        if (globalThis.__PRP_DBG) console.log('[sq] 终校后偏差', (n2?s2/n2:0).toFixed(2), 'edges', n2);
      }
    }
  }

  /* ===== 悬挂环(挂在链上的苯环等)对齐网格(2026-12-07) =====
   *   B/D1 只处理"环—环"直接相连的情况, 挂在链上的末端芳环(如 N-苄基的苯环)没人管,
   *   会带着 RDKit 的原始倾角留存(实测偏 5.2°)。这类环是叶子: 绕它自己的连接原子刚性
   *   旋转, 只动环和环上的取代基, 不动链, 键长键角全不变。 */
  if (fuse){
    for (let ri = 0; ri < rings.length; ri++){
      const R = rings[ri];
      if (R.size !== 6 || ringFused.has(ri)) continue;
      const rset = new Set(R.ring);
      const outs = [];
      for (const a of R.ring){
        for (const w of adj[a]) if (!rset.has(w)) outs.push([a, w]);
      }
      if (outs.length !== 1) continue;                 // 只治"单点外挂"的叶子环
      const ipso = outs[0][0], pAtom = outs[0][1];
      const S = new Set([ipso]); const st = [ipso];
      while (st.length){
        const v = st.pop();
        for (const w of adj[v]){ if (w === pAtom || S.has(w)) continue; S.add(w); st.push(w); }
      }
      if (S.size > 60) continue;
      const d0 = wrap30(TARGET - phaseOf(pts, R.ring));
      if (Math.abs(d0) <= 0.8) continue;
      const px = pts[ipso][0], py = pts[ipso][1];
      const r0 = evalPts(pts);
      const th = d0 * Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
      const q = pts.map(p => [p[0], p[1]]);
      for (const a of S){
        const ux = pts[a][0]-px, uy = pts[a][1]-py;
        q[a] = [px + ca*ux - sa*uy, py + sa*ux + ca*uy];
      }
      const r1 = evalPts(q);
      if (r1[0] > r0[0] || (r1[1] && !r0[1]) || (r1[2] && !r0[2]) || (r1[3] && !r0[3])) continue;
      /* 软指标也不许倒退: 方正不能拿净空/间距去换(023/024 实测 0.55 → 0.52 就是这么掉的) */
      if (r1[5] < r0[5] - 0.02) continue;
      /* ★ 硬闸: 环朝向与"环外键落角平分线"是同一个自由度 —— 转环就等于转外键。
       *   RDKit 原始布局里这根外键本来就已经是 120(实测 TRZA C16: 119.9/120.0),
       *   强行把环转方正会把它拧到 138/102(TRZA 198/199 整库 39/40 中招)。
       *   用户定则 A 是"悬挂环允许环斜、连接键必须过环心", 所以只接受
       *   "转完环外键偏差不变得更差"的解: 原始偏 5.2° 的那类, 转方正后外键正好回 120,
       *   照收; 原始已经 120 的这类, 一律保留环斜。 */
      const extDev = (X) => {
        const _nr = v => ((v % 360) + 540) % 360 - 180;
        const _ang = (a, b) => Math.atan2(b[1]-a[1], b[0]-a[0]) * 180/Math.PI;
        let d = 0;
        for (const a of R.ring){
          const ins = adj[a].filter(w => inRing.has(w));
          if (ins.length !== 2) continue;
          const i1 = _ang(X[a], X[ins[0]]), i2 = _ang(X[a], X[ins[1]]);
          for (const w of adj[a]){
            if (rset.has(w)) continue;        // ★ 不能排掉 pAtom: 它正是要检查的那根外键
            const g = _ang(X[a], X[w]);
            d = Math.max(d, Math.abs(_nr(g - i1)), Math.abs(_nr(g - i2)));
          }
        }
        return d;
      };
      if (extDev(q) > extDev(pts) + 0.3) continue;
      pts = q; changed = true;
      if (globalThis.__PRP_DBG) console.log('[sq] 悬挂环对齐', ri, d0.toFixed(1));
    }
  }

  /* ===== D1c. 环端连键自转归位(2026-12-07, 用户红框第 2 处的同类窟窿) =====
   *   D1 是绕支点**公转**整棵子树 —— 可键方向只有一个, 公转会让两端同时偏同样的量,
   *   所以它只能做到"一端归位、另一端留多少算多少"。实测咪唑类: 五元环端 0°、苯环端 30°,
   *   画面上就是"连键斜插进苯环"。旧的 A 项只查"2 个同环邻居 + 非环取代基", 环-环连键
   *   两端都在环里 ⇒ 从来没有判据管过它。
   *   修法: 让偏差大的那一端**绕自身 ipso 原地自转** —— 正六边形转 30° 后每条边仍落在
   *   30° 网格上(六边形 60° 对称), 形状视觉不变, 却正好把该端的外角平分线转到位。
   *   这是唯一能"两端同时归位"的自由度。候选角两种, 取残差小的:
   *     (a) 30° 的整数倍 —— 保住六边形方正, 优先;
   *     (b) 精确 dev(限 ±12°, 即用户允许的"悬挂环可以斜") —— 仅当该子树里没有稠合六元环,
   *         否则那类环会整体歪掉、相位必崩。 */
  for (const L of linkPairs){
    if (L.order !== 1) continue;
    const _nr = v => ((v % 360) + 540) % 360 - 180;
    const _ang = (X, a, b) => Math.atan2(X[b][1]-X[a][1], X[b][0]-X[a][0]) * 180/Math.PI;
    /* 带符号偏差 = 连键方向 − 外角平分线方向 */
    const sdev = (X, u, v) => {
      const own = rings.filter(R => R.ring.includes(u) && !R.ring.includes(v));
      if (!own.length) return null;
      own.sort((p, q) => q.ring.length - p.ring.length);
      /* ★ 2026-12-14: D1c 的 30° 档只对六元环成立(60° 旋转对称)。五元环对称是 72°,
       *   转 30/36° 会把 ipso 端 108/126/126 压成 72/108/180(溴呋喃/溴噻吩截图)。 */
      if (own[0].ring.length !== 6) return null;
      const R = own[0];
      const ins = R.ring.filter(w => w !== u && adj[u].includes(w));
      if (ins.length !== 2) return null;
      const i1 = _ang(X, u, ins[0]), i2 = _ang(X, u, ins[1]);
      const bx = Math.cos(i1*Math.PI/180) + Math.cos(i2*Math.PI/180);
      const by = Math.sin(i1*Math.PI/180) + Math.sin(i2*Math.PI/180);
      if (Math.hypot(bx, by) < 1e-6) return null;
      const bis = Math.atan2(by, bx) * 180/Math.PI + 180;   // 和向量是内角平分线, 取反
      return _nr(_ang(X, u, v) - bis);
    };
    for (const [u, v] of [[L.a, L.b], [L.b, L.a]]){
      const dev = sdev(pts, u, v);
      if (dev === null || Math.abs(dev) < 3) continue;
      const S = reachSet(u, v);
      if (S.size > 90) continue;
      let hasCore6 = false;
      for (const R of rings){
        if (R.size !== 6 || !R.ring.some(a => S.has(a))) continue;
        if (rings.some(o => o !== R && o.ring.filter(a => R.ring.includes(a)).length >= 2)){ hasCore6 = true; break; }
      }
      /* 候选顺序 = 残差从小到大: 30° 整数倍优先(保方正), 不行再退到精确 dev(限 ±12°,
       *   代价是子树里的六元环整体歪 dev 度 —— 用户宁可见环歪一点也不接受"连键斜插")。 */
      const cands = [];
      const q30 = Math.round(dev/30)*30;
      if (Math.abs(q30) >= 3) cands.push(q30);
      /* 精确 dev 这档的放宽: 子树小(≤16 原子, 如一个吲哚/苯环)时允许任意角度 ——
       *   代价只是那个悬挂稠合体整体歪几度(相位残差), 而 30° 档若被交叉挡掉,
       *   就只剩"连键斜插"这一种结果, 用户明确说不可接受(BZT030025 27C 端 35°)。 */
      if ((Math.abs(dev) <= 12 || S.size <= 16) && Math.abs(dev - q30) > 1) cands.push(dev);
      cands.sort((p, q) => Math.abs(dev-p) - Math.abs(dev-q));
      let applied = null;
      const k0 = evalPts(pts);
      for (const dq of cands){
        const th = dq*Math.PI/180, ca = Math.cos(th), sa = Math.sin(th);
        const sx = pts[u][0], sy = pts[u][1];
        const q = pts.map(p => [p[0], p[1]]);
        for (const a of S){
          if (a === u) continue;
          const ux = pts[a][0]-sx, uy = pts[a][1]-sy;
          q[a] = [sx + ca*ux - sa*uy, sy + sa*ux + ca*uy];
        }
        /* 只卡"交叉增加"与"原子重叠新增": 角平分线是硬规则, 净空是软指标, 优先级不能倒过来。 */
        const k1 = evalPts(q);
        if (k1[0] > k0[0] || (k1[1] && !k0[1])) continue;
        applied = { q, dq }; break;
      }
      if (!applied) continue;
      pts = applied.q; changed = true;
      if (globalThis.__PRP_DBG) console.log('[sq] D1c', (u+1)+'-'+(v+1), 'dev', dev.toFixed(1),
        '→', applied.dq.toFixed(0), '残', (dev-applied.dq).toFixed(1));
    }
  }

  /* ★ 稠合体系末端六元环相位归位(2026-12-09, 用户圈 CC-Wa7QaFUb6/CC-hIQ51AXIw)
   *   与五元环稠合的苯环(苯并噻唑/苯并咪唑/吲哚的苯环部分)不进环图 BFS 的 order,
   *   B 段自转跳不过它, 相位停在 0°/10° —— 图上就是"这块没斜 60°"(片464 抽 600 条 27 例)。
   *   修法: 把**整棵稠合体系**绕它对外唯一连键的父端公转, 使六元环相位落到 TARGET=30°。
   *   整体刚性公转不改稠合结内部任何键长/键角/环内角; 始终用 evalPts 守卫硬指标。 */
  {
    const phOf = R => phaseOf(pts, rings[R].ring);
    for (const F of fusePairs){
      if (rings[F.i].size !== 5 && rings[F.j].size !== 5) continue;
      const r6 = rings[F.i].size === 6 ? F.i : (rings[F.j].size === 6 ? F.j : -1);
      if (r6 < 0) continue;
      const basePh = phOf(r6);
      if (Math.abs(wrap30(TARGET - basePh)) <= 1.5) continue;
      const inSys = new Set([...rings[F.i].ring, ...rings[F.j].ring]);
      /* 稠合体系对外连键: 恰有一端在体系内 */
      const links = linkPairs.filter(L => inSys.has(L.a) !== inSys.has(L.b));
      if (links.length !== 1) continue;
      const L = links[0];
      const pAtom = inSys.has(L.a) ? L.b : L.a;
      const ipso  = inSys.has(L.a) ? L.a : L.b;
      const S = reachSet(ipso, pAtom);
      if (S.size > 90) continue;
      const px = pts[pAtom][0], py = pts[pAtom][1];
      const k0 = evalPts(pts);
      let bestQ = null, bestPh = Math.abs(wrap30(TARGET - basePh));
      for (let k = -2; k <= 2; k++){
        const d = wrap30(TARGET - basePh) + k*60;
        const c = Math.cos(d*Math.PI/180), sn = Math.sin(d*Math.PI/180);
        const q = pts.map(p => [p[0], p[1]]);
        for (const w of S){
          const ox = pts[w][0]-px, oy = pts[w][1]-py;
          q[w] = [px + c*ox - sn*oy, py + sn*ox + c*oy];
        }
        const kk = evalPts(q);
        if (kk[0] > k0[0] || (kk[1] && !k0[1]) || (kk[2] && !k0[2]) || (kk[3] && !k0[3])) continue;
        const dev = Math.abs(wrap30(TARGET - phaseOf(q, rings[r6].ring)));
        if (dev < bestPh - 1e-9){ bestPh = dev; bestQ = q; }
      }
      if (bestQ && bestPh < 5){
        pts = bestQ; changed = true;
        if (globalThis.__PRP_DBG) console.log('[sq] 稠合相位 ' + basePh.toFixed(1) + '→' + phaseOf(pts, rings[r6].ring).toFixed(1));
      }
    }
  }

  /* ★★ 四配位中心(P/S)十字归位(2026-12-14, 用户圈出膦酸二乙酯"磷酸基角度好奇怪")。
   *   tetraX 豁免了网格吸附(见 runJobs 前说明), 但前置的净空/外推段仍会把个别键推歪
   *   —— 抽样 720 条含 P 记录, 仅豁免时仍有 25% 落在 75~88°、2.8% 落到 <45°。
   *   两条摆法, 都只做"绕 P 刚性旋转整个取代基子树"(键长/键角/环内角一概不动):
   *   ① 非环四配位(膦酸酯/砜): 母核侧锚定, =O 对位 180°, 两个烷氧基 ±90° 的十字;
   *   ② 环内四配位(DOPO 型, 两根环键已框死): 环外两键落到朝外角平分线 ±140°,
   *      把外侧 240° 三分(各 80°) —— 即 depictor 的原始摆法; 摆不开(取代基卡在
   *      两个苯环之间, 硬转必交叉)时退一步只把端基 =O 挪到最大空档中线。
   *   取舍一律以 evalPts 硬软指标(交叉/非键/贴键/净空)不倒退为门槛, 落位须 ±2° 到位。
   *   实测 720 条样本: 最小角中位 60.0°→90.0°, <60° 的从 4.0% 降到 0.4%, ≥88° 的从 18% 升到 80%。 */
  const tidyTetraX = () => {
    if (!tetraX.size) return;
    const dev = (x, y) => Math.abs(((x - y) % 360 + 540) % 360 - 180);
    const isRingEdge = (a, b) => ringEdge.has(Math.min(a,b) + ',' + Math.max(a,b));
    for (const p of tetraX){
      const nbs = adj[p].filter(w => elemOf(w) !== 'H');
      if (nbs.length !== 4) continue;
      const angOf = (q, w) => Math.atan2(q[w][1]-q[p][1], q[w][0]-q[p][0]) * 180/Math.PI;
      const info = [];
      for (const w of nbs){
        const S = new Set([w]); const st = [w];
        while (st.length){
          const v = st.pop();
          for (const x of adj[v]){ if (x === p || S.has(x)) continue; S.add(x); st.push(x); }
        }
        info.push({ w, S, ord: bOrder.get(p+','+w) || 1, el: elemOf(w) });
      }
      const rn = nbs.filter(w => isRingEdge(p, w));
      const plan = [];
      if (rn.length === 2){
        /* 环内四配位(P 在氧杂磷杂六元环里, DOPO 型): 两根环键被环框死(夹角 120),
         *   外侧 240° 由 =O 与取代基三分(各 80°) —— 即两根环外键落在朝外角平分线 ±140°
         *   的对称位上。这是 depictor/coordgen 的原始摆法, 也是最耐看的画法:
         *   任何"外键归到平分线"的规则在这里都会把 =O 挤到取代基旁边(实测 40°)。 */
        const exo = info.filter(t => rn.indexOf(t.w) < 0);
        if (exo.length !== 2) continue;
        if (exo.some(t => t.S.size > 30)) continue;
        const u1 = [pts[rn[0]][0]-pts[p][0], pts[rn[0]][1]-pts[p][1]];
        const u2 = [pts[rn[1]][0]-pts[p][0], pts[rn[1]][1]-pts[p][1]];
        const l1 = Math.hypot(u1[0], u1[1]) || 1, l2 = Math.hypot(u2[0], u2[1]) || 1;
        const bx = -(u1[0]/l1 + u2[0]/l2), by = -(u1[1]/l1 + u2[1]/l2);
        if (!(Math.hypot(bx, by) > 1e-6)) continue;
        const bis = Math.atan2(by, bx) * 180/Math.PI;
        const tA = bis + 140, tB = bis - 140;
        const a0 = angOf(pts, exo[0].w), a1 = angOf(pts, exo[1].w);
        if (dev(a0, tA) + dev(a1, tB) <= dev(a0, tB) + dev(a1, tA))
          plan.push({ t: exo[0], target: tA }, { t: exo[1], target: tB });
        else plan.push({ t: exo[0], target: tB }, { t: exo[1], target: tA });
      } else if (!inRing.has(p)){
        /* 非环四配位(膦酸酯/砜): 母核侧锚定, =O 对位 180°, 两个烷氧基 ±90° 的十字。 */
        info.sort((x, y) => y.S.size - x.S.size);
        const anchor = info[0];
        /* ★ 体积闸只管"会被转动"的子树 —— 锚原地不动, 拿锚的体积设闸等于大分子永远不修(2026-12-14)。 */
        if (info.some(t => t !== anchor && t.S.size > 24)) continue;
        const th = angOf(pts, anchor.w);
        const dbls = info.filter(t => t !== anchor && t.ord === 2 && t.S.size === 1 && t.el === 'O');
        const restA = info.filter(t => t !== anchor && dbls.indexOf(t) < 0);
        if (dbls.length === 2 && restA.length === 1){
          /* 磺酸/磺酸酯/磺酰胺: 带 H 的那根单键(–OH/–NH)与母核反位 180°, 两个 =O 上下 ±90 ——
           *   ChemDraw 画 Ar–SO3H 的标准摆法(OH 与 C–S 共线, 两个 =O 垂直)。 */
          plan.push({ t: restA[0], target: th + 180 }, { t: dbls[0], target: th + 90 }, { t: dbls[1], target: th - 90 });
        } else if (dbls.length === 1 && restA.length === 2){
          /* 膦酸酯/亚砜: =O 对位 180°, 另两根单键 ±90° 的十字。 */
          plan.push({ t: dbls[0], target: th + 180 });
          if (dev(angOf(pts, restA[0].w), th + 90) + dev(angOf(pts, restA[1].w), th - 90)
              <= dev(angOf(pts, restA[0].w), th - 90) + dev(angOf(pts, restA[1].w), th + 90))
            plan.push({ t: restA[0], target: th + 90 }, { t: restA[1], target: th - 90 });
          else
            plan.push({ t: restA[0], target: th - 90 }, { t: restA[1], target: th + 90 });
        } else if (dbls.length === 2 && restA.length === 2){
          /* 二取代砜: 锚 0°, 另一根 C 单键 ±90°, 两个 =O 占 180° 与余下的 ±90° 位(全 90)。 */
          plan.push({ t: dbls[0], target: th + 180 }, { t: restA[0], target: th + 90 }, { t: dbls[1], target: th - 90 });
        } else continue;
      } else continue;
      const base = evalPts(pts);
      const q = pts.map(r => [r[0], r[1]]);
      let moved = false;
      for (const it of plan){
        let d = it.target - angOf(q, it.t.w);
        d = ((d % 360) + 540) % 360 - 180;
        if (Math.abs(d) < 0.5) continue;
        const c = Math.cos(d*Math.PI/180), sn = Math.sin(d*Math.PI/180);
        for (const w of it.t.S){
          const ox = q[w][0]-q[p][0], oy = q[w][1]-q[p][1];
          q[w] = [q[p][0] + c*ox - sn*oy, q[p][1] + sn*ox + c*oy];
        }
        moved = true;
      }
      if (!moved) continue;
      /* 落位必须真的到位(±2°), 半截走位不如不走 */
      const okAll = plan.every(it => dev(angOf(q, it.t.w), it.target) <= 2);
      if (!okAll) continue;
      let k = evalPts(q), cand = q;
      if (k[0] > base[0] || (k[1] && !base[1]) || (k[2] && !base[2]) || (k[3] && !base[3])){
        /* 环内 P 的扇形摆不开(取代基卡在两个苯环之间, 硬转必然交叉)。退一步:
         *   只把端基 =O 挪到剩余三键最大空档的中线 —— 四配位 40° 挤角 → 60°, 且不动大基团。 */
        cand = null;
        {
          /* 兜底对环内/非环通用: 只把唯一那根端基 =O 挪到其余三键最大空档的中线。
           *   环内(DOPO) 40°→60°; 非环(膦酸酯) 60°→90°(三根单键里若有一对反位, 空档恰 180)。 */
          const one = info.filter(t => t.ord === 2 && t.S.size === 1 && t.el === 'O');
          const dbl = one.length === 1 ? one[0] : null;
          if (dbl){
            const others = nbs.filter(w => w !== dbl.w).map(w => ((angOf(pts, w) % 360) + 360) % 360)
              .sort((x, y) => x - y);
            let bestGap = -1, mid = 0;
            for (let i = 0; i < others.length; i++){
              const a0 = others[i], a1 = others[(i+1) % others.length] + (i + 1 === others.length ? 360 : 0);
              if (a1 - a0 > bestGap){ bestGap = a1 - a0; mid = (a0 + a1)/2; }
            }
            const q2 = pts.map(r => [r[0], r[1]]);
            let d = mid - angOf(pts, dbl.w);
            d = ((d % 360) + 540) % 360 - 180;
            q2[dbl.w] = [pts[p][0] + Math.cos((angOf(pts, dbl.w)+d)*Math.PI/180)*(Math.hypot(pts[dbl.w][0]-pts[p][0], pts[dbl.w][1]-pts[p][1])),
                         pts[p][1] + Math.sin((angOf(pts, dbl.w)+d)*Math.PI/180)*(Math.hypot(pts[dbl.w][0]-pts[p][0], pts[dbl.w][1]-pts[p][1]))];
            const k2 = evalPts(q2);
            if (!(k2[0] > base[0] || (k2[1] && !base[1]) || (k2[2] && !base[2]) || (k2[3] && !base[3]))){ cand = q2; k = k2; }
          }
        }
        if (!cand) continue;
      }
      pts = cand; changed = true;
    }
  };
  try { tidyTetraX(); } catch(e){ if (globalThis.__PRP_DBG) console.log('[sq] 四配位归位失败', e.message); }

  /* ★ 收口/收短会把链上杂原子又推离 120°(它们按净空外推, 不看角度) —— 这里在
   *   所有"位移类"段之后补跑一次, 只做角度归位、且仍受 evalPts 硬软指标约束。 */
  if (_fixChain120){ try { _fixChain120(); } catch(e){ if (globalThis.__PRP_DBG) console.log('[sq] 链角补跑失败', e.message); } }

  /* ===== 最终整图对齐(2026-12-07) =====
   *   后面几段(悬挂环对齐/收口/收短)都可能把整图带偏 —— BZT005251 实测: 终校转了 3° 之后,
   *   残留反而又变成 33(偏 3°), 18 条边全判不合格。这里在**所有段结束之后**再用与审计
   *   完全相同的口径(母核 6 元环每条边)校一次, 迭代到 ≤0.4°, 纯刚性旋转不改任何键角。 */
  if (fuse){
    for (let it = 0; it < 3; it++){
      let sD = 0, nD = 0;
      for (const R of rings){
        if (R.size !== 6) continue;
        if (!rings.some(o => o !== R && o.ring.filter(a => R.ring.includes(a)).length >= 2)) continue;
        for (let i = 0; i < R.ring.length; i++){
          const a = R.ring[i], b = R.ring[(i+1)%R.ring.length];
          let d = Math.atan2(pts[b][1]-pts[a][1], pts[b][0]-pts[a][0]) * 180/Math.PI % 30;
          if (d > 15) d -= 30; else if (d < -15) d += 30;
          sD += d; nD++;
        }
      }
      const dv = nD ? sD / nD : 0;
      if (Math.abs(dv) <= 0.4) break;
      pts = rotAll(pts, -dv, centroidOf(pts)); changed = true;
      if (globalThis.__PRP_DBG) console.log('[sq] 最终对齐', (-dv).toFixed(2), 'edges', nD);
    }
  }

  /* 收尾核对: 所有环相位必须等于 TARGET(±1.5) */
  if (globalThis.__PRP_DBG){
    const bad = [];
    rings.forEach((R, i) => {
      const ph = phaseOf(pts, R.ring);
      if (Math.abs(wrap30(ph - TARGET)) > 1.5) bad.push('R' + i + ':' + ph.toFixed(1));
    });
    console.log('[sq] rings', rings.length, 'link', linkPairs.length,
      'fuse', fuse ? 1 : 0, 'TARGET', TARGET, '残留', bad.join(',') || 'none');
  }

  /* ===== 统一整图倾斜 60°(2026-12-07 用户定则: "斜着 60 度挺好看且还显得图片更大,
   *   所有库的所有图片统一按这个角度") =====
   *   纯刚性旋转: 不改任何键长/键角/环内角/净空, 唯一变化是外接框 —— 竖着的分子转成
   *   对角线摆放, 框变宽 ⇒ molToSVG 的等比装箱放大 ⇒ 图面观感更大。
   *   30° 是 30° 网格的整数倍 ⇒ 环边仍落在 0/30/60/90 网格上, 方正判据(边界 mod 30)不受影响。 */
  const GLOBAL_TILT = 60;
  if (GLOBAL_TILT) { pts = rotAll(pts, GLOBAL_TILT, centroidOf(pts)); changed = true; }

  if (!changed) return blk;
  try { return _prpSetXY(blk, pts); } catch(e){ return blk; }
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
      try { mol.set_new_coords(true); blkE = mol.get_molblock(); } catch(e){ blkE = null; } _prpDbgONO(blkE, 'raw-E(before-lengthen)');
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
      _prpDbgCross(blk, 'crowd');
      /* 常规指标全过但带字母端基压在邻环键线上时, 追加"环系小角度旋转"候选(2026-11-28)。 */
      if (blk){ try { blk = _prpFixLabelGap(blk); } catch(e){} }
      _prpDbgCross(blk, 'labelgap');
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

      globalThis.__PRP_LASTLABELS = atomLabels || null;

      // 关键修正(2026-11-05, C=N 交叉双键): RDKit 写 molblock 时会把"未指定 E/Z 的双键"
      //   标成 stereo=3(either), 再解析回来画图就会画成**交叉双键**(两条线在中点交叉成 X)——
      //   肟 C=N、腙 C=N、查尔酮 C=C 等库全部中招。清掉键的 stereo 字段即可恢复平行双线;
      //   原子手性(楔形键)不在键块这一列, 不受影响。
      /* 骨架方正终段(2026-12-07 用户定则): 整图旋正 + 末端环只做 60° 整数倍转动,
       *   拥挤一律靠拉长系链疏散, 不扭官能团。 */
      /* ★ 2026-12-07 最后一道兜底: 方正终段「拥挤一律靠拉长系链疏散」会把 2,6-二乙基苯基
       *   的挂键拉到 3.45 倍(闸门 2.60 判死), 而收短又会撞回母核、无解。
       *   留一份方正之前的坐标: 方正版过不了闸门就退回它(再过一次滑动兜底), 谁达标用谁。 */
      const blkPreSquare = blk;
      if (blk){ try { blk = _prpSquareRings(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] squareRings failed', e.message); } }
      _prpDbgCross(blk, 'square');
      /* 硝基收口(2026-12-08): 几何归一 + 交叉自愈, 整体验收不过就退回, 见 _prpTidyNitro */
      if (blk){ try { blk = _prpTidyNitro(blk); } catch(e){} }
      _prpDbgCross(blk, 'nitrocross');
      if (blk){ try { blk = _prpFinalSlipRescue(blk); } catch(e){} }
      /* 过长系链收短(2026-12-08): 描绘器对 2,6-二硝基苯基一类会主动画到 3.58×中位,
       *   方正段沿用后落在 2.60× 压线。收短到 2.45 并允许围绕系链轴旋转悬挂基。 */
      if (blk){ try { blk = _prpShortenLongChains(blk, 2.45); } catch(e){} }
      _prpDbgCross(blk, 'shorten');
      try {
        if (blk && !_prpGateQuick(blk) && blkPreSquare){
          let alt = blkPreSquare;
          try { alt = _prpFinalSlipRescue(alt); } catch(e){}
          /* ★ 2026-12-08: 回退必须**端基不许更差**。原来只看 `_prpGateQuick`(硝基线是 ONO≥90/平分线≥155),
           *   而它把"方正前那版"换回来时, 会把 squareRings+tidyNitro 刚修好的硝基(120°/180°)
           *   换成压扁的 91°/165° —— 两者都算"合法", 于是 26 片全量里 136 条被判硝基构型。
           *   按用户铁律「角度第一」: 两个都合法时, 取硝基更正的那个, 哪怕净空差 0.01。 */
          /* ★ 端基不许更差**只在两版都过闸门时**生效。若当前版根本过不了 `_prpGateQuick`
           *   (净空/非键不达标), 回退本来就是救命通道 —— 这里再端基 veto 会把 511 片
           *   那批拥挤吖啶二酮全留在不合格态(实测 38 条抽样全挂)。 */
          {
            const okCur = _prpGateQuick(blk), okAlt = _prpGateQuick(alt);
            if (okAlt && (!okCur || _prpTermScore(alt) >= _prpTermScore(blk) - 1)) blk = alt;
          }
        }
      } catch(e){}
      /* 端基归位: 放在最后一步(方正/兜底都可能把端基带偏), 且自带指标守卫 */
      if (blk){ try { blk = _prpSnapCarbonyls(blk); } catch(e){} }
      _prpDbgCross(blk, 'snapC');
      /* 最后一道: 非键间距兜底(把对方所在悬挂基团微转 0.5~3°, 只求最近非键距离达标) */
      if (blk){ try { blk = _prpMinNBRescue(blk, 0.41); } catch(e){} }
      /* ★ 2026-12-12: 两个末端基团贴死（0.00~0.21），微转救不了，沿单键纯拉长分离 */
      /* 标签压线兜底(2026-12-08): 带字母原子 ↔ 非键合键段的垂距, `_prpMinNBRescue` 管不到。 */
      if (blk){ try { blk = _prpLabelGapRescue(blk, 0.40); } catch(e){} }
      _prpDbgCross(blk, 'minNB');
      /* ★ sp3 取代基分布修正(2026-12-08): 网格吸附会把异丙基两根甲基摆成 60/180(一条直线穿过碳)。
       *   必须排在"标签压线拉长"之后 —— 异丙基常被邻位 O 顶着, 原地转过去会撞(nb 0.21),
       *   先把那根键拉长腾出位置, 才轮得到把角度摆正。 */
      if (blk){ try { blk = _prpSp3Spread(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] sp3Spread failed', e.message); } }
      _prpDbgCross(blk, 'sp3');
      /* ★ 环外键归位到外角平分线(2026-12-08 用户:"最右上那个萘环键角不对")。
       *   纯平移取代基(不转它, 保住斜 60 度), 拥挤时拉长连接键疏散 —— 用户定则。
       *   放在旋正之前: 旋正是刚体, 先后不改角度; 但平移改 bbox, 先平移再旋正才对得上最终几何。 */
      if (blk){ try { blk = _prpBisectorSnap(blk, 6); } catch(e){} }
      /* ★ 羰基碳"两根 C 键被推成共线"修复: 平分线退化时 _prpSnapCarbonyls 会直接跳过,
       *   O 只能歪在 150°(闸门羰基白偏)。把非环那根刚性转到 120° 后再归位 O。 */
      if (blk){ try { blk = _prpFixCarbonylSpread(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] fixCarbonylSpread failed', e.message); } }
      /* ★ 端基补跑(2026-12-08): `_prpSnapCarbonyls` 首跑时若"归位会撞"就跳过, 而它后面
       *   还要拉长系链(=腾位置) —— 实测 CC-LS9z7HLjA 的酯羰基首跑会撞、终态不撞,
       *   61° 白偏就这么一路留到了闸门。这里在全部几何修复之后再补跑一次, 只在标签净空
       *   不跌破 min(原值, 0.42)−0.02 时采纳。 */
      if (blk){
        try {
          const b2 = _prpSnapCarbonyls(blk);
          if (b2 && b2 !== blk){
            const gp = x => {
              const P2 = _prpParseV2000(x), n2 = P2.nAtoms|0, q2 = _prpXYOf(P2);
              const l2 = _prpBondsOf(P2.bondLines, n2); if (!l2.length) return 9;
              const d2 = l2.map(([a,b]) => Math.hypot(q2[a][0]-q2[b][0], q2[a][1]-q2[b][1])).sort((p,q) => p-q);
              const m2 = d2[(d2.length/2)|0] || 1;
              return _prpLabelGapInfo(P2, q2, m2, _prpBuildAdj(P2.bondLines, n2), l2, 0.41).gap;
            };
            let g0 = 9, g1 = 9;
            try { g0 = gp(blk); } catch(e){}
            try { g1 = gp(b2); } catch(e){}
            if (!(g1 < Math.min(g0, 0.42) - 0.02)) blk = b2;
          }
        } catch(e){}
      }
      /* ★ 残留交叉的最后一级(2026-12-08 用户三级铁律的第②级: 挤就拉长个别键)。
       *   必须排在 `_prpBisectorSnap` 之后 —— 实测 CC-cM8MlHKVT/C C-R4hKaDtXZ 的交叉
       *   正是 bisSnap 平移 2,6-二乙基苯基时把下端乙基推进硝基的。 */
      if (blk){ try { blk = _prpLabelGapRescue(blk, 0.40); } catch(e){} }
      if (blk){ try { blk = _prpCrossEscape(blk); } catch(e){} }
      /* ★ 末次硝基收口(2026-12-08 全量): bisSnap/净空兜底还可能把平分线带到 150°,
       *   `_prpTidyNitro` 自带「交叉/非键/角度」整体验收, 不合格自动退回, 放最后不会破坏前面。 */
      if (blk){ try { blk = _prpTidyNitro(blk); } catch(e){} }
      /* 共线羰基整组修复: 必须先于 _prpFixCarbonylSpread, 后者只转一根 O, 救不了退化平分线。 */
      if (blk){ try { blk = _prpFixDegenerateCarbonyl(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] fixDegenerateCarbonyl failed', e.message); } }
      /* 末段羰基归位(2026-12-08 全量抽样): N-芳基上的 COOH 在前面几次归位时"归位会撞"被跳过,
       *   而 bisSnap/收短/硝基收口后几何已变, 这时不撞了 —— 抽样 3 条白偏 13~30° 全是这一族。
       *   其后的净空兜底会把这次归位压低的净空补回来。 */
      if (blk){ try { blk = _prpFixCarbonylSpread(blk); } catch(e){} }
      if (blk){ try { blk = _prpSnapCarbonyls(blk); } catch(e){} }
      /* ★ 2026-12-12: 双环取代羰基的平分线退化（两侧都在环里，上面两个修复都跳过）*/
      if (blk){ try { blk = _prpFixBiRingCarbonyl(blk); } catch(e){ if(globalThis.__PRP_DBG) console.log('[prp] fixBiRingCarbonyl failed',e.message); } }
      /* 净空兜底排在末次硝基收口之后: tidyNitro 把角度修好的同时可能把 CF3 族的净空压到 0.38,
       *   由这里补回; 反过来(先补净空再收口)则那族角度对了仍不合格。 */
      if (blk){ try { blk = _prpLabelGapRescue(blk, 0.40); } catch(e){} }
      _prpDbgCross(blk, 'crossEscape');
      /* ★ 超长联芳键收短: 必须在净空兜底之后(兜底会把系链键推长), 且在刚性旋正之前 */
      if (blk){ try { blk = _prpShrinkBiaryl(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] shrinkBiaryl failed', e.message); } }
      /* ★ 2026-12-12: 贴死原子兜底必须在所有几何修复之后（bisSnap/收口会把已分开的再推回去） */
      if (blk){ try { blk = _prpNearPairStretch(blk); } catch(e){ if(globalThis.__PRP_DBG) console.log('[prp] nearPairStretch failed',e.message); } }
      /* ★ 2026-12-12: 贴死拉伸兜底会把原本达标的标签净空重新压穿（实测 CC-37uAAhyy3
       *   O8↔C20–Cl21 从 ≥0.40 掉到 0.26），所以净空兜底必须在它之后再跑一次。 */
      if (blk){ try { blk = _prpLabelGapRescue(blk, 0.40); } catch(e){ if(globalThis.__PRP_DBG) console.log('[prp] final labelGapRescue failed',e.message); } }
      /* ★ 标签净空最后再兜一次(2026-12-08): `_prpLabelGapRescue` 原来排在 bisSnap **之前**,
       *   而 bisSnap 的 tier2 允许 net 空降到 0.32(tier1 是 0.42) —— 它采纳完可能留下
       *   gap 0.35 的卡, 后面没人再管, 闸门按 0.40 直接判死(实测 CF3+硝基那一族 4 条)。
       *   所以闸门口径的兜底必须放在全部几何修复之后。 */
      /* ★ 环外 sp² 尖角守卫(2026-12-13): 收短/净空兜底会把环外 C(=C) 的亚甲基碳推成尖角
       *   (CC-NxkqqP9ZL 实测 84.8°), 环角闸门查不到。放在所有几何修复之后、旋正之前, 自带闸门守卫。 */
      if (blk){ try { blk = _prpFixExocyclicSp2Angle(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] exocyclic fix failed', e.message); } }
      /* ★ 残余羰基白偏/端基压线收尾(2026-12-13): 只救当前过不了闸门的卡, 修完须 gate=true */
      if (blk){ try { blk = _prpFixResidualTerm(blk); } catch(e){ if (globalThis.__PRP_DBG) console.log('[prp] residual term fix failed', e.message); } }
      /* 母核朝向刚性旋正(2026-12-07h): 纯旋转, 不改任何键长/键角/交叉/净空 ⇒ 必须放在所有
       *   几何修复之后, 否则前面的"按角度打分"的修复会被它转成另一套基准。 */
      if (blk){ try { blk = _prpOrientCore(blk, W, H); } catch(e){} }
      _prpDbgCross(blk, 'orient');
      if (blk) blk = _prpClearBondStereo(blk);
      if (blk) globalThis.__PRP_LASTBLK = blk;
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
function _setLoadingText(t){ if (window.__bootHintStop) window.__bootHintStop(); const el = document.getElementById('loading-text'); if (el) el.textContent = t; }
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
 * (1+2+4+8+16=31s), 用户看到的就是"永远在转圈"。onProgress 用于大分片的字节进度。
 * ★ 2026-12-07f 加 cacheMode。原来这里写死 `cache:'force-cache'`, 对**大分片**是对的
 *   (URL 已带 ?v=<manifest.bytes> 内容指纹, 内容一变 URL 就变, cache-first 安全),
 *   但对**元数据**(manifest/stats/category_shards/preview 清单)是灾难:
 *   这三份每次发版都变、URL 不变, force-cache 会把浏览器里旧的那份一直用下去。
 *   实测后果(2026-12-07 用户截图): 下拉里有新库 PYRC-香豆素…, 但旧的 category_shards
 *   里没有它的映射 ⇒ 选库静默落到旧库 ⇒ "匹配 0 条" + 页脚还写着旧的总数。
 *   ⇒ 元数据一律 'no-cache'(每次向服务器用 ETag 验一下, 没变就 304, 几十字节)。 */
async function _fetchT(url, ms, onProgress, cacheMode){
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { cache: cacheMode || 'force-cache', signal: ctl.signal });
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
/* ★ 2026-12-11: gzip 分片支持。发布产物压到 <1GB 才能过 GitHub Pages 硬限，
 * 分片在 CI 里压成 products.N.json.gz；这里优先取 .gz 并用浏览器原生 DecompressionStream 解压。
 * 404 时回退未压缩的 products.N.json —— 本地开发/闸门/未重打包的部署照常工作。
 * 只解压分片，元数据与预览清单仍走 _fetchT 原文。 */
function _canGunzip(){
  return typeof DecompressionStream === 'function' && typeof ReadableStream === 'function' && typeof Response !== 'undefined';
}
async function _gunzipResponse(r){
  // 双保险：若 CDN/服务器已自动解压（Content-Encoding:gzip）或字节头不是 gzip(1f 8b)，
  // 直接返回原文，避免二次解压把正常 JSON 弄坏。
  const enc = (r.headers.get('content-encoding') || '').toLowerCase();
  if (enc.indexOf('gzip') >= 0 || enc.indexOf('deflate') >= 0 || enc.indexOf('br') >= 0) return r;
  const buf = await r.arrayBuffer();
  const u8 = new Uint8Array(buf);
  if (u8.length < 2 || u8[0] !== 0x1f || u8[1] !== 0x8b){
    return new Response(buf, { status: r.status, statusText: r.statusText });
  }
  const ds = new DecompressionStream('gzip');
  const dec = new Blob([buf]).stream().pipeThrough(ds);
  const blob = await new Response(dec).blob();
  return new Response(blob, { status: r.status, statusText: r.statusText });
}
async function _fetchShardGz(url, ms, onProgress){
  if (!_canGunzip()) return _fetchT(url, ms, onProgress);
  const gzUrl = url.replace(/(\.json)(\?.*)?$/, '.json.gz$2');
  if (gzUrl === url) return _fetchT(url, ms, onProgress);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const g = await fetch(gzUrl, { cache: 'force-cache', signal: ctl.signal });
    if (g.ok && g.body){
      // 进度按解压前的字节数近似（gzip 很小，秒级完成，进度意义不大）
      if (onProgress){
        const total = Number(g.headers.get('content-length')) || 0;
        onProgress(total || 1, total || 1);
      }
      return await _gunzipResponse(g);
    }
    if (g.status !== 404 && g.status !== 403) {
      // 非"文件不存在"的错误按原样返回，交给上层重试逻辑处理
      return g;
    }
  } catch(e){
    if (e && e.name === 'AbortError') throw new Error('TIMEOUT');
    // .gz 请求网络异常：回退未压缩分片
  } finally {
    clearTimeout(timer);
  }
  return _fetchT(url, ms, onProgress);
}
/* 通用 JSON gzip 加载（预览分片用）：优先 .gz，404 回退原文。 */
async function _fetchJsonGz(url, ms){
  if (!_canGunzip()) return _fetchT(url, ms);
  const gzUrl = url.replace(/(\.json)(\?.*)?$/, '.json.gz$2');
  if (gzUrl === url) return _fetchT(url, ms);
  // ★ 2026-12-14: gz 请求原来没有 signal, 慢网挂死就永远停在 loading。
  //   超时后回退未压缩原文(再走 _fetchT 的 ms 超时), 不再无限等待。
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, ms);
  try {
    const g = await fetch(gzUrl, { cache: 'force-cache', signal: ctl.signal });
    if (g.ok && g.body) return await _gunzipResponse(g);
    if (g.status !== 404 && g.status !== 403) return g;
  } catch(e){
    // ★ 超时就不再回退裸 .json: 线上只有 .gz, 回退必 404, 等于白等一个 ms 超时。
    //   直接抛给上层(预览→全量加载 / 分片→重试), 别让用户多等一轮。
    if (timedOut) throw new Error('TIMEOUT');
  }
  finally { clearTimeout(timer); }
  return _fetchT(url, ms);
}
async function _fetchShardWithRetry(name){
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++){
    try {
      const big = FULL_PROGRESS && FULL_PROGRESS.name === name;
      const r = await _fetchShardGz(_dataURL(name), 90000, big ? (got, total) => {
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
/* ★ 2026-12-13: 原来走 loadShards 串行 719 片且进度被丢弃(done 只赋给局部变量),
 *   用户看到的就是"正在补全结构检索所需数据…"一动不动。改为: 并发 4 路 + 显式进度,
 *   单片失败不阻塞整体(记进 FAILED_SHARDS), 末尾统一 _updateMeta。 */
window.ensureAllLoaded = async function ensureAllLoaded(forceText){
  if (!MANIFEST || !MANIFEST.shards) return;
  if (LOADED_SHARDS.size >= MANIFEST.shards.length) return;
  if (SHARD_LOADING) return SHARD_LOADING;
  if (forceText) _setLoadingText('正在补全全库数据…');
  const todo = MANIFEST.shards.filter(n => !LOADED_SHARDS.has(n));
  const total = todo.length;
  if (!total) return;
  let next = 0, done = 0;
  const bad = [];
  SHARD_LOADING = (async () => {
    const CONC = Math.min(4, total);
    const worker = async () => {
      for (;;){
        const k = next++;
        if (k >= total) return;
        const name = todo[k];
        try {
          const r = await _fetchShardWithRetry(name);
          const arr = await r.json();
          if (!_installShard(name, arr)) bad.push(name);
        } catch(e){ bad.push(name); }
        done++;
        if (done % 3 === 0 || done === total){
          _setStatus('正在补全全库数据… ' + done + '/' + total + ' 片'
            + (bad.length ? '（失败 ' + bad.length + '）' : ''));
        }
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));
    FAILED_SHARDS = bad;
    window.FAILED_SHARDS = bad;
    _updateMeta();
    return true;
  })().finally(() => { SHARD_LOADING = null; });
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
        const pres = await _fetchJsonGz('data/preview/' + pv.file + '?v=' + pv.v, 60000);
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

/* 旧索引提示条(2026-12-07f)。不阻断使用, 只说清"你现在看的是旧目录"。
 * 为什么必须显式提示: 旧索引里没有新库的映射 ⇒ 选那个库必然 0 条,
 * 而旧实现给的是"未找到匹配的产物, 换个关键词试试" —— 用户会以为库里真没有。 */
function _staleIndexBanner(info){
  try {
    if (document.getElementById('staleIdxBar')) return;
    const bar = document.createElement('div');
    bar.id = 'staleIdxBar';
    bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:99999;'
      + 'background:#7a2b2b;color:#fff;font:13px/1.6 -apple-system,"Microsoft YaHei",sans-serif;'
      + 'padding:8px 46px 8px 16px;box-shadow:0 2px 8px rgba(0,0,0,.35)';
    bar.innerHTML = '⚠ 本机浏览器里缓存的是<b>旧版库索引</b>（缓存 '
      + Number(info.got).toLocaleString() + ' 条 / 服务器 ' + Number(info.want).toLocaleString()
      + ' 条）。新上的库会<strong>搜不到（匹配 0 条）</strong>。请按 <b>Ctrl+F5</b>（或 Shift+刷新）强制刷新一次。';
    const x = document.createElement('span');
    x.textContent = '✕';
    x.style.cssText = 'position:absolute;right:14px;top:6px;cursor:pointer;font-size:15px;opacity:.85';
    x.onclick = () => bar.remove();
    bar.appendChild(x);
    document.body.appendChild(bar);
  } catch(e){}
}

async function load(){
  const loadingText = document.getElementById('loading-text');
  // 四份轻量元数据 (manifest 12KB + stats 21KB + category_shards 48KB + preview 37KB)。
  // ★ 2026-12-14: 原来四个请求**串行**, 慢网实测合计 ~35s(单 category_shards 就 13s),
  //   页面一直停在"正在加载结构引擎…"; 且超时只有 15s, category_shards 稍慢就超时 ⇒
  //   CATMAP=null ⇒ legacy 回退去取线上不存在的 products.json ⇒ 整页加载失败。
  //   改为 Promise.all 并行(总耗时 = 最慢那一个 ~13s), 超时放宽到 30s。
  const _meta = async (u) => { try { const r = await _fetchT(u, 30000, null, 'no-cache'); return (r && r.ok) ? await r.json() : null; } catch(e){ return null; } };
  const [mani, stat, catm, prev] = await Promise.all([
    _meta('data/products.manifest.json'),
    _meta('data/stats.json'),
    _meta('data/category_shards.json'),
    _meta('data/preview/manifest.json')
  ]);
  MANIFEST = mani;
  STATS_GLOBAL = stat;
  CATMAP = catm;
  PREVIEW_MANIFEST = prev;
  LIBRARY_ORDER = (STATS_GLOBAL && Array.isArray(STATS_GLOBAL.library_order)) ? STATS_GLOBAL.library_order : [];

  // 无映射文件(旧部署)则回退: 一次性全量加载, 行为与旧版一致
  let legacy = false;
  // 暴露给控制台排障(哪个库有预览片、分片怎么映射), 只读用途
  window.PREVIEW_MANIFEST = PREVIEW_MANIFEST;
  window.__CATMAP = CATMAP;
  if (!MANIFEST || !MANIFEST.shards || !CATMAP || !CATMAP.shardOffsets){ legacy = true; }

  /* ★ 2026-12-07f 陈旧索引自检。
   *   category_shards 与 stats 是同一版发布的产物, 总数必须相等(总库记录数)。
   *   不等 ⇒ 浏览器里至少有一份是旧副本 ⇒ 下拉可能出现"有库但没有映射"的新库,
   *   选它就必然 0 条且没有任何提示(2026-12-07 用户截图就是这个)。
   *   现在直接把话说清楚, 不让用户自己猜。 */
  if (!legacy && STATS_GLOBAL && STATS_GLOBAL.total && CATMAP.count !== STATS_GLOBAL.total){
    CATMAP_STALE = { got: CATMAP.count, want: STATS_GLOBAL.total };
    _staleIndexBanner(CATMAP_STALE);
  }

  TOTAL_COUNT = legacy ? (MANIFEST ? MANIFEST.count : 0) : CATMAP.count;
  DATA = new Array(TOTAL_COUNT);
  BLOBS = new Array(TOTAL_COUNT);
  ATOM_CNT = new Array(TOTAL_COUNT);

  if (legacy){
    // ★ 2026-12-14: 线上已无 products.json(全分片)。元数据 30s 仍读不到 = 网络故障,
    //   不该再 fetch 一个必 404 的文件让整页失败。给出可操作的提示。
    _setLoadingText('索引加载失败（网络过慢或不稳定），请刷新重试；反复失败请检查网络后强制刷新（Ctrl+F5）');
    throw new Error('元数据索引读取失败（网络超时或不稳定）');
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
      // ★ 慢网可感知: 预览下载期间每秒刷新已等待秒数, 不让用户以为死机。
      const tStart = Date.now();
      const hint = setInterval(() => {
        const s = Math.floor((Date.now() - tStart) / 1000);
        _setLoadingText(`正在加载「${def}」预览（${(pv.n || 0).toLocaleString()} 条）… ${s}s`
          + (s >= 8 ? '（网络较慢，请稍候）' : ''));
      }, 1000);
      try {
        _setLoadingText(`正在加载「${def}」预览（${(pv.n || 0).toLocaleString()} 条）…`);
        const pres = await _fetchJsonGz('data/preview/' + pv.file + '?v=' + pv.v, 60000);
        if (!pres.ok) throw new Error('HTTP ' + pres.status);
        const arr = await pres.json();
        clearInterval(hint);
        if (_installPreview(pvShard, arr)){
          _buildCatFilter();
          _updateMeta();
          document.getElementById('loading').style.display = 'none';   // 首屏立即放行
          _loadFullInBackground(def);
          return TOTAL_COUNT;
        }
        throw new Error('预览片装了 0 条');
      } catch(e){
        clearInterval(hint);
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
/* ★ 2026-12-14: 关键词检索默认跨全库。
 * 首屏下拉停在默认库只是"浏览定位", 不代表用户想限定范围。用户一旦输入关键词,
 * 若没主动选过库(USER_PICKED_CAT=false)且下拉仍是默认库, 就自动切到"全部分类"
 * 走两段式跨全库检索, 否则只搜当前库会漏结果(实测「5-氨基间苯二甲酸」当前库 621 / 全库 16,004)。
 * 用户主动从下拉选库后 USER_PICKED_CAT=true, 之后严格在所选库内检索。 */
let USER_PICKED_CAT = false;
async function search(){
  // 首屏/切库是否需要等完整分片, 由"当前库有没有预览片"自动决定(见下面 pvOnly), 不再需要开关参数
  const mySeq = ++SEARCH_SEQ;
  const t0 = performance.now();
  try {
    window.SIM_MAP = {};   // 文本检索时清除结构检索遗留的相似度标注
    const q = document.getElementById('search').value.trim().toLowerCase();
    const sel = document.getElementById('catFilter');
    let cat = sel.value;
    const terms = q.split(/\s+/).filter(Boolean);
    const isCodeQuery = q.startsWith('cc-');   // 以 CC- 开头视为产品代码精确/前缀检索

    // ★ 关键词默认跨全库: 有关键词、用户没主动选过库、且下拉停在默认库 →
    //   自动切到"全部分类", 让下面的两段式分支补全全库并扩展结果。
    //   只在"确有关键词"时触发: 首屏/切库空关键词保持原样, 不拉全部分片。
    if (terms.length && !USER_PICKED_CAT && cat){
      cat = '';
      sel.value = '';
      if (CURRENT_SCOPE) CURRENT_SCOPE = '';
    }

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
      /* ★ 2026-12-07f: 另一半漏洞同理 —— 这个库在本地旧索引里**根本没有映射**时,
       *   need 会是空数组, 后面的"坏分片"检查也就无从触发, 最后照样静默 0 条。
       *   先在这里拦一道, 把"缓存旧"和"库里真没有"分开说。 */
      if (CATMAP && CATMAP.byCategory && !CATMAP.byCategory[cat]){
        _setStatus('「' + cat + '」不在本机缓存的库索引里（缓存是旧版），所以一条也搜不到。'
          + '请按 <b>Ctrl+F5</b> 强制刷新后重试。');
        _staleIndexBanner(CATMAP_STALE || { got: CATMAP.count, want: (STATS_GLOBAL && STATS_GLOBAL.total) || CATMAP.count + 1 });
        return;
      }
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
          // ★ 2026-12-14 修正: 原写 `if (mySeq === SEARCH_SEQ) return` —— 序号未被覆盖(即无新输入)
          //   时反而放弃重搜, 全库补全后结果永远停在部分分片(关键词跨全库时只出默认库那几十条)。
          //   改用"当前状态"判定, 不依赖 mySeq: 下载 6.8GB 期间用户可能又输入过, 最后那次 search
          //   因 _bgLoading=true 没注册自己的 then, 若按旧序号 return 结果就停在部分分片。
          //   只要此刻仍是"有关键词 + 全部分类 + 未主动选库", 就重搜扩展到全库。
          //   重搜时 needFull=false, 不会再启动 ensureAllLoaded, 无循环风险。
          const nowQ = document.getElementById('search').value.trim();
          const nowCat = document.getElementById('catFilter').value;
          if (nowQ && !nowCat && !USER_PICKED_CAT) search();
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
    const allDone = !cat && LOADED_SHARDS.size >= MANIFEST.shards.length;
    const scopeHint = pvOnly
      ? ' · 首屏预览 ' + pvNow.toLocaleString() + ' 条（完整库后台下载中，到齐自动刷新）'
      : (!cat && LOADED_SHARDS.size < MANIFEST.shards.length)
        ? ' · 已载 ' + LOADED_SHARDS.size + '/' + MANIFEST.shards.length + ' 分片'
          + (terms.length ? '（后台补全中，稍后自动扩展到全库）' : '（输入关键词或选类别以扩展）')
        : allDone && terms.length
          ? ' · <b style="color:#2a7">全库检索</b>（' + MANIFEST.shards.length + ' 片已全部载入）'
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
/* 试剂字段里的 SMILES 不上卡片(2026-12-07 用户要求: 只留名称 + CAS)。
 * 原始 a 形如 "2,4-二氯苯甲酸 (CAS 50-84-0, OC(=O)c1ccc(Cl)cc1Cl); 3-氨基-1H-1,2,4-三唑 (CAS 61-82-5, Nc1n[nH]cn1)"
 * → "2,4-二氯苯甲酸 (CAS 50-84-0); 3-氨基-1H-1,2,4-三唑 (CAS 61-82-5)"。
 * ★ 只删"看起来像 SMILES"的尾段。全库有 44,000 条是
 *   "H₂O (P–O–C 环水解开环, 80–95 °C)" 这类注释, 逗号后不是 SMILES, 一刀切会删掉说明文字。
 * 判据: 纯 ASCII 的 SMILES 字符集 + 至少含 = # [ ] ( ) @ + 之一, 或含数字且含小写芳香原子。
 *   "80–95 °C"(含 ° –) / "98%"(无 =#()@+ 无小写) / "AR" 都不会被误判。 */
function _stripReagentSmiles(a){
  if (typeof a !== 'string' || a.indexOf(', ') < 0) return a;
  const isSmiles = t => /^[A-Za-z0-9@+\-\[\]()=#$:\/\\%.*]+$/.test(t)
    && (/[=#\[\]()@]/.test(t) || (/\d/.test(t) && /[a-z]/.test(t)));
  return a.split('; ').map(p => {
    const close = p.lastIndexOf(')');
    if (close < 0) return p;
    const cut = p.lastIndexOf(', ');
    if (cut < 0 || cut > close) return p;
    return isSmiles(p.slice(cut + 2, close).trim()) ? p.slice(0, cut) + ')' : p;
  }).join('; ');
}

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
  const reagents = r.a ? `<div class="kv"><span class="k">试剂</span><span>${escapeHTML(_stripReagentSmiles(r.a))}</span></div>` : '';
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
  /* 2026-12-09: 卡片不再显示"来源"行(用户要求), 数据 r.r 仍保留供"来源库"检索用 */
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
      // ★ 2026-12-14: WASM 慢网要 30+s, 别留 24 个空白"加载中"。先给分子式/名称,
      //   RDKit 就绪后 initRDKit 会 render() 一次性补画结构式。
      node.innerHTML = `<div class="noimg struct-pending">结构引擎加载中…<br><b>${fmtFormula(r.f||'')}</b></div>`;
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
    `<option value="${v}"${sizes.includes(PER_PAGE) && v === PER_PAGE ? ' selected' : ''}>${v}</option>`).join('');
  // 下拉给常用档，输入框收任意值（两者互通：选了档就同步进输入框，手填后下拉显示空档）
  let html = `<span class="pgsize-wrap">每页 `;
  html += `<select id="pageSize" class="pgsize"><option value=""${sizes.includes(PER_PAGE)?'':' selected'}>自定义</option>${selOpts}</select>`;
  html += `<input id="pageSizeNum" class="pgnum" type="number" min="1" max="5000" step="1" value="${PER_PAGE}" aria-label="每页条数"> 条</span>`;
  html += `<button id="prev"${page<=0?' disabled':''}>上一页</button>`;
  html += `<span class="pginfo">第 <input id="pageNum" class="pgnum" type="number" min="1" max="${pages}" step="1" value="${page+1}" aria-label="跳到第几页"> / ${pages} 页 · 显示 ${start+1}-${end} / ${total.toLocaleString()}</span>`;
  html += `<button id="next"${page>=pages-1?' disabled':''}>下一页</button>`;
  pager.innerHTML = html;
  // 每页：下拉选档
  const ps = document.getElementById('pageSize');
  if (ps) ps.onchange = () => {
    if (!ps.value) return;                       // “自定义”不改变条数
    setPageSize(parseInt(ps.value, 10));
  };
  // 每页：手填数字（回车或失焦都生效）
  const psn = document.getElementById('pageSizeNum');
  if (psn){
    psn.onkeydown = e => { if (e.key === 'Enter'){ e.preventDefault(); psn.blur(); } };
    psn.onchange = () => setPageSize(parseInt(psn.value, 10));
  }
  // 跳页：输入页码（回车或失焦都生效）
  const pn = document.getElementById('pageNum');
  if (pn){
    pn.onkeydown = e => { if (e.key === 'Enter'){ e.preventDefault(); pn.blur(); } };
    pn.onchange = () => {
      const n = parseInt(pn.value, 10);
      if (!Number.isFinite(n) || n < 1 || n > pages){ pn.value = page + 1; return; }
      if (n - 1 === page) return;
      page = n - 1; render(); window.scrollTo({top:0,behavior:'smooth'});
    };
  }
  const prev = document.getElementById('prev');
  const next = document.getElementById('next');
  if (prev && page > 0) prev.onclick = () => { page--; render(); window.scrollTo({top:0,behavior:'smooth'}); };
  if (next && page < pages-1) next.onclick = () => { page++; render(); window.scrollTo({top:0,behavior:'smooth'}); };
}
function setPageSize(n){
  if (!Number.isFinite(n) || n < 1) return;
  PER_PAGE = Math.min(5000, Math.ceil(n));   // 上限 5000，防一次渲染过多卡片卡死
  page = 0; render();
}

/* ---------- 启动 ---------- */
window.addEventListener('DOMContentLoaded', async () => {
  try{
    await load();
  }catch(e){
    document.getElementById('loading-text').textContent = '数据加载失败：' + e.message;
    console.error(e);
    return;
  }
  document.getElementById('loading').style.display = 'none';
  // ★ 2026-12-15: 首屏已放行(卡片先显示分子式占位), 现在才开始下 7MB WASM,
  //   不再和首屏必需资源争带宽。RDKit 就绪后 initRDKit 内 render() 补画结构式。
  kickRDKit();
  document.getElementById('search').addEventListener('input', debounce(search, 180));
  document.getElementById('catFilter').addEventListener('change', () => {
    USER_PICKED_CAT = true;   // 用户主动选库后, 关键词检索严格限定在该库, 不再自动跨全库
    search();
  });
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
