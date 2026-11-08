'use strict'

// Offline check of the rhythm and typo models. Touches no Win32 API and no
// keyboard — it only inspects the schedules the planner produces, so it is safe
// to run any time and is where the humanness claims actually get verified.
//
//   node test/rhythm-stats.js [--verbose]

const fs = require('fs')
const path = require('path')
const crypto = require('node:crypto')

const { buildPlan, planRun, solveBaseDelay, makeProfile, groupRngFor, atWordBoundary, bigramFactor,
  planIdeographGroups, createRng, isIdeograph, NATURAL_MIN_DELAY, DWELL_MIN,
  DWELL_MAX } = require('../electron/typer/rhythm')
const { planTypos } = require('../electron/typer/typo')
const { digraphFactor, keyForChar } = require('../electron/typer/keyboard-map')
const { createTimeCourse } = require('../electron/typer/model/time-course')

const VERBOSE = process.argv.includes('--verbose')
const BASE = 80
const SEED = 20260805

const failures = []
const notes = []

function check(name, condition, detail) {
  if (condition) {
    notes.push(`  PASS  ${name}${detail ? '  (' + detail + ')' : ''}`)
  } else {
    failures.push(`  FAIL  ${name}${detail ? '  (' + detail + ')' : ''}`)
  }
}

// ── Stats helpers ───────────────────────────────────────────────────────────

function mean(a) { return a.reduce((s, x) => s + x, 0) / a.length }

function quantile(a, q) {
  const s = [...a].sort((x, y) => x - y)
  const i = Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * q)))
  return s[i]
}

/** Lag-1 autocorrelation — the number that says "bursty", not "white noise". */
function autocorr1(a) {
  if (a.length < 3) return 0
  const m = mean(a)
  let num = 0
  let den = 0
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - m
    den += d * d
    if (i > 0) num += d * (a[i - 1] - m)
  }
  return den === 0 ? 0 : num / den
}

function histogram(values, buckets = 12) {
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const width = (hi - lo) / buckets || 1
  const counts = new Array(buckets).fill(0)
  for (const v of values) {
    counts[Math.min(buckets - 1, Math.floor((v - lo) / width))]++
  }
  const peak = Math.max(...counts)
  const lines = counts.map((c, i) => {
    const from = Math.round(lo + i * width)
    const to = Math.round(lo + (i + 1) * width)
    const bar = '█'.repeat(Math.round((c / peak) * 40))
    return `    ${String(from).padStart(6)}–${String(to).padEnd(6)} ${bar} ${c}`
  })
  return lines.join('\n')
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const ASCII_TEXT = fs.readFileSync(path.join(__dirname, 'fixtures', 'ascii.txt'), 'utf8')
  .replace(/\r\n/g, '\n')
const MIXED_TEXT = fs.readFileSync(path.join(__dirname, 'fixtures', 'mixed.txt'), 'utf8')
  .replace(/\r\n/g, '\n')

// A long ASCII-only body so the latin statistics aren't diluted by CJK groups.
const LATIN_BODY = (ASCII_TEXT + '\n').repeat(6)

// ── 1. Distribution shape ───────────────────────────────────────────────────

console.log('=== 1. 自然模式击键间隔分布（纯 ASCII，排除结构性停顿） ===')
{
  const chars = Array.from(LATIN_BODY)
  const { delays } = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: SEED })

  // Keep only gaps between two ordinary characters: structural pauses after
  // newlines and sentence ends are a separate phenomenon.
  const plain = []
  for (let i = 1; i < chars.length; i++) {
    const prev = chars[i - 1]
    if (prev === '\n' || '.!?,;:'.includes(prev)) continue
    plain.push(delays[i])
  }

  const m = mean(plain)
  const med = quantile(plain, 0.5)
  const p95 = quantile(plain, 0.95)
  console.log(`  n=${plain.length}  mean=${m.toFixed(1)}ms  median=${med}ms  p95=${p95}ms  base=${BASE}ms`)
  if (VERBOSE) console.log(histogram(plain))

  check('自然模式均值落在基础间隔附近', m > BASE * 0.7 && m < BASE * 1.6, `mean=${m.toFixed(1)} base=${BASE}`)
  // Log-normal is right-skewed: the mean sits above the median and the tail is long.
  check('分布右偏（对数正态特征：均值 > 中位数）', m > med, `mean=${m.toFixed(1)} median=${med}`)
  check('存在长尾（p95 明显高于中位数）', p95 > med * 1.5, `p95=${p95} median=${med}`)
}

// ── 2. Burstiness ───────────────────────────────────────────────────────────

console.log('\n=== 2. 突发性（真人一阵快一阵慢，v5 是独立同分布随机） ===')
{
  const chars = Array.from(LATIN_BODY)
  const { delays } = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: SEED })

  const logs = []
  for (let i = 1; i < chars.length; i++) {
    const prev = chars[i - 1]
    if (prev === '\n' || '.!?,;:'.includes(prev)) continue
    logs.push(Math.log(delays[i]))
  }
  const ac = autocorr1(logs)

  // Same text under v5's model: an independent uniform draw per character.
  const rng = createRng(SEED)
  const uniformLogs = logs.map(() => Math.log(60 + rng() * 90))
  const acUniform = autocorr1(uniformLogs)

  console.log(`  v6 lag-1 自相关 = ${ac.toFixed(4)}`)
  console.log(`  v5 式独立均匀分布 lag-1 自相关 = ${acUniform.toFixed(4)}（应接近 0）`)

  check('v6 击键节奏有正自相关（成块的快慢起伏）', ac > 0.08, `r1=${ac.toFixed(4)}`)
  check('对照组（独立均匀）自相关接近 0', Math.abs(acUniform) < 0.05, `r1=${acUniform.toFixed(4)}`)
}

// ── 3. Digraph effect ───────────────────────────────────────────────────────

console.log('\n=== 3. 键距效应（同指连击慢，左右手交替快） ===')
{
  const chars = Array.from(LATIN_BODY)
  const { delays } = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: SEED })

  const sameFinger = []
  const altHand = []
  for (let i = 1; i < chars.length; i++) {
    const prev = chars[i - 1]
    if (prev === '\n' || '.!?,;:'.includes(prev)) continue
    const f = digraphFactor(prev, chars[i])
    if (f >= 1.4) sameFinger.push(delays[i])
    else if (f <= 0.8) altHand.push(delays[i])
  }

  const mSame = mean(sameFinger)
  const mAlt = mean(altHand)
  console.log(`  同指连击 n=${sameFinger.length} mean=${mSame.toFixed(1)}ms`)
  console.log(`  左右手交替 n=${altHand.length} mean=${mAlt.toFixed(1)}ms`)
  console.log(`  比值 = ${(mSame / mAlt).toFixed(2)}×`)

  check('同指连击显著慢于左右手交替', mSame > mAlt * 1.3, `${mSame.toFixed(1)} vs ${mAlt.toFixed(1)}`)
}

// ── 4. Chinese IME batching ─────────────────────────────────────────────────

console.log('\n=== 4. 中文节奏（敲拼音无输出 → 整词上屏，v5 完全没有） ===')
{
  const chars = Array.from(MIXED_TEXT)
  const { delays } = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: SEED })
  // Must be the same stream buildPlan used, or "word start" and "word inner"
  // land on different characters than the schedule actually treated as such.
  const { groupStart, groupLen } = planIdeographGroups(chars, groupRngFor(SEED))

  const commit = []
  const within = []
  const lens = []
  for (let i = 1; i < chars.length; i++) {
    if (!isIdeograph(chars[i].codePointAt(0))) continue
    const prev = chars[i - 1]
    // Skip group starts that also carry a structural pause; they'd inflate the
    // "commit" number without telling us anything about the batching model.
    if (prev === '\n' || '。！？，、；：'.includes(prev)) continue
    if (groupStart[i]) { commit.push(delays[i]); lens.push(groupLen[i]) } else within.push(delays[i])
  }

  const mCommit = mean(commit)
  const mWithin = mean(within)
  console.log(`  词首（敲拼音）n=${commit.length} mean=${mCommit.toFixed(1)}ms`)
  console.log(`  词内（整批上屏）n=${within.length} mean=${mWithin.toFixed(1)}ms`)
  console.log(`  平均词长 = ${mean(lens).toFixed(2)} 字`)

  check('存在中文分组', commit.length > 20 && within.length > 20, `${commit.length}/${within.length}`)
  check('词内间隔远小于词首间隔', mWithin * 3 < mCommit, `${mWithin.toFixed(1)} vs ${mCommit.toFixed(1)}`)
  check('词内间隔在整批上屏量级（<60ms）', mWithin < 60, `${mWithin.toFixed(1)}ms`)
  check('平均词长在 2–4 字之间', mean(lens) >= 2 && mean(lens) <= 4, mean(lens).toFixed(2))
}

// ── 5. Structural pauses ────────────────────────────────────────────────────

console.log('\n=== 5. 结构性停顿（句末 / 分句 / 换行 / 段落） ===')
{
  const chars = Array.from(MIXED_TEXT)
  const { delays } = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: SEED })

  const after = { sentence: [], clause: [], newline: [], plain: [] }
  for (let i = 1; i < chars.length; i++) {
    const prev = chars[i - 1]
    if (prev === '\n') after.newline.push(delays[i])
    else if ('.!?。！？'.includes(prev)) after.sentence.push(delays[i])
    else if (',;:，、；：'.includes(prev)) after.clause.push(delays[i])
    else after.plain.push(delays[i])
  }

  for (const [k, v] of Object.entries(after)) {
    if (v.length) console.log(`  ${k.padEnd(9)} n=${String(v.length).padStart(4)} mean=${mean(v).toFixed(1)}ms`)
  }

  check('句末停顿 > 普通间隔', mean(after.sentence) > mean(after.plain) * 2, `${mean(after.sentence).toFixed(0)} vs ${mean(after.plain).toFixed(0)}`)
  check('分句停顿 > 普通间隔', mean(after.clause) > mean(after.plain) * 1.4, `${mean(after.clause).toFixed(0)} vs ${mean(after.plain).toFixed(0)}`)
  check('换行停顿 > 分句停顿', mean(after.newline) > mean(after.clause), `${mean(after.newline).toFixed(0)} vs ${mean(after.clause).toFixed(0)}`)
}

// ── 6. Stable mode stays mechanical ─────────────────────────────────────────

console.log('\n=== 6. 稳定模式（UI 承诺"固定间隔"，必须真的固定） ===')
{
  const chars = Array.from(MIXED_TEXT)
  const { delays, totalMs } = buildPlan(chars, { mode: 'stable', baseDelay: 25, seed: SEED })
  const rest = Array.from(delays).slice(1)
  const allEqual = rest.every((d) => d === 25)
  console.log(`  n=${rest.length}  全部 = 25ms: ${allEqual}  合计=${totalMs}ms`)
  check('稳定模式所有间隔完全一致', allEqual)
  check('稳定模式首字符不等待', delays[0] === 0, `delays[0]=${delays[0]}`)
  check('稳定模式总时长 = (n-1) × 间隔', totalMs === 25 * (chars.length - 1), String(totalMs))
}

// ── 7. Slow mode ────────────────────────────────────────────────────────────

console.log('\n=== 7. 慢速安全模式 ===')
{
  const chars = Array.from(LATIN_BODY)
  const natural = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: SEED })
  const slow = buildPlan(chars, { mode: 'slow', baseDelay: BASE, seed: SEED })
  const ratio = slow.totalMs / natural.totalMs
  console.log(`  natural=${(natural.totalMs / 1000).toFixed(1)}s  slow=${(slow.totalMs / 1000).toFixed(1)}s  ratio=${ratio.toFixed(2)}×`)
  check('慢速模式明显慢于自然模式', ratio > 1.8, `${ratio.toFixed(2)}×`)
}

// ── 8. Determinism ──────────────────────────────────────────────────────────

console.log('\n=== 8. 可复现性（同 seed 同结果，测试才有意义） ===')
{
  const chars = Array.from(MIXED_TEXT)
  const a = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: 42 })
  const b = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: 42 })
  const c = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: 43 })
  const same = a.delays.every((d, i) => d === b.delays[i])
  const differs = !a.delays.every((d, i) => d === c.delays[i])
  check('同一 seed 产生完全相同的计划', same)
  check('不同 seed 产生不同的计划', differs)
  console.log(`  seed42 总时长=${(a.totalMs / 1000).toFixed(1)}s  seed43 总时长=${(c.totalMs / 1000).toFixed(1)}s`)
}

// ── 9. Typo model reconstructs the source exactly ───────────────────────────

console.log('\n=== 9. 错字模型（过程有噪声，最终文本必须一字不差） ===')
{
  const chars = Array.from(MIXED_TEXT)
  const kinds = { neighbor: 0, transpose: 0, double: 0 }
  let checkedSeeds = 0
  let allExact = true
  let totalEvents = 0

  // Replay every event against a virtual buffer — this is the property that
  // makes the feature safe to ship at all.
  for (let seed = 1; seed <= 60; seed++) {
    const typos = planTypos(chars, { rate: 0.05, seed })
    totalEvents += typos.size
    for (const ev of typos.values()) kinds[ev.kind]++

    const buf = []
    for (let i = 0; i < chars.length; ) {
      const ev = typos.get(i)
      if (ev) {
        for (const op of ev.ops) {
          if (op.back) buf.pop()
          else buf.push(op.ch)
        }
        i += ev.skip + 1
      } else {
        buf.push(chars[i])
        i++
      }
    }
    if (buf.join('') !== chars.join('')) {
      allExact = false
      console.log(`  seed ${seed}: 重建结果与原文不一致`)
      break
    }
    checkedSeeds++
  }

  console.log(`  ${checkedSeeds} 个 seed，共 ${totalEvents} 个错字事件`)
  console.log(`  类型分布：邻键 ${kinds.neighbor} · 换位 ${kinds.transpose} · 重复键 ${kinds.double}`)
  check('所有 seed 下错字纠正后与原文完全一致', allExact)
  check('邻键和换位都会出现，不再有重复按键', kinds.neighbor > 0 && kinds.transpose > 0 && kinds.double === 0)
  check('邻键错字是最常见的一类', kinds.neighbor > kinds.transpose)

  const off = planTypos(chars, { rate: 0, seed: 1 })
  check('rate=0 时不产生任何错字', off.size === 0, `size=${off.size}`)
}

// ── 10. Sanity bounds ───────────────────────────────────────────────────────

console.log('\n=== 10. 边界与健壮性 ===')
{
  check('空文本不炸', buildPlan([], { mode: 'natural', baseDelay: 80 }).delays.length === 0)
  // The first slot is the pause before typing starts. The adaptive pace layer
  // may scale it below the old fixed 300ms threshold; keep the behavioral
  // contract (a positive bounded reading pause), not that obsolete preset.
  const firstNatural = buildPlan(['a'], { mode: 'natural', baseDelay: 80 }).delays[0]
  check('模拟真人：开打前有思考停顿', firstNatural > 0 && firstNatural <= 30000, `${firstNatural}ms`)
  check('稳定模式：首位仍为 0', buildPlan(['a'], { mode: 'stable', baseDelay: 80 }).delays[0] === 0)

  const big = buildPlan(Array.from('测试'.repeat(50000)), { mode: 'natural', baseDelay: 80, seed: 7 })
  check('10 万字符可以规划', big.delays.length === 100000)

  for (const mode of ['natural', 'slow', 'stable']) {
    for (const base of [10, 80, 1000, 5000]) {
      const { delays } = buildPlan(Array.from(MIXED_TEXT), { mode, baseDelay: base, seed: 3 })
      const bad = Array.from(delays).findIndex((d, i) => i > 0 && (!Number.isInteger(d) || d < 0 || d > 30000))
      check(`${mode}/${base}ms 全部延迟为合法整数`, bad === -1, bad === -1 ? '' : `index ${bad} = ${delays[bad]}`)
    }
  }
}

// ── 11. Key hold (dwell) ────────────────────────────────────────────────────
//
// A physical keystroke rests on the key for 60–120ms. Sending down and up in
// one batch gives a 0ms hold, which nothing with fingers can produce.

console.log('\n=== 11. 按键保持时长 ===')
{
  const chars = Array.from(MIXED_TEXT)
  const { delays, dwells } = buildPlan(chars, { mode: 'natural', baseDelay: BASE, seed: SEED })

  const all = Array.from(dwells)
  const held = all.filter((d) => d > 0)
  const mean = held.reduce((a, b) => a + b, 0) / held.length
  const min = Math.min(...held)
  const max = Math.max(...held)
  console.log(`  保持时长：均值 ${mean.toFixed(1)}ms  最短 ${min}ms  最长 ${max}ms  有保持的字符 ${held.length}/${all.length}`)

  // Only characters that can go in as real keys matter here: the ones inside a
  // Chinese word commit in a 27ms burst through Unicode, where there is no key
  // to hold in the first place.
  const physical = chars
    .map((ch, i) => ({ ch, d: all[i] }))
    .filter((x) => keyForChar(x.ch))
  const physicalHeld = physical.filter((x) => x.d > 0)

  check('每个字符都有保持时长字段', all.length === chars.length)
  check('保持时长全部为非负整数', all.every((d) => Number.isInteger(d) && d >= 0))
  check('拟真模式的实体按键全部有真实按压时长', physicalHeld.length === physical.length,
    `${physicalHeld.length}/${physical.length}`)
  check('保持时长不低于下限', min >= DWELL_MIN, `min=${min}`)
  check('保持时长不超过上限', max <= DWELL_MAX, `max=${max}`)
  check('均值落在真人区间 40–120ms', mean > 40 && mean < 120, `${mean.toFixed(1)}ms`)
  check('不是常数（有分布）', new Set(held).size > 20, `${new Set(held).size} 个不同值`)

  // The hold overlaps the wait that follows it; if it were longer, subtracting
  // it in the worker would floor the gap and stretch the whole schedule.
  const overrun = all.findIndex((d, i) => i < all.length - 1 && d > Math.max(DWELL_MIN, delays[i + 1] - 1))
  check('保持时长不超过其后的击键间隔', overrun === -1,
    overrun === -1 ? '' : `index ${overrun}: dwell=${all[overrun]} gap=${delays[overrun + 1]}`)

  // The floor is what protects the holds: 拟真 refuses to be driven faster than
  // a hand can move, so the case where every press collapses to 0ms is gone.
  const tooFast = buildPlan(chars, { mode: 'natural', baseDelay: 12, seed: SEED })
  const atFloor = buildPlan(chars, { mode: 'natural', baseDelay: NATURAL_MIN_DELAY, seed: SEED })
  check('拟真模式拒绝低于速度下限', tooFast.totalMs === atFloor.totalMs,
    `${tooFast.totalMs} vs ${atFloor.totalMs}`)
  const floorHeld = chars
    .map((ch, i) => keyForChar(ch) ? tooFast.dwells[i] : null)
    .filter((x) => x !== null)
  check('速度下限处的实体按键仍全部按住', floorHeld.every((x) => x > 0),
    `${floorHeld.filter((x) => x > 0).length}/${floorHeld.length}`)
  check('保住的按压仍然合法', floorHeld.every((x) => x >= DWELL_MIN && x <= DWELL_MAX))

  // Exercise the full adaptive speed range so no speed bin can silently lose
  // physical key holds at its floor.
  let mapped = 0
  let zeroHolds = 0
  for (const speed of [70, 120, 220, 500, 1000]) {
    for (const seed of [3, 17, 91]) {
      const p = buildPlan(Array.from(ASCII_TEXT), {
        mode: 'natural', baseDelay: speed, seed,
      })
      Array.from(ASCII_TEXT).forEach((ch, i) => {
        if (!keyForChar(ch)) return
        mapped++
        if (p.dwells[i] === 0) zeroHolds++
      })
    }
  }
  check('自适应速度档的实体按键都不退化为 0ms', zeroHolds === 0,
    `${zeroHolds}/${mapped}`)

  // 稳定 mode never claimed to be a person, so it keeps its full speed range.
  const fastStable = buildPlan(chars, { mode: 'stable', baseDelay: 12, seed: SEED })
  check('稳定模式不受拟真下限限制', fastStable.delays[1] === 12, String(fastStable.delays[1]))

  const stable = Array.from(buildPlan(chars, { mode: 'stable', baseDelay: BASE, seed: SEED }).dwells)
  check('稳定模式保持时长恒定', new Set(stable).size === 1, `${new Set(stable).size} 个不同值`)

  for (const mode of ['natural', 'slow', 'stable']) {
    for (const base of [10, 80, 1000, 5000]) {
      const { dwells: d } = buildPlan(chars, { mode, baseDelay: base, seed: 3 })
      const bad = Array.from(d).findIndex((x) => !Number.isInteger(x) || x < 0 || (x > 0 && (x < DWELL_MIN || x > DWELL_MAX)))
      check(`${mode}/${base}ms 保持时长合法`, bad === -1, bad === -1 ? '' : `index ${bad} = ${d[bad]}`)
    }
  }
}

// ── 12. Solving for a wanted duration ───────────────────────────────────────

console.log('\n=== 12. 按目标时长反解速度 ===')
{
  const chars = Array.from(MIXED_TEXT.repeat(4))
  const probe = solveBaseDelay(chars, { mode: 'natural' }, 0)
  console.log(`  ${chars.length} 字：最快 ${(probe.minMs / 1000).toFixed(1)}s，最慢 ${(probe.maxMs / 1000).toFixed(0)}s`)

  check('最快时长小于最慢时长', probe.minMs < probe.maxMs)
  check('目标为 0 时贴到拟真速度下限', probe.clamped === 'min' && probe.delay === NATURAL_MIN_DELAY,
    `delay=${probe.delay}`)
  const stableProbe = solveBaseDelay(chars, { mode: 'stable' }, 0)
  check('稳定模式仍可解到 10ms', stableProbe.delay === 10, `delay=${stableProbe.delay}`)

  for (const targetSec of [30, 90, 300, 900]) {
    const target = targetSec * 1000
    const r = solveBaseDelay(chars, { mode: 'natural' }, target)
    if (target < probe.minMs || target > probe.maxMs) {
      check(`${targetSec}s 超出可达范围时明确标记`, r.clamped !== null, String(r.clamped))
      continue
    }
    const err = Math.abs(r.totalMs - target) / target
    console.log(`  目标 ${targetSec}s → 间隔 ${r.delay}ms/字，实际规划 ${(r.totalMs / 1000).toFixed(1)}s（误差 ${(err * 100).toFixed(1)}%）`)
    check(`${targetSec}s 目标误差在 2% 以内`, err < 0.02, `${(err * 100).toFixed(2)}%`)
    check(`${targetSec}s 解出的间隔在合法范围`, r.delay >= 10 && r.delay <= 5000, String(r.delay))
  }

  // The bisection is only valid because duration never decreases as the
  // interval grows; if that ever stopped holding, the search would return junk.
  let prev = -1
  let monotonic = true
  for (const d of [10, 20, 40, 80, 160, 320, 640, 1280, 2560, 5000]) {
    const t = planRun(chars, { mode: 'natural', baseDelay: d, seed: 0x5eed }).runMs
    if (t < prev) monotonic = false
    prev = t
  }
  check('时长对间隔单调不减（二分法前提）', monotonic)

  check('空文本反解不炸', solveBaseDelay([], { mode: 'natural' }, 60000).totalMs === 0)
}

// ── 13. Warm-up, fatigue, heavy tail, muscle memory ─────────────────────────

console.log('\n=== 13. 热身 / 疲劳 / 长尾 / 肌肉记忆 ===')
{
  const phrase = 'the quick brown fox jumps over the lazy dog. '
  const long = Array.from(phrase.repeat(220))
  const d = Array.from(buildPlan(long, { mode: 'natural', baseDelay: BASE, seed: SEED }).delays)
  const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }

  // Every constant is now drawn per run, so a single seed proves nothing about
  // the model — one typist may barely warm up. These effects only exist as
  // tendencies across typists, and that is how they have to be measured.
  const ratios = { warm: [], fatigue: [] }
  let pooledLongPauses = 0
  for (let s = 1; s <= 40; s++) {
    const dd = Array.from(buildPlan(long, { mode: 'natural', baseDelay: BASE, seed: s }).delays)
    // Compare the same character positions, not a short prefix against a
    // different mixture of spaces, punctuation and finger transitions.
    const offset = Math.ceil(1000 / phrase.length) * phrase.length
    ratios.warm.push(median(dd.slice(1, 22)) / median(dd.slice(offset + 1, offset + 22)))
    ratios.fatigue.push(median(dd.slice(d.length - 1000)) / median(dd.slice(200, 1200)))
    pooledLongPauses += dd.filter((x) => x >= 2000).length
  }
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length
  console.log(`  40 个画像：热身比 ${avg(ratios.warm).toFixed(3)}×  疲劳比 ${avg(ratios.fatigue).toFixed(3)}×`)
  check('平均而言开头比中段慢（热身）', avg(ratios.warm) > 1.06, avg(ratios.warm).toFixed(3))
  check('平均而言长文末段比前段慢（疲劳）', avg(ratios.fatigue) > 1.03, avg(ratios.fatigue).toFixed(3))
  check('热身强度因画像而异（不是固定曲线）',
    Math.max(...ratios.warm) - Math.min(...ratios.warm) > 0.1,
    `${Math.min(...ratios.warm).toFixed(2)} – ${Math.max(...ratios.warm).toFixed(2)}`)

  const longPauses = pooledLongPauses
  const pooledCharacters = d.length * 40
  console.log(`  ≥2s 的长停顿 ${longPauses} 次 / ${pooledCharacters} 字（全部 40 个固定 seed）`)
  check('存在罕见长停顿', longPauses >= 3, String(longPauses))
  check('长停顿确实罕见', longPauses < pooledCharacters * 0.02, `${(longPauses / pooledCharacters * 100).toFixed(2)}%`)

  // Nobody types "bro", stops for three seconds, then types "wn". Every pause
  // long enough to read as thinking must sit between words, never inside one.
  const midWord = []
  for (const [text, label] of [[long, '英文'], [Array.from(MIXED_TEXT), '中英混排']]) {
    for (let s = 1; s <= 12; s++) {
      const plan = buildPlan(text, { mode: 'natural', baseDelay: BASE, seed: s })
      const { groupStart } = planIdeographGroups(text, groupRngFor(s))
      for (let i = 1; i < text.length; i++) {
        if (plan.delays[i] < 1500) continue
        // A newly planned number/symbol run is also a semantic boundary,
        // including after a Chinese IME commit with no literal space.
        if (atWordBoundary(text[i - 1]) || groupStart[i] ||
          plan.pauseKinds[i] === 'symbol' || plan.pauseKinds[i] === 'review') continue
        midWord.push(`${label} seed${s} #${i} ${plan.delays[i]}ms 在「${text.slice(i - 3, i + 3).join('')}」中间`)
      }
    }
  }
  check('没有任何长停顿落在词中间', midWord.length === 0,
    midWord.length ? `${midWord.length} 处，例如 ${midWord[0]}` : '')

  // The tail is the point: a log-normal alone cannot produce these.
  const p999 = [...d].sort((a, b) => a - b)[Math.floor(d.length * 0.999)]
  check('99.9 分位显著高于中位数', p999 > median(d) * 8, `p99.9=${p999} 中位=${median(d)}`)

  check('常见二连击更快', bigramFactor('t', 'h') < 1 && bigramFactor('i', 'n') < 1)
  check('罕见二连击不加速', bigramFactor('q', 'z') === 1 && bigramFactor('x', 'v') === 1)
  check('二连击判定不分大小写', bigramFactor('T', 'H') === bigramFactor('t', 'h'))
  check('中文不参与二连击加速', bigramFactor('中', '文') === 1)
}

// ── 14. Chinese mistakes and what mistakes cost ─────────────────────────────

console.log('\n=== 14. 中文错字（选错同音字 / 整词重选）与错字耗时 ===')
{
  const cn = Array.from('他站在窗前，看着远处的灯火一盏盏亮起来，心里忽然安静下来。她说这样也好，不必再去想那些事情了。'.repeat(6))

  let events = 0
  let kinds = new Set()
  let mismatched = 0
  let overheadShare = []

  for (let s = 1; s <= 25; s++) {
    const r = planRun(cn, { mode: 'natural', baseDelay: 120, seed: s, typo: true, typoRate: 0.10 })

    // Whatever the mistakes are, the text left on screen must be the original.
    let out = ''
    for (let i = 0; i < cn.length; ) {
      const e = r.typos.get(i)
      if (e) {
        for (const op of e.ops) { if (op.back) out = out.slice(0, -1); else out += op.ch }
        i += e.skip + 1
      } else { out += cn[i]; i++ }
    }
    if (out !== cn.join('')) mismatched++

    events += r.typos.size
    for (const e of r.typos.values()) kinds.add(e.kind)
    overheadShare.push(r.typoMs / r.runMs)
  }

  const avgShare = overheadShare.reduce((a, b) => a + b, 0) / overheadShare.length
  console.log(`  25 次运行：共 ${events} 个中文错字事件，类型 ${[...kinds].join(' / ')}`)
  console.log(`  错字开销占总时长 ${(avgShare * 100).toFixed(1)}%`)

  check('中文会打错', events > 25, `${events} 个事件`)
  check('中文错字纠正后与原文一字不差', mismatched === 0, `${mismatched} 次不一致`)
  check('中文同音错词使用统一标签', kinds.size === 1 && kinds.has('wrong-homophone'),
    [...kinds].join(','))
  check('错字不落在中文词中间', [...Array(25).keys()].every((n) => {
    const r = planRun(cn, { mode: 'natural', baseDelay: 120, seed: n + 1, typo: true, typoRate: 0.10 })
    for (const [i] of r.typos) {
      if (isIdeograph(cn[i].codePointAt(0)) && !r.groupStart[i]) return false
    }
    return true
  }))

  // A duration that ignores the corrections is a duration that always runs long.
  const noTypo = planRun(cn, { mode: 'natural', baseDelay: 120, seed: 3, typo: false })
  const withTypo = planRun(cn, { mode: 'natural', baseDelay: 120, seed: 3, typo: true, typoRate: 0.10 })
  check('错字开销被算进耗时', withTypo.runMs > noTypo.runMs, `${noTypo.runMs} → ${withTypo.runMs}`)
  check('不开错字时开销为零', noTypo.typoMs === 0, String(noTypo.typoMs))
  check('错字开销占比合理（5%–40%）', avgShare > 0.05 && avgShare < 0.4, `${(avgShare * 100).toFixed(1)}%`)

  // And the solver has to be quoting that same number.
  const solved = solveBaseDelay(cn, { mode: 'natural', typo: true, typoRate: 0.10 }, 240000)
  const actual = planRun(cn, {
    mode: 'natural',
    baseDelay: solved.delay,
    seed: 0x5eed,
    typo: true,
    typoRate: 0.10,
  })
  console.log(`  目标 240s → ${solved.delay}ms/字，含错字实际 ${(actual.runMs / 1000).toFixed(1)}s`)
  check('时长反解算的是含错字的时间', Math.abs(actual.runMs - 240000) / 240000 < 0.03,
    `${(actual.runMs / 1000).toFixed(1)}s`)
}

// ── Report ──────────────────────────────────────────────────────────────────

// ── 15. Elapsed-time dynamics ───────────────────────────────────────────────

console.log('\n=== 15. 按实际时间演化（热身 / 疲劳 / 快慢段 / 犹豫 / 保持） ===')
{
  const profile = {
    warmupPeak: 1.36,
    fatigueMax: 0.18,
  }
  const template = { fatigue: 1, variation: 1 }
  const course = createTimeCourse({ seed: SEED, profile, template })

  const start = course.at(0, 0)
  const settled = course.at(120000, 120000)
  const early = course.at(120000, 60000)
  const mid = course.at(120000, 30 * 60000)
  const late = course.at(120000, 120 * 60000)

  check('热身按手部活动时间衰减', start.warmup > 0.99 && settled.warmup < 0.01,
    `${start.warmup.toFixed(3)} → ${settled.warmup.toFixed(3)}`)
  check('短任务几乎没有疲劳', early.fatigue === 0, early.fatigue.toFixed(3))
  check('疲劳按整次任务时间缓慢累积并饱和', mid.fatigue > early.fatigue && late.fatigue > mid.fatigue && late.fatigue < 1,
    `${early.fatigue.toFixed(3)} → ${mid.fatigue.toFixed(3)} → ${late.fatigue.toFixed(3)}`)

  // Compare window averages so the two smooth focus waves do not decide the
  // result merely because one timestamp happens to land on a crest.
  const windowMean = (minute, key) => {
    const values = []
    for (let s = 0; s < 300; s++) values.push(course.at(120000, (minute * 60 + s) * 1000)[key])
    return mean(values)
  }
  const errorEarly = windowMean(1, 'errorMul')
  const errorLate = windowMean(90, 'errorMul')
  const thinkEarly = windowMean(1, 'thinkMul')
  const thinkLate = windowMean(90, 'thinkMul')
  check('错误倾向随长时任务轻微上升', errorLate > errorEarly + 0.08,
    `${errorEarly.toFixed(3)} → ${errorLate.toFixed(3)}`)
  check('词间犹豫随长时任务轻微上升', thinkLate > thinkEarly + 0.04,
    `${thinkEarly.toFixed(3)} → ${thinkLate.toFixed(3)}`)

  const samples = []
  for (let s = 0; s <= 600; s++) samples.push(course.at(120000, s * 1000))
  const maxPaceStep = Math.max(...samples.slice(1).map((x, i) => Math.abs(x.paceMul - samples[i].paceMul)))
  const dwellValues = samples.map((x) => x.dwellMul)
  check('快慢段连续变化，没有参数跳变', maxPaceStep < 0.025, `最大每秒变化 ${maxPaceStep.toFixed(4)}`)
  check('按键保持只作小幅漂移', Math.max(...dwellValues) - Math.min(...dwellValues) < 0.08,
    `${Math.min(...dwellValues).toFixed(3)}–${Math.max(...dwellValues).toFixed(3)}`)
  check('同一 seed 的时间曲线可复现',
    JSON.stringify(course.at(33333, 777777)) ===
      JSON.stringify(createTimeCourse({ seed: SEED, profile, template }).at(33333, 777777)))

  const chars = Array.from('the quick brown fox types a long document carefully. '.repeat(110))
  const fast = buildPlan(chars, {
    mode: 'natural', baseDelay: 80, seed: 713,
  })
  const slow = buildPlan(chars, {
    mode: 'natural', baseDelay: 400, seed: 713,
  })
  const tail = (plan) => mean(Array.from(plan.errorMultipliers).slice(-600))
  check('相同字数但耗时更久时，后段疲劳更明显', tail(slow) > tail(fast) + 0.02,
    `快 ${tail(fast).toFixed(3)} / 慢 ${tail(slow).toFixed(3)}`)
  check('自适应模型的错误倾向会随时间变化',
    new Set(Array.from(fast.errorMultipliers, (x) => x.toFixed(3))).size > 20)

  const another = buildPlan(chars, {
    mode: 'natural', baseDelay: 80, seed: 714,
  })
  check('同一速度、换一次运行仍是不同时间曲线',
    fast.typist.dynamics.focusPeriod1Ms !== another.typist.dynamics.focusPeriod1Ms)

  const rates = Float64Array.from({ length: 1600 }, (_, i) => i < 800 ? 0.002 : 0.15)
  let firstHalf = 0
  let secondHalf = 0
  for (let s = 1; s <= 25; s++) {
    const events = planTypos(Array.from('typing a realistic sentence repeatedly. '.repeat(40)),
      { rate: 0, rates, seed: s })
    for (const i of events.keys()) i < 800 ? firstHalf++ : secondHalf++
  }
  check('错字规划器实际使用逐时刻错误率', secondHalf > firstHalf * 8,
    `前半 ${firstHalf} / 后半 ${secondHalf}`)
}

// Explicitly version the adaptive schedule, not just broad statistical
// thresholds. A later planner edit must either preserve these exact samples or
// regenerate and review the baseline with --update.
const baselinePath = path.join(__dirname, 'fixtures', 'rhythm-stats-baseline.json')
const snapshotRows = []
for (const text of [
  'The quick brown fox checks NASA and HTTP, then reads another sentence. '.repeat(3),
  '今天我们检查 English、NASA 和数字 12345 的节奏。\n'.repeat(4),
]) for (const seed of [1, 42, 20261012]) for (const baseDelay of [120, 180, 220, 260, 320]) {
  const run = planRun([...text], { mode: 'natural', baseDelay, seed, typo: true })
  // `slip` and `meant` label a mistake's keys for the live view; they are not
  // part of the schedule, which is what this baseline versions.
  const events = run.events.map(({ slip, meant, preview, ...schedule }) => schedule)
  const hash = crypto.createHash('sha256').update(JSON.stringify({
    delays: [...run.delays], dwells: [...run.dwells], events,
  })).digest('hex')
  snapshotRows.push({ text: text[0] === 'T' ? 'English' : 'mixed', seed, baseDelay,
    runMs: run.runMs, motorMeanMs: run.motorMeanMs, errors: run.typos.size, hash })
}
const snapshot = { schema: 1, model: 'adaptive', rows: snapshotRows }
if (process.argv.includes('--update')) {
  fs.writeFileSync(baselinePath, JSON.stringify(snapshot, null, 2) + '\n')
  notes.push('  PASS  adaptive rhythm baseline updated explicitly')
} else {
  check('自适应节奏基线与已审定样本逐字一致', fs.existsSync(baselinePath) &&
    JSON.stringify(snapshot) === JSON.stringify(JSON.parse(fs.readFileSync(baselinePath, 'utf8'))))
}

console.log('\n' + '='.repeat(62))
if (VERBOSE || failures.length) notes.forEach((n) => console.log(n))
failures.forEach((f) => console.log(f))
console.log('='.repeat(62))
console.log(`  通过 ${notes.length} 项，失败 ${failures.length} 项`)
console.log('='.repeat(62))
process.exit(failures.length ? 1 : 0)
