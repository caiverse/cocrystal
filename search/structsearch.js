/* 结构检索（子结构 / 完全相同 / 相似度 Top-N）—— 基于站内已有 RDKit WASM, 纯前端、无服务器
 * 依赖 app.js 提供的全局: DATA, RDKit, MATCHED, FILTERED, page, PER_PAGE, applySort(), render()
 * 与 ATOM_CNT（每条记录重原子数）。
 *
 * 性能约定:
 *  - 所有长循环按时间切片: 每 ~24ms 让出主线程一次并刷新进度条, 页面不卡死;
 *  - 候选分子对象用完立即 delete(), 避免 WASM 堆内存无限增长(此前假死的根因之一);
 *  - 相似度用 2048 位查表(Uint8Array)代替逐位二分, 快一个数量级;
 *  - 运行中"结构检索"按钮变为"取消检索", 可随时中止。
 *
 * ★★ 2026-12-13 按需取片重构（用户指令"你按需搜索吧"）:
 *   旧实现每次检索先 ensureAllLoaded() 串行下载全库 700+ 分片(6.8 GB), 界面无进度 => 假死。
 *   现按"范围"单选分两种:
 *     ① 当前库: 只加载下拉框选定分类的分片(通常 1–13 片), 秒级完成;
 *     ② 全库:   流式逐片扫描 —— 拉一片→匹配→只留命中行、其余立即释放, 进度与剩余时间可见。
 *   ★ 不能用 Morgan 位集包含做子结构预筛: 子结构原子的 r=2 环境只含片段内侧邻居,
 *     母体同原子多挂取代基后位就不同 => 位集不包含。2026-12-13 实测裸苯环漏 89%(29589→3174)、
 *     吡啶/苯并三唑漏 100%。故预筛只保留数学上的必要条件: 重原子数 >= 查询 + 元素集超集
 *     （实测零漏召回，压缩率 4%–62%，取决于查询特异性）。
 */
'use strict';

let FP_READY = false;
let FP_N = 0;
let FP_OFFSETS = null;     // Uint32Array(N+1)
let FP_BITS = null;        // Uint16Array(所有位, 全局拼接)
let KETCHER_READY = false;
let ketcherFrame = null;
let STRUCT_RUNNING = false;
let STRUCT_ABORT = false;
// window.SIM_MAP: 记录 id -> 相似度(0..1), 仅相似度模式用于卡片展示

const ABORT_ERR = '__STRUCT_ABORT__';

/* 让出主线程但立刻回来。
 * ★ 不用 setTimeout(0): 浏览器对嵌套定时器有 4ms 钳制(后台标签页更狠), 一秒钟上万次让出会白烧秒级时间。
 *   实测 30,000 行一片要 234 次让出, setTimeout 每次 5.1ms => 一片白花 1.2s(整库扫描白烧十几分钟)。
 *   MessageChannel 的 port.postMessage 是宏任务但不受该钳制, 单次约 0.05ms。 */
const _yieldCh = (typeof MessageChannel === 'function') ? new MessageChannel() : null;
const _yieldQ = [];      // ★ 必须是队列: 全库扫描有两个 worker 同时在 await, 单个槽位会把先来的 promise 永久挂死
if (_yieldCh) _yieldCh.port1.onmessage = () => { const f = _yieldQ.shift(); if (f) f(); };
function _yield(){
  if (!_yieldCh) return new Promise(r => setTimeout(r, 0));
  return new Promise(res => { _yieldQ.push(res); _yieldCh.port2.postMessage(0); });
}

/* ---------- id ↔ 分片 ---------- */
// CATMAP.shardOffsets[name] 是该分片在 DATA/FP 里的全局起始下标(与 manifest 顺序一一对应),
// shardCounts 是条数; 两者构成"全局 id 区间"表, 用于把命中 id 反查回分片名。
let _ID_TABLE = null;
function idTable(){
  if (_ID_TABLE) return _ID_TABLE;
  const t = [];
  if (typeof MANIFEST !== 'undefined' && MANIFEST && MANIFEST.shards && CATMAP && CATMAP.shardOffsets){
    for (const n of MANIFEST.shards){
      const s = CATMAP.shardOffsets[n];
      const c = CATMAP.shardCounts ? CATMAP.shardCounts[n] : null;
      if (typeof s === 'number' && typeof c === 'number') t.push({ n, s, e: s + c });
    }
  }
  t.sort((a, b) => a.s - b.s);
  _ID_TABLE = t;
  return t;
}
function shardsForIds(ids){
  const t = idTable();
  const set = new Set();
  for (const id of ids){
    let lo = 0, hi = t.length - 1;
    while (lo <= hi){
      const m = (lo + hi) >> 1;
      if (id < t[m].s) hi = m - 1;
      else if (id >= t[m].e) lo = m + 1;
      else { set.add(t[m].n); break; }
    }
  }
  return Array.from(set);
}

/* 按需并发加载指定分片(不触发全库加载)。返回失败的片名数组。 */
async function loadShardsNeeded(names, onProgress){
  const todo = names.filter(n => n && !LOADED_SHARDS.has(n));
  if (!todo.length){ if (onProgress) onProgress(1, 1); return []; }
  const CONC = Math.min(5, todo.length);
  const failed = [];
  let next = 0, done = 0;
  const worker = async () => {
    for (;;){
      const k = next++;
      if (k >= todo.length) return;
      if (STRUCT_ABORT) return;
      const name = todo[k];
      try {
        const r = await _fetchShardWithRetry(name);
        const arr = await r.json();
        if (!_installShard(name, arr)) failed.push(name);
      } catch(e){ failed.push(name); }
      done++;
      if (onProgress) onProgress(done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
  return failed;
}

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
// 查询 SMILES/SMARTS -> {heavy, elem}（best-effort, 仅用于预筛; 正确性由 RDKit 保证）
// 通用解析元素符号, 覆盖 As/Se/Si 等杂元素(画板可能绘制含 As 的胂酸)
function parseStructElements(s){
  const elem = {};
  let heavy = 0;
  if (!s) return {heavy, elem};
  const n = s.length;
  let i = 0;
  while (i < n){
    const ch = s[i];
    if (ch === '['){
      const end = s.indexOf(']', i);
      if (end < 0) break;
      const inner = s.slice(i + 1, end);
      const em = inner.match(/^([A-Z][a-z]?)/);
      const el = em ? em[1] : '';
      if (el && el !== 'H'){ elem[el] = (elem[el] || 0) + 1; heavy++; }
      i = end + 1;
    } else if (ch === '#'){
      const em = s.slice(i).match(/^#(\d+)/);
      if (em){
        const an = parseInt(em[1], 10);
        const map = {5:'B',6:'C',7:'N',8:'O',9:'F',14:'Si',15:'P',16:'S',17:'Cl',33:'As',34:'Se',35:'Br',53:'I'};
        const el = map[an];
        if (el){ elem[el] = (elem[el] || 0) + 1; heavy++; }
        i += em[0].length; continue;
      }
      i++;
    } else {
      const two = s.slice(i, i + 2);
      let el = null;
      if (two === 'Cl' || two === 'Br' || two === 'As' || two === 'Se' || two === 'Si'){ el = two; i += 2; }
      else if ('BCNOFIPSbcnops'.includes(ch)){ el = ch.toUpperCase(); i += 1; }
      else { i += 1; continue; }
      if (el && el !== 'H'){ elem[el] = (elem[el] || 0) + 1; heavy++; }
    }
  }
  return {heavy, elem};
}
function elemSuperset(f, QE){
  if (!QE) return true;
  const m = parseFormulaElements(f);
  for (const e in QE){ if ((m[e] || 0) < QE[e]) return false; }
  return true;
}
/* 记录的重原子数(与 app.js 里 ATOM_CNT 惰性构建同口径) */
function heavyOf(r, idx){
  let ac = (typeof ATOM_CNT !== 'undefined') ? ATOM_CNT[idx] : null;
  if (ac == null){
    const f = r.f || '';
    ac = 0;
    const re = /([A-Z][a-z]?)(\d*)/g;
    let m;
    while ((m = re.exec(f)) !== null){ if (m[1] === 'H') continue; ac += (m[2] ? parseInt(m[2], 10) : 1); }
    if (typeof ATOM_CNT !== 'undefined') ATOM_CNT[idx] = ac;
  }
  return ac;
}

/* ---------- fp 加载（仅相似度模式需要；带 Cache API 持久缓存） ---------- */
// 格式: Uint32 numRecords; 之后每记录: Uint16 count + count×Uint16 位索引(升序)
// ★ 分块顺序必须与 manifest 分片顺序一致, 否则 FP_OFFSETS 与全局 id 错位。
async function fetchFpChunk(url){
  // ★ 2026-12-11 起发布产物是 .bin.gz（压缩后约 0.1 GB，才塞得进 GitHub Pages 1 GB）；
  //   404 或字节头不是 gzip 时回退未压缩 .bin —— 本地开发/闸门照常跑。
  const gzUrl = url.replace(/(\.bin)(\?.*)?$/, '.bin.gz$2');
  let cache = null;
  if (typeof caches !== 'undefined'){ try { cache = await caches.open('cocrystal-fp-v2'); } catch(e){ cache = null; } }
  const tryUrl = async (u) => {
    if (cache){
      try {
        const hit = await cache.match(u);
        if (hit){ const ab = await hit.arrayBuffer(); if (ab.byteLength > 4) return ab; }
      } catch(e){}
    }
    const res = await fetch(u, {cache: 'no-cache'});
    if (!res.ok) return null;
    let ab = await res.arrayBuffer();
    const enc = (res.headers.get('content-encoding') || '').toLowerCase();
    if (enc.indexOf('gzip') < 0 && ab.byteLength >= 2 && typeof DecompressionStream === 'function'){
      const u8 = new Uint8Array(ab);
      if (u8[0] === 0x1f && u8[1] === 0x8b){
        const dec = new Blob([ab]).stream().pipeThrough(new DecompressionStream('gzip'));
        ab = await new Response(dec).arrayBuffer();
      }
    }
    if (cache){ try { await cache.put(u, new Response(ab)); } catch(e){} }
    return ab;
  };
  if (gzUrl !== url && typeof DecompressionStream === 'function'){
    const ab = await tryUrl(gzUrl);
    if (ab) return ab;
  }
  const ab2 = await tryUrl(url);
  if (ab2) return ab2;
  throw new Error('指纹块加载失败: ' + url);
}
async function loadFP(){
  if (FP_READY) return;
  setStructStatus('正在加载指纹库（约 0.7 GB，首次较慢；之后走本地缓存）…');
  const t0 = performance.now();
  let chunkFiles = ['fp.bin'];
  let chunkFP = [];
  try {
    const cm = await fetch('data/fp_chunks.json', {cache: 'no-cache'});
    if (cm.ok){
      const meta = await cm.json();
      if (meta && Array.isArray(meta.chunks) && meta.chunks.length) chunkFiles = meta.chunks;
      if (meta && Array.isArray(meta.counts)) chunkFP = meta.counts;
    }
  } catch(e){ /* 回退单文件 */ }
  const fpURL = (ci) => ('data/' + chunkFiles[ci] + (chunkFP[ci] != null ? '?v=' + chunkFP[ci] : ''));
  // 1) 并发拉取(顺序由下标保证), 带进度
  const bufs = new Array(chunkFiles.length);
  const CONC = Math.min(6, chunkFiles.length);
  let next = 0, done = 0, failed = 0;
  const worker = async () => {
    for (;;){
      const k = next++;
      if (k >= chunkFiles.length) return;
      if (STRUCT_ABORT) throw new Error(ABORT_ERR);
      try { bufs[k] = await fetchFpChunk(fpURL(k)); }
      catch(e){ bufs[k] = null; failed++; }
      done++;
      setStructStatus('正在加载指纹库… ' + done + '/' + chunkFiles.length
        + '（' + Math.round(done / chunkFiles.length * 100) + '%' + (failed ? '，失败 ' + failed : '') + '）');
      setStructProgress(done / chunkFiles.length);
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
  // 2) 严格按序解析
  const chunkOffs = [];
  const chunkBits = [];
  let totalBits = 0;
  FP_N = 0;
  for (let ci = 0; ci < chunkFiles.length; ci++){
    const buf = bufs[ci];
    if (!buf){ chunkOffs.push(new Uint32Array(1)); chunkBits.push(new Uint16Array(0)); continue; }
    const dv = new DataView(buf);
    const n = dv.getUint32(0, true);
    FP_N += n;
    const offs = new Uint32Array(n + 1);
    let p = 4, tot = 0;
    for (let i = 0; i < n; i++){
      const c = dv.getUint16(p, true); p += 2;
      offs[i] = tot; tot += c; p += 2 * c;
    }
    const bits = new Uint16Array(tot);
    let q = 0;
    p = 4;
    for (let i = 0; i < n; i++){
      const c = dv.getUint16(p, true); p += 2;
      for (let j = 0; j < c; j++){ bits[q++] = dv.getUint16(p, true); p += 2; }
    }
    offs[n] = tot;
    if (p !== buf.byteLength){
      console.warn(chunkFiles[ci] + ' 尾部校验不符: p=' + p + ' size=' + buf.byteLength + '（继续但结果可能不完整）');
    }
    chunkOffs.push(offs); chunkBits.push(bits); totalBits += tot;
    if (STRUCT_ABORT) throw new Error(ABORT_ERR);
  }
  // 3) 拼接为全局 FP_OFFSETS / FP_BITS
  FP_OFFSETS = new Uint32Array(FP_N + 1);
  FP_BITS = new Uint16Array(totalBits);
  let gi = 0, w = 0, off = 0;
  for (let ci = 0; ci < chunkOffs.length; ci++){
    const offs = chunkOffs[ci];
    const bits = chunkBits[ci];
    const n = offs.length - 1;
    for (let i = 0; i < n; i++){
      FP_OFFSETS[gi++] = off;
      off += offs[i + 1] - offs[i];
    }
    FP_BITS.set(bits, w); w += bits.length;
  }
  FP_OFFSETS[FP_N] = off;
  FP_READY = true;
  console.log('fp 加载', (performance.now() - t0).toFixed(0), 'ms, 分块', chunkFiles.length + ', 记录 ' + FP_N + ', 位总数 ' + totalBits);
}

/* ---------- SMILES 归一化 & SMARTS 识别 ---------- */
function normalizeSmiles(smi){
  if (!smi) return smi;
  let m = null;
  try { m = RDKit.get_mol(smi); } catch(e){ m = null; }
  if (!m) return smi;
  const out = m.get_smiles();
  m.delete();
  return (out && out.trim()) ? out.trim() : smi;
}
function looksLikeSMARTS(s){
  return /[!&;*]/.test(s) || /\[#/.test(s) || /\$\(/.test(s);
}

/* ---------- UI 辅助 ---------- */
function SIM_MAP_RESET(){ if (window.SIM_MAP) window.SIM_MAP = {}; }
function setStructStatus(t){ const e = document.getElementById('structStatus'); if (e) e.textContent = t; }
function setStructProgress(f){
  const b = document.getElementById('structProgressBar');
  if (b) b.style.width = Math.max(0, Math.min(100, Math.round(f * 100))) + '%';
}
function setRunButtonRunning(on){
  const b = document.getElementById('btnStructRun');
  if (!b) return;
  b.textContent = on ? '取消检索' : '结构检索';
}
function fmtDur(sec){
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return sec + ' 秒';
  const m = Math.floor(sec / 60), s = sec % 60;
  return m + ' 分' + (s ? ' ' + s + ' 秒' : '');
}

/* 单条记录匹配: 先走严格必要条件(重原子数/元素集), 再交给 RDKit 精确判子结构。
 * wantCat: 当前库模式传库名 —— 分片是混库的(一片 3 万条, 平均属于 6 个库),
 * 按分片范围查一个 40 万条的库要扫 420 万条, 命中也混进别的库,
 * 故必须按记录自带的 g(库名) 过滤; 顺序放在最前, 比解析 SMILES 便宜上千倍。 */
function matchOne(r, idx, qmol, QH, QE, exact, wantCat){
  if (!r || !r.s) return false;
  if (wantCat && r.g !== wantCat) return false;
  const ac = heavyOf(r, idx);
  if (exact ? (ac !== QH) : (ac < QH)) return false;
  if (!elemSuperset(r.f, QE)) return false;
  let mol = null;
  try { mol = RDKit.get_mol(r.s); } catch(e){ return false; }
  if (!mol) return false;
  let hit = false;
  try {
    const res = JSON.parse(mol.get_substruct_match(qmol));
    const n = (res && res.atoms) ? res.atoms.length : 0;
    hit = exact ? (n === QH) : (n > 0);
  } catch(e){ hit = false; }
  try { mol.delete(); } catch(e){}
  return hit;
}

/* 在已加载的分片范围内匹配（当前库模式）。wantCat 非空 => 只认该库的记录。 */
async function matchInShards(names, qmol, QH, QE, exact, onProg, hitsOut, paint, wantCat){
  const hits = hitsOut || [];
  let totalRows = 0;
  for (let k = 0; k < names.length; k++){
    const name = names[k];
    const off = CATMAP.shardOffsets[name];
    const cnt = CATMAP.shardCounts ? CATMAP.shardCounts[name] : null;
    if (typeof off !== 'number' || !cnt) continue;
    let last = performance.now();
    for (let i = 0; i < cnt; i++){
      const idx = off + i;
      const r = DATA[idx];
      if (r){
        totalRows++;
        if (matchOne(r, idx, qmol, QH, QE, exact, wantCat)) hits.push(idx);
      }
      if ((i & 255) === 255){
        if (STRUCT_ABORT) throw new Error(ABORT_ERR);
        const now = performance.now();
        if (now - last >= 24){
          onProg && onProg(k + i / cnt, names.length, hits.length, totalRows);
          await _yield();
          last = performance.now();
          if (paint) paint(hits.length);
        }
      }
    }
  }
  onProg && onProg(names.length, names.length, hits.length, totalRows);
  return hits;
}

/* 逐行匹配, 按时间切片让出主线程。
 * arr 非空 => 从该数组取行(尚未装进 DATA 的新分片), collect=true 时边装边放;
 * arr 为空 => 直接读已装好的 DATA(当前库/已加载分片), collect 必须为 false, 别把浏览中的库清掉。
 * ★ 匹配是主要耗时(实测 0.3–0.4 ms/条): 一片 3 万行就是 10 s 的同步长任务, 不让出的话
 *   用户点"取消检索"要等十几秒(2026-12-13 实测一次 textContent 读取被卡 9.2 s)。 */
async function matchRows(off, rows, arr, qmol, QH, QE, exact, hits, collect, paint){
  let last = performance.now();
  for (let i = 0; i < rows; i++){
    const idx = off + i;
    const r = arr ? arr[i] : DATA[idx];
    if (collect){
      DATA[idx] = r;
      if (typeof ATOM_CNT !== 'undefined') ATOM_CNT[idx] = null;
    }
    const hit = (r && matchOne(r, idx, qmol, QH, QE, exact));
    if (hit) hits.push(idx);
    else if (collect) DATA[idx] = undefined;   // 未命中立即释放: 整片对象数组常驻要几百 MB
    if ((i & 127) === 127){
      if (STRUCT_ABORT) throw new Error(ABORT_ERR);
      if (performance.now() - last >= 24){
        await _yield();
        last = performance.now();
        if (paint) paint(hits.length);   // 增量出结果: 自己带节流, 这里只管给机会
      }
    }
  }
}

/* 全库流式扫描: 拉一片 → 匹配 → 只留命中行、其余立即释放(控制内存) → 下一片。
 * 已整片加载过的分片(用户正在浏览的库)只匹配、不清 DATA, 避免破坏当前分类视图。
 * hits 由调用方持有: 中途取消也能把已找到的结果留在列表里, 而不是白扫一场。 */
async function scanAllStream(qmol, QH, QE, exact, onTick, hitsOut, paint){
  const names = (typeof MANIFEST !== 'undefined' && MANIFEST && MANIFEST.shards) ? MANIFEST.shards : null;
  if (!names || !names.length) throw new Error('分片清单未就绪');
  const hits = hitsOut || [];
  const failed = [];
  const CONC = 2;
  let next = 0, done = 0;
  const t0 = performance.now();
  const worker = async () => {
    for (;;){
      const k = next++;
      if (k >= names.length) return;
      if (STRUCT_ABORT) throw new Error(ABORT_ERR);
      // ★ 让出主线程: 单片 15 MB 的 JSON.parse + 3 万条匹配是同步长任务, 5 路并发叠加会把
      //   主线程连续占住数秒, 用户点"取消检索"没反应(实测 Playwright 连 textContent 都超时)。
      await _yield();
      const name = names[k];
      const off = CATMAP.shardOffsets[name];
      const cnt = CATMAP.shardCounts ? CATMAP.shardCounts[name] : null;
      if (typeof off !== 'number' || !cnt){ done++; onTick(done, names.length, hits.length, t0); continue; }

      if (LOADED_SHARDS.has(name)){
        // 整片已在内存: 不下载, 只匹配(不动 DATA, 免得把用户正在浏览的库清成空白)
        await matchRows(off, cnt, null, qmol, QH, QE, exact, hits, false, paint);
      } else {
        let arr = null;
        try {
          // 全库扫描用"轻量取片": 单片失败直接跳过并计数, 不走 6 次指数退避重试
          // (本地实测单片重试 5/6 会拖住 worker 30 秒以上, 全库扫描被个别慢片拖垮)
          const res = await _fetchShardGz(_dataURL(name), 45000);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          arr = await res.json();
        } catch(e){
          failed.push(name);
        }
        // parse 之后让出一次: 单块 15–21 MB 的 JSON.parse 是 1–2 秒的同步长任务,
        // 多路并发会在主线程排队成一整段, 用户点"取消"要等十几秒(实测 13.2 s)。
        await _yield();
        if (arr){
          // ★ 该片若只有预览(前 N 条)在 DATA 里, 不能按 collect=true 走 —— 会把预览行当
          //   "未命中"抹掉, 用户正在看的列表就会变空白。这种片照常取全片匹配, 只是不写回 DATA。
          const prev = (typeof PREVIEW_LOADED !== 'undefined' && PREVIEW_LOADED[name]) ? 1 : 0;
          await matchRows(off, Math.min(arr.length, cnt), arr, qmol, QH, QE, exact, hits, !prev, paint);
        }
        arr = null;   // 立刻松手, 别等 GC 攒着
      }
      done++;
      // 早期就大面积 404 => 服务器根本没发布全量分片, 立刻停, 不要空扫 700 片
      if (failed.length >= 3 && failed.length >= done * 0.8){
        throw new Error('服务器未发布全量分片（连续 404），全库检索不可用；请把“范围”改成“当前库”。');
      }
      onTick(done, names.length, hits.length, t0);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, names.length) }, worker));
  return { hits, failed };
}

/* ---------- 全库扫描: Web Worker 真并行（2026-12-14） ----------
 * 主线程只负责分发分片、收命中行、画卡片; 下载/解压/解析/匹配全在各 Worker 里。
 * 收益: 单条匹配 0.11 ms 是纯 CPU 活, 多核可真并行; 界面整个过程零阻塞。
 * 代价: 每个 Worker 一份 RDKit WASM, 故按核数/内存封顶 6; 并发 404 判定与主线程版一致。 */
let _CACHE_WARN = false;
const CACHE_KEY = 'cocrystal_struct_cache_gz';
const CACHE_NAME = 'cocrystal-scan-gz-v1';
function cacheEnabled(){
  const el = document.getElementById('structCacheGz');
  return !!(el && el.checked);
}
/* 勾选时尽量申请"持久存储"，免得浏览器在磁盘紧张时把 1.3 GB 悄悄清掉（失败也无所谓） */
async function askPersist(){
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch(e){}
}
async function clearShardCache(){
  // 扫描进行中先停: 否则 worker 正在写的分片会在删除后又把缓存建回来, 清理就不干净了。
  // 先写"正在停止", 等 STRUCT_RUNNING 落回 false（取消文案已先落定）, 最后才写清理结果,
  // 保证用户看到的是"已清理"而不是被"已取消"冲掉（上一版就是被覆盖）。
  if (STRUCT_RUNNING){
    setStructStatus('正在停止扫描，随后清理本机缓存…');
    STRUCT_ABORT = true;
    for (let i = 0; i < 120 && STRUCT_RUNNING; i++) await new Promise(r => setTimeout(r, 100));
  }
  try {
    const ok = (typeof caches !== 'undefined') ? await caches.delete(CACHE_NAME) : false;
    if (!ok){ setStructStatus('本机缓存本来就是空的'); return; }
    setStructStatus(STRUCT_RUNNING
      ? '本机分片缓存已清理，但扫描仍在收尾；若提示缓存又出现，请再点一次清理'
      : '本机分片缓存已清理（约 1.3 GB 已释放，下次全库扫描需重新下载）');
  } catch(e){ setStructStatus('清理失败：' + e.message); }
}

function structWorkerCount(){
  // 实测(12 核): 6 线程 0.44 s/片, 10 线程 0.18 s/片 —— 720 片从 5.3 分钟降到约 2.2 分钟。
  // 现在瓶颈已不是核数而是网络与 JSON.parse, 再多也压不动, 故留 2 个核给界面/系统。
  let n = (navigator.hardwareConcurrency || 4) - 2;
  if (navigator.deviceMemory && navigator.deviceMemory <= 4) n = Math.min(n, 3);   // 小内存机: 每个线程一份 RDKit
  return Math.max(2, Math.min(10, n));
}

function spawnStructWorker(input, QE, cacheOn, exact){
  return new Promise((resolve, reject) => {
    let w = null;
    try { w = new Worker('struct_worker.js'); } catch(e){ reject(e); return; }
    const to = setTimeout(() => { try { w.terminate(); } catch(e){} reject(new Error('WORKER_INIT_TIMEOUT')); }, 60000);
    w.onerror = (e) => { clearTimeout(to); try { w.terminate(); } catch(e2){} reject(new Error('WORKER_ERROR ' + ((e && e.message) || ''))); };
    w.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type === 'ready'){ clearTimeout(to); w.onerror = null; w.onmessage = null; resolve(w); }
      else if (m.type === 'initerr'){ clearTimeout(to); try { w.terminate(); } catch(e){} reject(new Error('WORKER_INIT ' + m.error)); }
    };
    w.postMessage({ type: 'init', smarts: input, elem: QE, cache: !!cacheOn, exact: !!exact });
  });
}

const runStructJob = (w, job) => new Promise((resolve) => {
  w.onmessage = (ev) => {
    const m = ev.data || {};
    if (m.type === 'cachewarn'){ _CACHE_WARN = true; console.warn('[结构检索] 本机缓存写入失败, 已关闭缓存:', m.error); return; }
    if (m.type === 'done' || m.type === 'fail'){ w.onmessage = null; w.onerror = null; resolve(m); }
  };
  w.onerror = () => { w.onmessage = null; w.onerror = null; resolve({ type: 'fail', name: job.name, status: 'oerror' }); };
  w.postMessage(job);
});

/* 返回 {hits, failed, workers:true}; Worker 不可用时返回 null, 由调用方退回主线程扫描。
 * opts.names: 要扫的分片清单（缺省 = 全库 MANIFEST.shards）；
 * opts.cat  : 非空 = 当前库模式，worker 里只认该库记录（分片混库，别把别库命中也回传）。 */
async function scanAllStreamWorkers(qmol, QH, QE, exact, onTick, hits, paint, input, onNote, cacheOn, opts){
  opts = opts || {};
  const names = opts.names
    ? opts.names.slice()
    : ((typeof MANIFEST !== 'undefined' && MANIFEST && MANIFEST.shards) ? MANIFEST.shards : null);
  if (!names || !names.length) throw new Error('分片清单未就绪');
  if (typeof Worker !== 'function') return null;

  const N = Math.min(structWorkerCount(), names.length);
  if (onNote) onNote('正在启动 ' + N + ' 个后台线程（各自加载 RDKit，约 2–4 秒）…');
  let pool = [];
  try {
    pool = await Promise.all(Array.from({ length: N }, () => spawnStructWorker(input, QE, cacheOn, exact)));
  } catch(e){
    for (const w of pool){ try { w.terminate(); } catch(e2){} }
    console.warn('[结构检索] Worker 启动失败, 退回主线程扫描:', e && e.message);
    return null;      // 例如内嵌浏览器禁用 Worker / 老内核 —— 退回原路径, 只是慢
  }

  if (onNote) onNote((opts.cat ? '「' + opts.cat + '」' : '全库') + '扫描中…（' + N + ' 个线程并行）', N);
  const failed = [];
  const t0 = performance.now();
  let next = 0, done = 0;
  try {
    const workerLoop = async (w) => {
      for (;;){
        if (STRUCT_ABORT) throw new Error(ABORT_ERR);
        const k = next++;
        if (k >= names.length) return;
        const name = names[k];
        const off = CATMAP.shardOffsets ? CATMAP.shardOffsets[name] : null;
        const cnt = CATMAP.shardCounts ? CATMAP.shardCounts[name] : null;
        if (typeof off !== 'number' || !cnt){ done++; onTick(done, names.length, hits.length, t0); continue; }
        const m = await runStructJob(w, { type: 'job', name, url: _dataURL(name), off, cnt, cat: opts.cat || '' });
        if (STRUCT_ABORT) throw new Error(ABORT_ERR);
        if (m.type === 'done'){
          // 命中记录装回 DATA(渲染卡片要用 n/f/s/code/…); 只增不删, 绝不碰正在浏览的预览行
          for (const p of m.hits){
            DATA[p[0]] = p[1];
            if (typeof ATOM_CNT !== 'undefined') ATOM_CNT[p[0]] = null;
            if (typeof BLOBS !== 'undefined') BLOBS[p[0]] = null;
            hits.push(p[0]);
          }
          if (paint) paint(hits.length);
        } else {
          failed.push(name);
        }
        done++;
        if (failed.length >= 3 && failed.length >= done * 0.8){
          throw new Error(opts.cat
            ? '库「' + opts.cat + '」的分片加载失败（服务器可能未发布这些文件）；可把“范围”改成“全库”再试。'
            : '服务器未发布全量分片（连续 404），全库检索不可用；请把“范围”改成“当前库”。');
        }
        onTick(done, names.length, hits.length, t0);
      }
    };
    await Promise.all(pool.map(workerLoop));
    return { hits, failed, workers: true, n: N };
  } finally {
    for (const w of pool){ try { w.terminate(); } catch(e){} }
  }
}

/* 增量出结果：扫描途中就把已命中的行渲染出来，用户不必等全库扫完（几十毫秒到几秒就能看到第一屏）。
 * ★ 节流与上限：
 *   - 首次命中立刻画一屏；之后最多每 3 s 重排重绘一次；
 *   - 命中数超过 20 万后停止重绘（重排 20 万 id 约 0.1–0.3 s，40 分钟扫下来会白烧几分钟 CPU），
 *     只更新状态栏计数，最终结果仍会在扫描结束时完整排序渲染；
 *   - 渲染期间不清空用户翻到的页码（只有第一次画时归零），避免结果增长把用户弹回第 1 页。 */
function makePartialPainter(found){
  let last = 0, shown = 0, frozen = false, first = true;
  return function paint(){
    if (frozen || !found.length) return;
    if (document.hidden) return;              // 后台标签页没人看, 别拿渲染抢 CPU(40 分钟的扫描最常这样)
    const now = performance.now();
    if (!first && now - last < 5000) return;
    // 密集命中的大集合才需要"新增够 300 条再重排"；稀疏结果到点就画，别让它看起来不动
    if (!first && found.length > 2000 && found.length - shown < 300) return;
    // 命中超过 5 万条就停止中途重绘：这类查询一屏接一屏全是结果, 反复重排重绘只会拖慢扫描本身,
    // 状态栏计数照旧在涨, 扫描结束时再完整排序渲染一次。
    if (found.length > 50000){ frozen = true; return; }
    last = now; shown = found.length;
    try {
      MATCHED = found;
      applySort();
      if (first){ page = 0; first = false; }
      render();
    } catch(e){ /* 局部渲染出错不该把整轮扫描带崩 */ }
  };
}

/* ---------- 主入口 ---------- */
async function runStructureSearch(){
  if (!RDKit){ alert('化学结构引擎尚未就绪，请稍候重试'); return; }
  if (STRUCT_RUNNING){ STRUCT_ABORT = true; setStructStatus('正在取消…'); return; }

  const mode = document.querySelector('input[name="structMode"]:checked').value;
  const raw = await getStructQuery();
  if (!raw){ alert('请先在画板绘制，或在文本框粘贴 SMILES / SMARTS'); return; }

  // 范围：当前库 / 全库
  const scopeEl = document.querySelector('input[name="structScope"]:checked');
  const wantAll = scopeEl ? (scopeEl.value === 'all') : true;
  const curCat = (typeof CURRENT_SCOPE !== 'undefined') ? CURRENT_SCOPE : '';
  const pickEl = document.getElementById('structLibPick');
  const pickCat = pickEl ? pickEl.value : '';
  // ★ 以"范围"下拉为准: 选了哪个库就查哪个库, 不依赖上面分类下拉的异步切换是否已经落地
  const scopeCat = wantAll ? '' : (pickCat || curCat);
  let scopeShards = null, scopeLabel = '全库';
  if (!wantAll){
    if (!scopeCat){
      alert('还没有选定库。请在“范围”右边的下拉框里选一个库，或把范围改成“全库”。');
      return;
    }
    scopeShards = (CATMAP && CATMAP.byCategory && CATMAP.byCategory[scopeCat] || []).slice();
    if (!scopeShards.length){ alert('库「' + scopeCat + '」没有分片映射，请改选“全库”。'); return; }
    scopeLabel = scopeCat;
  }

  // 全库模式: 数据量大(6–7 GB), 先问一次, 免得误点后干等
  if (!scopeShards && !window._structAllConfirmed){
    const wan = (typeof MANIFEST !== 'undefined' && MANIFEST && MANIFEST.count)
      ? Math.round(MANIFEST.count / 10000) + ' 万' : '全部';
    const ok = confirm('全库检索要流式下载并匹配约 ' + wan + ' 条数据（压缩后约 0.8 GB），\n'
      + '现在会把分片分给多个后台线程同时算（按你的 CPU 核数开 2–10 个）：\n'
      + '桌面实测 5–10 分钟，手机或老机器可能半小时以上。\n'
      + '开始后进度、命中数和预计剩余时间实时显示，随时可以点“取消检索”。\n\n'
      + '只想查某个骨架，把“范围”改成“当前库”会快几百到几千倍。\n\n确定继续全库检索吗？');
    if (!ok) return;
    window._structAllConfirmed = true;   // 本次会话不再重复询问
  }

  const isSmarts = looksLikeSMARTS(raw);
  const input = isSmarts ? raw : normalizeSmiles(raw);
  const t0 = performance.now();
  setStructStatus('正在解析结构…');
  SIM_MAP_RESET();
  let qmol = null, qfpSet = null, QH = 0, QE = null;
  try {
    if (mode === 'similar'){
      if (isSmarts){ alert('相似度模式请使用 SMILES（不支持 SMARTS）'); return; }
      qfpSet = smilesToFpSet(input);
      if (!qfpSet){ alert('无法将该输入解析为分子（相似度请用 SMILES）'); return; }
    } else {
      qmol = RDKit.get_qmol(input);
      QH = qmol.get_num_atoms();
      QE = parseStructElements(input).elem;
      if (!QH){ alert('无法解析该结构'); return; }
    }
  } catch(e){ alert('结构解析失败：' + e.message); return; }

  STRUCT_RUNNING = true; STRUCT_ABORT = false; setRunButtonRunning(true);
  const matches = [];                 // 调用方持有: 中途取消也能把已找到的留在列表里
  const paintPartial = makePartialPainter(matches);
  let scanDone = 0, scanTotal = 0;    // 取消时用来报"已扫 X/Y 片"
  let parallelN = 0;                  // Worker 线程数(0=主线程单线程扫描)
  let capHit = false;                 // 命中数触顶而停(区别于用户点取消)
  const HIT_CAP = 300000;             // 命中上限: 一条裸苯环能命中几百万条, 全塞进 DATA 会把标签页撑爆
  let aborted = false;
  let failCount = 0;
  try {
    if (mode === 'sub' || mode === 'exact'){
      const exact = (mode === 'exact');
      if (scopeShards){
        // ① 当前库：同样交给 Worker 池并行（2026-12-14）
        // 分片是混库切的（一片 3 万条、平均属于 6 个库）：查一个 40 万条的库要过 140 片 420 万条，
        // 只有 1/10 属于本库。下载量省不掉（除非重切数据），但解析/匹配能并行，且按 g 过滤后
        // 每条别库记录只花一次字符串比较 —— 主线程不再被 1.5 GB 的 JSON.parse 卡住。
        let scopeRows = 0;
        for (const n of scopeShards){
          const c = CATMAP.shardCounts ? CATMAP.shardCounts[n] : null;
          if (typeof c === 'number') scopeRows += c;
        }
        const libRows = _libRows(scopeCat, scopeShards);
        setStructStatus('正在加载「' + scopeLabel + '」'
          + (libRows ? '（本库 ' + libRows.toLocaleString() + ' 条' : '')
          + (scopeRows && scopeRows > libRows ? '，分布在 ' + scopeShards.length + ' 个分片里，共需扫 '
            + scopeRows.toLocaleString() + ' 条' : '')
          + (libRows ? '）' : '') + '…');
        const useCache = cacheEnabled();
        if (useCache) askPersist();
        const tickOwn = (done, total, h, tStart) => {
          scanDone = done; scanTotal = total;
          if (h >= HIT_CAP && !capHit){ capHit = true; STRUCT_ABORT = true; }
          const el = (performance.now() - tStart) / 1000;
          const eta = done ? (el / done) * (total - done) : 0;
          setStructProgress(done / Math.max(1, total));
          setStructStatus((exact ? '精确匹配' : '子结构匹配') + '中…「' + scopeLabel + '」 · 已扫 '
            + done + '/' + total + ' 片 · 命中 ' + h.toLocaleString()
            + (parallelN ? '（' + parallelN + ' 线程）' : '')
            + ' · 已用 ' + fmtDur(el) + (eta > 3 ? ' · 约剩 ' + fmtDur(eta) : ''));
        };
        // 片很少（1–3 片，小库独占分片）就别起 Worker：每个线程要单独加载一份 RDKit WASM
        // （2–4 秒），比主线程直接扫完还久。实测酰腙 2 片：主线程 8.4 s / Worker 9.2 s。
        const rw = (scopeShards.length > 3)
          ? await scanAllStreamWorkers(qmol, QH, QE, exact, tickOwn, matches, paintPartial, input,
              (note, n) => { if (n) parallelN = n; if (note) setStructStatus(note); }, useCache,
              { names: scopeShards, cat: scopeCat })
          : null;
        if (rw){
          failCount = rw.failed.length;
        } else {
          // 回退（内嵌浏览器禁用 Worker / 老内核）：主线程先加载再逐条匹配，慢但不至于不能用
          const failed = await loadShardsNeeded(scopeShards, (a, b) => setStructProgress(a / b));
          failCount = failed.length;
          if (STRUCT_ABORT) throw new Error(ABORT_ERR);
          const loadedNames = scopeShards.filter(n => LOADED_SHARDS.has(n));
          if (!loadedNames.length) throw new Error('该库的分片全部加载失败（服务器可能未发布这些文件）');
          setStructStatus((exact ? '精确匹配' : '子结构匹配') + '中…「' + scopeLabel + '」');
          await matchInShards(loadedNames, qmol, QH, QE, exact,
            (f, total, h, rows) => {
              if (h >= HIT_CAP && !capHit){ capHit = true; STRUCT_ABORT = true; }
              const el = (performance.now() - t0) / 1000;
              const eta = f > 0 ? (el / f) * (1 - f) : 0;   // f 是"已扫分片比例", 行数分布不均, 只作粗估
              setStructProgress(f / Math.max(1, total));
              setStructStatus((exact ? '精确匹配' : '子结构匹配') + '中…「' + scopeLabel + '」 · 已扫 '
                + rows.toLocaleString() + ' 条 · 命中 ' + h.toLocaleString()
                + ' · 已用 ' + fmtDur(el) + (eta > 5 ? ' · 约剩 ' + fmtDur(eta) : ''));
            }, matches, paintPartial, scopeCat);
        }
      } else {
        // ② 全库：优先多线程 Worker 并行，不可用时退回主线程流式扫描
        const tick = (done, total, h, tStart) => {
          scanDone = done; scanTotal = total;
          if (h >= HIT_CAP && !capHit){ capHit = true; STRUCT_ABORT = true; }
          const el = (performance.now() - tStart) / 1000;
          const eta = done ? (el / done) * (total - done) : 0;
          setStructProgress(done / Math.max(1, total));
          setStructStatus((exact ? '精确匹配' : '子结构匹配') + '中… 已扫 ' + done + '/' + total + ' 片 · 命中 '
            + h.toLocaleString() + ' 条' + (parallelN ? '（' + parallelN + ' 线程）' : '')
            + ' · 已用 ' + fmtDur(el) + (eta > 3 ? ' · 约剩 ' + fmtDur(eta) : ''));
        };
        setStructStatus('全库扫描启动中…');
        const useCache = cacheEnabled();
        if (useCache) askPersist();
        const rw = await scanAllStreamWorkers(qmol, QH, QE, exact, tick, matches, paintPartial, input,
          (note, n) => { if (n) parallelN = n; if (note) setStructStatus(note); }, useCache);
        if (rw){
          failCount = rw.failed.length;
        } else {
          setStructStatus('全库扫描开始（流式逐片下载并匹配，可随时取消）…');
          const r = await scanAllStream(qmol, QH, QE, exact, tick, matches, paintPartial);
          failCount = r.failed.length;
        }
      }
    } else if (mode === 'similar'){
      // 相似度走全库指纹位集（FP），不按库切：库与分片是多对多，当前库要 140 片、约 2 GB 数据，
      // 全载再过滤会直接把标签页压爆。故范围只对结构检索生效，这里如实说明，别让状态栏骗人。
      if (scopeShards) scopeLabel = '全库（相似度不按库）';
      await loadFP();
      if (STRUCT_ABORT) throw new Error(ABORT_ERR);
      setStructStatus('相似度计算中…');
      const topN = Math.min(500, Math.max(1, parseInt(document.getElementById('structTopN').value, 10) || 50));
      const QB = new Uint8Array(2048);
      let QBITS = 0;
      qfpSet.forEach(b => { if (b >= 0 && b < 2048){ QB[b] = 1; QBITS++; } });
      const idx = [], sims = [];
      const N = Math.min(FP_N, DATA.length);
      let last = performance.now();
      for (let i = 0; i < N; i++){
        const s = FP_OFFSETS[i], e = FP_OFFSETS[i + 1];
        if (e > s){
          let inter = 0;
          for (let p = s; p < e; p++) inter += QB[FP_BITS[p]];
          const denom = QBITS + (e - s) - inter;
          if (denom > 0){
            const t = inter / denom;
            if (t > 0){ idx.push(i); sims.push(t); }
          }
        }
        if ((i & 8191) === 8191){
          if (STRUCT_ABORT) throw new Error(ABORT_ERR);
          const now = performance.now();
          if (now - last >= 24){
            setStructProgress(i / N);
            setStructStatus('相似度计算中… ' + i.toLocaleString() + '/' + N.toLocaleString());
            await _yield();
            last = performance.now();
          }
        }
      }
      const order = idx.map((v, k) => k).sort((a, b) => sims[b] - sims[a]);
      const topIds = [], topSims = [];
      for (let k = 0; k < order.length && k < topN; k++){
        topIds.push(idx[order[k]]);
        topSims.push(sims[order[k]]);
      }
      // 只加载命中 id 所在的分片（Top-N ≤ 500，通常涉及几十片）
      const need = shardsForIds(topIds);
      setStructStatus('正在加载命中结果所在分片（' + need.length + ' 片）…');
      const failed = await loadShardsNeeded(need, (a, b) => setStructProgress(a / b));
      failCount = failed.length;
      if (STRUCT_ABORT) throw new Error(ABORT_ERR);
      for (let k = 0; k < topIds.length; k++){
        const id = topIds[k];
        if (!DATA[id]) continue;
        matches.push(id);
        if (window.SIM_MAP) window.SIM_MAP[DATA[id].i] = topSims[k];
      }
    }
  } catch(e){
    if (e && e.message === ABORT_ERR){ aborted = true; }
    else { alert('检索出错：' + e.message); }
  } finally {
    STRUCT_RUNNING = false; STRUCT_ABORT = false;
    setRunButtonRunning(false);
    setStructProgress(0);
  }

  if (qmol){ try { qmol.delete(); } catch(e){} }
  if (aborted){
    // ★ 取消不等于白扫: 已经命中并渲染出来的行留在列表里, 状态里写清"不完整"和扫到哪一片
    if (matches.length){
      MATCHED = matches;
      applySort();
      page = 0;
      render();
    }
    const where = scanTotal ? '已扫 ' + scanDone + '/' + scanTotal + ' 片，' : '';
    if (capHit){
      setStructStatus('命中过多，已停止扫描');
      document.getElementById('status').innerHTML = '命中已超过 <b>30 万</b> 条，为免标签页卡死已停止扫描 · '
        + where + '已找到 <b>' + matches.length.toLocaleString() + '</b> 条（结果不完整）'
        + ' · 请把查询写具体（带母核/取代基），或先在“范围”里选一个更小的库';
      return;
    }
    setStructStatus('已取消' + (matches.length ? '（保留已找到的结果）' : ''));
    document.getElementById('status').innerHTML = '结构检索已取消 · ' + where
      + '已找到 <b>' + matches.length.toLocaleString() + '</b> 条'
      + (matches.length ? '（结果不完整，可再来一次或缩小到当前库）' : '');
    return;
  }
  MATCHED = matches;
  if (mode === 'similar'){ FILTERED = MATCHED.slice(); }
  else { applySort(); }
  page = 0;
  const dt = (performance.now() - t0).toFixed(0);
  const topN = parseInt(document.getElementById('structTopN').value, 10) || 50;
  const modeLabel = mode === 'sub' ? '子结构' : mode === 'exact' ? '完全相同' : '相似度 Top-' + topN;
  const failTip = failCount ? '（<b>' + failCount + '</b> 个分片加载失败，结果可能不完整）' : '';
  const cacheTip = _CACHE_WARN ? ' · <span style="color:#b45309">本机缓存空间不足，已改为不缓存</span>' : '';
  document.getElementById('status').innerHTML =
    '结构检索（' + modeLabel + ' · ' + scopeLabel + '）匹配 <b>' + matches.length.toLocaleString()
    + '</b> 条 · 用时 ' + dt + ' ms' + failTip + cacheTip;
  render();
  setStructStatus('');
}

function smilesToFpSet(smiles){
  let mol = null;
  try { mol = RDKit.get_mol(smiles); } catch(e){ return null; }
  if (!mol) return null;
  const fp = mol.get_morgan_fp();
  const set = new Set();
  for (let i = 0; i < fp.length; i++) if (fp[i] === '1') set.add(i);
  mol.delete();
  return set;
}

/* ---------- 输入：优先 Ketcher 画板, 否则 SMILES/SMARTS 文本框 ---------- */
async function getStructQuery(){
  if (KETCHER_READY && ketcherFrame && ketcherFrame.contentWindow && ketcherFrame.contentWindow.ketcher){
    try {
      const k = ketcherFrame.contentWindow.ketcher;
      const smi = await k.getSmiles();
      if (smi && smi.trim()) return smi.trim();
    } catch(e){ /* 回退到文本框 */ }
  }
  const ta = document.getElementById('structInput');
  const v = ta ? ta.value.trim() : '';
  return v || '';
}

/* ---------- Ketcher 画板懒加载（自托管于 lib/ketcher/） ---------- */
function loadKetcher(){
  const wrap = document.getElementById('ketcherFrameWrap');
  const btn = document.getElementById('btnLoadKetcher');
  if (!wrap || wrap.dataset.loaded) return;
  wrap.dataset.loaded = '1';
  wrap.innerHTML = '<iframe id="ketcherIframe" src="lib/ketcher/index.html" ' +
    'style="width:100%;height:540px;border:1px solid #d3d8e0;border-radius:10px"></iframe>';
  ketcherFrame = document.getElementById('ketcherIframe');
  if (btn) btn.disabled = true;

  let pollTimer = null;
  const markReady = () => {
    if (KETCHER_READY) return;
    KETCHER_READY = true;
    const st = document.getElementById('ketcherStatus');
    if (st) st.textContent = '画板已就绪：可直接从画板结构检索';
    if (pollTimer){ clearInterval(pollTimer); pollTimer = null; }
  };
  window.addEventListener('message', (ev) => {
    if (ketcherFrame && ev.source === ketcherFrame.contentWindow &&
        ev.data && ev.data.eventType === 'init'){
      markReady();
    }
  });
  pollTimer = setInterval(() => {
    try {
      if (ketcherFrame && ketcherFrame.contentWindow && ketcherFrame.contentWindow.ketcher){
        markReady();
      }
    } catch(e){ /* 尚未就绪或跨域, 忽略 */ }
  }, 800);
  setTimeout(() => {
    if (!KETCHER_READY){
      const st = document.getElementById('ketcherStatus');
      if (st) st.textContent = '画板加载较慢或不可用，可直接在下方粘贴 SMILES / SMARTS 检索';
      if (pollTimer){ clearInterval(pollTimer); pollTimer = null; }
    }
  }, 15000);
}

/* 范围下拉：把 103 个库直接列在检索面板里（带条数），省得回到页面上方的分类下拉再找一遍。
 * 条数就是"这个库有多少条记录" —— 当前库模式的耗时与它成正比，选之前就能看出快不快。 */
let _pickPending = '';   // 用户刚在这个下拉里选了库、主分类还没切完
function _fmtCnt(n){
  // ★ 与页面上方主分类下拉保持一模一样（都是 stats.by_category 的千分位整数）：
  //   两个下拉并排显示同一个库，一个"399,694"一个"40.0 万条"会被当成又一处算错。
  return (n || 0).toLocaleString() + ' 条';
}
/* 一个库的真实记录数。
 * ★ 不能拿"分片条数之和"当我库条数：分片是混库的（一片 3 万条、平均属于 6 个库），
 *   按分片累加会把 1033 万条的库表算成"每库 372–446 万条"（2026-12-14 用户截图指出）。
 *   准确口径是 stats.json 的 by_category（各库加总正好 = total）。 */
function _libRows(cat, names){
  if (typeof STATS_GLOBAL !== 'undefined' && STATS_GLOBAL && STATS_GLOBAL.by_category
      && typeof STATS_GLOBAL.by_category[cat] === 'number') return STATS_GLOBAL.by_category[cat];
  return _shardRows(names);   // 兜底：stats 未到时才用分片累加（仅作量级参考）
}
function _shardRows(names){
  let n = 0;
  for (const s of (names || [])) n += (CATMAP && CATMAP.shardCounts && CATMAP.shardCounts[s]) || 0;
  return n;
}
function fillScopePick(){
  const sel = document.getElementById('structLibPick');
  if (!sel || sel.dataset.filled === '1') return;
  if (typeof CATMAP === 'undefined' || !CATMAP || !CATMAP.byCategory) return;
  const keys = Object.keys(CATMAP.byCategory);
  if (!keys.length) return;
  const order = (typeof LIBRARY_ORDER !== 'undefined' && LIBRARY_ORDER.length) ? LIBRARY_ORDER : [];
  const rank = c => { const i = order.indexOf(c); return i < 0 ? 1e9 : i; };
  keys.sort((a, b) => rank(a) - rank(b));
  const opts = ['<option value="">（选一个库）</option>'];
  for (const c of keys){
    const esc = c.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    opts.push('<option value="' + esc + '">' + esc + '（' + _fmtCnt(_libRows(c, CATMAP.byCategory[c])) + '）</option>');
  }
  sel.innerHTML = opts.join('');
  sel.dataset.filled = '1';
  // 改这个下拉 = 改主分类（页面列表跟着切），并自动把"范围"切到当前库
  sel.onchange = () => {
    const radio = document.querySelector('input[name="structScope"][value="cat"]');
    if (radio) radio.checked = true;
    const v = sel.value;
    _pickPending = v;                 // 切库是异步的(要下分片), 这期间别让同步逻辑把用户的选择改回去
    if (!v) return;
    const cat = document.getElementById('catFilter');
    if (!cat) return;
    if (cat.value === v){ if (typeof search === 'function') search(); return; }
    cat.value = v;
    cat.dispatchEvent(new Event('change'));
  };
}
/* 范围行: 下拉与主分类双向同步 */
function syncScopeUI(){
  fillScopePick();
  const sel = document.getElementById('structLibPick');
  if (!sel || sel.dataset.filled !== '1') return;
  const cat = (typeof CURRENT_SCOPE !== 'undefined') ? CURRENT_SCOPE : '';
  if (_pickPending){
    if (_pickPending === cat) _pickPending = '';
    else return;                    // 用户刚选的库还没切完, 先别动他选的项
  }
  if (sel.value !== cat) sel.value = cat;   // 主分类被改动/首屏默认库落地时，把下拉跟上
}

/* ---------- 初始化 ---------- */
window.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('btnStructRun');
  if (btn) btn.onclick = runStructureSearch;
  const lk = document.getElementById('btnLoadKetcher');
  if (lk) lk.onclick = loadKetcher;
  document.querySelectorAll('.exSmiles').forEach(b => {
    b.onclick = () => {
      const ta = document.getElementById('structInput');
      if (ta) ta.value = b.getAttribute('data-smiles');
    };
  });
  document.querySelectorAll('input[name="structMode"]').forEach(r => {
    r.onchange = () => {
      const tn = document.getElementById('structTopNWrap');
      if (tn) tn.style.display = (r.value === 'similar') ? 'inline-flex' : 'none';
    };
  });
  syncScopeUI();
  const ck = document.getElementById('structCacheGz');
  if (ck){
    try { ck.checked = localStorage.getItem(CACHE_KEY) === '1'; } catch(e){}
    ck.onchange = () => {
      try { localStorage.setItem(CACHE_KEY, ck.checked ? '1' : '0'); } catch(e){}
      if (ck.checked) askPersist();
    };
  }
  const clr = document.getElementById('structCacheClear');
  if (clr) clr.onclick = clearShardCache;
  const catSel = document.getElementById('catFilter');
  if (catSel) catSel.addEventListener('change', () => setTimeout(syncScopeUI, 0));
  setInterval(syncScopeUI, 1500);   // 分类也可能被左侧库列表改变
});
