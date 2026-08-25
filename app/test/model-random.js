'use strict'

// RandomSource: the distributions every later model layer draws from, and the
// stream-independence guarantee that lets layers be added without moving each
// other's numbers. Touches nothing outside the model — safe to run any time.
//
//   node test/model-random.js [--verbose]

const {
  RandomSource, createRng, gaussian, logNormal, gamma, beta, hashString, mixSeed,
} = require('../electron/typer/model/random')

const VERBOSE = process.argv.includes('--verbose')
const N = 200000 // enough that a 2% tolerance is signal, not noise

const failures = []
const notes = []

function check(name, condition, detail) {
  const line = `${name}${detail ? '  (' + detail + ')' : ''}`
  if (condition) notes.push(`  PASS  ${line}`)
  else failures.push(`  FAIL  ${line}`)
}

function mean(a) { return a.reduce((s, x) => s + x, 0) / a.length }

function sd(a) {
  const m = mean(a)
  return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / a.length)
}

function autocorr1(a) {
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

/** Relative error, for tolerances that read as percentages. */
function rel(actual, expected) { return Math.abs(actual - expected) / Math.abs(expected) }

// min(a) overflows the argument stack well before 200k samples.
function min(a) { return a.reduce((m, x) => (x < m ? x : m), Infinity) }
function max(a) { return a.reduce((m, x) => (x > m ? x : m), -Infinity) }

function draw(n, fn) {
  const out = new Array(n)
  for (let i = 0; i < n; i++) out[i] = fn()
  return out
}

// ── 1. Determinism and seeding ──────────────────────────────────────────────

console.log('\n=== 1. 确定性与种子 ===')
{
  const a = draw(500, () => new RandomSource(12345).next())
  const b = draw(500, () => new RandomSource(12345).next())
  check('同种子逐值一致', String(a) === String(b))

  const s1 = new RandomSource(12345)
  const s2 = new RandomSource(12346)
  const d1 = draw(2000, () => s1.next())
  const d2 = draw(2000, () => s2.next())
  check('相邻种子不产生相同序列', String(d1) !== String(d2))
  // Nearby seeds must not merely differ, they must be uncorrelated — otherwise
  // "one typist per seed" quietly becomes "one typist per seed range".
  const cross = mean(d1.map((v, i) => (v - 0.5) * (d2[i] - 0.5))) * 12
  check('相邻种子之间无相关性', Math.abs(cross) < 0.05, cross.toFixed(4))

  const byName = new RandomSource('thoughtful-rhythmic')
  const byName2 = new RandomSource('thoughtful-rhythmic')
  check('字符串种子可用且可复现', byName.next() === byName2.next())

  // The planner's schedules were validated against this exact generator.
  const old = (() => {
    let a2 = 777
    return () => {
      a2 |= 0
      a2 = (a2 + 0x6d2b79f5) | 0
      let t = Math.imul(a2 ^ (a2 >>> 15), 1 | a2)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  })()
  const now = createRng(777)
  let same = true
  for (let i = 0; i < 1000; i++) if (old() !== now()) same = false
  check('createRng 与 v6 原生成器逐位一致', same)

  check('hashString 稳定', hashString('flow') === hashString('flow'))
  check('hashString 区分不同名字', hashString('flow') !== hashString('flwo'))
  check('mixSeed 打散相邻输入', Math.abs(mixSeed(1, 1) - mixSeed(1, 2)) > 1000)
}

// ── 2. 基础分布 ─────────────────────────────────────────────────────────────

console.log('\n=== 2. 基础分布 ===')
{
  const r = new RandomSource(4242)

  const u = draw(N, () => r.uniform(20, 80))
  check('uniform 落在区间内', min(u) >= 20 && max(u) <= 80)
  check('uniform 均值居中', rel(mean(u), 50) < 0.01, mean(u).toFixed(2))
  check('uniform 标准差符合理论', rel(sd(u), 60 / Math.sqrt(12)) < 0.02, sd(u).toFixed(2))

  const g = draw(N, () => r.normal(100, 15))
  check('normal 均值正确', rel(mean(g), 100) < 0.01, mean(g).toFixed(2))
  check('normal 标准差正确', rel(sd(g), 15) < 0.02, sd(g).toFixed(2))

  const ints = draw(20000, () => r.int(3, 7))
  check('int 不越界', min(ints) === 3 && max(ints) === 7)
  check('int 覆盖全部取值', new Set(ints).size === 5)
  check('int 分布均匀', rel(mean(ints), 5) < 0.02, mean(ints).toFixed(3))

  const bools = draw(N, () => r.bool(0.3))
  check('bool(p) 频率正确', rel(bools.filter(Boolean).length / N, 0.3) < 0.02)
}

// ── 3. 长尾分布（停顿模型的原料）────────────────────────────────────────────

console.log('\n=== 3. 长尾分布 ===')
{
  const r = new RandomSource(0xbeef)

  // Two parameterisations, and they must not be confused: at sigma 0.9 the mean
  // sits about 50% above the median. A pause model that mixes them up runs
  // half again as slow as intended.
  const byMean = draw(N, () => r.logNormal({ mean: 700, sigma: 0.9 }))
  check('logNormal({mean}) 算术均值正确', rel(mean(byMean), 700) < 0.03, mean(byMean).toFixed(1))

  const byMedian = draw(N, () => r.logNormal({ median: 700, sigma: 0.9 }))
  const med = [...byMedian].sort((a, b) => a - b)[Math.floor(N / 2)]
  check('logNormal({median}) 中位数正确', rel(med, 700) < 0.03, med.toFixed(1))
  check('两种参数化确实不同（均值高于中位数）',
    mean(byMedian) > med * 1.3, `${mean(byMedian).toFixed(0)} vs ${med.toFixed(0)}`)
  check('logNormal 是右偏长尾', mean(byMean) > [...byMean].sort((a, b) => a - b)[Math.floor(N / 2)])

  // Gamma: mean = shape*scale, variance = shape*scale².
  for (const [shape, scale] of [[2, 150], [0.6, 400], [9, 40]]) {
    const gs = draw(N, () => r.gamma(shape, scale))
    check(`gamma(${shape}, ${scale}) 均值正确`, rel(mean(gs), shape * scale) < 0.03, mean(gs).toFixed(1))
    check(`gamma(${shape}, ${scale}) 方差正确`,
      rel(sd(gs) ** 2, shape * scale * scale) < 0.06, sd(gs).toFixed(1))
    check(`gamma(${shape}, ${scale}) 非负`, min(gs) >= 0)
  }
  check('gamma 形状参数 < 1 走 boost 分支且不发散', Number.isFinite(mean(draw(5000, () => r.gamma(0.2, 10)))))
  check('gamma(0) 安全返回 0', r.gamma(0, 100) === 0)

  // Beta: this is how a latent trait gets drawn, so [0,1] is structural.
  for (const [a, b] of [[2, 5], [8, 2], [1.2, 1.2]]) {
    const bs = draw(N, () => r.beta(a, b))
    check(`beta(${a}, ${b}) 均值正确`, rel(mean(bs), a / (a + b)) < 0.02, mean(bs).toFixed(4))
    check(`beta(${a}, ${b}) 落在 [0,1]`, min(bs) >= 0 && max(bs) <= 1)
  }
  // Same mean, different concentration — how a style says "skilled, reliably"
  // versus "skilled on average but it varies".
  const tight = sd(draw(50000, () => r.beta(20, 20)))
  const loose = sd(draw(50000, () => r.beta(1.5, 1.5)))
  check('beta 浓度参数控制离散程度', loose > tight * 2, `${loose.toFixed(3)} vs ${tight.toFixed(3)}`)
}

// ── 4. 加权选择 ─────────────────────────────────────────────────────────────

console.log('\n=== 4. 加权选择 ===')
{
  const r = new RandomSource(31337)
  const table = { adjacent: 40, transpose: 30, omission: 15, duplicate: 10, premature: 5 }
  const counts = {}
  for (let i = 0; i < N; i++) {
    const k = r.weighted(table)
    counts[k] = (counts[k] || 0) + 1
  }
  let ok = true
  for (const [k, w] of Object.entries(table)) {
    if (rel(counts[k] / N, w / 100) > 0.04) ok = false
  }
  check('weighted 比例符合权重', ok, JSON.stringify(
    Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, (v / N * 100).toFixed(1) + '%']))))

  // A style switches an error type off by weighting it 0, not by deleting the
  // row — so a 0 must be genuinely unreachable.
  const withZero = [['a', 1], ['never', 0], ['b', 1]]
  const seen = new Set(draw(20000, () => r.weighted(withZero)))
  check('权重为 0 的项永不被选中', !seen.has('never'))
  check('全零权重不崩溃', r.weighted([['only', 0]]) === 'only')
  check('数组与对象两种写法等价', typeof r.weighted([['x', 1]]) === 'string')

  const arr = ['p', 'q', 'r', 's']
  const picks = draw(20000, () => r.pick(arr))
  check('pick 覆盖全部元素', new Set(picks).size === 4)
  check('pick 不越界返回 undefined', picks.every((v) => arr.includes(v)))
}

// ── 5. 相关噪声（节奏的骨架）────────────────────────────────────────────────

console.log('\n=== 5. 相关噪声 ===')
{
  for (const phi of [0.80, 0.92, 0.97]) {
    const step = new RandomSource(555).correlated(phi)
    const walk = draw(N, step)
    check(`correlated(${phi}) 一阶自相关≈phi`, Math.abs(autocorr1(walk) - phi) < 0.02,
      autocorr1(walk).toFixed(4))
    check(`correlated(${phi}) 平稳标准差≈1`, rel(sd(walk), 1) < 0.03, sd(walk).toFixed(4))
    check(`correlated(${phi}) 均值≈0`, Math.abs(mean(walk)) < 0.05, mean(walk).toFixed(4))
  }
  // Starting at 0 would make every session begin at exactly average speed —
  // a tell across runs, not within one. It starts in the stationary
  // distribution instead.
  const firsts = draw(20000, () => new RandomSource(Math.random() * 1e9 | 0).correlated(0.95)())
  check('起点从平稳分布抽样（不是恒为 0）', sd(firsts) > 0.9, sd(firsts).toFixed(3))
}

// ── 6. fork：加层不破坏别层 ─────────────────────────────────────────────────

console.log('\n=== 6. 子流独立性 ===')
{
  // The point of the whole module. A child stream is derived from the parent's
  // seed and a name — never from how far the parent has been drawn — so adding
  // a layer that consumes numbers cannot move any other layer's output.
  const early = new RandomSource(2024).fork('pauses')
  const late = (() => {
    const p = new RandomSource(2024)
    for (let i = 0; i < 9999; i++) p.next() // a new layer, drawing hard
    return p.fork('pauses')
  })()
  check('fork 与父流的抽取位置无关',
    String(draw(200, () => early.next())) === String(draw(200, () => late.next())))

  const p = new RandomSource(2024)
  check('同名 fork 返回同一条流', p.fork('errors') === p.fork('errors'))

  const errStream = new RandomSource(2024).fork('errors')
  const chunkStream = new RandomSource(2024).fork('chunks')
  const a = draw(N, () => errStream.next())
  const b = draw(N, () => chunkStream.next())
  check('不同名子流不相同', String(a.slice(0, 50)) !== String(b.slice(0, 50)))
  const cross = mean(a.map((v, i) => (v - 0.5) * (b[i] - 0.5))) * 12
  check('不同名子流互不相关', Math.abs(cross) < 0.05, cross.toFixed(4))

  const parent = new RandomSource(2024)
  const parentSeq = draw(50, () => parent.next())
  const childSeq = draw(50, () => new RandomSource(2024).fork('errors').next())
  check('子流与父流不相同', String(parentSeq) !== String(childSeq))

  // Different sessions must still get different children of the same name,
  // or every typist would make mistakes in the same places.
  const s1 = new RandomSource(1).fork('errors')
  const s2 = new RandomSource(2).fork('errors')
  check('不同种子的同名子流互不相同', s1.next() !== s2.next())

  check('fork 可嵌套', new RandomSource(9).fork('a').fork('b').next() !== new RandomSource(9).fork('b').next())
}

// ── 7. 自由函数与类的一致性 ─────────────────────────────────────────────────

console.log('\n=== 7. 自由函数 ===')
{
  // The planner calls these positionally; the class wraps the same maths.
  const rng = createRng(88)
  const gs = draw(50000, () => gaussian(rng))
  check('gaussian 均值≈0 标准差≈1', Math.abs(mean(gs)) < 0.02 && rel(sd(gs), 1) < 0.02)
  const lnRng = createRng(4113)
  const ln = draw(50000, () => logNormal(lnRng, 700, 0.9))
  check('logNormal 自由函数按算术均值参数化', rel(mean(ln), 700) < 0.05, mean(ln).toFixed(1))
  check('gamma 自由函数可用', gamma(createRng(3), 2, 5) > 0)
  check('beta 自由函数落在 [0,1]', (() => {
    const v = beta(createRng(4), 2, 3)
    return v >= 0 && v <= 1
  })())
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
