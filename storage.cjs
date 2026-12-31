'use strict'
// LocalShield · Хранилище. Анализ одной папки, выбранной пользователем. Анализ только на чтение, корзина отдельной командой.
// Содержимое файлов этот модуль не открывает: дубли ищет нативное ядро через native-bridge.cjs (RUST.md),
// запасной потоковый эталон на JS тоже живёт в мосте. Корень приходит только из ctx.pickFolder.
const fsp=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto')

const MB=1048576,DAY=864e5
const LIMITS={entries:400000,ms:120000,hash:2048*MB,batch:64,large:200,installers:200,groups:100,kids:24,depth:3,workers:2,head:65536,chunk:262144,minDupe:MB}
const KINDS={
 video:'mp4 m4v mov mkv avi wmv webm flv mpg mpeg 3gp mts m2ts vob',
 image:'jpg jpeg png gif heic heif webp tif tiff bmp raw cr2 cr3 nef arw dng orf psd svg ico avif',
 audio:'mp3 wav aac flac m4a ogg oga opus aif aiff wma alac mid midi',
 archive:'zip rar 7z tar gz tgz bz2 xz zst lz4 iso cab',
 document:'pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt md pages numbers key csv epub fb2 djvu',
 code:'js cjs mjs ts tsx jsx json py go rs c h cc cpp hpp java kt swift rb php cs sh ps1 sql html css scss yaml yml toml xml vue lua',
 app:'app exe msi dmg pkg dll dylib so apk ipa appimage deb rpm msix appx jar'}
const ORDER=['video','image','audio','archive','document','code','app','other']
const KIND=new Map()
for(const [kind,list] of Object.entries(KINDS))for(const e of list.split(' '))KIND.set(e,kind)
const INSTALLERS=new Set(['dmg','pkg','exe','msi','zip','iso'])
// Ключи, кошельки, почта и профили браузеров: не открываются и не хешируются.
const CLOSED=new Set(['.ssh','.gnupg','.gpg','.aws','.azure','.kube','.docker','.password-store','.electrum','.bitcoin','.ethereum',
 'keychains','mail','messages','thunderbird','.thunderbird','firefox','mozilla','.mozilla','chrome','google chrome','chromium',
 'bravesoftware','brave-browser','microsoft edge','opera software','com.operasoftware.opera','vivaldi','yandexbrowser','user data',
 'safari','1password','bitwarden','keepassxc','exodus','ledger live'])

const extOf=name=>{const i=name.lastIndexOf('.');return i>0?name.slice(i+1).toLowerCase():''}
const kindOf=name=>KIND.get(extOf(name))||'other'
const isClosed=name=>{const n=name.toLowerCase();return CLOSED.has(n)||n.includes('wallet')}
const desc=(a,b)=>b.bytes-a.bytes||(a.name<b.name?-1:a.name>b.name?1:0)
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v)
const sleep=ms=>new Promise(done=>setTimeout(done,ms))
function input(p,keys){
 if(p===undefined||p===null)return {}
 if(typeof p!=='object'||Array.isArray(p))throw Error('bad')
 for(const k of Object.keys(p))if(!keys.includes(k))throw Error('bad')
 return p
}
function inside(base,p,win){
 const r=path.relative(win?base.toLowerCase():base,win?p.toLowerCase():p)
 return r===''||(r!=='..'&&!r.startsWith('..'+path.sep)&&!path.isAbsolute(r))
}
function keep(list,f,max){list.push(f);if(list.length>=max*2){list.sort(desc);list.length=max}}
function chain(x){const names=[];while(x.parent){names.push(x.name);x=x.parent}return names.reverse()}
const rel=x=>chain(x).join('/')
const located=(base,x)=>path.join(base,...chain(x))

class Tally{
 constructor(name,o){
  this.o=o;this.all=[];this.large=[];this.installers=[];this.cands=[];this.links=new Set()
  this.kinds=new Map(ORDER.map(kind=>[kind,{kind,bytes:0,files:0}]))
  Object.assign(this,{files:0,dirs:0,entries:0,denied:0,nativeDenied:0,skipped:0,symlinks:0,closed:0,cloud:0,truncated:false,limit:null})
  this.root=this.dir(name,null)
 }
 dir(name,parent){
  const n={name,parent,dirs:[],top:[],fb:0,fn:0,closed:0,bytes:0,files:0,cloud:!!parent&&parent.cloud}
  this.all.push(n)
  if(parent){parent.dirs.push(n);this.dirs++}
  return n
 }
 fail(e){if(e&&(e.code==='EACCES'||e.code==='EPERM'))this.denied++;else this.skipped++}
 stop(limit){this.truncated=true;if(!this.limit)this.limit=limit}
 file(parent,name,st){
  if(st.nlink>1){const key=st.dev+':'+st.ino;if(this.links.has(key)){this.skipped++;return}this.links.add(key)}
  const kind=kindOf(name),f={parent,name,bytes:st.size,mtime:st.mtime,kind},k=this.kinds.get(kind)
  this.files++;parent.fb+=f.bytes;parent.fn++;k.bytes+=f.bytes;k.files++
  keep(parent.top,f,this.o.kids)
  if(f.bytes>=this.o.minBytes)keep(this.large,f,this.o.large)
  if(INSTALLERS.has(extOf(name))&&this.o.now-f.mtime>90*DAY)keep(this.installers,f,this.o.installers)
  // Заглушка облака: размер есть, занятых блоков нет (или каталог OneDrive на Windows). Не читаем, чтобы не вызвать загрузку.
  if(f.bytes>0&&(parent.cloud||(process.platform!=='win32'&&st.blocks===0))){this.cloud++;return}
  if(this.o.dupes&&f.bytes>=this.o.minDupe){f.dev=st.dev;f.ino=st.ino;if(st.same)f.same=st.same;this.cands.push(f)}
 }
 finish(){
  for(let i=this.all.length-1;i>=0;i--){
   const n=this.all[i]
   n.bytes+=n.fb;n.files+=n.fn
   n.top.sort(desc);if(n.top.length>this.o.kids)n.top.length=this.o.kids
   if(n.parent){n.parent.bytes+=n.bytes;n.parent.files+=n.files}
  }
  for(const [list,max] of [[this.large,this.o.large],[this.installers,this.o.installers]]){list.sort((a,b)=>desc(a,b)||(rel(a)<rel(b)?-1:1));if(list.length>max)list.length=max}
 }
}

async function entry(t,node,dir,d,stack,cloudDirs,win){
 t.entries++
 const name=d.name
 if(d.isSymbolicLink()){t.symlinks++;t.skipped++;return}
 if(d.isDirectory()){
  if(isClosed(name)){node.closed++;t.closed++;return}
  const child=t.dir(name,node)
  if(cloudDirs.length&&!child.cloud)child.cloud=cloudDirs.some(c=>inside(c,path.join(dir,name),win))
  stack.push(child);return
 }
 if(!d.isFile()){t.skipped++;return}
 let st
 try{st=await fsp.lstat(path.join(dir,name))}catch(e){t.fail(e);return}
 if(!st.isFile()){t.skipped++;return}
 t.file(node,name,{size:st.size,mtime:Math.round(st.mtimeMs),blocks:st.blocks,dev:st.dev,ino:st.ino,nlink:st.nlink})
}

async function walk(t,base,o,job,cloudDirs,win){
 const stack=[t.root]
 let done=0
 while(stack.length){
  if(job.halt())break
  const node=stack.pop(),dir=located(base,node)
  let list
  try{list=await fsp.readdir(dir,{withFileTypes:true})}catch(e){t.fail(e);continue}
  for(let i=0;i<list.length;){
   if(job.halt())break
   const room=o.entries-t.entries
   if(room<=0){t.stop('entries');break}
   const part=list.slice(i,i+Math.min(o.batch,room))
   i+=part.length
   await Promise.all(part.map(d=>entry(t,node,dir,d,stack,cloudDirs,win)))
  }
  if(t.truncated)break
  done++
  job.progress=Math.max(job.progress,Math.min(.7,.7*done/(done+stack.length)))
 }
}

// Отпечаток первых max байт считает мост (sum = hashFile). Здесь только бюджет, отмена и ход.
async function digest(t,f,base,max,job,o,sum){
 if(job.halt())return null
 const want=Math.min(max,f.bytes)
 if(job.budget+want>o.hash){t.stop('hash');job.over=true;return null}
 job.budget+=want
 const onRead=n=>{job.read+=n;job.progress=Math.max(job.progress,.7+.29*Math.min(1,job.read/job.plan))}
 try{
  const hex=await sum(located(base,f),want,{size:f.bytes,mtime:f.mtime,chunk:o.chunk,halt:job.halt,onRead})
  return typeof hex==='string'&&hex?hex:null
 }catch(e){t.fail(e);return null}
}
async function pool(list,n,fn){
 const out=new Array(list.length)
 let i=0
 await Promise.all(Array.from({length:Math.min(n,list.length)},async()=>{while(i<list.length){const k=i++;out[k]=await fn(list[k])}}))
 return out
}
async function split(list,fn,n){
 const keys=await pool(list,n,fn),m=new Map()
 list.forEach((f,i)=>{if(!keys[i])return;const g=m.get(keys[i]);if(g)g.push(f);else m.set(keys[i],[f])})
 return [...m.values()].filter(g=>g.length>1)
}
function unique(g){const s=new Set();return g.filter(f=>{const k=f.dev+':'+f.ino;if(s.has(k))return false;s.add(k);return true})}

// Размер → SHA-256 первых 64 КБ → полный SHA-256 потоком, только кандидаты одного размера, не больше o.workers файлов сразу.
async function hashDupes(t,base,o,job,sum){
 const bySize=new Map()
 for(const f of t.cands){const g=bySize.get(f.bytes);if(g)g.push(f);else bySize.set(f.bytes,[f])}
 const sets=[...bySize.values()].map(unique).filter(g=>g.length>1).sort((a,b)=>b[0].bytes*(b.length-1)-a[0].bytes*(a.length-1))
 job.plan=Math.min(o.hash,sets.reduce((s,g)=>s+g.length*(g[0].bytes+Math.min(o.head,g[0].bytes)),0))||1
 const found=[]
 for(const g of sets){
  if(job.halt())break
  for(const same of await split(g,f=>digest(t,f,base,o.head,job,o,sum),o.workers)){
   if(job.halt())break
   found.push(...await split(same,f=>digest(t,f,base,f.bytes,job,o,sum),o.workers))
  }
 }
 return found
}

function nativeList(r){
 if(!r||typeof r!=='object'||r.ok!==true||!Array.isArray(r.duplicates)||typeof r.truncated!=='boolean')return null
 for(const g of r.duplicates)if(!g||typeof g!=='object'||!Number.isSafeInteger(g.size)||g.size<=0||!Array.isArray(g.paths)||!g.paths.every(p=>typeof p==='string'))return null
 return r.duplicates
}
// RUST.md: дубли ищет native-bridge.cjs scanFolder. Ответ сопоставляется только с файлами, которые увидел обход:
// так в результат не попадут закрытые области, заглушки, симлинки и файлы вне корня.
async function nativeDupes(t,base,job,bridge){
 let r
 // signal: при отмене или истечении времени мост завершает процесс ядра, а не ждёт его до тайм-аута.
 try{r=await Promise.race([Promise.resolve().then(()=>bridge.scanFolder(base,{signal:job.abort.signal})),job.stopped])}catch{r=null}
 if(job.halt()){job.abort.abort();return []}
 const list=nativeList(r)
 if(!list)return null
 const s=r.skipped
 if(s&&typeof s==='object'&&Number.isSafeInteger(s.denied)&&s.denied>0)t.nativeDenied=s.denied
 const index=new Map(t.cands.map(f=>[rel(f),f]))
 const from=typeof r.root==='string'&&path.isAbsolute(r.root)?r.root:base
 const groups=[]
 for(const g of list){
  const items=[]
  for(const p of g.paths){
   const r2=path.relative(from,path.resolve(from,p))
   if(!r2||r2==='..'||r2.startsWith('..'+path.sep)||path.isAbsolute(r2))continue
   const f=index.get(r2.split(path.sep).join('/'))
   if(f&&f.bytes===g.size&&!items.includes(f))items.push(f)
  }
  const u=unique(items)
  if(u.length>1)groups.push(u)
 }
 if(r.truncated)t.stop('native'+(typeof r.limit==='string'&&/^[a-z]{1,10}$/.test(r.limit)?'-'+r.limit:''))
 return groups
}

function rng(seed){return ()=>{seed=seed+0x6D2B79F5|0;let x=Math.imul(seed^seed>>>15,1|seed);x=x+Math.imul(x^x>>>7,61|x)^x;return ((x^x>>>14)>>>0)/4294967296}}
// Демо: вымышленная папка без обращения к диску.
function demoTally(o){
 const t=new Tally('Демо-папка',o),rnd=rng(20261230),root=t.root
 let ino=0
 const add=(dir,name,size,age,same)=>t.file(dir,name,{size,mtime:o.now-age*DAY,blocks:8,nlink:1,dev:1,ino:++ino,same})
 const video=t.dir('Видео',root)
 add(video,'Отпуск у моря.mov',3400000000,40,'v1');add(video,'Отпуск у моря (копия).mov',3400000000,12,'v1')
 add(video,'Презентация проекта.mp4',640000000,75);add(video,'Черновик монтажа.mkv',1150000000,150)
 const photo=t.dir('Фото',root),album=t.dir('Альбом 2026',photo)
 for(let i=1;i<=48;i++)add(album,'IMG_'+(4100+i)+'.heic',i===20?5242880:Math.round(2e6+rnd()*6e6),30+i,i===20?'p1':undefined)
 add(photo,'IMG_4120.heic',5242880,8,'p1')
 const music=t.dir('Музыка',root)
 for(const a of ['Северный ветер','Городские огни']){const d=t.dir(a,music);for(let i=1;i<=14;i++)add(d,String(i).padStart(2,'0')+' Трек.flac',Math.round(18e6+rnd()*22e6),300+i)}
 const docs=t.dir('Документы',root),scans=t.dir('Сканы',docs)
 add(docs,'Отчёт за квартал.pdf',18000000,60,'d1');add(docs,'Отчёт за квартал (1).pdf',18000000,2,'d1')
 add(docs,'Бюджет.xlsx',4200000,9);add(docs,'Договор.docx',900000,33)
 for(let i=1;i<=20;i++)add(scans,'Скан '+i+'.pdf',Math.round(1e6+rnd()*3e6),100+i)
 const dl=t.dir('Загрузки',root)
 add(dl,'Installer-3.2.dmg',540000000,200,'i1');add(dl,'Installer-3.2 (1).dmg',540000000,120,'i1')
 add(dl,'setup-tool.exe',88000000,300);add(dl,'driver.pkg',120000000,400);add(dl,'distro-26.04.iso',4600000000,210)
 add(dl,'фото-с-праздника.zip',310000000,20);add(dl,'Таблица.csv',200000,5)
 const proj=t.dir('Проекты',root),site=t.dir('site',proj),src=t.dir('src',site),mods=t.dir('node_modules',site)
 for(let i=1;i<=120;i++)add(src,'module'+i+'.js',Math.round(2e3+rnd()*4e4),3+i%30)
 for(let m=1;m<=30;m++){const d=t.dir('package-'+m,mods);for(let i=1;i<=40;i++)add(d,'file'+i+'.js',Math.round(1e3+rnd()*2e4),90)}
 add(proj,'build.tar.gz',260000000,45)
 root.closed=1;t.closed=1;docs.closed=1;t.closed++
 t.entries=t.files+t.dirs+t.closed
 return t
}
function demoGroups(t){
 const m=new Map()
 for(const f of t.cands)if(f.same){const g=m.get(f.same);if(g)g.push(f);else m.set(f.same,[f])}
 return [...m.values()].filter(g=>g.length>1)
}

function create(ctx,tune={}){
 if(!ctx||typeof ctx!=='object'||!['darwin','win32'].includes(ctx.platform))throw Error('bad')
 const o={...LIMITS,...(tune.limits||{})},env=tune.env||process.env,win=ctx.platform==='win32'
 let bridge=tune.native,sum=tune.hash,root=null,tally=null,refs=new Map(),salt='',count=0,job=null
 function load(){try{return require('./native-bridge.cjs')}catch{return null}}
 function native(){
  if(bridge===undefined){const b=load();bridge=b&&typeof b.scanFolder==='function'?b:null}
  return bridge
 }
 // Запасной эталон на JS берётся из того же моста; без него дубли недоступны (engine: 'unavailable').
 function hasher(){
  if(sum===undefined){const b=load();sum=b&&typeof b.hashFile==='function'?b.hashFile:null}
  return typeof sum==='function'?sum:null
 }
 // Корень задаёт только системный диалог главного процесса; симлинк и не-каталог отклоняются.
 async function pick(){
  const dir=await ctx.pickFolder()
  if(dir===null||dir===undefined)return false
  if(typeof dir!=='string'||!path.isAbsolute(dir))throw Error('bad')
  const st=await fsp.lstat(dir)
  if(!st.isDirectory())throw Error('bad')
  const real=await fsp.realpath(dir)
  root={real,name:path.basename(real)||'Диск'}
  reset()
  return true
 }
 function eligible(f){
  return !ctx.demo&&ctx.downloads===root.real&&path.dirname(located(root.real,f))===root.real&&
   f.bytes<=512*MB&&!/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(f.name)&&!f.name.startsWith('.')
 }
 async function verify(f){
  const file=located(root.real,f)
  if(!eligible(f)||await fsp.realpath(file)!==file)throw Error('changed')
  const st=await fsp.lstat(file)
  if(!st.isFile()||st.nlink!==1||st.size!==f.bytes||st.dev!==f.dev||st.ino!==f.ino||Math.round(st.mtimeMs)!==f.mtime)throw Error('changed')
  return file
 }
 function reset(){refs=new Map();count=0;tally=null;salt=ctx.demo?'d':crypto.randomBytes(6).toString('hex')}
 const ref=x=>{if(!x.ref){x.ref=salt+'-'+(count++).toString(36);refs.set(x.ref,x)}return x.ref}
 const fileOut=f=>({name:f.name,rel:rel(f),bytes:f.bytes,mtime:f.mtime,kind:f.kind,ref:ref(f)})
 function emit(n,depth){
  const out={name:n.name,bytes:n.bytes,files:n.files,ref:ref(n),dir:true}
  if(n.dirs.length||n.top.length||n.closed){if(depth>0)out.children=kids(n,depth-1);else out.more=true}
  return out
 }
 function kids(n,depth){
  // Не больше o.kids узлов на уровень: хвост и мелкие файлы вне топа сводятся в «Прочее».
  const items=[...n.dirs,...n.top].sort(desc),restFiles=n.fn-n.top.length
  const cut=restFiles>0||items.length>o.kids?o.kids-1:items.length
  const head=items.slice(0,cut),tail=items.slice(cut)
  const out=head.map(x=>x.dirs?emit(x,depth):{...fileOut(x),files:1,file:true})
  if(tail.length||restFiles>0){
   const restBytes=n.fb-n.top.reduce((s,f)=>s+f.bytes,0)
   out.push({name:'Прочее',bytes:tail.reduce((s,x)=>s+x.bytes,0)+restBytes,files:tail.reduce((s,x)=>s+(x.dirs?x.files:1),0)+restFiles,other:true,count:tail.length+restFiles})
  }
  if(n.closed)out.push({name:'Закрытые области',bytes:0,files:0,closed:n.closed})
  return out
 }
 function build(t,groups,engine){
  const dupes=groups.map(g=>{
   const items=g.slice().sort((a,b)=>b.mtime-a.mtime||(rel(a)<rel(b)?-1:1))
   return {bytes:items[0].bytes,count:items.length,waste:items[0].bytes*(items.length-1),
    items:items.map((f,i)=>({...(eligible(f)&&items.some(k=>k!==f&&eligible(k))?{canTrash:true}:{}),name:f.name,rel:rel(f),mtime:f.mtime,ref:ref(f),newest:i===0&&f.mtime>items[1].mtime}))}
  }).sort((a,b)=>b.waste-a.waste||b.count-a.count||(a.items[0].rel<b.items[0].rel?-1:1)).slice(0,o.groups)
  return {root:{name:t.root.name,bytes:t.root.bytes,files:t.root.files,dirs:t.dirs},
   denied:Math.max(t.denied,t.nativeDenied),skipped:t.skipped,truncated:t.truncated,limit:t.limit,symlinks:t.symlinks,closed:t.closed,cloud:t.cloud,engine,
   tree:emit(t.root,o.depth),
   kinds:[...t.kinds.values()].map(k=>({...k})).sort((a,b)=>b.bytes-a.bytes||ORDER.indexOf(a.kind)-ORDER.indexOf(b.kind)),
   large:t.large.map(fileOut),dupes,waste:dupes.reduce((s,g)=>s+g.waste,0),installers:t.installers.map(fileOut)}
 }
 async function run(j,opts){
  const t=ctx.demo?null:new Tally(root.name,opts)
  j.tally=t
  try{
   if(ctx.demo){
    for(const [p,phase] of [[.2,'walk'],[.45,'walk'],[.7,'walk'],[.85,'dupes'],[.95,'dupes']]){await sleep(120);if(j.cancelled)break;j.progress=p;j.phase=phase}
    if(j.cancelled){j.state='cancelled';return}
    const d=demoTally(opts)
    d.finish();j.result=build(d,opts.dupes?demoGroups(d):[],'demo');tally=d
   }else{
    if(isClosed(root.name)){t.root.closed=1;t.closed=1}
    else{
     const cloudDirs=win?['OneDrive','OneDriveConsumer','OneDriveCommercial'].map(k=>env[k]).filter(v=>typeof v==='string'&&path.isAbsolute(v)):[]
     t.root.cloud=cloudDirs.some(c=>inside(c,root.real,true))
     await walk(t,root.real,opts,j,cloudDirs,win)
    }
    let groups=[],engine='none'
    if(opts.dupes&&!j.halt()){
     let found=null
     const b=native()
     if(b&&!t.closed&&!t.cloud&&!t.truncated){j.phase='native';j.progress=Math.max(j.progress,.75);found=await nativeDupes(t,root.real,j,b);if(found)engine='native'}
     if(!found&&!j.halt()){
      const fallback=hasher()
      if(fallback){j.phase='dupes';engine='js';found=await hashDupes(t,root.real,opts,j,fallback)}
      else engine='unavailable'
     }
     groups=found||[]
    }
    if(j.cancelled){j.state='cancelled';return}
    t.finish();j.result=build(t,groups,engine);tally=t
   }
   j.progress=1;j.phase='done';j.state='done'
  }catch{j.state=j.cancelled?'cancelled':'error'}
  finally{clearTimeout(j.timer);j.wake()}
 }
 return {
  async volume(p){
   input(p,[])
   if(ctx.demo)return {total:994662584320,free:312567234560,used:682095349760}
   if(typeof ctx.home!=='string'||!path.isAbsolute(ctx.home))throw Error('home')
   const s=await fsp.statfs(ctx.home),total=s.blocks*s.bsize,free=s.bavail*s.bsize
   return {total,free,used:Math.max(0,total-free)}
  },
  async choose(p){
   input(p,[])
   if(job&&job.state==='running')throw Error('busy')
   if(ctx.demo){root={name:'Демо-папка',demo:true};reset();return {name:root.name,ref:ref({root:true})}}
   if(!await pick())return null
   return {name:root.name,ref:ref({root:true})}
  },
  async scan(p){
   // root и path из renderer допускаются, но отбрасываются: путь берётся только из системного диалога (RUST.md).
   p=input(p,['minBytes','dupes','root','path'])
   if(p.minBytes!==undefined&&!(Number.isSafeInteger(p.minBytes)&&p.minBytes>=0))throw Error('bad')
   if(p.dupes!==undefined&&typeof p.dupes!=='boolean')throw Error('bad')
   if(job&&job.state==='running')throw Error('busy')
   if(!root&&ctx.demo)root={name:'Демо-папка',demo:true}
   if(!root){
    // Папка ещё не выбрана: scan сам открывает диалог. Отказ в диалоге — задание сразу cancelled, диск не читается.
    if(!await pick()){
     job={id:'j'+crypto.randomBytes(8).toString('hex'),state:'cancelled',progress:0,phase:'choose',cancelled:true}
     return {job:job.id}
    }
    if(job&&job.state==='running')throw Error('busy')
   }
   reset()
   const opts={...o,minBytes:p.minBytes??50*MB,dupes:p.dupes??true,now:ctx.demo?Date.UTC(2026,11,1,12):Date.now()}
   const j={id:'j'+crypto.randomBytes(8).toString('hex'),state:'running',progress:0,phase:'walk',cancelled:false,over:false,budget:0,read:0,plan:1,deadline:Date.now()+o.ms,abort:new AbortController()}
   j.stopped=new Promise(done=>{j.wake=done})
   j.timer=setTimeout(j.wake,o.ms);if(j.timer.unref)j.timer.unref()
   j.halt=()=>{
    if(j.cancelled)return true
    if(j.over)return true
    if(Date.now()>=j.deadline){j.over=true;if(j.tally)j.tally.stop('time');return true}
    return false
   }
   job=j
   run(j,opts)
   return {job:j.id}
  },
  async status(p){
   p=input(p,['job'])
   if(!token(p.job)||!job||job.id!==p.job)throw Error('bad')
   const out={state:job.state,progress:Math.round(job.progress*1000)/1000,phase:job.phase}
   if(job.state==='done')out.result=job.result
   return out
  },
  async cancel(p){
   p=input(p,['job'])
   if(!token(p.job)||!job||job.id!==p.job)throw Error('bad')
   if(job.state==='running'){job.cancelled=true;job.abort.abort();job.wake()}
   return {state:job.state==='running'?'cancelling':job.state}
  },
  async children(p){
   p=input(p,['ref'])
   const x=token(p.ref)&&refs.get(p.ref)
   if(!x||!tally||!Array.isArray(x.dirs))throw Error('bad')
   return {...emit(x,o.depth),rel:rel(x)}
  },
  async trashDuplicate(p){
   p=input(p,['ref'])
   if(ctx.demo||job?.state!=='done'||!token(p.ref))throw Error('bad')
   const group=job.result.dupes.find(g=>g.items.some(i=>i.ref===p.ref&&i.canTrash))
   if(!group)throw Error('bad')
   const a=refs.get(p.ref),b=refs.get(group.items.find(i=>i.ref!==p.ref&&i.canTrash)?.ref)
   if(!a||!b||a.ino===b.ino)throw Error('bad')
   const file=await verify(a),keep=await verify(b)
   if(!await ctx.confirmCopy(file,keep))return false
   const hash=hasher()
   if(!hash)throw Error('bad')
   const digest=async f=>hash(await verify(f),f.bytes,{size:f.bytes,mtime:f.mtime})
   const h=await digest(a)
   if(!h||h!==await digest(b))throw Error('changed')
   await verify(b)
   await ctx.trashCopy(await verify(a))
   reset();job=null
   return true
  },
  async reveal(p){
   p=input(p,['ref'])
   const x=token(p.ref)&&refs.get(p.ref)
   if(!x||!root)throw Error('bad')
   if(ctx.demo)throw Error('demo')
   const real=await fsp.realpath(x.root?root.real:located(root.real,x))
   if(!inside(root.real,real,win))throw Error('bad')
   await ctx.reveal(real)
   return true
  }
 }
}

module.exports={id:'storage',create}
