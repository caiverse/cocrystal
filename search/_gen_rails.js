/* 首页两侧滚动结构图生成器 —— 线上唯一渲染入口 search/app.js::molToSVG()。
 *
 * 默认（代表池模式，2026-11-30 起）:
 *   node search/_gen_rails.js
 *   读 data/rail_pool.json (293 类代表), 渲染到 side-structures/pool/<code>.svg,
 *   并重写 rails.js 为纯数据文件 (RAIL_POOL / BATCH_SIZE / BATCHES / VERSION)。
 *   前端按日在 index.html 里切片轮播, 生成器不再碰渲染逻辑。
 *
 * 旧模式: node search/_gen_rails.js --legacy
 *   沿用原 17 条 rails.js 卡片, 生成 side-structures/struct_NN.svg。
 *
 * 取景归一 (_reframe): RDKit get_svg 留大片白边, 这里按真实墨迹 bbox 拟合
 * transform, 让结构在 300x240 画布内居中铺满, 边距固定 10px。 */
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const LEGACY = process.argv.includes('--legacy');
globalThis.window = globalThis; globalThis.addEventListener = () => {}; window.addEventListener = () => {};
window.document = { getElementById: () => null, createElement: () => ({ style: {} }), addEventListener: () => {} };
let src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/'use strict';/, '');
src += '\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0, eval)(src);

const W = 300, H = 240, MARGIN = 10;

/* 取墨迹 bbox(本 SVG 只有 M/L/Q, 数字两两成坐标), 再拟合 transform 居中铺满 */
function _reframe(svg){
  const ds = [...svg.matchAll(/<path[^>]*\bd='([^']+)'/g)].map(m => m[1]);
  if(!ds.length) return svg;
  let x0=1e9,y0=1e9,x1=-1e9,y1=-1e9;
  for(const d of ds){
    const nums = d.match(/-?\d+(?:\.\d+)?/g) || [];
    for(let i=0;i+1<nums.length;i+=2){
      const x=+nums[i], y=+nums[i+1];
      if(x<x0)x0=x; if(x>x1)x1=x; if(y<y0)y0=y; if(y>y1)y1=y;
    }
  }
  const iw=x1-x0, ih=y1-y0;
  if(!(iw>0&&ih>0)) return svg;
  const k=Math.min((W-2*MARGIN)/iw, (H-2*MARGIN)/ih);
  const tx=W/2-k*(x0+x1)/2, ty=H/2-k*(y0+y1)/2;
  return svg.replace(/transform="translate\([^)]*\)\s*scale\([^)]*\)"/,
    `transform="translate(${tx.toFixed(2)},${ty.toFixed(2)}) scale(${k.toFixed(4)})"`);
}

/* ---------- 代表池模式 ---------- */
function buildPool(mod){
  const poolPath = path.join(__dirname, 'data', 'rail_pool.json');
  if(!fs.existsSync(poolPath)){
    console.error('缺 data/rail_pool.json, 请先跑 python build_rails_120.py');
    process.exit(1);
  }
  const pool = JSON.parse(fs.readFileSync(poolPath, 'utf8'));
  const dir = path.join(ROOT, 'side-structures', 'pool');
  fs.mkdirSync(dir, { recursive: true });
  // v3: left/right 两份; 兼容旧版 items
  const groups = pool.left && pool.right ? {left:pool.left, right:pool.right}
                                         : {all:pool.items};
  let ok=0, fail=[];
  for(const side of Object.keys(groups)){
    for(const d of groups[side]){
      if(!d.s){ fail.push(d.code+' 缺 SMILES'); continue; }
      let svg;
      try{ svg = molToSVG(d.s, W, H); }catch(e){ fail.push(d.code+' 渲染异常'); continue; }
      if(!svg){ fail.push(d.code+' 渲染失败'); continue; }
      svg = _reframe(svg);
      fs.writeFileSync(path.join(dir, d.code + '.svg'), svg);
      d.svg = 'side-structures/pool/' + d.code + '.svg';
      ok++;
    }
  }
  if(fail.length){
    console.error('渲染失败 '+fail.length+' 条:\n'+fail.slice(0,20).join('\n'));
    process.exit(1);
  }
  const head = '// 首页两侧滚动结构代表池。由 search/_gen_rails.js 自动生成（与检索站同一渲染器）。\n'
    + '// v3 创新度精选: 98 类代表 + 补齐共 ' + ok + ' 条, 左右各半, 连续滚动不分批。\n'
    + '(function(){\n';
  // rails.js 是展示数据, 不带 SMILES (真相源仍是 data/rail_pool.json)
  const slim = g => g.map(d => { const { s, ...rest } = d; return rest; });
  // 必须显式挂 window: 渲染逻辑已移到 index.html, IIFE 内的 var 是局部的
  let body = 'window.RAIL_VERSION = ' + pool.version + ';\n'
    + 'window.RAIL_MODE = ' + JSON.stringify(pool.mode || 'daily') + ';\n'
    + 'window.RAIL_GENERATED = ' + JSON.stringify(pool.generated) + ';\n';
  if(pool.left && pool.right){
    body += 'window.RAIL_LEFT = ' + JSON.stringify(slim(pool.left)) + ';\n'
         +  'window.RAIL_RIGHT = ' + JSON.stringify(slim(pool.right)) + ';\n';
  }else{
    body += 'window.RAIL_POOL = ' + JSON.stringify(slim(pool.items)) + ';\n'
         +  'window.RAIL_BATCH_SIZE = ' + pool.batch_size + ';\n'
         +  'window.RAIL_BATCHES = ' + pool.batches + ';\n'
         +  'window.RAIL_EPOCH = ' + JSON.stringify(pool.generated) + ';\n';
  }
  fs.writeFileSync(path.join(ROOT, 'rails.js'), head + body + '\n})();\n');
  console.log('代表池生成 '+ok+' 张 SVG -> side-structures/pool/');
  console.log('rails.js 已重写: mode='+(pool.mode||'daily')+' 左右 '+(pool.left?pool.left.length+'/'+pool.right.length:pool.items.length));
}

/* ---------- 旧 17 条模式 ---------- */
function buildLegacy(){
  const rails = fs.readFileSync(path.join(ROOT,'rails.js'),'utf8');
  const m = rails.match(/var RAILS = (\[.*?\]);/s);
  if(!m){ console.error('rails.js 解析失败（已非旧版?）'); process.exit(1); }
  const RAILS = JSON.parse(m[1]);
  const rec = {};
  for(const f of fs.readdirSync(path.join(__dirname,'data')).filter(f=>/^products\.\d+\.json$/.test(f))){
    let arr; try{ arr=JSON.parse(fs.readFileSync(path.join(__dirname,'data',f),'utf8')); }catch(e){ continue; }
    for(const it of arr) if(it && it.code) rec[it.code]=it;
  }
  let ok=0, miss=0;
  for(const d of RAILS){
    const r=rec[d.code];
    if(!r||!r.s){ console.log('缺 SMILES: '+d.code); miss++; continue; }
    let svg=molToSVG(r.s, W, H);
    if(!svg){ console.log('渲染失败: '+d.code); miss++; continue; }
    svg=_reframe(svg);
    fs.writeFileSync(path.join(ROOT, d.svg.replace(/\//g,path.sep)), svg);
    ok++;
  }
  console.log('\n生成 '+ok+' 张, 失败/缺失 '+miss+' 张');
}

const init = require(path.join(__dirname,'lib/rdkit/RDKit_minimal.js')).default;
init({locateFile:f=>path.join(__dirname,'lib/rdkit',f)}).then(mod=>{
  globalThis.__setRDKit(mod);
  mod.prefer_coordgen(true);
  if(LEGACY) buildLegacy(); else buildPool(mod);
});
