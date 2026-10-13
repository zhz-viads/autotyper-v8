'use strict'

// Contracts for the 2026-10-12 review fixes. Safe to run any time: it plans and
// classifies, but never calls SendInput.
//
//   node test/estimate-contract.js
//
// 1. A quoted duration is the duration of the run that executes: the solver and
//    the worker plan with the same seed and land on the same number exactly.
// 2. The first-key wait obeys the same ceiling as every other gap.
// 3. Control characters and terminal colour codes never reach the keyboard.
// 4. Caps Lock / held Shift exposure is reported only for characters it affects.
// 5. The UI, preload and main process carry the wiring the fixes rely on.

const fs = require('fs')
const path = require('path')
const { solveBaseDelay, planRun } = require('../electron/typer/rhythm')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { sanitize } = require('../electron/typer/model/text')

const root = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed++; return }
  failed++
  console.log(`  FAIL  ${name}${detail ? '  (' + detail + ')' : ''}`)
}

const ascii = Array.from(sanitize(read('test/fixtures/ascii.txt')).text)
const mixed = Array.from(sanitize(read('test/fixtures/mixed.txt')).text)

// ── 1. Estimate and run share one schedule ──────────────────────────────────

console.log('=== 1. 预估与实际运行使用同一份计划 ===')
{
  const seeds = [1, 0x5eed, 0xdeadbeef, 123456789, 42]
  const cases = [
    { name: 'ascii natural', chars: ascii, mode: 'natural' },
    { name: 'mixed natural', chars: mixed, mode: 'natural' },
    { name: 'ascii stable', chars: ascii, mode: 'stable' },
    { name: 'mixed stable', chars: mixed, mode: 'stable' },
  ]
  for (const c of cases) {
    const typo = c.mode === 'natural'
    for (const seed of seeds) {
      // The current-setting quote: the UI pins min = max = the chosen delay.
      for (const d of [100, 120, 220, 260, 400]) {
        const quote = solveBaseDelay(c.chars, { mode: c.mode, typo, seed }, 0, { min: d, max: d })
        const run = planEvents(c.chars, { mode: c.mode, baseDelay: quote.delay, seed, typo })
        check(`${c.name} seed=${seed} delay=${d}: quoted == run`, quote.totalMs === run.runMs,
          `${quote.totalMs} vs ${run.runMs}`)
      }

      // A solved target: the run uses the solved delay and the same seed.
      const target = planRun(c.chars, { mode: c.mode, baseDelay: 250, seed, typo }).runMs * 1.1
      const solved = solveBaseDelay(c.chars, { mode: c.mode, typo, seed }, target)
      const run = planEvents(c.chars, {
        mode: c.mode, baseDelay: solved.delay, seed, typo,
      })
      check(`${c.name} seed=${seed}: solved quote == run`, solved.totalMs === run.runMs,
        `${solved.totalMs} vs ${run.runMs}`)
      check(`${c.name} seed=${seed}: run still reproduces the text`, replay(run.events) === c.chars.join(''))
    }
  }

  // Without a shared seed the quote describes a different person; this is the
  // drift the fix removes, kept as a guard that the test can tell them apart.
  const quote = solveBaseDelay(ascii, { mode: 'natural', typo: true, seed: 0x5eed }, 0, { min: 238, max: 238 })
  const other = planEvents(ascii, { mode: 'natural', baseDelay: 238, seed: 7, typo: true })
  check('different seeds really do plan different durations', quote.totalMs !== other.runMs)
}

// ── 2. First-key ceiling ────────────────────────────────────────────────────

console.log('=== 2. 首键等待不超过统一上限 ===')
{
  let worst = 0
  for (let seed = 1; seed <= 300; seed++) {
    const plan = planRun(ascii, { mode: 'natural', baseDelay: 5000, seed, typo: false })
    worst = Math.max(worst, plan.delays[0])
  }
  check('delays[0] <= 30000ms at a 5000ms base over 300 seeds', worst <= 30000, `worst ${worst}`)
}

// ── 3. Control characters ───────────────────────────────────────────────────

console.log('=== 3. 控制字符不会变成真实按键 ===')
{
  const s = (str) => sanitize(str).text
  const cps = (str) => Array.from(str, (ch) => ch.codePointAt(0))
  check('backspace 0x08 is removed', s('ab' + String.fromCodePoint(0x08) + 'c') === 'abc')
  check('bare ESC 0x1B is removed', s('a' + String.fromCodePoint(0x1b) + 'b') === 'ab')
  check('ANSI colour sequence removed whole',
    s(String.fromCodePoint(0x1b) + '[31mred' + String.fromCodePoint(0x1b) + '[0m') === 'red')
  check('ANSI sequence with several params removed whole',
    s('x' + String.fromCodePoint(0x1b) + '[1;38;5;196my') === 'xy')
  check('NUL, BEL and DEL are removed',
    s('a' + String.fromCodePoint(0x00) + 'b' + String.fromCodePoint(0x07) + 'c' + String.fromCodePoint(0x7f)) === 'abc')
  check('vertical tab and form feed become line breaks',
    s('a' + String.fromCodePoint(0x0b) + 'b' + String.fromCodePoint(0x0c) + 'c') === 'a\nb\nc')
  check('tab and newline survive', s('a\tb\nc') === 'a\tb\nc')
  check('CRLF still folds to one newline', s('a\r\nb') === 'a\nb')
  const leftover = cps(s(Array.from({ length: 32 }, (_, i) => String.fromCodePoint(i)).join('') + String.fromCodePoint(0x7f)))
  check('only tab and newline remain from the whole C0 range + DEL',
    leftover.every((cp) => cp === 0x09 || cp === 0x0a), leftover.join(','))
  const report = sanitize('a' + String.fromCodePoint(0x08) + 'b')
  check('removals are reported', report.total === 1 && report.changes[0].cp === 0x08)
  check('optional cleanup off still excludes destructive Backspace',
    sanitize('a' + String.fromCodePoint(0x08), { enabled: false }).text === 'a')
}

// ── 4. Case exposure ────────────────────────────────────────────────────────

console.log('=== 4. 大写锁定 / Shift 影响判定 ===')
{
  let w
  let Injector
  try {
    w = require('../electron/typer/win32')
    ;({ Injector } = require('../electron/typer/inject'))
  } catch (err) {
    console.log(`  SKIP  koffi unavailable: ${err.message}`)
  }
  if (w) {
    check('isCapsLockOn is exported and returns a boolean', typeof w.isCapsLockOn() === 'boolean')
    // en-US is installed on every Windows; use it so the expectations do not
    // depend on whatever layout the foreground window happens to have.
    const hkl = 0x04090409
    const sc = new Injector({ hkl, mode: 'scancode' })
    const exp = (ch) => sc.caseExposure(ch)
    check('letter: exposed to Caps Lock and Shift', exp('a').caps && exp('a').shift && exp('Q').caps)
    check('digit: Shift only', !exp('1').caps && exp('1').shift)
    check('symbol: Shift only', !exp('!').caps && exp('!').shift)
    check('space: Shift only', !exp(' ').caps && exp(' ').shift)
    check('Enter / Tab: never', !exp('\n').caps && !exp('\n').shift && !exp('\t').shift)
    check('Chinese (Unicode path): never', !exp('中').caps && !exp('中').shift)
    check('emoji (Unicode path): never', !exp('😀').caps && !exp('😀').shift)
    const uni = new Injector({ hkl, mode: 'unicode' })
    check('compatibility mode: letters never exposed', !uni.caseExposure('a').caps && !uni.caseExposure('a').shift)
  }
}

// ── 5. Wiring ───────────────────────────────────────────────────────────────

console.log('=== 5. 界面、预加载与主进程接线 ===')
{
  const app = read('src/App.vue')
  const main = read('electron/main.js')
  const preload = read('electron/preload.js')
  const worker = read('electron/typer/worker.js')

  check('UI sends the run seed with every duration request', /delayRange,\s*\n\s*seed: runSeed\.value/.test(app))
  check('UI sends the same seed when starting', /seed: runSeed\.value,\s*\n\s*inject: inject\.value/.test(app))
  check('UI draws a new seed after a run ends',
    (app.match(/runSeed\.value = newRunSeed\(\)/g) || []).length >= 3)
  check('changing delay no longer clears a solve in the shared watcher',
    /watch\(\[text, mode, inject, errorPercent, cleanHidden\], \(\) =>/.test(app) &&
    !/watch\(\[text, mode, inject, errorPercent, cleanHidden, delay\]/.test(app))
  check('a stale solve cannot land on new inputs', /request === solveRequest/.test(app))
  check('text is read-only for the whole run, pause included', /:readonly="busy"/.test(app))
  check('finished-run estimate is not reused', /busy\.value \? runInfo\.value\?\.estimateMs : 0/.test(app))
  check('dropped files are read, not navigated to', /addEventListener\('drop', onDrop\)/.test(app))
  check('case pause has its own message', /reason === 4/.test(app))
  check('countdown ESC is watched globally', /watchCountdownEscape\(\)/.test(app) && /onCountdownEscape/.test(app))

  check('main passes the seed into the solver', /seed: Number\.isInteger\(seed\) \? seed >>> 0 : undefined/.test(main))
  check('main refuses navigation', /'will-navigate', \(e\) => e\.preventDefault\(\)/.test(main))
  check('main denies new windows', /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/.test(main))
  check('errors always bring the window back',
    !/if \(hideWhileTyping\) showWindow\(\)\s*\n\s*disposeWorker\(\)\s*\n\s*break\s*\n\s*\}\s*\n\s*\}\)/.test(main) &&
    /send\('typing-error', \{ message \}\)\s*\n\s*showWindow\(\)/.test(main))
  check('countdown ESC watcher exists and stops when typing starts',
    /function watchCountdownEscape/.test(main) && /unwatchCountdownEscape\(\)\s*\n\s*return startTyping\(opts\)/.test(main))
  check('preload exposes the countdown ESC bridge',
    /'countdown-escape'/.test(preload) && /watchCountdownEscape/.test(preload) && /onCountdownEscape/.test(preload))
  check('dead window-options bridge removed', !/window-options/.test(preload))

  check('worker resolves one seed and reports it', /const seed = Number\.isInteger\(opts\.seed\)/.test(worker) && /\n\s*seed,\n/.test(worker))
  check('worker guards case state before each key', /guardTarget\(targetHwnd, ev, injector\)/.test(worker) && /PAUSE_CASE/.test(worker))
}

console.log(`\n估时与审查修复契约：通过 ${passed} 项，失败 ${failed} 项`)
process.exit(failed ? 1 : 0)
