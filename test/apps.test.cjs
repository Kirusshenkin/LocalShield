'use strict'
// node --test test/apps.test.cjs — только синтетика в test/.tmp-apps, реальные Applications и реестр не читаются.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const apps=require('../apps.cjs')

const TMP=path.join(__dirname,'.tmp-apps'),BASE=path.join(TMP,'run-'+process.pid)
const MAC=path.join(BASE,'mac'),MACAPPS=path.join(MAC,'Applications'),MACHOME=path.join(MAC,'home'),OUT=path.join(BASE,'outside')
const WIN=path.join(BASE,'win'),PF=path.join(WIN,'pf'),WINHOME=path.join(WIN,'home'),ELSE=path.join(WIN,'elsewhere')
let links=false

function w(file,data){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,data)}
const plist=o=>JSON.stringify(o)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
function tryLink(target,link){try{fs.mkdirSync(path.dirname(link),{recursive:true});fs.symlinkSync(target,link,'dir');return true}catch{return false}}

before(()=>{
 fs.rmSync(BASE,{recursive:true,force:true})
 // --- macOS ---
 const foo=path.join(MACAPPS,'Foo.app','Contents')
 w(path.join(foo,'Info.plist'),plist({CFBundleIdentifier:'com.foo.app',CFBundleShortVersionString:'2.1',CFBundleVersion:'210',CFBundleName:'Foo',CFBundleExecutable:'Foo',NSHumanReadableCopyright:'© 2024 Foo Inc. All rights reserved.'}))
 const mach=Buffer.alloc(32);mach.writeUInt32LE(0xfeedfacf,0);mach.writeUInt32LE(0x0100000c,4)
 w(path.join(foo,'MacOS','Foo'),mach)
 w(path.join(foo,'Resources','data.bin'),Buffer.alloc(1000))
 w(path.join(foo,'_MASReceipt','receipt'),Buffer.alloc(10))
 w(path.join(MACAPPS,'Utilities','Бар.app','Contents','Info.plist'),plist({CFBundleIdentifier:'ru.bar.app',CFBundleShortVersionString:'',CFBundleName:'Бар',NSHumanReadableCopyright:''}))
 w(path.join(MACAPPS,'Broken.app','Contents','Info.plist'),'<?xml broken')
 w(path.join(MACAPPS,'Calc.app','Contents','Info.plist'),plist({CFBundleIdentifier:'com.apple.calc',CFBundleShortVersionString:'10.0'}))
 w(path.join(MACAPPS,'Firefox.app','Contents','Info.plist'),plist({CFBundleIdentifier:'org.mozilla.firefox',CFBundleShortVersionString:'1.0'}))
 w(path.join(MACAPPS,'Deep','Deeper','Hidden.app','Contents','Info.plist'),plist({CFBundleIdentifier:'x.hidden'}))
 w(path.join(MACAPPS,'notes.txt'),'x')
 w(path.join(MACHOME,'Applications','Baz.app','Contents','Info.plist'),plist({CFBundleIdentifier:'com.apple.baz',CFBundleShortVersionString:'1'}))
 w(path.join(OUT,'secret.txt'),Buffer.alloc(7777))
 const L=path.join(MACHOME,'Library')
 w(path.join(L,'Application Support','com.foo.app','a.txt'),Buffer.alloc(100))
 w(path.join(L,'Application Support','Foo','b.txt'),Buffer.alloc(200))
 w(path.join(L,'Application Support','Foo Helper','c.txt'),Buffer.alloc(1))
 w(path.join(L,'Application Support','com.foo.app.helper','d.txt'),Buffer.alloc(1))
 w(path.join(L,'Application Support','Firefox','profile.txt'),Buffer.alloc(9))
 w(path.join(L,'Caches','com.foo.app','x'),Buffer.alloc(500))
 w(path.join(L,'Caches','foo','y'),Buffer.alloc(3))
 w(path.join(L,'Preferences','com.foo.app.plist'),Buffer.alloc(10))
 w(path.join(L,'Preferences','com.foo.app.helper.plist'),Buffer.alloc(10))
 w(path.join(L,'Containers','com.foo.app','Data','y'),Buffer.alloc(300))
 w(path.join(L,'Saved Application State','com.foo.app.savedState','z'),Buffer.alloc(20))
 fs.mkdirSync(path.join(L,'Logs'),{recursive:true})
 links=tryLink(OUT,path.join(MACAPPS,'Link.app'))&&tryLink(OUT,path.join(L,'Logs','Foo'))&&tryLink(OUT,path.join(foo,'Resources','escape'))
 // --- Windows ---
 w(path.join(PF,'Tool','app.exe'),Buffer.alloc(2048))
 w(path.join(PF,'Tool','lib','x.dll'),Buffer.alloc(1024))
 w(path.join(ELSE,'e.exe'),Buffer.alloc(99))
 w(path.join(WINHOME,'AppData','Roaming','Инструмент Про','s.json'),Buffer.alloc(50))
 w(path.join(WINHOME,'AppData','Roaming','Инструмент','n.json'),Buffer.alloc(1))
 w(path.join(WINHOME,'AppData','Local','ООО Ромашка','Инструмент Про','c.bin'),Buffer.alloc(70))
 w(path.join(WINHOME,'AppData','Local','ООО Ромашка','Другое','o.bin'),Buffer.alloc(1))
 w(path.join(WINHOME,'AppData','Local','Tool','t'),Buffer.alloc(5))
})
after(()=>{
 fs.rmSync(BASE,{recursive:true,force:true})
 try{fs.rmdirSync(TMP)}catch{}
})

// подставной plutil: читает JSON-«plist» фикстуры, на -extract отвечает ошибкой
function macRun(calls,gate){
 return async(file,args,opts)=>{
  calls.push(args[args.length-1])
  assert.equal(file,'/usr/bin/plutil')
  assert.ok(opts&&opts.timeout>0)
  const f=args[args.length-1]
  if(gate)await gate(f)
  if(args[0]==='-convert'){
   assert.deepEqual(args.slice(0,4),['-convert','json','-o','-'])
   try{const t=fs.readFileSync(f,'utf8');JSON.parse(t);return {ok:true,out:t,err:''}}catch{return {ok:false,out:'',err:'invalid'}}
  }
  return {ok:false,out:'',err:'No value at that key path'}
 }
}
function macModule(extra={}){
 const calls=[],revealed=[]
 const m=apps.create({demo:false,platform:'darwin',home:MACHOME,run:macRun(calls,extra.gate),reveal:p=>{revealed.push(p)},pickFolder:async()=>null,openSettings:async()=>{}},{macRoots:[MACAPPS,path.join(MACHOME,'Applications')]})
 return {m,calls,revealed}
}
async function finish(m,job){
 for(let i=0;i<4000;i++){const s=await m.status({job});if(s.state!=='running')return s;await sleep(3)}
 throw Error('timeout')
}
const noPaths=(obj,...roots)=>{const j=JSON.stringify(obj);for(const r of roots)assert.ok(!j.includes(r),'путь утёк: '+r);assert.ok(!/"\/(Users|Applications|private|tmp)\b|[A-Za-z]:\\\\/.test(j),'абсолютный путь в JSON')}

// ---------- разбор ----------
test('parsePlist: поля, кириллица, пустые значения, битый ввод',()=>{
 assert.deepEqual(apps.parsePlist(plist({CFBundleIdentifier:'ru.x',CFBundleShortVersionString:' 1.2 ',CFBundleName:'Заметки',CFBundleVersion:''})),{id:'ru.x',version:'1.2',build:null,bundleName:'Заметки',display:null,exec:null,copyright:null})
 assert.equal(apps.parsePlist('<?xml'),null)
 assert.equal(apps.parsePlist('[1,2]'),null)
 assert.equal(apps.parsePlist('null'),null)
 assert.equal(apps.parsePlist(plist({CFBundleIdentifier:42})).id,null)
})
test('vendorOf чистит копирайт',()=>{
 assert.equal(apps.vendorOf('© 2024 Foo Inc. All rights reserved.'),'Foo Inc')
 assert.equal(apps.vendorOf('Copyright 2010–2024 ООО «Ромашка». Все права защищены.'),'ООО «Ромашка»')
 assert.equal(apps.vendorOf(''),null)
 assert.equal(apps.vendorOf(null),null)
})
test('machArch: thin, fat, мусор',()=>{
 const thin=Buffer.alloc(16);thin.writeUInt32LE(0xfeedfacf,0);thin.writeUInt32LE(0x01000007,4)
 assert.equal(apps.machArch(thin),'x86_64')
 const fat=Buffer.alloc(64);fat.writeUInt32BE(0xcafebabe,0);fat.writeUInt32BE(2,4);fat.writeUInt32BE(0x01000007,8);fat.writeUInt32BE(0x0100000c,28)
 assert.equal(apps.machArch(fat),'universal')
 const java=Buffer.alloc(16);java.writeUInt32BE(0xcafebabe,0);java.writeUInt32BE(52,4)
 assert.equal(apps.machArch(java),null)
 assert.equal(apps.machArch(Buffer.from('#!/bin/sh\n')),null)
 assert.equal(apps.machArch(Buffer.alloc(2)),null)
})

const U='HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
const W='HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
const v=(n,t,d)=>'    '+n+'    '+t+(d===undefined?'':'    '+d)
function regHKLM(){return ['',
 U+'\\Tool',v('DisplayName','REG_SZ','Инструмент Про'),v('DisplayVersion','REG_SZ','3.4.5'),v('Publisher','REG_SZ','ООО Ромашка'),v('InstallLocation','REG_SZ','"'+path.join(PF,'Tool')+'\\"'),v('InstallDate','REG_SZ','20230115'),'',
 U+'\\Tool\\Sub',v('DisplayName','REG_SZ','Вложенный'),'',
 U+'\\Big',v('DisplayName','REG_SZ','Big App'),v('DisplayVersion','REG_SZ',''),v('Publisher','REG_SZ'),v('EstimatedSize','REG_DWORD','0x2800'),v('InstallLocation','REG_SZ',path.join(PF,'Big')),'',
 U+'\\Driver',v('DisplayName','REG_SZ','Hidden Driver'),v('SystemComponent','REG_DWORD','0x1'),'',
 U+'\\KB123',v('DisplayName','REG_SZ','Обновление KB123'),v('ParentKeyName','REG_SZ','Big'),'',
 U+'\\NoName',v('DisplayVersion','REG_SZ','1.0'),'',
 U+'\\Elsewhere',v('DisplayName','REG_SZ','Elsewhere'),v('InstallLocation','REG_SZ',ELSE),v('InstallDate','REG_SZ','2019-01-01'),'',
 U+'\\{11111111-2222-3333-4444-555555555555}',v('DisplayName','REG_SZ','Guid App'),v('SystemComponent','REG_DWORD','0x0'),v('InstallLocation','REG_EXPAND_SZ','%ProgramFiles%\\Guid'),'',
 'ERROR: junk line','End of search: 8 match(es).',''].join('\r\n')}
function regWOW(){return ['',
 W+'\\Big',v('DisplayName','REG_SZ','Big App'),v('EstimatedSize','REG_DWORD','0x1'),'',
 W+'\\Old32',v('DisplayName','REG_SZ','Старое 32'),v('DisplayVersion','REG_SZ','0.9'),v('EstimatedSize','REG_DWORD','0xZZ'),v('InstallDate','REG_SZ','20200230'),''].join('\r\n')}

test('parseReg / regEntries: кириллица, пустые поля, SystemComponent, обновления, вложенные ключи, мусор',()=>{
 const list=apps.regEntries(regHKLM(),'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','64')
 assert.deepEqual(list.map(x=>x.name),['Инструмент Про','Big App','Elsewhere','Guid App'])
 const [tool,big,els,guid]=list
 assert.equal(tool.vendor,'ООО Ромашка');assert.equal(tool.version,'3.4.5');assert.equal(tool.location,path.join(PF,'Tool'));assert.equal(tool.mtime,Date.UTC(2023,0,15));assert.equal(tool.bytes,null);assert.equal(tool.arch,'64')
 assert.equal(big.version,null);assert.equal(big.vendor,null);assert.equal(big.bytes,0x2800*1024)
 assert.equal(els.mtime,null)
 assert.equal(guid.location,null,'%переменные% не раскрываются')
 assert.deepEqual(apps.parseReg(null),[])
 assert.deepEqual(apps.parseReg('\u0000\u00ff garbage\r\n    x'),[])
 assert.deepEqual(apps.regEntries('ERROR: Access is denied.','HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','64'),[])
 const wow=apps.regEntries(regWOW(),'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','32')
 assert.equal(wow[1].bytes,null);assert.equal(wow[1].mtime,null);assert.equal(wow[1].arch,'32')
})

// ---------- macOS ----------
test('macOS: список, источник, версии, размеры, без абсолютных путей',async()=>{
 const {m,calls}=macModule()
 const {job}=await m.scan()
 const s=await finish(m,job)
 assert.equal(s.state,'done');assert.equal(s.progress,1)
 const r=s.result,by=Object.fromEntries(r.apps.map(a=>[a.name,a]))
 assert.deepEqual(Object.keys(by).sort(),['Baz','Broken','Calc','Firefox','Foo','Бар'].sort())
 assert.ok(!('Hidden' in by)&&!('Link' in by),'вторая вложенность и симлинки не раскрываются')
 const foo=by.Foo
 assert.equal(foo.source,'appstore');assert.equal(foo.version,'2.1');assert.equal(foo.build,'210');assert.equal(foo.id,'com.foo.app');assert.equal(foo.vendor,'Foo Inc');assert.equal(foo.arch,'arm64')
 const plistSize=fs.statSync(path.join(MACAPPS,'Foo.app','Contents','Info.plist')).size
 assert.equal(foo.bytes,plistSize+32+1000+10,'симлинк внутри пакета не считается')
 assert.equal(by['Бар'].version,null);assert.equal(by['Бар'].source,'user')
 assert.equal(by.Broken.version,null);assert.equal(by.Broken.id,null)
 assert.equal(by.Calc.source,'system');assert.equal(by.Baz.source,'user')
 assert.equal(r.total.count,6);assert.equal(r.total.bytes,r.apps.reduce((t,a)=>t+a.bytes,0))
 assert.ok(r.apps.every(a=>typeof a.ref==='string'&&a.ref.length>8))
 assert.ok(calls.length&&calls.every(f=>f.startsWith(BASE)),'plutil вызывался только для фикстур')
 noPaths(s,BASE,MAC,__dirname)
})

test('частичный result: список раньше размеров, bytes=null пока считается',async()=>{
 let release
 const wait=new Promise(r=>{release=r})
 const {m}=macModule({gate:f=>f.includes('Foo.app')?null:wait})
 const {job}=await m.scan()
 let s
 // Контракт PLAN.md §3 и test/qa.test.cjs: result только у завершённого задания; промежуточный перечень — в partial.
 for(let i=0;i<500;i++){s=await m.status({job});if(s.partial.apps.length)break;await sleep(2)}
 assert.equal(s.state,'running');assert.equal(s.phase,'list')
 assert.equal(s.result,undefined)
 assert.ok(s.progress>=0&&s.progress<1)
 assert.deepEqual(s.partial.apps.map(a=>a.name),['Foo'])
 assert.equal(s.partial.apps[0].bytes,null)
 release()
 s=await finish(m,job)
 assert.equal(s.state,'done');assert.equal(s.partial,undefined)
 assert.ok(s.result.apps.every(a=>typeof a.bytes==='number'))
})

test('отмена между пачками',async()=>{
 let release
 const wait=new Promise(r=>{release=r})
 const {m}=macModule({gate:()=>wait})
 const {job}=await m.scan()
 assert.deepEqual(await m.cancel({job}),{ok:true})
 release()
 const s=await finish(m,job)
 assert.equal(s.state,'cancelled')
})

test('details: только точные совпадения, личные данные не раскрываются',async()=>{
 const {m}=macModule()
 const {job}=await m.scan(),r=(await finish(m,job)).result
 const foo=r.apps.find(a=>a.name==='Foo')
 const d=await m.details({ref:foo.ref})
 const labels=d.related.map(x=>x.label).sort()
 assert.deepEqual(labels,['Application Support › Foo','Application Support › com.foo.app','Caches › com.foo.app','Containers › com.foo.app','Preferences › com.foo.app.plist','Saved Application State › com.foo.app.savedState','Пакет приложения'].sort())
 const k=Object.fromEntries(d.related.map(x=>[x.label,x]))
 assert.equal(k['Caches › com.foo.app'].kind,'cache');assert.equal(k['Caches › com.foo.app'].bytes,500)
 assert.equal(k['Preferences › com.foo.app.plist'].kind,'prefs');assert.equal(k['Preferences › com.foo.app.plist'].bytes,10)
 assert.equal(k['Containers › com.foo.app'].kind,'container');assert.equal(k['Saved Application State › com.foo.app.savedState'].kind,'state')
 assert.equal(k['Application Support › Foo'].files,1)
 assert.equal(d.bytes,foo.bytes+100+200+500+10+300+20)
 noPaths(d,BASE)
 const ff=r.apps.find(a=>a.name==='Firefox')
 const fd=await m.details({ref:ff.ref})
 const prof=fd.related.find(x=>x.label==='Application Support › Firefox')
 assert.ok(prof&&prof.private&&prof.ref===null&&prof.bytes===null)
})

test('reveal: свои ref проходят, чужие и устаревшие отклонены',async()=>{
 const {m,revealed}=macModule()
 const {job}=await m.scan(),r=(await finish(m,job)).result
 const foo=r.apps.find(a=>a.name==='Foo')
 assert.deepEqual(await m.reveal({ref:foo.ref}),{ok:true})
 const d=await m.details({ref:foo.ref})
 await m.reveal({ref:d.related.find(x=>x.kind==='cache').ref})
 assert.equal(revealed.length,2)
 const real=fs.realpathSync.native(BASE)
 assert.ok(revealed.every(p=>p.startsWith(real)))
 await assert.rejects(m.reveal({ref:'AAAAAAAAAAAAAAAA'}),/bad/)
 await assert.rejects(m.reveal({ref:'../../etc/passwd'}),/bad/)
 await assert.rejects(m.reveal({ref:foo.ref,x:1}),/bad/)
 await assert.rejects(m.details({ref:d.related.find(x=>x.kind==='cache').ref}),/bad/,'details только для приложения')
 // подмена пакета симлинком наружу
 if(links){
  const bar=r.apps.find(a=>a.name==='Бар'),dir=path.join(MACAPPS,'Utilities','Бар.app'),keep=path.join(BASE,'bar-keep')
  fs.renameSync(dir,keep)
  try{
   if(tryLink(OUT,dir))await assert.rejects(m.reveal({ref:bar.ref}),/bad/)
  }finally{
   try{fs.unlinkSync(dir)}catch{}
   fs.renameSync(keep,dir)
  }
 }
 // новый scan обнуляет ref
 const j2=(await m.scan()).job
 await finish(m,j2)
 await assert.rejects(m.reveal({ref:foo.ref}),/bad/)
 await assert.rejects(m.details({ref:foo.ref}),/bad/)
 assert.equal(revealed.length,2)
})

// ---------- Windows ----------
function winModule(){
 const calls=[],revealed=[]
 const out={'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall':{ok:true,out:regHKLM(),err:''},
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall':{ok:true,out:regWOW(),err:''},
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall':{ok:false,out:'',err:'ERROR: The system was unable to find the specified registry key or value.'}}
 const m=apps.create({demo:false,platform:'win32',home:WINHOME,run:async(file,args)=>{
  calls.push(args)
  assert.ok(/reg\.exe$/i.test(file)&&path.win32.isAbsolute(file))
  assert.equal(args[0],'query');assert.equal(args[2],'/s');assert.equal(args.length,3)
  return out[args[1]]
 },reveal:p=>{revealed.push(p)}},{winRoots:[PF]})
 return {m,calls,revealed}
}
test('Windows: Uninstall из HKLM, WOW6432Node и HKCU, размеры, details в AppData',async()=>{
 const {m,calls,revealed}=winModule()
 const {job}=await m.scan()
 const s=await finish(m,job)
 assert.equal(s.state,'done')
 assert.equal(calls.length,3)
 const by=Object.fromEntries(s.result.apps.map(a=>[a.name,a]))
 assert.deepEqual(Object.keys(by).sort(),['Big App','Elsewhere','Guid App','Инструмент Про','Старое 32'].sort())
 assert.equal(by['Big App'].arch,'64','дубль из 32-битной ветки отброшен')
 assert.equal(by['Big App'].bytes,0x2800*1024)
 assert.equal(by['Инструмент Про'].bytes,3072);assert.equal(by['Инструмент Про'].source,'registry');assert.equal(by['Инструмент Про'].locatable,true)
 assert.equal(by.Elsewhere.bytes,null,'вне разрешённых корней не обходится');assert.equal(by.Elsewhere.locatable,false)
 assert.equal(by['Старое 32'].arch,'32')
 noPaths(s,BASE)
 const d=await m.details({ref:by['Инструмент Про'].ref})
 assert.deepEqual(d.related.map(x=>x.label).sort(),['AppData\\Local › Tool','AppData\\Local › ООО Ромашка › Инструмент Про','AppData\\Roaming › Инструмент Про','Папка установки'].sort())
 assert.equal(d.bytes,3072+50+70+5)
 noPaths(d,BASE)
 await m.reveal({ref:by['Инструмент Про'].ref})
 assert.equal(revealed.length,1)
 await assert.rejects(m.reveal({ref:by.Elsewhere.ref}),/bad/)
})

// ---------- демо и контракт ----------
function demoModule(platform){
 return apps.create({demo:true,platform,home:'/nonexistent',run:()=>{throw Error('run в демо')},reveal:()=>{throw Error('reveal в демо')}})
}
async function demoTrace(platform){
 const m=demoModule(platform),{job}=await m.scan(),trace=[]
 for(let i=0;i<5;i++)trace.push(await m.status({job}))
 trace.push(await m.details({ref:trace[4].result.apps[0].ref}))
 return {m,trace}
}
test('демо детерминировано и не трогает fs/run',async()=>{
 for(const p of ['darwin','win32']){
  const a=await demoTrace(p),b=await demoTrace(p)
  assert.deepEqual(a.trace,b.trace)
  assert.equal(a.trace[0].state,'running');assert.equal(a.trace[0].phase,'list');assert.ok(a.trace[0].partial.apps.every(x=>x.bytes===null))
  assert.equal(a.trace[0].result,undefined);assert.equal(a.trace[1].result,undefined)
  assert.equal(a.trace[1].phase,'size');assert.ok(a.trace[1].partial.apps.some(x=>x.bytes===null))
  assert.equal(a.trace[4].state,'done')
  await assert.rejects(a.m.reveal({ref:'demo-1'}))
  noPaths(a.trace)
 }
})

test("неверный payload → Error('bad')",async()=>{
 const m=demoModule('darwin')
 for(const fn of [()=>m.scan(5),()=>m.scan({x:1}),()=>m.scan('x'),()=>m.status(),()=>m.status({}),()=>m.status({job:'nope'}),()=>m.status({job:1}),()=>m.status([]),()=>m.cancel({job:null}),()=>m.details({ref:'demo-99'}),()=>m.details({ref:'a/b'}),()=>m.reveal(null),()=>m.details({ref:'demo-1',extra:true})])
  await assert.rejects(fn(),e=>e.message==='bad')
 assert.ok((await m.scan({})).job)
})

test('модуль грузится без electron, без child_process и удаляющих вызовов',()=>{
 assert.equal(apps.id,'apps');assert.equal(typeof apps.create,'function')
 assert.ok(!Object.keys(require.cache).some(k=>/[\\/]electron[\\/]/.test(k)))
 const src=fs.readFileSync(path.join(__dirname,'..','apps.cjs'),'utf8')
 assert.ok(!/require\(['"](electron|child_process|node:child_process|https?|node:https?|node:net|net)['"]\)/.test(src))
 assert.ok(!/\b(unlink|rmdir|rm|rename|writeFile|appendFile|mkdir|copyFile|truncate|chmod)\s*\(/.test(src))
 const ui=fs.readFileSync(path.join(__dirname,'..','apps-ui.js'),'utf8')
 assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|\beval\(|new Function|setAttribute\(['"]style|setInterval/.test(ui))
 const css=fs.readFileSync(path.join(__dirname,'..','apps.css'),'utf8')
 const classes=css.match(/\.[a-zA-Z][\w-]*/g)||[]
 assert.ok(classes.every(c=>c.startsWith('.ap-')),'только префикс ap-')
})

// ---------- UI ----------
function loadUI(){
 const window={}
 // фиксированное «сейчас», чтобы порог «старше 2 лет» не зависел от дня запуска
 class FixedDate extends Date{static now(){return Date.UTC(2026,11,30)}}
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','apps-ui.js'),'utf8'),{window,setTimeout,clearTimeout,Promise,Date:FixedDate})
 assert.equal(window.LSModules.length,1)
 return window.LSModules[0]
}
test('UI: описание модуля, сортировка, фильтр, smart',async()=>{
 const M=loadUI()
 for(const k of ['id','title','section','order','icon','scene','tone','deep','description','features','tools','smart','mount'])assert.ok(k in M,k)
 assert.equal(M.section,'apps');assert.equal(M.scene,'apps')
 const list=[{name:'яблоко',bytes:5,mtime:3,source:'user'},{name:'Ёж',bytes:null,mtime:null,source:'system'},{name:'App 10',bytes:50,mtime:1,source:'appstore'},{name:'App 9',bytes:50,mtime:2,source:'user',vendor:'Ромашка'}]
 const names=M.sortApps(list,'name').map(a=>a.name)
 assert.ok(names.indexOf('App 9')<names.indexOf('App 10'),'числовое сравнение')
 assert.ok(names.indexOf('Ёж')<names.indexOf('яблоко'),'кириллица без учёта регистра')
 assert.deepEqual(M.sortApps(list,'size').map(a=>a.name),['App 9','App 10','яблоко','Ёж'])
 assert.deepEqual(M.sortApps(list,'date').map(a=>a.name),['яблоко','App 9','App 10','Ёж'])
 assert.deepEqual(M.filterApps(list,'ромаш','all').map(a=>a.name),['App 9'])
 assert.deepEqual(M.filterApps(list,'','appstore').map(a=>a.name),['App 10'])
 const m=demoModule('darwin')
 const api={call:(k,p)=>m[k](p),bytes:n=>n+' Б',date:ms=>String(ms)}
 const s=await M.smart(api)
 assert.equal(s.level,'warn')
 assert.match(s.headline,/^8 приложений · \d+ Б$/)
 assert.match(s.detail,/Крупнейшие: Квант Офис/)
 assert.match(s.detail,/старше 2 лет\): 3 — /)
 assert.ok(!/Системный просмотр/.test(s.detail.split('Давно')[1]),'системные не считаются давними')
})

// минимальный DOM для mount
function fakeDoc(){
 const doc={}
 class N{
  constructor(tag){this.tagName=tag;this.children=[];this.parent=null;this._t='';this.className='';this.dataset={};this.style={};this.attrs={};this.hidden=false;const me=this
   this.classList={toggle(c,on){const s=new Set(me.className.split(' ').filter(Boolean));if(on===undefined?!s.has(c):on)s.add(c);else s.delete(c);me.className=[...s].join(' ')}}}
  append(...n){for(const x of n){x.parent=this;this.children.push(x)}}
  replaceChildren(...n){this.children=[];this.append(...n)}
  remove(){if(this.parent){this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null}}
  setAttribute(k,v){this.attrs[k]=v}
  set textContent(v){this._t=String(v);this.children=[]}
  get textContent(){return this._t+this.children.map(c=>c.textContent).join('')}
  get ownerDocument(){return doc}
 }
 doc.createElement=t=>new N(t)
 return doc
}
const find=(n,cls,out=[])=>{if((' '+n.className+' ').includes(' '+cls+' '))out.push(n);for(const c of n.children)find(c,cls,out);return out}
const text=nodes=>nodes.map(n=>n.textContent).join(' ')

test('UI: mount в демо — проверка, список, сведения без «Показать», очистка',async()=>{
 const M=loadUI(),m=demoModule('darwin'),doc=fakeDoc(),host=doc.createElement('section'),calls=[]
 let dock,detail=[],note=''
 const api={call:(k,p)=>{calls.push(k);return m[k](p)},icon:()=>doc.createElement('svg'),bytes:n=>n+' Б',date:ms=>new Date(ms).toISOString().slice(0,10),detail:(...n)=>{detail=n},dock:o=>{dock=o},note:t=>{note=t},go(){},platform:'darwin',demo:true}
 const cleanup=M.mount(host,api)
 assert.equal(dock.cta,'Проверить')
 await dock.run()
 assert.match(note,/^Готово: 8 приложений/)
 const rows=find(host,'ap-row')
 assert.equal(rows.length,8)
 assert.match(text(find(host,'ap-count')),/8 приложений/)
 rows[0].onclick()
 for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r))
 const all=text(detail)
 assert.match(all,/Занимает вместе с данными: \d+ Б/)
 assert.match(all,/Удаления нет/)
 assert.ok(!/Показать в Finder/.test(all),'в демо «Показать» скрыто')
 const sel=find(host,'ap-sort')[0];sel.value='size';sel.onchange()
 assert.match(find(host,'ap-row')[0].textContent,/^ККвант Офис/)
 const search=find(host,'ap-search')[0];search.value='fjord';search.oninput()
 assert.equal(find(host,'ap-row').length,1)
 cleanup()
 assert.equal(host.children.length,0)
 // уход со страницы во время проверки отменяет задание
 const host2=doc.createElement('section'),c2=M.mount(host2,api)
 const p=dock.run();c2();await p
 assert.ok(calls.includes('cancel'))
})
