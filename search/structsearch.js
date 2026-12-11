/* 结构检索（子结构 / 完全相同 / 相似度 Top-N）—— 基于站内已有 RDKit WASM, 纯前端、无服务器
 * 依赖 app.js 提供的全局: DATA, RDKit, MATCHED, FILTERED, page, PER_PAGE, applySort(), render()
 * 与 ATOM_CNT（每条记录重原子数）。
 *
 * 性能约定:
 *  - 所有长循环按时间切片: 每 ~24ms 让出主线程一次并刷新进度条, 页面不卡死;
 *  - 候选分子对象用完立即 delete(), 避免 WASM 堆内存无限增长(此前假死的根因之一);
 *  - 相似度用 2048 位查表(Uint8Array)代替逐位二分, 快一个数量级;
 *  - 运行中"结构检索"按钮变为"取消检索", 可随时中止。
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

/* ---------- fp 加载（相似度模式按需懒加载） ---------- */
// 支持两种格式(向后兼容):
//   1) 切块: 存在 data/fp_chunks.json -> {chunks:[文件名...]} 逐块 fetch 并拼接(规避 GitHub 单文件 100MB 限制);
//   2) 单文件: data/fp.bin(旧部署) -> 直接加载。
// 单块/单文件格式(与 aggregate.py 写出一致): Uint32 numRecords; 之后每记录:
//   Uint16 count + count×Uint16 位索引(升序) —— 交错紧凑排列, 无独立 count 表
// ★ 2026-12-11: gzip 指纹库支持。发布产物压缩后 fp.N.bin.gz，这里优先取 .gz 并解压。
// 404 回退未压缩 .bin —— 本地开发/闸门/未重打包部署照常工作。
async function _fetchFPGz(url){
  if (typeof DecompressionStream === 'function' && typeof ReadableStream === 'function'){
    const gzUrl = url.replace(/(\.bin)(\?.*)?$/, '.bin.gz$2');
    if (gzUrl !== url){
      try {
        const g = await fetch(gzUrl, {cache: 'no-cache'});
        if (g.ok && g.body){
          const enc = (g.headers.get('content-encoding') || '').toLowerCase();
          if (enc.indexOf('gzip') >= 0 || enc.indexOf('deflate') >= 0 || enc.indexOf('br') >= 0){
            return await g.arrayBuffer();  // 已被服务器解压
          }
          const raw = await g.arrayBuffer();
          const u8 = new Uint8Array(raw);
          if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b){
            const dec = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
            return await new Response(dec).arrayBuffer();
          }
          return raw;  // 非 gzip 字节，原样用
        }
        if (g.status !== 404 && g.status !== 403){
          // 非缺失错误：当作失败回退
        }
      } catch(e){}
    }
  }
  const res = await fetch(url, {cache: 'no-cache'});
  return await res.arrayBuffer();
}
async function loadFP(){
  if (FP_READY) return;
  setStructStatus('正在加载指纹库（约 100MB，首次较慢）…');
  const t0 = performance.now();
  // 1) 确定分块文件清单(优先切块清单, 否则回退单文件 fp.bin)
  let chunkFiles = ['fp.bin'];
  let chunkFP = [];         // 每块的缓存指纹(counts[i]) —— 见下方 URL 说明
  try {
    const cm = await fetch('data/fp_chunks.json', {cache: 'no-cache'});
    if (cm.ok){
      const meta = await cm.json();
      if (meta && Array.isArray(meta.chunks) && meta.chunks.length) chunkFiles = meta.chunks;
      if (meta && Array.isArray(meta.counts)) chunkFP = meta.counts;
    }
  } catch(e){ /* 回退单文件 */ }
  // ★ 2026-12-05d: fp 分片同样是"同名原地改内容"。这里**不**交给 Service Worker 缓存,
  //   而是带 ?v=<计数指纹> 且 cache:'no-cache' 走 ETag 重校验(304 空响应, 22 块代价极小),
  //   保证指纹库与产物库永远同版本 —— 旧实现 cache-first 会让结构检索结果对不上当前库。
  const fpURL = (ci) => ('data/' + chunkFiles[ci] + (chunkFP[ci] != null ? '?v=' + chunkFP[ci] : ''));
  // 2) 逐块加载, 解析出每块的 每记录位数边界 与 全部位
  const chunkOffs = [];     // 每块: Uint32Array(每记录位区间, 长度 n+1)
  const chunkBits = [];     // 每块: Uint16Array(全部位, 拼接)
  let totalBits = 0;
  FP_N = 0;
  for (let ci = 0; ci < chunkFiles.length; ci++){
    const buf = await _fetchFPGz(fpURL(ci));
    const dv = new DataView(buf);
    const n = dv.getUint32(0, true);
    FP_N += n;
    const offs = new Uint32Array(n + 1);
    let p = 4, tot = 0;
    for (let i = 0; i < n; i++){
      const c = dv.getUint16(p, true); p += 2;
      offs[i] = tot;
      tot += c;
      for (let j = 0; j < c; j++){ p += 2; }
    }
    // 真正取位(单独一遍, 避免边读边数导致重复跳转)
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
    chunkOffs.push(offs);
    chunkBits.push(bits);
    totalBits += tot;
    if (STRUCT_ABORT) throw new Error(ABORT_ERR);
  }
  // 3) 拼接为全局 FP_OFFSETS / FP_BITS(与单文件格式一致, 供相似度计算)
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
    if ((gi & 65535) === 65535){
      if (STRUCT_ABORT) throw new Error(ABORT_ERR);
      await new Promise(r => setTimeout(r, 0));
    }
  }
  FP_OFFSETS[FP_N] = off;
  FP_READY = true;
  console.log('fp 加载', (performance.now() - t0).toFixed(0), 'ms, 分块', chunkFiles.length, ', 记录', FP_N, ', 位总数', totalBits);
}

/* ---------- SMILES 归一化 & SMARTS 识别 ---------- */
// 画板 Ketcher(Indigo) 输出的 SMILES 常把苯环写成 Kekulé 形式(大写 C + 显式双键),
// 而目标库 SMILES 由 RDKit 生成(芳香小写 c). 直接把 Kekulé SMILES 交给 RDKit.get_qmol
// 会保留非芳香标志, 导致子结构匹配对芳香环 0 命中. 这里统一经 RDKit 重新感知芳香性.
function normalizeSmiles(smi){
  if (!smi) return smi;
  let m = null;
  try { m = RDKit.get_mol(smi); } catch(e){ m = null; }
  if (!m) return smi;            // 解析失败则原样返回, 交由上层报错
  const out = m.get_smiles();
  m.delete();
  return (out && out.trim()) ? out.trim() : smi;
}
// SMARTS 含通配/逻辑/原子类约束, 不应被当作 SMILES 归一化(会破坏语义); 仅 SMILES 才归一化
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
// 预筛候选(子结构: 重原子数>=QH; 完全相同: ===QH), 时间切片防卡顿
async function collectCands(mode, QH, QE){
  const cands = [];
  let last = performance.now();
  for (let i = 0; i < DATA.length; i++){
    if (!DATA[i]) continue;                       // 未加载分片留空
    if (!DATA[i].s) continue;
    // ATOM_CNT 惰性构建(加载阶段不再同步算 240 万条分子式)
    let ac = ATOM_CNT[i];
    if (ac == null){
      const f = DATA[i].f || ''; ac = 0; let m;
      const re = /([A-Z][a-z]?)(\d*)/g;
      while ((m = re.exec(f)) !== null){ if (m[1] === 'H') continue; ac += (m[2] ? parseInt(m[2], 10) : 1); }
      ATOM_CNT[i] = ac;
    }
    if (mode === 'exact'){ if (ac !== QH) continue; }
    else if (ac < QH) continue;
    if (!elemSuperset(DATA[i].f, QE)) continue;
    cands.push(i);
    if ((i & 4095) === 4095){
      if (STRUCT_ABORT) throw new Error(ABORT_ERR);
      const now = performance.now();
      if (now - last >= 24){ setStructProgress(i / DATA.length); await new Promise(r => setTimeout(r, 0)); last = performance.now(); }
    }
  }
  return cands;
}

/* ---------- 主入口 ---------- */
async function runStructureSearch(){
  if (!RDKit){ alert('化学结构引擎尚未就绪，请稍候重试'); return; }
  if (STRUCT_RUNNING){ STRUCT_ABORT = true; setStructStatus('正在取消…'); return; }
  // 结构检索按 DATA[i] 与指纹库下标对齐, 必须先补全全库分片
  if (window.ensureAllLoaded){
    try {
      setStructStatus('正在补全结构检索所需数据…');
      await window.ensureAllLoaded();
    } catch(e){ alert('补全数据失败：' + e.message); return; }
    // 分片加载现在容错: 个别分片失败不再整轮报废, 但结果会缺那几片, 明确告知用户
    if (window.FAILED_SHARDS && window.FAILED_SHARDS.length){
      setStructStatus('注意：' + window.FAILED_SHARDS.length + ' 个分片加载失败，结果可能不完整；仍可继续检索');
    }
  }
  const mode = document.querySelector('input[name="structMode"]:checked').value;
  const raw = await getStructQuery();
  if (!raw){ alert('请先在画板绘制，或在文本框粘贴 SMILES / SMARTS'); return; }
  const isSmarts = looksLikeSMARTS(raw);
  const input = isSmarts ? raw : normalizeSmiles(raw);   // SMILES 经 RDKit 归一化(统一芳香性)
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
  const matches = [];
  let aborted = false;
  try {
    if (mode === 'sub' || mode === 'exact'){
      setStructStatus('预筛中…');
      const cands = await collectCands(mode, QH, QE);
      const exact = (mode === 'exact');
      setStructStatus((exact ? '精确匹配' : '子结构匹配') + '中… 候选 ' + cands.length.toLocaleString() + ' 条（可点"取消检索"中止）');
      let last = performance.now();
      for (let k = 0; k < cands.length; k++){
        const i = cands[k];
        let mol = null; try { mol = RDKit.get_mol(DATA[i].s); } catch(e){ mol = null; }
        if (mol){
          let res = null;
          try { res = JSON.parse(mol.get_substruct_match(qmol)); } catch(e){ res = null; }
          const n = (res && res.atoms) ? res.atoms.length : 0;
          if (exact ? (n === QH) : (n > 0)) matches.push(i);
          try { mol.delete(); } catch(e){}          // 用完即删, 防 WASM 堆膨胀
        }
        if ((k & 255) === 255){
          if (STRUCT_ABORT) throw new Error(ABORT_ERR);
          const now = performance.now();
          if (now - last >= 24){
            setStructProgress(k / cands.length);
            setStructStatus((exact ? '精确匹配' : '子结构匹配') + '中… ' + (k + 1).toLocaleString() + '/' + cands.length.toLocaleString() + ' · 已匹配 ' + matches.length.toLocaleString());
            await new Promise(r => setTimeout(r, 0));
            last = performance.now();
          }
        }
      }
    } else if (mode === 'similar'){
      await loadFP();
      setStructStatus('相似度计算中…');
      const topN = Math.min(500, Math.max(1, parseInt(document.getElementById('structTopN').value, 10) || 50));
      // 查询指纹 -> 2048 位查表(比逐位二分快一个数量级)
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
            await new Promise(r => setTimeout(r, 0));
            last = performance.now();
          }
        }
      }
      const order = idx.map((v, k) => k).sort((a, b) => sims[b] - sims[a]);
      for (let k = 0; k < order.length && k < topN; k++){
        const i = idx[order[k]];
        matches.push(i);
        if (window.SIM_MAP) window.SIM_MAP[DATA[i].i] = sims[order[k]];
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
    setStructStatus('已取消');
    document.getElementById('status').innerHTML = '结构检索已取消';
    return;
  }
  MATCHED = matches;
  if (mode === 'similar'){ FILTERED = MATCHED.slice(); }
  else { applySort(); }
  page = 0;
  const dt = (performance.now() - t0).toFixed(0);
  const topN = parseInt(document.getElementById('structTopN').value, 10) || 50;
  const modeLabel = mode === 'sub' ? '子结构' : mode === 'exact' ? '完全相同' : '相似度 Top-' + topN;
  document.getElementById('status').innerHTML =
    '结构检索（' + modeLabel + '）匹配 <b>' + matches.length.toLocaleString() + '</b> 条 · 用时 ' + dt + ' ms';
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
  // 官方 standalone 加载完成后向父窗口 postMessage({eventType:'init'}), 监听一次即可
  window.addEventListener('message', (ev) => {
    if (ketcherFrame && ev.source === ketcherFrame.contentWindow &&
        ev.data && ev.data.eventType === 'init'){
      markReady();
    }
  });
  // 兜底：若 'init' 消息因时序漏接, 轮询 contentWindow.ketcher 是否就绪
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
});
