// LocalShield 0.5 — раздел «Приложения». Классический скрипт: только textContent и CSSOM, без HTML-строк и атрибутов стиля.
;(function(){
'use strict'
const ICON={
 apps:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 size:'M4 20h16 M7 16V9 M12 16V4 M17 16v-5',
 clock:'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0 M12 6v6l4 2',
 folder:'M3 6h6l2 2h10v11H3Z',
 search:'M10 4a6 6 0 1 0 0 12 6 6 0 1 0 0-12 M15 15l6 6',
 info:'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0 M12 11v6 M12 7v.2'
}
const SOURCE={
 appstore:['App Store','Обновляется через App Store'],
 system:['Системное','Обновляется вместе с macOS'],
 user:['Установлено вручную','Обновляется самим приложением или с сайта издателя'],
 registry:['Реестр Windows','Обновляется установщиком издателя, Microsoft Store или Windows Update']
}
const KIND={bundle:'Приложение',support:'Данные',cache:'Кеш',prefs:'Настройки',logs:'Журналы',container:'Контейнер',state:'Сохранённое состояние'}
const ARCH={arm64:'Apple Silicon',x86_64:'Intel',universal:'Universal (Apple Silicon и Intel)',i386:'Intel 32-бит',ppc:'PowerPC',other:'Другая','64':'64-разрядный раздел реестра','32':'32-разрядный раздел реестра'}
const SORTS=[['name','По имени'],['size','По размеру'],['date','По дате изменения']]
const OLD=2*365.25*864e5
const POLL=500,SMART_MS=150000,PAGE=200

function plural(n,one,few,many){const a=Math.abs(n)%100,b=a%10;return a>10&&a<20?many:b===1?one:b>1&&b<5?few:many}
const byName=(a,b)=>String(a.name).localeCompare(String(b.name),'ru',{sensitivity:'base',numeric:true})
function sortApps(apps,by){
 const list=apps.slice()
 if(by==='size')list.sort((a,b)=>(typeof b.bytes==='number'?b.bytes:-1)-(typeof a.bytes==='number'?a.bytes:-1)||byName(a,b))
 else if(by==='date')list.sort((a,b)=>(typeof b.mtime==='number'?b.mtime:-1)-(typeof a.mtime==='number'?a.mtime:-1)||byName(a,b))
 else list.sort(byName)
 return list
}
function filterApps(apps,query,source){
 const q=String(query||'').trim().toLowerCase()
 return apps.filter(a=>(source==='all'||a.source===source)&&(!q||[a.name,a.vendor,a.id,a.version].some(x=>typeof x==='string'&&x.toLowerCase().includes(q))))
}
const isStale=(a,now)=>a.source!=='system'&&typeof a.mtime==='number'&&now-a.mtime>OLD

// Опрос status цепочкой setTimeout; stop() снимает таймер и завершает ожидание.
function poller(api,job,onTick){
 let timer=0,stopped=false,finish
 const done=new Promise(r=>{finish=r})
 async function tick(){
  if(stopped)return
  let s
  try{s=await api.call('status',{job})}catch{s={state:'error'}}
  if(stopped)return
  if(onTick)onTick(s)
  if(s.state!=='running'){stopped=true;finish(s);return}
  timer=setTimeout(tick,POLL)
 }
 tick()
 return {done,stop(){if(stopped)return;stopped=true;clearTimeout(timer);finish(null)}}
}

let last=null // последний итог: {result, state}

function smartOf(r,api,now){
 if(!r||!Array.isArray(r.apps))return {level:'unknown',headline:'Приложения: нет данных',detail:'Список приложений получить не удалось. Повторите проверку.'}
 const apps=r.apps,count=apps.length
 if(!count)return {level:'unknown',headline:'Приложения не найдены',detail:r.denied?'Часть каталогов недоступна для чтения.':'В разрешённых каталогах нет приложений.'}
 const top=sortApps(apps.filter(a=>typeof a.bytes==='number'&&a.bytes>0),'size').slice(0,3)
 const old=sortApps(apps.filter(a=>isStale(a,now)),'date').reverse()
 const parts=[]
 if(top.length)parts.push('Крупнейшие: '+top.map(a=>a.name+' ('+api.bytes(a.bytes)+')').join(', ')+'.')
 parts.push(old.length?'Давно не обновлялись (дата изменения старше 2 лет): '+old.length+' — '+old.slice(0,3).map(a=>a.name).join(', ')+(old.length>3?' и др.':'')+'.':'Приложений с датой изменения старше 2 лет нет.')
 if(r.truncated)parts.push('Достигнут лимит обхода — часть размеров неполная.')
 return {level:old.length?'warn':'ok',headline:count+' '+plural(count,'приложение','приложения','приложений')+' · '+api.bytes(r.total&&r.total.bytes||0),detail:parts.join(' ')}
}

const M={
 id:'apps',title:'Приложения',section:'apps',order:30,icon:ICON.apps,scene:'apps',tone:'27 155 255',deep:'#0a2255',
 description:'Установленные программы: версии, источник, размер и связанные данные. Только просмотр — без удаления.',
 features:[{icon:ICON.apps,title:'Список приложений'},{icon:ICON.size,title:'Размеры вместе с данными'},{icon:ICON.clock,title:'Версия, дата и источник'}],
 tools:[
  {id:'apps-list',icon:ICON.apps,title:'Установленные приложения',text:'Версии, издатели и источник обновлений.'},
  {id:'apps-size',icon:ICON.size,title:'Крупные приложения',text:'Сколько места занимают программы и их данные.'},
  {id:'apps-old',icon:ICON.clock,title:'Давно не обновлялись',text:'Приложения с датой изменения старше двух лет.'}
 ],
 sortApps,filterApps,isStale,smartOf,

 async smart(api){
  let lastTick=null,job
  try{job=(await api.call('scan')).job}catch{return smartOf(null,api,Date.now())}
  const p=poller(api,job,s=>{lastTick=s})
  const t=setTimeout(()=>{p.stop();api.call('cancel',{job}).catch(()=>{})},SMART_MS)
  const s=(await p.done)||lastTick
  clearTimeout(t)
  const r=s&&(s.result||s.partial)
  if(r)last={result:r,state:s.state}
  return smartOf(r,api,Date.now())
 },

 mount(host,api){
  const doc=host.ownerDocument||document
  const el=(tag,text,cls)=>{if(api.el)return api.el(tag,text==null?'':String(text),cls);const e=doc.createElement(tag);e.textContent=text==null?'':String(text);if(cls)e.className=cls;return e}
  const button=(text,fn,cls)=>{if(api.button)return api.button(text,fn,cls);const b=el('button',text,cls);b.type='button';b.onclick=fn;return b}
  const icon=d=>api.icon?api.icon(d):el('span','')
  const finder=api.platform==='win32'||api.platform==='Windows'?'Показать в Проводнике':'Показать в Finder'
  let alive=true,running=false,job=null,poll=null,progress=0,phase=''
  let data=last?last.result:null,query='',sort='name',source='all',limit=PAGE,chosen=null,token=0,rowsKey='',rows=new Map()

  const root=el('div','','ap-root')
  const count=el('strong','—','ap-count'),total=el('span','','ap-total'),sumNote=el('small','','ap-sum-note')
  const summary=el('section','','ls-card ap-summary')
  const sumText=el('div','','ap-sum-text')
  sumText.append(count,total,sumNote)
  summary.append(icon(ICON.apps),sumText)
  summary.setAttribute('aria-live','polite')

  const toolbar=el('div','','ls-toolbar ap-toolbar')
  const search=doc.createElement('input')
  search.type='search';search.className='ap-search';search.placeholder='Поиск по имени, издателю, версии';search.setAttribute('aria-label','Поиск приложений')
  const select=doc.createElement('select')
  select.className='ap-sort';select.setAttribute('aria-label','Сортировка')
  for(const [v,t] of SORTS){const o=doc.createElement('option');o.value=v;o.textContent=t;select.append(o)}
  const chips=el('div','','ap-chips')
  chips.setAttribute('role','group');chips.setAttribute('aria-label','Источник')
  toolbar.append(search,select)

  const list=el('div','','ap-list')
  list.setAttribute('role','list')
  const empty=el('p','','ls-empty ap-empty')
  const more=button('Показать ещё',()=>{limit+=PAGE;renderList(true)},'ap-more')
  const notice=el('p','LocalShield не удаляет приложения и файлы. Раздел только показывает, что установлено и где лежат данные; удалять — средствами системы.','ap-notice')
  root.append(summary,toolbar,chips,list,empty,more,notice)
  host.append(root)

  search.oninput=()=>{query=search.value;limit=PAGE;renderList(true)}
  select.onchange=()=>{sort=select.value;renderList(true)}

  function sizeText(a){
   if(typeof a.bytes==='number')return (a.partial?'≥ ':'')+api.bytes(a.bytes)
   return running?'считается…':'—'
  }
  function renderSummary(){
   const apps=data?data.apps:[]
   const n=apps.length
   count.textContent=data?n+' '+plural(n,'приложение','приложения','приложений'):'Нет данных'
   total.textContent=data?api.bytes(data.total&&data.total.bytes||0)+(running&&phase==='size'?' и считаем дальше':''):''
   const notes=[]
   if(!data&&!running)notes.push('Нажмите «Проверить», чтобы получить список.')
   if(running)notes.push(phase==='list'?'Составляем список…':'Считаем размеры…')
   if(data&&data.denied)notes.push('Нет доступа: '+data.denied)
   if(data&&data.truncated)notes.push('Достигнут лимит обхода — часть размеров неполная')
   sumNote.textContent=notes.join(' · ')
  }
  function renderChips(){
   const present=new Set((data?data.apps:[]).map(a=>a.source))
   if(source!=='all'&&!present.has(source))source='all'
   const keys=['all',...Object.keys(SOURCE).filter(k=>present.has(k))]
   chips.replaceChildren(...keys.map(k=>{
    const b=button(k==='all'?'Все':SOURCE[k][0],()=>{source=k;limit=PAGE;renderChips();renderList(true)},'ls-chip ap-chip'+(k===source?' ap-on':''))
    b.setAttribute('aria-pressed',String(k===source))
    return b
   }))
   chips.hidden=keys.length<3
  }
  function fill(r,a,max){
   r.size.textContent=sizeText(a)
   r.size.classList.toggle('ap-pending',typeof a.bytes!=='number'&&running)
   r.bar.hidden=typeof a.bytes!=='number'
   if(typeof a.bytes==='number')r.fill.style.width=(max>0?Math.max(1,Math.round(a.bytes/max*100)):0)+'%'
  }
  function renderList(force){
   const apps=data?data.apps:[]
   const shown=sortApps(filterApps(apps,query,source),sort)
   const view=shown.slice(0,limit)
   const max=view.reduce((m,a)=>typeof a.bytes==='number'&&a.bytes>m?a.bytes:m,0)
   const key=view.map(a=>a.ref).join('|')
   more.hidden=shown.length<=limit
   empty.hidden=!!view.length
   empty.textContent=!data?(running?'Составляем список…':'Список появится после проверки.'):apps.length?'Ничего не найдено':'Приложения не найдены'
   if(!force&&key===rowsKey){for(const a of view){const r=rows.get(a.ref);if(r)fill(r,a,max)}return}
   rowsKey=key;rows=new Map()
   const now=Date.now()
   list.replaceChildren(...view.map(a=>{
    const row=button('',()=>select_(a.ref),'ls-row ap-row'+(a.ref===chosen?' ap-chosen':''))
    row.setAttribute('role','listitem');row.dataset.ref=a.ref
    const main=el('span','','ap-main'),side=el('span','','ap-side')
    const meta=[a.version?'Версия '+a.version:'Версия не указана',a.vendor].filter(Boolean).join(' · ')
    main.append(el('strong',a.name,'ap-name'),el('small',meta,'ap-meta'))
    const size=el('span','','ap-size'),bar=el('span','','ls-meter ap-bar'),fillEl=el('i','','ap-fill')
    bar.append(fillEl)
    const date=el('small',typeof a.mtime==='number'?api.date(a.mtime):'Дата неизвестна','ap-date'+(isStale(a,now)?' ap-old':''))
    side.append(size,bar,date)
    row.append(el('span',(a.name||'?').trim().charAt(0).toUpperCase(),'ap-avatar'),main,side)
    const r={size,bar,fill:fillEl}
    rows.set(a.ref,r);fill(r,a,max)
    return row
   }))
  }
  function render(force){renderSummary();renderChips();renderList(force)}

  function dock(){
   if(!alive||!api.dock)return
   if(running)api.dock({title:'Проверка приложений',sub:phase==='list'?'Составляем список…':'Считаем размеры…',cta:'Отмена',run:cancel,progress})
   else api.dock({title:'Приложения',sub:data?data.apps.length+' '+plural(data.apps.length,'приложение','приложения','приложений')+' · '+api.bytes(data.total&&data.total.bytes||0):'Только просмотр, без удаления',cta:data?'Проверить снова':'Проверить',run:start,progress:null})
  }

  function fact(dl,k,v){if(v==null||v==='')return;dl.append(el('dt',k),el('dd',v))}
  function select_(ref){
   chosen=ref
   for(const b of list.children)b.classList.toggle('ap-chosen',b.dataset.ref===ref)
   const a=data&&data.apps.find(x=>x.ref===ref)
   if(!a||!api.detail)return
   const my=++token
   const dl=el('dl','','ap-facts')
   fact(dl,'Версия',a.version||'не указана')
   fact(dl,'Сборка',a.build)
   fact(dl,'Издатель',a.vendor)
   fact(dl,'Идентификатор',a.id)
   fact(dl,'Источник',SOURCE[a.source]?SOURCE[a.source][0]:a.source)
   fact(dl,'Обновления',SOURCE[a.source]&&SOURCE[a.source][1])
   fact(dl,'Архитектура',a.arch&&(ARCH[a.arch]||a.arch))
   fact(dl,'Изменено',typeof a.mtime==='number'?api.date(a.mtime):null)
   fact(dl,'Размер',sizeText(a))
   const fresh=el('p','Актуальность версии не проверяется: LocalShield работает без сети и каталога обновлений.','ap-hint')
   const rel=el('div','','ap-related'),sum=el('p','Считаем связанные файлы…','ap-together')
   rel.append(el('p','Ищем папки с точным совпадением имени или идентификатора…','ap-hint'))
   const noDel=el('p','Удаления нет: LocalShield только показывает, где лежат файлы.','ap-notice')
   const head=[el('h2',a.name),dl,fresh]
   if(a.locatable&&!api.demo)head.push(button(finder,()=>reveal(a.ref),'ap-reveal'))
   api.detail(...head,el('h3','Связанные файлы'),rel,sum,noDel)
   api.call('details',{ref}).then(d=>{
    if(!alive||my!==token)return
    rel.replaceChildren()
    const items=Array.isArray(d&&d.related)?d.related:[]
    if(!items.length)rel.append(el('p','Связанных папок не найдено.','ls-empty'))
    for(const x of items){
     const it=el('div','','ls-row ap-rel')
     const txt=el('span','','ap-main')
     txt.append(el('strong',KIND[x.kind]||x.kind),el('small',x.label,'ap-meta'))
     const side=el('span','','ap-side')
     if(x.private)side.append(el('small','Личные данные — не открываем','ap-private'))
     else{
      side.append(el('span',typeof x.bytes==='number'?(x.partial?'≥ ':'')+api.bytes(x.bytes):'—','ap-size'))
      if(typeof x.files==='number')side.append(el('small',x.files+' '+plural(x.files,'файл','файла','файлов'),'ap-date'))
     }
     it.append(txt,side)
     if(x.ref&&!x.private&&!api.demo)it.append(button(finder,()=>reveal(x.ref),'ap-reveal'))
     rel.append(it)
    }
    sum.textContent='Занимает вместе с данными: '+api.bytes(typeof d.bytes==='number'?d.bytes:0)+(d.truncated?' (не меньше — достигнут лимит)':'')
    if(d.denied)sum.textContent+=' · нет доступа: '+d.denied
   }).catch(()=>{
    if(!alive||my!==token)return
    rel.replaceChildren(el('p','Не удалось получить сведения. Повторите проверку.','ls-empty'))
    sum.textContent=''
   })
  }
  function reveal(ref){
   if(api.demo)return
   api.call('reveal',{ref}).catch(()=>{if(alive&&api.note)api.note('Не удалось показать. Повторите проверку.')})
  }

  async function start(){
   if(running||!alive)return
   running=true;progress=0;phase='list';chosen=null;token++
   if(api.detail)api.detail(el('h2','Проверяем приложения'),el('p','Сначала список, затем размеры. Ничего не удаляется и не запускается.'))
   render(true);dock()
   try{job=(await api.call('scan')).job}catch{running=false;if(alive){render(true);dock();if(api.note)api.note('Проверка не запустилась.')};return}
   if(!alive){api.call('cancel',{job}).catch(()=>{});return}
   poll=poller(api,job,s=>{
    if(!alive)return
    progress=typeof s.progress==='number'?s.progress:progress
    phase=s.phase||phase
    const seen=s.result||s.partial
    if(seen){data=seen;running=s.state==='running';render(false)}
    dock()
   })
   const s=await poll.done
   poll=null;running=false
   if(!alive)return
   if(s&&(s.result||s.partial))data=s.result||s.partial
   if(data)last={result:data,state:s&&s.state}
   render(true);dock()
   if(api.note){
    if(!s||s.state==='error')api.note('Проверка прервана с ошибкой. Показаны полученные данные.')
    else if(s.state==='cancelled')api.note('Проверка отменена. Показаны полученные данные.')
    else api.note('Готово: '+data.apps.length+' '+plural(data.apps.length,'приложение','приложения','приложений')+' · '+api.bytes(data.total.bytes))
   }
  }
  function cancel(){if(running&&job)api.call('cancel',{job}).catch(()=>{})}

  render(true);dock()
  if(api.detail)api.detail(el('h2','Приложения'),el('p',data?'Выберите приложение, чтобы увидеть сведения и связанные файлы.':'Нажмите «Проверить». LocalShield прочитает список программ и посчитает их размер.'),el('p','Удаления нет: раздел только показывает.','ap-notice'))

  return function cleanup(){
   alive=false
   if(poll)poll.stop()
   if(running&&job)api.call('cancel',{job}).catch(()=>{})
   running=false
   root.remove()
  }
 }
}
;(window.LSModules=window.LSModules||[]).push(M)
})()
