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
// 首屏静态结构式: code -> "data/preview/svg/<code>.svg?v=<指纹前8>" 的映射。
// 由 gen_firstscreen_svg.js 生成; 加载失败则回退 wasm 实时渲染, 不影响功能。
let STATIC_SVG = null;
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
// ★ 2026-12-15e: 恢复脚本顶部立即初始化, 与 preload 衔接并行下载 wasm。
//   app.js 已瘦到 53KB, wasm 并行不再拖慢首屏; 撤销版导致非 Edge 浏览器图几分钟出不来。
//   放行后那处 kickRDKit() 保留作幂等兜底(_rdkitInitStarted 防重复)。
kickRDKit();


/* 兜底: render.js(416KB渲染器)后台异步加载, 未就绪前 molToSVG 不存在。
 * 这里给一个最小实现返回 null, drawStructures 会显示"结构渲染中"占位;
 * render.js 加载完覆盖本函数并触发 render() 补画。 */
window.molToSVG = window.molToSVG || Object.assign(function(){ return null; }, { __stub: true });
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
        // ★ 2026-12-15: 静态 SVG 清单(~1KB)与预览片并行拉, 不增加串行等待。
        //   首屏 24 张卡片直接贴预渲染图, 不等 wasm/渲染器下载。
        const staticP = (async () => {
          try {
            const r = await _fetchT('data/preview/svg/manifest.json', 15000, null, 'no-cache');
            if (r && r.ok){
              const m = await r.json();
              if (m && m.items && m.renderSha1){
                const v = m.renderSha1.slice(0, 8);
                const map = {};
                m.items.forEach(it => { map[it.code] = 'data/preview/svg/' + it.file + '?v=' + v; });
                STATIC_SVG = map;
              }
            }
          } catch(e){ /* 清单拿不到就回退 wasm 实时渲染 */ }
        })();
        const pres = await _fetchJsonGz('data/preview/' + pv.file + '?v=' + pv.v, 60000);
        await staticP;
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
    // ★ 2026-12-15f: molToSVG 可能是 app.js 的兜底(__stub=true, render.js 416KB 还没下完),
    //   也可能是真身。兜底或 RDKit 未就绪都必须显示"加载中", 不能误报"渲染失败"——
    //   之前兜底也算 function, RDKit 一就绪就走真渲染分支返回 null => 满屏"结构渲染失败"。
    // ★ 2026-12-15: 首屏 24 张若有预渲染静态 SVG, 直接 <img> 贴出, 完全不等 wasm/渲染器。
    //   清单未加载/该 code 不在清单里/加载失败 -> 继续走下面的实时渲染路径。
    const staticSrc = STATIC_SVG && STATIC_SVG[r.code];
    if (staticSrc){
      node.innerHTML = `<img class="struct-static" src="${staticSrc}" alt="${(r.n||'').replace(/"/g,'&quot;')}">`;
      return;
    }
    const stub = typeof molToSVG === 'function' && molToSVG.__stub;
    if (r.s && RDKit && typeof molToSVG === 'function' && !stub){
      const svg = molToSVG(r.s);
      node.innerHTML = svg ? svg : `<div class="noimg">结构渲染失败<br>${fmtFormula(r.f||'')}</div>`;
    } else if (r.s && (!RDKit || stub)){
      // WASM / render.js 任一未就绪: 先给分子式/名称, 就绪后自动 render() 补画。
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
