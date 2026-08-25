'use strict'

// Offline diagnostic for the "Chinese types nothing at all" report.
//
// Runs everything the worker does *except* SendInput, so it can answer whether
// the run dies before a single keystroke is ever attempted (plan/typo/classify
// throwing) or whether the failure is in the injection itself.
//
//   node test/diag-cn.js
//
// Touches no keys.

const path = require('path')

const w = require('../electron/typer/win32')
const { Injector, planInjection } = require('../electron/typer/inject')
const { buildPlan } = require('../electron/typer/rhythm')
const { planTypos } = require('../electron/typer/typo')

const SAMPLE = '这是一段中文测试文本，用来验证注入路径。Mixed English 123！\n第二行继续。'

function section(name) {
  console.log('\n' + '─'.repeat(60))
  console.log(name)
}

function step(label, fn) {
  try {
    const value = fn()
    console.log(`  OK   ${label}`)
    return value
  } catch (err) {
    console.log(`  FAIL ${label}`)
    console.log('       ' + String((err && err.stack) || err).split('\n').join('\n       '))
    return null
  }
}

section('1. FFI 与结构体')
step(`assertSizes  (sizeof INPUT = ${w.INPUT_SIZE})`, () => w.assertSizes())

section('2. 当前前台窗口（此刻是终端，仅供参考）')
const hwnd = w.GetForegroundWindow()
const hkl = w.layoutForWindow(hwnd)
console.log(`  hwnd     = ${hwnd}`)
console.log(`  title    = ${w.windowTitle(hwnd)}`)
console.log(`  hkl      = 0x${Number(hkl).toString(16)}`)
console.log(`  langId   = 0x${w.langIdFromLayout(hkl).toString(16)}`)

section('3. planInjection（中文样本）')
const plan = step('planInjection', () => planInjection(SAMPLE, hkl, 'auto'))
if (plan) {
  console.log(`       mode=${plan.mode} downgraded=${plan.downgraded}`)
  console.log(`       counts=${JSON.stringify(plan.counts)}`)
  console.log(`       reason=${plan.reason}`)
}

section('4. classify 逐字符（前 12 个）')
const injector = new Injector({ hkl, mode: plan ? plan.mode : 'auto' })
for (const ch of Array.from(SAMPLE).slice(0, 12)) {
  const p = injector.classify(ch.codePointAt(0))
  const detail = p.path === 'unicode'
    ? `units=[${p.units.map((u) => '0x' + u.toString(16)).join(', ')}]`
    : `scan=0x${p.scan.toString(16)} shift=${p.shift} ext=${p.extended}`
  console.log(`  [${JSON.stringify(ch)}] -> ${p.path.padEnd(8)} ${detail}`)
}

section('5. _buildEvents 事件批次（中文字符）')
step('build for 中', () => {
  const built = injector._buildEvents(injector.classify('中'.codePointAt(0)))
  console.log(`       events=${built.events.length} deliveredAfter=${built.deliveredAfter} atomic=${built.atomic}`)
  for (const e of built.events) {
    console.log(`       type=${e.type} wVk=${e.u.ki.wVk} wScan=0x${e.u.ki.wScan.toString(16)} flags=0x${e.u.ki.dwFlags.toString(16)}`)
  }
})

section('6. buildPlan 节奏（中文样本，natural）')
const chars = Array.from(SAMPLE)
const rhythm = step('buildPlan natural', () => buildPlan(chars, { mode: 'natural', baseDelay: 80, seed: 7 }))
if (rhythm) {
  const d = Array.from(rhythm.delays)
  const bad = d.filter((x) => !Number.isFinite(x) || x < 0)
  console.log(`       n=${d.length} total=${rhythm.totalMs}ms bad=${bad.length}`)
  console.log(`       first 12: ${d.slice(0, 12).join(', ')}`)
}

section('7. planTypos（中文样本）')
const typos = step('planTypos', () => planTypos(chars, { rate: 0.03, seed: 7 }))
if (typos) {
  console.log(`       events=${typos.size}`)
  for (const [i, ev] of typos) {
    const ops = ev.ops.map((o) => (o.back ? '<BS>' : JSON.stringify(o.ch))).join(' ')
    console.log(`       @${i} skip=${ev.skip} ops=${ops}`)
    for (const o of ev.ops) {
      if (!o.back && typeof o.ch !== 'string') console.log(`       !! op.ch 不是字符串: ${JSON.stringify(o)}`)
    }
  }
}

console.log('\n' + '─'.repeat(60))
console.log('结束：以上全部不发送任何按键。')
