'use strict'
// LocalShield · «Производительность». Только чтение: размеры, списки, имена.
// Внешние утилиты — только через ctx.run, по абсолютным путям из COMMANDS, с константными аргументами.
const fsp=require('node:fs/promises'),path=require('node:path'),nodeOs=require('node:os'),crypto=require('node:crypto')

const LIMIT=Object.freeze({plists:300,apps:400,children:400,dirEntries:20000,entries:250000,depth:32,ms:60000,top:10,denied:50,refs:2000,batch:48,pool:3,jobs:4,startupFiles:200,winVendors:300,winSub:150})
const TIMEOUT=Object.freeze({plutil:4000,ps:5000,reg:8000,powershell:20000})
const SYSROOT=process.env.SystemRoot||'C:\\Windows'
const COMMANDS=Object.freeze({
 ps:'/bin/ps',
 plutil:'/usr/bin/plutil',
 reg:path.win32.join(SYSROOT,'System32','reg.exe'),
 powershell:path.win32.join(SYSROOT,'System32','WindowsPowerShell','v1.0','powershell.exe')
})
// -c: только имя исполняемого файла, без пути и аргументов командной строки.
const PS_ARGS=Object.freeze(['-A','-c','-o','pcpu=,rss=,comm='])
// Два снимка Get-Process с интервалом 0,5 с; ProcessName не содержит ни пути, ни аргументов.
const TOP_INTERVAL=0.5
const PS_TOP="$ErrorActionPreference='SilentlyContinue';$a=@{};foreach($p in Get-Process){$a[$p.Id]=$p.CPU};Start-Sleep -Milliseconds 500;$r=foreach($p in Get-Process){$c=0;if($p.CPU -ne $null -and $a[$p.Id] -ne $null){$c=$p.CPU-$a[$p.Id]};[pscustomobject]@{n=$p.ProcessName;c=[math]::Round($c,3);m=$p.WorkingSet64}};ConvertTo-Json -InputObject @($r) -Compress"
const POWERSHELL_ARGS=Object.freeze(['-NoProfile','-NonInteractive','-Command',PS_TOP])
const RUN_KEYS=Object.freeze([
 ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','user',false],
 ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce','user',true],
 ['HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','system',false],
 ['HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce','system',true]
])
const UNINSTALL_KEYS=Object.freeze([
 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
 'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
])
const UNINSTALL_VALUES=Object.freeze(['DisplayName','Publisher'])
// Почта, ключи, кошельки, пароли, профили браузеров: одна строка с размером, в предпросмотр не попадает.
const SENSITIVE=/(mail|keychain|wallet|passw|1password|bitwarden|keepass|lastpass|dashlane|electrum|exodus|metamask|ledger|trezor|gnupg|(^|\W)\.?ssh($|\W)|user data|profiles?$|cookies)/i
const CACHE_DIR=/^(cache|caches|code cache|gpucache|cache_data|cachestorage|shadercache|grshadercache|logs?|crashpad|crashes)$/i
const PROFILE_DIR=/^(user data|profiles?)$/i
const WIN_SKIP=new Set(['temp','microsoft','packages','programs','crashdumps','d3dscache','nvidia','amd','intel','comms','connecteddevicesplatform','publishers','placesdb','virtualstore','history','temporary internet files','application data'])
const WIN_KEEP=new Set(['microsoft','windows','nvidia','amd','intel','google','apple','mozilla'])

class Cancelled extends Error{}
const bad=()=>{throw Error('bad')}
const tick=()=>new Promise(done=>setImmediate(done))
const sleep=ms=>new Promise(done=>setTimeout(done,ms))
const num=v=>Number.isFinite(Number(v))?Number(v):0
const clamp=v=>Math.min(1,Math.max(0,num(v)))
const round=(v,d=4)=>Math.round(v*10**d)/10**d
const denyCode=e=>e&&(e.code==='EACCES'||e.code==='EPERM')
function safe(fn,fallback){try{return fn()}catch{return fallback}}

// Последний компонент пути; для строки без -c у ps дополнительно отрезаются аргументы.
function baseName(s){
 let v=String(s==null?'':s).replace(/[\u0000-\u001f\u007f]/g,'').trim().replace(/^"+|"+$/g,'')
 v=v.split(/[\\/]/).pop().trim()
 return v.slice(0,128)
}
function procName(s){
 let v=String(s==null?'':s).replace(/[\u0000-\u001f\u007f]/g,'').trim()
 if(/[\\/]/.test(v))v=v.split(/[\\/]/).pop().replace(/\s+-.*$/,'').trim()
 return v.slice(0,64)
}

function finishTop(map){
 return [...map.values()]
  .sort((a,b)=>b.cpu-a.cpu||b.mem-a.mem||(a.name<b.name?-1:a.name>b.name?1:0))
  .slice(0,LIMIT.top)
  .map(x=>({name:x.name,cpu:round(clamp(x.cpu)),mem:Math.round(x.mem),count:x.count}))
}
function addProc(map,name,cpu,mem){
 const x=map.get(name)||{name,cpu:0,mem:0,count:0}
 x.cpu+=Math.max(0,cpu);x.mem+=Math.max(0,mem);x.count++;map.set(name,x)
}
// Вывод `/bin/ps -A -c -o pcpu=,rss=,comm=`. Нет ни одной строки — null (данных нет).
function psMap(out,cores){
 if(typeof out!=='string')return null
 const map=new Map(),n=Math.max(1,num(cores)||1)
 for(const line of out.split(/\r?\n/)){
  const m=/^\s*(\d+(?:[.,]\d+)?)\s+(\d+)\s+(\S.*?)\s*$/.exec(line)
  if(!m)continue
  const name=procName(m[3])
  if(!name)continue
  addProc(map,name,Number(m[1].replace(',','.'))/100/n,Number(m[2])*1024)
 }
 return map.size?map:null
}
function parsePs(out,cores){const map=psMap(out,cores);return map?finishTop(map):null}
// Вывод PS_TOP: [{n,c,m}] или одиночный объект. Битый JSON — null.
function getProcessMap(out,cores,interval=TOP_INTERVAL){
 if(typeof out!=='string'||!out.trim())return null
 let d
 try{d=JSON.parse(out.replace(/^\uFEFF/,'').trim())}catch{return null}
 if(d&&typeof d==='object'&&!Array.isArray(d))d=[d]
 if(!Array.isArray(d))return null
 const map=new Map(),n=Math.max(1,num(cores)||1)
 for(const x of d){
  if(!x||typeof x!=='object')continue
  const name=procName(x.n)
  if(!name)continue
  addProc(map,name,num(x.c)/interval/n,num(x.m))
 }
 return map
}
function parseGetProcess(out,cores,interval){const map=getProcessMap(out,cores,interval);return map?finishTop(map):null}
// Сколько процессов учтено всего (до отбора топа): только число, без имён.
const procTotal=map=>{let n=0;for(const x of map.values())n+=x.count;return n}
// JSON из `plutil -convert json -o - <plist>`.
function plistInfo(out){
 if(typeof out!=='string')return null
 let d
 try{d=JSON.parse(out)}catch{return null}
 if(!d||typeof d!=='object'||Array.isArray(d))return null
 const prog=typeof d.Program==='string'?d.Program:Array.isArray(d.ProgramArguments)&&typeof d.ProgramArguments[0]==='string'?d.ProgramArguments[0]:typeof d.BundleProgram==='string'?d.BundleProgram:null
 return {label:typeof d.Label==='string'&&d.Label.trim()?baseName(d.Label):null,program:prog?baseName(prog)||null:null,enabled:d.Disabled!==true}
}
// Вывод `reg.exe query`: строки вида «    Имя    REG_SZ    Данные».
function parseReg(out){
 if(typeof out!=='string')return []
 const rows=[];let key=null
 for(const line of out.split(/\r?\n/)){
  if(/^HKEY_/i.test(line)){key=line.trim();continue}
  const m=/^ {4}(.*?) {4}(REG_[A-Z_]+)(?: {4}(.*))?$/.exec(line)
  if(m)rows.push({key,name:m[1],type:m[2],data:(m[3]||'').trim()})
 }
 return rows
}
// Имя исполняемого файла из командной строки Run, без аргументов.
function regProgram(data){
 let s=String(data==null?'':data).trim()
 if(!s)return null
 if(s[0]==='"'){const e=s.indexOf('"',1);s=e>0?s.slice(1,e):s.slice(1)}
 else{const m=/^(.*?\.(?:exe|com|bat|cmd|lnk|vbs|js|ps1|scr|msi))(?=[\s,]|$)/i.exec(s);s=m?m[1]:s.split(/\s+/)[0]}
 return baseName(s)||null
}
const idLike=n=>/^[a-z][a-z0-9-]*(\.[A-Za-z0-9_-]+){2,}$/i.test(String(n))
const vendorOf=id=>id.split('.').slice(0,2).join('.')
// Остаток на macOS: имя — идентификатор пакета, и ни одно установленное приложение того же издателя его не объясняет.
function orphanMac(name,installed){
 if(!installed||!installed.size||!idLike(name))return false
 const n=String(name).toLowerCase()
 if(n.startsWith('com.apple.'))return false
 const v=vendorOf(n)
 for(const id of installed)if(id===n||n.startsWith(id+'.')||id.startsWith(n+'.')||vendorOf(id)===v)return false
 return true
}
const norm=s=>String(s==null?'':s).toLowerCase().replace(/[^a-z0-9]/g,'')
// Остаток на Windows: имя каталога в LOCALAPPDATA не встречается ни в DisplayName, ни в Publisher.
function orphanWin(vendor,installed){
 const v=norm(vendor)
 if(!installed||!installed.length||v.length<4||WIN_KEEP.has(v))return false
 return !installed.some(x=>x.includes(v)||(x.length>=4&&v.includes(x)))
}

function defaultRoots(ctx){
 const home=ctx.home
 if(typeof home!=='string'||!path.isAbsolute(home))throw Error('home')
 if(ctx.platform==='darwin'){
  const lib=path.join(home,'Library')
  return {
   launch:[{dir:path.join(lib,'LaunchAgents'),scope:'user',kind:'agent'},{dir:'/Library/LaunchAgents',scope:'system',kind:'agent'},{dir:'/Library/LaunchDaemons',scope:'system',kind:'daemon'}],
   apps:['/Applications',path.join(home,'Applications')],
   startupDir:null,
   caches:[{dir:path.join(lib,'Caches'),kind:'cache',mode:'children'},{dir:path.join(lib,'Logs'),kind:'log',mode:'children'},{dir:nodeOs.tmpdir(),kind:'temp',mode:'single',name:'Временные файлы'}],
   disk:'/'
  }
 }
 // Каталоги пользователя выводятся только из ctx.home (окружение процесса не читается): перенаправленный AppData не поддержан.
 const local=path.join(home,'AppData','Local'),roaming=path.join(home,'AppData','Roaming')
 const one=(rel,kind,name)=>({dir:path.join(local,...rel),kind,mode:'single',name})
 return {
  launch:[],apps:[],
  startupDir:path.join(roaming,'Microsoft','Windows','Start Menu','Programs','Startup'),
  caches:[one(['Temp'],'temp','Временные файлы'),one(['CrashDumps'],'log','Аварийные дампы'),one(['D3DSCache'],'cache','Кеш шейдеров DirectX'),
   one(['Microsoft','Windows','INetCache'],'cache','Кеш интернета Windows'),one(['Microsoft','Windows','WER'],'log','Отчёты об ошибках Windows'),
   one(['NVIDIA','DXCache'],'cache','Кеш шейдеров NVIDIA DirectX'),one(['NVIDIA','GLCache'],'cache','Кеш шейдеров NVIDIA OpenGL'),one(['AMD','DxCache'],'cache','Кеш шейдеров AMD'),
   {dir:local,kind:'cache',mode:'apps'}],
  disk:(process.env.SystemDrive||'C:')+'\\'
 }
}

// ---------- демо: вымышленные данные, без fs и run ----------
const GiB=1024**3,MiB=1024**2,DEMO_NOW=Date.UTC(2026,11,1,10,0,0),DAY=86400000
function demoResult(platform){
 const mac=platform!=='win32'
 const startup=mac?[
  ['com.example.updater','agent','user','ExampleUpdater',true],['com.example.sync.helper','agent','user','SyncHelper',true],['net.fiction.launcher','agent','user','Launcher',true],
  ['org.sample.backupd','daemon','system','backupd',true],['com.demo.vpn.helper','daemon','system','DemoVPNHelper',true],['com.demo.legacy-agent','agent','system','LegacyAgent',false]
 ]:[
  ['ExampleSync','run','user','ExampleSync.exe',null],['Fiction Chat','run','user','FictionChat.exe',null],['SampleUpdate','run','system','SampleUpdate.exe',null],
  ['DemoTray','run','system','DemoTray.exe',null],['Заметки Демо','startup','user','Заметки Демо.lnk',true]
 ]
 const caches=(mac?[
  ['com.oldvendor.Player','cache',1.4*GiB,3120,40,true],['com.example.Editor','cache',820*MiB,1904,2,false],['Example Browser','cache',640*MiB,8811,0,false],
  ['Временные файлы','temp',310*MiB,912,0,false],['net.retired.PhotoTool','cache',260*MiB,402,95,true],['DiagnosticReports','log',48*MiB,77,6,false],
  ['com.sample.Mail','cache',35*MiB,120,1,false,true],['com.example.updater','log',12*MiB,24,3,false]
 ]:[
  ['Временные файлы','temp',2.1*GiB,14200,0,false],['OldPlayer · Cache','cache',1.1*GiB,2400,60,true],['Example Browser · GPUCache','cache',420*MiB,300,1,false],
  ['Кеш шейдеров DirectX','cache',380*MiB,220,4,false],['FictionChat · Code Cache','cache',210*MiB,1630,0,false],['Аварийные дампы','log',96*MiB,5,30,false],
  ['RetiredTool · logs','log',44*MiB,80,120,true]
 ]).map(([name,kind,bytes,files,age,orphan,locked],i)=>({name,kind,bytes:Math.round(bytes),files,mtime:DEMO_NOW-age*DAY,orphan,locked:!!locked,partial:false,ref:'d'+(i+1)}))
 const cacheBytes=caches.filter(x=>!x.locked).reduce((s,x)=>s+x.bytes,0),orphanBytes=caches.filter(x=>x.orphan).reduce((s,x)=>s+x.bytes,0)
 return {
  perf:{cpu:{model:'Демо-процессор, 8 ядер',cores:8,load:0.23},mem:{total:16*GiB,used:Math.round(9.6*GiB)},uptime:3*86400+5*3600+12*60,disk:{total:494*1000**3,free:121*1000**3},
   top:[['Демо-браузер',0.081,1.9*GiB,14],['Редактор',0.034,820*MiB,3],['Синхронизация',0.012,140*MiB,1],['Почта Демо',0.006,310*MiB,2],['Индексатор',0.004,96*MiB,1]].map(([name,cpu,mem,count])=>({name,cpu,mem:Math.round(mem),count})),processes:412},
  startup:startup.map(([name,kind,scope,program,enabled],i)=>({name,kind,scope,program,enabled,signedBy:null,ref:kind==='run'?null:'s'+(i+1)})),
  caches,totals:{cacheBytes,orphanBytes},denied:mac?[{area:'caches',name:'com.apple.Safari',reason:'access'}]:[{area:'startup',name:'HKLM RunOnce',reason:'access'}],truncated:false
 }
}

function create(ctx,env={}){
 if(!ctx||typeof ctx!=='object')throw Error('bad')
 const demo=!!ctx.demo,mac=ctx.platform==='darwin',win=ctx.platform==='win32'
 if(!mac&&!win)throw Error('platform')
 const F=env.fs||fsp,O=env.os||nodeOs,R=demo?null:(env.roots||defaultRoots(ctx))
 const jobs=new Map()
 let refs=new Map(),seq=0,prevTimes=null,lastLoad=null,demoTick=0,demoRefs=null

 function obj(p,keys){
  if(p===undefined||p===null){if(keys.length)bad();return {}}
  if(typeof p!=='object'||Array.isArray(p))bad()
  for(const k of Object.keys(p))if(!keys.includes(k))bad()
  return p
 }
 function jobOf(p){
  const {job}=obj(p,['job'])
  if(typeof job!=='string'||!/^[a-z0-9]{1,40}$/.test(job))bad()
  const j=jobs.get(job)
  if(!j)bad()
  return j
 }
 async function exec(file,args,timeout){
  try{
   const r=await ctx.run(file,args,{timeout})
   if(!r||typeof r!=='object')return {ok:false,out:'',err:''}
   return {ok:!!r.ok,out:typeof r.out==='string'?r.out:'',err:typeof r.err==='string'?r.err:''}
  }catch{return {ok:false,out:'',err:''}}
 }
 function cpuTimes(){
  const list=safe(()=>O.cpus(),[])||[]
  let idle=0,total=0
  for(const c of list){const t=c&&c.times;if(!t)continue;idle+=num(t.idle);total+=num(t.user)+num(t.nice)+num(t.sys)+num(t.idle)+num(t.irq)}
  return list.length?{idle,total,at:Date.now()}:null
 }
 // Разность os.cpus() между вызовами; первый вызов или пауза >10 с — короткий замер 250 мс.
 async function cpuLoad(){
  let a=prevTimes
  if(!a||Date.now()-a.at>10000){a=cpuTimes();if(!a)return null;await sleep(env.sampleMs??250)}
  const b=cpuTimes()
  if(!b)return null
  prevTimes=b
  const dt=b.total-a.total
  if(dt>0)lastLoad=round(clamp(1-(b.idle-a.idle)/dt))
  return lastLoad??0
 }
 function memNow(){
  const total=num(safe(()=>O.totalmem(),0)),free=num(safe(()=>O.freemem(),0))
  return {total,used:Math.max(0,total-free)}
 }
 const newRef=()=>'r'+crypto.randomBytes(8).toString('hex')
 function check(job){if(job.cancelled)throw new Cancelled()}

 async function listDir(dir,cap){
  const h=await F.opendir(dir,{bufferSize:64}),list=[]
  let more=false
  for await(const d of h){if(list.length>=cap){more=true;break}list.push(d)}
  return {list,more}
 }
 // Размер каталога: lstat, без перехода по ссылкам, пачками, с отменой и общим бюджетом.
 async function measure(dir,budget,job){
  const r={bytes:0,files:0,mtime:0,denied:false,partial:false},stack=[[dir,0]]
  const cut=()=>{r.partial=true;budget.truncated=true}
  while(stack.length){
   check(job)
   if(budget.entries>=LIMIT.entries||Date.now()>budget.deadline){cut();break}
   const [d,depth]=stack.pop()
   let res
   try{res=await listDir(d,LIMIT.dirEntries)}catch(e){if(denyCode(e))r.denied=true;continue}
   if(res.more)cut()
   const files=[]
   for(const x of res.list){
    budget.entries++
    if(x.isSymbolicLink())continue
    const p=path.join(d,x.name)
    if(x.isDirectory()){if(depth+1<LIMIT.depth)stack.push([p,depth+1]);else cut()}
    else if(x.isFile())files.push(p)
   }
   for(let i=0;i<files.length;i+=LIMIT.batch){
    check(job)
    const stats=await Promise.all(files.slice(i,i+LIMIT.batch).map(p=>F.lstat(p).catch(e=>e)))
    for(const s of stats){
     if(s instanceof Error){if(denyCode(s))r.denied=true;continue}
     if(!s.isFile())continue
     r.bytes+=num(s.size);r.files++
     if(s.mtimeMs>r.mtime)r.mtime=s.mtimeMs
    }
    await tick()
   }
   await tick()
  }
  r.mtime=Math.round(r.mtime)
  return r
 }
 async function pool(items,n,fn,job){
  let i=0
  async function worker(){while(i<items.length){check(job);const x=items[i++];await fn(x)}}
  await Promise.all(Array.from({length:Math.min(n,items.length)},worker))
 }
 const byName=(a,b)=>a.toLowerCase()<b.toLowerCase()?-1:a.toLowerCase()>b.toLowerCase()?1:0

 async function perf(deny){
  const cpus=safe(()=>O.cpus(),[])||[],cores=Math.max(1,cpus.length)
  const load=await cpuLoad()
  let disk=null
  try{const s=await F.statfs(R.disk);disk={total:num(s.blocks)*num(s.bsize),free:num(s.bavail)*num(s.bsize)}}
  catch(e){deny('perf','Диск',denyCode(e)?'access':'run')}
  let map
  if(mac){const r=await exec(COMMANDS.ps,[...PS_ARGS],TIMEOUT.ps);map=r.ok?psMap(r.out,cores):null}
  else{const r=await exec(COMMANDS.powershell,[...POWERSHELL_ARGS],TIMEOUT.powershell);map=r.ok?getProcessMap(r.out,cores):null}
  const top=map?finishTop(map):null,processes=map?procTotal(map):null
  if(!top)deny('perf','Процессы','run')
  const model=String((cpus[0]&&cpus[0].model)||'').replace(/\s+/g,' ').trim().slice(0,80)||null
  return {cpu:{model,cores:cpus.length||null,load},mem:memNow(),uptime:Math.round(num(safe(()=>O.uptime(),0))),disk,top,processes}
 }

 async function startupMac(job,refsNew,deny,budget){
  const out=[]
  for(const {dir,scope,kind} of R.launch){
   check(job)
   let res
   try{res=await listDir(dir,LIMIT.plists)}catch(e){if(denyCode(e))deny('startup',path.basename(dir),'access');continue}
   if(res.more)budget.truncated=true
   const items=res.list.filter(x=>x.name.endsWith('.plist')&&(x.isFile()||x.isSymbolicLink()))
   await pool(items,LIMIT.pool,async x=>{
    const abs=path.join(dir,x.name),fallback=x.name.replace(/\.plist$/,'')
    if(x.isSymbolicLink()){out.push({name:fallback,kind,scope,program:null,enabled:null,signedBy:null,ref:null,link:true});return}
    const r=await exec(COMMANDS.plutil,['-convert','json','-o','-',abs],TIMEOUT.plutil)
    const info=r.ok?plistInfo(r.out):null
    if(!info)deny('startup',fallback,'run')
    const ref=newRef();refsNew.set(ref,{abs,root:dir,cache:false})
    out.push({name:(info&&info.label)||fallback,kind,scope,program:info?info.program:null,enabled:info?info.enabled:null,signedBy:null,ref})
   },job)
  }
  return out
 }
 async function startupWin(job,refsNew,deny,budget){
  const out=[]
  for(const [key,scope,once] of RUN_KEYS){
   check(job)
   const label=key.slice(0,4)+' '+key.split('\\').pop()
   const r=await exec(COMMANDS.reg,['query',key],TIMEOUT.reg)
   if(!r.ok){
    const msg=r.err+' '+r.out
    if(/unable to find|не уда[её]тся найти|не удалось найти/i.test(msg))continue
    deny('startup',label,/denied|отказано/i.test(msg)?'access':'run');continue
   }
   for(const v of parseReg(r.out)){
    if(!v.data&&/^\(.*\)$/.test(v.name))continue
    out.push({name:baseName(v.name)||'(без имени)',kind:'run',scope,program:regProgram(v.data),enabled:null,signedBy:null,ref:null,once})
   }
  }
  if(R.startupDir){
   try{
    const res=await listDir(R.startupDir,LIMIT.startupFiles)
    if(res.more)budget.truncated=true
    for(const x of res.list){
     if(!x.isFile()||/^desktop\.ini$/i.test(x.name))continue
     const ref=newRef();refsNew.set(ref,{abs:path.join(R.startupDir,x.name),root:R.startupDir,cache:false})
     out.push({name:x.name.replace(/\.[^.]+$/,'')||x.name,kind:'startup',scope:'user',program:baseName(x.name),enabled:true,signedBy:null,ref})
    }
   }catch(e){if(denyCode(e))deny('startup','Автозагрузка','access')}
  }
  return out
 }

 async function installedMac(job,budget){
  const bundles=[],set=new Set()
  for(const dir of R.apps){
   let res
   try{res=await listDir(dir,LIMIT.apps)}catch{continue}
   for(const x of res.list){
    if(bundles.length>=LIMIT.apps){budget.truncated=true;break}
    if(!x.isDirectory())continue
    if(x.name.endsWith('.app')){bundles.push(path.join(dir,x.name));continue}
    try{
     const sub=await listDir(path.join(dir,x.name),100)
     for(const y of sub.list)if(y.isDirectory()&&y.name.endsWith('.app')&&bundles.length<LIMIT.apps)bundles.push(path.join(dir,x.name,y.name))
    }catch{}
   }
  }
  await pool(bundles,LIMIT.pool,async b=>{
   const r=await exec(COMMANDS.plutil,['-extract','CFBundleIdentifier','raw','-o','-',path.join(b,'Contents','Info.plist')],TIMEOUT.plutil)
   const id=r.ok?r.out.trim().toLowerCase():''
   if(idLike(id))set.add(id)
  },job)
  return set
 }
 async function installedWin(job){
  const list=[]
  for(const key of UNINSTALL_KEYS)for(const v of UNINSTALL_VALUES){
   check(job)
   const r=await exec(COMMANDS.reg,['query',key,'/s','/v',v],TIMEOUT.reg)
   if(!r.ok)continue
   for(const x of parseReg(r.out)){const n=norm(x.data);if(n.length>=3)list.push(n)}
  }
  return [...new Set(list)]
 }

 async function winAppRows(local,job,budget){
  const rows=[]
  let res
  try{res=await listDir(local,LIMIT.winVendors)}catch{return rows}
  if(res.more)budget.truncated=true
  for(const v of res.list){
   check(job)
   if(rows.length>=LIMIT.children){budget.truncated=true;break}
   if(!v.isDirectory()||WIN_SKIP.has(v.name.toLowerCase()))continue
   const p1=path.join(local,v.name)
   let s1
   try{s1=await listDir(p1,LIMIT.winSub)}catch{continue}
   for(const x of s1.list){
    if(!x.isDirectory())continue
    if(CACHE_DIR.test(x.name)){rows.push({name:v.name+' · '+x.name,kind:/^(logs?|crashpad|crashes)$/i.test(x.name)?'log':'cache',dir:path.join(p1,x.name),root:local,vendor:v.name});continue}
    if(PROFILE_DIR.test(x.name))continue
    let s2
    try{s2=await listDir(path.join(p1,x.name),LIMIT.winSub)}catch{continue}
    for(const y of s2.list)if(y.isDirectory()&&CACHE_DIR.test(y.name))rows.push({name:v.name+' · '+x.name+' · '+y.name,kind:/^(logs?|crashpad|crashes)$/i.test(y.name)?'log':'cache',dir:path.join(p1,x.name,y.name),root:local,vendor:v.name})
   }
   await tick()
  }
  return rows
 }
 async function caches(job,refsNew,deny,budget,installed,progress){
  const rows=[]
  for(const c of R.caches){
   check(job)
   if(c.mode==='single'){
    try{const st=await F.lstat(c.dir);if(st.isDirectory()&&!st.isSymbolicLink())rows.push({name:c.name,kind:c.kind,dir:c.dir,root:c.dir,vendor:null})}
    catch(e){if(denyCode(e))deny('caches',c.name,'access')}
   }else if(c.mode==='children'){
    let res
    try{res=await listDir(c.dir,LIMIT.children)}catch(e){if(denyCode(e))deny('caches',path.basename(c.dir),'access');continue}
    if(res.more)budget.truncated=true
    for(const x of res.list)if(x.isDirectory()&&!x.isSymbolicLink())rows.push({name:x.name,kind:c.kind,dir:path.join(c.dir,x.name),root:c.dir,vendor:x.name})
   }else if(c.mode==='apps')rows.push(...await winAppRows(c.dir,job,budget))
  }
  const out=[]
  for(let i=0;i<rows.length;i++){
   check(job)
   progress(i/Math.max(1,rows.length))
   const row=rows[i],m=await measure(row.dir,budget,job)
   if(m.denied)deny('caches',row.name,'access')
   const locked=SENSITIVE.test(row.name)
   const orphan=!locked&&!!row.vendor&&(mac?orphanMac(row.vendor,installed):orphanWin(row.vendor,installed))
   const ref=newRef();refsNew.set(ref,{abs:row.dir,root:row.root,cache:true,bytes:m.bytes,files:m.files,locked})
   out.push({name:row.name,kind:row.kind,bytes:m.bytes,files:m.files,mtime:m.mtime||null,orphan,locked,partial:m.partial||m.denied,ref})
  }
  return out.sort((a,b)=>b.bytes-a.bytes||byName(a.name,b.name))
 }

 async function work(job){
  const budget={entries:0,deadline:Date.now()+LIMIT.ms,truncated:false},denied=[],refsNew=new Map()
  const deny=(area,name,reason)=>{if(denied.length<LIMIT.denied)denied.push({area,name:String(name).slice(0,128),reason});else budget.truncated=true}
  const at=(phase,p)=>{check(job);job.phase=phase;job.progress=round(p,3)}
  at('perf',0.02)
  const p=await perf(deny)
  at('startup',0.15)
  const startup=(await(mac?startupMac:startupWin)(job,refsNew,deny,budget)).sort((a,b)=>(a.scope===b.scope?0:a.scope==='user'?-1:1)||byName(a.name,b.name))
  at('apps',0.3)
  const installed=await(mac?installedMac(job,budget):installedWin(job))
  at('caches',0.4)
  const list=await caches(job,refsNew,deny,budget,installed,f=>{job.progress=round(0.4+0.6*f,3)})
  check(job)
  const cacheBytes=list.filter(x=>!x.locked).reduce((s,x)=>s+x.bytes,0),orphanBytes=list.filter(x=>x.orphan).reduce((s,x)=>s+x.bytes,0)
  refs=refsNew
  return {perf:p,startup,caches:list,totals:{cacheBytes,orphanBytes},denied,truncated:budget.truncated}
 }
 function startJob(){
  for(const j of jobs.values())if(j.state==='running'){j.cancelled=true;j.state='cancelled'}
  const id='j'+(++seq).toString(36)+crypto.randomBytes(5).toString('hex')
  const job={id,state:'running',progress:0,phase:'start',result:undefined,cancelled:false,ticks:0}
  jobs.set(id,job)
  for(const k of jobs.keys()){if(jobs.size<=LIMIT.jobs)break;if(k!==id)jobs.delete(k)}
  if(!demo)Promise.resolve().then(()=>work(job)).then(r=>{
   if(job.cancelled)return
   job.result=r;job.state='done';job.progress=1;job.phase='done'
  },e=>{
   if(job.cancelled||e instanceof Cancelled){job.state='cancelled';job.phase='cancelled';return}
   job.state='error';job.phase='error'
  })
  return {job:id}
 }
 function ensureDemo(){
  if(!demoRefs){const r=demoResult(ctx.platform);demoRefs=new Map(r.caches.map(x=>[x.ref,{cache:true,bytes:x.bytes,files:x.files,locked:x.locked}]))}
  return demoRefs
 }
 async function lookup(ref){
  const map=demo?ensureDemo():refs
  const x=map.get(ref)
  if(!x)throw Error('stale')
  return x
 }

 return {
  async sample(p){
   obj(p,[])
   if(demo){
    const n=demoTick++
    return {cpu:round(0.22+0.08*Math.sin(n*0.9),3),mem:{total:16*GiB,used:Math.round(9.6*GiB+0.3*GiB*Math.sin(n*0.4))}}
   }
   return {cpu:await cpuLoad(),mem:memNow()}
  },
  async scan(p){obj(p,[]);return startJob()},
  async status(p){
   const j=jobOf(p)
   if(demo&&j.state==='running'){
    j.ticks++
    j.progress=round(Math.min(1,j.ticks/3),3);j.phase=['perf','startup','caches','done'][Math.min(3,j.ticks)]
    if(j.ticks>=3){j.state='done';j.result=demoResult(ctx.platform);ensureDemo()}
   }
   const s={state:j.state,progress:j.state==='done'?1:j.progress,phase:j.phase}
   if(j.state==='done')s.result=j.result
   return s
  },
  async cancel(p){
   const j=jobOf(p)
   if(j.state==='running'){j.cancelled=true;j.state='cancelled';j.phase='cancelled'}
   return {state:j.state}
  },
  // Предпросмотр: суммирует только известные ref кешей; ничего не удаляет.
  async plan(p){
   const {refs:list}=obj(p,['refs'])
   if(!Array.isArray(list)||list.length>LIMIT.refs||list.some(x=>typeof x!=='string'||!x||x.length>64))bad()
   const map=demo?ensureDemo():refs
   let bytes=0,files=0,items=0
   for(const ref of new Set(list)){
    const x=map.get(ref)
    if(!x||!x.cache||x.locked)continue
    bytes+=x.bytes;files+=x.files;items++
   }
   return {bytes,files,items}
  },
  async reveal(p){
   const {ref}=obj(p,['ref'])
   if(typeof ref!=='string'||!ref||ref.length>64)bad()
   if(demo)throw Error('demo')
   const x=await lookup(ref)
   const real=await F.realpath(x.abs),root=await F.realpath(x.root)
   if(real!==root&&!real.startsWith(root.endsWith(path.sep)?root:root+path.sep))throw Error('outside')
   await ctx.reveal(real)
   return {ok:true}
  },
  async settings(p){
   const {key}=obj(p,['key'])
   if(key!=='login')bad()
   if(demo)throw Error('demo')
   await ctx.openSettings('login')
   return {ok:true}
  }
 }
}

module.exports={id:'system',create,
 _t:{parsePs,parseGetProcess,plistInfo,parseReg,regProgram,orphanMac,orphanWin,procName,demoResult,defaultRoots,COMMANDS,PS_ARGS,POWERSHELL_ARGS,PS_TOP,RUN_KEYS,UNINSTALL_KEYS,UNINSTALL_VALUES,LIMIT,TIMEOUT}}
