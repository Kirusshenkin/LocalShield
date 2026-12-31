const $=id=>document.getElementById(id),call=window.shield.call
const levels={high:'В первую очередь',warn:'Требует внимания',unknown:'Нет данных',ok:'В норме'}
const levelOrder=Object.keys(levels)
const paths={
 scan:'M3 8V5q0-2 2-2h3m8 0h3q2 0 2 2v3m0 8v3q0 2-2 2h-3m-8 0H5q-2 0-2-2v-3M3 12h18',
 arrow:'M5 12h14m-6-6 6 6-6 6',
 chevron:'M9 5l7 7-7 7',
 refresh:'M20 10a8 8 0 1 0-.5 6M20 4v6h-6',
 home:'M3 10 12 2l9 8v11h-7v-7h-4v7H3Z',
 shield:'M12 2 21 5v6q0 7-9 11-9-4-9-11V5Z M8 11l3 3 5-6',
 grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 file:'M5 2h9l5 5v15H5Z M14 2v6h5 M9 12h6 M9 16h4',
 lock:'M4 10h16v11H4Z M7 10V7a5 5 0 0 1 10 0v3 M12 14v3',
 warn:'M12 3 1 21h22Z M12 10v4 M12 17v.2',
 setup:'M2 7h5m4 0h11M2 17h11m4 0h5M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
 check:'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0 M7 12l3 3 7-7'}
const ICON_RE=/^[MmLlHhVvCcSsQqTtAaZz0-9.,\-\s]{1,4000}$/
function icon(k){
 const ns='http://www.w3.org/2000/svg',s=document.createElementNS(ns,'svg'),p=document.createElementNS(ns,'path')
 const d=paths[k]||(typeof k==='string'&&ICON_RE.test(k)?k:paths.shield)
 s.setAttribute('viewBox','0 0 24 24');s.setAttribute('aria-hidden','true');p.setAttribute('d',d);s.append(p);return s
}
function el(tag,text,cls){const e=document.createElement(tag);e.textContent=text??'';if(cls)e.className=cls;return e}
function button(text,fn,cls){
 const b=el('button',text,cls)
 b.type='button';b.onclick=fn
 const glyph={'Исправить':'setup','Проверить снова':'refresh','Проверить':'scan','Начать проверку':'scan','Что делать':'arrow','Подробнее':'chevron','Применить':'check','Отменить исправление':'refresh','Сканировать':'scan','Выбрать папку':'file'}[text]
 if(glyph&&['primary','more','ghost'].includes(cls)){
  b.classList.add('with-icon')
  if(cls==='more')b.append(icon(glyph));else b.prepend(icon(glyph))
 }
 return b
}
const fail=()=>{$('note').textContent='Действие не выполнено. Повторите попытку.'}
/* Событие передаётся дальше: обработчики модулей вызывают e.stopPropagation(). */
function safe(fn){return (...args)=>{try{const r=fn(...args);return r&&typeof r.then==='function'?r.catch(fail):r}catch{fail()}}}

/* Страницы: индексы 0–6 встроены и неизменны (на них опирается smoke), модули добавляются с 7. */
const sections=[['check','Проверка'],['protect','Защита'],['clean','Очистка и диск'],['speed','Производительность'],['apps','Приложения'],['tools','Инструменты']]
const moduleSections={protect:'protect',clean:'clean',files:'clean',speed:'speed',apps:'apps'}
const pages=[
 {id:'home',title:'Главная',icon:'home',section:'check',scene:'home'},
 {id:'issues',title:'Замечания',icon:'warn',section:'check',scene:'issues'},
 {id:'passed',title:'В норме',icon:'check',section:'check',scene:'passed'},
 {id:'protection',title:'Система',icon:'shield',section:'protect',scene:'protection'},
 {id:'signatures',title:'Подписи',icon:'grid',section:'protect',scene:'signatures'},
 {id:'files',title:'Файлы',icon:'file',section:'protect',scene:'files'},
 {id:'tools',title:'Инструменты',icon:'setup',section:'tools',scene:'tools'}]
const group=a=>['apps','browser'].includes(a.id)?4:a.id==='ext'?5:3
let state,chosen,page=0,stamp='',busy=false,overview=true
let checking=false,phase='',mounted=null
const modules=new Map(),smart=new Map(),apis=new Map()
document.body.dataset.os=/Macintosh|Mac OS X/.test(navigator.userAgent)?'mac':'win'
document.body.dataset.scene='home'
document.body.dataset.page=0

/* Форматы */
const numberFmt=[new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}),new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1})]
const dateFmt=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric'})
function bytes(n){
 n=Number(n)
 if(!Number.isFinite(n)||n<0)return '—'
 const base=platform()==='darwin'?1000:1024,units=['Б','КБ','МБ','ГБ','ТБ']
 let i=0
 while(n>=base&&i<units.length-1){n/=base;i++}
 return numberFmt[i&&n<10?1:0].format(n)+'\u00a0'+units[i]
}
function date(ms){const d=new Date(ms);return Number.isFinite(d.getTime())?dateFmt.format(d):'—'}
function platform(){return state?state.platform==='macOS'?'darwin':'win32':document.body.dataset.os==='mac'?'darwin':'win32'}

/* Боковая панель */
function renderNav(){
 const items=[]
 for(const [key,label] of sections){
  const list=pages.map((p,i)=>({p,i})).filter(x=>x.p.section===key)
  list.sort((a,b)=>(a.p.module?1:0)-(b.p.module?1:0)||(a.p.order||0)-(b.p.order||0)||a.i-b.i)
  if(!list.length)continue
  items.push(el('small',label))
  for(const {p,i} of list){const b=button(p.title,()=>go(i));b.dataset.page=i;b.prepend(icon(p.icon));items.push(b)}
 }
 $('nav').replaceChildren(...items);markNav()
}
function markNav(){
 for(const b of $('nav').querySelectorAll('button')){
  const on=b.dataset.page===String(page)
  b.classList.toggle('active',on)
  if(on)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current')
 }
}
$('nav').onkeydown=e=>{
 const list=[...$('nav').querySelectorAll('button')],i=list.indexOf(document.activeElement)
 const k={ArrowDown:i+1,ArrowUp:i-1,Home:0,End:list.length-1}[e.key]
 if(i<0||k===undefined)return
 e.preventDefault();list[(k+list.length)%list.length].focus()
}

/* Реестр модулей */
const ID_RE=/^[a-z][a-z0-9-]{1,31}$/,TONE_RE=/^(\d{1,3}) (\d{1,3}) (\d{1,3})$/,DEEP_RE=/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i,SCENE_RE=/^[a-z][a-z0-9-]{0,31}$/
const str=(v,max)=>typeof v==='string'?v.slice(0,max):''
function register(m){
 try{
  if(!m||typeof m!=='object'||!ID_RE.test(m.id)||modules.has(m.id)||pages.some(p=>p.id===m.id)||!moduleSections[m.section]||typeof m.mount!=='function')throw Error('bad')
  const tone=TONE_RE.exec(typeof m.tone==='string'?m.tone:'')
  const mod={
   id:m.id,title:str(m.title,60)||m.id,section:m.section,order:Number.isFinite(m.order)?m.order:0,
   icon:typeof m.icon==='string'&&ICON_RE.test(m.icon)?m.icon:'shield',
   scene:SCENE_RE.test(m.scene)?m.scene:m.id,
   tone:tone&&tone.slice(1).every(n=>Number(n)<=255)?tone[0]:null,
   deep:DEEP_RE.test(m.deep)?m.deep:null,
   description:str(m.description,400),
   /* Модули описывают возможности двумя способами: [значок, текст] и {icon, title}. Принимаются оба. */
   features:(Array.isArray(m.features)?m.features:[]).map(f=>Array.isArray(f)?f:f&&typeof f==='object'?[f.icon,f.title]:null).filter(f=>f&&typeof f[1]==='string'&&f[1]).slice(0,4).map(f=>[f[0],f[1].slice(0,80)]),
   tools:(Array.isArray(m.tools)?m.tools:[]).filter(t=>t&&typeof t.title==='string').slice(0,8).map(t=>({title:t.title.slice(0,60),text:str(t.text,160),icon:t.icon})),
   smart:typeof m.smart==='function'?m.smart:null,mount:m.mount}
  modules.set(mod.id,mod)
  pages.push({id:mod.id,title:mod.title,icon:mod.icon,section:moduleSections[mod.section],scene:mod.scene,order:mod.order,module:mod})
 }catch{console.warn('LocalShield: описание модуля отклонено',typeof m?.id==='string'?m.id.slice(0,32):'');return}
 renderNav()
 if(state)paint()
}
function apiFor(m){
 if(apis.has(m.id))return apis.get(m.id)
 const active=()=>pages[page]?.module===m&&!overview
 const api=Object.freeze({
  call:(method,payload)=>typeof method==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(method)?Promise.resolve().then(()=>call(m.id+'.'+method,payload)):Promise.reject(Error('bad')),
  el:(tag,text,cls)=>el(tag,text,cls),
  button:(text,fn,cls)=>button(text,typeof fn==='function'?safe(fn):null,cls),
  icon:d=>icon(d),bytes,date,
  detail:(...nodes)=>{if(active())nodes.length?showDetail(nodes):moduleDetail(m)},
  dock:o=>{if(active())o&&typeof o==='object'?setDock({...o,icon:o.icon||m.icon}):moduleDock(m)},
  note:t=>{if(active())$('note').textContent=String(t??'').slice(0,300)},
  go:x=>go(x),
  get platform(){return platform()},
  get demo(){return !!state?.demo}})
 apis.set(m.id,api);return api
}
function unmount(){
 if(!mounted)return
 const m=mounted;mounted=null
 try{if(typeof m.cleanup==='function')m.cleanup()}catch{console.warn('LocalShield: ошибка очистки модуля',m.id)}
 m.host.remove()
}
function applyTone(mod){
 const s=document.body.style
 if(mod?.tone)s.setProperty('--tone',mod.tone);else s.removeProperty('--tone')
 if(mod?.deep)s.setProperty('--deep',mod.deep);else s.removeProperty('--deep')
}

/* Правая панель и плеер действий */
function showDetail(nodes){const box=$('detail');box.replaceChildren(...nodes.map(n=>n instanceof Node?n:el('p',String(n))));box.scrollTop=0}
let dockKey='',dockRefs=null
function setDock(o){
 const dock=$('dock'),more=(Array.isArray(o.more)?o.more:[]).filter(x=>x&&typeof x.run==='function').slice(0,3)
 const key=[o.icon,o.title,o.cta,more.map(x=>x.text).join('|')].join('\n')
 if(key!==dockKey||!dock.firstChild){
  dockKey=key
  dock.classList.toggle('has-rescan',o.cta==='Проверить снова'||o.cta==='Проверить')
  const label=el('div','','label'),meter=el('progress','','ls-meter'),extra=el('div','','more-actions')
  meter.max=1;meter.setAttribute('aria-label','Ход выполнения')
  label.append(el('strong',o.title),el('small',''),meter)
  const nodes=[icon(o.icon||'shield'),label]
  const primary=o.cta&&typeof o.run==='function'?button(String(o.cta),null,'primary'):null
  if(primary)nodes.push(primary)
  for(const x of more)extra.append(button(String(x.text),null,'ghost'))
  if(more.length)nodes.push(extra)
  dock.replaceChildren(...nodes)
  dockRefs={sub:label.querySelector('small'),meter,primary,more:[...extra.children]}
 }
 dockRefs.sub.textContent=o.sub??''
 if(dockRefs.primary)dockRefs.primary.onclick=safe(o.run)
 dockRefs.more.forEach((b,i)=>b.onclick=safe(more[i].run))
 const p=o.progress,meter=dockRefs.meter
 meter.hidden=!(p===true||Number.isFinite(p))
 if(Number.isFinite(p))meter.value=Math.min(1,Math.max(0,p));else meter.removeAttribute('value')
}
const undoMore=()=>state?.undo?[{text:'Отменить исправление',run:()=>action('undo')}]:[]

function inspect(id){
 chosen=id
 const a=state.rows.find(x=>x.id===id),box=$('detail')
 box.replaceChildren();$('note').textContent=''
 box.scrollTop=0
 for(const b of $('list').children)b.classList.toggle('chosen',b.dataset.id===id)
 const task=(title,sub,cta,fn,more=undoMore())=>setDock({icon:a?pages[group(a)].icon:'shield',title,sub,cta,run:fn,more})
 if(!a&&state.rows.length){box.append(el('h2','Нет результатов'),el('p','Выберите другой раздел или повторите проверку.'));task('Проверка устройства','Обновить результаты','Проверить снова',scan);return}
 if(!a){
  box.append(icon('shield'),el('h2','С чего начать'),el('p','Нажмите «Начать проверку». LocalShield прочитает настройки и проверит подписи приложений.'),el('p','Изменения требуют подтверждения. Проверка работает без ИИ.'))
  task('Проверка устройства','Без изменения настроек',state.rows.length?'Проверить снова':'Начать проверку',scan);return
 }
 const auto=a.id==='ext'&&a.level==='warn',undo=a.id==='ext'&&state.undo
 box.append(el('strong',levels[a.level],'ls-chip '+a.level),el('h2',a.title),el('p',a.detail))
 if(a.level!=='ok'||undo){
  box.append(el('h3',auto?'Что изменится':undo?'Можно отменить':'Что делать'),el('p',undo?'Можно вернуть прежний вид имён файлов.':a.tip))
  if(auto||undo){
   const run=()=>action(undo?'undo':'show')
   box.append(el('p',undo?'Нажмите «Отменить исправление» внизу окна.':'Нажмите «Исправить» внизу окна и подтвердите изменение.'))
   setDock({icon:'file',title:a.title,sub:undo?'Показ расширений включён':'Показать полные имена файлов',cta:undo?'Отменить исправление':'Исправить',run,more:[]})
  }else{
   const settings=(state.platform==='macOS'?['fw','disk','gate']:['fw','av']).includes(a.id)
   if(settings&&!state.demo)box.append(button('Открыть настройки',()=>openItem('settings',a.id),'primary'))
   if(a.list?.length){
    box.append(el('p','Проверьте источник и установите актуальную копию с сайта издателя. Затем запустите проверку снова.'))
    a.list.forEach((x,i)=>{
     const item=el('div','','item')
     item.append(el('strong',x.app),el('small',({Revoked:'Сертификат отозван',Unknown:'Нет результата',Legacy:'Устаревший формат',NotSigned:'Без подписи'}[x.status]||'Подпись не подтверждена')))
     if(x.locatable&&!state.demo)item.append(button(state.platform==='macOS'?'Показать в Finder':'Показать в Проводнике',()=>openItem('reveal',i)))
     box.append(item)
    })
   }
   task(a.title,'После ручной проверки','Проверить снова',scan)
  }
 }else{box.append(el('p','Дополнительные действия не нужны.'));task(a.title,'В норме','Проверить снова',scan)}
}
async function openItem(op,id){
 try{await call(op,id);$('note').textContent='После изменений нажмите «Проверить снова».'}
 catch{$('note').textContent='Не удалось открыть. Повторите проверку или откройте вручную.'}
}

/* Навигация */
function go(x){
 const i=typeof x==='number'?x:pages.findIndex(p=>p.id===x)
 if(!Number.isInteger(i)||!pages[i])return false
 if(i===6)overview=true
 page=i;chosen=null;paint();$('scroll').scrollTop=0
 return true
}
function overviewMode(value){overview=value;paint();$('scroll').scrollTop=0}
function openArea(target){overview=false;go(target)}
function setScene(key){
 if(document.body.dataset.scene===key)return false
 document.body.dataset.scene=key;return true
}
function hero(title,text,features,startLabel,startFn,hint,glyph){
 const stage=el('div','','stage'),meta=el('div','','meta')
 stage.append(icon(glyph))
 meta.append(el('h2',title),el('p',text))
 for(const [key,label] of features){const line=el('div',label,'feature');line.prepend(icon(key));meta.append(line)}
 const start=button(startLabel,startFn,'orb')
 start.prepend(icon(startLabel==='Начать проверку'?'scan':glyph))
 start.append(icon('arrow'))
 start.id='start'
 const caption=el('div',hint,'hint')
 caption.id='start-hint';caption.setAttribute('role','status')
 start.setAttribute('aria-describedby',caption.id)
 meta.append(start,caption)
 $('covers').replaceChildren(stage,meta)
 $('list').replaceChildren()
 window.dispatchEvent(new Event('scenechange'))
}

/* Сводка умной проверки */
let summaryRefs=null
function areas(){
 const rows=state?.rows||[],out=[]
 if(rows.length)for(const [i,title] of [[3,'Защита системы'],[4,'Подписи приложений'],[5,'Расширения файлов']]){
  const list=rows.filter(a=>group(a)===i)
  if(!list.length)continue
  const worst=[...list].sort((a,b)=>levelOrder.indexOf(a.level)-levelOrder.indexOf(b.level))[0],bad=list.filter(a=>a.level!=='ok').length
  out.push({key:pages[i].id,target:i,icon:pages[i].icon,title,running:phase==='core',level:worst.level,headline:bad?worst.title:'Все проверки пройдены',detail:bad?'Замечаний: '+bad+' из '+list.length:'Проверок: '+list.length})
 }
 const mods=[...modules.values()].sort((a,b)=>sections.findIndex(s=>s[0]===moduleSections[a.section])-sections.findIndex(s=>s[0]===moduleSections[b.section])||a.order-b.order)
 for(const m of mods){
  const r=smart.get(m.id)
  out.push({key:m.id,target:m.id,icon:m.icon,title:m.title,running:!!r?.running,level:r?.level||'unknown',headline:r?.headline||'Не проверено',detail:r?.detail||'Нажмите «Проверить», чтобы получить результат.'})
 }
 return out
}
function progressInfo(){
 const total=1+modules.size
 let done=phase==='core'?0:1
 for(const m of modules.values()){const r=smart.get(m.id);if(r&&!r.running)done++}
 return {total,done}
}
function fillCard(c,a){
 c.root.dataset.level=a.running?'running':a.level
 c.chip.className='ls-chip '+(a.running?'running':a.level)
 c.chip.textContent=a.running?'Проверяется…':levels[a.level]
 c.headline.textContent=a.running?'Идёт проверка':a.headline
 c.detail.textContent=a.running?'Результат появится здесь.':a.detail
 c.open.onclick=()=>openArea(a.target)
 c.open.setAttribute('aria-label','Открыть: '+a.title)
}
function buildSummary(){
 const root=el('section','','summary'),head=el('div','','summary-head'),status=el('small',''),meter=el('progress','','ls-meter'),grid=el('div','','summary-grid')
 meter.max=1;meter.setAttribute('aria-label','Ход проверки по областям')
 root.setAttribute('aria-label','Сводка по областям')
 status.setAttribute('role','status')
 head.append(el('h2','Сводка'),status)
 root.append(head,meter,grid)
 summaryRefs={root,status,meter,grid,cards:new Map(),keys:'',fresh:true}
 refreshSummary()
 summaryRefs.fresh=false
 return root
}
function refreshSummary(){
 const {total,done}=progressInfo()
 const text=checking?(phase==='core'?'Проверяем настройки и подписи…':'Проверено областей: '+done+' из '+total):stamp?'Последняя проверка в '+stamp:''
 if(overview&&page===0&&checking){const hint=document.querySelector('.hint');if(hint)hint.textContent=text}
 $('scan').textContent=checking?'Проверяю…':state?.rows.length?'Проверить снова':'Начать проверку'
 $('scan').disabled=busy||checking
 const r=summaryRefs
 if(!r||!(r.fresh||r.root.isConnected))return
 r.status.textContent=text
 r.meter.hidden=!checking
 if(checking)r.meter.value=done/total
 const list=areas(),keys=list.map(a=>a.key).join('|')
 if(keys!==r.keys){
  r.keys=keys;r.cards.clear()
  r.grid.replaceChildren(...list.map(a=>{
   const root=el('article','','ls-card summary-card'),top=el('div','','top'),chip=el('span','','ls-chip'),headline=el('strong',''),detail=el('p',''),open=button('',null,'card-open')
   top.append(icon(a.icon),el('span',a.title,'area'))
   open.append(icon('chevron'));top.append(open);root.append(top,chip,headline,detail)
   r.cards.set(a.key,{root,chip,headline,detail,open})
   return root
  }))
 }
 for(const a of list)fillCard(r.cards.get(a.key),a)
}
function cleanResult(x){
 if(!x||typeof x!=='object')return {level:'unknown',headline:'Нет данных',detail:'Модуль не ответил. Откройте раздел или повторите проверку.'}
 const level=levelOrder.includes(x.level)?x.level:'unknown'
 return {level,headline:str(x.headline,120)||levels[level],detail:str(x.detail,240)}
}
function withTimeout(p,ms){
 let t
 return Promise.race([p,new Promise((_,no)=>{t=setTimeout(()=>no(Error('timeout')),ms)})]).finally(()=>clearTimeout(t))
}
/* Предел оболочки больше собственных пределов модулей (system — 180 с, apps — 150 с), иначе сводка
   показывала бы «Нет данных», пока модуль ещё считает. Ход по областям виден всё это время. */
const SMART_LIMIT=190000
async function runSmart(){
 const list=[...modules.values()]
 for(const m of list)smart.set(m.id,m.smart?{running:true}:{level:'unknown',headline:'Без быстрой проверки',detail:'Откройте раздел, чтобы посмотреть подробности.'})
 refreshSummary()
 await Promise.all(list.filter(m=>m.smart).map(async m=>{
  let r=null
  try{r=await withTimeout(Promise.resolve().then(()=>m.smart(apiFor(m))),SMART_LIMIT)}catch{r=null}
  smart.set(m.id,cleanResult(r))
  refreshSummary()
 }))
}

/* Отрисовка */
function paint(){
 if(!state){markNav();return}
 const p=pages[page]||pages[0],mod=p.module
 document.body.classList.toggle('overview',overview)
 document.body.classList.toggle('module',!!mod)
 document.body.dataset.page=page
 document.body.dataset.os=state.platform==='macOS'?'mac':'win'
 applyTone(mod)
 const sceneChanged=setScene(p.scene)
 const rows=state.rows,issues=rows.filter(a=>a.level!=='ok'),list=$('list'),art=$('covers')
 $('os').textContent=(state.demo?'Демо · примеры':state.platform)+'  ·  0.5'
 $('ai').hidden=!issues.length||state.demo||!!mod
 markNav()
 $('title').textContent=p.title
 $('sub').textContent=mod?mod.description:rows.length?(state.demo?'Демонстрация  ·  ':'')+'Проверено в '+stamp+'   ·   В норме '+(rows.length-issues.length)+' из '+rows.length+'   ·   Нет данных '+rows.filter(a=>a.level==='unknown').length:'Проверьте настройки защиты и подписи приложений на этом устройстве.'
 refreshSummary()
 art.classList.toggle('tools',page===6)
 if(mod){paintModule(mod,sceneChanged);return}
 unmount()
 if(page===6){paintTools(rows);if(sceneChanged)window.dispatchEvent(new Event('scenechange'));return}
 const info=['Обзор защиты','Замечания','В норме','Защита системы','Подписи приложений','Имена файлов']
 const description=['Проверьте защиту устройства. Изменения потребуют вашего подтверждения.','Узнайте, что требует внимания и как это исправить.','Посмотрите, какие настройки прошли проверку.','Проверьте, какие функции защиты включены на устройстве.','Проверьте цифровые подписи установленных программ.','Полное имя помогает заметить двойное расширение.']
 const features=[
  [['shield','Настройки системы'],['grid','Подписи приложений'],['file','Расширения файлов']],
  [['warn','Приоритет проблемы'],['setup','Рекомендации'],['check','Повторная проверка']],
  [['check','Подтверждённые результаты'],['shield','Состояние защиты']],
  [['shield','Брандмауэр'],['lock','Шифрование диска'],['check',state.platform==='macOS'?'Gatekeeper и SIP':'Defender и Secure Boot']],
  [['grid','Проверка подписей'],['warn','Ошибки сертификатов'],['check','Патч Firefox 162.0.1']],
  [['file','Показ расширений'],['setup','Изменение с подтверждением'],['check','Отмена исправления']]]
 if(overview){
  const extra=page===0&&modules.size?[['setup','Диск, нагрузка и автозапуск']]:[]
  hero(info[page],description[page],[...features[page],...extra],rows.length?'Смотреть результаты':'Начать проверку',()=>rows.length?overviewMode(false):scan(),rows.length?'Последняя проверка в '+stamp:'Без изменения настроек',p.icon)
  return
 }
 const parts=[button('‹  Обзор раздела',()=>overviewMode(true),'back')]
 if(page===0&&(rows.length||checking))parts.push(buildSummary())
 art.replaceChildren(...parts)
 if(sceneChanged)window.dispatchEvent(new Event('scenechange'))
 list.replaceChildren()
 const displayed=rows.filter(a=>!page||(page===1?a.level!=='ok':page===2?a.level==='ok':group(a)===page)).sort((a,b)=>levelOrder.indexOf(a.level)-levelOrder.indexOf(b.level))
 $('heading').textContent=rows.length?'Результаты':'Как это работает'
 if(!rows.length)list.append(el('p','1. Запустите проверку. Она может занять несколько минут.'),el('p','2. Выберите результат, чтобы увидеть инструкцию справа.'),el('p','3. Нажмите «Исправить» для доступных изменений или выполните ручные шаги.'))
 else if(!displayed.length)list.append(el('p','В этом разделе нет результатов.','ls-empty'))
 for(const a of displayed){
  const b=el('div','','entry');b.dataset.id=a.id
  const col=button('',()=>inspect(a.id),'select')
  col.append(el('strong',a.title),el('small',a.detail))
  const fix=page!==5&&a.id==='ext'&&a.level==='warn'
  const dot=el('span','●',a.level);dot.setAttribute('role','img');dot.setAttribute('aria-label',levels[a.level])
  b.append(dot,col,button(fix?'Исправить':page===5?'Подробнее':a.level==='ok'?'Подробнее':'Что делать',()=>{inspect(a.id);if(fix)return action('show');$('detail').focus()},fix?'primary':'more'));list.append(b)
 }
 inspect(displayed.find(x=>x.id===chosen)?.id||displayed[0]?.id)
}
function moduleDetail(mod){
 const r=smart.get(mod.id),nodes=[icon(mod.icon),el('h2',mod.title),el('p',mod.description)]
 if(r&&!r.running)nodes.push(el('strong',levels[r.level],'ls-chip '+r.level),el('h3',r.headline),el('p',r.detail))
 for(const [k,t] of mod.features){const row=el('div',t,'ls-row');row.prepend(icon(k));nodes.push(row)}
 showDetail(nodes)
}
function moduleDock(mod){
 const r=smart.get(mod.id)
 setDock({icon:mod.icon,title:mod.title,sub:r&&!r.running?r.headline:'Умная проверка всех областей',cta:'Проверить',run:scan,more:undoMore()})
}
function paintModule(mod,sceneChanged){
 const list=$('list')
 $('heading').textContent=''
 list.replaceChildren()
 if(overview){
  unmount()
  const r=smart.get(mod.id)
  hero(mod.title,mod.description,mod.features,({storage:'Открыть хранилище',system:'Показать нагрузку',apps:'К списку программ'})[mod.id]||'Открыть раздел',()=>overviewMode(false),r&&!r.running?r.headline:'Только чтение. Изменения не выполняются без подтверждения.',mod.icon)
  return
 }
 if(sceneChanged)window.dispatchEvent(new Event('scenechange'))
 if(mounted?.id===mod.id&&mounted.host.isConnected)return
 unmount()
 const host=el('div','','ls-host')
 host.dataset.module=mod.id
 $('covers').replaceChildren(button('‹  Обзор раздела',()=>overviewMode(true),'back'),host)
 $('note').textContent=''
 moduleDetail(mod);moduleDock(mod)
 const slot={id:mod.id,host,cleanup:null}
 mounted=slot
 try{
  const c=mod.mount(host,apiFor(mod))
  if(c&&typeof c.then==='function')c.then(fn=>{if(mounted===slot)slot.cleanup=fn;else if(typeof fn==='function')try{fn()}catch{}},()=>broken(host))
  else slot.cleanup=c
 }catch{broken(host)}
}
function broken(host){
 const box=el('div','','ls-empty')
 box.append(el('strong','Раздел временно недоступен'),el('p','Остальные разделы работают. Повторите проверку или откройте раздел позже.'))
 host.replaceChildren(box)
}
function paintTools(rows){
 const art=$('covers'),search=el('input',''),cards=el('div','','cards'),bar=el('div','','ls-toolbar')
 search.type='search';search.placeholder='Поиск инструментов';search.setAttribute('aria-label',search.placeholder)
 const tools=[
  ['shield','Защита системы','Брандмауэр, шифрование и встроенная защита.',3],
  ['grid','Подписи программ','Посмотрите, какие подписи требуют проверки.',4],
  ['file','Расширения','Показ полных имён файлов и отмена изменения.',5],
  ['warn','Замечания','Разберите результаты в порядке приоритета.',1],
  ['check','В норме','Посмотрите успешные проверки.',2],
  ['setup','Локальная модель','Выберите модель Ollama и порт на устройстве.',-1]]
 for(const m of modules.values())for(const t of m.tools)tools.push([t.icon||m.icon,t.title,t.text,m.id,m.title])
 const norm=s=>s.toLowerCase().replace(/ё/g,'е')
 function filter(){
  const q=norm(search.value.trim()),found=[]
  for(const [k,title,text,target,area] of tools){
   if(!norm(title+' '+text+' '+(area||'')).includes(q))continue
   const card=el('article','')
   const open=typeof target==='string'?()=>openArea(target):target<0?()=>$('model').click():()=>{overview=!rows.length;go(target)}
   card.append(icon(k),el('strong',title),el('p',text))
   if(area)card.append(el('span',area,'ls-chip'))
   const launch=button('',open,'card-open')
   launch.append(icon('arrow'))
   launch.setAttribute('aria-label',(target===-1?'Настроить ':'Открыть ')+title)
   card.append(launch)
   card.onclick=e=>{if(!launch.contains(e.target))launch.click()}
   found.push(card)
  }
  if(!found.length)found.push(el('p','Ничего не найдено','ls-empty'))
  cards.replaceChildren(...found)
 }
 search.oninput=filter
 search.onkeydown=e=>{if(e.key==='Escape'&&search.value){search.value='';filter();e.stopPropagation()}}
 filter()
 bar.append(el('h2','Инструменты'),search)
 art.replaceChildren(bar,el('p','Быстрый доступ к проверкам, разделам и настройкам LocalShield.'),cards)
 $('list').replaceChildren()
}

/* Действия ядра: проверка, исправление и откат расширений, ИИ */
async function action(op){
 if(busy)return false
 busy=true
 const off=[...document.querySelectorAll('button')].filter(b=>!b.disabled)
 off.forEach(b=>b.disabled=true)
 document.body.setAttribute('aria-busy','true')
 $('note').textContent=op==='ai'?'Проверяем приоритет через Ollama…':''
 let ok=false
 try{
  if(op==='ai'){const id=await call('ai',$('name').value,Number($('port').value));page=0;chosen=id;paint();$('note').textContent='ИИ выбрал эту проверку первой.'}
  else{
   const prev=state?.undo
   state=await call(op)
   if(op==='scan'){stamp=new Date().toLocaleTimeString('ru-RU');chosen=null;overview=false;phase='modules';$('scroll').scrollTop=0}
   if(op==='show'||op==='undo'){page=5;chosen='ext'}
   paint()
   if(op==='show'||op==='undo')$('note').textContent=prev===state.undo?'Действие отменено.':state.undo?'Исправлено. Настройка проверена.':'Прежняя настройка восстановлена.'
  }
  ok=true
 }catch{
  $('note').textContent=op==='ai'?'Модель недоступна или ответ отклонён.':'Операция не подтверждена. Повторите проверку.'
  const start=$('start'),hint=document.querySelector('.hint')
  if(op==='scan'&&overview){if(start){start.textContent='Повторить';start.removeAttribute('aria-busy')};if(hint)hint.textContent='Проверка прервана. Попробуйте снова.'}
  else if(op==='scan'){$('title').textContent='Проверка прервана';$('sub').textContent='Новые результаты не получены.'}
 }finally{
  busy=false;off.forEach(b=>b.disabled=false)
  document.body.removeAttribute('aria-busy')
  refreshSummary()
 }
 return ok
}
async function scan(){
 if(busy||checking)return
 checking=true;phase='core'
 if(overview){const start=$('start'),hint=document.querySelector('.hint');if(start){start.textContent='Проверяю…';start.setAttribute('aria-busy','true')};if(hint)hint.textContent='Проверяем настройки и подписи программ. Это может занять несколько минут.'}
 $('title').textContent='Проверяем…';$('sub').textContent='Читаем настройки и проверяем цифровые подписи'
 refreshSummary()
 try{
  if(await action('scan')&&modules.size)await runSmart()
 }finally{
  checking=false;phase=''
  refreshSummary()
 }
}

document.addEventListener('keydown',e=>{
 if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='f'&&page===6){const s=document.querySelector('.tools input');if(s){e.preventDefault();s.focus()}}
})
$('detail').tabIndex=-1
$('model').prepend(icon('setup'))
$('scan').onclick=scan;$('ai').onclick=()=>action('ai')
$('model').onclick=()=>document.querySelector('dialog').showModal()
$('close').onclick=()=>document.querySelector('dialog').close()

/* Очередь модулей: забрать уже добавленные и перехватить поздние */
const queue=Array.isArray(window.LSModules)?window.LSModules:[]
window.LSModules=queue
renderNav()
queue.forEach(m=>register(m))
Object.defineProperty(queue,'push',{configurable:true,writable:true,value:(...items)=>{items.forEach(m=>register(m));return Array.prototype.push.apply(queue,items)}})
window.ready=action('state')
