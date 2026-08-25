'use strict'

// The finger-transfer and chunking models (轮次 2a).
//
// This round replaces two terms in the interval calculation and nothing else,
// which makes one gate worth more than every statistic below it: **the random
// number stream must not have moved**. Both new modules are pure lookups over
// geometry and text, so a schedule built from characters neither of them has an
// opinion about has to come out bit-for-bit identical to the pre-change model.
// If that holds, every difference measured on real text is attributable to the
// cost model rather than to the planner drawing different numbers — and if it
// does not hold, no statistical comparison in this file means anything at all.
//
// The reference values below are SHA-256 snapshots from the untouched
// pre-motor planner. Keeping hashes and aggregate statistics in this file makes
// the public repository self-contained without shipping a second legacy engine.
//
// Touches no Win32 API and no keyboard.
//
//   node test/model-motor.js [--verbose]

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const { buildPlan } = require('../electron/typer/rhythm')
const fingers = require('../electron/typer/model/fingers')
const chunks = require('../electron/typer/model/chunks')
const { keyForChar, KEYS } = require('../electron/typer/keyboard-map')

const { transferFactor, classify } = fingers
const { planChunks } = chunks

const VERBOSE = process.argv.includes('--verbose')

const BASELINE_HASHES = Object.freeze({
  natural: {
    '1-70': 'b3321181f5bed0b29c42ac14ba43c1791c1ae953a57d3c0037421688119aba03',
    '1-100': '20a2c752b416293d46b7d70bf08c2dc7d19f1865281b54f16c7be28b829b6b02',
    '1-250': 'b542d85d3a96a6b96c559b0f3656272fb4e2afe5c66d8c41250a6b7bcb721bc7',
    '7-70': '14c36ea8be64b1a925bff5b3ae24c45e0480c192ecd95ba077da9183569c1e9f',
    '7-100': '0fb99a9794c8af19f9f0346ef8f075f13202cbfc8ab9476778f253ca842ba57f',
    '7-250': '8c73f8ae85b68fcbfb12e9ccc8602e2820b4040f4efafddadec2b83f6300c24a',
    '12345-70': 'cafca64aebc9893aa84c8d6987ff9250be3eed4494f6c81c3e650676d827b92f',
    '12345-100': '0d90b22283e5bcb41cf71b7a7edd0148c62e0f8d0f68b9c984b125d157e055f2',
    '12345-250': '550704f6f4f433f910d535dc3e9f39126e458ff195c845143cd090cb7a5d256a',
    '57005-70': '3e7249f1866ba0f37ecaa7cdba3f795394788d28b6c24bea53fc2d3d9002f6c7',
    '57005-100': '7c46a942a633c3e1d2cad80dc0a5ddf7e316e76a160d133090de0cf54b40f700',
    '57005-250': '32896e6cb865885c8146a9deb736498fca23e816d1e2b98c283c55a0837d8c3b'
  },
  stable: 'b188dcef240ce831ad79da2b36c4ced8161d13cb4de318ce099f716de8bc3bf2',
  english: '60d9b817904b9795919394601e1fcdf3e1d8757306d15711b89c9899b4fd9e5c'
})

const BASELINE_STATS = Object.freeze({
  buckets: {
    alternate: [77.01143067846607], repeat: [145.38815789473685],
    'roll-in': [114.38690476190476], 'roll-out': [107.85960144927536],
    'same-finger': [181.1546875], thumb: [229.10873287671234],
    unmodelled: [281.7421875]
  },
  all: [142.69096209912536]
})

function planHash(plan) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([plan.delays, plan.dwells, plan.totalMs]))
    .digest('hex')
}

const failures = []
const notes = []

function check(name, condition, detail) {
  const line = `${name}${detail ? '  (' + detail + ')' : ''}`
  if (condition) notes.push(`  PASS  ${line}`)
  else failures.push(`  FAIL  ${line}`)
}

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)

// ── 1. The stream must not have moved ───────────────────────────────────────

console.log('\n=== 1. 随机数流未移动（与改动前逐位对拍） ===')
{
  // Not one character here is on the modelled QWERTY layout, and not one is an
  // ASCII letter — so the old cost terms and the new ones are both identically
  // 1.0 at every position. Everything else in the planner still runs: burst,
  // log-normal intervals, warm-up, fatigue, structural pauses (，and 。are
  // clause and sentence ends), thinking pauses at word boundaries, holds.
  const fixture = 'ééàüñ£ôö，éàüñ。\n\tôöéñ£，ééàà。\n'
  const chars = Array.from(fixture.repeat(30))

  let mismatches = 0
  let combos = 0
  for (const seed of [1, 7, 12345, 0xdead]) {
    for (const baseDelay of [70, 100, 250]) {
      // This regression isolates the motor-model round. The V8 default now
      // evolves by elapsed time, so disable that later layer for the historical
      // bit-for-bit comparison.
      const b = buildPlan(chars, { mode: 'natural', baseDelay, seed, timeCourse: false })
      combos++
      if (planHash(b) !== BASELINE_HASHES.natural[`${seed}-${baseDelay}`]) mismatches++
    }
  }
  check('未建模字符上与基线逐位一致（证明取数位置没变）',
    mismatches === 0, `${chars.length} 字 × ${combos} 组合，${mismatches} 个摘要不同`)

  // The mechanical mode returns before either new module is consulted.
  const st = Array.from('The quick brown fox. 中文一段。\n')
  let stableBad = 0
  for (const seed of [1, 99]) {
    const b = buildPlan(st, { mode: 'stable', baseDelay: 40, seed })
    if (planHash(b) !== BASELINE_HASHES.stable) stableBad++
  }
  check('稳定模式完全不受影响', stableBad === 0)

  // And the change must actually be visible where it is supposed to be.
  const en = Array.from('the quick brown fox jumps over the lazy dog')
  const newPlan = buildPlan(en, { mode: 'natural', baseDelay: 100, seed: 5 })
  check('英文文本上确实产生了变化（不是空接线）',
    planHash(newPlan) !== BASELINE_HASHES.english)
}

// ── 2. fingers.js ───────────────────────────────────────────────────────────

console.log('\n=== 2. 手指转移代价 ===')
{
  // A key with no finger assigned would silently fall into the "same hand"
  // branch against everything, including itself.
  let unassigned = []
  for (const [ch, k] of KEYS) if (k.hand < 0 || k.finger < 0) unassigned.push(ch)
  check('每个建模键都分配了手与手指', unassigned.length === 0, unassigned.join(''))

  check('未建模字符不表态（恰好 1.0）',
    transferFactor('中', 'a') === 1 && transferFactor('a', '中') === 1 &&
    transferFactor(null, 'a') === 1 && transferFactor('a', '\n') === 1)

  // f/j: index fingers, opposite hands. d/e: left middle, two rows apart.
  check('左右手交替最快', transferFactor('f', 'j') < transferFactor('f', 'r'))
  check('同指换键最慢',
    transferFactor('e', 'd') > transferFactor('e', 'r') &&
    transferFactor('e', 'd') > transferFactor('f', 'j'))
  check('同键重复比同指换键快', transferFactor('f', 'f') < transferFactor('e', 'd'))
  check('同指换键随距离单调增加',
    transferFactor('e', 'd') < transferFactor('e', 'c'),
    `ed=${transferFactor('e', 'd').toFixed(3)} ec=${transferFactor('e', 'c').toFixed(3)}`)

  // The effect the old four-bucket model could not express at all.
  const inward = transferFactor('s', 'f')   // ring → index, closing
  const outward = transferFactor('f', 's')  // index → ring, opening
  check('内滚（小指→食指方向）快于外滚', inward < outward,
    `sf=${inward.toFixed(3)} vs fs=${outward.toFixed(3)}`)

  check('跨行比同行贵',
    transferFactor('s', 'f') < transferFactor('w', 'f'),
    `sf=${transferFactor('s', 'f').toFixed(3)} wf=${transferFactor('w', 'f').toFixed(3)}`)
  // Both pairs are same-hand, same-row, inward, and neither involves the pinky
  // — so the only term that differs is finger adjacency. Comparing against a
  // pinky pair instead would measure adjacency and the pinky cost at once and
  // come out backwards.
  check('相邻手指比远隔手指贵',
    transferFactor('d', 'f') > transferFactor('s', 'f'),
    `df=${transferFactor('d', 'f').toFixed(3)} sf=${transferFactor('s', 'f').toFixed(3)}`)
  check('小指参与更贵',
    transferFactor('a', 'j') > transferFactor('f', 'j'),
    `aj=${transferFactor('a', 'j').toFixed(3)} fj=${transferFactor('f', 'j').toFixed(3)}`)
  check('空格（拇指）两个方向都便宜',
    transferFactor('a', ' ') === fingers.THUMB && transferFactor(' ', 'a') === fingers.THUMB)

  // Sweep the whole modelled layout rather than the handful of pairs above.
  const letters = [...KEYS.keys()]
  let out = 0
  let ones = 0
  for (const a of letters) {
    for (const b of letters) {
      const f = transferFactor(a, b)
      if (f < fingers.MIN_FACTOR - 1e-9 || f > fingers.MAX_FACTOR + 1e-9) out++
      if (f === 1) ones++
    }
  }
  check('全布局两两组合都落在允许区间内', out === 0, `${letters.length}² = ${letters.length ** 2} 对`)
  check('建模键之间不会返回「不表态」的 1.0', ones === 0)

  check('大小写与实际按键一致（同一个物理键）',
    transferFactor('E', 'D') === transferFactor('e', 'd'))

  // classify must describe the branch transferFactor actually took, or the
  // statistics below are measuring categories the model does not have.
  let misclassified = 0
  for (const a of letters) {
    for (const b of letters) {
      const c = classify(a, b)
      const ka = keyForChar(a); const kb = keyForChar(b)
      const expect = ka.finger === 4 || kb.finger === 4 ? 'thumb'
        : ka.hand !== kb.hand ? 'alternate'
          : ka.finger !== kb.finger ? (kb.finger > ka.finger ? 'roll-in' : 'roll-out')
            : ka.key === kb.key ? 'repeat' : 'same-finger'
      if (c !== expect) misclassified++
    }
  }
  check('classify 与 transferFactor 走的是同一个分支', misclassified === 0)
}

// ── 3. chunks.js ────────────────────────────────────────────────────────────

console.log('\n=== 3. 成块（bigram / trigram / 常用词） ===')
{
  const mul = (s, opts) => planChunks(Array.from(s), opts)

  check('长度与输入一致', mul('hello world').length === 11)
  check('空输入不炸', planChunks([]).length === 0)

  const neutral = mul('the quick brown fox', { speedup: 1 })
  check('speedup=1 时全部恰好为 1（可作为中性对照）',
    [...neutral].every((v) => v === 1))

  const the = mul('the ')
  check('常用词 the 的第二、三个字符被加速', the[1] < 1 && the[2] < 1)
  check('词首字符不加速（识别与启动发生在它之前）', the[0] === 1)
  check('三连击强于二连击', the[2] < the[1], `the[1]=${the[1].toFixed(3)} the[2]=${the[2].toFixed(3)}`)

  // 'the' is both a common word and a common trigram; 'thq' is neither, but
  // starts with the same common bigram.
  const rare = mul('thq ')
  check('罕见组合只吃到二连击那一层', rare[1] < 1 && rare[2] === 1)
  check('常用词整体快于同长度的罕见词',
    the[1] * the[2] < rare[1] * rare[2])

  // Trigram supersedes rather than stacks: 'the' must not be bigram × trigram.
  const s = 0.82
  const tri = 1 - (1 - s) * chunks.TRIGRAM_GAIN
  const word = 1 - (1 - s) * chunks.WORD_GAIN
  check('三连击取代二连击而不是叠加', Math.abs(the[2] - tri * word) < 1e-9,
    `实际 ${the[2].toFixed(4)}，取代 ${(tri * word).toFixed(4)}，叠加会是 ${(tri * word * s).toFixed(4)}`)

  check('大小写不敏感', mul('The ')[2] === the[2])
  check('中文与符号不参与成块',
    [...mul('中文一段。')].every((v) => v === 1) && [...mul('!@#$%^')].every((v) => v === 1))
  check('跨词边界不成块（空格打断）',
    mul('t he')[2] === 1, 'h 前是空格，不与 t 组成 th')

  const long = mul('the internationalisation of the representative committee')
  check('全部落在 [FLOOR, 1] 内',
    [...long].every((v) => v >= chunks.FLOOR - 1e-9 && v <= 1 + 1e-9),
    `min=${Math.min(...long).toFixed(3)}`)
  check('慢手（speedup 高）拿到的折扣更小',
    mean([...mul('the and for that', { speedup: 0.90 })]) >
    mean([...mul('the and for that', { speedup: 0.74 })]))

  // A slow typist's three layers must not multiply past the floor unnoticed.
  const slowest = mul('the the the', { speedup: 0.74 })
  check('最大折扣被地板拦住', Math.min(...slowest) >= chunks.FLOOR - 1e-9,
    `min=${Math.min(...slowest).toFixed(3)}, FLOOR=${chunks.FLOOR}`)

  check('词表之间没有互相污染',
    !chunks.TRIGRAMS.has('the '.trim() + 'x') && [...chunks.TRIGRAMS].every((t) => t.length === 3))
  check('二连击表全是两字符', [...chunks.BIGRAMS].every((b) => b.length === 2))
}

// ── 4. What it does to a real schedule ──────────────────────────────────────

console.log('\n=== 4. 对真实文本的实际影响 ===')
{
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'ascii.txt'), 'utf8')
  const chars = Array.from(text)
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8]

  const collect = (mod) => {
    const buckets = {}
    const all = []
    for (const seed of SEEDS) {
      const { delays } = mod.buildPlan(chars, { mode: 'natural', baseDelay: 100, seed })
      for (let i = 1; i < chars.length; i++) {
        const prev = chars[i - 1]
        // Structural pauses would swamp the mechanics being measured.
        if (prev === '\n' || '.!?,;:'.includes(prev)) continue
        const c = classify(prev, chars[i])
        ;(buckets[c] = buckets[c] || []).push(delays[i])
        all.push(delays[i])
      }
    }
    return { buckets, all }
  }

  const before = BASELINE_STATS
  // Keep this section about the motor model alone. The elapsed-time layer is
  // tested in rhythm-stats.js and would otherwise contaminate this comparison.
  const after = collect({ buildPlan: (chars, opts) => buildPlan(chars, { ...opts, timeCourse: false }) })

  const fmt = (b) => Object.keys(b).sort()
    .map((k) => `${k}=${mean(b[k]).toFixed(1)}ms`).join('  ')
  console.log('  旧：', fmt(before.buckets))
  console.log('  新：', fmt(after.buckets))

  const mBefore = mean(before.all)
  const mAfter = mean(after.all)
  console.log(`  总体均值 ${mBefore.toFixed(1)}ms → ${mAfter.toFixed(1)}ms  (${((mAfter / mBefore - 1) * 100).toFixed(1)}%)`)

  // The whole speed calibration — the 70ms floor, the target-duration solver,
  // the UI's fastest/slowest estimate — is expressed in terms of the base
  // interval. Redistributing cost between categories is the point of this
  // round; moving the overall level is not, and would silently retune every
  // number the user sees.
  check('总体均值基本不变（速度标定不被改动）',
    Math.abs(mAfter / mBefore - 1) < 0.03,
    `${mBefore.toFixed(1)} → ${mAfter.toFixed(1)}ms`)

  const rollIn = mean(after.buckets['roll-in'])
  const rollOut = mean(after.buckets['roll-out'])
  const rollBefore = mean(before.buckets['roll-in']) / mean(before.buckets['roll-out'])
  console.log(`  内滚/外滚 ${rollBefore.toFixed(3)}× → ${(rollIn / rollOut).toFixed(3)}×`)
  check('滚动方向效应出现了（旧模型完全没有这个结构）',
    rollIn < rollOut && rollBefore > 1,
    `旧 ${rollBefore.toFixed(3)}× → 新 ${(rollIn / rollOut).toFixed(3)}×`)

  const ratio = mean(after.buckets['same-finger']) / mean(after.buckets['alternate'])
  console.log(`  同指/交替 ${(mean(before.buckets['same-finger']) / mean(before.buckets['alternate'])).toFixed(2)}× → ${ratio.toFixed(2)}×`)
  check('同指连击仍显著慢于左右手交替', ratio > 2.0, `${ratio.toFixed(2)}×`)
  check('同键重复仍快于同指换键',
    mean(after.buckets['repeat']) < mean(after.buckets['same-finger']))

  // Every category must still be populated: an empty bucket means the sweep
  // above proved a property of a branch no real text ever reaches.
  const empty = ['alternate', 'repeat', 'roll-in', 'roll-out', 'same-finger', 'thumb']
    .filter((k) => !after.buckets[k] || after.buckets[k].length < 50)
  check('六个类别在真实文本里都有足够样本', empty.length === 0, empty.join(',') || '全部 ≥50')
}

// ── Report ──────────────────────────────────────────────────────────────────

if (VERBOSE) notes.forEach((n) => console.log(n))
console.log('\n' + '='.repeat(62))
if (failures.length) {
  failures.forEach((f) => console.log(f))
  console.log('='.repeat(62))
  console.log(`  通过 ${notes.length} 项，失败 ${failures.length} 项`)
  console.log('='.repeat(62))
  process.exit(1)
}
console.log('='.repeat(62))
console.log(`  通过 ${notes.length} 项，失败 0 项`)
console.log('='.repeat(62))
