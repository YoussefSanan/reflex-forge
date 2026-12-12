'use strict';
/* Auto-update: on serve startup (+ periodic idle check) compare
 * npm latest; if newer, install globally and re-exec same args.
 * User never manually updates again (owner 2026-12-13). */
const { spawn, spawnSync } = require('child_process');
function cmp(a,b){const x=String(a).split('.').map(Number),y=String(b).split('.').map(Number);
  for(let i=0;i<3;i++){if((x[i]||0)!==(y[i]||0))return (x[i]||0)-(y[i]||0);}return 0;}
async function checkAndUpdate(opts){
  opts=opts||{};
  if(process.env.REFLEX_NO_AUTOUPDATE||process.env.REFLEX_AUTOUPDATED) return {updated:false,reason:'guard'};
  const current=opts.current||require('../package.json').version;
  const fetchFn=opts.fetchFn||fetch;
  let latest=null;
  try{
    const ctrl=new AbortController(); const t=setTimeout(()=>ctrl.abort(),4000);
    const r=await fetchFn('https://registry.npmjs.org/reflex-code-eg/latest',{signal:ctrl.signal});
    clearTimeout(t);
    if(!r.ok) return {updated:false,reason:'registry'};
    latest=(await r.json()).version;
  }catch(_){return {updated:false,reason:'offline'};}
  if(!latest||cmp(latest,current)<=0) return {updated:false,current,latest};
  const log=opts.log||console.log;
  log('في تحديث جديد لريفلكس ('+latest+') — بحدّث لوحدي وبكمل…');
  const npm=process.platform==='win32'?'npm.cmd':'npm';
  const run=opts.runInstall||((cmd,args)=>spawnSync(cmd,args,{stdio:'inherit',shell:process.platform==='win32'}));
  const r=run(npm,['install','-g','reflex-code-eg@'+latest]);
  if(!r||r.status!==0){log('التحديث مكملش، مكمل بالنسخة الحالية.');return {updated:false,reason:'install',latest};}
  if(opts.noReexec) return {updated:true,latest};
  const child=spawn(process.execPath,[process.argv[1]].concat(process.argv.slice(2)),
    {stdio:'inherit',env:Object.assign({},process.env,{REFLEX_AUTOUPDATED:'1'})});
  child.on('exit',(code)=>process.exit(code||0));
  return {updated:true,latest,reexec:true};
}
module.exports={checkAndUpdate,cmp};
