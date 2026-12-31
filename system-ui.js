// LocalShield · «Производительность» (UI). Классический скрипт: без innerHTML, eval и атрибутов style.
;(()=>{
'use strict'
const D={
 gauge:'M4 16a8 8 0 0 1 16 0 M12 16l4-5 M3 20h18',
 cpu:'M7 7h10v10H7Z M10 3v4 M14 3v4 M10 17v4 M14 17v4 M3 10h4 M3 14h4 M17 10h4 M17 14h4',
 mem:'M3 8h18v8H3Z M7 8v8 M11 8v8 M15 8v8 M5 16v3 M19 16v3',
 disk:'M3 6h18v12H3Z M7 14h.01 M11 14h6',
 clock:'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18 M12 7v5l3 2',
 power:'M12 3v8 M7 6a7 7 0 1 0 10 0',
 broom:'M14 3l-4 9 M6 12h8l2 9H4Z M8 16v5 M12 16v5',
 list:'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01',
 lock:'M5 11h14v10H5Z M8 11V8a4 4 0 0 1 8 0v3'
}
const GiB=1024**3
const isMac=p=>/^(darwin|mac)/i.test(String(p||''))
const pct=v=>v==null||!Number.isFinite(v)?'—':Math.round(v*100)+'%'
const phases={start:'Подготовка',perf:'Нагрузка и процессы',startup:'Объекты автозапуска',apps:'Перечень установленных приложений',caches:'Размеры кешей и журналов',done:'Готово',cancelled:'Отменено',error:'Ошибка'}
const kinds={cache:'кеш',log:'журналы',temp:'временные'}
const startKinds={agent:'агент входа',daemon:'системная служба',run:'раздел Run',startup:'папка «Автозагрузка»'}
const wait=ms=>new Promise(done=>setTimeout(done,ms))

// Общее состояние модуля: одна проверка на всех (главная и страница), результат живёт до следующей.
const store={last:null,at:0,active:null,listeners:new Set()}
function emit(){const s=store.active?store.active.state:null;for(const l of [...store.listeners])try{l(s)}catch{}}
function scan(api,owner){
 if(store.active){store.active.owners.add(owner);return store.active.done}
 const a={owners:new Set([owner]),stop:false,state:{state:'running',progress:0,phase:'start'}}
 store.active=a
 a.done=(async()=>{
  let result=null
  try{
   const {job}=await api.call('scan',{})
   const until=Date.now()+180000
   emit()
   for(;;){
    await wait(400)
    if(a.stop||Date.now()>until){await api.call('cancel',{job}).catch(()=>{});a.state={state:'cancelled',progress:0,phase:'cancelled'};break}
    const s=await api.call('status',{job})
    a.state={state:s.state,progress:s.progress,phase:s.phase}
    if(s.state==='done'){store.last=s.result;store.at=Date.now();result=s.result;break}
    if(s.state!=='running')break
    emit()
   }
  }catch{a.state={state:'error',progress:0,phase:'error'}}
  const final=a.state
  if(store.active===a)store.active=null
  for(const l of [...store.listeners])try{l(final)}catch{}
  return result
 })()
 return a.done
}
function release(owner){
 const a=store.active
 if(!a)return
 a.owners.delete(owner)
 if(!a.owners.size)a.stop=true
}

function assess(r,platform){
 if(!r||!r.perf)return {level:'unknown',headline:'Нет данных о производительности',detail:'Проверка не завершена.'}
 const p=r.perf,load=p.cpu?.load,mem=p.mem?.total?p.mem.used/p.mem.total:null,free=p.disk?.total?p.disk.free/p.disk.total:null
 const auto=(r.startup||[]).filter(x=>x.enabled!==false).length,orphan=r.totals?.orphanBytes||0,reasons=[]
 let level='ok'
 if(free!=null&&free<0.05){level='high';reasons.push('на диске меньше 5% свободного места')}
 else if(free!=null&&free<0.12)reasons.push('диск почти заполнен')
 if(load!=null&&load>0.85)reasons.push('высокая нагрузка процессора')
 // macOS отдаёт файловый кеш как занятую память, поэтому по памяти уровень не повышаем.
 if(!isMac(platform)&&mem!=null&&mem>0.9)reasons.push('память почти занята')
 if(auto>15)reasons.push('много объектов автозапуска')
 if(orphan>GiB)reasons.push('крупные остатки удалённых программ')
 if(level!=='high'&&reasons.length)level='warn'
 if(load==null&&mem==null&&free==null)level='unknown'
 const gb=(orphan/GiB).toFixed(1).replace('.',',')
 return {level,
  headline:level==='ok'?'Система работает спокойно':level==='unknown'?'Нет данных о производительности':'Производительность требует внимания',
  detail:'Процессор '+pct(load)+' · память '+pct(mem)+' · автозапуск '+auto+' · остатки '+gb+' ГБ'+(reasons.length?' — '+reasons.join(', '):'')}
}

function mount(host,api){
 const {el,button}=api,mac=isMac(api.platform),demo=!!api.demo
 const root=el('div','','sy-root')
 const view={filter:'all',sort:'size',orphans:false,selected:new Set(),shown:150}
 let alive=true,pending=null,inflight=false,planTimer=null,planSeq=0,history=[]
 host.append(root)
 const ico=d=>api.icon(d)
 function head(title,d,sub){
  const h=el('div','','sy-head'),t=el('h3',title)
  t.prepend(ico(d));h.append(t)
  if(sub)h.append(el('small',sub))
  return h
 }
 function card(cls){return el('section','','ls-card sy-card '+cls)}
 function meter(){
  const m=document.createElement('meter')
  m.min=0;m.max=1;m.low=0.6;m.high=0.85;m.optimum=0.2;m.value=0;m.className='ls-meter sy-meter'
  return m
 }
 function tile(title,d){
  const t=el('div','','sy-tile'),label=el('span',title,'sy-label'),value=el('strong','—','sy-value'),sub=el('small','','sy-sub'),m=meter()
  label.prepend(ico(d));t.append(label,value,m,sub)
  return {t,value,sub,m}
 }
 function revealButton(ref){
  if(!ref||demo)return null
  return button(mac?'Показать в Finder':'Показать в Проводнике',async e=>{
   e.stopPropagation()
   try{await api.call('reveal',{ref})}catch{api.note('Не удалось показать: объект изменился или вне разрешённых папок. Повторите проверку.')}
  },'sy-reveal')
 }

 // ---- Живые показатели ----
 const live=card('sy-live'),grid=el('div','','sy-grid')
 const cpu=tile('Процессор',D.cpu),mem=tile('Память',D.mem),disk=tile('Диск',D.disk),up=tile('Время работы',D.clock)
 up.m.hidden=true
 const spark=document.createElement('canvas');spark.className='sy-spark';spark.setAttribute('aria-hidden','true')
 cpu.t.append(spark)
 grid.append(cpu.t,mem.t,disk.t,up.t)
 live.append(head('Сейчас',D.gauge,'Обновляется каждые 2 секунды, пока страница открыта'),grid)

 const procs=card('sy-procs'),startup=card('sy-startup'),cachesCard=card('sy-caches'),deniedCard=card('sy-denied')
 deniedCard.hidden=true
 root.append(live,procs,startup,cachesCard,deniedCard)

 function drawSpark(){
  const w=spark.clientWidth,h=spark.clientHeight
  if(!w||!h)return
  const dpr=window.devicePixelRatio||1
  if(spark.width!==Math.round(w*dpr)||spark.height!==Math.round(h*dpr)){spark.width=Math.round(w*dpr);spark.height=Math.round(h*dpr)}
  const g=spark.getContext('2d')
  g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,w,h)
  if(history.length<2)return
  const tone=getComputedStyle(root).getPropertyValue('--sy-spark').trim()||'#8fd3ff'
  g.beginPath()
  history.forEach((v,i)=>{const x=i/(30-1)*w,y=h-2-v*(h-4);i?g.lineTo(x,y):g.moveTo(x,y)})
  g.strokeStyle=tone;g.lineWidth=1.6;g.lineJoin='round';g.stroke()
 }
 function paintLive(s){
  if(!alive||!s)return
  if(s.cpu!=null){
   history.push(s.cpu);if(history.length>30)history.shift()
   cpu.value.textContent=pct(s.cpu);cpu.m.value=s.cpu
  }
  if(s.mem&&s.mem.total){
   mem.value.textContent=pct(s.mem.used/s.mem.total);mem.m.value=s.mem.used/s.mem.total
   mem.sub.textContent=api.bytes(s.mem.used)+' из '+api.bytes(s.mem.total)
  }
  drawSpark()
 }
 function paintStatic(r){
  const p=r&&r.perf
  if(!p){disk.sub.textContent='После проверки';up.sub.textContent='После проверки';return}
  cpu.sub.textContent=[p.cpu.model,p.cpu.cores?p.cpu.cores+' ядер':''].filter(Boolean).join(' · ')
  if(p.disk&&p.disk.total){
   const used=(p.disk.total-p.disk.free)/p.disk.total
   disk.value.textContent=pct(used);disk.m.value=used
   disk.sub.textContent='Свободно '+api.bytes(p.disk.free)+' из '+api.bytes(p.disk.total)
  }else{disk.value.textContent='—';disk.sub.textContent='Нет данных'}
  const s=p.uptime||0,d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60)
  up.value.textContent=(d?d+' д ':'')+h+' ч '+m+' мин'
  up.sub.textContent='С последнего запуска системы'
 }

 // Опрос sample: только пока страница смонтирована и окно видно; без параллельных запросов.
 function loop(){
  pending=null
  if(!alive||document.hidden||inflight)return
  inflight=true
  api.call('sample',{}).then(paintLive,()=>{}).finally(()=>{
   inflight=false
   if(alive&&!document.hidden&&!pending)pending=setTimeout(loop,2000)
  })
 }
 const onVisible=()=>{if(document.hidden){clearTimeout(pending);pending=null}else if(!pending&&!inflight)loop()}
 document.addEventListener('visibilitychange',onVisible)

 // ---- Процессы ----
 function paintProcs(r){
  const top=r&&r.perf&&r.perf.top,all=r&&r.perf&&r.perf.processes
  procs.replaceChildren(head('Топ процессов',D.list,(Number.isFinite(all)?'Всего процессов: '+all+' · ':'')+'Только имена программ — без аргументов командной строки'))
  if(!r){procs.append(el('p','Нажмите «Проверить», чтобы увидеть самые нагружающие процессы.','ls-empty'));return}
  if(!top){procs.append(el('p','Список процессов не получен: системная утилита не ответила.','ls-empty'));return}
  if(!top.length){procs.append(el('p','Процессов с заметной нагрузкой нет.','ls-empty'));return}
  for(const x of top){
   const row=el('div','','ls-row sy-proc'),name=el('strong',x.name)
   if(x.count>1)name.append(el('span',' ×'+x.count,'sy-count'))
   row.append(name,el('span',pct(x.cpu),'sy-num'),el('span',api.bytes(x.mem),'sy-num'))
   procs.append(row)
  }
 }

 // ---- Автозапуск ----
 function startupDetail(x){
  const nodes=[el('h2',x.name),el('p',(startKinds[x.kind]||x.kind)+' · '+(x.scope==='user'?'для текущего пользователя':'для всей системы'))]
  nodes.push(el('p','Программа: '+(x.program||'не указана')))
  nodes.push(el('p',x.enabled===false?'Отключён в файле описания.':x.enabled===true?(mac?'Включён по данным файла описания.':'Ярлык в папке «Автозагрузка».'):mac?'Состояние не прочитано.':'Включённость задаётся в «Диспетчере задач» и здесь не определяется.'))
  if(x.once)nodes.push(el('p','Раздел RunOnce: запись выполняется один раз при следующем входе.'))
  nodes.push(el('p','Это только список. Отключение появится позже и будет с откатом. Сейчас изменить автозапуск можно в системных настройках.'))
  const b=revealButton(x.ref);if(b)nodes.push(b)
  api.detail(...nodes)
 }
 function paintStartup(r){
  startup.replaceChildren(head('Автозапуск',D.power,mac?'Агенты и службы launchd':'Разделы Run, RunOnce и папка «Автозагрузка»'))
  if(!r){startup.append(el('p','Список появится после проверки.','ls-empty'));return}
  const list=r.startup||[],bar=el('div','','ls-toolbar sy-bar')
  for(const [k,t] of [['all','Все'],['user','Пользователь'],['system','Система']]){
   const n=k==='all'?list.length:list.filter(x=>x.scope===k).length
   const c=button(t+' · '+n,()=>{view.filter=k;paintStartup(store.last)},'ls-chip sy-filter')
   c.setAttribute('aria-pressed',String(view.filter===k));bar.append(c)
  }
  startup.append(bar,el('p',mac?'Агенты запускаются при входе пользователя, службы — при старте системы. Многие нужны для драйверов, синхронизации и обновлений. Раздел только показывает список и ничего не отключает.':'Программы из реестра и папки «Автозагрузка» стартуют при входе. Раздел только показывает список и ничего не отключает. Записи HKLM могут быть видны частично без прав администратора.','sy-explain'))
  const shown=list.filter(x=>view.filter==='all'||x.scope===view.filter)
  if(!shown.length)startup.append(el('p','В этой группе записей нет.','ls-empty'))
  for(const x of shown){
   const row=el('div','','ls-row sy-item'),col=button('',()=>startupDetail(x),'sy-select')
   const state=x.enabled===false?'отключён':x.enabled===true?'включён':'состояние неизвестно'
   col.append(el('strong',x.name),el('small',(startKinds[x.kind]||x.kind)+' · '+(x.program||'программа не указана')+' · '+state))
   row.append(col)
   if(x.enabled===false)row.classList.add('sy-off')
   const b=revealButton(x.ref);if(b)row.append(b)
   startup.append(row)
  }
  if(!demo)startup.append(button(mac?'Открыть настройки объектов входа':'Открыть параметры автозагрузки',async()=>{
   try{await api.call('settings',{key:'login'})}catch{api.note('Не удалось открыть настройки. Откройте их вручную.')}
  },'primary sy-settings'))
  else startup.append(el('small','В демо системные настройки и Finder/Проводник не открываются.','sy-hint'))
 }

 // ---- Кеши и остатки ----
 const total=el('div','','sy-total'),totalValue=el('strong','—'),totalSub=el('small','Отметьте строки, чтобы увидеть итог')
 total.append(el('span','Можно освободить'),totalValue,totalSub)
 function refreshPlan(){
  clearTimeout(planTimer)
  planTimer=setTimeout(async()=>{
   planTimer=null
   const id=++planSeq
   if(!view.selected.size){totalValue.textContent='—';totalSub.textContent='Отметьте строки, чтобы увидеть итог';return}
   try{
    const p=await api.call('plan',{refs:[...view.selected]})
    if(!alive||id!==planSeq)return
    totalValue.textContent=api.bytes(p.bytes)
    totalSub.textContent=p.items+' папок · '+p.files+' файлов · предпросмотр, ничего не удаляется'
   }catch{if(alive&&id===planSeq){totalValue.textContent='—';totalSub.textContent='Список устарел. Повторите проверку.'}}
  },150)
 }
 function cacheDetail(x){
  const nodes=[el('h2',x.name),el('p',(kinds[x.kind]||x.kind)+' · '+api.bytes(x.bytes)+' · '+x.files+' файлов'+(x.mtime?' · изменено '+api.date(x.mtime):''))]
  if(x.orphan)nodes.push(el('h3','Похоже на остаток'),el('p','Приложение с таким идентификатором не найдено среди установленных. Перед удалением в будущей версии проверьте, что программа действительно удалена.'))
  if(x.locked)nodes.push(el('h3','Личные данные'),el('p','Папка может относиться к почте, ключам, кошелькам или профилю браузера. Показан только общий размер; в предпросмотр она не попадает.'))
  if(x.partial)nodes.push(el('p','Размер неполный: часть файлов недоступна или сработал лимит обхода.'))
  nodes.push(el('p','Содержимое файлов не читается — только размеры. Удаление появится позже и будет с откатом.'))
  const b=revealButton(x.ref);if(b)nodes.push(b)
  api.detail(...nodes)
 }
 function paintCaches(r){
  cachesCard.replaceChildren(head('Кеши и остатки',D.broom,mac?'Library/Caches, Library/Logs и временная папка':'Temp и кеши программ в LOCALAPPDATA'))
  cachesCard.append(el('p','Это предпросмотр: LocalShield ничего не удаляет. Удаление появится в следующей версии — через Корзину и с откатом.','sy-preview'))
  if(!r){cachesCard.append(el('p','Размеры появятся после проверки.','ls-empty'));return}
  const list=(r.caches||[]).slice(),bar=el('div','','ls-toolbar sy-bar')
  for(const [k,t] of [['size','По размеру'],['name','По имени'],['date','По дате']]){
   const c=button(t,()=>{view.sort=k;paintCaches(store.last)},'ls-chip sy-filter');c.setAttribute('aria-pressed',String(view.sort===k));bar.append(c)
  }
  const oc=button('Только остатки',()=>{view.orphans=!view.orphans;paintCaches(store.last)},'ls-chip sy-filter');oc.setAttribute('aria-pressed',String(view.orphans))
  const pick=button('Отметить остатки',()=>{for(const x of list)if(x.orphan&&!x.locked)view.selected.add(x.ref);paintCaches(store.last);refreshPlan()},'ls-chip')
  const clear=button('Снять отметки',()=>{view.selected.clear();paintCaches(store.last);refreshPlan()},'ls-chip')
  bar.append(oc,pick,clear)
  const t=r.totals||{}
  cachesCard.append(bar,el('p','Всего '+api.bytes(t.cacheBytes||0)+' · похоже на остатки '+api.bytes(t.orphanBytes||0),'sy-explain'))
  if(view.sort==='name')list.sort((a,b)=>a.name.localeCompare(b.name,'ru'))
  else if(view.sort==='date')list.sort((a,b)=>(a.mtime||0)-(b.mtime||0))
  const shown=list.filter(x=>!view.orphans||x.orphan)
  if(!shown.length)cachesCard.append(el('p',view.orphans?'Остатков не найдено.':'Кешей не найдено.','ls-empty'))
  const box=el('div','','sy-list')
  for(const x of shown.slice(0,view.shown)){
   const row=el('div','','ls-row sy-item'),check=document.createElement('input')
   check.type='checkbox';check.className='sy-check';check.checked=view.selected.has(x.ref);check.disabled=x.locked
   check.setAttribute('aria-label','Включить в предпросмотр: '+x.name)
   check.onchange=()=>{check.checked?view.selected.add(x.ref):view.selected.delete(x.ref);refreshPlan()}
   const col=button('',()=>cacheDetail(x),'sy-select'),name=el('strong',x.name),tags=el('span','','sy-tags')
   tags.append(el('span',kinds[x.kind]||x.kind,'ls-chip sy-tag'))
   if(x.orphan)tags.append(el('span','остаток','ls-chip sy-tag sy-orphan'))
   if(x.locked)tags.append(el('span','личные данные','ls-chip sy-tag sy-locked'))
   if(x.partial)tags.append(el('span','неполно','ls-chip sy-tag'))
   name.append(tags)
   col.append(name,el('small',x.files+' файлов'+(x.mtime?' · '+api.date(x.mtime):'')))
   row.append(check,col,el('span',api.bytes(x.bytes),'sy-num'))
   const b=revealButton(x.ref);if(b)row.append(b)
   box.append(row)
  }
  cachesCard.append(box)
  if(shown.length>view.shown)cachesCard.append(button('Показать ещё '+Math.min(150,shown.length-view.shown),()=>{view.shown+=150;paintCaches(store.last)},'ls-chip'))
  cachesCard.append(total)
 }

 // ---- Недоступно ----
 function paintDenied(r){
  const list=r?r.denied||[]:[]
  deniedCard.hidden=!list.length&&!(r&&r.truncated)
  if(deniedCard.hidden)return
  deniedCard.replaceChildren(head('Недоступно без разрешений',D.lock))
  const access=mac?'Нужен полный доступ к диску (Full Disk Access) или права администратора. LocalShield не обходит защиту системы.':'Нужны права администратора. LocalShield не повышает права самостоятельно.'
  for(const x of list){
   const row=el('div','','ls-row sy-item'),col=el('div','','sy-select')
   col.append(el('strong',x.name),el('small',x.reason==='access'?access:'Системная утилита не ответила — данные не получены.'))
   row.append(col);deniedCard.append(row)
  }
  if(r.truncated)deniedCard.append(el('p','Обход ограничен по времени и числу файлов: часть размеров занижена.','sy-explain'))
 }

 // ---- Плеер ----
 function summary(r){
  const a=assess(r,api.platform)
  return a.detail
 }
 function dockIdle(){
  api.dock({title:'Производительность',sub:store.last?'Последняя проверка '+api.date(store.at):'Нагрузка, автозапуск и кеши — только чтение',cta:store.last?'Проверить снова':'Проверить',run:start})
 }
 function dockRun(s){
  api.dock({title:'Проверяю…',sub:phases[s&&s.phase]||'Идёт проверка',cta:'Отмена',run:()=>{if(store.active)store.active.stop=true},progress:s?s.progress:0})
 }
 function dockDone(r){
  api.dock({title:'Итог',sub:summary(r),cta:'Проверить снова',run:start})
 }
 function paintAll(r){paintStatic(r);paintProcs(r);paintStartup(r);paintCaches(r);paintDenied(r)}
 const listener=s=>{
  if(!alive)return
  if(s&&s.state==='running'){dockRun(s);return}
  if(s&&s.state==='done'){view.selected.clear();view.shown=150;paintAll(store.last);refreshPlan();dockDone(store.last);return}
  if(s&&s.state==='cancelled')api.note('Проверка отменена. Прежние результаты сохранены.')
  if(s&&s.state==='error')api.note('Проверка не завершилась. Повторите позже.')
  if(store.last)dockDone(store.last);else dockIdle()
 }
 store.listeners.add(listener)
 function start(){if(store.active){store.active.owners.add('page');return}scan(api,'page')}

 paintAll(store.last)
 if(store.active){store.active.owners.add('page');dockRun(store.active.state)}else if(store.last)dockDone(store.last);else dockIdle()
 loop()

 return ()=>{
  alive=false
  clearTimeout(pending);clearTimeout(planTimer);pending=planTimer=null
  document.removeEventListener('visibilitychange',onVisible)
  store.listeners.delete(listener)
  release('page')
  root.remove()
 }
}

async function smart(api){
 const r=await scan(api,'smart')
 return assess(r,api.platform)
}

;(window.LSModules=window.LSModules||[]).push({
 id:'system',title:'Производительность',section:'speed',order:20,icon:D.gauge,scene:'system',tone:'255 146 64',deep:'#2b1607',
 description:'Нагрузка процессора и памяти, диск, автозапуск, кеши и остатки удалённых программ. Только просмотр — ничего не меняется.',
 features:[[D.cpu,'Живая нагрузка процессора и памяти'],[D.power,'Объекты автозапуска'],[D.broom,'Кеши и остатки: предпросмотр']],
 tools:[
  {icon:D.gauge,title:'Нагрузка',text:'Процессор, память, диск и самые активные процессы.'},
  {icon:D.power,title:'Автозапуск',text:'Что стартует при входе и запуске системы.'},
  {icon:D.broom,title:'Кеши и остатки',text:'Сколько места занимают кеши и следы удалённых программ.'}
 ],
 smart,mount
})
})()
