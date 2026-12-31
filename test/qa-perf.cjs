'use strict'
// Замер производительности по PERFORMANCE.md. Запускается ТОЛЬКО явно: QA_PERF=1 node test/qa-perf.cjs [секунды]
// Без QA_PERF=1 завершается сразу, чтобы `node --test` (каталог test) не запускал Electron.
// Только macOS (ps). На Windows печатает «не измерено». Демо-режим, синтетика, без сети и без личных данных.
if (process.env.QA_PERF !== '1') process.exit(0)
const { spawn, spawnSync } = require('node:child_process'), path = require('node:path'), fs = require('node:fs')
const ROOT = path.join(__dirname, '..'), SECS = Number(process.argv[2]) || 60, STEP = 5000
const sleep = ms => new Promise(r => setTimeout(r, ms))
if (process.platform !== 'darwin') { console.log(JSON.stringify({ platform: process.platform, measured: false, reason: 'сэмплер реализован только для macOS' })); process.exit(0) }
const bin = path.join(ROOT, 'node_modules', '.bin', 'electron')
if (!fs.existsSync(bin)) { console.log(JSON.stringify({ measured: false, reason: 'electron не установлен' })); process.exit(0) }

function cpuSec(t) { // [DD-]HH:MM:SS.xx или MM:SS.xx
  const [d, r] = t.includes('-') ? t.split('-') : [0, t], p = r.split(':').map(Number)
  while (p.length < 3) p.unshift(0)
  return Number(d) * 86400 + p[0] * 3600 + p[1] * 60 + p[2]
}
function tree(root) {
  const o = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,time=,rss='], { encoding: 'utf8' }).stdout.trim().split('\n').map(l => l.trim().split(/\s+/))
  const rows = o.map(([pid, ppid, time, rss]) => ({ pid: +pid, ppid: +ppid, cpu: cpuSec(time), rss: +rss }))
  const set = new Set([root]); let grew = true
  while (grew) { grew = false; for (const r of rows) if (!set.has(r.pid) && set.has(r.ppid)) { set.add(r.pid); grew = true } }
  const mine = rows.filter(r => set.has(r.pid))
  return { n: mine.length, cpu: mine.reduce((s, r) => s + r.cpu, 0), rssMiB: mine.reduce((s, r) => s + r.rss, 0) / 1024 }
}

;(async () => {
  const t0 = Date.now()
  const p = spawn(bin, ['.', '--demo'], { cwd: ROOT, stdio: 'ignore' })
  let up = null
  while (Date.now() - t0 < 30000) { await sleep(100); const s = tree(p.pid); if (s.n >= 3) { up = Date.now() - t0; break } }
  await sleep(5000) // дать окну устояться, затем окно простоя
  const a = tree(p.pid), start = Date.now(), peaks = { rssMiB: a.rssMiB, n: a.n }
  while (Date.now() - start < SECS * 1000) { await sleep(STEP); const s = tree(p.pid); peaks.rssMiB = Math.max(peaks.rssMiB, s.rssMiB); peaks.n = Math.max(peaks.n, s.n) }
  const b = tree(p.pid), wall = (Date.now() - start) / 1000
  p.kill('SIGTERM')
  console.log(JSON.stringify({
    platform: 'darwin', mode: 'demo', measured: true,
    coldStartApproxMs: up, note: 'coldStartApproxMs — время до появления ≥3 процессов дерева, не время отрисовки',
    idleSeconds: wall, idleCpuPercentOfOneCore: +(((b.cpu - a.cpu) / wall) * 100).toFixed(2), targetBelow: 1,
    rssMiBStart: +a.rssMiB.toFixed(1), rssMiBPeak: +peaks.rssMiB.toFixed(1), processesPeak: peaks.n,
    notMeasured: ['свёрнутое окно', '3D после 30 переходов', 'пик CPU и отзывчивость при сканировании', 'Windows']
  }, null, 1))
  process.exit(0)
})()
