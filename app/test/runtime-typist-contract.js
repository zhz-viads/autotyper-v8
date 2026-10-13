'use strict'

// The runtime seam must use the adaptive person produced by the actual planner.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { adaptiveTypist, HUMAN_TYPIST_TEMPLATES } = require('../electron/typer/rhythm')
const { createTargetTracker, isEligibleTarget } = require('../electron/typer/target')
const read = (file) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')
const app = read('src/App.vue'), main = read('electron/main.js'), worker = read('electron/typer/worker.js')
const packageSource = read('package.json')
const portableSource = read('make-portable-v8.ps1')
let passed = 0
function test(name, check) { check(); passed++; console.log(`PASS ${name}`) }

test('UI has no fixed typist control, persistence or outbound identifier', () => {
  assert.doesNotMatch(app, /typistId|humanTypists|applyTypistTiming|delayFloor|固定模型|高速组|均速组/)
  assert.match(app, /const speedFloor = computed\(\(\) => mode\.value === 'stable' \? 10 : naturalMinDelay\.value\)/)
  assert.match(app, /runInfo\.typist\.name/)
})
test('main and worker do not forward a fixed typist identifier', () => {
  assert.doesNotMatch(main, /typistId|humanTypists/)
  assert.doesNotMatch(worker, /typistId/)
  assert.match(main, /durationClient\.request\(lane/)
  assert.match(worker, /planEvents\(chars/)
})
test('reference populations stay in the model rather than engine-limits', () => {
  assert.equal(HUMAN_TYPIST_TEMPLATES.length, 8)
  assert.ok(HUMAN_TYPIST_TEMPLATES.every((t) => t.anchorMs > 0 && t.weight > 0))
  assert.doesNotMatch(main.slice(main.indexOf("ipcMain.handle('engine-limits'"), main.indexOf('// ── Typing model')), /humanTypists/)
})
test('legacy fixed option is ignored by production planner', () => {
  const chars = [...'NASA and HTTP. The quiet reader types carefully. '.repeat(6)]
  const opts = { mode: 'natural', baseDelay: 220, seed: 42, typo: true }
  const a = planEvents(chars, opts), b = planEvents(chars, { ...opts, typistId: 'slow-careful' })
  assert.deepEqual(a, b)
  assert.equal(a.meta.typist.selection, 'adaptive')
  assert.equal(replay(a.events), chars.join(''))
})
test('speed changes one continuous population blend', () => {
  const a = adaptiveTypist(220, 42), b = adaptiveTypist(221, 42)
  assert.equal(a.id, 'adaptive'); assert.equal(b.id, 'adaptive')
  assert.ok(Math.abs(a.variation - b.variation) < 0.1)
  assert.ok(Math.abs(a.typoRate - b.typoRate) < 0.01)
  assert.ok(Math.abs(a.weights.reduce((n, x) => n + x.weight, 0) - 1) < 1e-9)
  assert.notEqual(adaptiveTypist(220, 1).variation, a.variation)
})
test('target capture occurs before hiding the window', () => {
  assert.ok(main.indexOf('w.GetForegroundWindow()') < main.indexOf('mainWindow.hide()'))
  assert.match(main, /targetHwndHint:\s*targetHint\s*&&\s*targetHint\.hwnd/)
})
test('worker waits for three stable target samples and reports failure', () => {
  assert.match(worker, /TARGET_STABLE_SAMPLES\s*=\s*3/)
  assert.match(worker, /没有检测到稳定的目标输入界面/)
  assert.match(worker, /本次没有发送任何按键/)
})
test('window stays visible unless the user opts into hiding', () => {
  assert.match(app, /const hideWhileTyping = ref\(false\)/)
  assert.match(main, /let hideWhileTyping = false/)
  assert.match(main, /hideWhileTyping = opts\.hideWhileTyping === true/)
  assert.match(app, /HIDE_PREFERENCE_VERSION\s*=\s*1/)
})
test('saved hide preference is version-gated and stored with its version', () => {
  assert.match(app, /s\.hidePreferenceVersion === HIDE_PREFERENCE_VERSION/)
  assert.match(app, /hidePreferenceVersion:\s*HIDE_PREFERENCE_VERSION/)
})
test('visible default and unknown-target safety are explained in the UI', () => {
  assert.match(app, /默认保持软件可见/)
  assert.match(app, /未识别到目标时不会发送按键/)
})
test('native keyboard component loads after window startup and errors are visible', () => {
  assert.ok(!main.slice(0, main.indexOf('function releaseTerminatedShift')).includes("require('./typer/win32')"))
  assert.match(main.slice(main.indexOf('async function startTyping')), /require\('\.\/typer\/win32'\)/)
  assert.match(main, /键盘组件未能加载/)
  assert.match(main, /键盘组件在启动输入时被拦截或缺失/)
  assert.match(main, /隔离了 koffi\.node/)
  assert.match(main, /cannot find module/i)
})
test('portable delivery stays PowerShell 5.1 safe', () => {
  const file = path.resolve(__dirname, '../make-portable-v8.ps1')
  assert.ok(fs.readFileSync(file).every((byte) => byte < 128))
  assert.match(fs.readFileSync(file, 'utf8'), /AutoTyperV8\//)
  assert.match(portableSource, /koffi\.node/)
  assert.match(packageSource, /package-portable/)
  assert.match(packageSource, /make-portable-v8\.ps1/)
})
test('unsafe foreground candidates remain rejected', () => {
  assert.equal(isEligibleTarget({ hwnd: '20', title: '自动打字器 v8' }, ['20']), false)
  assert.equal(isEligibleTarget({ hwnd: '30', title: '' }, []), false)
  assert.equal(isEligibleTarget({ hwnd: '40', title: 'Program Manager' }, []), false)
  const tracker = createTargetTracker({ selfHwnds: ['10'], hint: '99', stableSamples: 3 })
  for (const frame of [
    { hwnd: '10', title: '自动打字器 v8' }, { hwnd: '0', title: '' },
    { hwnd: '99', title: 'target.txt - Notepad' }, { hwnd: '99', title: 'target.txt - Notepad' },
  ]) assert.equal(tracker.observe(frame), null)
  assert.equal(tracker.observe({ hwnd: '99', title: 'target.txt - Notepad' }).hwnd, '99')
  const wrongWindowTracker = createTargetTracker({ hint: '77', stableSamples: 3 })
  for (let i = 0; i < 4; i++) {
    assert.equal(wrongWindowTracker.observe({ hwnd: '88', title: 'Another window' }), null)
  }
})
test('worker uses the target acquisition gate', () => {
  assert.match(worker, /acquireTarget\(opts\)/)
})
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
const cv = (values) => {
  const average = mean(values)
  return Math.sqrt(mean(values.map((value) => (value - average) ** 2))) / average
}
function visibleProfile(baseDelay) {
  const text = Array.from(('The quick brown fox jumps over the lazy dog. ' +
    'People pause, think, change hands, and correct small slips. ').repeat(12))
  const holds = [], typos = [], runPerChar = [], wordGaps = []
  let longPauses = 0, gapCount = 0
  for (let seed = 1; seed <= 16; seed++) {
    const plan = planEvents(text, { mode: 'natural', baseDelay, seed: seed * 7919, typo: true })
    const clean = planEvents(text, { mode: 'natural', baseDelay, seed: seed * 7919, typo: false })
    typos.push(plan.meta.typoCount)
    runPerChar.push(plan.runMs / text.length)
    for (const event of plan.events) {
      if (event.gapBasis === 'press') { gapCount++; if (event.gap >= 300) longPauses++ }
      holds.push(event.hold)
    }
    for (let i = 1; i < clean.events.length; i++) {
      if (/^[A-Za-z]$/.test(clean.events[i - 1].ch || '') && /^[A-Za-z]$/.test(clean.events[i].ch || '')) {
        wordGaps.push(clean.events[i].gap)
      }
    }
  }
  return { msPerChar: mean(runPerChar), hold: mean(holds), gapCv: cv(wordGaps),
    longPausesPerKey: longPauses / gapCount, typos: mean(typos) }
}
const fast = visibleProfile(100), slow = visibleProfile(260)
test('adaptive 100ms and 260ms plans retain visible speed differences', () => {
  assert.ok(slow.msPerChar > fast.msPerChar * 1.5)
  assert.ok(slow.hold > fast.hold * 1.2)
  assert.ok(slow.gapCv > fast.gapCv * 1.05)
  assert.ok(slow.longPausesPerKey > fast.longPausesPerKey * 1.5)
  assert.ok(slow.typos > fast.typos * 1.5)
})
test('per-word letter timing varies and repeated words are not recordings', () => {
  const chars = Array.from('keyboard keyboard keyboard keyboard keyboard keyboard keyboard keyboard')
  const events = planEvents(chars, { mode: 'natural', baseDelay: 176, seed: 0x1e77e2, typo: false }).events
  const patterns = []
  let gaps = []
  for (let i = 0; i < chars.length; i++) {
    if (/^[A-Za-z]$/.test(chars[i])) gaps.push(events[i].gap)
    else if (gaps.length) { patterns.push(gaps); gaps = [] }
  }
  if (gaps.length) patterns.push(gaps)
  assert.ok(patterns.every((word) => new Set(word).size >= Math.ceil(word.length * 0.60)))
  assert.equal(new Set(patterns.map((word) => word.join(','))).size, patterns.length)
})
test('word length participates in per-letter timing', () => {
  const opts = { mode: 'natural', baseDelay: 212, seed: 0x7ed61, typo: false }
  const short = planEvents(Array.from('key '), opts).events.slice(1, 3).map((event) => event.gap)
  const long = planEvents(Array.from('keyboard '), opts).events.slice(1, 3).map((event) => event.gap)
  assert.notEqual(short.join(','), long.join(','))
})
console.log(`Runtime adaptive contract: ${passed} passed, 0 failed`)
