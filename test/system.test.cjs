'use strict'
// Синтетика: подставной ctx.run, фикстуры в test/.tmp-system (удаляются), реальная система не читается.
const {test,before,after}=require('node:test'),a=require('node:assert/strict')
const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path')
const sys=require('../system.cjs'),T=sys._t
const F=path.join(__dirname,'.tmp-system'),J=(...p)=>path.join(F,...p)
const SECRET='SECRET_TOKEN_42'

function put(rel,bytes){const p=J(...rel.split('/'));fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,Buffer.alloc(bytes,1))}
before(()=>{
 fs.rmSync(F,{recursive:true,force:true})
 put('LA/com.user.agent.plist',10);put('LA/broken.plist',10);put('LA/readme.txt',3);put('LD/org.sys.daemon.plist',10)
 put('Apps/Foo.app/Contents/Info.plist',5);put('Apps/Utilities/Bar.app/Contents/Info.plist',5)
 put('Caches/com.foo.app/a.bin',100);put('Caches/com.foo.app/sub/deep/b.bin',50)
 put('Caches/com.gone.oldapp/c.bin',1000)
 put('Caches/com.apple.Safari/x.bin',70)
 put('Caches/Mail/m.bin',10)
 put('Caches/loose.bin',5)
 put('Logs/DiagnosticReports/r.log',20)
 put('tmp/t.bin',5)
 put('outside/secret.bin',999)
 if(process.platform!=='win32')fs.symlinkSync(J('outside'),J('Caches','link'))
 put('W/Startup/Notes.lnk',4);put('W/Startup/desktop.ini',1)
 put('W/Local/Temp/x.tmp',7)
 put('W/Local/Discord/Cache/f',30)
 put('W/Local/GoneVendor/App/GPUCache/f',40)
 put('W/Local/Google/Chrome/User Data/Default/Cache/f',50)
 put('W/Local/Microsoft/Windows/INetCache/f',60)
})
after(()=>fs.rmSync(F,{recursive:true,force:true}))

function fakeOs(){
 let k=0
 return {cpus:()=>{k++;return Array.from({length:4},()=>({model:'Test CPU  X',times:{user:100*k,nice:0,sys:0,idle:300*k,irq:0}}))},totalmem:()=>8000,freemem:()=>2000,uptime:()=>3661.4}
}
const err=code=>Object.assign(Error(code),{code})
function fakeFs(){
 return {...fsp,
  statfs:async()=>({blocks:1000,bsize:4096,bavail:250}),
  opendir:(p,o)=>path.basename(p)==='com.apple.Safari'?Promise.reject(err('EPERM')):fsp.opendir(p,o)}
}
const PS_OUT=[' 12.5  2048 WindowServer','  3,0 1024 Google Chrome Helper',' 1.0  1024 Google Chrome Helper',' 50.0 4096 /Users/someone/bin/secretd --token='+SECRET,'garbage line',''].join('\n')
const PLISTS={
 'com.user.agent.plist':{Label:'com.user.agent',ProgramArguments:['/Users/someone/bin/agent','--token='+SECRET],Disabled:false},
 'org.sys.daemon.plist':{Label:'org.sys.daemon',Program:'/usr/local/sbin/sysd',Disabled:true}
}
function macRun(calls){
 return async(file,args,opt)=>{
  calls.push({file,args,opt})
  if(file==='/bin/ps')return {ok:true,out:PS_OUT,err:''}
  if(file==='/usr/bin/plutil'&&args[0]==='-convert'){
   const name=path.basename(args[4])
   return PLISTS[name]?{ok:true,out:JSON.stringify(PLISTS[name]),err:''}:{ok:false,out:'',err:'Property List error'}
  }
  if(file==='/usr/bin/plutil'&&args[0]==='-extract'){
   const f=args[5]
   return f.includes('Foo.app')?{ok:true,out:'com.foo.app\n',err:''}:f.includes('Bar.app')?{ok:true,out:'org.bar.tool',err:''}:{ok:false,out:'',err:''}
  }
  return {ok:false,out:'',err:'unexpected'}
 }
}
const macRoots=()=>({
 launch:[{dir:J('LA'),scope:'user',kind:'agent'},{dir:J('LD'),scope:'system',kind:'daemon'},{dir:J('Nope'),scope:'system',kind:'agent'}],
 apps:[J('Apps'),J('NoApps')],startupDir:null,
 caches:[{dir:J('Caches'),kind:'cache',mode:'children'},{dir:J('Logs'),kind:'log',mode:'children'},{dir:J('tmp'),kind:'temp',mode:'single',name:'Временные файлы'}],
 disk:F
})
function macModule(extra={}){
 const calls=[],revealed=[],opened=[]
 const ctx={demo:false,platform:'darwin',home:J('home'),pickFolder:async()=>null,reveal:async p=>{revealed.push(p)},openSettings:async k=>{opened.push(k)},run:macRun(calls),...extra.ctx}
 const m=sys.create(ctx,{roots:macRoots(),os:fakeOs(),fs:fakeFs(),sampleMs:1,...extra.env})
 return {m,calls,revealed,opened}
}
async function finish(m,job){
 for(let i=0;i<1000;i++){const s=await m.status({job});if(s.state!=='running')return s;await new Promise(d=>setTimeout(d,3))}
 throw Error('timeout')
}
function strings(v,out=[]){
 if(typeof v==='string')out.push(v)
 else if(Array.isArray(v))v.forEach(x=>strings(x,out))
 else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v)){out.push(k);strings(x,out)}
 return out
}
function noPaths(result){
 const json=JSON.stringify(result)
 a.ok(!json.includes(F),'fixture path leaked')
 a.ok(!json.includes(SECRET),'process/startup arguments leaked')
 a.ok(!json.includes('/Users/someone'),'program path leaked')
 for(const s of strings(result))a.ok(!s.startsWith('/')&&!/^[A-Za-z]:[\\/]/.test(s)&&!s.includes('\\Users\\'),'absolute path: '+s)
}

// ---------- разбор вывода ----------
test('ps: имена без путей и аргументов, суммирование по имени, доля всех ядер',()=>{
 const top=T.parsePs(PS_OUT,4)
 a.deepEqual(top.map(x=>x.name),['secretd','WindowServer','Google Chrome Helper'])
 a.equal(top[0].cpu,0.125);a.equal(top[0].mem,4096*1024)
 a.equal(top[2].count,2);a.equal(top[2].cpu,0.01)
 a.ok(!JSON.stringify(top).includes(SECRET))
})
test('ps: пустой и битый вывод → null',()=>{
 for(const v of ['','\n\n','garbage\nmore garbage',undefined,null,42])a.equal(T.parsePs(v,4),null)
})
test('ps: не больше 10 процессов',()=>{
 const out=Array.from({length:30},(_,i)=>` ${i}.0 10 proc${i}`).join('\n')
 const top=T.parsePs(out,1)
 a.equal(top.length,10);a.equal(top[0].name,'proc29')
})
test('Get-Process: массив, одиночный объект, BOM, пустой и битый вывод',()=>{
 const top=T.parseGetProcess('[{"n":"chrome","c":0.5,"m":1000},{"n":"chrome","c":0.25,"m":1000},{"n":"System","c":null,"m":10},{"n":"neg","c":-3,"m":1}]',4)
 a.deepEqual(top[0],{name:'chrome',cpu:0.375,mem:2000,count:2})
 a.equal(top.find(x=>x.name==='neg').cpu,0)
 a.deepEqual(T.parseGetProcess('\uFEFF{"n":"one","c":0,"m":5}',2),[{name:'one',cpu:0,mem:5,count:1}])
 a.deepEqual(T.parseGetProcess('[]',2),[])
 for(const v of ['','   ','not json','"str"','42','[1,2',undefined])a.equal(T.parseGetProcess(v,2),null)
 a.equal(T.parseGetProcess('[{"n":"C:\\\\Tools\\\\x.exe --key '+SECRET+'","c":0,"m":1}]',1)[0].name,'x.exe')
})
test('plist JSON: Label, Program/ProgramArguments → имя файла, Disabled',()=>{
 a.deepEqual(T.plistInfo(JSON.stringify(PLISTS['com.user.agent.plist'])),{label:'com.user.agent',program:'agent',enabled:true})
 a.deepEqual(T.plistInfo(JSON.stringify(PLISTS['org.sys.daemon.plist'])),{label:'org.sys.daemon',program:'sysd',enabled:false})
 a.deepEqual(T.plistInfo('{"Label":"x"}'),{label:'x',program:null,enabled:true})
 for(const v of ['','not json','[1]','null','"s"',undefined])a.equal(T.plistInfo(v),null)
})
const REG_RUN=['','HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
 '    (Default)    REG_SZ    ',
 '    OneDrive    REG_SZ    "C:\\Users\\someone\\AppData\\Local\\Microsoft\\OneDrive\\OneDrive.exe" /background',
 '    My App    REG_EXPAND_SZ    C:\\Program Files\\My App\\app.exe /bg --token '+SECRET,
 '    Helper    REG_SZ    rundll32.exe C:\\Users\\someone\\x.dll,Entry '+SECRET,
 ''].join('\r\n')
test('reg query: значения, ключи, пустой и битый вывод',()=>{
 const rows=T.parseReg(REG_RUN)
 a.deepEqual(rows.map(x=>[x.name,x.type]),[['(Default)','REG_SZ'],['OneDrive','REG_SZ'],['My App','REG_EXPAND_SZ'],['Helper','REG_SZ']])
 a.equal(rows[1].key,'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run')
 a.deepEqual(T.parseReg(''),[]);a.deepEqual(T.parseReg('ERROR: garbage\nfoo bar'),[]);a.deepEqual(T.parseReg(undefined),[])
})
test('reg: из командной строки берётся только имя программы',()=>{
 a.deepEqual(T.parseReg(REG_RUN).slice(1).map(x=>T.regProgram(x.data)),['OneDrive.exe','app.exe','rundll32.exe'])
 a.equal(T.regProgram('%windir%\\system32\\SecurityHealthSystray.exe'),'SecurityHealthSystray.exe')
 a.equal(T.regProgram('"C:\\a b\\c.exe'),'c.exe')
 a.equal(T.regProgram(''),null)
})
test('остатки macOS: только идентификаторы, Apple и тот же издатель — не остатки, при сомнении false',()=>{
 const set=new Set(['com.foo.app','org.bar.tool'])
 a.equal(T.orphanMac('com.gone.oldapp',set),true)
 a.equal(T.orphanMac('com.foo.app',set),false)
 a.equal(T.orphanMac('com.foo.app.ShipIt',set),false)
 a.equal(T.orphanMac('com.foo.updater',set),false)
 a.equal(T.orphanMac('com.apple.Safari',set),false)
 a.equal(T.orphanMac('DiagnosticReports',set),false)
 a.equal(T.orphanMac('com.gone.oldapp',new Set()),false)
})
test('остатки Windows: DisplayName/Publisher, короткие и системные имена — не остатки',()=>{
 const inst=['discord','jetbrainssro','googlechrome']
 a.equal(T.orphanWin('GoneVendor',inst),true)
 a.equal(T.orphanWin('Discord',inst),false)
 a.equal(T.orphanWin('JetBrains',inst),false)
 a.equal(T.orphanWin('Google',inst),false)
 a.equal(T.orphanWin('abc',inst),false)
 a.equal(T.orphanWin('GoneVendor',[]),false)
})

// ---------- полный проход macOS ----------
test('macOS: scan на фикстурах — perf, автозапуск, кеши, denied, без путей',async()=>{
 const {m,calls}=macModule()
 const {job}=await m.scan({})
 a.match(job,/^[a-z0-9]+$/)
 const s=await finish(m,job)
 a.equal(s.state,'done');a.equal(s.progress,1)
 const r=s.result
 a.deepEqual(r.perf.cpu,{model:'Test CPU X',cores:4,load:0.25})
 a.deepEqual(r.perf.mem,{total:8000,used:6000})
 a.equal(r.perf.uptime,3661)
 a.deepEqual(r.perf.disk,{total:4096000,free:1024000})
 a.equal(r.perf.top[0].name,'secretd')
 a.deepEqual(r.startup.map(x=>[x.name,x.kind,x.scope,x.program,x.enabled]),[
  ['broken','agent','user',null,null],['com.user.agent','agent','user','agent',true],['org.sys.daemon','daemon','system','sysd',false]])
 a.ok(r.startup.every(x=>x.signedBy===null&&typeof x.ref==='string'))
 const c=Object.fromEntries(r.caches.map(x=>[x.name,x]))
 a.deepEqual(Object.keys(c).sort(),['DiagnosticReports','Mail','com.apple.Safari','com.foo.app','com.gone.oldapp','Временные файлы'].sort())
 a.equal(r.caches[0].name,'com.gone.oldapp')
 a.deepEqual([c['com.foo.app'].bytes,c['com.foo.app'].files,c['com.foo.app'].orphan],[150,2,false])
 a.equal(c['com.gone.oldapp'].orphan,true)
 a.equal(c['Mail'].locked,true);a.equal(c['Mail'].orphan,false)
 a.equal(c['com.apple.Safari'].partial,true);a.equal(c['com.apple.Safari'].bytes,0);a.equal(c['com.apple.Safari'].orphan,false)
 a.equal(c['DiagnosticReports'].kind,'log');a.equal(c['Временные файлы'].kind,'temp')
 a.ok(c['com.foo.app'].mtime>0)
 a.deepEqual(r.totals,{cacheBytes:150+1000+20+5,orphanBytes:1000})
 a.deepEqual(r.denied.map(x=>[x.area,x.name,x.reason]).sort(),[['caches','com.apple.Safari','access'],['startup','broken','run']])
 a.equal(r.truncated,false)
 noPaths(r)
 // Только белый список: абсолютный путь, константные аргументы, тайм-аут.
 for(const x of calls){
  a.ok(path.isAbsolute(x.file)&&[T.COMMANDS.ps,T.COMMANDS.plutil].includes(x.file))
  a.ok(x.opt&&x.opt.timeout>0)
  if(x.file===T.COMMANDS.ps)a.deepEqual(x.args,[...T.PS_ARGS])
  else if(x.args[0]==='-convert'){a.deepEqual(x.args.slice(0,4),['-convert','json','-o','-']);a.ok(x.args[4].startsWith(J('L')))}
  else{a.deepEqual(x.args.slice(0,5),['-extract','CFBundleIdentifier','raw','-o','-']);a.ok(x.args[5].startsWith(J('Apps'))&&x.args[5].endsWith(path.join('Contents','Info.plist')))}
 }
 a.ok(!calls.some(x=>x.args.some(y=>String(y).includes('readme'))))
})

test('plan суммирует только известные ref кешей; reveal и settings',async()=>{
 const {m,revealed,opened}=macModule()
 const r=(await finish(m,(await m.scan()).job)).result
 const ref=n=>r.caches.find(x=>x.name===n).ref
 const p=await m.plan({refs:[ref('com.foo.app'),ref('com.gone.oldapp'),ref('com.gone.oldapp'),ref('Mail'),r.startup[1].ref,'zzz']})
 a.deepEqual(p,{bytes:1150,files:3,items:2})
 a.deepEqual(await m.plan({refs:[]}),{bytes:0,files:0,items:0})
 await m.reveal({ref:ref('com.foo.app')})
 await m.reveal({ref:r.startup[1].ref})
 a.deepEqual(revealed,[fs.realpathSync(J('Caches','com.foo.app')),fs.realpathSync(J('LA','com.user.agent.plist'))])
 await a.rejects(m.reveal({ref:'zzz'}),/stale/)
 await m.settings({key:'login'});a.deepEqual(opened,['login'])
 // Новый scan делает старые ref недействительными.
 const old=ref('com.foo.app')
 await finish(m,(await m.scan()).job)
 await a.rejects(m.reveal({ref:old}),/stale/)
 a.deepEqual(await m.plan({refs:[old]}),{bytes:0,files:0,items:0})
})

test('reveal: цель, подменённая ссылкой наружу, отклоняется',{skip:process.platform==='win32'},async()=>{
 put('Caches2/com.swap.app/f',1)
 const roots={...macRoots(),caches:[{dir:J('Caches2'),kind:'cache',mode:'children'}]}
 const {m,revealed}=macModule({env:{roots}})
 const r=(await finish(m,(await m.scan()).job)).result
 fs.rmSync(J('Caches2','com.swap.app'),{recursive:true})
 fs.symlinkSync(J('outside'),J('Caches2','com.swap.app'))
 await a.rejects(m.reveal({ref:r.caches[0].ref}),/outside/)
 a.deepEqual(revealed,[])
})

test('сбой run → null и denied, остатки не угадываются',async()=>{
 for(const run of [async()=>({ok:false,out:'',err:'fail'}),async()=>{throw Error('boom')},async()=>null,async()=>({ok:true,out:'garbage',err:''})]){
  const {m}=macModule({ctx:{run}})
  const r=(await finish(m,(await m.scan()).job)).result
  a.equal(r.perf.top,null)
  a.ok(r.denied.some(x=>x.area==='perf'&&x.name==='Процессы'&&x.reason==='run'))
  a.ok(r.startup.every(x=>x.program===null&&x.enabled===null))
  a.ok(r.caches.every(x=>x.orphan===false))
  a.equal(r.totals.orphanBytes,0)
 }
})

test('statfs недоступен → disk null и denied',async()=>{
 const f={...fakeFs(),statfs:async()=>{throw err('EACCES')}}
 const {m}=macModule({env:{fs:f}})
 const r=(await finish(m,(await m.scan()).job)).result
 a.equal(r.perf.disk,null)
 a.ok(r.denied.some(x=>x.area==='perf'&&x.reason==='access'))
})

test('отмена: состояние cancelled, новый scan отменяет предыдущий',async()=>{
 let release
 const gate=new Promise(d=>{release=d})
 const slow=async(file,args)=>{if(file==='/bin/ps')await gate;return {ok:false,out:'',err:''}}
 const {m}=macModule({ctx:{run:slow}})
 const {job}=await m.scan({})
 a.equal((await m.status({job})).state,'running')
 a.deepEqual(await m.cancel({job}),{state:'cancelled'})
 const second=(await m.scan({})).job
 release()
 a.equal((await finish(m,job)).state,'cancelled')
 a.equal((await m.status({job})).result,undefined)
 a.equal((await finish(m,second)).state,'done')
 const third=(await m.scan({})).job,fourth=(await m.scan({})).job
 a.equal((await m.status({job:third})).state,'cancelled')
 a.equal((await finish(m,fourth)).state,'done')
})

test('лимиты обхода → truncated',async()=>{
 const T2=sys._t.LIMIT
 a.ok(T2.entries>0&&T2.depth>0&&T2.ms>0)
 // Глубина больше лимита.
 let rel='Deep/com.deep.app'
 for(let i=0;i<T2.depth+2;i++)rel+='/d'
 put(rel+'/f',1)
 const roots={...macRoots(),caches:[{dir:J('Deep'),kind:'cache',mode:'children'}]}
 const {m}=macModule({env:{roots}})
 const r=(await finish(m,(await m.scan()).job)).result
 a.equal(r.truncated,true);a.equal(r.caches[0].partial,true)
})

test('sample: доля процессора и память',async()=>{
 const {m}=macModule()
 const s=await m.sample()
 a.equal(s.cpu,0.25);a.deepEqual(s.mem,{total:8000,used:6000})
 a.equal((await m.sample({})).cpu,0.25)
})

// ---------- Windows на фикстурах ----------
const REG_HKLM_RUN='\r\nHKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    SecurityHealth    REG_EXPAND_SZ    %windir%\\system32\\SecurityHealthSystray.exe\r\n\r\n'
const REG_UNINSTALL='\r\nHKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Discord\r\n    DisplayName    REG_SZ    Discord\r\n\r\nEnd of search: 1 match(es) found.\r\n'
function winRun(calls){
 return async(file,args,opt)=>{
  calls.push({file,args,opt})
  if(file===T.COMMANDS.powershell)return {ok:true,out:'[{"n":"chrome","c":0.5,"m":1000},{"n":"chrome","c":0.25,"m":1000},{"n":"System","c":null,"m":10}]\r\n',err:''}
  if(file!==T.COMMANDS.reg)return {ok:false,out:'',err:''}
  const key=args[1]
  if(args.length===2){
   if(key===T.RUN_KEYS[0][0])return {ok:true,out:REG_RUN,err:''}
   if(key===T.RUN_KEYS[1][0])return {ok:false,out:'',err:'ERROR: The system was unable to find the specified registry key or value.'}
   if(key===T.RUN_KEYS[2][0])return {ok:true,out:REG_HKLM_RUN,err:''}
   return {ok:false,out:'',err:'ERROR: Access is denied.'}
  }
  if(key===T.UNINSTALL_KEYS[0]&&args[4]==='DisplayName')return {ok:true,out:REG_UNINSTALL,err:''}
  return {ok:false,out:'',err:''}
 }
}
test('Windows: Run/RunOnce, папка Startup, Temp и кеши LOCALAPPDATA, Get-Process',async()=>{
 const calls=[]
 const roots={launch:[],apps:[],startupDir:J('W','Startup'),caches:[{dir:J('W','Local','Temp'),kind:'temp',mode:'single',name:'Временные файлы'},{dir:J('W','Local','Missing'),kind:'log',mode:'single',name:'Нет такого'},{dir:J('W','Local'),kind:'cache',mode:'apps'}],disk:F}
 const m=sys.create({demo:false,platform:'win32',home:J('home'),reveal:async()=>{},openSettings:async()=>{},run:winRun(calls)},{roots,os:fakeOs(),fs:fakeFs(),sampleMs:1})
 const r=(await finish(m,(await m.scan()).job)).result
 a.deepEqual(r.perf.top[0],{name:'chrome',cpu:0.375,mem:2000,count:2})
 a.deepEqual(r.startup.map(x=>[x.name,x.kind,x.scope,x.program,x.enabled]),[
  ['Helper','run','user','rundll32.exe',null],['My App','run','user','app.exe',null],['Notes','startup','user','Notes.lnk',true],['OneDrive','run','user','OneDrive.exe',null],
  ['SecurityHealth','run','system','SecurityHealthSystray.exe',null]])
 a.equal(r.startup.find(x=>x.name==='Notes').ref.length>0,true)
 a.equal(r.startup.find(x=>x.name==='OneDrive').ref,null)
 a.deepEqual(r.denied.map(x=>[x.area,x.name,x.reason]),[['startup','HKLM RunOnce','access']])
 const c=Object.fromEntries(r.caches.map(x=>[x.name,x]))
 a.deepEqual(Object.keys(c).sort(),['Discord · Cache','GoneVendor · App · GPUCache','Временные файлы'].sort())
 a.equal(c['Discord · Cache'].orphan,false);a.equal(c['GoneVendor · App · GPUCache'].orphan,true);a.equal(c['Временные файлы'].bytes,7)
 noPaths(r)
 for(const x of calls){
  a.ok([T.COMMANDS.reg,T.COMMANDS.powershell].includes(x.file))
  if(x.file===T.COMMANDS.powershell)a.deepEqual(x.args,[...T.POWERSHELL_ARGS])
  else a.ok(x.args[0]==='query'&&(T.RUN_KEYS.some(k=>k[0]===x.args[1])&&x.args.length===2||T.UNINSTALL_KEYS.includes(x.args[1])&&x.args[2]==='/s'&&x.args[3]==='/v'&&T.UNINSTALL_VALUES.includes(x.args[4])))
 }
 a.ok(T.PS_TOP.includes('ProcessName')&&!/CommandLine|Path|MainModule/.test(T.PS_TOP))
})
test('Windows: пустой вывод reg и PowerShell',async()=>{
 const run=async file=>file===T.COMMANDS.powershell?{ok:true,out:'',err:''}:{ok:true,out:'',err:''}
 const roots={launch:[],apps:[],startupDir:J('W','NoStartup'),caches:[],disk:F}
 const m=sys.create({demo:false,platform:'win32',home:J('home'),run},{roots,os:fakeOs(),fs:fakeFs(),sampleMs:1})
 const r=(await finish(m,(await m.scan()).job)).result
 a.equal(r.perf.top,null);a.deepEqual(r.startup,[]);a.deepEqual(r.caches,[])
})

// ---------- демо ----------
test('демо детерминировано, без fs и run',async()=>{
 const trap=new Proxy({},{get(){throw Error('fs in demo')}})
 const make=platform=>sys.create({demo:true,platform,home:'/nowhere',run:()=>{throw Error('run in demo')},reveal:()=>{throw Error('reveal in demo')},openSettings:()=>{throw Error('settings in demo')}},{fs:trap,os:trap})
 for(const platform of ['darwin','win32']){
  const x=make(platform),y=make(platform)
  const rx=(await finish(x,(await x.scan()).job)).result,ry=(await finish(y,(await y.scan()).job)).result
  a.deepEqual(rx,ry)
  a.ok(rx.startup.length&&rx.caches.length&&rx.perf.top.length)
  noPaths(rx)
  const sx=[await x.sample(),await x.sample(),await x.sample()],sy=[await y.sample(),await y.sample(),await y.sample()]
  a.deepEqual(sx,sy)
  const locked=rx.caches.find(c=>c.locked),free=rx.caches.find(c=>!c.locked)
  const p=await x.plan({refs:[free.ref,...(locked?[locked.ref]:[]),'zzz']})
  a.deepEqual(p,{bytes:free.bytes,files:free.files,items:1})
  await a.rejects(x.reveal({ref:free.ref}),/demo/)
  await a.rejects(x.settings({key:'login'}),/demo/)
 }
})

// ---------- контракт ----------
test("неверный payload → Error('bad')",async()=>{
 const {m}=macModule()
 const {job}=await m.scan()
 const cases=[
  ()=>m.scan({x:1}),()=>m.scan('x'),()=>m.scan([]),()=>m.sample({a:1}),
  ()=>m.status(),()=>m.status({}),()=>m.status({job:1}),()=>m.status({job:'../x'}),()=>m.status({job:'nope'}),()=>m.status({job,extra:1}),
  ()=>m.cancel(null),()=>m.cancel({job:''}),
  ()=>m.plan(),()=>m.plan({refs:'x'}),()=>m.plan({refs:[1]}),()=>m.plan({refs:['']}),()=>m.plan({refs:Array(2001).fill('a')}),()=>m.plan({refs:[],x:1}),
  ()=>m.reveal({}),()=>m.reveal({ref:5}),()=>m.reveal({ref:'x'.repeat(65)}),
  ()=>m.settings({}),()=>m.settings({key:'fw'}),()=>m.settings({key:'login',x:1})
 ]
 for(const f of cases)await a.rejects(f,/^Error: bad$/)
 await finish(m,job)
 a.throws(()=>sys.create(null),/bad/)
 a.throws(()=>sys.create({platform:'linux'}),/platform/)
})

test('модуль грузится без electron; в исходниках нет запуска процессов, записи и удаления',()=>{
 a.equal(sys.id,'system');a.equal(typeof sys.create,'function')
 a.ok(!Object.keys(require.cache).some(k=>/[\\/]electron[\\/]/.test(k)))
 const src=fs.readFileSync(path.join(__dirname,'..','system.cjs'),'utf8')
 a.ok(!/require\(['"](electron|child_process|node:child_process|node:net|node:http|node:https|net|http|https)['"]\)/.test(src))
 a.ok(!/child_process|execFile|spawn\(/.test(src))
 a.ok(!/\b(unlink|rmdir|rm|rename|writeFile|appendFile|mkdir|copyFile|truncate|chmod|chown|symlink|utimes)\s*\(/.test(src))
 a.ok(!/fetch\(|XMLHttpRequest/.test(src))
})

// Комментарии не считаются кодом: слово «innerHTML» в пояснении не нарушение, а вызов — нарушение.
function stripComments(s){return s.replace(/\/\*[\s\S]*?\*\//g,'').replace(/(^|[^:\\'"`\w])\/\/.*$/gm,'$1')}
function uiBanned(src){
 const s=stripComments(src),re=/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function|setAttribute\(['"]style|\.style\.|document\.write/g
 return [...s.matchAll(re)].map(m=>m[0])
}
test('UI: проверка запретов игнорирует комментарии, но ловит опасный код',()=>{
 a.deepEqual(uiBanned('// без innerHTML, eval( и атрибутов style\n/* el.innerHTML=1; new Function */\nconst x=1'),[])
 a.deepEqual(uiBanned('/* без innerHTML */ const x=1 // eval(1)'),[])
 for(const bad of ['el.innerHTML=x','el.outerHTML=x','el.insertAdjacentHTML("a","b")','eval("1")','new Function("1")','el.setAttribute("style","a")','el.style.width="1px"','document.write("x")','/* c */ el.innerHTML=x','el.innerHTML=x // c','const u="http://a";el.innerHTML=u'])
  a.ok(uiBanned(bad).length>0,'не отвергнуто: '+bad)
})
test('UI: регистрация через LSModules, без innerHTML, eval и атрибутов style',()=>{
 const ui=fs.readFileSync(path.join(__dirname,'..','system-ui.js'),'utf8'),css=fs.readFileSync(path.join(__dirname,'..','system.css'),'utf8')
 a.deepEqual(uiBanned(ui),[])
 a.ok(/window\.LSModules=window\.LSModules\|\|\[\]/.test(ui))
 const window={},document={}
 new Function('window','document',ui)(window,document)
 const d=window.LSModules[0]
 a.equal(d.id,'system');a.equal(d.section,'speed');a.equal(d.scene,'system')
 for(const k of ['title','order','icon','tone','deep','description','features','tools','smart','mount'])a.ok(d[k]!==undefined,k)
 // Все селекторы CSS — с префиксом sy- (общие классы оболочки только в составе).
 for(const sel of css.replace(/\/\*[\s\S]*?\*\//g,'').replace(/@media[^{]*\{/g,'').split('}').map(x=>x.split('{')[0].trim()).filter(Boolean))
  for(const part of sel.split(','))a.match(part.trim(),/^\.sy-/,part)
})
