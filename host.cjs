'use strict'
// LocalShield · стык главного процесса и модулей storage / system / apps (PLAN.md §5).
// Без electron и без собственного запуска процессов: диалоги, оболочка ОС и execFile передаются снаружи,
// поэтому маршрутизатор и белый список команд проверяются тестами на синтетике (test/host.test.cjs).
const path=require('node:path')
const SYS=require('./system.cjs')._t

// Численные пределы стыка (PERFORMANCE.md): см. INTEGRATION.md, раздел «Производительность».
const LIMITS=Object.freeze({
 op:80,              // длина имени операции
 payload:256*1024,   // байт JSON в одном запросе renderer
 queue:32,           // ожидающих вызовов на модуль
 processes:4,        // одновременно запущенных системных утилит на всё приложение
 waiting:256,        // утилит в очереди
 timeoutMin:1000,timeoutMax:30000,timeoutDefault:5000,
 output:20*1024*1024,// stdout одной утилиты (reg query /s разбирается до 16 МиБ)
 pathLength:1024
})
const METHOD=/^[A-Za-z][A-Za-z0-9_]{0,39}$/
// status и cancel во всех модулях только читают состояние задания и ставят флаг — им очередь не нужна:
// ход и отмена остаются отзывчивыми, пока модуль занят долгой операцией.
const UNLOCKED=new Set(['status','cancel'])

function clean(payload){
 if(payload===undefined||payload===null)return undefined
 if(typeof payload!=='object'||Array.isArray(payload))throw Error('bad')
 let text
 try{text=JSON.stringify(payload)}catch{throw Error('bad')}
 if(typeof text!=='string'||Buffer.byteLength(text,'utf8')>LIMITS.payload)throw Error('bad')
 // Копия без прототипов, геттеров и нестроковых значений вне JSON.
 return JSON.parse(text)
}

// modules: {id: объект методов из X.create(ctx)}. Возвращает call(op, payload).
// Замок на модуль — очередь: вызовы одного модуля идут по одному, разные модули друг друга не ждут.
function createRouter(modules){
 const table=new Map(),tails=new Map(),depth=new Map()
 for(const [id,m] of Object.entries(modules||{}))if(/^[a-z][a-z0-9-]{1,31}$/.test(id)&&m&&typeof m==='object')table.set(id,m)
 // Текст ошибки уходит в renderer, а сообщения fs содержат абсолютные пути («ENOENT … lstat '/Users/…'»):
 // наружу пропускается только короткий код из строчных букв, всё остальное заменяется на failed.
 return async function call(op,payload){
  try{return await dispatch(op,payload)}
  catch(e){throw Error(e&&typeof e.message==='string'&&/^[a-z]{1,16}$/.test(e.message)?e.message:'failed')}
 }
 async function dispatch(op,payload){
  if(typeof op!=='string'||op.length>LIMITS.op)throw Error('bad')
  const dot=op.indexOf('.'),id=op.slice(0,dot),name=op.slice(dot+1)
  const m=dot>0?table.get(id):undefined
  if(!m||!METHOD.test(name)||!Object.prototype.hasOwnProperty.call(m,name)||typeof m[name]!=='function')throw Error('bad')
  const data=clean(payload)
  if(UNLOCKED.has(name))return m[name](data)
  const n=depth.get(id)||0
  if(n>=LIMITS.queue)throw Error('busy')
  depth.set(id,n+1)
  const run=(tails.get(id)||Promise.resolve()).then(()=>m[name](data))
  tails.set(id,run.then(()=>{},()=>{}))
  try{return await run}finally{depth.set(id,(depth.get(id)||1)-1)}
 }
}

// ---------- белый список команд для ctx.run ----------
const PLIST_KEYS=new Set(['CFBundleIdentifier','CFBundleShortVersionString','CFBundleVersion','CFBundleName','CFBundleDisplayName','CFBundleExecutable','NSHumanReadableCopyright'])
const lower=list=>new Set(list.map(k=>k.toLowerCase()))
const RUN_KEYS=lower(SYS.RUN_KEYS.map(k=>k[0]))
const UNINSTALL_KEYS=lower(SYS.UNINSTALL_KEYS) // apps.cjs читает те же три раздела (отличается только регистр SOFTWARE)
const UNINSTALL_VALUES=new Set(SYS.UNINSTALL_VALUES)
const same=(a,b)=>a.length===b.length&&a.every((x,i)=>x===b[i])

function under(roots,p){return roots.some(r=>p.startsWith(r.endsWith('/')?r:r+'/'))}
function plistPath(p,roots,suffix){
 return typeof p==='string'&&p.length<=LIMITS.pathLength&&!p.includes('\0')&&p.startsWith('/')&&path.posix.normalize(p)===p&&p.toLowerCase().endsWith(suffix.toLowerCase())&&under(roots,p)
}
// Разрешена ли команда. Аргументы — только константы и пути внутри перечисленных корней; ввод пользователя сюда не попадает.
function allowed(env,file,args){
 if(typeof file!=='string'||!Array.isArray(args)||args.length>8||!args.every(a=>typeof a==='string'&&a.length<=4096&&!a.includes('\0')))return false
 const home=typeof env.home==='string'?env.home:''
 if(env.platform==='darwin'){
  if(!home.startsWith('/'))return false
  const apps=['/Applications',path.posix.join(home,'Applications')]
  const launch=[path.posix.join(home,'Library','LaunchAgents'),'/Library/LaunchAgents','/Library/LaunchDaemons']
  if(file===SYS.COMMANDS.ps)return same(args,SYS.PS_ARGS)
  if(file===SYS.COMMANDS.plutil){
   if(args.length===5&&same(args.slice(0,4),['-convert','json','-o','-']))return plistPath(args[4],launch,'.plist')||plistPath(args[4],apps,'.app/Contents/Info.plist')
   if(args.length===6&&args[0]==='-extract'&&PLIST_KEYS.has(args[1])&&same(args.slice(2,5),['raw','-o','-']))return plistPath(args[5],apps,'.app/Contents/Info.plist')
  }
  return false
 }
 if(env.platform==='win32'){
  const root=typeof env.systemRoot==='string'&&env.systemRoot?env.systemRoot:'C:\\Windows'
  const reg=path.win32.join(root,'System32','reg.exe'),ps=path.win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe')
  if(file.toLowerCase()===ps.toLowerCase())return same(args,SYS.POWERSHELL_ARGS)
  if(file.toLowerCase()===reg.toLowerCase()&&args[0]==='query'&&typeof args[1]==='string'){
   const key=args[1].toLowerCase()
   if(args.length===2)return RUN_KEYS.has(key)
   if(args.length===3)return args[2]==='/s'&&UNINSTALL_KEYS.has(key)
   if(args.length===5)return args[2]==='/s'&&args[3]==='/v'&&UNINSTALL_VALUES.has(args[4])&&UNINSTALL_KEYS.has(key)
  }
 }
 return false
}

// env: {platform, home, systemRoot?, execFile(file,args,options,callback)}. Возвращает run(file,args,{timeout}) → {ok,out,err}.
// Не бросает исключений. Одновременно работает не больше LIMITS.processes утилит, остальные ждут в очереди.
function createRunner(env){
 let active=0
 const waiting=[]
 function release(){const next=waiting.shift();if(next)next();else active--}
 return async function run(file,args,options){
  if(!allowed(env,file,args))return {ok:false,out:'',err:'denied'}
  if(active>=LIMITS.processes){
   if(waiting.length>=LIMITS.waiting)return {ok:false,out:'',err:'busy'}
   await new Promise(next=>waiting.push(next)) // место передаётся напрямую, счётчик не меняется
  }else active++
  const t=Number(options&&options.timeout)
  const timeout=Math.min(LIMITS.timeoutMax,Math.max(LIMITS.timeoutMin,Number.isFinite(t)&&t>0?t:LIMITS.timeoutDefault))
  try{
   return await new Promise(done=>{
    try{
     env.execFile(file,[...args],{timeout,windowsHide:true,maxBuffer:LIMITS.output,encoding:'utf8'},(e,out,err)=>done({ok:!e,out:typeof out==='string'?out:'',err:typeof err==='string'?err:''}))
    }catch{done({ok:false,out:'',err:''})}
   })
  }finally{release()}
 }
}

// Проверка «путь не утёк» для smoke: домашний каталог или абсолютный путь в JSON результата.
function pathLeak(value,home){
 let text
 try{text=typeof value==='string'?value:JSON.stringify(value)}catch{return true}
 if(typeof text!=='string')return true
 if(typeof home==='string'&&home.length>1&&(text.includes(home)||text.includes(JSON.stringify(home).slice(1,-1))))return true
 return /(?:^|["'\s(=:])(?:[A-Za-z]:[\\/]|\\\\\\\\[A-Za-z0-9]|\/(?:Users|home|var|etc|private|Applications|Library|System|usr|opt|tmp|Volumes|root)\/)/.test(text)
}

module.exports={createRouter,createRunner,allowed,pathLeak,LIMITS}
