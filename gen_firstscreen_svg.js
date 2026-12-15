/* 首屏静态结构式生成器
 * 用检索站**同一个渲染器** search/render.js (node 加载, 与 render_gate.js 同法) 渲染
 * 默认库预览片前 N 条, 产出独立 SVG 文件 + 清单, 供首屏 <img> 直接贴, 不等 wasm。
 *
 * 用法: node gen_firstscreen_svg.js [--n 24] [--shard products.272.pv.json]
 * 产出: search/data/preview/svg/<code>.svg  +  search/data/preview/svg/manifest.json
 *
 * ★ 铁律: 渲染器 render.js 有任何改动, 必须重跑本脚本, 否则静态图与实时图不一致。
 *   prepush_audit.py 会校验渲染器指纹与清单里的渲染器指纹一致。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const SEARCH = path.join(ROOT, 'search');
const PV_DIR = path.join(SEARCH, 'data', 'preview');
const OUT_DIR = path.join(PV_DIR, 'svg');

const argv = process.argv.slice(2);
function argVal(k, d) { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; }
const N = Number(argVal('--n', '24'));
const SHARD = argVal('--shard', 'products.272.pv.json');

/* ---------- 加载渲染器 (复刻 render_gate.js 的注入法) ---------- */
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
window.addEventListener = () => {};
window.document = { getElementById: () => null, createElement: () => ({ style: {} }), addEventListener: () => {} };

const RENDERJS = path.join(SEARCH, 'render.js');
const APPJS = path.join(SEARCH, 'app.js');
let src = fs.readFileSync(APPJS, 'utf8').replace(/'use strict';/, '');
src += '\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0, eval)(src);
let rsrc = fs.readFileSync(RENDERJS, 'utf8').replace(/'use strict';/, '');
rsrc += '\n;globalThis.__setRenderRDKit=(m)=>{RDKit=m;};';
(0, eval)(rsrc);
if (typeof molToSVG !== 'function' || molToSVG.__stub) {
  console.error('FATAL: molToSVG 渲染器未正确加载'); process.exit(2);
}

/* 渲染器指纹: 与 render_gate.js 口径一致(render.js 的 sha1, CRLF 归一) */
function norm(b) { return Buffer.from(String(b).replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8'); }
function sha1(b) { return crypto.createHash('sha1').update(norm(b)).digest('hex'); }
const RENDER_SHA = sha1(fs.readFileSync(RENDERJS, 'utf8'));

const init = require(path.join(SEARCH, 'lib', 'rdkit', 'RDKit_minimal.js')).default;
init({ locateFile: f => path.join(SEARCH, 'lib', 'rdkit', f) }).then(mod => {
  globalThis.__setRDKit(mod);
  globalThis.__setRenderRDKit(mod);
  mod.prefer_coordgen(true);

  const rows = JSON.parse(fs.readFileSync(path.join(PV_DIR, SHARD), 'utf8'));
  const slice = rows.slice(0, N);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const manifest = {
    shard: SHARD,
    count: 0,
    renderSha1: RENDER_SHA,      // 渲染器指纹, 审计据此判断是否需要重生成
    generated: new Date().toISOString().slice(0, 10),
    items: []
  };
  let ok = 0, fail = 0;
  for (const r of slice) {
    if (!r.s || !r.code) continue;
    let svg = null;
    try { svg = molToSVG(r.s, 250, 190); } catch (e) { svg = null; }
    // RDKit 输出以 <?xml ...?> 开头, <svg> 在后面, 不能要求 ^<svg
    if (!svg || !/<svg[\s>]/.test(svg)) {
      console.log('  ! 渲染失败: ' + r.code + ' ' + (r.n || '').slice(0, 20));
      fail++;
      continue;
    }
    // 去掉固定 width/height, 只留 viewBox, 让 <img> 的 CSS 尺寸生效(与首页 rails 同口径)
    svg = svg.replace(/(<svg[^>]*?)\s+width=['"][^'"]*['"]\s+height=['"][^'"]*['"]/, '$1');
    const fn = r.code + '.svg';
    fs.writeFileSync(path.join(OUT_DIR, fn), svg, 'utf8');
    manifest.items.push({ code: r.code, file: fn });
    ok++;
  }
  manifest.count = ok;
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8');
  console.log('\n[首屏静态 SVG] shard=' + SHARD + ' 渲染 ' + ok + ' 张, 失败 ' + fail + ' 张');
  console.log('  渲染器指纹: ' + RENDER_SHA.slice(0, 12));
  console.log('  输出目录: ' + OUT_DIR);
  if (fail) process.exitCode = 1;
}).catch(e => { console.error('FATAL', e); process.exit(3); });
