// LocalShield · Хранилище: интерфейс раздела. Классический скрипт, регистрация через window.LSModules.
;(()=>{
'use strict'
const MB=1048576
const KIND={video:'Видео',image:'Изображения',audio:'Аудио',archive:'Архивы',document:'Документы',code:'Код',app:'Программы',other:'Прочее'}
const PALETTE={video:'#ff7a59',image:'#ffc145',audio:'#c77dff',archive:'#4cc9f0',document:'#80ed99',code:'#5e9bff',app:'#ff5d8f',other:'#9aa3b5'}
const PHASE={walk:'Обходим папку',dupes:'Ищем дубли',native:'Ищем дубли в нативном ядре',done:'Готово'}
const LIMIT={time:'время анализа (120 с)',entries:'400 000 записей',hash:'объём проверки дублей',native:'лимит нативного ядра'}
const ICON={
 disk:'M3 4h18v7H3Z M3 13h18v7H3Z M7 7.5h.01 M7 16.5h.01 M11 7.5h6 M11 16.5h6',
 map:'M3 3h10v11H3Z M15 3h6v6h-6Z M15 11h6v10h-6Z M3 16h10v5H3Z',
 copy:'M8 8h12v12H8Z M4 16V4h12',
 box:'M12 3 3 7.5v9L12 21l9-4.5v-9Z M3 7.5 12 12l9-4.5 M12 12v9',
 pie:'M11 3a9 9 0 1 0 10 10h-10Z M14 2v8h8a8 8 0 0 0-8-8',
 eye:'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0'}
const SORTS={large:[['size','По размеру'],['date','По дате'],['name','По имени']],installers:[['size','По размеру'],['date','Сначала старые'],['name','По имени']],
 dupes:[['waste','Сколько освободится'],['count','Число копий'],['size','Размер файла']],kinds:[['size','По объёму'],['files','По числу файлов']]}
const TABS=[['large','Крупные'],['dupes','Дубли'],['installers','Загрузки'],['kinds','Типы']]
// Состояние живёт между монтированиями: уход со страницы не теряет результат, но и не опрашивает фон.
const mem={root:null,job:null,status:null,result:null,at:0,opts:{minBytes:50*MB,dupes:true}}

function plural(n,one,few,many){const a=n%10,b=n%100;return a===1&&b!==11?one:a>=2&&a<=4&&(b<12||b>14)?few:many}
const count=n=>Number(n||0).toLocaleString('ru-RU')
function tone(node){
 const v=getComputedStyle(node).getPropertyValue('--tone').trim()
 return /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/.test(v)?v.split(/\s+/).join(','):'255,166,43'
}
function worst(row,side){
 let s=0,mx=0,mn=Infinity
 for(const r of row){s+=r.a;if(r.a>mx)mx=r.a;if(r.a<mn)mn=r.a}
 return Math.max(side*side*mx/(s*s),s*s/(side*side*mn))
}
// Squarified treemap: прямоугольники с соотношением сторон ближе к квадрату.
function squarify(items,x,y,w,h){
 const total=items.reduce((s,i)=>s+i.bytes,0),out=[]
 if(!total||w<1||h<1)return out
 const list=items.map(i=>({i,a:i.bytes/total*w*h}))
 while(list.length){
  const side=Math.min(w,h)
  let row=[],best=Infinity
  while(list.length){const next=[...row,list[0]],r=worst(next,side);if(row.length&&r>best)break;row=next;best=r;list.shift()}
  const thick=row.reduce((s,r)=>s+r.a,0)/side
  let off=0
  for(const r of row){
   const len=r.a/thick
   out.push(w>=h?{x,y:y+off,w:thick,h:len,item:r.i}:{x:x+off,y,w:len,h:thick,item:r.i})
   off+=len
  }
  if(w>=h){x+=thick;w-=thick}else{y+=thick;h-=thick}
 }
 return out
}

async function smart(api){
 let v=null
 try{v=await api.call('volume')}catch{}
 const r=mem.result,name=mem.root?.name
 const tail=r?' Последний анализ «'+name+'»: '+api.bytes(r.root.bytes)+(r.waste?', в дублях до '+api.bytes(r.waste):'')+(r.truncated?' (неполный)':'')+'.':' Чтобы найти крупные файлы и дубли, нажмите «Выбрать папку».'
 if(!v||!(v.total>0))return {level:'unknown',headline:'Нет данных о диске',detail:'Не удалось прочитать объём тома.'+tail}
 const low=v.free/v.total<.1
 return {level:low?'warn':'ok',headline:low?'Мало свободного места':'Свободно '+api.bytes(v.free),detail:'Занято '+api.bytes(v.used)+' из '+api.bytes(v.total)+'.'+tail}
}

function mount(host,api){
 const {el,button}=api
 let alive=true,timer=0,frame=0,tab='large',trail=[],rects=[],hover=null
 const sort={large:'size',installers:'size',dupes:'waste',kinds:'size'}
 const revealLabel=/darwin|mac/i.test(String(api.platform))?'Показать в Finder':'Показать в Проводнике'
 const ico=d=>api.icon(d)
 function meter(label){
  const box=el('div','','ls-meter st-meter'),fill=el('span','','st-fill')
  box.setAttribute('role','progressbar');box.setAttribute('aria-label',label);box.setAttribute('aria-valuemin','0');box.setAttribute('aria-valuemax','100')
  box.append(fill)
  return {box,set(v){const p=Math.max(0,Math.min(1,v||0))*100;fill.style.width=p.toFixed(1)+'%';box.setAttribute('aria-valuenow',String(Math.round(p)))}}
 }
 function heading(d,text){const h=el('h3',text,'st-h');h.prepend(ico(d));return h}

 const wrap=el('div','','st')
 // Том
 const vol=el('section','','ls-card st-volume'),volMeter=meter('Занято на томе'),volText=el('p','Читаем объём тома…','st-muted')
 vol.append(heading(ICON.disk,'Том с домашней папкой'),volMeter.box,volText)
 // Выбор папки
 const pick=el('section','','ls-card st-pick'),pickName=el('strong','','st-name'),pickHint=el('p','','st-muted')
 const minSel=el('select','','st-select'),dupBox=el('input',''),dupLabel=el('label','','st-check')
 for(const [v,t] of [[10*MB,'от 10 МБ'],[50*MB,'от 50 МБ'],[100*MB,'от 100 МБ'],[500*MB,'от 500 МБ'],[1024*MB,'от 1 ГБ']]){const op=el('option',t);op.value=String(v);minSel.append(op)}
 minSel.value=String(mem.opts.minBytes);minSel.setAttribute('aria-label','Порог крупных файлов')
 minSel.onchange=()=>{mem.opts.minBytes=Number(minSel.value)}
 dupBox.type='checkbox';dupBox.checked=mem.opts.dupes;dupBox.onchange=()=>{mem.opts.dupes=dupBox.checked}
 dupLabel.append(dupBox,el('span','Искать дубли'))
 const chooseBtn=button('Выбрать папку',choose),scanBtn=button('Сканировать',scan,'primary')
 const opts=el('div','','ls-toolbar st-opts'),acts=el('div','','st-actions')
 opts.append(el('span','Крупные файлы','st-muted'),minSel,dupLabel);acts.append(chooseBtn,scanBtn)
 pick.append(heading(ICON.box,'Папка для анализа'),pickName,pickHint,opts,acts)
 // Ход сканирования
 const prog=el('section','','ls-card st-progress'),progText=el('p','','st-muted'),progMeter=meter('Ход анализа'),cancelBtn=button('Отменить',cancel)
 prog.append(heading(ICON.eye,'Идёт анализ'),progMeter.box,progText,cancelBtn)
 // Итог
 const summary=el('div','','st-summary')
 // Карта
 const map=el('section','','ls-card st-map'),crumbs=el('nav','','st-crumbs'),canvas=el('canvas','','st-canvas'),caption=el('p','','st-muted st-caption'),legend=el('div','','st-legend')
 crumbs.setAttribute('aria-label','Путь по карте');canvas.setAttribute('role','img');canvas.setAttribute('aria-label','Карта папки: размер блока соответствует объёму')
 map.append(heading(ICON.map,'Карта папки'),crumbs,canvas,caption,legend)
 // Вкладки
 const lists=el('section','','ls-card st-lists'),bar=el('div','','ls-toolbar st-tabs'),sortSel=el('select','','st-select'),pane=el('div','','st-pane')
 sortSel.setAttribute('aria-label','Сортировка')
 sortSel.onchange=()=>{sort[tab]=sortSel.value;paintPane()}
 const tabBtns=TABS.map(([id,t])=>{const b=button(t,()=>{tab=id;paintPane()},'st-tab');b.dataset.tab=id;return b})
 bar.append(...tabBtns,sortSel)
 lists.append(bar,pane)
 const empty=el('div','','ls-empty st-empty')
 empty.append(el('strong','Папка не выбрана'),el('p','LocalShield проанализирует только папку, которую вы выберете. Сканирование ничего не меняет.'))
 wrap.append(vol,pick,prog,summary,empty,map,lists)
 host.append(wrap)

 const ro=new ResizeObserver(schedule);ro.observe(canvas)
 canvas.onclick=e=>{const r=hit(e);if(r)open(r.item)}
 canvas.onmousemove=e=>{
  const r=hit(e)
  if(r===hover)return
  hover=r;canvas.classList.toggle('st-pointer',!!r)
  caption.textContent=r?label(r.item):'Нажмите на блок, чтобы открыть папку.'
 }
 canvas.onmouseleave=()=>{hover=null;caption.textContent='Нажмите на блок, чтобы открыть папку.'}

 api.call('volume').then(v=>{
  if(!alive)return
  if(!v||!(v.total>0)){volText.textContent='Объём тома недоступен.';return}
  volMeter.set(v.used/v.total)
  volText.textContent='Занято '+api.bytes(v.used)+' из '+api.bytes(v.total)+' · свободно '+api.bytes(v.free)
 }).catch(()=>{if(alive)volText.textContent='Объём тома недоступен.'})

 function label(x){
  if(x.closed)return 'Закрытые области: '+x.closed+' — не открывались'
  return x.name+' · '+api.bytes(x.bytes)+(x.file?'':' · '+count(x.files)+' '+plural(x.files,'файл','файла','файлов'))
 }
 function hit(e){
  const b=canvas.getBoundingClientRect(),px=e.clientX-b.left,py=e.clientY-b.top
  return rects.find(r=>px>=r.x&&px<r.x+r.w&&py>=r.y&&py<r.y+r.h)||null
 }
 function schedule(){if(!frame&&alive)frame=requestAnimationFrame(draw)}
 function draw(){
  frame=0
  if(!alive)return
  const w=canvas.clientWidth,h=canvas.clientHeight,dpr=window.devicePixelRatio||1
  if(!w||!h)return
  const pw=Math.round(w*dpr),ph=Math.round(h*dpr)
  if(canvas.width!==pw||canvas.height!==ph){canvas.width=pw;canvas.height=ph}
  const g=canvas.getContext('2d'),rgb=tone(wrap),level=trail[trail.length-1]
  g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,w,h)
  rects=level?squarify((level.children||[]).filter(x=>x.bytes>0),0,0,w,h):[]
  g.font='600 12px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif';g.textBaseline='top'
  rects.forEach((r,i)=>{
   const x=r.item
   g.fillStyle=x.file?PALETTE[x.kind]||PALETTE.other:x.other?'rgba(154,163,181,.45)':'rgba('+rgb+','+Math.max(.35,.9-i*.03)+')'
   g.fillRect(r.x+1,r.y+1,Math.max(0,r.w-2),Math.max(0,r.h-2))
   if(r.w<54||r.h<34)return
   g.fillStyle=x.file?'rgba(10,14,24,.9)':'#fff'
   fit(g,x.name,r.x+8,r.y+7,r.w-16)
   g.globalAlpha=.75;fit(g,api.bytes(x.bytes),r.x+8,r.y+22,r.w-16);g.globalAlpha=1
  })
  if(!rects.length){g.fillStyle='rgba(255,255,255,.6)';g.fillText(level?'Пусто или только мелкие файлы':'',12,12)}
 }
 function fit(g,text,x,y,max){
  if(g.measureText(text).width<=max)return g.fillText(text,x,y)
  let lo=0,hi=text.length
  while(lo<hi){const mid=(lo+hi+1)>>1;if(g.measureText(text.slice(0,mid)+'…').width<=max)lo=mid;else hi=mid-1}
  if(lo)g.fillText(text.slice(0,lo)+'…',x,y)
 }
 async function open(x){
  if(x.closed)return api.note('Закрытые области не открываются: ключи, кошельки, почта и профили браузеров.')
  if(x.other)return api.note('Здесь собраны мелкие элементы. Выберите крупный блок, чтобы углубиться.')
  if(x.file)return show(x)
  if(!x.children&&x.more){
   try{const r=await api.call('children',{ref:x.ref});x.children=r.children}
   catch{return api.note('Уровень недоступен. Запустите анализ заново.')}
  }
  if(!alive)return
  if(!x.children?.length)return api.note('В этой папке нет файлов.')
  trail.push(x);paintMap()
 }
 function paintMap(){
  const level=trail[trail.length-1]
  crumbs.replaceChildren(...trail.map((x,i)=>{
   const b=button(i?x.name:x.name||'Папка',()=>{trail.length=i+1;paintMap()},'st-crumb')
   if(i===trail.length-1)b.setAttribute('aria-current','location')
   return b
  }))
  legend.replaceChildren()
  for(const x of level?.children||[]){
   const b=button('',()=>open(x),'st-key'+(x.closed?' st-closed':''))
   const dot=el('span','','st-dot st-dot-'+(x.file?x.kind:x.closed?'closed':x.other?'other':'dir'))
   b.append(dot,el('span',x.name,'st-key-name'),el('small',x.closed?x.closed+' — не открывались':api.bytes(x.bytes)))
   legend.append(b)
  }
  caption.textContent='Нажмите на блок, чтобы открыть папку.'
  hover=null;schedule()
 }
 function show(x){
  const nodes=[el('h2',x.name),el('p',x.rel?x.rel:'Корень выбранной папки','st-muted')]
  const facts=el('div','','st-facts')
  facts.append(el('span',api.bytes(x.bytes),'ls-chip'))
  if(x.kind)facts.append(el('span',KIND[x.kind]||KIND.other,'ls-chip'))
  if(x.mtime)facts.append(el('span','Изменён '+api.date(x.mtime),'ls-chip'))
  nodes.push(facts)
  if(x.ref&&!api.demo)nodes.push(button(revealLabel,()=>reveal(x.ref),'primary'))
  nodes.push(el('p','Управление копиями доступно во вкладке «Дубли».','st-muted'))
  api.detail(...nodes)
 }
 async function reveal(ref){
  try{await api.call('reveal',{ref});api.note('Файл показан в '+(revealLabel.endsWith('Finder')?'Finder':'Проводнике')+'.')}
  catch{api.note('Не удалось показать файл. Возможно, он перемещён — запустите анализ заново.')}
 }
 function row(f,extra){
  const r=el('div','','ls-row st-row'),main=button('',()=>show(f),'st-main')
  main.append(el('strong',f.name),el('small',f.rel))
  r.append(main)
  if(f.kind)r.append(el('span',KIND[f.kind]||KIND.other,'ls-chip st-kind'))
  if(extra)r.append(extra)
  if(f.bytes!==undefined)r.append(el('span',api.bytes(f.bytes),'st-size'))
  r.append(el('span',api.date(f.mtime),'st-date'))
  if(!api.demo)r.append(button(revealLabel,()=>reveal(f.ref),'st-reveal'))
  if(f.canTrash&&!api.demo){
   const trash=button('В корзину',async()=>{
    trash.disabled=true
    try{
     if(!await api.call('trashDuplicate',{ref:f.ref}))return
     mem.result=null;mem.status=null;trail=[];mem.at=0
     if(alive)paint()
     api.note('Копия в корзине. Для восстановления откройте корзину. Запустите анализ снова.')
    }catch{api.note('Не удалось подтвердить копию или переместить файл. Повторите анализ.')}
    finally{trash.disabled=false}
   })
   r.append(trash)
  }
  return r
 }
 const byName=(a,b)=>a.name.localeCompare(b.name,'ru')
 function paintPane(){
  const r=mem.result
  pane.replaceChildren()
  for(const b of tabBtns)b.setAttribute('aria-pressed',String(b.dataset.tab===tab))
  sortSel.replaceChildren(...SORTS[tab].map(([v,t])=>{const o=el('option',t);o.value=v;return o}))
  sortSel.value=sort[tab]
  if(!r)return
  const s=sort[tab]
  if(tab==='large'||tab==='installers'){
   const list=r[tab].slice().sort(s==='name'?byName:s==='date'?(tab==='installers'?(a,b)=>a.mtime-b.mtime:(a,b)=>b.mtime-a.mtime):(a,b)=>b.bytes-a.bytes)
   pane.append(el('p',tab==='large'?'Файлы от '+api.bytes(mem.lastMin||50*MB)+', до 200 самых крупных.':'Образы дисков и установщики (dmg, pkg, exe, msi, zip, iso) старше 90 дней. Это предпросмотр: LocalShield ничего не удаляет.','st-muted'))
   if(!list.length)pane.append(el('p',tab==='large'?'Файлов крупнее порога нет.':'Старых установщиков не найдено.','ls-empty'))
   for(const f of list)pane.append(row(f))
   return
  }
  if(tab==='dupes'){
   pane.append(el('p','Чтобы убрать копию, выберите папку «Загрузки». Обе копии должны лежать прямо в ней и быть не больше 512 МБ каждая. Сравниваются файлы от 1 МБ по содержимому.','st-note'))
   if(r.engine==='none'){pane.append(el('p','Поиск дублей был выключен. Включите его и запустите анализ снова.','ls-empty'));return}
   if(r.engine==='unavailable'){pane.append(el('p','Поиск дублей недоступен в этой сборке: нет модуля сравнения содержимого. Остальной анализ выполнен.','ls-empty'));return}
   if(!r.dupes.length){pane.append(el('p','Одинаковых файлов не найдено.','ls-empty'));return}
   pane.append(el('strong','Можно освободить до '+api.bytes(r.waste)+', если оставить по одной копии','st-total'))
   const groups=r.dupes.slice().sort(s==='count'?(a,b)=>b.count-a.count||b.waste-a.waste:s==='size'?(a,b)=>b.bytes-a.bytes:(a,b)=>b.waste-a.waste)
   for(const g of groups){
    const card=el('div','','st-group'),head=el('div','','st-group-head')
    head.append(el('strong',g.count+' '+plural(g.count,'копия','копии','копий')+' по '+api.bytes(g.bytes)),el('small','Освободится '+api.bytes(g.waste)+', если оставить одну'))
    card.append(head)
    for(const f of g.items)card.append(row(f,f.newest?el('span','новее','ls-chip st-new'):null))
    pane.append(card)
   }
   return
  }
  const total=r.root.bytes||1
  const kinds=r.kinds.filter(k=>k.files).sort(s==='files'?(a,b)=>b.files-a.files:(a,b)=>b.bytes-a.bytes)
  if(!kinds.length)pane.append(el('p','Файлов нет.','ls-empty'))
  for(const k of kinds){
   const line=el('div','','ls-row st-kind-row'),m=meter(KIND[k.kind]),dot=el('span','','st-dot st-dot-'+k.kind)
   m.set(k.bytes/total)
   const name=el('strong',KIND[k.kind]||k.kind);name.prepend(dot)
   line.append(name,m.box,el('span',api.bytes(k.bytes),'st-size'),el('small',count(k.files)+' '+plural(k.files,'файл','файла','файлов'),'st-date'))
   pane.append(line)
  }
 }
 function paintSummary(){
  const r=mem.result
  summary.replaceChildren()
  if(!r)return
  const chip=(t,cls)=>summary.append(el('span',t,'ls-chip'+(cls?' '+cls:'')))
  chip('Всего '+api.bytes(r.root.bytes))
  chip(count(r.root.files)+' '+plural(r.root.files,'файл','файла','файлов'))
  chip(count(r.root.dirs)+' '+plural(r.root.dirs,'папка','папки','папок'))
  if(r.waste)chip('В дублях '+api.bytes(r.waste),'st-warn')
  if(r.denied)chip('Нет доступа: '+count(r.denied),'st-warn')
  if(r.skipped)chip('Пропущено: '+count(r.skipped)+(r.symlinks?' (ссылки не раскрываются)':''))
  if(r.closed)chip('Закрытые области: '+r.closed+' — не открывались')
  if(r.cloud)chip('В облаке: '+count(r.cloud)+' — не загружались')
  if(r.truncated)chip('Анализ неполный: '+(LIMIT[String(r.limit).split('-')[0]]||'достигнут лимит'),'st-warn')
  if(mem.at)chip('Проанализировано '+api.date(mem.at))
 }
 function paintProgress(){
  const s=mem.status,running=s?.state==='running'
  prog.hidden=!running
  if(running){
   progMeter.set(s.progress)
   progText.textContent=(PHASE[s.phase]||'Идёт анализ')+' · '+Math.round(s.progress*100)+'%'
  }
  chooseBtn.disabled=scanBtn.disabled=running
  dock()
 }
 function dock(){
  const s=mem.status
  if(s?.state==='running')api.dock({title:'Анализ «'+(mem.root?.name||'папки')+'»',sub:PHASE[s.phase]||'Идёт анализ',cta:'Отменить',run:cancel,progress:s.progress})
  else if(!mem.root)api.dock({title:'Хранилище',sub:'Выберите папку для анализа',cta:'Выбрать папку',run:choose})
  else api.dock({title:mem.root.name,sub:mem.result?'Проанализировано · '+api.bytes(mem.result.root.bytes):'Готово к анализу',cta:mem.result?'Сканировать снова':'Сканировать',run:scan})
 }
 function paint(){
  const r=mem.result
  pickName.textContent=mem.root?mem.root.name:'Папка не выбрана'
  pickHint.textContent=mem.root?'Читается только эта папка. Ключи, кошельки, почта и профили браузеров не открываются.':'Выберите папку в системном окне — другой способ не предусмотрен.'
  scanBtn.textContent=r?'Сканировать снова':'Сканировать'
  empty.hidden=!!mem.root
  map.hidden=lists.hidden=!r
  if(r&&!trail.length)trail=[r.tree]
  paintSummary();paintProgress();paintPane()
  if(r)paintMap()
 }
 async function choose(){
  if(mem.status?.state==='running')return
  try{
   const r=await api.call('choose')
   if(!r)return
   mem.root=r;mem.result=null;mem.status=null;mem.at=0;trail=[]
   if(alive)paint()
  }catch{api.note('Не удалось открыть папку. Выберите другую.')}
 }
 async function scan(){
  if(mem.status?.state==='running')return
  if(!mem.root){await choose();if(!mem.root||!alive)return}
  try{
   const {job}=await api.call('scan',{minBytes:mem.opts.minBytes,dupes:mem.opts.dupes})
   mem.job=job;mem.lastMin=mem.opts.minBytes;mem.status={state:'running',progress:0,phase:'walk'};mem.result=null;trail=[]
   if(alive){paint();poll()}
  }catch{api.note('Анализ не запустился. Повторите или выберите другую папку.')}
 }
 function cancel(){
  if(!mem.job)return
  progText.textContent='Останавливаем…'
  api.call('cancel',{job:mem.job}).catch(()=>{})
 }
 function poll(){clearTimeout(timer);if(alive&&mem.job)timer=setTimeout(tick,400)}
 async function tick(){
  const job=mem.job
  if(!alive||!job)return
  let s
  try{s=await api.call('status',{job})}catch{s={state:'error',progress:0,phase:'done'}}
  if(mem.job!==job)return
  mem.status=s
  if(s.state!=='running'){
   mem.job=null
   if(s.state==='done'){mem.result=s.result;mem.at=Date.now()}
  }
  if(!alive)return
  if(s.state==='running'){paintProgress();poll();return}
  paint()
  if(s.state==='cancelled')api.note('Анализ отменён.')
  else if(s.state==='error')api.note('Анализ прерван. Попробуйте снова или выберите другую папку.')
  else if(s.result?.truncated)api.note('Анализ неполный: сработал лимит. Выберите папку поменьше для точной картины.')
 }

 paint()
 if(mem.job)poll()
 return ()=>{alive=false;clearTimeout(timer);if(frame)cancelAnimationFrame(frame);frame=0;ro.disconnect();wrap.remove()}
}

;(window.LSModules=window.LSModules||[]).push({
 id:'storage',title:'Хранилище',section:'files',order:20,icon:ICON.disk,scene:'storage',tone:'255 166 43',deep:'#2b1908',
 description:'Карта выбранной папки, крупные файлы, дубли и старые установщики. Перемещение дублей из «Загрузок» в корзину с подтверждением.',
 features:[{icon:ICON.map,title:'Карта папки'},{icon:ICON.copy,title:'Дубли по содержимому'},{icon:ICON.box,title:'Старые установщики'}],
 tools:[
  {icon:ICON.map,title:'Карта диска',text:'Что занимает место в выбранной папке.'},
  {icon:ICON.disk,title:'Крупные файлы',text:'Самые большие файлы с датой изменения.'},
  {icon:ICON.copy,title:'Дубли',text:'Одинаковые файлы и сколько места они занимают.'},
  {icon:ICON.pie,title:'Типы файлов',text:'Видео, фото, архивы и другое по объёму.'}],
 smart,mount})
})()
