/* 结构检索 Worker —— 全库扫描的真并行执行单元（2026-12-14）
 *
 * 为什么要有这个文件：整库 1033 万条、单条匹配实测 0.11 ms，全在主线程排队就是 30 分钟，
 *   而机器有 8–12 个核只用了 1 个。这里每个 Worker 领一批分片，自己下载→解压→解析→匹配，
 *   只把「命中行」回传给主线程（主线程只管装进 DATA 和画卡片），界面全程不参与计算。
 *
 * 代价与边界：
 *  - 每个 Worker 各载一份 RDKit WASM（约 7.4 MB 下载、数十 MB 内存），所以主线程按核数/内存封顶 ≤6；
 *  - 回传的是完整命中记录（不是编号）：主线程渲染卡片要靠 DATA[idx] 里的 n/f/s/code 等字段；
 *  - 取消 = 主线程 terminate 全部 Worker，不做协作式退出（重活都在 worker 里，直接掐最干净）。
 *
 * 协议（主线程 → worker）
 *   {type:'init', smarts, elem, exact, cache}  初始化 RDKit 并解析查询; 回 {type:'ready', qh}
 *   {type:'job', name, url, off, cnt, cat}     扫一片（cat 非空 = 只认该库的记录，当前库模式）;
 *                                              回 {type:'done', name, hits:[[idx,rec]], rows, own, ms}
 *                                         或 {type:'fail', name, status}
 *
 * ★ 匹配判据必须与 search/structsearch.js 的 matchOne 完全一致（必要条件预筛 + RDKit 精确判）；
 *   这里刻意复制一份而不是共享：worker 里没有主线程的 DATA/ATOM_CNT，共享反而要加一堆分支。
 */
'use strict';

importScripts('lib/rdkit/RDKit_minimal.js');

let RDKit = null;
let QMOL = null;
let QH = 0;
let QE = null;
let QEXACT = false;
let STOP = false;

/* ---------- 与主线程一致的判据工具 ---------- */
const FORMULA_RE = /([A-Z][a-z]?)(\d*)/g;
function parseFormulaElements(f){
  const m = {};
  if (!f) return m;
  FORMULA_RE.lastIndex = 0;
  let mm;
  while ((mm = FORMULA_RE.exec(f)) !== null){
    const el = mm[1];
    if (el === 'H') continue;
    const c = mm[2] ? parseInt(mm[2], 10) : 1;
    m[el] = (m[el] || 0) + c;
  }
  return m;
}
function elemSuperset(f, qe){
  if (!qe) return true;
  const m = parseFormulaElements(f);
  for (const e in qe){ if ((m[e] || 0) < qe[e]) return false; }
  return true;
}
function heavyOf(f){
  const s = f || '';
  let ac = 0;
  FORMULA_RE.lastIndex = 0;
  let m;
  while ((m = FORMULA_RE.exec(s)) !== null){ if (m[1] === 'H') continue; ac += (m[2] ? parseInt(m[2], 10) : 1); }
  return ac;
}
/* cat: 「当前库」模式传库名 —— 分片是混库切片的（一片 3 万条、平均属于 6 个库），
 * 按分片范围查一个 40 万条的库要过 420 万条，只有 1/10 属于本库；先比 g 再解析，
 * 顺序很关键：字符串比较比 SMILES→分子图（0.158 ms/条）便宜上千倍。 */
function matchRec(r, cat){
  if (!r || !r.s) return false;
  if (cat && r.g !== cat) return false;
  if (heavyOf(r.f) < QH) return false;      // 子结构模式: 母体重原子数不可能少于片段
  if (!elemSuperset(r.f, QE)) return false;
  let mol = null;
  try { mol = RDKit.get_mol(r.s); } catch(e){ return false; }
  if (!mol) return false;
  let hit = false;
  try {
    const res = JSON.parse(mol.get_substruct_match(QMOL));
    const n = (res && res.atoms) ? res.atoms.length : 0;
    hit = QEXACT ? (n === QH) : (n > 0);     // ★ 与主线程 matchOne 同口径：完全相同要原子数相等
  } catch(e){ hit = false; }
  try { mol.delete(); } catch(e){}
  return hit;
}

/* ---------- 本机分片缓存（Cache API，仅当用户在面板里勾选时启用） ----------
 * 为什么值得：全库 1.3 GB 的 .gz 每次都要从 CDN 重下，链路一抖速度就掉一半；
 *   缓存后第二次扫描完全不走网络，只剩 CPU（约 2 分钟）。
 * 为什么默认关：这 1.3 GB 占的是用户自己的磁盘，手机上不合适 —— 由用户显式勾选。
 * 生命周期：键 = 带 ?v=<manifest.bytes> 的 .gz URL，分片内容一变 URL 就变，旧条目自然失效；
 *   用户可在面板点"清理缓存"整批删除（caches.delete）。 */
const CACHE_NAME = 'cocrystal-scan-gz-v1';
let CACHE_ON = false;
let _cache = null;
let _cacheDead = false;

async function getCache(){
  if (!CACHE_ON || _cacheDead || typeof caches === 'undefined') return null;
  if (_cache) return _cache;
  try { _cache = await caches.open(CACHE_NAME); } catch(e){ _cacheDead = true; _cache = null; }
  return _cache;
}
/* 缓存里存的是**原始 .gz 字节**（服务端没给 Content-Encoding），读回来要自己解 */
async function decodeCachedGz(buf){
  const u8 = new Uint8Array(buf);
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b){
    const txt = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    return JSON.parse(txt);
  }
  return JSON.parse(new TextDecoder('utf-8').decode(buf));
}

/* ---------- 取片: 缓存 → .json.gz → 未压缩 回退 ---------- */
async function fetchShard(url, ms){
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 45000);
  const gzUrl = url.replace(/(\.json)(\?.*)?$/, '.json.gz$2');
  try {
    const cache = (gzUrl !== url) ? await getCache() : null;
    if (cache){
      try {
        const hit = await cache.match(gzUrl);
        if (hit) return await decodeCachedGz(await hit.arrayBuffer());
      } catch(e){ /* 缓存读失败就当没缓存, 走网络 */ }
    }
    if (gzUrl !== url){
      const g = await fetch(gzUrl, { cache: 'force-cache', signal: ctl.signal });
      if (g.ok){
        // ★ 必须在消费 body 之前 clone: 一份进缓存, 一份解压用
        if (cache){
          try { await cache.put(gzUrl, g.clone()); }
          catch(e){
            CACHE_ON = false; _cacheDead = true;
            self.postMessage({ type: 'cachewarn', error: String((e && e.name) || e) });
          }
        }
        const enc = (g.headers.get('content-encoding') || '').toLowerCase();
        if (enc.indexOf('gzip') >= 0) return await g.json();     // CDN 已解压, 直接当 JSON 读
        const buf = await g.arrayBuffer();
        const u8 = new Uint8Array(buf);
        if (u8.length < 2 || u8[0] !== 0x1f || u8[1] !== 0x8b){
          return JSON.parse(new TextDecoder('utf-8').decode(buf));   // 服务器把 .gz 当明文发了
        }
        const txt = await new Response(
          new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
        return JSON.parse(txt);
      }
      if (g.status !== 404 && g.status !== 403) throw new Error('HTTP ' + g.status);
    }
    const r = await fetch(url, { cache: 'force-cache', signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } catch(e){
    if (e && e.name === 'AbortError') throw new Error('TIMEOUT');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};

  if (msg.type === 'init'){
    try {
      RDKit = await initRDKitModule({ locateFile: (f) => 'lib/rdkit/' + f });
      CACHE_ON = !!msg.cache;
      QMOL = RDKit.get_qmol(msg.smarts);
      QH = QMOL.get_num_atoms();
      QE = msg.elem || null;
      QEXACT = !!msg.exact;
      self.postMessage({ type: 'ready', qh: QH });
    } catch(e){
      self.postMessage({ type: 'initerr', error: String((e && e.message) || e).slice(0, 200) });
    }
    return;
  }

  if (msg.type === 'stop'){ STOP = true; return; }

  if (msg.type === 'job'){
    if (STOP || !RDKit || !QMOL){ self.postMessage({ type: 'fail', name: msg.name, status: 'not-ready' }); return; }
    const t0 = performance.now();
    let arr = null;
    try { arr = await fetchShard(msg.url, 45000); }
    catch(e){
      self.postMessage({ type: 'fail', name: msg.name, status: String((e && e.message) || e).slice(0, 40) });
      return;
    }
    const off = msg.off, cnt = msg.cnt;
    const n = Math.min(arr.length, cnt);
    const hits = [];
    let own = 0;
    for (let i = 0; i < n; i++){
      const r = arr[i];
      if (!r) continue;
      if (msg.cat && r.g !== msg.cat) continue;   // 别的库的记录连 RDKit 都不必碰
      own++;
      if (matchRec(r, msg.cat)) hits.push([off + i, r]);
    }
    self.postMessage({ type: 'done', name: msg.name, hits, rows: n, own, ms: Math.round(performance.now() - t0) });
    return;
  }
};
