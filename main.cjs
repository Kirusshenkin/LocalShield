const {app,BrowserWindow,ipcMain,session,dialog,shell}=require('electron'),path=require('node:path'),fs=require('node:fs/promises'),{execFile}=require('node:child_process'),core=require('./core.cjs'),host=require('./host.cjs')
const smoke=!app.isPackaged&&process.argv.includes('--smoke')
const demo=smoke||(!app.isPackaged&&process.argv.includes('--demo'))
app.setName('LocalShield')
app.commandLine.appendSwitch('disable-background-networking')
let w,report,busy=false,undo
const journal=path.join(app.getPath('userData'),'restore-v1.json'),home=app.getPath('home')
// Модули 0.5 (PLAN.md §3): общий ctx. Всё системное — здесь, сами модули electron и child_process не видят.
const ctx={
 demo,platform:process.platform,home,
 // Корень для «Хранилища» и нативного ядра задаёт только системный диалог; renderer путь не передаёт (RUST.md).
 downloads:app.getPath('downloads'),
 async confirmCopy(file,keep){
  if(demo||!w)return false
  const r=await dialog.showMessageBox(w,{type:'warning',message:'Переместить копию в корзину?',detail:'В корзину — '+file+'\n\nОстанется — '+keep+'\n\nДля синхронизируемой папки изменение может затронуть другие устройства.',buttons:['Отмена','В корзину'],defaultId:0,cancelId:0,noLink:true})
  return r.response===1
 },
 async trashCopy(file){
  if(demo)throw Error('demo')
  await shell.trashItem(file)
 },
 async pickFolder(){
  if(demo||!w)return null
  const r=await dialog.showOpenDialog(w,{title:'Папка для анализа',buttonLabel:'Выбрать',properties:['openDirectory']})
  return r.canceled||!r.filePaths[0]?null:r.filePaths[0]
 },
 // Путь уже проверен модулем: realpath внутри разрешённых корней. Файл только показывается, не запускается.
 async reveal(file){
  if(demo||typeof file!=='string'||!path.isAbsolute(file))throw Error()
  await fs.access(file)
  shell.showItemInFolder(file)
 },
 async openSettings(key){
  const links={darwin:{login:'x-apple.systempreferences:com.apple.LoginItems-Settings.extension'},win32:{login:'ms-settings:startupapps'}}[process.platform]
  if(demo||!links||!Object.hasOwn(links,key))throw Error()
  await shell.openExternal(links[key])
 },
 // Белый список команд и предел одновременных процессов — в host.cjs.
 run:host.createRunner({platform:process.platform,home,systemRoot:process.env.SystemRoot,execFile})
}
const mods={}
for(const m of [require('./storage.cjs'),require('./system.cjs'),require('./apps.cjs')])try{mods[m.id]=m.create(ctx)}catch{}
const route=host.createRouter(mods)
function snapshot(){return {rows:(report?.rows||[]).map(a=>a.list?{...a,list:a.list.map(({app,status,file})=>({app,status,locatable:!!file}))}:a),undo:undo!==undefined,platform:process.platform==='darwin'?'macOS':'Windows',demo}}
function mock(){return {v:false,rows:[...core.windowsRows({fw:false,disk:true,av:true,boot:null}),core.signatures([{app:'Example.exe',file:'demo',status:'Revoked'}]),core.extension(false)]}}
async function load(){
 if(demo)return mock()
 const x=await core.scan()
 try{const v=JSON.parse(await fs.readFile(journal,'utf8')).v;if([false,'unset'].includes(v)&&x.v===true)undo=v;else undo=undefined}catch{undo=undefined}
 return x
}
async function fix(revert){
 if(!report)throw Error()
 const before=report.v,after=revert?undo:true
 if(revert?undo===undefined||before!==true:![false,'unset'].includes(before))throw Error()
 if(!demo){
 const result=await dialog.showMessageBox(w,{type:'question',title:'LocalShield',message:revert?'Вернуть прежний показ расширений?':'Показывать полные расширения файлов?',detail:'Только для текущего пользователя. Файлы не меняются. Может потребоваться повторный вход.',buttons:['Отмена',revert?'Вернуть':'Применить'],cancelId:0,defaultId:0})
 if(!result.response)return snapshot()
 if(!revert)await fs.writeFile(journal,JSON.stringify({v:before}),{mode:0o600})
 await core.change(before,after)
 if(revert)await fs.unlink(journal).catch(()=>{})
 }
 undo=revert?undefined:before
 report.v=after;report.rows=report.rows.map(x=>x.id==='ext'?core.extension(after):x)
 return snapshot()
}
app.whenReady().then(async()=>{
 session.defaultSession.webRequest.onBeforeRequest((d,done)=>done({cancel:!d.url.startsWith('file:')}))
 session.defaultSession.setPermissionRequestHandler((a,b,done)=>done(false))
 w=new BrowserWindow({width:1220,height:820,minWidth:990,minHeight:690,show:!smoke,backgroundColor:'#142e49',...(process.platform==='darwin'?{titleBarStyle:'hidden',trafficLightPosition:{x:20,y:19},vibrancy:'under-window',visualEffectState:'active',backgroundColor:'#00000000'}:{}),autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false}})
 w.webContents.setWindowOpenHandler(()=>({action:'deny'}))
 w.webContents.on('will-navigate',e=>e.preventDefault())
 ipcMain.handle('local',async(e,op,m,p)=>{
 if(e.senderFrame!==w.webContents.mainFrame)throw Error()
 // «id.method» — модули 0.5: своя очередь на каждый модуль, общий busy ядра их не блокирует и ими не блокируется.
 if(typeof op==='string'&&op.includes('.'))return route(op,m)
 if(busy)throw Error()
 busy=true
 try{
 if(op==='scan'){report=await load();return snapshot()}
 if(op==='show'||op==='undo')return await fix(op==='undo')
 if(op==='reveal'&&Number.isSafeInteger(m)&&m>=0){
 const file=report?.rows.find(a=>a.id==='apps')?.list?.[m]?.file
 if(!file||demo)throw Error()
 await fs.access(file)
 shell.showItemInFolder(file)
 return true
 }
 if(op==='settings'&&!demo&&report?.rows.some(a=>a.id===m)){
 const links=process.platform==='darwin'?new Map([['fw','x-apple.systempreferences:com.apple.Network-Settings.extension'],['disk','x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension'],['gate','x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension']]):new Map([['fw','windowsdefender://network/'],['av','windowsdefender://threat/']])
 if(!links.has(m))throw Error()
 await shell.openExternal(links.get(m))
 return true
 }
 if(op==='ai'&&!demo&&report)return await require('./ai.cjs').suggest(report.rows,m,p)
 if(op==='state')return snapshot()
 throw Error()
 }finally{busy=false}
 })
 await w.loadFile('index.html')
 if(smoke){
 try{
 const js=s=>w.webContents.executeJavaScript(s)
 await fs.mkdir('docs',{recursive:true})
 async function shot(name){
 await new Promise(done=>setTimeout(done,450))
 await fs.writeFile('docs/'+name+'.png',(await w.webContents.capturePage()).toPNG())
 }
 await js('window.ready')
 const ids=['storage','system','apps']
 // Модули зарегистрированы, у каждого есть карточки инструментов.
 const extra=await js('modules.size===3&&'+JSON.stringify(ids)+'.every(id=>modules.has(id))?[...modules.values()].reduce((s,m)=>s+m.tools.length,0):-1')
 if(extra<3)throw Error('modules')
 for(const [i,name] of ['home','issues','passed','protection','programs','files'].entries()){
 await js('go('+i+')')
 await shot(name)
 if(!await js('!!document.querySelector(".stage canvas")'))throw Error('3D')
 }
 await js('go(6)');await shot('tools')
 if(await js('document.querySelectorAll(".cards article").length')!==6+extra)throw Error('tools')
 if(await js('(()=>{const input=document.querySelector(".tools input");input.value="расширения";input.oninput();return document.querySelectorAll(".cards article").length})()')!==1)throw Error('search')
 await js('document.querySelector(".cards button").click()')
 if(!await js('page===5&&overview'))throw Error('tools route')
 // «Проверить»: ядро, затем smart() трёх модулей; промис onclick завершается после сводки.
 await js('go(0)');await js('document.querySelector("#start").onclick()')
 if(await js('state.rows.some(a=>a.list?.some(x=>"file" in x))'))throw Error('path leaked')
 if(!await js(JSON.stringify(ids)+'.every(id=>{const r=smart.get(id);return !!r&&!r.running&&r.level!=="unknown"})'))throw Error('smart')
 if(await js('document.querySelectorAll(".summary-card").length')<4)throw Error('summary')
 await shot('summary')
 const fits='(()=>{const d=document.querySelector("#dock").getBoundingClientRect(),s=document.querySelector("#scroll").getBoundingClientRect();return d.height>0&&d.bottom<=innerHeight&&s.bottom<=d.top})()'
 if(!await js(fits))throw Error('dock overlaps results')
 if(!await js('(()=>{const b=document.querySelector(".card-open"),r=b.closest("article").getBoundingClientRect();return document.elementFromPoint(r.left+30,r.bottom-20)===b})()'))throw Error('card hit area')
 await js('document.querySelector("#covers button").click()')
 await js('document.querySelector("#start").click()')
 if(!await js('!overview && document.querySelectorAll(".entry").length===state.rows.length'))throw Error('results return')
 await shot('demo')
 for(const [i,name] of [[1,'alerts'],[2,'ok'],[3,'system'],[4,'apps']]){await js('go('+i+')');await shot(name)}
 // Маршрутизатор: чужие и служебные имена отклонены, «Показать» в демо недоступно.
 if((await js('Promise.all(["storage.constructor","storage.__proto__","storage.hasOwnProperty","nope.scan","system.","core.scan"].map(op=>shield.call(op).then(()=>true,()=>false)))')).some(Boolean))throw Error('router')
 // Результаты модулей по тому же каналу, что и интерфейс: ни домашнего каталога, ни абсолютных путей.
 const results=await js('(async()=>{const out={};for(const id of '+JSON.stringify(ids)+'){const {job}=await shield.call(id+".scan",{});let s={state:"running"};for(let i=0;i<400&&s.state==="running";i++){await new Promise(r=>setTimeout(r,25));s=await shield.call(id+".status",{job})}if(s.state!=="done")throw Error(id+" "+s.state);out[id]=s.result}return JSON.stringify(out)})()')
 if(typeof results!=='string'||results.length<200||host.pathLeak(results,home))throw Error('module path leaked')
 if(await js('shield.call("storage.reveal",{ref:"d-0"}).then(()=>true,()=>false)'))throw Error('demo reveal')
 // Страницы модулей: обзор с 3D, затем смонтированный раздел без кнопок «Показать в Finder/Проводнике».
 for(const [id,name] of [['storage','storage'],['system','performance'],['apps','inventory']]){
 if(!await js('go("'+id+'")'))throw Error('page '+id)
 await js('overviewMode(true)')
 await shot(name)
 if(!await js('!!document.querySelector(".stage canvas")'))throw Error('3D '+id)
 await js('overviewMode(false)')
 await shot(name+'-open')
 if(!await js('(()=>{const h=document.querySelector(\'.ls-host[data-module="'+id+'"]\');return !!h&&h.childElementCount>0&&!h.querySelector(":scope>.ls-empty")&&document.body.dataset.scene==="'+id+'"})()'))throw Error('mount '+id)
 if(await js('[...document.querySelectorAll("#covers button,#detail button")].some(b=>/Показать в (Finder|Проводнике)/.test(b.textContent))'))throw Error('reveal in demo '+id)
 }
 await js('go(5)')
 if(await js('!!document.querySelector(".ls-host")'))throw Error('module cleanup')
 await shot('repair')
 w.setSize(990,690)
 await shot('compact')
 if(!await js(fits))throw Error('compact dock')
 await js('document.querySelector("#dock .primary").onclick()')
 if(report.v!==true)throw Error('demo apply')
 await js('document.querySelector("#dock button").onclick()')
 if(report.v!==false)throw Error('demo undo')
 console.log('smoke passed');app.exit(0)
 }catch(e){console.error(e);app.exit(1)}
 }
})
app.on('window-all-closed',()=>app.quit())
