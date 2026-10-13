'use strict'

// The EventPlan contract, and the proof that flattening itself preserves the
// pre-EventPlan schedule. Later named timing layers intentionally change it.
//
// Two claims are worth more than any statistic in the other suites:
//
//   1. whatever mistakes the model invents, replaying the plan leaves exactly
//      the text that was asked for;
//   2. the raw flattened plan executes on precisely the same millisecond as
//      the nested loop it replaced; the final timed plan matches planRun.
//
// The second is checked by running both schedulers side by side — the old one
// reimplemented here from the pre-refactor worker — over thousands of plans.
// Touches no Win32 API and no keyboard.
//
//   node test/plan-contract.js [--verbose]

const fs = require('fs')
const path = require('path')

const { planRun, solveBaseDelay } = require('../electron/typer/rhythm')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { flatten } = require('../electron/typer/model/event-timing')

const VERBOSE = process.argv.includes('--verbose')

// Must match worker.js.
const MIN_GAP = 4

const failures = []
const notes = []

function check(name, condition, detail) {
  const line = `${name}${detail ? '  (' + detail + ')' : ''}`
  if (condition) notes.push(`  PASS  ${line}`)
  else failures.push(`  FAIL  ${line}`)
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const fixtureDir = path.join(__dirname, 'fixtures')
const TEXTS = {
  ascii: fs.readFileSync(path.join(fixtureDir, 'ascii.txt'), 'utf8'),
  mixed: fs.readFileSync(path.join(fixtureDir, 'mixed.txt'), 'utf8'),
  unicode: fs.readFileSync(path.join(fixtureDir, 'unicode.txt'), 'utf8'),
  cn: '这是一段中文测试文本，用来检查输入法整词上屏与同音字错误。\n第二段在这里。'.repeat(4),
  tiny: 'ab',
  single: 'x',
  empty: '',
}

/**
 * Which injection path a character would take.
 *
 * The two extremes matter separately: the hold only elapses, and only comes off
 * the following gap, on the scancode path. On this machine's zh-CN layout
 * everything falls back to Unicode, so "all unicode" is not a hypothetical.
 */
const PATHS = {
  mixed: (ch) => (ch && ch.codePointAt(0) < 0x2000 ? 'scancode' : 'unicode'),
  allScancode: () => 'scancode',
  allUnicode: () => 'unicode',
}

// ── The two schedulers ──────────────────────────────────────────────────────

/**
 * The v6 loop, reproduced from worker.js as it stood before the EventPlan:
 * an outer walk over source characters with a nested loop for corrections.
 */
function scheduleOld(chars, plan, pathOf) {
  const { delays, dwells, typos } = plan
  const out = []
  let t = 0
  let lastDwell = 0

  const fire = (ch, hold) => {
    out.push({ ch, at: t, hold })
    const held = pathOf(ch === null ? '\b' : ch) === 'scancode' ? hold : 0
    lastDwell = held
    t += held
  }

  for (let i = 0; i < chars.length;) {
    t += Math.max(MIN_GAP, delays[i] - lastDwell)
    const ev = typos.get(i)
    if (ev) {
      for (let k = 0; k < ev.ops.length; k++) {
        const op = ev.ops[k]
        if (k > 0 && op.delay) t += op.delay
        fire(op.back ? null : op.ch, dwells[i])
      }
      i += ev.skip + 1
    } else {
      fire(chars[i], dwells[i])
      i++
    }
  }
  return out
}

/** The scheduler as it now stands: one flat list, no model logic. */
function scheduleNew(events, pathOf) {
  const out = []
  let t = 0
  let lastDwell = 0

  for (const ev of events) {
    t += ev.gapBasis === 'press' ? Math.max(MIN_GAP, ev.gap - lastDwell) : ev.gap
    const ch = ev.t === 'back' ? null : ev.ch
    out.push({ ch, at: t, hold: ev.hold })
    const held = pathOf(ev.t === 'back' ? '\b' : ev.ch) === 'scancode' ? ev.hold : 0
    lastDwell = held
    t += held
  }
  return out
}

function sameSchedule(a, b) {
  if (a.length !== b.length) return `长度 ${a.length} vs ${b.length}`
  for (let i = 0; i < a.length; i++) {
    if (a[i].ch !== b[i].ch) return `第 ${i} 个按键 ${JSON.stringify(a[i].ch)} vs ${JSON.stringify(b[i].ch)}`
    if (a[i].at !== b[i].at) return `第 ${i} 个时刻 ${a[i].at} vs ${b[i].at}`
    if (a[i].hold !== b[i].hold) return `第 ${i} 个按压 ${a[i].hold} vs ${b[i].hold}`
  }
  return null
}

// ── 1. 扁平化前后逐毫秒一致 ─────────────────────────────────────────────────

console.log('\n=== 1. 与扁平化前的调度逐毫秒对拍 ===')
{
  let compared = 0
  let firstFailure = null

  for (const [textName, text] of Object.entries(TEXTS)) {
    const chars = Array.from(text)
    for (const mode of ['natural', 'stable', 'slow']) {
      for (const typo of [false, true]) {
        for (const seed of [1, 17, 20260806, 4294967291]) {
          for (const baseDelay of [70, 100, 180]) {
            const opts = { mode, baseDelay, seed, typo, typoRate: 0.12 }
            const plan = planRun(chars, opts)
            const { events } = planEvents(chars, opts)
            const rawEvents = flatten(chars, plan.delays, plan.dwells, plan.typos)
            for (const [pathName, pathOf] of Object.entries(PATHS)) {
              const diff = sameSchedule(scheduleOld(chars, plan, pathOf), scheduleNew(rawEvents, pathOf))
              compared++
              if (diff && !firstFailure) {
                firstFailure = `${textName}/${mode}/typo=${typo}/seed=${seed}/${baseDelay}ms/${pathName}: ${diff}`
              }
            }
            if (JSON.stringify(plan.events) !== JSON.stringify(events) && !firstFailure) {
              firstFailure = `${textName}/${mode}/typo=${typo}/seed=${seed}/${baseDelay}ms: planRun/EventPlan mismatch`
            }
          }
        }
      }
    }
  }
  check('原始扁平化与旧调度逐毫秒相同，最终计划与 planRun 相同', firstFailure === null, firstFailure || `${compared} 组`)
  notes.push(`  INFO  对拍 ${compared} 组（7 段文本 × 3 模式 × 有无错字 × 4 种子 × 3 速度 × 3 注入路径）`)
}

// ── 2. 回放必须还原原文 ─────────────────────────────────────────────────────

console.log('\n=== 2. 回放还原原文 ===')
{
  let bad = 0
  let checked = 0
  let worstTypoCount = 0

  for (const [name, text] of Object.entries(TEXTS)) {
    for (const rate of [0, 0.05, 0.12, 0.3]) {
      for (let seed = 1; seed <= 40; seed++) {
        const chars = Array.from(text)
        const plan = planEvents(chars, { mode: 'natural', baseDelay: 90, seed, typo: rate > 0, typoRate: rate })
        checked++
        worstTypoCount = Math.max(worstTypoCount, plan.meta.typoCount)
        if (replay(plan.events) !== text) {
          bad++
          if (bad === 1) console.log(`    ${name} rate=${rate} seed=${seed} 回放不一致`)
        }
      }
    }
  }
  check('任何错字率下回放都与原文一字不差', bad === 0, `${checked} 个计划，最多一次 ${worstTypoCount} 处错字`)

  // Backspaces must never outrun what has been typed, or the plan would eat
  // text that was already in the target document before we started.
  let underflow = false
  for (let seed = 1; seed <= 200; seed++) {
    const { events } = planEvents(Array.from(TEXTS.mixed), { mode: 'natural', baseDelay: 90, seed, typo: true, typoRate: 0.3 })
    let depth = 0
    for (const ev of events) {
      depth += ev.t === 'back' ? -1 : 1
      if (depth < 0) underflow = true
    }
  }
  check('退格永不多于已敲入的字符（不会删掉目标窗口原有内容）', !underflow)
}

// ── 3. 进度记账 ─────────────────────────────────────────────────────────────

console.log('\n=== 3. 进度与行号记账 ===')
{
  let ok = true
  let detail = ''
  for (const [name, text] of Object.entries(TEXTS)) {
    const chars = Array.from(text)
    const newlines = chars.filter((c) => c === '\n').length
    for (const seed of [3, 99, 12345]) {
      const { events } = planEvents(chars, { mode: 'natural', baseDelay: 90, seed, typo: true, typoRate: 0.2 })
      const advance = events.reduce((s, e) => s + e.advance, 0)
      const lines = events.reduce((s, e) => s + e.lines, 0)
      if (advance !== chars.length || lines !== newlines) {
        ok = false
        detail = `${name} seed=${seed}: advance ${advance}/${chars.length} lines ${lines}/${newlines}`
      }
    }
  }
  check('advance 之和等于字符数、lines 之和等于换行数', ok, detail)

  // Progress must never claim a character is done before it is on screen and
  // correct — so the extra keystrokes of a correction advance nothing, and the
  // whole group lands on the last of them.
  const { events } = planEvents(Array.from(TEXTS.ascii), { mode: 'natural', baseDelay: 90, seed: 7, typo: true, typoRate: 0.25 })
  check('进度单调不减', events.every((e) => e.advance >= 0))
  check('存在 advance>1 的事件（纠错序列整组结算）', events.some((e) => e.advance > 1))
  check('存在 advance=0 的事件（纠错途中不算进度）', events.some((e) => e.advance === 0))
}

// ── 4. 事件本身合法 ─────────────────────────────────────────────────────────

console.log('\n=== 4. 事件字段合法性 ===')
{
  let ok = true
  let detail = ''
  const seen = { press: 0, release: 0, key: 0, back: 0 }

  for (const [name, text] of Object.entries(TEXTS)) {
    for (const mode of ['natural', 'stable']) {
      for (let seed = 1; seed <= 25; seed++) {
        const { events } = planEvents(Array.from(text), { mode, baseDelay: 90, seed, typo: mode === 'natural', typoRate: 0.15 })
        for (const ev of events) {
          seen[ev.gapBasis]++
          seen[ev.t]++
          const bad =
            !Number.isFinite(ev.gap) || ev.gap < 0 ||
            !Number.isFinite(ev.hold) || ev.hold < 0 ||
            (ev.t === 'key' && typeof ev.ch !== 'string') ||
            (ev.t === 'back' && ev.ch !== undefined) ||
            (ev.gapBasis !== 'press' && ev.gapBasis !== 'release') ||
            !Number.isInteger(ev.advance) || !Number.isInteger(ev.lines) ||
            (ev.pauseKind !== null && ev.pauseKind !== undefined &&
              !['reading', 'word', 'symbol', 'review', 'attention'].includes(ev.pauseKind))
          if (bad && !detail) { ok = false; detail = `${name}/${mode}/${seed}: ${JSON.stringify(ev)}` }
        }
      }
    }
  }
  check('所有事件字段合法（gap/hold 有限非负、类型齐全）', ok, detail)
  check('两种 gapBasis 都出现', seen.press > 0 && seen.release > 0,
    `press ${seen.press} / release ${seen.release}`)
  check('退格事件存在', seen.back > 0, `${seen.back} 次`)

  // Every keystroke is now an independent event, which is what lets the
  // scheduler check the foreground window before each one. If a correction were
  // still a group the plan would have to say so, and it does not.
  check('计划里不存在"组"的概念（每个按键都能被单独守卫）',
    Object.keys(planEvents(Array.from(TEXTS.ascii), { mode: 'natural', baseDelay: 90, seed: 5, typo: true, typoRate: 0.2 }).events[0])
      .every((k) => ['t', 'ch', 'gap', 'gapBasis', 'hold', 'pauseKind', 'advance', 'lines', 'shiftLead', 'shiftLag', 'shiftStart', 'shiftHold', 'shiftEnd'].includes(k)))

  const emptyPlan = planEvents([], { mode: 'natural', baseDelay: 90, seed: 1 })
  check('空文本产出空计划', emptyPlan.events.length === 0 && emptyPlan.runMs === 0)
}

// ── 5. 计划是确定的 ─────────────────────────────────────────────────────────

console.log('\n=== 5. 确定性 ===')
{
  const chars = Array.from(TEXTS.mixed)
  const opts = { mode: 'natural', baseDelay: 110, seed: 2468, typo: true, typoRate: 0.1 }
  const a = planEvents(chars, opts)
  const b = planEvents(chars, opts)
  check('同种子计划完全相同', JSON.stringify(a.events) === JSON.stringify(b.events))
  check('不同种子计划不同',
    JSON.stringify(a.events) !== JSON.stringify(planEvents(chars, { ...opts, seed: 2469 }).events))
  check('时长与 rhythm.planRun 一致', (() => {
    const p = planRun(chars, opts)
    return a.runMs === p.runMs && a.totalMs === p.totalMs && a.typoMs === p.typoMs
  })())
  check('meta 记录了按键数多于字符数（错字加的键）',
    a.meta.keystrokes > a.meta.chars, `${a.meta.keystrokes} 键 / ${a.meta.chars} 字`)
}

// ── 6. 快速输入（stable）路径 ───────────────────────────────────────────────

console.log('\n=== 6. 快速输入路径 ===')
{
  // The mode that does not pretend to be a person: a fixed interval, no model.
  // It shares the whole execution layer with the human model, so it has to be
  // held to the same contract — and its one job, hitting the interval exactly,
  // is the easy thing to break when the scheduler changes underneath it.
  const text = '这是快速输入测试 fast path test 😀\n第二行\ttab'
  const chars = Array.from(text)

  let exact = true
  let clean = true
  let detail = ''
  for (const base of [10, 20, 30, 50, 100, 250]) {
    const plan = planEvents(chars, { mode: 'stable', baseDelay: base, seed: 1, typo: false })
    const ev = plan.events

    if (replay(ev) !== text) { clean = false; detail = `${base}ms 回放不一致` }
    if (plan.meta.typoCount !== 0 || ev.length !== chars.length) {
      clean = false
      detail = `${base}ms 事件数 ${ev.length} / 字符 ${chars.length}，错字 ${plan.meta.typoCount}`
    }

    // What the scheduler will actually do: hold the key, then wait out the
    // remainder. The two together have to add back up to the interval that was
    // asked for, or "30ms 每字" silently is not 30ms per character.
    for (let i = 1; i < ev.length; i++) {
      const hold = ev[i - 1].hold
      const wait = ev[i].gapBasis === 'press' ? Math.max(MIN_GAP, ev[i].gap - hold) : ev[i].gap
      if (wait + hold !== base) { exact = false; detail = `${base}ms：第 ${i} 键实际 ${wait + hold}ms` }
    }
  }
  check('每档速度的实际键到键间隔精确等于设定值', exact, detail)
  check('固定间隔模式不产生错字、事件数等于字符数', clean, detail)

  // Below about 40ms per character a 28ms minimum hold no longer fits in the
  // gap, so the keystroke goes out as one batch with no hold at all. That is
  // correct here and wrong for the human model — which is exactly why the human
  // model has a 70ms floor and this does not.
  const fast = planEvents(chars, { mode: 'stable', baseDelay: 20, seed: 1 })
  const slow = planEvents(chars, { mode: 'stable', baseDelay: 100, seed: 1 })
  check('极快档按压降为 0（按下即抬起，单批发送）', fast.events.every((e) => e.hold === 0))
  check('较慢档仍有真实按压时长', slow.events.every((e) => e.hold >= 28))

  check('固定间隔模式与种子无关（不是人，没有个体差异）', (() => {
    const a = planEvents(chars, { mode: 'stable', baseDelay: 30, seed: 1 })
    const b = planEvents(chars, { mode: 'stable', baseDelay: 30, seed: 987654 })
    return JSON.stringify(a.events) === JSON.stringify(b.events)
  })())

  // The human model refuses to go below 70ms; this one must not inherit that.
  const long = Array.from('x'.repeat(3000))
  const solved = solveBaseDelay(long, { mode: 'stable' }, 30000)
  check('固定间隔模式不受 70ms 拟真下限限制', solved.delay < 70, `${solved.delay}ms/字`)
  check('固定间隔模式总时长反解精确',
    Math.abs(solved.totalMs - 30000) / 30000 < 0.01, `${(solved.totalMs / 1000).toFixed(1)}s`)
}

// ── Report ──────────────────────────────────────────────────────────────────

if (VERBOSE) notes.forEach((n) => console.log(n))
console.log('\n' + '='.repeat(62))
if (failures.length) {
  failures.forEach((f) => console.log(f))
  console.log('='.repeat(62))
  console.log(`  通过 ${notes.filter((n) => n.startsWith('  PASS')).length} 项，失败 ${failures.length} 项`)
  console.log('='.repeat(62))
  process.exit(1)
}
console.log('='.repeat(62))
console.log(`  通过 ${notes.filter((n) => n.startsWith('  PASS')).length} 项，失败 0 项`)
console.log('='.repeat(62))
