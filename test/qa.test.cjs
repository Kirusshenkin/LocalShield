'use strict'
// QA: сквозные проверки контракта storage / system / apps, моста native-bridge, статический разбор исходников.
// Только синтетика. Реальная домашняя папка не читается, сеть и child_process (кроме проверки бинаря моста) не используются.
// Ничего не удаляется: фикстуры в test/.qa-fixture* создаются идемпотентно и остаются на месте.
const t = require('node:test'), a = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const Module = require('node:module'), crypto = require('node:crypto'), os = require('node:os')

const ROOT = path.join(__dirname, '..')
const IDS = ['storage', 'system', 'apps']
const PREFIX = { storage: 'st', system: 'sy', apps: 'ap' }
const HOME = '/qa-synthetic-home/user'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const file = n => path.join(ROOT, n)
const exists = n => fs.existsSync(file(n))
const read = n => fs.readFileSync(file(n), 'utf8')
const need = n => a.ok(exists(n), 'нет файла ' + n)

// ---------- общие помощники ----------

function stripJs(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\'"`\w])\/\/.*$/gm, '$1')
}

function walk(v, fn, p = '$') {
  if (typeof v === 'string') fn(v, p)
  else if (Array.isArray(v)) v.forEach((x, i) => walk(x, fn, p + '[' + i + ']'))
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) { fn(k, p + '.' + k + '(key)'); walk(v[k], fn, p + '.' + k, fn) }
}

const ABS = /^(?:[\\/]|[A-Za-z]:[\\/]|\\\\)/
const EMBED = /(?:^|[\s"'(=:])(?:[A-Za-z]:[\\/]|\/(?:Users|home|var|etc|private|Applications|Library|System|usr|opt|tmp|Volumes|root)\/)/
function leaks(value, extra = []) {
  const bad = [], homes = [HOME, os.homedir(), ...extra].filter(Boolean)
  walk(value, (s, p) => {
    if (ABS.test(s) || EMBED.test(s) || homes.some(h => s.includes(h))) bad.push(p + ' = ' + JSON.stringify(s).slice(0, 80))
  })
  return bad
}

const norm = v => JSON.parse(JSON.stringify(v, (k, x) => (k === 'job' || k === 'ref' ? undefined : x)))
const keysOf = v => { const s = new Set(); (function w(x) { if (Array.isArray(x)) x.forEach(w); else if (x && typeof x === 'object') for (const k of Object.keys(x)) { s.add(k); w(x[k]) } })(v); return s }
const refsOf = v => { const r = []; (function w(x) { if (Array.isArray(x)) x.forEach(w); else if (x && typeof x === 'object') { if (typeof x.ref === 'string') r.push(x); for (const k of Object.keys(x)) w(x[k]) } })(v); return r }
const timers = () => process.getActiveResourcesInfo().filter(x => x === 'Timeout').length

function ctx(over = {}) {
  const calls = { reveal: [], run: [], pick: 0, settings: [] }
  const c = {
    demo: true, platform: 'darwin', home: HOME,
    async pickFolder() { calls.pick++; return null },
    reveal(p) { calls.reveal.push(p) },
    openSettings(k) { calls.settings.push(k) },
    async run(f, args) { calls.run.push([f, args]); return { ok: false, out: '', err: 'qa-stub' } },
    ...over
  }
  return { c, calls }
}

const isBridge = r => /(^|[\\/])native-bridge(\.cjs)?$/.test(r)

// Загружает модуль «с нуля» с перехватом require: electron запрещён, мост можно подменить.
async function using(id, opts, fn) {
  const req = [], orig = Module._load
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(ROOT + path.sep) && !k.includes(path.sep + 'node_modules' + path.sep) && !k.includes(path.sep + 'test' + path.sep)) delete require.cache[k]
  }
  Module._load = function (request, parent) {
    req.push({ request, from: parent && parent.filename })
    if (request === 'electron' || request === 'node:electron') throw new Error('QA: require(electron) запрещён')
    if (opts.bridge && isBridge(request)) return opts.bridge
    return orig.apply(this, arguments)
  }
  try {
    need(id + '.cjs')
    const mod = require(file(id + '.cjs'))
    return await fn(mod, req)
  } finally { Module._load = orig }
}

async function finish(m, job, ms = 5000) {
  const seen = [], end = Date.now() + ms
  for (;;) {
    const s = await m.status({ job })
    seen.push(s)
    if (s.state !== 'running') return { final: s, seen }
    if (Date.now() > end) throw new Error('задание зависло в running: ' + JSON.stringify(s))
    await sleep(5)
  }
}

function checkStatus(s) {
  a.ok(s && typeof s === 'object', 'status не объект')
  a.ok(['running', 'done', 'error', 'cancelled'].includes(s.state), 'state=' + s.state)
  a.ok(typeof s.progress === 'number' && Number.isFinite(s.progress) && s.progress >= 0 && s.progress <= 1, 'progress=' + s.progress)
  a.equal(typeof s.phase, 'string', 'phase не строка')
  if (s.state === 'done') a.ok(s.result && typeof s.result === 'object', 'done без result')
  if (s.state === 'running') a.ok(!('result' in s) || s.result === undefined, 'result у running')
}

const FSN = ['readdir', 'opendir', 'lstat', 'stat', 'open', 'readFile', 'realpath', 'access', 'readlink', 'readdirSync', 'opendirSync', 'lstatSync', 'statSync', 'openSync', 'readFileSync', 'realpathSync', 'accessSync', 'readlinkSync', 'existsSync']
function spyFs() {
  const hits = [], saved = []
  for (const [o, label] of [[fs, 'fs'], [fs.promises, 'fs.promises']]) {
    for (const n of FSN) if (typeof o[n] === 'function') {
      const f = o[n]; saved.push([o, n, f])
      o[n] = function (...x) { hits.push(label + '.' + n); return f.apply(this, x) }
    }
  }
  return { hits, stop() { for (const [o, n, f] of saved) o[n] = f } }
}

async function withLag(fn) {
  let last = Date.now(), max = 0
  const iv = setInterval(() => { const n = Date.now(); max = Math.max(max, n - last - 10); last = n }, 10)
  try { return { r: await fn(), max } } finally { clearInterval(iv) }
}

const memo = new Map()
function runDemo(id, platform = 'darwin', fresh = false) {
  const key = id + ':' + platform
  if (!fresh && memo.has(key)) return memo.get(key)
  const p = using(id, {}, async mod => {
    const { c, calls } = ctx({ platform }), m = mod.create(c)
    const before = timers(), spy = spyFs()
    let out
    try {
      out = await withLag(async () => {
        const s = await m.scan({})
        a.ok(s && s.job !== undefined && s.job !== null, 'scan не вернул {job}')
        return { s, ...(await finish(m, s.job)) }
      })
    } finally { spy.stop() }
    await sleep(60)
    return { m, calls, hits: spy.hits, lag: out.max, final: out.r.final, seen: out.r.seen, before, after: timers(), job: out.r.s.job }
  })
  if (!fresh) memo.set(key, p)
  return p
}

// ---------- фикстуры внутри проекта (идемпотентно, без удаления) ----------

const FIX = path.join(__dirname, '.qa-fixture')
const DEEP = path.join(__dirname, '.qa-fixture-deep')
const ROOTLINK = path.join(__dirname, '.qa-fixture-rootlink')
const A = 'qa-same-content\n', BIG = 70 * 1024
function put(p, buf) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  if (fs.existsSync(p) && Buffer.compare(fs.readFileSync(p), buf) === 0) return
  fs.writeFileSync(p, buf)
}
function bigBuf(tail) { const b = Buffer.alloc(BIG, 0x61); b[BIG - 1] = tail; return b }
let fixInfo
function fixture() {
  if (fixInfo) return fixInfo
  put(path.join(FIX, 'a.txt'), Buffer.from(A))
  put(path.join(FIX, 'sub', 'b.txt'), Buffer.from(A))
  put(path.join(FIX, 'c.txt'), Buffer.from('qa-other-conten\n')) // тот же размер, другое содержимое
  put(path.join(FIX, 'empty.txt'), Buffer.alloc(0))
  put(path.join(FIX, 'empty2.txt'), Buffer.alloc(0))
  put(path.join(FIX, 'big1.bin'), bigBuf(1))
  put(path.join(FIX, 'big2.bin'), bigBuf(2)) // первые 64 КиБ совпадают, хвост нет
  put(path.join(FIX, 'big3.bin'), bigBuf(1))
  let links = 0
  for (const [target, link] of [['a.txt', path.join(FIX, 'link-to-a')], ['..', path.join(FIX, 'sub', 'loop')]]) {
    try { if (!fs.existsSync(link) && !fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(target, link); links++ } catch (e) { if (e.code === 'EEXIST') links++ }
  }
  try { if (!fs.lstatSync(ROOTLINK, { throwIfNoEntry: false })) fs.symlinkSync(FIX, ROOTLINK) } catch (e) { /* нет прав — тест будет пропущен */ }
  let d = DEEP
  for (let i = 0; i < 40; i++) { d = path.join(d, 'd'); if (i % 10 === 0) put(path.join(d, 'f.txt'), Buffer.from('x')) }
  put(path.join(d, 'f.txt'), Buffer.from('x'))
  fixInfo = { links, rootlink: !!fs.lstatSync(ROOTLINK, { throwIfNoEntry: false }), bigBytes: BIG, aBytes: Buffer.byteLength(A) }
  return fixInfo
}
function snapshot(dir) {
  const out = []
  ;(function w(d) {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n), s = fs.lstatSync(p)
      out.push([path.relative(dir, p), s.isSymbolicLink() ? 'l' : s.isDirectory() ? 'd' : 'f', s.size, s.mtimeMs, s.mode])
      if (s.isDirectory()) w(p)
    }
  })(dir)
  return JSON.stringify(out)
}

// ---------- 1. Контракт: экспорт, загрузка без electron, правила ----------

for (const id of IDS) {
  t(`${id}: экспорт {id, create}, загрузка без electron и без запрещённых модулей`, async () => {
    await using(id, {}, async (mod, req) => {
      a.equal(mod.id, id)
      a.equal(typeof mod.create, 'function')
      const bad = req.filter(r => /^(?:node:)?(?:http|https|http2|net|tls|dgram|dns|vm|cluster|child_process)$/.test(r.request) && r.from && r.from.startsWith(ROOT) && !/native-bridge\.cjs$/.test(r.from))
      a.deepEqual(bad, [], 'запрещённые require в модуле')
      const m = mod.create(ctx().c)
      for (const k of ['scan', 'status', 'cancel']) a.equal(typeof m[k], 'function', 'нет метода ' + k)
    })
  })
}
t('storage: есть reveal', async () => { await using('storage', {}, mod => a.equal(typeof mod.create(ctx().c).reveal, 'function')) })

for (const id of IDS) for (const platform of ['darwin', 'win32']) {
  t(`${id}/${platform}: демо — scan → status до done, форма статусов`, async () => {
    const r = await runDemo(id, platform)
    r.seen.forEach(checkStatus)
    a.equal(r.final.state, 'done', 'итог ' + JSON.stringify(r.final).slice(0, 200))
    a.equal(r.final.progress, 1)
    const ps = r.seen.map(s => s.progress)
    a.deepEqual(ps, [...ps].sort((x, y) => x - y), 'progress не монотонен')
  })
  t(`${id}/${platform}: демо без fs, run, pickFolder, reveal, без висящих таймеров, без зависаний цикла событий`, async () => {
    const r = await runDemo(id, platform)
    a.deepEqual(r.hits, [], 'обращения к fs в демо')
    a.deepEqual(r.calls.run, [], 'ctx.run в демо')
    a.equal(r.calls.pick, 0, 'pickFolder в демо')
    a.deepEqual(r.calls.reveal, [], 'reveal в демо')
    a.ok(r.after <= r.before, `таймеры после задания: было ${r.before}, стало ${r.after}`)
    a.ok(r.lag < 250, 'пауза цикла событий, мс: ' + r.lag)
  })
  t(`${id}/${platform}: результат — чистый JSON, числа конечны, без абсолютных путей и домашнего каталога`, async () => {
    const { final, seen } = await runDemo(id, platform)
    for (const s of seen) a.deepEqual(norm(s), JSON.parse(JSON.stringify(norm(s))))
    const res = final.result
    a.deepEqual(JSON.parse(JSON.stringify(res)), res, 'не чистый JSON (undefined, Date, NaN?)')
    a.deepEqual(leaks(seen), [], 'утечка пути в status')
    walk(res, () => {})
    ;(function w(x, k) { if (typeof x === 'number') { a.ok(Number.isFinite(x), 'не число ' + k); if (/(bytes|size|count|files|denied|total|used|free)/i.test(k)) a.ok(x >= 0, 'отрицательное ' + k) } else if (Array.isArray(x)) { a.ok(x.length <= 1000, 'неограниченный список ' + k + ': ' + x.length); x.forEach(y => w(y, k)) } else if (x && typeof x === 'object') for (const q of Object.keys(x)) w(x[q], q) })(res, '$')
  })
}

for (const id of IDS) {
  t(`${id}: демо детерминирован (две новые инстанции и повтор в одной)`, async () => {
    const r1 = await runDemo(id, 'darwin', true), r2 = await runDemo(id, 'darwin', true)
    a.deepEqual(norm(r1.final.result), norm(r2.final.result))
    const s = await r1.m.scan({}), again = await finish(r1.m, s.job)
    a.deepEqual(norm(again.final.result), norm(r1.final.result))
  })
  t(`${id}: форма результата демо (эвристика по ключам)`, async () => {
    const { final } = await runDemo(id)
    const keys = [...keysOf(final.result)].join(' ')
    a.ok(keys.length > 0, 'пустой результат')
    const need = { storage: [/bytes|size/i, /denied/i, /truncated/i], system: [/cpu/i, /mem/i, /disk/i, /proc/i], apps: [/name/i, /version/i] }[id]
    for (const re of need) a.match(keys, re, `нет ключа ${re} среди: ${keys.slice(0, 300)}`)
    for (const it of refsOf(final.result)) {
      a.equal(typeof it.name, 'string', 'у элемента с ref нет name')
      a.ok(!/[\\/]/.test(it.name), 'name содержит разделитель пути: ' + it.name)
      if ('rel' in it) a.ok(typeof it.rel === 'string' && !ABS.test(it.rel), 'rel абсолютный: ' + it.rel)
      a.ok(it.ref.length > 0 && it.ref.length <= 128 && !ABS.test(it.ref) && !/[\\/]/.test(it.ref), 'ref не непрозрачный: ' + it.ref)
    }
  })
  t(`${id}: имена не содержат аргументов командной строки и разделителей пути`, async () => {
    const { final } = await runDemo(id)
    walk(final.result, () => {})
    ;(function w(x) { if (Array.isArray(x)) x.forEach(w); else if (x && typeof x === 'object') { if (typeof x.name === 'string') { a.ok(!/[\\/=]/.test(x.name) && (id === 'apps' || !/(^|\s)--?[A-Za-z]/.test(x.name)), 'подозрительное имя: ' + x.name) } Object.values(x).forEach(w) } })(final.result)
  })
  t(`${id}: неверные типы payload дают Error('bad')`, async () => {
    await using(id, {}, async mod => {
      const m = mod.create(ctx().c), cases = {
        scan: [5, 'x', true],
        status: [5, 'x', { job: 5 }, { job: {} }, { job: null }, { job: [] }],
        cancel: [5, 'x', { job: 5 }, { job: {} }, { job: null }, { job: [] }],
        reveal: [5, 'x', { ref: 5 }, { ref: {} }, { ref: null }, { ref: [] }]
      }
      for (const [meth, list] of Object.entries(cases)) {
        if (typeof m[meth] !== 'function') continue
        for (const p of list) await a.rejects(() => m[meth](p), /bad/, `${meth}(${JSON.stringify(p)})`)
      }
    })
  })
  t(`${id}: reveal с неизвестным ref отклоняется, ctx.reveal не вызывается`, async () => {
    await using(id, {}, async mod => {
      const { c, calls } = ctx(), m = mod.create(c)
      if (typeof m.reveal !== 'function') return
      for (const ref of ['nope', '0', '../../etc/passwd', '/etc/passwd', 'C:\\Windows']) await a.rejects(() => m.reveal({ ref }), undefined, 'ref=' + ref)
      const s = await m.scan({}); await finish(m, s.job)
      await a.rejects(() => m.reveal({ ref: 'qa-unknown-ref' }))
      a.deepEqual(calls.reveal, [])
    })
  })
  t(`${id}: status неизвестного задания не даёт done`, async () => {
    await using(id, {}, async mod => {
      const m = mod.create(ctx().c)
      try { const s = await m.status({ job: 'qa-no-such-job' }); a.notEqual(s.state, 'done') } catch (e) { a.ok(e instanceof Error) }
    })
  })
  t(`${id}: cancel переводит задание в cancelled`, async tc => {
    await using(id, {}, async mod => {
      const m = mod.create(ctx().c), s = await m.scan({})
      const s0 = await m.status({ job: s.job })
      if (s0.state !== 'running') return tc.skip('демо-задание завершается раньше, чем можно отменить; проверка отмены — в тестах storage с управляемым мостом')
      await m.cancel({ job: s.job })
      const { final } = await finish(m, s.job)
      a.equal(final.state, 'cancelled')
      a.equal((await m.status({ job: s.job })).state, 'cancelled', 'состояние не удержалось')
    })
  })
}

// ---------- 2. storage + native-bridge: подменный мост, фикстура ----------

function stubBridge(over = {}) {
  const calls = [], gate = { open: null }
  const b = {
    calls, gate,
    async scanFolder(root) {
      calls.push(root)
      if (gate.open) await gate.open
      return over.reply || {
        ok: true, root, files: 8, bytes: 3 * 70 * 1024 + 48, skipped: { symlinks: 2, denied: 0, other: 0 }, truncated: false, limit: null,
        duplicates: [
          { size: BIG, sha256: 'a'.repeat(64), paths: [path.join(root, 'big1.bin'), path.join(root, 'big3.bin')] },
          { size: Buffer.byteLength(A), sha256: 'b'.repeat(64), paths: [path.join(root, 'a.txt'), path.join(root, 'sub', 'b.txt')] }
        ],
        duplicateBytes: BIG + Buffer.byteLength(A)
      }
    },
    async readExtensions() { return null }
  }
  return b
}

t('storage: сканирование только через native-bridge.scanFolder, путь только из pickFolder', async () => {
  fixture()
  const br = stubBridge()
  await using('storage', { bridge: br }, async mod => {
    const { c, calls } = ctx({ demo: false, home: FIX, pickFolder: async () => FIX })
    const m = mod.create(c), s = await m.scan({ root: '/etc', path: '/etc' })
    const { final } = await finish(m, s.job)
    a.deepEqual(br.calls, [FIX], 'мост получил не путь из диалога: ' + JSON.stringify(br.calls))
    a.equal(final.state, 'done', JSON.stringify(final).slice(0, 200))
    a.deepEqual(leaks(final, [FIX, fs.realpathSync(FIX)]), [], 'утечка пути в результате')
    a.match(JSON.stringify(final.result), /big1\.bin|big3\.bin/)
    a.deepEqual(calls.run, [], 'storage не должен звать ctx.run')
  })
})
t('storage: в демо мост не вызывается', async () => {
  const br = stubBridge()
  await using('storage', { bridge: br }, async mod => {
    const m = mod.create(ctx().c), s = await m.scan({}); await finish(m, s.job)
    a.deepEqual(br.calls, [])
  })
})
t('storage: pickFolder → null не вызывает мост и не оставляет running', async () => {
  const br = stubBridge()
  await using('storage', { bridge: br }, async mod => {
    const m = mod.create(ctx({ demo: false }).c), s = await m.scan({})
    const { final } = await finish(m, s.job)
    a.deepEqual(br.calls, [])
    a.ok(['cancelled', 'error', 'done'].includes(final.state))
  })
})
t('storage: reveal по ref из результата открывает путь внутри корня; чужой ref и ref прошлого scan отклоняются', async () => {
  fixture()
  const br = stubBridge()
  await using('storage', { bridge: br }, async mod => {
    const { c, calls } = ctx({ demo: false, home: FIX, pickFolder: async () => FIX })
    const m = mod.create(c)
    const s1 = await m.scan({}), r1 = (await finish(m, s1.job)).final.result
    const refs = refsOf(r1)
    a.ok(refs.length > 0, 'в результате нет ни одного ref')
    await m.reveal({ ref: refs[0].ref })
    a.equal(calls.reveal.length, 1)
    const real = fs.realpathSync(FIX)
    a.ok(path.isAbsolute(calls.reveal[0]) && (calls.reveal[0] + path.sep).startsWith(real + path.sep), 'reveal вне корня: ' + calls.reveal[0])
    await a.rejects(() => m.reveal({ ref: refs[0].ref + 'x' }))
    a.equal(calls.reveal.length, 1)
    const s2 = await m.scan({}), r2 = (await finish(m, s2.job)).final.result
    if (!refsOf(r2).some(x => x.ref === refs[0].ref)) await a.rejects(() => m.reveal({ ref: refs[0].ref }), undefined, 'ref прошлого scan жив')
  })
})
t('storage: ошибки и truncated моста доходят до результата без падения и без пути', async () => {
  fixture()
  for (const reply of [{ ok: false, error: 'native_missing' }, { ok: false, error: 'timeout' }, { ok: false, error: 'bad_root' }]) {
    const br = stubBridge({ reply })
    await using('storage', { bridge: br }, async mod => {
      const m = mod.create(ctx({ demo: false, pickFolder: async () => FIX }).c), s = await m.scan({})
      const { final } = await finish(m, s.job)
      a.ok(['error', 'done'].includes(final.state), reply.error + ' → ' + final.state)
      a.deepEqual(leaks(final, [FIX]), [], 'утечка пути при ' + reply.error)
    })
  }
  const trunc = stubBridge({ reply: { ok: true, root: FIX, files: 200000, bytes: 1, skipped: { symlinks: 0, denied: 3, other: 0 }, truncated: true, limit: 'files', duplicates: [], duplicateBytes: 0 } })
  await using('storage', { bridge: trunc }, async mod => {
    const m = mod.create(ctx({ demo: false, pickFolder: async () => FIX }).c), s = await m.scan({})
    const { final } = await finish(m, s.job)
    a.equal(final.state, 'done')
    a.match(JSON.stringify(final.result), /"truncated":true/)
    a.match(JSON.stringify(final.result), /"denied":3/)
  })
})
t('storage: cancel во время работы моста → cancelled и остаётся cancelled', async () => {
  fixture()
  const br = stubBridge(); let release; br.gate.open = new Promise(r => { release = r })
  await using('storage', { bridge: br }, async mod => {
    const m = mod.create(ctx({ demo: false, pickFolder: async () => FIX }).c), s = await m.scan({})
    await sleep(20)
    a.equal((await m.status({ job: s.job })).state, 'running')
    await m.cancel({ job: s.job })
    release(); await sleep(30)
    const { final } = await finish(m, s.job)
    a.equal(final.state, 'cancelled')
    await sleep(30)
    a.equal((await m.status({ job: s.job })).state, 'cancelled', 'поздний ответ моста перезаписал cancelled')
  })
})
t('storage: каталог не изменён после сканирования (подменный мост)', async () => {
  fixture()
  const before = snapshot(FIX), br = stubBridge()
  await using('storage', { bridge: br }, async mod => {
    const m = mod.create(ctx({ demo: false, pickFolder: async () => FIX }).c), s = await m.scan({})
    const { final } = await finish(m, s.job)
    await m.reveal({ ref: refsOf(final.result)[0].ref })
  })
  a.equal(snapshot(FIX), before)
})

// ---------- 3. native-bridge и бинарь Rust на фикстуре (нужен собранный бинарь) ----------

let probe
function bridgeProbe() {
  return probe || (probe = (async () => {
    fixture()
    if (!exists('native-bridge.cjs')) return { state: 'nobridge' }
    delete require.cache[file('native-bridge.cjs')]
    const b = require(file('native-bridge.cjs'))
    const r = await b.scanFolder(FIX)
    return { state: r && r.ok ? 'ok' : r && r.error === 'native_missing' ? 'nobinary' : 'fail', b, r }
  })())
}

t('native-bridge: экспорт scanFolder и readExtensions, функции не бросают', async () => {
  need('native-bridge.cjs')
  const b = require(file('native-bridge.cjs'))
  a.equal(typeof b.scanFolder, 'function'); a.equal(typeof b.readExtensions, 'function')
  for (const bad of [undefined, null, 5, {}, 'relative/path', '']) {
    const r = await b.scanFolder(bad)
    a.equal(r.ok, false, 'scanFolder(' + JSON.stringify(bad) + ')'); a.equal(typeof r.error, 'string')
  }
  a.ok([true, false, 'unset', null].includes(await b.readExtensions()))
})
t('native-bridge: без бинаря — native_missing и null; с бинарём — ok', async tc => {
  const p = await bridgeProbe()
  if (p.state === 'nobridge') a.fail('нет native-bridge.cjs')
  a.ok(p.state === 'ok' || p.state === 'nobinary', 'мост вернул ошибку на корректной фикстуре: ' + JSON.stringify(p.r))
  if (p.state === 'nobinary') { a.equal(await p.b.readExtensions(), null); tc.diagnostic('бинарь не собран: проверки эталона пропущены') }
})
t('native-bridge: эталон фикстуры (files, bytes, дубли, симлинки, порядок)', async tc => {
  const p = await bridgeProbe(), info = fixture()
  if (p.state !== 'ok') return tc.skip('нет моста или бинаря: ' + p.state)
  const r = p.r, big = 3 * BIG, small = 3 * Buffer.byteLength(A) // a, b, c — одного размера
  a.equal(r.files, 8)
  a.equal(r.bytes, big + small)
  if (info.links === 2) a.equal(r.skipped.symlinks, 2)
  a.equal(r.truncated, false); a.equal(r.limit, null)
  a.equal(r.duplicates.length, 2, 'группы: ' + JSON.stringify(r.duplicates.map(g => [g.size, g.paths.length])))
  a.deepEqual(r.duplicates.map(g => g.size), [BIG, Buffer.byteLength(A)], 'порядок по убыванию duplicateBytes')
  a.equal(r.duplicates[0].sha256, crypto.createHash('sha256').update(bigBuf(1)).digest('hex'))
  a.equal(r.duplicates[1].sha256, crypto.createHash('sha256').update(A).digest('hex'))
  a.deepEqual(r.duplicates[0].paths.map(x => path.basename(x)), ['big1.bin', 'big3.bin'])
  a.deepEqual(r.duplicates[1].paths.map(x => path.basename(x)), ['a.txt', 'b.txt'])
  a.equal(r.duplicateBytes, BIG + Buffer.byteLength(A))
})
t('native-bridge: сканирование не меняет каталог', async tc => {
  const p = await bridgeProbe(); if (p.state !== 'ok') return tc.skip('нет бинаря: ' + p.state)
  const before = snapshot(FIX); await p.b.scanFolder(FIX); await p.b.scanFolder(FIX)
  a.equal(snapshot(FIX), before)
})
t('native-bridge: симлинк-корень → symlink_root, файл → not_dir, нет каталога → bad_root', async tc => {
  const p = await bridgeProbe(); if (p.state !== 'ok') return tc.skip('нет бинаря: ' + p.state)
  if (fixture().rootlink) a.equal((await p.b.scanFolder(ROOTLINK)).error, 'symlink_root'); else tc.diagnostic('симлинк-корень создать не удалось')
  a.equal((await p.b.scanFolder(path.join(FIX, 'a.txt'))).error, 'not_dir')
  a.equal((await p.b.scanFolder(path.join(FIX, 'no-such-dir'))).error, 'bad_root')
})
t('native-bridge: глубина >32 → truncated и limit=depth', async tc => {
  const p = await bridgeProbe(); if (p.state !== 'ok') return tc.skip('нет бинаря: ' + p.state)
  const r = await p.b.scanFolder(DEEP)
  a.equal(r.ok, true); a.equal(r.truncated, true); a.equal(r.limit, 'depth')
})
t('native-bridge: readExtensions совпадает с core.read, если мост ответил', async tc => {
  const p = await bridgeProbe(); if (p.state === 'nobridge') return a.fail('нет native-bridge.cjs')
  const v = await p.b.readExtensions()
  if (v === null) return tc.diagnostic('мост вернул null (допустимо: откат на JS)')
  const core = require(file('core.cjs')), old = await core.read()
  a.equal(v, old, 'мост=' + v + ', core.read=' + old)
})
t('storage через настоящий мост на фикстуре: без путей, каталог не изменён', async tc => {
  const p = await bridgeProbe(); if (p.state !== 'ok') return tc.skip('нет бинаря: ' + p.state)
  const before = snapshot(FIX)
  await using('storage', {}, async mod => {
    const m = mod.create(ctx({ demo: false, home: FIX, pickFolder: async () => FIX }).c), s = await m.scan({})
    const { final } = await finish(m, s.job, 20000)
    a.equal(final.state, 'done', JSON.stringify(final).slice(0, 200))
    a.deepEqual(leaks(final, [FIX, fs.realpathSync(FIX)]), [])
    a.match(JSON.stringify(final.result), /big1\.bin|big3\.bin/)
  })
  a.equal(snapshot(FIX), before)
})

const BIN = ['release', 'debug'].flatMap(d => ['localshield-native', 'localshield-native.exe'].map(n => path.join(ROOT, 'native', 'target', d, n))).find(p => fs.existsSync(p))
function runBin(input) {
  const r = require('node:child_process').spawnSync(BIN, [], { input, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 5 << 20 })
  return r
}
t('бинарь: мусор, лишнее поле, неверный v/op/тип → protocol; один JSON в одну строку', async tc => {
  if (!BIN) return tc.skip('бинарь native/target/{release,debug} не найден')
  const bad = ['garbage\n', '\n', '', '[]\n', '{"v":1,"op":"scan_folder","root":"/x","extra":1}\n', '{"v":2,"op":"read_extensions"}\n', '{"v":1,"op":"nope"}\n', '{"v":1,"op":"scan_folder","root":5}\n', '{"v":1,"op":"scan_folder"}\n', '{"v":1,"op":"read_extensions","root":"/x"}\n']
  for (const inp of bad) {
    const r = runBin(inp), lines = r.stdout.split('\n').filter(Boolean)
    a.equal(lines.length, 1, 'строк в stdout: ' + lines.length + ' для ' + JSON.stringify(inp))
    a.deepEqual(JSON.parse(lines[0]), { v: 1, ok: false, error: 'protocol' }, JSON.stringify(inp))
  }
  const rel = JSON.parse(runBin('{"v":1,"op":"scan_folder","root":"relative/dir"}\n').stdout)
  a.equal(rel.error, 'bad_root')
  const huge = runBin('{"v":1,"op":"scan_folder","root":"' + 'x'.repeat(70 * 1024) + '"}\n')
  a.equal(JSON.parse(huge.stdout.split('\n')[0]).error, 'protocol', 'ввод >64 КиБ')
})
t('бинарь: корректный запрос возвращает v=1, ok=true и поля data по контракту', async tc => {
  if (!BIN) return tc.skip('бинарь не найден')
  fixture()
  const r = JSON.parse(runBin(JSON.stringify({ v: 1, op: 'scan_folder', root: FIX }) + '\n').stdout)
  a.equal(r.v, 1); a.equal(r.ok, true)
  a.deepEqual(Object.keys(r.data).sort(), ['bytes', 'duplicateBytes', 'duplicates', 'files', 'limit', 'root', 'skipped', 'truncated'])
  a.deepEqual(Object.keys(r.data.skipped).sort(), ['denied', 'other', 'symlinks'])
})

// ---------- 4. Статический разбор ----------

const FS_MUT = '(?:unlink|rm|rmdir|rename|copyFile|cp|truncate|ftruncate|mkdir|mkdtemp|symlink|link|chmod|fchmod|chown|lchown|utimes|futimes|lutimes|write|writeFile|appendFile|createWriteStream|writeSync)'
const RULES_COMMON = [
  ['require(electron)', /require\(\s*['"](?:node:)?electron['"]\s*\)|from\s+['"]electron['"]/],
  ['fetch/XHR/WebSocket/EventSource/sendBeacon', /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b/],
  ['сетевой модуль', /require\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|dns\/promises)['"]\s*\)/],
  ['eval / Function / строка в таймере', /(?<![.\w])eval\s*\(|\bnew\s+Function\b|(?<![.\w])Function\s*\(|set(?:Timeout|Interval)\s*\(\s*['"`]/],
  ['innerHTML и родственники', /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|srcdoc)\b|document\.write(?:ln)?\b|\bDOMParser\b/],
  ['атрибут style', /setAttribute(?:NS)?\s*\([^)]*['"]style['"]|['"]style['"]\s*:|\bstyle\s*:\s*['"`]|\bstyle\s*=\s*['"`\\]/],
  ['внешний URL', /https?:\/\/(?!www\.w3\.org\/)/]
]
const RULES_BACKEND = [
  ...RULES_COMMON,
  ['child_process', /child_process|(?<![.\w])(?:execSync|execFileSync|spawnSync|execFile|spawn|fork)\s*\(/],
  ['изменяющий вызов fs', new RegExp('\\.\\s*' + FS_MUT + '(?:Sync)?\\s*\\(')],
  ['деструктуризация изменяющих функций fs', new RegExp('\\{[^}]*\\b' + FS_MUT + '(?:Sync)?\\b[^}]*\\}\\s*=\\s*require\\(\\s*[\'"](?:node:)?fs(?:/promises)?[\'"]')],
  ['открытие fs на запись', /\.open(?:Sync)?\s*\([^)]*['"`](?:w|a|r\+|wx|ax)['"`]/],
  ['синхронный fs / блокировка цикла', /\b\w+Sync\s*\(/],
  ['setInterval в backend (бесконечные таймеры)', /\bsetInterval\s*\(/],
  ['домашний каталог мимо ctx.home', /os\.homedir|\bhomedir\s*\(|process\.env\.(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)|process\.exit/],
  ['require вне белого списка', /require\(\s*['"](?!(?:node:)?(?:fs|fs\/promises|path|os|crypto|util)['"]|\.\/native-bridge(?:\.cjs)?['"])[^'"]+['"]\s*\)/]
]
const RULES_UI = [
  ...RULES_COMMON,
  ['require/import() в классическом скрипте', /(?<![.\w])require\s*\(|\bimport\s*\(/],
  ['прямой вызов shield мимо api.call', /\b(?:window\.)?shield\s*\./]
]

function violations(text, rules) {
  const s = stripJs(text), out = []
  for (const [name, re] of rules) { const m = re.exec(s); if (m) out.push(name + ': «' + m[0].slice(0, 60) + '» (строка ' + (s.slice(0, m.index).split('\n').length) + ')') }
  return out
}

for (const id of IDS) {
  t(`статика ${id}.cjs: нет удаления/записи/сети/child_process/electron/синхронного fs`, () => {
    need(id + '.cjs'); a.deepEqual(violations(read(id + '.cjs'), RULES_BACKEND), [])
  })
  t(`статика ${id}-ui.js: нет innerHTML, eval, style-атрибутов, сети, require`, () => {
    need(id + '-ui.js'); a.deepEqual(violations(read(id + '-ui.js'), RULES_UI), [])
  })
  t(`статика ${id}-ui.js: регистрация в LSModules, reveal только вне демо, таймеры и rAF имеют очистку`, () => {
    need(id + '-ui.js'); const s = stripJs(read(id + '-ui.js'))
    a.match(s, /LSModules/); a.match(s, /\bmount\b/); a.match(s, /\bsmart\b/)
    a.ok(!/reveal/.test(s) || /api\.demo|\bdemo\b/.test(s), 'reveal без проверки демо')
    a.ok((s.match(/\bsetInterval\b/g) || []).length <= (s.match(/\bclearInterval\b/g) || []).length, 'setInterval без clearInterval')
    a.ok((s.match(/\brequestAnimationFrame\b/g) || []).length === 0 || /\bcancelAnimationFrame\b/.test(s), 'rAF без cancelAnimationFrame')
  })
  t(`статика ${id}-ui.js: классы только ls- и ${PREFIX[id]}-`, () => {
    need(id + '-ui.js'); const s = stripJs(read(id + '-ui.js')), p = PREFIX[id], bad = []
    for (const m of s.matchAll(/(?:className\s*=|class\s*:|classList\.(?:add|toggle|remove)\()\s*(['"`])([^'"`$]*)\1/g)) {
      for (const c of m[2].split(/\s+/).filter(Boolean)) if (!(c.startsWith('ls-') || c.startsWith(p + '-'))) bad.push(c)
    }
    for (const m of s.matchAll(/['"`\s.](?:ls|st|sy|ap)-[a-z0-9-]+/g)) { const c = m[0].replace(/^['"`\s.]/, ''); if (/^(?:st|sy|ap)-/.test(c) && !c.startsWith(p + '-')) bad.push(c) }
    a.deepEqual([...new Set(bad)], [])
  })
  t(`статика ${id}.css: селекторы, keyframes и переменные только со своим префиксом, нет @import/url`, () => {
    need(id + '.css'); a.deepEqual(cssViolations(read(id + '.css'), PREFIX[id]), [])
  })
}

// Корневой класс модуля `.<префикс>` (без дефиса) допустим только точным совпадением; всё остальное — `.ls-*` или `.<префикс>-*`.
function cssViolations(source, p) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, ''), bad = []
  {
    const re = /([^{}]+)\{/g; let m
    while ((m = re.exec(css))) {
      const pre = m[1].trim()
      if (pre.startsWith('@')) {
        const k = /^@(?:-\w+-)?keyframes\s+([\w-]+)/.exec(pre)
        if (k) { if (!k[1].startsWith(p + '-')) bad.push('keyframes ' + k[1]) } else if (!/^@(?:media|supports|container|layer)\b/.test(pre)) bad.push('at-правило ' + pre)
        continue
      }
      if (/^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/.test(pre)) continue
      for (const sel of pre.split(',').map(x => x.trim()).filter(Boolean)) {
        const cls = sel.match(/\.[\w-]+/g) || []
        if (!cls.length) bad.push('селектор без класса: ' + sel)
        if (/#[\w-]/.test(sel)) bad.push('id в селекторе: ' + sel)
        for (const c of cls) if (!(c === '.' + p || c.startsWith('.ls-') || c.startsWith('.' + p + '-'))) bad.push('чужой класс ' + c + ' в «' + sel + '»')
      }
    }
    const own = [...css.matchAll(/(--[\w-]+)\s*:/g)].map(x => x[1]).filter(n => !n.startsWith('--' + p + '-'))
    bad.push(...own.map(n => 'чужая переменная объявлена: ' + n))
    const tokens = new Set(['--tone', '--deep', '--line', '--muted', '--glass', '--glass-2', '--radius', '--shadow'])
    for (const v of css.matchAll(/var\(\s*(--[\w-]+)/g)) if (!tokens.has(v[1]) && !v[1].startsWith('--' + p + '-')) bad.push('неразрешённая переменная ' + v[1])
    if (/@import|url\(\s*['"]?(?:https?:|\/\/|data:)/i.test(css)) bad.push('@import или внешний/data url')
  }
  return [...new Set(bad)]
}
t('статика css: корневой класс .<префикс> принимается только точно; близкие и чужие классы отвергаются', () => {
  a.deepEqual(cssViolations('.st{a:b}.st .st-x,.st>.ls-card{a:b}@media(max-width:9px){.st{a:b}}', 'st'), [])
  for (const bad of ['.stx{a:b}', '.st2{a:b}', '.sty-a{a:b}', '.sy{a:b}', '.sy-a{a:b}', '.ap{a:b}', '.foo{a:b}', '.st_a{a:b}', '#st{a:b}', '.st#x{a:b}'])
    a.ok(cssViolations(bad, 'st').length > 0, 'не отвергнуто: ' + bad)
  a.ok(cssViolations('.st{width:var(--other)}', 'st').length > 0, 'чужая переменная')
  a.ok(cssViolations('@import "x.css";.st{a:b}', 'st').length > 0, '@import')
})

t('статика storage.cjs: использует native-bridge.scanFolder, не считает хеши сам и не читает файлы целиком', () => {
  need('storage.cjs'); const s = stripJs(read('storage.cjs'))
  a.match(s, /require\(\s*['"]\.\/native-bridge(?:\.cjs)?['"]\s*\)/)
  a.match(s, /\bscanFolder\b/)
  a.ok(!/createHash|\.readFile\s*\(|readFileSync/.test(s), 'хеширование или чтение файлов целиком в storage.cjs')
})
t('статика ui.js: нет eval, innerHTML, style-атрибутов, fetch, внешних URL', () => {
  a.deepEqual(violations(read('ui.js'), RULES_UI.filter(r => !/require|shield/.test(r[0]))), [])
})
t('статика: рендер по событию — в ui.js и модулях нет бесконечных setInterval без clearInterval', () => {
  for (const f of ['ui.js', ...IDS.map(i => i + '-ui.js')].filter(exists)) {
    const s = stripJs(read(f)); a.ok((s.match(/\bsetInterval\b/g) || []).length <= (s.match(/\bclearInterval\b/g) || []).length, f + ': setInterval без clearInterval')
  }
})
t('статика: общий CSS и модули не тянут внешние ресурсы', () => {
  for (const f of ['style.css', ...IDS.map(i => i + '.css')].filter(exists)) a.ok(!/@import|url\(\s*['"]?(?:https?:|\/\/)/i.test(read(f)), f)
})

t('в проекте нет файлов Python и упоминаний Python/pip в package.json и CI', () => {
  const skip = new Set(['node_modules', '.git', '.worktrees', 'build', 'dist', 'target', '.qa-fixture', '.qa-fixture-deep'])
  const found = []
  ;(function w(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skip.has(e.name)) continue
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (e.name === '__pycache__') found.push(p); else w(p) }
      else if (/\.(?:py|pyc|pyw|pyi|ipynb)$/i.test(e.name) || /^(?:requirements.*\.txt|Pipfile|pyproject\.toml|setup\.py|poetry\.lock)$/.test(e.name)) found.push(p)
    }
  })(ROOT)
  a.deepEqual(found.map(p => path.relative(ROOT, p)), [])
  const wf = path.join(ROOT, '.github', 'workflows')
  const texts = [read('package.json'), ...(fs.existsSync(wf) ? fs.readdirSync(wf).map(f => fs.readFileSync(path.join(wf, f), 'utf8')) : [])]
  for (const x of texts) a.ok(!/\bpython[\d.]*\b|\bpip[\d]*\b|setup-python/i.test(x), 'упоминание Python в package.json или workflow')
})
t('package.json: набор зависимостей не изменился', () => {
  const pkg = JSON.parse(read('package.json'))
  a.deepEqual(pkg.dependencies, { three: '0.180.0' })
  a.deepEqual(pkg.devDependencies, { '@electron/packager': '20.3.1', electron: '45.8.2' })
  for (const k of ['optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) a.ok(!(k in pkg), 'появилось поле ' + k)
})
t('CSP в index.html не ослаблена; нет inline-скриптов, style-атрибутов и обработчиков on*', () => {
  const h = read('index.html'), m = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(h)
  a.ok(m, 'CSP не найдена')
  const dir = Object.fromEntries(m[1].split(';').map(x => x.trim()).filter(Boolean).map(x => { const [k, ...v] = x.split(/\s+/); return [k, v.join(' ')] }))
  const base = { 'default-src': "'none'", 'script-src': "'self'", 'style-src': "'self'", 'img-src': "'self'", 'base-uri': "'none'", 'form-action': "'none'" }
  for (const [k, v] of Object.entries(base)) a.equal(dir[k], v, 'директива ' + k)
  for (const [k, v] of Object.entries(dir)) a.ok(!/unsafe-|\*|https?:|data:|blob:|wss?:|filesystem:/.test(v), 'ослаблена ' + k + ': ' + v)
  for (const k of ['connect-src', 'frame-src', 'object-src', 'worker-src', 'font-src', 'media-src']) if (k in dir) a.ok(/^'(?:self|none)'$/.test(dir[k]), k + ' = ' + dir[k])
  a.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(h), 'inline-скрипт')
  a.ok(!/<[^>]+\sstyle\s*=/i.test(h), 'style-атрибут в разметке')
  a.ok(!/<[^>]+\son[a-z]+\s*=/i.test(h), 'inline-обработчик')
  a.ok(!/<(?:link|script|img|iframe)[^>]+(?:href|src)\s*=\s*["'](?:https?:)?\/\//i.test(h), 'внешний ресурс')
})
t('index.html: модули подключены до ui.js, каждый ui-скрипт и css на месте', () => {
  const h = read('index.html'), at = n => h.indexOf(n)
  for (const id of IDS) {
    a.ok(at(id + '.css') >= 0, 'нет ' + id + '.css'); a.ok(at(id + '-ui.js') >= 0, 'нет ' + id + '-ui.js')
    a.ok(at(id + '-ui.js') < at('"ui.js"'), id + '-ui.js после ui.js')
  }
})

// ---------- 5. Rust: статика по RUST.md ----------

const RS = ['main', 'proto', 'scan', 'ext']

// Rust без комментариев (длина сохраняется) и маска без содержимого строк/символов — для поиска скобок.
function rustMask(src) {
  let out = '', mask = '', i = 0; const n = src.length
  const blank = t => t.replace(/[^\n]/g, ' ')
  while (i < n) {
    const c = src[i], d = src[i + 1], prev = i ? src[i - 1] : ' '
    if (c === '/' && d === '/') { let j = src.indexOf('\n', i); if (j < 0) j = n; const t = blank(src.slice(i, j)); out += t; mask += t; i = j; continue }
    if (c === '/' && d === '*') {
      let depth = 0, j = i
      while (j < n) { if (src.startsWith('/*', j)) { depth++; j += 2 } else if (src.startsWith('*/', j)) { depth--; j += 2; if (!depth) break } else j++ }
      const t = blank(src.slice(i, j)); out += t; mask += t; i = j; continue
    }
    const raw = !/\w/.test(prev) && /^b?r(#*)"/.exec(src.slice(i, i + 40))
    if (raw) {
      const end = '"' + raw[1], j0 = i + raw[0].length, e = src.indexOf(end, j0), j = e < 0 ? n : e + end.length
      out += src.slice(i, j); mask += blank(src.slice(i, j)); i = j; continue
    }
    if (c === '"') {
      let j = i + 1; while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
      j = Math.min(j + 1, n); out += src.slice(i, j); mask += blank(src.slice(i, j)); i = j; continue
    }
    if (c === "'") {
      const m = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^\\'\n])'/.exec(src.slice(i, i + 14))
      if (m) { out += m[0]; mask += blank(m[0]); i += m[0].length; continue }
    }
    out += c; mask += c; i++
  }
  return { text: out, mask }
}
// Рабочий код: без комментариев и без элементов под #[cfg(test)] (по скобкам, а не «до конца файла»).
function rustProd(src) {
  const { text, mask } = rustMask(src), cuts = [], re = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/g; let m
  while ((m = re.exec(mask))) {
    let j = m.index + m[0].length, at
    while ((at = /^\s*#\[/.exec(mask.slice(j)))) {
      let depth = 0, k = j + at[0].length - 1
      for (; k < mask.length; k++) { if (mask[k] === '[') depth++; else if (mask[k] === ']' && --depth === 0) break }
      j = k + 1
    }
    let k = j; while (k < mask.length && mask[k] !== '{' && mask[k] !== ';') k++
    if (mask[k] === '{') {
      let depth = 0
      for (; k < mask.length; k++) { if (mask[k] === '{') depth++; else if (mask[k] === '}' && --depth === 0) break }
      if (k >= mask.length) throw new Error('несбалансированные скобки после #[cfg(test)]')
    }
    cuts.push([m.index, k + 1]); re.lastIndex = k + 1
  }
  let res = '', pos = 0
  for (const [s, e] of cuts) { res += text.slice(pos, s); pos = e }
  return res + text.slice(pos)
}
const FLAGS_OK = new Set(['O_NOFOLLOW', 'O_NONBLOCK', 'O_CLOEXEC', 'O_RDONLY', 'FILE_FLAG_OPEN_REPARSE_POINT', 'FILE_FLAG_SEQUENTIAL_SCAN'])
// Нарушения контракта «только чтение» в рабочем коде одного файла Rust (name: main|proto|scan|ext).
function rustViolations(name, src) {
  const s = rustProd(src), bad = []
  if (/\bunsafe\b/.test(s)) bad.push('unsafe')
  if (/remove_file|remove_dir|fs::write|File::create|create_new|fs::rename|fs::copy|hard_link|set_permissions|set_len|create_dir|std::net|TcpStream|UdpSocket|reqwest|ureq|hyper/.test(s)) bad.push('запись, удаление или сеть')
  if (/env::args|env::var|env::vars|args_os/.test(s)) bad.push('чтение аргументов или окружения')
  if (name !== 'ext' && /Command::new|process::Command/.test(s)) bad.push('запуск процесса вне ext.rs')
  // Child-process pipes are distinct from the scanner's own protocol streams.
  const protocol = name === 'ext' ? s.replaceAll('.stdin(Stdio::null())', '').replaceAll('.stdout(Stdio::piped())', '').replaceAll('child.stdout.take()', '') : s
  if ((name === 'scan' || name === 'ext') && /stdin|stdout|println!|print!/.test(protocol)) bad.push('знает про stdin/stdout')
  // OpenOptions: только scan.rs, только цепочка .read(true) ... .open(), без изменяющих методов и без флагов записи.
  const noUse = s.replace(/^\s*use\s[^;]*;/gm, '')
  const chains = [...noUse.matchAll(/\bOpenOptions\b/g)]
  if (chains.length && name !== 'scan') bad.push('OpenOptions вне scan.rs')
  for (const m of chains) {
    const stmt = /^[^;}]*/.exec(noUse.slice(m.index))[0]
    if (!/^OpenOptions\s*::\s*new\s*\(\s*\)/.test(stmt)) bad.push('OpenOptions не в виде цепочки OpenOptions::new()')
    if (!/\.\s*read\s*\(\s*true\s*\)/.test(stmt)) bad.push('OpenOptions без .read(true)')
    if (!/\.\s*open\s*\(/.test(stmt)) bad.push('OpenOptions без .open() в той же цепочке')
    if (/\.\s*(?:write|append|create|create_new|truncate|access_mode|mode|security_qos_flags)\s*\(/.test(stmt)) bad.push('OpenOptions с изменяющим методом')
    if (/\.\s*read\s*\(\s*(?!true\b)/.test(stmt)) bad.push('OpenOptions: read не true')
    for (const f of stmt.matchAll(/\.\s*custom_flags\s*\(([^)]*)\)/g))
      for (const t of f[1].split('|').map(x => x.trim())) if (!FLAGS_OK.has(t)) bad.push('custom_flags с недопустимым значением: ' + t)
  }
  for (const c of s.matchAll(/\bconst\s+((?:O|FILE_FLAG|FILE_ATTRIBUTE|GENERIC|FILE_WRITE)_\w+)\b/g)) if (!FLAGS_OK.has(c[1]) && !(name === "scan" && c[1] === "FILE_ATTRIBUTE_REPARSE_POINT")) bad.push('флаг ОС вне белого списка: ' + c[1])
  if (/\bOpenOptionsExt\b/.test(s) && name !== 'scan') bad.push('OpenOptionsExt вне scan.rs')
  return bad
}
const has2GiB = s => /2147483648|2\*1024\*1024\*1024|2<<30|2u64<<30|2\*\(?1<<30/.test(s.replace(/[\s_]+/g, ''))
const rs = n => rustProd(read('native/src/' + n + '.rs'))
t('Rust: Cargo.toml — только serde_json и sha2', () => {
  need('native/Cargo.toml')
  const deps = []; let on = false
  for (const line of read('native/Cargo.toml').split('\n')) {
    const h = /^\s*\[(.+)\]\s*$/.exec(line)
    if (h) { const mm = /^(?:dev-|build-)?dependencies(?:\.([\w-]+))?$/.exec(h[1]); on = !!mm; if (mm && mm[1]) deps.push(mm[1]); continue }
    const k = on && /^\s*([\w-]+)\s*=/.exec(line); if (k) deps.push(k[1])
  }
  for (const d of deps) a.ok(['serde_json', 'sha2'].includes(d), 'лишняя зависимость ' + d)
})
t('Rust: отделяем каналы дочернего процесса от протокола', () => {
  for (const code of ['std::io::stdin()', 'std::io::stdout()', '.stdout(Stdio::inherit())', 'println!()']) a.ok(rustViolations('ext', code).length)
})
t('Rust: нет unsafe, сети, записи/удаления, чтения аргументов и окружения; Command только в ext.rs', () => {
  for (const n of RS) need('native/src/' + n + '.rs')
  for (const n of RS) a.deepEqual(rustViolations(n, read('native/src/' + n + '.rs')), [], n)
  const ext = rs('ext'), cmds = [...ext.matchAll(/Command::new\(\s*([^)]*)\)/g)].map(m => m[1].trim())
  for (const c of cmds) a.ok(/^"(?:\/|[A-Za-z]:\\|\\\\)[^"]*"$|^[A-Z_][A-Z0-9_]*$|^\w+$/.test(c), 'Command::new с неконстантным аргументом: ' + c)
  a.ok(!/"(?:sh|bash|zsh|cmd|cmd\.exe)"|\bpowershell\b/i.test(ext), 'ext.rs использует оболочку')
})
t('Rust: лимиты scan.rs заданы константами по плану (200000, 32, 60 с, 2 ГиБ, 500, 50) и 64 КиБ/4 МиБ в proto/main', () => {
  need('native/src/scan.rs'); const s = rs('scan').replace(/_/g, '')
  for (const re of [/200000/, /\b32\b/, /\b60\b/, /\b500\b/, /\b50\b/, /65536|64\s*\*\s*1024|64\s*<<\s*10/]) a.match(s, re, 'нет константы ' + re)
  a.ok(has2GiB(rs('scan')), 'нет константы 2 ГиБ')
  a.match(rs('scan'), /const\s+MAX_HASH_BYTES\s*:\s*u64\s*=\s*2\s*\*\s*1024\s*\*\s*1024\s*\*\s*1024\s*;/)
  const io = (rs('main') + rs('proto')).replace(/_/g, '')
  a.match(io, /65536|64\s*\*\s*1024|64\s*<<\s*10/); a.match(io, /4194304|4\s*\*\s*1024\s*\*\s*1024|4\s*<<\s*20/)
})
t('Rust: проверка размеров понимает пробелы и _, но не принимает комментарии и #[cfg(test)]', () => {
  for (const ok of ['2 * 1024 * 1024 * 1024', '2*1024*1024*1024', '2_147_483_648', '2 << 30', '2u64 << 30']) a.ok(has2GiB(`pub const X: u64 = ${ok};`), ok)
  for (const no of ['3 * 1024 * 1024 * 1024', '1024 * 1024 * 1024', '2 * 1024 * 1024']) a.ok(!has2GiB(`pub const X: u64 = ${no};`), no)
  a.ok(!has2GiB(rustProd('// pub const X: u64 = 2 * 1024 * 1024 * 1024;\npub const Y: u64 = 1;')), 'комментарий')
  a.ok(!has2GiB(rustProd('/* 2 * 1024 * 1024 * 1024 */ const Y: u64 = 1;')), 'блочный комментарий')
  a.ok(!has2GiB(rustProd('#[cfg(test)]\nmod tests { const X: u64 = 2 * 1024 * 1024 * 1024; }\nconst Y: u64 = 1;')), 'тестовый модуль')
})
t('Rust: разбор комментариев, строк и #[cfg(test)] не теряет и не прячет рабочий код', () => {
  const p = rustProd('fn a() {}\n// {\n#[cfg(test)]\nmod t { fn x() { let _ = "}"; let _ = \'}\'; } /* } */ }\nfn b() { let _ = r#"#[cfg(test)]"#; }\n')
  a.match(p, /fn a/); a.match(p, /fn b/); a.ok(!/mod t|fn x/.test(p))
  a.match(rustProd('#[cfg(not(test))]\nfn live() {}'), /fn live/, 'not(test) — рабочий код')
  const q = rustProd('#[cfg(test)]\n#[allow(dead_code)]\nmod t { mod inner { fn z() {} } }\nfn after() {}')
  a.match(q, /fn after/); a.ok(!/fn z/.test(q))
  a.throws(() => rustProd('#[cfg(test)]\nmod t { fn x() {'))
})
const RO = 'use std::fs::OpenOptions;\nfn f(p: &std::path::Path) -> std::io::Result<std::fs::File> {\n    OpenOptions::new().read(true).open(p)\n}\n'
t('Rust: безопасное чтение через OpenOptions и OpenOptionsExt принимается; комментарии и тестовый модуль не мешают', () => {
  a.deepEqual(rustViolations('scan', RO), [])
  a.deepEqual(rustViolations('scan', 'use std::os::unix::fs::OpenOptionsExt;\nconst O_NOFOLLOW: i32 = 0x0100;\nconst O_NONBLOCK: i32 = 0x0004;\nfn f(p: &std::path::Path) {\n    let _ = OpenOptions::new()\n        .read(true)\n        .custom_flags(O_NOFOLLOW | O_NONBLOCK)\n        .open(p);\n}\n'), [])
  a.deepEqual(rustViolations('scan', RO + '// fs::write, remove_file и OpenOptions::new().write(true)\n/* unsafe */\n'), [])
  a.deepEqual(rustViolations('scan', RO + '#[cfg(test)]\nmod tests {\n use super::*;\n #[test]\n fn t() { std::fs::write("a", b"x").unwrap(); std::fs::create_dir("d").unwrap(); std::fs::remove_dir_all("d").unwrap(); std::fs::hard_link("a", "b").unwrap(); OpenOptions::new().write(true).open("a").unwrap(); }\n}\n'), [])
})
t('Rust: опасные варианты в рабочем коде отвергаются (запись, создание, дописывание, усечение, флаги, вне scan.rs)', () => {
  const body = c => `use std::fs::OpenOptions;\nfn f(p: &std::path::Path) {\n    let _ = ${c};\n}\n`
  const dangerous = {
    write: 'OpenOptions::new().read(true).write(true).open(p)',
    'write без read': 'OpenOptions::new().write(true).open(p)',
    append: 'OpenOptions::new().read(true).append(true).open(p)',
    create: 'OpenOptions::new().read(true).create(true).open(p)',
    create_new: 'OpenOptions::new().read(true).create_new(true).open(p)',
    truncate: 'OpenOptions::new().read(true).truncate(true).open(p)',
    'write(false) тоже изменяющий метод': 'OpenOptions::new().read(true).write(false).open(p)',
    mode: 'OpenOptions::new().read(true).mode(0o666).open(p)',
    'access_mode': 'OpenOptions::new().read(true).access_mode(0x40000000).open(p)',
    'read(false)': 'OpenOptions::new().read(false).open(p)',
    'без read': 'OpenOptions::new().open(p)',
    'флаг записи': 'OpenOptions::new().read(true).custom_flags(O_WRONLY).open(p)',
    'флаг создания': 'OpenOptions::new().read(true).custom_flags(O_NOFOLLOW | O_CREAT).open(p)',
    'число вместо флага': 'OpenOptions::new().read(true).custom_flags(0x0002).open(p)',
    'атрибут вместо флага': 'OpenOptions::new().read(true).custom_flags(FILE_ATTRIBUTE_REPARSE_POINT).open(p)',
    'удаление при закрытии': 'OpenOptions::new().read(true).custom_flags(FILE_FLAG_DELETE_ON_CLOSE).open(p)',
    'без open': 'OpenOptions::new().read(true)',
    'не цепочка': 'OpenOptions::default().read(true).open(p)',
    'fs::write': 'std::fs::write(p, b"x")',
    'File::create': 'std::fs::File::create(p)',
    'remove_file': 'std::fs::remove_file(p)',
    'remove_dir_all': 'std::fs::remove_dir_all(p)',
    'create_dir_all': 'std::fs::create_dir_all(p)',
    'rename': 'std::fs::rename(p, p)',
    'copy': 'std::fs::copy(p, p)',
    'hard_link': 'std::fs::hard_link(p, p)',
    'set_permissions': 'std::fs::set_permissions(p, todo!())',
    'set_len': 'std::fs::File::open(p).unwrap().set_len(0)',
    'сеть': 'std::net::TcpStream::connect("x")',
    'окружение': 'std::env::var("X")'
  }
  for (const [k, c] of Object.entries(dangerous)) a.ok(rustViolations('scan', body(c)).length > 0, 'не отвергнуто: ' + k)
  a.ok(rustViolations('scan', 'fn f() { unsafe { } }').length > 0, 'unsafe')
  a.ok(rustViolations('scan', 'const O_WRONLY: i32 = 1;').length > 0, 'недопустимый флаг-константа')
  a.ok(rustViolations('proto', RO).length > 0, 'OpenOptions в proto.rs')
  a.ok(rustViolations('ext', RO).length > 0, 'OpenOptions в ext.rs')
  a.ok(rustViolations('main', 'use std::os::unix::fs::OpenOptionsExt;').length > 0, 'OpenOptionsExt в main.rs')
  a.ok(rustViolations('scan', 'fn f() { std::process::Command::new("ls"); }').length > 0, 'Command вне ext.rs')
  a.ok(rustViolations('scan', 'fn f() { println!("x"); }').length > 0, 'println в scan.rs')
  // Опасный код после тестового модуля и рядом с «not(test)» не прячется.
  a.ok(rustViolations('scan', '#[cfg(test)]\nmod tests { fn t() {} }\nfn bad() { std::fs::write("a", b"x").unwrap(); }').length > 0, 'после теста')
  a.ok(rustViolations('scan', '#[cfg(not(test))]\nfn bad() { std::fs::remove_file("a").unwrap(); }').length > 0, 'not(test)')
  a.ok(rustViolations('scan', '#[cfg(test)]\nmod tests {}\n#[cfg(unix)]\nfn bad() { OpenOptions::new().read(true).write(true).open("a").unwrap(); }').length > 0, 'cfg(unix) после теста')
  a.ok(rustViolations('scan', 'fn bad() { let s = "}"; std::fs::write("a", s).unwrap(); }\n#[cfg(test)]\nmod t {}').length > 0, 'скобка в строке')
})
t('native-bridge: без оболочки, окно скрыто, тайм-аут 65 с, stdout ≤ 4 МиБ, без записи и сети', () => {
  need('native-bridge.cjs'); const s = stripJs(read('native-bridge.cjs')).replace(/_/g, '')
  a.ok(!/shell\s*:\s*true|(?<![.\w])exec\s*\(|\.exec\s*\(\s*[`'"]/.test(s), 'оболочка')
  a.match(s, /windowsHide\s*:\s*true/); a.match(s, /65000|65\s*\*\s*1000/); a.match(s, /4194304|4\s*\*\s*1024\s*\*\s*1024|4\s*<<\s*20/)
  a.deepEqual(violations(read('native-bridge.cjs'), RULES_BACKEND.filter(r => !/child_process|синхронный|домашний|вне белого|setInterval/.test(r[0]))), [])
  a.ok(!/require\(\s*['"]electron['"]/.test(s))
})
