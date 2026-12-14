const fs=require('fs'),path=require('path');
const ROOT='C:/Users/bc/crystal_bta';
globalThis.window=globalThis;globalThis.addEventListener=()=>{};window.addEventListener=()=>{};
window.document={getElementById:()=>null,createElement:()=>({style:{}}),addEventListener:()=>{}};
let src=fs.readFileSync(path.join(ROOT,'search/app.js'),'utf8').replace(/'use strict';/,'');
src+='\n;globalThis.__setRDKit=(m)=>{RDKit=m;};';
(0,eval)(src);

function parse(txt){
  if(!txt||typeof txt!=='string')return null;
  const lines=txt.split(/\r?\n/),c=lines[3];
  const na=parseInt(c.slice(0,3),10),nb=parseInt(c.slice(3,6),10);
  if(!isFinite(na))return null;
  const atoms=[];for(let i=0;i<na;i++){const L=lines[4+i];atoms.push({el:L.slice(31,34).trim(),x:+L.slice(0,10),y:+L.slice(10,20)});}
  const bonds=[];for(let i=0;i<nb;i++){const L=lines[4+na+i];bonds.push({a:+L.slice(0,3)-1,b:+L.slice(3,6)-1,t:+L.slice(6,9)});}
  return {atoms,bonds};
}
function sig(txt){
  const b=parse(txt);if(!b)return '-';
  const nb=b.atoms.map(()=>[]);b.bonds.forEach(x=>{nb[x.a].push({j:x.b});nb[x.b].push({j:x.a});});
  const out=[];
  b.atoms.forEach((at,i)=>{
    if(at.el!=='P'||nb[i].length!==4)return;
    const angs=[];
    for(let a=0;a<4;a++)for(let c2=a+1;c2<4;c2++){
      const v1={x:b.atoms[nb[i][a].j].x-at.x,y:b.atoms[nb[i][a].j].y-at.y},v2={x:b.atoms[nb[i][c2].j].x-at.x,y:b.atoms[nb[i][c2].j].y-at.y};
      const d=(v1.x*v2.x+v1.y*v2.y)/(Math.hypot(v1.x,v1.y)*Math.hypot(v2.x,v2.y)||1);
      angs.push(Math.round(Math.acos(Math.max(-1,Math.min(1,d)))*180/Math.PI));
    }
    out.push('P'+i+':'+angs.sort((x,y)=>x-y).join('/'));
  });
  return out.join(' ')||'-';
}
// 包住所有 _prp* 阶段函数：只记 4 配位 P 的角度签名变化
const names=Object.keys(globalThis).filter(k=>/^_prp/.test(k)&&typeof globalThis[k]==='function');
names.forEach(nm=>{
  const orig=globalThis[nm];
  globalThis[nm]=function(...args){
    const before=sig(args[0]);
    const r=orig.apply(this,args);
    const after=sig(r);
    if(before!=='-'||after!=='-'){
      if(nm!=='_prpDbgCross'&&nm!=='_prpDbgONO'&&before!==after)console.log('  ['+nm+']',before,'->',after);
    }
    return r;
  };
});
const init=require(path.join(ROOT,'search/lib/rdkit/RDKit_minimal.js')).default;
init({locateFile:f=>path.join(ROOT,'search/lib/rdkit',f)}).then(mod=>{
  globalThis.__setRDKit(mod);mod.prefer_coordgen(true);
  const S=process.argv[2];
  console.log('== 渲染',S);
  molToSVG(S,300,240);
  console.log('最终',sig(globalThis.__PRP_LASTBLK));
});
