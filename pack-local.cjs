'use strict'
// Локальная упаковка LocalShield (QA-REPORT D13). Только для разработчика, в приложение не входит.
//
//   node pack-local.cjs [--platform=darwin|win32] [--arch=arm64|x64] [--list]
//
// 1. Собирает ядро Rust (native/) для целевой пары: cargo build --release --target <triple>.
// 2. Проверяет, что бинарь именно под эту ОС и архитектуру (Mach-O / PE, тип процессора).
// 3. Копирует в промежуточный каталог build/.stage/<platform>-<arch>/app ТОЛЬКО файлы из белого
//    списка PUBLIC и модули ES, на которые ссылается scene.js (three). Логи, документы, тесты,
//    native/ (с target/), docs/, .github/, служебные *.md и *.json в пакет не попадают никогда:
//    их просто не копируют, а не исключают шаблоном.
// 4. Упаковывает промежуточный каталог @electron/packager в asar; бинарь ядра кладётся рядом,
//    в Resources/ (macOS) или resources\ (Windows) — там его ищет native-bridge.cjs.
//
// --list печатает состав пакета и выходит, ничего не собирая.
// Кросс-ОС упаковка не поддерживается: бинарь ядра линкуется только на своей ОС.
// Другая архитектура на той же ОС — через rustup target add <triple>.

const fs = require('node:fs')
const path = require('node:path')
const {spawnSync} = require('node:child_process')

const ROOT = __dirname
const BUILD = path.join(ROOT, 'build')

// Белый список файлов приложения. Новый файл в пакете — только явной строкой здесь.
const PUBLIC = [
  'main.cjs', 'preload.cjs', 'core.cjs', 'host.cjs', 'native-bridge.cjs', 'ai.cjs',
  'storage.cjs', 'system.cjs', 'apps.cjs',
  'windows.ps1', // core.cjs читает его через path.join(__dirname, 'windows.ps1')
  'index.html', 'style.css', 'storage.css', 'system.css', 'apps.css',
  'ui.js', 'storage-ui.js', 'system-ui.js', 'apps-ui.js', 'scene.js',
]
// Необязательные файлы (лицензии зависимостей): копируются, если есть.
const OPTIONAL = ['node_modules/three/LICENSE']
// Защита от случайного расширения списка: такие файлы в пакет не идут ни при каких условиях.
// Каталоги — только от корня проекта (node_modules/three/build/ законен).
const FORBIDDEN = /^(?:native|test|docs|build|\.github|\.git|\.worktrees)(?:\/|$)|\.(?:log|md|env|local|jsonl|png|lock)$|(?:^|\/)(?:DISPATCH\.json|package-lock\.json)$/i

const TRIPLES = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
}

function fail(msg) {
  const e = new Error(msg)
  e.pack = true
  throw e
}

function args(argv) {
  const o = {platform: process.platform, arch: process.arch, list: false}
  for (const a of argv) {
    const m = /^--(platform|arch)=([a-z0-9]+)$/.exec(a)
    if (m) o[m[1]] = m[2]
    else if (a === '--list') o.list = true
    else fail('неизвестный аргумент: ' + a)
  }
  if (!TRIPLES[o.platform + '-' + o.arch]) fail(`неподдерживаемая пара ${o.platform}-${o.arch}; есть: ${Object.keys(TRIPLES).join(', ')}`)
  return o
}

// Относительный путь внутри ROOT с разделителем '/'; всё, что выходит за ROOT, — ошибка.
function rel(abs) {
  const r = path.relative(ROOT, abs)
  if (!r || r.startsWith('..') || path.isAbsolute(r)) fail('путь вне проекта: ' + abs)
  return r.split(path.sep).join('/')
}

function regular(relPath) {
  const abs = path.join(ROOT, ...relPath.split('/'))
  let st
  try { st = fs.lstatSync(abs) } catch { return null }
  if (!st.isFile()) fail('не обычный файл (симлинк или каталог): ' + relPath)
  return abs
}

const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

// Статические import/export ... from './x.js' и import './x.js' — замыкание по модулям ES.
function esClosure(entry, out) {
  if (out.has(entry)) return
  out.add(entry)
  const src = stripComments(fs.readFileSync(path.join(ROOT, entry), 'utf8'))
  const re = /\b(?:import|export)\s*(?:[\w*{}\s,$]+?\s*from\s*)?['"]([^'"]+)['"]/g
  for (let m; (m = re.exec(src));) {
    const spec = m[1]
    if (!/^\.\.?\//.test(spec)) fail(`${entry}: импорт «${spec}» не относительный — в пакете не разрешится`)
    const target = rel(path.resolve(path.dirname(path.join(ROOT, entry)), spec))
    if (!regular(target)) fail(`${entry}: нет файла ${target}`)
    esClosure(target, out)
  }
}

// Состав пакета: PUBLIC + замыкание scene.js + необязательные. Плюс сверка с index.html и require.
function manifest() {
  const files = new Set()
  for (const f of PUBLIC) {
    if (!regular(f)) fail('нет файла из белого списка: ' + f)
    files.add(f)
  }
  for (const f of PUBLIC.filter(f => /\.js$/.test(f))) {
    if (/^\s*import\b/m.test(stripComments(fs.readFileSync(path.join(ROOT, f), 'utf8')))) esClosure(f, files)
  }
  for (const f of OPTIONAL) if (regular(f)) files.add(f)

  // Всё, что грузит index.html, должно быть в пакете.
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  for (const m of html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']([^"'#?]+)["']/gi)) {
    if (!files.has(m[1])) fail(`index.html ссылается на ${m[1]}, его нет в белом списке`)
  }
  // Все локальные require('./x') из модулей главного процесса — тоже.
  for (const f of [...files].filter(f => /\.cjs$/.test(f))) {
    for (const m of stripComments(fs.readFileSync(path.join(ROOT, f), 'utf8')).matchAll(/require\(\s*['"](\.\/[^'"]+)['"]\s*\)/g)) {
      const target = rel(path.resolve(ROOT, m[1]))
      if (!files.has(target)) fail(`${f} подключает ${target}, его нет в белом списке`)
    }
  }
  for (const f of files) if (FORBIDDEN.test(f)) fail('в белый список попал запрещённый файл: ' + f)
  return [...files].sort()
}

function readPkg() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const electron = pkg.devDependencies && pkg.devDependencies.electron
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version || '')) fail('package.json: version не x.y.z')
  if (!/^\d+\.\d+\.\d+$/.test(electron || '')) fail('package.json: electron должен быть точной версией')
  return {pkg, electron}
}

// Сборка ядра под целевую пару. Сеть cargo использует сам (офлайн — через CARGO_NET_OFFLINE=true).
function buildNative(triple, platform) {
  const manifestPath = path.join(ROOT, 'native', 'Cargo.toml')
  const cargoArgs = ['build', '--release', '--manifest-path', manifestPath, '--target', triple]
  if (fs.existsSync(path.join(ROOT, 'native', 'Cargo.lock'))) cargoArgs.push('--locked')
  console.log('pack: cargo ' + cargoArgs.map(a => a === manifestPath ? 'native/Cargo.toml' : a).join(' '))
  const r = spawnSync('cargo', cargoArgs, {cwd: ROOT, stdio: 'inherit', shell: false, windowsHide: true})
  if (r.error) fail('cargo не запустился: ' + r.error.message)
  if (r.status !== 0) fail(`cargo завершился с кодом ${r.status}` + (triple ? ` (нет цели? rustup target add ${triple})` : ''))
  const name = platform === 'win32' ? 'localshield-native.exe' : 'localshield-native'
  const bin = path.join(ROOT, 'native', 'target', triple, 'release', name)
  let st
  try { st = fs.lstatSync(bin) } catch { fail('после сборки нет бинаря: ' + rel(bin)) }
  if (!st.isFile() || st.size === 0) fail('бинарь ядра пуст или не файл: ' + rel(bin))
  return bin
}

// Бинарь должен соответствовать целевой паре: иначе мост молча уйдёт на запасной путь.
function checkFormat(bin, platform, arch) {
  const fd = fs.openSync(bin, 'r')
  const head = Buffer.alloc(4096)
  let n
  try { n = fs.readSync(fd, head, 0, head.length, 0) } finally { fs.closeSync(fd) }
  if (platform === 'darwin') {
    const cpu = {arm64: 0x0100000c, x64: 0x01000007}[arch]
    if (n < 8 || head.readUInt32LE(0) !== 0xfeedfacf || head.readUInt32LE(4) !== cpu) fail(`бинарь ядра не Mach-O 64 для ${arch}`)
  } else {
    const machine = {x64: 0x8664, arm64: 0xaa64}[arch]
    const pe = n >= 0x40 && head.toString('latin1', 0, 2) === 'MZ' ? head.readUInt32LE(0x3c) : -1
    if (pe < 0 || pe + 6 > n || head.toString('latin1', pe, pe + 4) !== 'PE\0\0' || head.readUInt16LE(pe + 4) !== machine) fail(`бинарь ядра не PE для ${arch}`)
  }
}

function stage(files, pkg, bin, key) {
  const dir = path.join(BUILD, '.stage', key)
  if (!dir.startsWith(BUILD + path.sep)) fail('неверный промежуточный каталог')
  fs.rmSync(dir, {recursive: true, force: true})
  const app = path.join(dir, 'app'), res = path.join(dir, 'res')
  for (const f of files) {
    const to = path.join(app, ...f.split('/'))
    fs.mkdirSync(path.dirname(to), {recursive: true})
    fs.copyFileSync(path.join(ROOT, ...f.split('/')), to)
  }
  // Манифест приложения без скриптов и зависимостей: в пакете node_modules не ставятся, three уже скопирован.
  const manifestOut = {
    name: pkg.name, productName: 'LocalShield', version: pkg.version, description: pkg.description,
    main: pkg.main, license: pkg.license, private: true,
  }
  if (!files.includes(manifestOut.main)) fail('main из package.json не в белом списке: ' + manifestOut.main)
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(manifestOut, null, 2) + '\n')
  fs.mkdirSync(res, {recursive: true})
  const binOut = path.join(res, path.basename(bin))
  fs.copyFileSync(bin, binOut)
  fs.chmodSync(binOut, 0o755)
  return {dir, app, binOut}
}

async function loadPackager() {
  const m = await import('@electron/packager')
  const fn = typeof m.packager === 'function' ? m.packager
    : m.default && typeof m.default.packager === 'function' ? m.default.packager
    : typeof m.default === 'function' ? m.default : null
  if (!fn) fail('@electron/packager: не найдена функция packager (npm ci?)')
  return fn
}

function resourcesDir(appPath, platform) {
  return platform === 'darwin'
    ? path.join(appPath, 'LocalShield.app', 'Contents', 'Resources')
    : path.join(appPath, 'resources')
}

async function main() {
  const o = args(process.argv.slice(2))
  const key = o.platform + '-' + o.arch, triple = TRIPLES[key]
  const files = manifest()
  if (o.list) {
    console.log(files.join('\n'))
    console.log(`+ ядро: native/target/${triple}/release/localshield-native${o.platform === 'win32' ? '.exe' : ''} → resources`)
    return
  }
  if (o.platform !== process.platform) fail(`упаковка ${o.platform} возможна только на ${o.platform}: ядро Rust линкуется на своей ОС`)
  const {pkg, electron} = readPkg()
  const bin = buildNative(triple, o.platform)
  checkFormat(bin, o.platform, o.arch)
  const st = stage(files, pkg, bin, key)
  const [major, minor] = pkg.version.split('.')
  const out = path.join(BUILD, `v${major}.${minor}`)
  const packager = await loadPackager()
  const paths = await packager({
    dir: st.app,
    name: 'LocalShield',
    platform: o.platform,
    arch: o.arch,
    out,
    electronVersion: electron,
    appVersion: pkg.version,
    buildVersion: pkg.version,
    asar: true,
    prune: false, // зависимостей в промежуточном каталоге нет: там только белый список
    overwrite: true,
    extraResource: [st.binOut],
  })
  if (!Array.isArray(paths) || paths.length !== 1) fail('packager вернул неожиданный результат')
  const res = resourcesDir(paths[0], o.platform)
  const packed = path.join(res, path.basename(st.binOut))
  if (!fs.existsSync(packed)) fail('в пакете нет бинаря ядра: ' + path.relative(ROOT, packed))
  if (!fs.existsSync(path.join(res, 'app.asar'))) fail('в пакете нет app.asar')
  fs.rmSync(st.dir, {recursive: true, force: true})
  console.log(`pack: ${path.relative(ROOT, paths[0])} (v${pkg.version}, ${files.length} файлов в asar, ядро в resources)`)
}

main().catch(e => {
  console.error('pack: ' + (e && e.pack ? e.message : (e && e.stack) || e))
  process.exitCode = 1
})
