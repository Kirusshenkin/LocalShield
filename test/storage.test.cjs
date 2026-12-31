// Тесты модуля «Хранилище» на синтетике: фикстуры только в test/.tmp-storage, удаляются после прогона.
const t=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto')
const storage=require('../storage.cjs')
const TMP=path.join(__dirname,'.tmp-storage'),MB=1048576,DAY=864e5
const platform=process.platform==='win32'?'win32':'darwin'
let seq=0
function fixture(build){const dir=path.join(TMP,'f'+(++seq));fs.mkdirSync(dir,{recursive:true});if(build)build(dir);return dir}
function put(dir,rel,data,mtime){
 const p=path.join(dir,...rel.split('/'))
 fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,data)
 if(mtime)fs.utimesSync(p,mtime/1000,mtime/1000)
 return p
}
const fill=(n,b)=>Buffer.alloc(n,b)
function make(root,{ctx={},tune={}}={}){
 const revealed=[]
 const m=storage.create({demo:false,platform,home:root,pickFolder:async()=>root,reveal:async p=>{revealed.push(p)},openSettings:()=>{throw Error('settings')},run:()=>{throw Error('run')},...ctx},{native:null,...tune})
 m.revealed=revealed
 return m
}
async function finish(m,job){
 for(let i=0;i<4000;i++){const s=await m.status({job});if(s.state!=='running')return s;await new Promise(r=>setTimeout(r,5))}
 throw Error('timeout')
}
async function scanned(m,payload){await m.choose();const {job}=await m.scan(payload);return finish(m,job)}
const find=(node,name)=>(node.children||[]).find(x=>x.name===name)
function trySymlink(target,p,type){try{fs.symlinkSync(target,p,type);return true}catch{return false}}

t.before(()=>fs.rmSync(TMP,{recursive:true,force:true}))
t.after(()=>fs.rmSync(TMP,{recursive:true,force:true}))

t('Модуль грузится без electron и не содержит изменяющих вызовов',()=>{
 a.equal(storage.id,'storage');a.equal(typeof storage.create,'function')
 a.ok(!Object.keys(require.cache).some(k=>/[\\/]electron[\\/]/.test(k)))
 const src=fs.readFileSync(path.join(__dirname,'..','storage.cjs'),'utf8')
 a.ok(!/require\(\s*['"](?:node:)?(?:electron|child_process|http|https|net|dgram|tls)['"]/.test(src))
 a.ok(!/\b(?:unlink|rmdir|rm|rename|writeFile|appendFile|truncate|ftruncate|copyFile|cp|mkdir|mkdtemp|symlink|link|chmod|chown|utimes|createWriteStream)(?:Sync)?\s*\(/.test(src))
 a.ok(!/\bfetch\s*\(|\beval\s*\(|new Function/.test(src))
 const ui=fs.readFileSync(path.join(__dirname,'..','storage-ui.js'),'utf8')
 a.ok(!/innerHTML|outerHTML|insertAdjacentHTML|\beval\s*\(|new Function|setAttribute\(\s*['"]style|document\.write/.test(ui))
 const css=fs.readFileSync(path.join(__dirname,'..','storage.css'),'utf8')
 for(const m of css.matchAll(/(^|\})\s*([^{}@]+)\{/g))for(const sel of m[2].split(','))a.ok(/\.st\b|\.st-/.test(sel)||/^\s*(from|to|\d+%)\s*$/.test(sel),'селектор без префикса: '+sel.trim())
})

t('Неверный payload и ctx дают Error(bad)',async()=>{
 const m=make(fixture())
 for(const call of [()=>m.scan({minBytes:-1}),()=>m.scan({minBytes:'1'}),()=>m.scan({dupes:1}),()=>m.scan({extra:1}),()=>m.scan([]),()=>m.scan('x'),
  ()=>m.status({job:'nope'}),()=>m.status({}),()=>m.status('x'),()=>m.cancel({job:5}),()=>m.children({ref:'../etc'}),()=>m.children({}),
  ()=>m.reveal({}),()=>m.reveal({ref:'zzz'}),()=>m.volume({a:1}),()=>m.choose(1)])await a.rejects(call(),/^Error: bad$/)
 a.throws(()=>storage.create(null),/bad/)
 a.throws(()=>storage.create({platform:'linux'}),/bad/)
 // RUST.md и test/qa.test.cjs: корень приходит только из системного диалога, поэтому scan без выбранной папки
 // сам вызывает pickFolder (прежнее ожидание Error('root') противоречило этому контракту).
 let asked=0
 const none=make(fixture(),{ctx:{pickFolder:async()=>{asked++;return null}}}),refused=await finish(none,(await none.scan()).job)
 a.equal(asked,1);a.equal(refused.state,'cancelled');a.equal(refused.result,undefined)
 await a.rejects(make(fixture(),{ctx:{pickFolder:async()=>'relative/dir'}}).scan(),/^Error: bad$/)
 // Путь из payload не используется: сканируется только папка из диалога.
 const picked=fixture(d=>put(d,'only.txt','x')),viaScan=make(picked)
 const done=await finish(viaScan,(await viaScan.scan({root:TMP,path:TMP})).job)
 a.equal(done.state,'done');a.equal(done.result.root.name,path.basename(picked));a.equal(done.result.root.files,1)
})

t('Без моста и без запасного эталона дубли недоступны, остальной анализ работает',async()=>{
 const size=Math.round(1.1*MB),body=crypto.randomBytes(size)
 const root=fixture(d=>{put(d,'a.bin',body);put(d,'b.bin',body)})
 const r=(await scanned(make(root,{tune:{native:null,hash:null}}))).result
 a.equal(r.engine,'unavailable');a.deepEqual(r.dupes,[]);a.equal(r.root.files,2);a.equal(r.truncated,false)
})

t('Отмена передаётся мосту сигналом',async()=>{
 const root=fixture(d=>put(d,'a.txt','x'))
 let signal=null,release
 const gate=new Promise(r=>{release=r})
 const m=make(root,{tune:{native:{scanFolder:async(p,o)=>{signal=o&&o.signal;await gate;return {ok:false,error:'cancelled'}}}}})
 await m.choose()
 const {job}=await m.scan()
 for(let i=0;i<400&&!signal;i++)await new Promise(r=>setTimeout(r,5))
 a.ok(signal&&signal.aborted===false)
 await m.cancel({job})
 a.equal(signal.aborted,true)
 release()
 a.equal((await finish(m,job)).state,'cancelled')
})

t('Корень задаёт только pickFolder: null, относительный путь, симлинк',async()=>{
 const root=fixture(d=>put(d,'x.txt','x'))
 a.equal(await make(root,{ctx:{pickFolder:async()=>null}}).choose(),null)
 await a.rejects(make(root,{ctx:{pickFolder:async()=>'relative/dir'}}).choose(),/bad/)
 await a.rejects(make(root,{ctx:{pickFolder:async()=>path.join(root,'x.txt')}}).choose(),/bad/)
 const link=path.join(TMP,'root-link-'+seq)
 if(trySymlink(root,link,'dir'))await a.rejects(make(root,{ctx:{pickFolder:async()=>link}}).choose(),/bad/)
 const c=await make(root).choose()
 a.equal(c.name,path.basename(root));a.equal(typeof c.ref,'string')
})

t('Суммы размеров, типы и карта',async()=>{
 const root=fixture(d=>{put(d,'a/one.txt',fill(1000,1));put(d,'a/b/two.bin',fill(2000,2));put(d,'c.txt',fill(300,3));put(d,'clip.mp4',fill(700,4))})
 const r=(await scanned(make(root))).result
 a.deepEqual(r.root,{name:path.basename(root),bytes:4000,files:4,dirs:2})
 a.equal(r.tree.bytes,4000)
 const A=find(r.tree,'a');a.equal(A.bytes,3000);a.equal(A.files,2)
 a.equal(find(A,'b').bytes,2000)
 a.equal(r.tree.children.reduce((s,x)=>s+x.bytes,0),4000)
 a.equal(r.kinds.length,8)
 a.equal(r.kinds.reduce((s,k)=>s+k.bytes,0),4000)
 a.deepEqual(r.kinds.find(k=>k.kind==='document'),{kind:'document',bytes:1300,files:2})
 a.deepEqual(r.kinds.find(k=>k.kind==='video'),{kind:'video',bytes:700,files:1})
 a.equal(r.denied,0);a.equal(r.truncated,false)
})

t('Карта: до 24 детей с хвостом «Прочее», глубина 3 и children',async()=>{
 const root=fixture(d=>{for(let i=1;i<=30;i++)put(d,'flat/f'+i+'.dat',fill(i*10,1));put(d,'a/b/c/d/e/deep.dat',fill(5000,1))})
 const m=make(root),r=(await scanned(m)).result
 const flat=find(r.tree,'flat')
 a.equal(flat.children.length,24)
 const other=flat.children.at(-1)
 a.equal(other.name,'Прочее');a.equal(other.count,7);a.equal(other.ref,undefined)
 a.equal(flat.children.reduce((s,x)=>s+x.bytes,0),flat.bytes)
 a.equal(flat.children[0].name,'f30.dat')
 const c=find(find(find(r.tree,'a'),'b'),'c')
 a.equal(c.children,undefined);a.equal(c.more,true)
 const next=await m.children({ref:c.ref})
 a.equal(next.rel,'a/b/c');a.equal(find(next,'d').bytes,5000)
 a.equal(find(find(find(next,'d'),'e'),'deep.dat').rel,'a/b/c/d/e/deep.dat')
 await a.rejects(m.children({ref:find(flat,'f30.dat').ref}),/bad/)
})

t('Крупные файлы: порог и порядок по убыванию',async()=>{
 const root=fixture(d=>{put(d,'m.bin',fill(5000,1));put(d,'s/l.bin',fill(9000,1));put(d,'x.bin',fill(3000,1));put(d,'tiny.bin',fill(10,1))})
 const r=(await scanned(make(root),{minBytes:3000,dupes:false})).result
 a.deepEqual(r.large.map(x=>[x.name,x.rel,x.bytes]),[['l.bin','s/l.bin',9000],['m.bin','m.bin',5000],['x.bin','x.bin',3000]])
 for(const x of r.large){a.equal(typeof x.ref,'string');a.equal(typeof x.mtime,'number');a.equal(x.kind,'other')}
 a.equal(r.engine,'none');a.deepEqual(r.dupes,[])
})

t('Установщики старше 90 дней',async()=>{
 const old=Date.now()-200*DAY
 const root=fixture(d=>{put(d,'old.dmg',fill(100,1),old);put(d,'new.zip',fill(100,1));put(d,'old.txt',fill(100,1),old);put(d,'dl/setup.EXE',fill(50,1),old)})
 const r=(await scanned(make(root),{dupes:false})).result
 a.deepEqual(r.installers.map(x=>x.rel),['old.dmg','dl/setup.EXE'])
})

t('Дубли: размер → начало → полный хеш; равный размер с разным содержимым не дубль',async()=>{
 const size=Math.round(1.2*MB),body=crypto.randomBytes(size),tail=Buffer.from(body),head=Buffer.from(body)
 tail[size-1]^=0xff;head[0]^=0xff
 const root=fixture(d=>{
  put(d,'one/a.bin',body,Date.UTC(2026,0,1));put(d,'two/a-copy.bin',body,Date.UTC(2026,5,1))
  put(d,'tail.bin',tail);put(d,'head.bin',head)
  put(d,'small1.txt',fill(1000,7));put(d,'small2.txt',fill(1000,7))
 })
 const r=(await scanned(make(root),{minBytes:MB})).result
 a.equal(r.engine,'js')
 a.equal(r.dupes.length,1)
 const g=r.dupes[0]
 a.equal(g.bytes,size);a.equal(g.count,2);a.equal(g.waste,size);a.equal(r.waste,size)
 a.deepEqual(g.items.map(x=>[x.rel,x.newest]),[['two/a-copy.bin',true],['one/a.bin',false]])
 a.ok(!JSON.stringify(r.dupes).includes('tail.bin')&&!JSON.stringify(r.dupes).includes('head.bin')&&!JSON.stringify(r.dupes).includes('small'))
 a.equal(r.large.length,4)
})

t('Симлинки не раскрываются',async c=>{
 const outside=fixture(d=>put(d,'secret-outside.dat',fill(5000,1)))
 const root=fixture(d=>put(d,'real.dat',fill(100,1)))
 const ok=trySymlink(outside,path.join(root,'linkdir'),'dir')&&trySymlink(path.join(outside,'secret-outside.dat'),path.join(root,'linkfile.dat'),'file')
 if(!ok)return c.skip('нет прав на симлинки')
 const r=(await scanned(make(root),{minBytes:0})).result
 a.equal(r.root.bytes,100);a.equal(r.root.files,1);a.equal(r.symlinks,2);a.equal(r.skipped,2)
 a.ok(!JSON.stringify(r).includes('secret-outside'))
})

t('Закрытые области не раскрываются и не хешируются',async()=>{
 const size=Math.round(1.1*MB),body=crypto.randomBytes(size)
 const root=fixture(d=>{
  put(d,'keep.bin',body);put(d,'.ssh/id_test',body);put(d,'MyWallet/w.dat',fill(500,1))
  put(d,'Library/Keychains/k.db',fill(500,1));put(d,'Library/Prefs/p.plist',fill(40,1))
  put(d,'Library/Application Support/Google/Chrome/Default/History',fill(500,1))
 })
 const r=(await scanned(make(root),{minBytes:0})).result
 a.equal(r.closed,4)
 a.equal(r.root.bytes,size+40);a.equal(r.root.files,2)
 a.deepEqual(r.dupes,[])
 const json=JSON.stringify(r)
 for(const s of ['id_test','.ssh','MyWallet','w.dat','Keychains','k.db','Chrome','History'])a.ok(!json.includes(s),s)
 const closed=find(r.tree,'Закрытые области')
 a.deepEqual(closed,{name:'Закрытые области',bytes:0,files:0,closed:2})
 a.equal(find(find(r.tree,'Library'),'Закрытые области').closed,1)
})

t('Корень — закрытая область: не открывается',async()=>{
 const root=fixture(d=>put(d,'.gnupg/key',fill(10,1)))
 const m=make(root,{ctx:{pickFolder:async()=>path.join(root,'.gnupg')}})
 const r=(await scanned(m)).result
 a.equal(r.closed,1);a.equal(r.root.files,0);a.ok(!JSON.stringify(r).includes('key"'))
})

t('OneDrive на Windows: файлы не хешируются',async()=>{
 const size=Math.round(1.1*MB),body=crypto.randomBytes(size)
 const root=fixture(d=>{put(d,'OneDrive/x.bin',body);put(d,'OneDrive/sub/y.bin',body)})
 let called=0
 const m=make(root,{ctx:{platform:'win32'},tune:{env:{OneDrive:path.join(root,'OneDrive')},native:{scanFolder:async()=>{called++;return {ok:false,error:'protocol'}}}}})
 const r=(await scanned(m)).result
 a.equal(r.cloud,2);a.deepEqual(r.dupes,[]);a.equal(r.root.bytes,2*size);a.equal(called,0)
})

t('Отмена между пачками',async()=>{
 const root=fixture(d=>{for(let i=0;i<20;i++)for(let k=0;k<15;k++)put(d,'d'+i+'/f'+k+'.txt',fill(10,1))})
 const m=make(root)
 await m.choose()
 const {job}=await m.scan()
 a.equal((await m.cancel({job})).state,'cancelling')
 const s=await finish(m,job)
 a.equal(s.state,'cancelled');a.equal(s.result,undefined)
 const again=await finish(m,(await m.scan()).job)
 a.equal(again.state,'done');a.equal(again.result.root.files,300)
})

t('Лимиты дают truncated',async()=>{
 const root=fixture(d=>{for(let i=0;i<10;i++)put(d,'f'+i+'.txt',fill(10,1))})
 const r=(await scanned(make(root,{tune:{limits:{entries:5}}}))).result
 a.equal(r.truncated,true);a.equal(r.limit,'entries');a.equal(r.root.files,5)
 const size=Math.round(1.1*MB),body=crypto.randomBytes(size)
 const root2=fixture(d=>{put(d,'a.bin',body);put(d,'b.bin',body)})
 const r2=(await scanned(make(root2,{tune:{limits:{hash:1000}}}))).result
 a.equal(r2.truncated,true);a.equal(r2.limit,'hash');a.deepEqual(r2.dupes,[])
 const r3=(await scanned(make(root2,{tune:{limits:{ms:0}}}))).result
 a.equal(r3.truncated,true);a.equal(r3.limit,'time')
})

t('В результате нет абсолютных путей',async()=>{
 const size=Math.round(1.1*MB),body=crypto.randomBytes(size)
 const root=fixture(d=>{put(d,'v/a.mov',body);put(d,'v/b.mov',body);put(d,'x/y/z/w/deep.txt',fill(10,1));put(d,'old.iso',fill(100,1),Date.now()-100*DAY)})
 const m=make(root),s=await scanned(m,{minBytes:0})
 const c=await m.children({ref:find(find(find(s.result.tree,'x'),'y'),'z').ref})
 const json=JSON.stringify([s,c,await m.choose()])
 for(const p of [root,fs.realpathSync(root),TMP,__dirname,os.homedir(),root.split(path.sep).join('/')])a.ok(!json.includes(p),p)
 a.equal(s.result.dupes.length,1);a.equal(s.result.installers.length,1)
})

t('reveal: только свой ref и realpath внутри корня',async()=>{
 const outside=fixture(d=>put(d,'out.dat',fill(10,1)))
 const root=fixture(d=>{put(d,'in/a.dat',fill(20,1));put(d,'b.dat',fill(30,1))})
 const m=make(root),r=(await scanned(m,{minBytes:0})).result
 const a1=r.large.find(x=>x.name==='a.dat')
 a.equal(await m.reveal({ref:a1.ref}),true)
 a.deepEqual(m.revealed,[fs.realpathSync(path.join(root,'in','a.dat'))])
 await a.rejects(m.reveal({ref:'zzz'}),/bad/)
 const other=make(root),r2=(await scanned(other,{minBytes:0})).result
 await a.rejects(m.reveal({ref:r2.large[0].ref}),/bad/)
 const b=r.large.find(x=>x.name==='b.dat')
 fs.rmSync(path.join(root,'b.dat'))
 if(trySymlink(path.join(outside,'out.dat'),path.join(root,'b.dat'),'file'))await a.rejects(m.reveal({ref:b.ref}),/bad/)
 await finish(m,(await m.scan({minBytes:0})).job)
 await a.rejects(m.reveal({ref:a1.ref}),/bad/)
 a.equal(m.revealed.length,1)
})

t('Нативный мост: используется, когда безопасно, и проверяется',async()=>{
 const size=Math.round(1.2*MB),body=crypto.randomBytes(size)
 const root=fixture(d=>{put(d,'a.bin',body);put(d,'b.bin',body);put(d,'s1.txt',fill(10,1));put(d,'s2.txt',fill(10,1))})
 const real=fs.realpathSync(root),calls=[]
 const bridge=reply=>({scanFolder:async p=>{calls.push(p);return reply(p)}})
 const good=p=>({ok:true,root:p,files:4,bytes:2*size+20,skipped:{symlinks:0,denied:0,other:0},truncated:false,limit:null,
  duplicates:[{size,sha256:'0'.repeat(64),paths:[path.join(p,'a.bin'),path.join(p,'b.bin'),path.join(p,'..','evil.bin'),'/etc/passwd']},{size:10,sha256:'1'.repeat(64),paths:[path.join(p,'s1.txt'),path.join(p,'s2.txt')]}],duplicateBytes:size+10})
 let r=(await scanned(make(root,{tune:{native:bridge(good)}}))).result
 a.deepEqual(calls,[real]);a.equal(r.engine,'native')
 a.equal(r.dupes.length,1);a.deepEqual(r.dupes[0].items.map(x=>x.rel).sort(),['a.bin','b.bin'])
 r=(await scanned(make(root,{tune:{native:bridge(()=>({ok:false,error:'native_missing'}))}}))).result
 a.equal(r.engine,'js');a.equal(r.dupes.length,1)
 r=(await scanned(make(root,{tune:{native:bridge(()=>({ok:true,duplicates:[{size:'1',paths:[]}],truncated:false}))}}))).result
 a.equal(r.engine,'js');a.equal(r.dupes.length,1)
 r=(await scanned(make(root,{tune:{native:{scanFolder:()=>{throw Error('boom')}}}}))).result
 a.equal(r.engine,'js')
 r=(await scanned(make(root,{tune:{native:bridge(p=>({...good(p),truncated:true,limit:'time'}))}}))).result
 a.equal(r.engine,'native');a.equal(r.truncated,true);a.equal(r.limit,'native-time')
 calls.length=0
 put(root,'.aws/credentials',fill(10,1))
 r=(await scanned(make(root,{tune:{native:bridge(good)}}))).result
 a.equal(calls.length,0);a.equal(r.engine,'js');a.equal(r.dupes.length,1)
})

t('Демо детерминировано и не трогает диск',async()=>{
 const ctx={demo:true,platform,home:path.join(TMP,'нет-такой-папки'),pickFolder:async()=>{throw Error('dialog')},reveal:async()=>{throw Error('reveal')},openSettings:()=>{},run:()=>{throw Error('run')}}
 const run=async()=>{const m=storage.create(ctx,{native:{scanFolder:()=>{throw Error('native')}}});const c=await m.choose();const s=await finish(m,(await m.scan()).job);return {m,c,s}}
 const x=await run(),y=await run()
 a.deepEqual(x.s,y.s);a.deepEqual(x.c,y.c)
 a.equal(x.s.state,'done');a.equal(x.s.result.engine,'demo')
 a.ok(x.s.result.dupes.length>=3&&x.s.result.large.length>0&&x.s.result.installers.length>0&&x.s.result.closed>0)
 a.deepEqual(await x.m.volume(),await y.m.volume())
 await a.rejects(x.m.reveal({ref:x.s.result.large[0].ref}),/demo/)
 const deep=find(find(x.s.result.tree,'Проекты'),'site')
 a.ok(deep.children.length>0)
 a.ok(!JSON.stringify(x.s).includes(TMP))
})

t('Объём тома',async()=>{
 const v=await make(fixture()).volume()
 a.ok(v.total>0&&v.free>=0&&v.free<=v.total);a.equal(v.used,v.total-v.free)
})

t('Downloads duplicates require a current pair, confirmation and a fresh scan after trash',async()=>{
 const dir=fs.realpathSync(fixture())
 for(const name of ['a.zip','b.zip'])put(dir,name,fill(MB,7))
 const moved=[]
 let consent=false
 const m=make(dir,{ctx:{downloads:dir,confirmCopy:async()=>consent,trashCopy:async f=>moved.push(f)},tune:{hash:require('../native-bridge.cjs').hashFile}})
 const get=async()=>({ref:(await scanned(m,{})).result.dupes[0].items[0].ref})
 const p=await get()
 await a.rejects(m.trashDuplicate({ref:'bad'}))
 a.equal(await m.trashDuplicate(p),false)
 consent=true
 put(dir,'b.zip',fill(MB,6))
 await a.rejects(m.trashDuplicate(p))
 a.equal(moved.length,0)
 put(dir,'b.zip',fill(MB,7))
 const q=await get()
 a.equal(await m.trashDuplicate(q),true)
 await a.rejects(m.trashDuplicate(q))
 a.equal(moved.length,1)
})
