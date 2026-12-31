'use strict'
// Мост к нативному ядру localshield-native (RUST.md). CommonJS, без electron, без оболочки и сети.
//
// scanFolder(root, {signal}?) → {ok:true, root, files, bytes, skipped, truncated, limit, duplicates, duplicateBytes}
//                              | {ok:false, error}
//   root — абсолютный путь ТОЛЬКО из системного диалога главного процесса.
//   duplicates[].paths — пути ОТНОСИТЕЛЬНО root, разделитель '/', по возрастанию (байтово UTF-8),
//   не больше 50 на группу. Абсолютный путь: path.join(root, rel). В renderer — только rel/ref.
//   duplicateBytes — Σ size × (реальных копий − 1) по возвращённым группам; при обрезке путей
//   (truncated:true, limit:'groups') копий может быть больше, чем paths.length.
//   Ошибки ядра: protocol, bad_root, not_dir, symlink_root, internal.
//   Ошибки моста: native_missing, timeout, protocol, cancelled (по signal).
//   Сканирования выполняются строго по одному (очередь): не больше одного процесса ядра.
// readExtensions() → true (shown) | false (hidden) | 'unset' | null (всё остальное, включая отсутствие бинаря).
// Обе функции асинхронные и не бросают исключений.

//
// hashFile(file, bytes, {size, mtime?, chunk?, halt?, onRead?}) → hex | null — запасной эталон на JS для случаев,
//   когда ядро нельзя вызвать (нет бинаря, в каталоге есть закрытые области или облачные заглушки).
//   SHA-256 первых `bytes` байт потоком: файл открывается только на чтение без перехода по ссылке,
//   после открытия метаданные перепроверяются (как в scan.rs), целиком в память файл не читается.
//   Ошибки fs пробрасываются вызывающему (он ведёт счётчик denied). Всё хеширование содержимого живёт здесь.

const {spawn} = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const crypto = require('node:crypto')

const WIN = process.platform === 'win32'
const NAME = WIN ? 'localshield-native.exe' : 'localshield-native'
const TIMEOUT_MS = 65000
const MAX_IN = 64 * 1024
const MAX_OUT = 4 * 1024 * 1024
const MAX_FILES = 200000
const MAX_GROUPS = 500
const MAX_PATHS = 50
const NATIVE_ERRORS = new Set(['protocol', 'bad_root', 'not_dir', 'symlink_root', 'internal'])
const LIMITS = new Set(['files', 'depth', 'time', 'hash', 'groups'])
const STATES = new Map([['shown', true], ['hidden', false], ['unset', 'unset']])
const SHA256 = /^[0-9a-f]{64}$/
const SCAN_KEYS = ['root', 'files', 'bytes', 'skipped', 'truncated', 'limit', 'duplicates', 'duplicateBytes']

// Фиксированный путь: в пакете — Resources/<NAME> (вне asar), в разработке — сборка cargo --release.
function binaryPath() {
  const packaged = typeof process.resourcesPath === 'string' && __dirname.split(/[\\/]/).includes('app.asar')
  if (packaged) return path.join(process.resourcesPath, NAME)
  // Разработка: сначала cargo build --release, иначе отладочная сборка (cargo build). Оба пути фиксированы.
  const release = path.join(__dirname, 'native', 'target', 'release', NAME)
  if (fs.existsSync(release)) return release
  const debug = path.join(__dirname, 'native', 'target', 'debug', NAME)
  return fs.existsSync(debug) ? debug : release
}

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
const exact = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every(k => own(o, k))
const count = v => Number.isSafeInteger(v) && v >= 0
const isSignal = s => s !== null && typeof s === 'object' && typeof s.aborted === 'boolean' && typeof s.addEventListener === 'function'

// Один запуск ядра. Результат: {out: Buffer} или {error}.
function invoke(request, signal) {
  return new Promise(resolve => {
    let settled = false, child = null, timer = null, size = 0
    const chunks = []
    const onAbort = () => finish({error: 'cancelled'})
    function finish(result) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
      resolve(result)
    }
    let input
    try { input = Buffer.from(JSON.stringify(request) + '\n', 'utf8') } catch { return finish({error: 'protocol'}) }
    if (input.length > MAX_IN) return finish({error: 'protocol'})
    if (signal && signal.aborted) return finish({error: 'cancelled'})
    try {
      child = spawn(binaryPath(), [], {stdio: ['pipe', 'pipe', 'ignore'], shell: false, windowsHide: true})
    } catch {
      return finish({error: 'native_missing'})
    }
    timer = setTimeout(() => finish({error: 'timeout'}), TIMEOUT_MS)
    if (signal) signal.addEventListener('abort', onAbort, {once: true})
    child.on('error', () => finish({error: 'native_missing'}))
    child.stdout.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > MAX_OUT) return finish({error: 'protocol'})
      chunks.push(chunk)
    })
    child.on('close', () => finish({out: Buffer.concat(chunks)}))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

// Строго одна строка UTF-8 (без BOM) с JSON и завершающим '\n'.
function decode(buf) {
  let text
  try { text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(buf) } catch { return undefined }
  if (!text.endsWith('\n')) return undefined
  const line = text.slice(0, -1)
  if (line.includes('\n') || line.includes('\r')) return undefined
  try { return JSON.parse(line) } catch { return undefined }
}

function envelope(msg) {
  if (!isObj(msg) || msg.v !== 1) return {error: 'protocol'}
  if (msg.ok === true && exact(msg, ['v', 'ok', 'data'])) return {data: msg.data}
  if (msg.ok === false && exact(msg, ['v', 'ok', 'error']) && NATIVE_ERRORS.has(msg.error)) return {error: msg.error}
  return {error: 'protocol'}
}

function relPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 32767 || p.includes('\0')) return false
  if (WIN && /[\\:]/.test(p)) return false
  return p.split('/').every(s => s !== '' && s !== '.' && s !== '..')
}

const ascending = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')) < 0

function scanData(d, root) {
  if (!exact(d, SCAN_KEYS) || d.root !== root) return null
  if (!count(d.files) || d.files > MAX_FILES || !count(d.bytes) || !count(d.duplicateBytes)) return null
  const s = d.skipped
  if (!exact(s, ['symlinks', 'denied', 'other']) || !count(s.symlinks) || !count(s.denied) || !count(s.other)) return null
  if (typeof d.truncated !== 'boolean') return null
  if (d.limit === null ? d.truncated : !(typeof d.limit === 'string' && LIMITS.has(d.limit) && d.truncated)) return null
  if (!Array.isArray(d.duplicates) || d.duplicates.length > MAX_GROUPS) return null
  let shown = 0
  const duplicates = []
  for (const g of d.duplicates) {
    if (!exact(g, ['size', 'sha256', 'paths']) || !count(g.size) || g.size === 0) return null
    if (typeof g.sha256 !== 'string' || !SHA256.test(g.sha256)) return null
    if (!Array.isArray(g.paths) || g.paths.length < 2 || g.paths.length > MAX_PATHS) return null
    for (let i = 0; i < g.paths.length; i++) {
      if (!relPath(g.paths[i]) || (i > 0 && !ascending(g.paths[i - 1], g.paths[i]))) return null
    }
    shown += g.size * (g.paths.length - 1)
    if (!Number.isSafeInteger(shown)) return null
    duplicates.push({size: g.size, sha256: g.sha256, paths: g.paths.slice()})
  }
  // Без усечения сумма точная; с усечением реальных копий может быть больше показанных.
  if (d.truncated ? d.duplicateBytes < shown : d.duplicateBytes !== shown) return null
  return {
    root: d.root,
    files: d.files,
    bytes: d.bytes,
    skipped: {symlinks: s.symlinks, denied: s.denied, other: s.other},
    truncated: d.truncated,
    limit: d.limit,
    duplicates,
    duplicateBytes: d.duplicateBytes,
  }
}

function goodRoot(root) {
  return typeof root === 'string' && root.length > 0 && root.length <= 32767 && !root.includes('\0') && path.isAbsolute(root)
}

async function scanOnce(root, signal) {
  if (!goodRoot(root)) return {ok: false, error: 'bad_root'}
  const r = await invoke({v: 1, op: 'scan_folder', root}, signal)
  if (r.error) return {ok: false, error: r.error}
  const m = envelope(decode(r.out))
  if (m.error) return {ok: false, error: m.error}
  const data = scanData(m.data, root)
  return data ? {ok: true, ...data} : {ok: false, error: 'protocol'}
}

let queue = Promise.resolve()

async function scanFolder(root, options) {
  try {
    const signal = isObj(options) && isSignal(options.signal) ? options.signal : null
    const job = queue.then(() => scanOnce(root, signal))
    queue = job.then(() => {}, () => {})
    return await job
  } catch {
    return {ok: false, error: 'protocol'}
  }
}

async function readExtensions() {
  try {
    const r = await invoke({v: 1, op: 'read_extensions'}, null)
    if (r.error) return null
    const m = envelope(decode(r.out))
    if (m.error || !exact(m.data, ['state']) || typeof m.data.state !== 'string') return null
    return STATES.has(m.data.state) ? STATES.get(m.data.state) : null
  } catch {
    return null
  }
}

const CHUNK_MIN = 4096, CHUNK_MAX = 1024 * 1024, CHUNK_DEFAULT = 256 * 1024

async function hashFile(file, bytes, options) {
  const o = isObj(options) ? options : {}
  if (!goodRoot(file) || !count(bytes) || !count(o.size)) return null
  const want = Math.min(bytes, o.size)
  const chunk = Math.min(CHUNK_MAX, Math.max(CHUNK_MIN, count(o.chunk) ? o.chunk : CHUNK_DEFAULT))
  let h
  try {
    h = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    const st = await h.stat()
    if (!st.isFile() || st.size !== o.size) return null
    if (typeof o.mtime === 'number' && Math.round(st.mtimeMs) !== o.mtime) return null
    // Облачная заглушка: размер есть, блоков нет. Чтение вызвало бы загрузку.
    if (process.platform !== 'win32' && st.size > 0 && st.blocks === 0) return null
    const hash = crypto.createHash('sha256'), buf = Buffer.allocUnsafe(Math.max(1, Math.min(chunk, want)))
    let pos = 0
    while (pos < want) {
      if (typeof o.halt === 'function' && o.halt()) return null
      const {bytesRead} = await h.read(buf, 0, Math.min(buf.length, want - pos), pos)
      if (!bytesRead) return null
      hash.update(buf.subarray(0, bytesRead))
      pos += bytesRead
      if (typeof o.onRead === 'function') o.onRead(bytesRead)
    }
    return hash.digest('hex')
  } finally {
    if (h) await h.close().catch(() => {})
  }
}

module.exports = {scanFolder, readExtensions, hashFile}
