
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),native=require('./native-bridge.cjs')
const win=process.platform==='win32',sys=path.join(process.env.SystemRoot||'C:\\Windows','System32')
const reg=path.join(sys,'reg.exe'),key='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced'
function run(file,...args){
 return new Promise(done=>require('node:child_process').execFile(file,args,{timeout:file==='/usr/bin/codesign'?12000:65000,windowsHide:true},(e,o,r)=>done({ok:!e,out:o.trim(),err:r.trim(),timeout:e?.killed})))
}
function extState(r){
 if(!r.ok)return !win&&/Could not find key 'AppleShowAllExtensions'|AppleShowAllExtensions.*does not exist/.test(r.err)?'unset':null
 if(win)return /REG_DWORD\s+0x0$/i.test(r.out)?true:/REG_DWORD\s+0x1$/i.test(r.out)?false:null
 return /^(1|true|yes)$/i.test(r.out)?true:/^(0|false|no)$/i.test(r.out)?false:null
}
async function readJs(){return extState(await(win?run(reg,'query',key,'/v','HideFileExt'):run('/usr/bin/defaults','read','NSGlobalDomain','AppleShowAllExtensions')))}
// RUST.md: сначала нативное ядро. null (нет бинаря, тайм-аут, непонятный ответ) → прежнее чтение на JS.
// Мост не бросает исключений и отдаёт только true | false | 'unset' | null, поэтому защита записи в change не слабеет.
async function read(){
 const v=await native.readExtensions()
 return v===null?readJs():v
}
async function write(v){
 const r=await(win?run(reg,'add',key,'/v','HideFileExt','/t','REG_DWORD','/d',v?'0':'1','/f'):run('/usr/bin/defaults',v==='unset'?'delete':'write','NSGlobalDomain','AppleShowAllExtensions',...v==='unset'?[]:['-bool',String(v)]))
 if(!r.ok)throw Error('write')
}
async function change(before,after,get=read,set=write){
 if(![false,true,'unset'].includes(before)||![false,true,'unset'].includes(after)||before===after||await get()!==before)throw Error('stale')
 await set(after)
 if(await get()!==after)throw Error('verify')
}
function row(id,title,value,tip){
 const v=typeof value==='boolean'?value:null
 return {id,title,level:v===null?'unknown':v?'ok':'warn',detail:v===null?'Недостаточно данных':v?'Включено':'Отключено или действует частично',tip}
}
function windowsRows(d){
 return [row('fw','Брандмауэр Windows',d.fw,'Проверьте профиль каждой сети в разделе «Безопасность Windows».'),
 row('disk','Шифрование BitLocker',d.disk,'Проверьте защиту системного диска. Сначала убедитесь, что можете восстановить доступ.'),
 row('av','Microsoft Defender',d.av,'Проверьте защиту в реальном времени. Сторонний антивирус может отключать Defender.'),
 row('boot','Безопасная загрузка',d.boot,'Сверьте состояние Secure Boot в сведениях о системе. Не меняйте UEFI без резервной копии.')]
}
function signatures(list){
 const issues=list.filter(a=>a.status!=='Valid'),rev=issues.some(a=>a.status==='Revoked')
 return {id:'apps',title:'Подписи приложений',level:rev?'high':issues.some(a=>a.status!=='Unknown')?'warn':!list.length||issues.length?'unknown':'ok',detail:'Найдено '+list.length+' · без подтверждения '+issues.length,tip:rev?'Обнаружен отозванный сертификат. Не запускайте отмеченное приложение до проверки у издателя.':'Сверьте источник каждого приложения. Ошибка подписи сама по себе не доказывает заражение.',list:issues.sort((a,b)=>Number(b.status==='Revoked')-Number(a.status==='Revoked'))}
}
async function windows(){
 const r=await run(path.join(sys,'WindowsPowerShell','v1.0','powershell.exe'),'-NoProfile','-NonInteractive','-Command',await fs.readFile(path.join(__dirname,'windows.ps1'),'utf8'))
 let d={};try{if(r.ok)d=JSON.parse(r.out)}catch{}
 return [...windowsRows(d),signatures(Array.isArray(d.apps)?d.apps:[])]
}
async function mac(){
 const rows=await Promise.all([
 ['fw','Брандмауэр macOS','/usr/libexec/ApplicationFirewall/socketfilterfw','--getglobalstate',/enabled/i,/disabled/i,'Системные настройки → Сеть → Брандмауэр. Перед включением проверьте исключения для рабочих программ.'],
 ['disk','Шифрование FileVault','/usr/bin/fdesetup','status',/is On/,/is Off/,'Конфиденциальность и безопасность → FileVault. Сначала проверьте способ восстановления доступа.'],
 ['sip','Целостность системы','/usr/bin/csrutil','status',/status: enabled\./,/status: disabled/,'Проверьте состояние SIP в режиме восстановления macOS.'],
 ['gate','Gatekeeper','/usr/sbin/spctl','--status',/assessments enabled/,/assessments disabled/,'Сверьте настройки запуска загруженных приложений в разделе безопасности.']
 ].map(async ([id,t,p,arg,y,n,tip])=>{let r=await run(p,arg);return row(id,t,!r.ok?null:y.test(r.out)?true:n.test(r.out)?false:null,tip)}))
 const apps=[],deadline=Date.now()+45000
 for(const dir of ['/Applications',path.join(os.homedir(),'Applications')]){
 let entries
 try{entries=await fs.readdir(dir,{withFileTypes:true})}catch(e){if(e.code!=='ENOENT')apps.push({app:'Applications',status:'Unknown'});continue}
 const files=entries.filter(x=>x.isDirectory()&&x.name.endsWith('.app'))
 async function worker(){while(files.length){
 const app=files.shift().name
 if(Date.now()>deadline){apps.push({app,file:path.join(dir,app),status:'Unknown'});continue}
 const r=await run('/usr/bin/codesign','--verify','--strict',path.join(dir,app))
 apps.push({app,file:path.join(dir,app),status:r.ok?'Valid':r.timeout?'Unknown':/CSSMERR_TP_CERT_REVOKED/.test(r.err)?'Revoked':/resource envelope is obsolete/.test(r.err)?'Legacy':r.err?'Review':'Unknown'})
 }}
 await Promise.all([worker(),worker()])
 }
 return [...rows,signatures(apps)]
}
function extension(v){
 const a=row('ext','Расширения файлов',v==='unset'?false:v,'Показать полные имена файлов. Так легче заметить двойное расширение. Может потребоваться повторный вход. Сами файлы останутся без изменений.')
 if(v==='unset')a.detail='Показ всех расширений явно не задан'
 if(v===true)a.detail='Полные имена видны'
 return a
}
async function scan(){
 if(!['darwin','win32'].includes(process.platform))throw Error('platform')
 const rows=await(win?windows():mac()),v=await read()
 return {rows:[...rows,extension(v),await browser()],v}
}
module.exports={scan,extension,windowsRows,signatures,change,read,readJs,extState}


function firefox(version){
 const m=/^162\.0(?:\.(\d+))?$/.exec(String(version))
 const result=row('browser','Патч Firefox · 162.0.1',m?Number(m[1]||0)>=1:null,'Сверка с бюллетенем Mozilla MFSA 2026-142 только для ветки 162.0. Для обновления откройте «О Firefox».')
 result.detail=m?'Установлена версия '+version+' · '+(result.level==='ok'?'порог достигнут':'нужно обновить'):'Нет версии из проверяемой ветки'
 return result
}
async function browser(){
 if(win){
 const r=await psVersion()
 return firefox(r.ok?r.out:null)
 }
 const r=await run('/usr/bin/plutil','-extract','CFBundleShortVersionString','raw','-o','-','/Applications/Firefox.app/Contents/Info.plist')
 return firefox(r.ok?r.out:null)
}
async function psVersion(){
 return run(path.join(sys,'WindowsPowerShell','v1.0','powershell.exe'),'-NoProfile','-NonInteractive','-Command',"(Get-Item -LiteralPath (Join-Path $env:ProgramFiles 'Mozilla Firefox\\firefox.exe')).VersionInfo.ProductVersion")
}
module.exports.firefox=firefox
