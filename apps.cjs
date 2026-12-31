'use strict'
// LocalShield 0.5 — инвентарь приложений. Только чтение: без удаления, запуска приложений и сети.
// Внешние команды — только через ctx.run по абсолютному пути (plutil на macOS, reg.exe на Windows).
const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto')

const LIMITS=Object.freeze({
 apps:2000,          // приложений в списке
 nested:300,         // записей во вложенной папке Applications
 runTimeout:8000,    // plutil на одно приложение
 regTimeout:30000,   // reg.exe query /s на один раздел
 regChars:16<<20,    // предел разбираемого вывода reg.exe
 plutil:4,           // параллельных plutil
 sizers:2,           // параллельных подсчётов размера
 batch:32,           // lstat за одну пачку
 depth:32,           // глубина обхода
 scanEntries:600000, // записей на весь скан
 appEntries:150000,  // записей на одно приложение
 scanMs:120000,      // бюджет времени на подсчёт размеров
 detailEntries:200000,
 dirEntries:100000,
 detailMs:20000,
 related:24,         // связанных каталогов на приложение
 jobs:3              // хранимых заданий
})

const PRIVATE=new Set(['mail','mailspring','keychain','keychains','wallet','wallets','bitcoin','electrum','exodus','ledger','monero','ethereum','metamask','1password','bitwarden','keepass','keepassxc','enpass','chrome','chromium','firefox','mozilla','safari','edge','edgemac','brave','opera','vivaldi','yandex','yandexbrowser','thunderbird','outlook','tor','torbrowser','browser','почта','кошелек','кошелёк','браузер'])

const bad=()=>Error('bad')
const isObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)
const isDenied=e=>!!e&&(e.code==='EACCES'||e.code==='EPERM')
const newRef=()=>crypto.randomBytes(12).toString('base64url')
const TOKEN=/^[A-Za-z0-9_-]{1,64}$/

function args(p,keys){
 if(p===undefined||p===null){if(keys.length)throw bad();return {}}
 if(!isObj(p))throw bad()
 for(const k of Object.keys(p))if(!keys.includes(k))throw bad()
 for(const k of keys)if(typeof p[k]!=='string'||!TOKEN.test(p[k]))throw bad()
 return p
}

function inside(root,target,win){
 const a=win?root.toLowerCase():root,b=win?target.toLowerCase():target
 const rel=path.relative(a,b)
 return !!rel&&rel.split(/[\\/]/)[0]!=='..'&&!path.isAbsolute(rel)
}

function sensitive(...names){
 return names.some(n=>typeof n==='string'&&n.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(t=>PRIVATE.has(t)))
}

const nfc=s=>typeof s==='string'?s.normalize('NFC'):s
const plainName=s=>typeof s==='string'&&s.length>0&&s.length<=200&&s!=='.'&&s!=='..'&&!/[\\/\0]/.test(s)

// ---------- разбор Info.plist (JSON от plutil) ----------
function parsePlist(text){
 let d
 try{d=JSON.parse(text)}catch{return null}
 if(!isObj(d))return null
 const s=k=>typeof d[k]==='string'&&d[k].trim()?d[k].trim().slice(0,200):null
 return {id:s('CFBundleIdentifier'),version:s('CFBundleShortVersionString'),build:s('CFBundleVersion'),bundleName:s('CFBundleName'),display:s('CFBundleDisplayName'),exec:s('CFBundleExecutable'),copyright:s('NSHumanReadableCopyright')}
}

function vendorOf(c){
 if(typeof c!=='string')return null
 const v=c.replace(/copyright|\(c\)|©|all rights reserved\.?|все права защищены\.?/gi,' ')
  .replace(/\b(?:19|20)\d{2}(?:\s*[-–—]\s*(?:19|20)\d{2})?\b/g,' ')
  .replace(/\s+/g,' ').replace(/^[\s,.;:–—-]+|[\s,.;:–—-]+$/g,'').trim()
 return v&&v.length<=80?v:null
}

const CPU={0x01000007:'x86_64',0x0100000c:'arm64',7:'i386',18:'ppc'}
function machArch(b){
 if(!b||b.length<8)return null
 const be=b.readUInt32BE(0),le=b.readUInt32LE(0)
 if(be===0xcafebabe||be===0xcafebabf){
  const n=b.readUInt32BE(4),size=be===0xcafebabe?20:32
  if(n<1||n>16)return null
  const set=new Set()
  for(let i=0;i<n;i++){const o=8+i*size;if(o+4>b.length)break;set.add(CPU[b.readUInt32BE(o)]||'other')}
  return set.size>1?'universal':[...set][0]||null
 }
 if(le===0xfeedfacf||le===0xfeedface)return CPU[b.readUInt32LE(4)]||'other'
 return null
}

async function archOf(file){
 let h
 try{
  const st=await fsp.lstat(file)
  if(!st.isFile())return null
  h=await fsp.open(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0))
  const b=Buffer.alloc(512),{bytesRead}=await h.read(b,0,512,0)
  return machArch(b.subarray(0,bytesRead))
 }catch{return null}
 finally{if(h)await h.close().catch(()=>{})}
}

// ---------- разбор reg.exe query /s ----------
function parseReg(text){
 if(typeof text!=='string')return []
 const out=[]
 let cur=null
 for(const raw of text.slice(0,LIMITS.regChars).split(/\r?\n/)){
  const line=raw.replace(/\s+$/,'')
  if(/^HKEY_[A-Z_]+\\/i.test(line)){cur={key:line,values:Object.create(null)};out.push(cur);continue}
  const m=/^ {4}(.+?) {4}(REG_[A-Z_]+)(?: {4}(.*))?$/.exec(line)
  if(m&&cur)cur.values[m[1]]={type:m[2],data:(m[3]??'').trim()}
 }
 return out
}

const HIVES={HKLM:'HKEY_LOCAL_MACHINE',HKCU:'HKEY_CURRENT_USER'}
const UNINSTALL=[
 ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','64'],
 ['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','32'],
 ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',null]
]

function regDate(s){
 const m=/^(\d{4})(\d{2})(\d{2})$/.exec(s||'')
 if(!m)return null
 const y=+m[1],mo=+m[2],d=+m[3]
 if(y<1990||y>2100||mo<1||mo>12||d<1||d>31)return null
 const t=Date.UTC(y,mo-1,d),x=new Date(t)
 return x.getUTCMonth()===mo-1&&x.getUTCDate()===d?t:null
}

function cleanLocation(s){
 if(typeof s!=='string')return null
 let v=s.trim().replace(/^"(.*)"$/,'$1').trim()
 if(!v||v.includes('%')||/[\0\n]/.test(v))return null
 if(v.length>3)v=v.replace(/[\\/]+$/,'')
 return path.isAbsolute(v)?v:null
}

// Записи раздела Uninstall: только прямые подключи, без SystemComponent и обновлений (ParentKeyName).
function regEntries(text,base,arch){
 const full=base.replace(/^(HKLM|HKCU)/,h=>HIVES[h]).toLowerCase()+'\\'
 const out=[]
 for(const {key,values} of parseReg(text)){
  if(!key.toLowerCase().startsWith(full))continue
  const id=key.slice(full.length)
  if(!id||id.includes('\\'))continue
  const sz=k=>{const x=values[k];return x&&/^REG_(?:SZ|EXPAND_SZ)$/.test(x.type)&&x.data?x.data.slice(0,300):null}
  const dw=k=>{const x=values[k];if(!x||x.type!=='REG_DWORD'||!/^0x[0-9a-f]{1,8}$/i.test(x.data))return null;return parseInt(x.data,16)}
  if(dw('SystemComponent')===1||sz('ParentKeyName'))continue
  const name=sz('DisplayName')
  if(!name)continue
  const kb=dw('EstimatedSize')
  out.push({id:id.slice(0,200),name,version:sz('DisplayVersion'),vendor:sz('Publisher'),location:cleanLocation(sz('InstallLocation')),bytes:kb!==null&&kb>0?kb*1024:null,mtime:regDate(sz('InstallDate')),arch})
 }
 return out
}

// ---------- обход каталога ----------
// budget: {left, deadline, parent?}; job: {cancelled}
function exhausted(b){return b.left<=0||(b.parent&&b.parent.left<=0)||Date.now()>b.deadline}
function consume(b,n){b.left-=n;if(b.parent)b.parent.left-=n}

async function walk(root,budget,job){
 const out={bytes:0,files:0,denied:0,truncated:false}
 let st
 try{st=await fsp.lstat(root)}catch(e){if(isDenied(e))out.denied++;return out}
 if(st.isSymbolicLink())return out
 if(!st.isDirectory()){if(st.isFile()){out.bytes=st.size;out.files=1};return out}
 const stack=[[root,0]],seen=new Set()
 while(stack.length){
  if(job&&job.cancelled||exhausted(budget)){out.truncated=true;break}
  const [dir,depth]=stack.pop()
  let list
  try{list=await fsp.readdir(dir,{withFileTypes:true})}catch(e){if(isDenied(e))out.denied++;continue}
  for(let i=0;i<list.length;i+=LIMITS.batch){
   if(job&&job.cancelled||exhausted(budget)){out.truncated=true;break}
   const part=list.slice(i,i+LIMITS.batch)
   consume(budget,part.length)
   const stats=await Promise.all(part.map(d=>d.isSymbolicLink()?null:fsp.lstat(path.join(dir,d.name)).catch(e=>e)))
   part.forEach((d,k)=>{
    const s=stats[k]
    if(!s)return
    if(s instanceof Error){if(isDenied(s))out.denied++;return}
    if(s.isSymbolicLink())return
    if(s.isDirectory()){if(depth+1<LIMITS.depth)stack.push([path.join(dir,d.name),depth+1]);else out.truncated=true;return}
    if(!s.isFile())return
    if(s.nlink>1){const id=s.dev+':'+s.ino;if(seen.has(id))return;seen.add(id)}
    out.bytes+=s.size;out.files++
   })
  }
 }
 return out
}

async function pool(items,n,fn,job){
 let i=0
 await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{
  while(i<items.length&&!job.cancelled){const k=i++;await fn(items[k],k)}
 }))
}

const byName=(a,b)=>a.name.localeCompare(b.name,'ru',{sensitivity:'base',numeric:true})

// ---------- демо ----------
const D=(y,m,d)=>Date.UTC(y,m-1,d)
const DEMO_MAC=[
 ['Орбита Заметки','4.2.1','4210','Орбита Софт','dev.orbita.notes',186412032,D(2026,10,2),'user','arm64'],
 ['Pixelforge','2.8','208','Pixelforge Labs','com.pixelforge.studio',1423917056,D(2023,3,14),'appstore','universal'],
 ['Квант Офис','11.0.3','1103','Квант','ru.kvant.office',2310144000,D(2026,7,21),'user','universal'],
 ['Lumen Reader','1.9.4','194','Lumen','io.lumen.reader',96403456,D(2022,1,9),'user','x86_64'],
 ['Tessera Maps','3.1','31','Tessera','net.tessera.maps',412090368,D(2026,11,28),'appstore','arm64'],
 ['Brook Audio','5.0.2','502','Brook Works','com.brookworks.audio',788529152,D(2021,6,30),'user','x86_64'],
 ['Системный просмотр','1.0','100',null,'demo.system.viewer',8233984,D(2025,12,5),'system','universal'],
 ['Fjord Terminal','0.9.12','912','Fjord','sh.fjord.terminal',54722560,D(2026,12,1),'user','arm64']
]
const DEMO_WIN=[
 ['Орбита Заметки','4.2.1',null,'Орбита Софт','OrbitaNotes',186412032,D(2026,10,2),'registry','64'],
 ['Pixelforge Studio','2.8.0',null,'Pixelforge Labs','{0D3E0A11-DEMO-4C1A-9F00-000000000001}',1423917056,D(2023,3,14),'registry','64'],
 ['Квант Офис','11.0.3',null,'Квант','KvantOffice',2310144000,D(2026,7,21),'registry','64'],
 ['Lumen Reader','1.9.4',null,'Lumen','LumenReader',96403456,D(2022,1,9),'registry','32'],
 ['Tessera Maps','3.1.0',null,'Tessera','TesseraMaps',null,D(2026,11,28),'registry',null],
 ['Brook Audio','5.0.2',null,'Brook Works','{0D3E0A11-DEMO-4C1A-9F00-000000000002}',788529152,D(2021,6,30),'registry','32'],
 ['Fjord Terminal','0.9.12',null,'Fjord','FjordTerminal',54722560,null,'registry',null]
]

function demoApps(win){
 return (win?DEMO_WIN:DEMO_MAC).map(([name,version,build,vendor,id,bytes,mtime,source,arch],i)=>({name,version,build,vendor,id,bytes,mtime,source,arch,ref:'demo-'+(i+1),locatable:true,partial:false}))
}

function demoDetails(win,ref){
 const i=/^demo-(\d{1,2})$/.exec(ref)
 const app=i&&demoApps(win)[+i[1]-1]
 if(!app)throw bad()
 const n=+i[1],base=app.bytes||50331648
 const parts=win?[
  ['bundle','Папка установки',app.bytes,1200+n*37],
  ['support','AppData\\Roaming › '+app.name,4194304*n,40+n],
  ['support','AppData\\Local › '+app.name,26214400+n*1048576,300+n*11]
 ]:[
  ['bundle','Пакет приложения',app.bytes,1800+n*41],
  ['support','Application Support › '+app.id,8388608*n,60+n*3],
  ['cache','Caches › '+app.id,Math.round(base/7),400+n*13],
  ['prefs','Preferences › '+app.id+'.plist',4096+n*512,1],
  ...(n%2?[['logs','Logs › '+app.name,262144*n,5+n]]:[]),
  ...(app.source==='appstore'?[['container','Containers › '+app.id,52428800+n*1048576,900+n]]:[]),
  ['state','Saved Application State › '+app.id+'.savedState',16384*n,3]
 ]
 const related=parts.map(([kind,label,bytes,files],k)=>({kind,label,bytes,files,ref:'demo-'+n+'-'+k,private:false}))
 return {bytes:related.reduce((s,x)=>s+(x.bytes||0),0),related,denied:0,truncated:false}
}

// ---------- модуль ----------
function create(ctx,opts={}){
 if(!isObj(ctx))throw bad()
 const win=ctx.platform==='win32',mac=ctx.platform==='darwin'
 const home=typeof ctx.home==='string'?ctx.home:''
 const run=async(f,a,t)=>{try{return await ctx.run(f,a,{timeout:t})}catch{return {ok:false,out:'',err:''}}}
 const PLUTIL='/usr/bin/plutil'
 const REG=path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','reg.exe')
 const macRoots=opts.macRoots||['/Applications',...(home?[path.join(home,'Applications')]:[])]
 const env=process.env
 const winRoots=opts.winRoots||[env.ProgramFiles||'C:\\Program Files',env['ProgramFiles(x86)']||'C:\\Program Files (x86)',env.ProgramW6432].filter(Boolean)
 const LIB=[
  ['support','Application Support'],['cache','Caches'],['prefs','Preferences'],['logs','Logs'],['container','Containers'],['state','Saved Application State']
 ]
 const APPDATA=['Roaming','Local','LocalLow']
 const dataRoots=()=>home?(mac?LIB.map(([,d])=>path.join(home,'Library',d)):APPDATA.map(d=>path.join(home,'AppData',d))):[]
 const walkRoots=()=>[...winRoots,...(home?[path.join(home,'AppData','Local'),path.join(home,'AppData','Roaming')]:[])]

 let refs=new Map()
 const jobs=new Map()

 function pub(a){
  return {name:a.name,version:a.version,build:a.build,vendor:a.vendor,id:a.id,bytes:a.bytes,mtime:a.mtime,source:a.source,arch:a.arch,ref:a.ref,locatable:a.locatable,partial:a.partial}
 }
 function result(job){
  const apps=job.apps.slice().sort(byName).map(pub)
  return {apps,total:{count:apps.length,bytes:apps.reduce((s,a)=>s+(typeof a.bytes==='number'?a.bytes:0),0)},denied:job.denied,truncated:job.truncated}
 }

 function record(job,a,p,sizePath){
  const ref=newRef()
  const rec={...a,ref,partial:false,locatable:!!p,_path:p,_sizePath:sizePath,_files:null}
  refs.set(ref,{kind:'app',path:p,app:rec})
  job.apps.push(rec)
  return rec
 }

 // ---- macOS ----
 async function readPlist(file){
  const r=await run(PLUTIL,['-convert','json','-o','-',file],LIMITS.runTimeout)
  if(r&&r.ok&&typeof r.out==='string'){const p=parsePlist(r.out);if(p)return p}
  const keys={id:'CFBundleIdentifier',version:'CFBundleShortVersionString',build:'CFBundleVersion',bundleName:'CFBundleName',display:'CFBundleDisplayName',exec:'CFBundleExecutable',copyright:'NSHumanReadableCopyright'}
  const p={}
  let any=false
  for(const [k,key] of Object.entries(keys)){
   const x=await run(PLUTIL,['-extract',key,'raw','-o','-',file],LIMITS.runTimeout)
   const v=x&&x.ok&&typeof x.out==='string'?x.out.trim().slice(0,200):''
   p[k]=v||null;if(v)any=true
  }
  return any?p:null
 }

 async function macApp(job,full,userRoot){
  const contents=path.join(full,'Contents'),plist=path.join(contents,'Info.plist')
  let info=null,mtime=null
  try{
   const st=await fsp.lstat(plist)
   if(st.isFile()){mtime=Math.round(st.mtimeMs);info=await readPlist(plist)}
  }catch(e){if(isDenied(e))job.denied++}
  if(mtime===null)try{mtime=Math.round((await fsp.lstat(full)).mtimeMs)}catch{}
  info=info||{}
  let receipt=false
  try{receipt=(await fsp.lstat(path.join(contents,'_MASReceipt','receipt'))).isFile()}catch{}
  const id=info.id||null
  const source=receipt?'appstore':id&&/^com\.apple\./i.test(id)&&!userRoot?'system':'user'
  const exec=info.exec&&plainName(info.exec)?info.exec:null
  const arch=exec?await archOf(path.join(contents,'MacOS',exec)):null
  const name=nfc(path.basename(full).replace(/\.app$/i,''))
  const rec=record(job,{name,version:info.version||null,build:info.build||null,vendor:vendorOf(info.copyright),id,bytes:null,mtime,source,arch},full,full)
  rec._names=[...new Set([name,nfc(info.bundleName),nfc(info.display)].filter(plainName))]
 }

 async function listMac(job){
  const found=[]
  for(const [ri,root] of macRoots.entries()){
   let ents
   try{ents=await fsp.readdir(root,{withFileTypes:true})}catch(e){if(isDenied(e))job.denied++;continue}
   ents.sort((a,b)=>a.name<b.name?-1:1)
   const user=ri>0
   for(const d of ents){
    if(found.length>=LIMITS.apps){job.truncated=true;break}
    if(d.name.startsWith('.'))continue
    if(d.isSymbolicLink()){if(/\.app$/i.test(d.name))job.links++;continue}
    if(!d.isDirectory())continue
    const full=path.join(root,d.name)
    if(/\.app$/i.test(d.name)){found.push([full,user]);continue}
    let sub
    try{sub=await fsp.readdir(full,{withFileTypes:true})}catch(e){if(isDenied(e))job.denied++;continue}
    if(sub.length>LIMITS.nested)job.truncated=true
    for(const s of sub.slice(0,LIMITS.nested)){
     if(found.length>=LIMITS.apps){job.truncated=true;break}
     if(s.isSymbolicLink()){if(/\.app$/i.test(s.name))job.links++;continue}
     if(s.isDirectory()&&/\.app$/i.test(s.name))found.push([path.join(full,s.name),user])
    }
   }
  }
  let done=0
  await pool(found,LIMITS.plutil,async([full,user])=>{
   await macApp(job,full,user)
   job.progress=.3*(++done/found.length)
  },job)
 }

 // ---- Windows ----
 async function listWin(job){
  const seen=new Set(),roots=walkRoots()
  for(const [k,[base,arch]] of UNINSTALL.entries()){
   if(job.cancelled)return
   const r=await run(REG,['query',base,'/s'],LIMITS.regTimeout)
   job.progress=.3*(k+1)/UNINSTALL.length
   if(!r||!r.ok){if(/access is denied|отказано в доступе/i.test(String(r&&r.err||'')))job.denied++;continue}
   for(const e of regEntries(String(r.out||''),base,arch)){
    if(job.apps.length>=LIMITS.apps){job.truncated=true;break}
    const dedupe=(e.name+'|'+(e.version||'')).toLowerCase()
    if(seen.has(dedupe))continue
    seen.add(dedupe)
    const ok=e.location&&roots.some(x=>inside(x,e.location,true))
    const rec=record(job,{name:e.name,version:e.version,build:null,vendor:e.vendor,id:e.id,bytes:e.bytes,mtime:e.mtime,source:'registry',arch:e.arch},ok?e.location:null,ok&&e.bytes===null?e.location:null)
    rec._names=[...new Set([e.name,/^\{.*\}$/.test(e.id)?null:e.id,ok?path.basename(e.location):null].filter(plainName))]
    rec._vendor=plainName(e.vendor)?e.vendor:null
   }
  }
 }

 async function sizePhase(job){
  const todo=job.apps.filter(a=>a.bytes===null&&a._sizePath)
  const total={left:LIMITS.scanEntries,deadline:Date.now()+LIMITS.scanMs}
  let done=0
  await pool(todo,LIMITS.sizers,async a=>{
   if(exhausted(total)){job.truncated=true;return}
   const r=await walk(a._sizePath,{left:LIMITS.appEntries,deadline:total.deadline,parent:total},job)
   a.bytes=r.bytes;a._files=r.files;a.partial=r.truncated
   job.denied+=r.denied
   if(r.truncated&&!job.cancelled)job.truncated=true
   job.progress=.3+.7*(++done/todo.length)
  },job)
 }

 async function runScan(job){
  try{
   job.phase='list'
   if(mac)await listMac(job);else if(win)await listWin(job);else throw Error('platform')
   if(job.cancelled){job.state='cancelled';return}
   job.phase='size';job.progress=.3
   await sizePhase(job)
   if(job.cancelled){job.state='cancelled';return}
   job.progress=1;job.state='done'
  }catch{job.state='error'}
 }

 function prune(){
  while(jobs.size>LIMITS.jobs){const k=jobs.keys().next().value;jobs.delete(k)}
 }

 function getJob(p){const {job}=args(p,['job']);const j=jobs.get(job);if(!j)throw bad();return j}

 // ---- связанные каталоги ----
 async function related(a,budget){
  const out=[],names=a._names||[],id=a.id&&plainName(a.id)?a.id:null
  let denied=0,truncated=false
  const priv=sensitive(a.id,a.name,...names)
  const places=mac?LIB.map(([kind,dir])=>({kind,dir:path.join(home,'Library',dir),label:dir,
   match:kind==='prefs'?n=>!!id&&n===id+'.plist':kind==='state'?n=>!!id&&n===id+'.savedState':kind==='container'?n=>!!id&&n===id:n=>n===id||names.includes(n)}))
   :APPDATA.map(d=>({kind:'support',dir:path.join(home,'AppData',d),label:'AppData\\'+d,match:n=>names.includes(n)||n===a._vendor,vendor:true}))
  for(const pl of places){
   if(!home||out.length>=LIMITS.related)break
   let ents
   try{ents=await fsp.readdir(pl.dir,{withFileTypes:true})}catch(e){if(isDenied(e))denied++;continue}
   for(const d of ents){
    if(out.length>=LIMITS.related){truncated=true;break}
    const n=nfc(d.name)
    if(!pl.match(n)||d.isSymbolicLink())continue
    const full=path.join(pl.dir,d.name)
    // Windows: «Издатель\Имя» — только точное имя внутри точной папки издателя
    if(win&&n===a._vendor&&!names.includes(n)){
     if(!d.isDirectory())continue
     let sub
     try{sub=await fsp.readdir(full,{withFileTypes:true})}catch(e){if(isDenied(e))denied++;continue}
     for(const s of sub){
      const sn=nfc(s.name)
      if(!names.includes(sn)||s.isSymbolicLink())continue
      out.push(await item(pl.kind,pl.label+' › '+n+' › '+sn,path.join(full,s.name),priv||sensitive(n,sn)))
     }
     continue
    }
    out.push(await item(pl.kind,pl.label+' › '+n,full,priv||sensitive(n)))
   }
  }
  async function item(kind,label,full,isPrivate){
   if(isPrivate)return {kind,label,bytes:null,files:null,ref:null,private:true}
   const r=await walk(full,{left:LIMITS.dirEntries,deadline:budget.deadline,parent:budget},null)
   denied+=r.denied;if(r.truncated)truncated=true
   const ref=newRef()
   refs.set(ref,{kind:'related',path:full})
   return {kind,label,bytes:r.bytes,files:r.files,ref,private:false,partial:r.truncated}
  }
  return {related:out,denied,truncated}
 }

 async function allowedRoots(){
  const list=mac?[...macRoots,...dataRoots()]:[...walkRoots(),...dataRoots()]
  const out=[]
  for(const r of list){try{out.push(await fsp.realpath(r))}catch{}}
  return out
 }

 return {
  async scan(p){
   args(p,[])
   for(const j of jobs.values())if(j.state==='running')j.cancelled=true
   refs=new Map()
   const job={id:newRef(),state:'running',phase:'list',progress:0,apps:[],denied:0,truncated:false,links:0,cancelled:false,step:0}
   jobs.set(job.id,job);prune()
   if(ctx.demo){job.demo=demoApps(win);return {job:job.id}}
   runScan(job)
   return {job:job.id}
  },

  async status(p){
   const job=getJob(p)
   if(job.demo){
    if(job.state==='running'){
     const s=job.step++,apps=job.demo.map(a=>({...a}))
     if(s===0){apps.forEach(a=>{a.bytes=null});return {state:'running',progress:.3,phase:'list',partial:{apps,total:{count:apps.length,bytes:0},denied:0,truncated:false}}}
     if(s===1){apps.forEach((a,i)=>{if(i%2)a.bytes=null});return {state:'running',progress:.65,phase:'size',partial:{apps,total:{count:apps.length,bytes:apps.reduce((t,a)=>t+(a.bytes||0),0)},denied:0,truncated:false}}}
     job.state='done';job.phase='size';job.progress=1
    }
    const apps=job.demo.map(a=>({...a}))
    return {state:job.state,progress:job.progress,phase:job.phase,result:{apps,total:{count:apps.length,bytes:apps.reduce((t,a)=>t+(a.bytes||0),0)},denied:0,truncated:false}}
   }
   // Общий контракт (PLAN.md §3): result только у завершённого задания. Пока идёт работа, промежуточный
   // перечень отдаётся отдельным полем partial той же формы.
   const out={state:job.state,progress:Math.min(1,Math.max(0,Math.round(job.progress*1000)/1000)),phase:job.phase}
   out[job.state==='running'?'partial':'result']=result(job)
   return out
  },

  async cancel(p){
   const job=getJob(p)
   if(job.state==='running'){job.cancelled=true;if(job.demo)job.state='cancelled'}
   return {ok:true}
  },

  async details(p){
   const {ref}=args(p,['ref'])
   if(ctx.demo)return demoDetails(win,ref)
   const it=refs.get(ref)
   if(!it||it.kind!=='app')throw bad()
   const a=it.app
   const budget={left:LIMITS.detailEntries,deadline:Date.now()+LIMITS.detailMs}
   const r=await related(a,budget)
   const list=[]
   if(a._path||typeof a.bytes==='number')list.push({kind:'bundle',label:mac?'Пакет приложения':'Папка установки',bytes:a.bytes,files:a._files,ref:a._path?a.ref:null,private:false,partial:a.partial})
   list.push(...r.related)
   return {bytes:list.reduce((s,x)=>s+(typeof x.bytes==='number'?x.bytes:0),0),related:list,denied:r.denied,truncated:r.truncated}
  },

  async reveal(p){
   const {ref}=args(p,['ref'])
   if(ctx.demo)throw Error('demo')
   const it=refs.get(ref)
   if(!it||!it.path)throw bad()
   let st
   try{st=await fsp.lstat(it.path)}catch{throw bad()}
   if(st.isSymbolicLink())throw bad()
   let real
   try{real=await fsp.realpath(it.path)}catch{throw bad()}
   const roots=await allowedRoots()
   if(!roots.some(r=>inside(r,real,win)))throw bad()
   await ctx.reveal(real)
   return {ok:true}
  }
 }
}

module.exports={id:'apps',create,parsePlist,parseReg,regEntries,vendorOf,machArch,sensitive,LIMITS}
