'use strict'
// Стык главного процесса (host.cjs), мост в core.cjs и запасной эталон хеширования. Только синтетика:
// подставной execFile, вымышленный домашний каталог, фикстуры в test/.tmp-host (удаляются после прогона).
const {test,before,after}=require('node:test'),a=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const host=require('../host.cjs'),T=require('../system.cjs')._t
const TMP=path.join(__dirname,'.tmp-host'),HOME='/Users/demo'
const tick=()=>new Promise(r=>setImmediate(r))

before(()=>{fs.rmSync(TMP,{recursive:true,force:true});fs.mkdirSync(TMP,{recursive:true})})
after(()=>fs.rmSync(TMP,{recursive:true,force:true}))

// ---------- маршрутизатор ----------
test('маршрутизатор: только свои методы своих модулей',async()=>{
 const call=host.createRouter({aa:{async echo(p){return p===undefined?'none':p},value:5},'B!':{async x(){return 1}}})
 a.equal(await call('aa.echo'),'none')
 a.deepEqual(await call('aa.echo',{n:1,skip:undefined}),{n:1})
 for(const op of ['aa.constructor','aa.__proto__','aa.hasOwnProperty','aa.toString','aa.value','aa.','aa','.echo','aa.echo.x','zz.echo','B!.x','aa.ech o',5,null,undefined,{},'aa.'+'x'.repeat(100)])
  await a.rejects(call(op),/^Error: bad$/,String(op))
})
test('маршрутизатор: payload — только объект JSON ограниченного размера',async()=>{
 const call=host.createRouter({aa:{async echo(p){return p}}})
 for(const p of [[1],'x',5,true,{big:'x'.repeat(host.LIMITS.payload)}])await a.rejects(call('aa.echo',p),/^Error: bad$/)
 const loop={};loop.self=loop
 await a.rejects(call('aa.echo',loop),/^Error: bad$/)
 a.equal(await call('aa.echo',null),undefined)
 const got=await call('aa.echo',JSON.parse('{"__proto__":{"evil":1},"ok":2}'))
 a.equal(got.ok,2);a.equal({}.evil,undefined)
})
test('маршрутизатор: очередь на модуль, модули независимы, status и cancel не ждут',async()=>{
 const log=[];let release
 const gate=new Promise(r=>{release=r})
 const call=host.createRouter({
  aa:{async slow(){log.push('slow+');await gate;log.push('slow-');return 1},async next(){log.push('next');return 2},async status(){log.push('status');return {state:'running'}},async cancel(){log.push('cancel');return true}},
  bb:{async other(){log.push('other');return 3}}})
 const p1=call('aa.slow'),p2=call('aa.next')
 a.equal(await call('bb.other'),3)
 a.deepEqual(await call('aa.status',{job:'x'}),{state:'running'})
 a.equal(await call('aa.cancel',{job:'x'}),true)
 await tick()
 a.deepEqual(log,['slow+','other','status','cancel'])
 release()
 a.deepEqual(await Promise.all([p1,p2]),[1,2])
 a.deepEqual(log,['slow+','other','status','cancel','slow-','next'])
})
test('маршрутизатор: очередь ограничена, сбой одного вызова не ломает следующие',async()=>{
 let release
 const gate=new Promise(r=>{release=r})
 const call=host.createRouter({aa:{async slow(){await gate;return 1},async boom(){throw Error('bad')},async ok(){return 'ok'}}})
 const held=Array.from({length:host.LIMITS.queue},()=>call('aa.slow'))
 await a.rejects(call('aa.ok'),/^Error: busy$/)
 release()
 a.deepEqual(await Promise.all(held),held.map(()=>1))
 await a.rejects(call('aa.boom'),/^Error: bad$/)
 a.equal(await call('aa.ok'),'ok')
})
test('маршрутизатор: текст ошибки с путём не уходит в renderer',async()=>{
 const secret="ENOENT: no such file or directory, lstat '/Users/someone/private.txt'"
 const call=host.createRouter({aa:{async fsError(){throw Object.assign(Error(secret),{code:'ENOENT'})},async demo(){throw Error('demo')},async odd(){throw 'строка'},async long(){throw Error('x'.repeat(40))}}})
 await a.rejects(call('aa.fsError'),e=>e.message==='failed'&&!('code' in e))
 await a.rejects(call('aa.demo'),/^Error: demo$/)
 await a.rejects(call('aa.odd'),/^Error: failed$/)
 await a.rejects(call('aa.long'),/^Error: failed$/)
})

// ---------- белый список команд ----------
const mac={platform:'darwin',home:HOME},win={platform:'win32',home:'C:\\Users\\demo',systemRoot:'C:\\Windows'}
const INFO='/Applications/Foo.app/Contents/Info.plist'
test('белый список macOS: ps и plutil только с константными аргументами и путями внутри корней',()=>{
 a.equal(host.allowed(mac,T.COMMANDS.ps,[...T.PS_ARGS]),true)
 a.equal(host.allowed(mac,T.COMMANDS.ps,[...T.PS_ARGS,'-ww']),false)
 a.equal(host.allowed(mac,T.COMMANDS.ps,['-A','-o','command=']),false,'аргументы командной строки процессов не запрашиваются')
 const convert=p=>host.allowed(mac,T.COMMANDS.plutil,['-convert','json','-o','-',p])
 for(const p of [HOME+'/Library/LaunchAgents/com.x.agent.plist','/Library/LaunchAgents/a.plist','/Library/LaunchDaemons/b.plist',INFO,'/Applications/Utilities/Бар.app/Contents/Info.plist',HOME+'/Applications/Baz.APP/Contents/Info.plist'])a.equal(convert(p),true,p)
 for(const p of [HOME+'/Library/Preferences/com.x.plist',HOME+'/Library/LaunchAgents/../Preferences/x.plist','/Library/LaunchAgents/a.txt','/etc/passwd','Library/LaunchAgents/a.plist',HOME+'/Library/Mail/x.plist','/Applications/Foo.app/Contents/Other.plist','/Library/LaunchAgents/a\0.plist','/'+'x'.repeat(2000)+'.plist',5,null])a.equal(convert(p),false,String(p).slice(0,60))
 a.equal(host.allowed(mac,T.COMMANDS.plutil,['-convert','xml1','-o','-',INFO]),false)
 a.equal(host.allowed(mac,T.COMMANDS.plutil,['-convert','json','-o',HOME+'/out.json',INFO]),false,'запись в файл запрещена')
 a.equal(host.allowed(mac,T.COMMANDS.plutil,['-extract','CFBundleIdentifier','raw','-o','-',INFO]),true)
 a.equal(host.allowed(mac,T.COMMANDS.plutil,['-extract','NSAppleScriptEnabled','raw','-o','-',INFO]),false)
 a.equal(host.allowed(mac,T.COMMANDS.plutil,['-extract','CFBundleIdentifier','raw','-o','-',HOME+'/Library/LaunchAgents/a.plist']),false)
 a.equal(host.allowed(mac,T.COMMANDS.plutil,['-replace','CFBundleIdentifier','-string','x',INFO]),false)
 a.equal(host.allowed(mac,T.COMMANDS.plutil,['-remove','CFBundleIdentifier',INFO]),false)
 for(const file of ['/bin/sh','/bin/rm','/usr/bin/defaults','/usr/bin/osascript','ps','/bin/ps ',T.COMMANDS.reg,T.COMMANDS.powershell])a.equal(host.allowed(mac,file,[...T.PS_ARGS]),false,file)
 a.equal(host.allowed({platform:'darwin',home:'relative'},T.COMMANDS.ps,[...T.PS_ARGS]),false)
 a.equal(host.allowed({platform:'linux',home:HOME},T.COMMANDS.ps,[...T.PS_ARGS]),false)
 a.equal(host.allowed(mac,T.COMMANDS.ps,'-A'),false)
})
test('белый список Windows: reg query по известным разделам и один сценарий PowerShell',()=>{
 const reg='C:\\Windows\\System32\\reg.exe',ps='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
 a.equal(host.allowed(win,ps,[...T.POWERSHELL_ARGS]),true)
 a.equal(host.allowed(win,ps.toUpperCase(),[...T.POWERSHELL_ARGS]),true)
 a.equal(host.allowed(win,ps,['-NoProfile','-NonInteractive','-Command','Get-Process | Stop-Process']),false)
 a.equal(host.allowed(win,ps,[...T.POWERSHELL_ARGS,'-File','x.ps1']),false)
 for(const [key] of T.RUN_KEYS)a.equal(host.allowed(win,reg,['query',key]),true,key)
 for(const key of T.UNINSTALL_KEYS){
  a.equal(host.allowed(win,reg,['query',key,'/s']),true)
  a.equal(host.allowed(win,reg,['query',key.replace('Software','SOFTWARE'),'/s']),true)
  for(const v of T.UNINSTALL_VALUES)a.equal(host.allowed(win,reg,['query',key,'/s','/v',v]),true)
  a.equal(host.allowed(win,reg,['query',key,'/s','/v','UninstallString']),false)
 }
 const run=T.RUN_KEYS[0][0]
 a.equal(host.allowed(win,reg,['add',run,'/v','x','/d','y','/f']),false)
 a.equal(host.allowed(win,reg,['delete',run,'/f']),false)
 a.equal(host.allowed(win,reg,['query','HKLM\\SAM']),false)
 a.equal(host.allowed(win,reg,['query',run,'/s']),false)
 a.equal(host.allowed(win,reg,['query',run+'\\..\\..\\Policies']),false)
 a.equal(host.allowed(win,'C:\\Temp\\reg.exe',['query',run]),false)
 a.equal(host.allowed(win,'C:\\Windows\\System32\\cmd.exe',['/c','dir']),false)
 a.equal(host.allowed({...win,systemRoot:'D:\\WinNT'},'D:\\WinNT\\System32\\reg.exe',['query',run]),true)
 a.equal(host.allowed({...win,systemRoot:'D:\\WinNT'},reg,['query',run]),false)
})
test('команды модуля system проходят белый список без изменений',()=>{
 // Те же константы, что уходят в ctx.run из system.cjs и apps.cjs.
 a.equal(T.COMMANDS.ps,'/bin/ps');a.equal(T.COMMANDS.plutil,'/usr/bin/plutil')
 a.ok(T.PS_ARGS.includes('-c')&&!T.PS_ARGS.some(x=>/command|args/.test(x)))
 a.ok(!/Stop-Process|Remove-Item|Set-|Invoke-|CommandLine|MainModule/.test(T.PS_TOP))
})

// ---------- запуск утилит ----------
test('запуск: запрещённое не исполняется, не больше четырёх процессов сразу, тайм-аут в пределах',async()=>{
 const pending=[]
 let peak=0,live=0
 const run=host.createRunner({...mac,execFile(file,args,options,cb){live++;peak=Math.max(peak,live);pending.push({file,args,options,done(...x){live--;cb(...x)}})}})
 a.deepEqual(await run('/bin/rm',['-rf','/']),{ok:false,out:'',err:'denied'})
 a.deepEqual(await run(T.COMMANDS.ps,['-A','-o','command=']),{ok:false,out:'',err:'denied'})
 a.equal(pending.length,0)
 const timeouts=[5,1e9,undefined,'x',20000,5000,5000,5000,5000,5000]
 const all=timeouts.map(timeout=>run(T.COMMANDS.ps,[...T.PS_ARGS],timeout===undefined?undefined:{timeout}))
 a.equal(pending.length,host.LIMITS.processes)
 let served=0
 while(served<all.length){
  a.ok(pending.length>served,'очередь остановилась')
  const x=pending[served++]
  a.equal(x.options.windowsHide,true);a.equal(x.options.encoding,'utf8');a.ok(x.options.maxBuffer<=host.LIMITS.output)
  a.ok(x.options.timeout>=host.LIMITS.timeoutMin&&x.options.timeout<=host.LIMITS.timeoutMax)
  x.done(served%3===0?Error('exit 1'):null,'out'+served,'')
  await tick()
 }
 const results=await Promise.all(all)
 a.equal(peak,host.LIMITS.processes)
 a.deepEqual(pending.slice(0,5).map(x=>x.options.timeout),[1000,30000,5000,5000,20000])
 a.deepEqual(results.map(r=>r.ok),timeouts.map((_,i)=>(i+1)%3!==0))
 a.equal(results[0].out,'out1')
})
test('запуск: сбой execFile и нестроковый вывод не бросают исключений',async()=>{
 const thrower=host.createRunner({...mac,execFile(){throw Error('spawn EPERM')}})
 a.deepEqual(await thrower(T.COMMANDS.ps,[...T.PS_ARGS]),{ok:false,out:'',err:''})
 a.deepEqual(await thrower(T.COMMANDS.ps,[...T.PS_ARGS]),{ok:false,out:'',err:''},'место в очереди освобождено')
 const odd=host.createRunner({...mac,execFile(f,x,o,cb){cb(null,Buffer.from('x'),undefined)}})
 a.deepEqual(await odd(T.COMMANDS.ps,[...T.PS_ARGS]),{ok:true,out:'',err:''})
})

// ---------- модули через маршрутизатор, как их вызывает интерфейс ----------
function demoCtx(platform){
 const fail=name=>()=>{throw Error(name+' в демо')}
 return {demo:true,platform,home:HOME,pickFolder:fail('pickFolder'),reveal:fail('reveal'),openSettings:fail('openSettings'),run:fail('run')}
}
for(const platform of ['darwin','win32']){
 test('модули в демо через маршрутизатор ('+platform+'): scan → status → done, без путей, «Показать» отклонено',async()=>{
  const mods={}
  for(const id of ['storage','system','apps'])mods[id]=require('../'+id+'.cjs').create(demoCtx(platform))
  const call=host.createRouter(mods),out={}
  for(const id of Object.keys(mods)){
   const {job}=await call(id+'.scan',{})
   let s={state:'running'}
   for(let i=0;i<600&&s.state==='running';i++){await new Promise(r=>setTimeout(r,5));s=await call(id+'.status',{job});if(s.state==='running')a.equal(s.result,undefined,id+': result у running')}
   a.equal(s.state,'done',id);out[id]=s.result
   await a.rejects(call(id+'.reveal',{ref:'zzz'}))
   await a.rejects(call(id+'.scan',{extra:1}),/^Error: bad$/)
  }
  a.equal(host.pathLeak(out,HOME),false)
  a.deepEqual(await call('storage.volume'),{total:994662584320,free:312567234560,used:682095349760})
  a.equal(typeof (await call('system.sample',{})).cpu,'number')
  a.ok(Array.isArray((await call('apps.details',{ref:out.apps.apps[0].ref})).related))
  await a.rejects(call('system.settings',{key:'login'}),/^Error: demo$/)
  await a.rejects(call('storage.reveal',{ref:out.storage.tree.ref}),/^Error: demo$/)
 })
}
test('проверка утечки пути ловит домашний каталог и абсолютные пути',()=>{
 for(const v of [{p:'/Users/someone/x'},{p:'C:\\Users\\someone'},{a:[{rel:'/private/var/folders/x'}]},'нашёл в /Applications/Foo.app',{p:HOME+'/Documents'},{p:'\\\\server\\share'}])a.equal(host.pathLeak(v,HOME),true,JSON.stringify(v))
 for(const v of [{rel:'Документы/Отчёт.pdf',name:'a.txt'},{label:'AppData\\Roaming › Tool'},{name:'Library'},{text:'Finder/Проводник'},{id:'com.example.app',n:5}])a.equal(host.pathLeak(v,HOME),false,JSON.stringify(v))
 const loop={};loop.self=loop
 a.equal(host.pathLeak(loop,HOME),true,'непроверяемое считается утечкой')
})

// ---------- мост в core.cjs ----------
test('core.read сначала спрашивает нативное ядро и принимает только его три значения',async()=>{
 const bridge=require('../native-bridge.cjs'),core=require('../core.cjs'),real=bridge.readExtensions
 let asked=0
 try{
  for(const v of [true,false,'unset']){
   bridge.readExtensions=async()=>{asked++;return v}
   a.equal(await core.read(),v)
  }
  a.equal(asked,3)
  // Значение ядра участвует в защите записи: устаревшее состояние по-прежнему блокирует изменение.
  bridge.readExtensions=async()=>true
  await a.rejects(core.change(false,true,core.read,()=>a.fail('запись при устаревшем состоянии')),/stale/)
 }finally{bridge.readExtensions=real}
 a.equal(typeof core.readJs,'function')
 const src=fs.readFileSync(path.join(__dirname,'..','core.cjs'),'utf8')
 a.match(src,/v===null\?readJs\(\):v/,'при null остаётся прежнее чтение на JS')
})

// ---------- запасной эталон хеширования в мосте ----------
test('hashFile: потоковый SHA-256 начала и всего файла, перепроверка метаданных, отмена',async()=>{
 const {hashFile}=require('../native-bridge.cjs')
 const body=crypto.randomBytes(300000),file=path.join(TMP,'body.bin')
 fs.writeFileSync(file,body)
 const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),size=body.length
 let read=0
 a.equal(await hashFile(file,size,{size,chunk:4096,onRead:n=>{read+=n}}),sha(body))
 a.equal(read,size)
 a.equal(await hashFile(file,65536,{size}),sha(body.subarray(0,65536)))
 a.equal(await hashFile(file,size*10,{size}),sha(body),'не больше размера файла')
 a.equal(await hashFile(file,size,{size,mtime:Math.round(fs.statSync(file).mtimeMs)}),sha(body))
 a.equal(await hashFile(file,size,{size:size-1}),null,'размер изменился')
 a.equal(await hashFile(file,size,{size,mtime:1}),null,'время изменилось')
 let calls=0
 a.equal(await hashFile(file,size,{size,chunk:4096,halt:()=>++calls>3}),null,'отмена между порциями')
 for(const bad of ['body.bin','',null,5])a.equal(await hashFile(bad,10,{size:10}),null)
 a.equal(await hashFile(file,-1,{size}),null)
 a.equal(await hashFile(file,size,null),null)
 await a.rejects(hashFile(path.join(TMP,'missing.bin'),10,{size:10}),e=>e.code==='ENOENT')
 a.equal(await hashFile(TMP,10,{size:10}).catch(()=>null),null,'каталог не хешируется')
 const link=path.join(TMP,'link.bin')
 let linked=false
 try{fs.symlinkSync(file,link);linked=true}catch{}
 if(linked&&process.platform!=='win32')await a.rejects(hashFile(link,size,{size}),'ссылка не открывается')
 a.deepEqual(fs.readFileSync(file),body,'файл не изменён')
})
