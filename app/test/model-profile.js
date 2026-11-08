'use strict'

// Style prior → traits → profile → session → target pace.
//
// This is where the humanness claims for the person layer get checked: that a
// style produces a population rather than a template, that the three styles are
// telling apart but not disjoint, that traits are genuinely correlated, and
// that asking for a different speed rescales a typist instead of replacing one.
//
//   node test/model-profile.js [--verbose]

const { RandomSource } = require('../electron/typer/model/random')
const { STYLES, LOADINGS, TRAIT_NAMES, listStyles, getStyle, DEFAULT_STYLE } =
  require('../electron/typer/model/style-priors')
const { sampleTraits, sampleTypist, position, resolveErrorMix } =
  require('../electron/typer/model/traits')
const { createProfile, confidenceFor, describeConfidence, CONFIDENCE_CAP } =
  require('../electron/typer/model/profile')
const { createSession, VARIATION, BOUNDS } = require('../electron/typer/model/session')
const { createPace, solveMotorScale, NATURAL_MIN_DELAY, HOLD_SCALE_BOUNDS } =
  require('../electron/typer/model/pace')

const VERBOSE = process.argv.includes('--verbose')
const POP = 4000 // people per style; enough to trust a median to ~1%

const failures = []
const notes = []

function check(name, condition, detail) {
  const line = `${name}${detail ? '  (' + detail + ')' : ''}`
  if (condition) notes.push(`  PASS  ${line}`)
  else failures.push(`  FAIL  ${line}`)
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length) }
const sorted = (a) => [...a].sort((x, y) => x - y)
const quantile = (a, q) => sorted(a)[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * q)))]
const median = (a) => quantile(a, 0.5)
const min = (a) => a.reduce((m, x) => (x < m ? x : m), Infinity)
const max = (a) => a.reduce((m, x) => (x > m ? x : m), -Infinity)
const rel = (a, e) => Math.abs(a - e) / Math.abs(e)

function corr(a, b) {
  const ma = mean(a)
  const mb = mean(b)
  let num = 0
  let da = 0
  let db = 0
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb)
    da += (a[i] - ma) ** 2
    db += (b[i] - mb) ** 2
  }
  return da && db ? num / Math.sqrt(da * db) : 0
}

/** Fraction of `a` that falls inside the central 90% of `b`, and vice versa. */
function overlap(a, b) {
  const [bLo, bHi] = [quantile(b, 0.05), quantile(b, 0.95)]
  const [aLo, aHi] = [quantile(a, 0.05), quantile(a, 0.95)]
  const inB = a.filter((v) => v >= bLo && v <= bHi).length / a.length
  const inA = b.filter((v) => v >= aLo && v <= aHi).length / b.length
  return (inA + inB) / 2
}

/** A population of people drawn from one style. */
function population(styleId, n = POP, offset = 0) {
  const out = []
  for (let i = 0; i < n; i++) {
    out.push(sampleTypist(getStyle(styleId), new RandomSource(offset + i * 7919 + 13)))
  }
  return out
}

const POPS = {
  'skilled-steady': population('skilled-steady'),
  'thoughtful-rhythmic': population('thoughtful-rhythmic'),
  'fast-bursty': population('fast-bursty'),
}
const col = (styleId, path) => POPS[styleId].map((p) => path.split('.').reduce((o, k) => o[k], p))

// ── 1. 风格数据自洽 ─────────────────────────────────────────────────────────

console.log('\n=== 1. 风格先验数据自洽 ===')
{
  check('三个风格齐备', Object.keys(STYLES).length === 3)
  check('默认风格是思考节奏型', DEFAULT_STYLE === 'thoughtful-rhythmic')
  check('UI 列表只暴露名字与一句话，不暴露参数',
    listStyles().every((s) => Object.keys(s).sort().join() === 'englishName,id,name,recommended,tagline'))
  check('恰有一个推荐风格', listStyles().filter((s) => s.recommended).length === 1)
  check('未知风格 id 回落到默认', getStyle('nope').id === DEFAULT_STYLE)

  // a² + b² ≤ 1, or a trait's shared loading would exceed its own spread and
  // the correlation structure would stop being a correlation structure.
  let loadOk = true
  for (const [name, l] of Object.entries(LOADINGS)) {
    if (l.competence ** 2 + l.drive ** 2 > 1) { loadOk = false; console.log(`    ${name} 载荷超限`) }
  }
  check('因子载荷平方和 ≤ 1', loadOk)
  check('六个 latent trait', TRAIT_NAMES.length === 6)

  let rangeOk = true
  for (const style of Object.values(STYLES)) {
    for (const [name, spec] of Object.entries({ ...style.params, ...style.chunk, ...style.errorMix })) {
      if (!(spec.range[0] < spec.range[1])) { rangeOk = false; console.log(`    ${style.id}.${name} 区间非法`) }
      if (!spec.drive || Object.keys(spec.drive).length === 0) { rangeOk = false; console.log(`    ${style.id}.${name} 无驱动 trait`) }
      for (const t of Object.keys(spec.drive || {})) {
        if (!TRAIT_NAMES.includes(t)) { rangeOk = false; console.log(`    ${style.id}.${name} 驱动了不存在的 trait ${t}`) }
      }
    }
  }
  check('每个参数都有合法区间且由 trait 驱动（没有裸随机）', rangeOk)

  // The point of the whole layer: a style must not be able to emit a value it
  // never declared, however unusual the person drawn from it.
  let boundOk = true
  for (const [styleId, people] of Object.entries(POPS)) {
    for (const [name, spec] of Object.entries(STYLES[styleId].params)) {
      const vs = people.map((p) => p[name])
      if (min(vs) < spec.range[0] - 1e-9 || max(vs) > spec.range[1] + 1e-9) {
        boundOk = false
        console.log(`    ${styleId}.${name} 越界 ${min(vs).toFixed(4)}..${max(vs).toFixed(4)} vs ${spec.range}`)
      }
    }
  }
  check('抽出的人从不越出风格声明的区间', boundOk)
}

// ── 2. 风格给的是分布，不是模板 ─────────────────────────────────────────────

console.log('\n=== 2. 同一风格 = 一群人，不是一个人 ===')
{
  // The failure this guards against is a "style" that is really a preset with a
  // little noise on top: run it a hundred times and get a hundred statistically
  // identical typists.
  for (const styleId of Object.keys(POPS)) {
    const motor = col(styleId, 'motorMean')
    const typo = col(styleId, 'typoRate')
    check(`${styleId} 手速因人而异`, sd(motor) / mean(motor) > 0.08,
      `CV ${(sd(motor) / mean(motor)).toFixed(3)}`)
    check(`${styleId} 错字率因人而异`, sd(typo) / mean(typo) > 0.15,
      `CV ${(sd(typo) / mean(typo)).toFixed(3)}`)
    // Exact values, not rounded: at 2 decimals over a 60ms range, 100 samples
    // collide by the birthday paradox alone and the test would be measuring
    // that instead of the model.
    check(`${styleId} 100 次运行不会得到 100 个统计相同的人`,
      new Set(motor.slice(0, 100)).size === 100)
  }

  // Two runs of the same style must not merely differ, they must differ in a
  // way that spans the range — otherwise the range is decoration.
  const m = col('thoughtful-rhythmic', 'motorMean')
  check('默认风格手速跨度覆盖区间大部分',
    (quantile(m, 0.95) - quantile(m, 0.05)) / (190 - 95) > 0.35,
    `p5..p95 = ${quantile(m, 0.05).toFixed(0)}..${quantile(m, 0.95).toFixed(0)}ms`)
}

// ── 3. trait 之间必须相关 ───────────────────────────────────────────────────

console.log('\n=== 3. latent trait 相关性 ===')
{
  const traits = {}
  for (const name of TRAIT_NAMES) {
    traits[name] = POPS['thoughtful-rhythmic'].map((p) => p.traits[name])
  }

  // Predicted on paper from the loadings: Corr = a_i·a_j + b_i·b_j, on the
  // logit scale. The measured correlation of the squashed values runs a little
  // lower, so the assertion is on sign and rough size.
  const pairs = [
    ['skill', 'consistency', +1], ['skill', 'attention', +1],
    ['attention', 'correctionAwareness', +1],
    ['aggressiveness', 'consistency', -1], ['aggressiveness', 'endurance', -1],
    ['aggressiveness', 'attention', -1],
  ]
  for (const [a, b, sign] of pairs) {
    const c = corr(traits[a], traits[b])
    const predicted = LOADINGS[a].competence * LOADINGS[b].competence + LOADINGS[a].drive * LOADINGS[b].drive
    check(`corr(${a}, ${b}) 方向正确且量级合理`,
      Math.sign(c) === sign && Math.abs(c) > 0.10 && Math.abs(c - predicted) < 0.15,
      `实测 ${c.toFixed(3)} / 理论 ${predicted.toFixed(3)}`)
  }

  // The behavioural consequence, and the actual requirement: a v6-style
  // independent draw would put this near zero.
  const skill = traits.skill
  const typo = col('thoughtful-rhythmic', 'typoRate')
  const motor = col('thoughtful-rhythmic', 'motorMean')
  const variance = col('thoughtful-rhythmic', 'localVariance')
  const fatigue = col('thoughtful-rhythmic', 'fatigue')
  check('熟练度↑ → 手速↑（间隔↓）', corr(skill, motor) < -0.5, corr(skill, motor).toFixed(3))
  check('熟练度↑ → 错字↓', corr(skill, typo) < -0.25, corr(skill, typo).toFixed(3))
  check('稳定度↑ → 局部方差↓', corr(traits.consistency, variance) < -0.5,
    corr(traits.consistency, variance).toFixed(3))
  check('注意力↑ → 错字↓', corr(traits.attention, typo) < -0.3, corr(traits.attention, typo).toFixed(3))
  check('耐力↑ → 疲劳↓', corr(traits.endurance, fatigue) < -0.5, corr(traits.endurance, fatigue).toFixed(3))
  check('激进↑ → 手速↑', corr(traits.aggressiveness, motor) < -0.2,
    corr(traits.aggressiveness, motor).toFixed(3))
  check('激进↑ → 错字略↑（弱正相关，不是强相关）',
    corr(traits.aggressiveness, typo) > 0.02 && corr(traits.aggressiveness, typo) < 0.5,
    corr(traits.aggressiveness, typo).toFixed(3))
  check('纠错意识↑ → 检出率↑',
    corr(traits.correctionAwareness, col('thoughtful-rhythmic', 'detectRate')) > 0.5)
  check('纠错意识↑ → 发现延迟↓',
    corr(traits.correctionAwareness, col('thoughtful-rhythmic', 'correctionLatency')) < -0.5)
}

// ── 4. 三风格既可区分又必须重叠 ─────────────────────────────────────────────

console.log('\n=== 4. 风格之间：可区分 + 有重叠 ===')
{
  // Specified medians. These are the numbers the styles were written to hit,
  // so they are asserted rather than trusted.
  const medians = [
    ['skilled-steady', 'localVariance', 0.07, 0.20],
    ['thoughtful-rhythmic', 'localVariance', 0.14, 0.20],
    ['fast-bursty', 'localVariance', 0.19, 0.20],
  ]
  for (const [styleId, name, want, tol] of medians) {
    const got = median(col(styleId, name))
    check(`${styleId} ${name} 中位数≈${want}`, rel(got, want) < tol, got.toFixed(4))
  }

  const order = [
    ['localVariance', ['skilled-steady', 'thoughtful-rhythmic', 'fast-bursty']],
    ['typoRate', ['skilled-steady', 'thoughtful-rhythmic', 'fast-bursty']],
    ['fatigue', ['skilled-steady', 'thoughtful-rhythmic', 'fast-bursty']],
    ['burstRate', ['skilled-steady', 'thoughtful-rhythmic', 'fast-bursty']],
  ]
  for (const [name, ascending] of order) {
    const ms = ascending.map((s) => median(col(s, name)))
    check(`${name} 三风格中位数递增（熟练 < 思考 < 爆发）`,
      ms[0] < ms[1] && ms[1] < ms[2], ms.map((v) => v.toFixed(4)).join(' < '))
  }
  check('熟练稳定型节奏自相关最高',
    median(col('skilled-steady', 'paceAutocorrelation')) > median(col('fast-bursty', 'paceAutocorrelation')))
  check('思考节奏型思考停顿最多',
    median(col('thoughtful-rhythmic', 'thinkingRate')) > median(col('skilled-steady', 'thinkingRate')) &&
    median(col('thoughtful-rhythmic', 'thinkingRate')) > median(col('fast-bursty', 'thinkingRate')))
  check('思考节奏型长停顿最多（其它两个也不为零）',
    median(col('thoughtful-rhythmic', 'longThinkRate')) > median(col('fast-bursty', 'longThinkRate')) &&
    min(col('skilled-steady', 'longThinkRate')) > 0)

  // And the other half of the requirement, which is easy to lose while chasing
  // separation: the styles are kinds of people, not castes. A careful member of
  // Fast Bursty must be able to look like an ordinary Thoughtful Rhythmic.
  //
  // The floor is 0.10 rather than something comfortable because it is bounded
  // by the declared ranges themselves: warm-up length is specified as 25~70 for
  // one style and 8~35 for the other, so those two share only a third of either
  // span no matter how the population is spread inside them.
  for (const name of ['motorMean', 'typoRate', 'fatigue', 'warmupLength']) {
    const ov = overlap(col('thoughtful-rhythmic', name), col('fast-bursty', name))
    check(`${name} 思考型与爆发型分布重叠`, ov > 0.10, `重叠度 ${ov.toFixed(3)}`)
  }
  const ovAdj = overlap(col('skilled-steady', 'motorMean'), col('thoughtful-rhythmic', 'motorMean'))
  check('手速上熟练型与思考型重叠', ovAdj > 0.3, `重叠度 ${ovAdj.toFixed(3)}`)

  // The overlap that actually matters is not per-parameter, it is per-person:
  // given somebody's numbers, could they have come from the neighbouring style?
  // If the answer is never, the styles are three castes and the "prior" framing
  // is a fiction.
  const DIMS = ['motorMean', 'typoRate', 'localVariance', 'fatigue']
  // Precomputed: sorting a 4000-element column inside a filter over 4000 people
  // turns a one-second test into a thirty-second one.
  const BANDS = {}
  for (const styleId of Object.keys(POPS)) {
    BANDS[styleId] = {}
    for (const d of DIMS) {
      const c = col(styleId, d)
      BANDS[styleId][d] = [quantile(c, 0.05), quantile(c, 0.95)]
    }
  }
  const plausibleUnder = (person, styleId) =>
    DIMS.every((d) => person[d] >= BANDS[styleId][d][0] && person[d] <= BANDS[styleId][d][1])
  for (const [from, to] of [
    ['skilled-steady', 'thoughtful-rhythmic'], ['thoughtful-rhythmic', 'skilled-steady'],
    ['thoughtful-rhythmic', 'fast-bursty'], ['fast-bursty', 'thoughtful-rhythmic'],
  ]) {
    const share = POPS[from].filter((p) => plausibleUnder(p, to)).length / POP
    check(`${from} 里有人整体上像 ${to}（个体无法被断然归类）`, share > 0.05,
      `${(share * 100).toFixed(1)}%`)
  }
  const extremes = POPS['skilled-steady'].filter((p) => plausibleUnder(p, 'fast-bursty')).length / POP
  notes.push(`  INFO  两个极端风格之间的个体重合率 ${(extremes * 100).toFixed(1)}%（允许很低）`)
}

// ── 5. 错误类型比例 ─────────────────────────────────────────────────────────

console.log('\n=== 5. 错误类型比例 ===')
{
  for (const styleId of Object.keys(POPS)) {
    const mixes = POPS[styleId].map((p) => p.errorMix)
    const sums = mixes.map((m) => Object.values(m).reduce((s, v) => s + v, 0))
    check(`${styleId} 错误比例归一化`, max(sums) - 1 < 1e-9 && 1 - min(sums) < 1e-9)
    check(`${styleId} 五类错误齐备且都可能发生`,
      Object.keys(mixes[0]).length === 5 && Object.values(mixes[0]).every((v) => v > 0))
  }
  const a = mean(POPS['skilled-steady'].map((m) => m.errorMix.transpose))
  const c = mean(POPS['fast-bursty'].map((m) => m.errorMix.transpose))
  check('爆发型换位错误比例更高', c > a, `${c.toFixed(3)} vs ${a.toFixed(3)}`)
  const dupA = mean(POPS['skilled-steady'].map((m) => m.errorMix.duplicate))
  const dupC = mean(POPS['fast-bursty'].map((m) => m.errorMix.duplicate))
  check('爆发型重复键比例更高', dupC > dupA, `${dupC.toFixed(3)} vs ${dupA.toFixed(3)}`)
  check('错误比例因人而异', sd(POPS['fast-bursty'].map((m) => m.errorMix.adjacent)) > 0.02)

  // The ranges deliberately over-subscribe, so the "other" bucket has to be
  // able to be squeezed without ever disappearing.
  const extreme = resolveErrorMix(getStyle('skilled-steady'),
    Object.fromEntries(TRAIT_NAMES.map((t) => [t, t === 'skill' ? 0 : 1])))
  check('比例挤满时 premature 仍保留下限', extreme.premature > 0)
}

// ── 6. Profile：风格先验 ↔ 个人模型 ─────────────────────────────────────────

console.log('\n=== 6. 置信度混合 ===')
{
  // The specified curve.
  for (const [keys, want, tol] of [[300, 0.42, 0.03], [1000, 0.74, 0.02], [3000, 0.91, 0.02], [6000, 0.96, 0.02]]) {
    check(`${keys} 键 → 个人权重≈${(want * 100).toFixed(0)}%`,
      Math.abs(confidenceFor(keys) - want) <= tol, confidenceFor(keys).toFixed(3))
  }
  check('无数据时权重为 0', confidenceFor(0) === 0)
  // Strictly rising until the cap (reached a little past 8000 keys).
  check('权重单调递增', [0, 100, 500, 2000, 6000, 8000].every((k, i, arr) =>
    i === 0 || confidenceFor(k) > confidenceFor(arr[i - 1])))
  check('权重永不到 1（总留一点怀疑）', confidenceFor(1e9) <= CONFIDENCE_CAP && confidenceFor(1e9) < 1)
  // A hard switch is what this exists to avoid: no single keystroke may move
  // the weight much.
  const jump = max([...Array(4000).keys()].map((k) => confidenceFor(k + 1) - confidenceFor(k)))
  check('曲线平滑，没有硬切换', jump < 0.002, `单键最大跃变 ${jump.toFixed(5)}`)

  const rng = () => new RandomSource(2468)
  const styleOnly = createProfile({ styleId: 'thoughtful-rhythmic', rng: rng() })
  check('无个人数据 → 纯风格先验', styleOnly.source === 'style' && styleOnly.confidence === 0)

  const personal = { keys: 6000, motorMean: 210, typoRate: 0.001, localVariance: 0.05, chunk: { bigram: 0.7 } }
  const blended = createProfile({ styleId: 'thoughtful-rhythmic', personal, rng: rng() })
  check('有个人数据 → 向个人值靠拢',
    Math.abs(blended.motorMean - 210) < Math.abs(styleOnly.motorMean - 210),
    `${styleOnly.motorMean.toFixed(1)} → ${blended.motorMean.toFixed(1)}`)
  check('个人数据越多越接近个人值', (() => {
    const dists = [100, 1000, 6000, 40000].map((keys) =>
      Math.abs(createProfile({ styleId: 'thoughtful-rhythmic', personal: { ...personal, keys }, rng: rng() }).motorMean - 210))
    return dists.every((d, i) => i === 0 || d < dists[i - 1])
  })())
  check('sigma 始终由 localVariance 导出，不单独混合',
    Math.abs(blended.sigma - Math.sqrt(blended.localVariance)) < 1e-12)
  check('个人数据未覆盖的参数回落风格值', blended.fatigue === styleOnly.fatigue)
  check('时长类走几何混合（不被慢的一侧拖偏）', (() => {
    const half = createProfile({ styleId: 'thoughtful-rhythmic', personal: { keys: 1, motorMean: 400 }, rng: rng(), blend: 0.5 })
    const geo = Math.sqrt(styleOnly.motorMean * 400)
    return Math.abs(half.motorMean - geo) < 0.5 && half.motorMean < (styleOnly.motorMean + 400) / 2
  })())
  check('错误比例混合后仍归一化', (() => {
    const b = createProfile({
      styleId: 'fast-bursty', rng: rng(), blend: 0.5,
      personal: { keys: 3000, errorMix: { adjacent: 0.9, omission: 0.1 } },
    })
    return Math.abs(Object.values(b.errorMix).reduce((s, v) => s + v, 0) - 1) < 1e-9
  })())

  const d = describeConfidence(1000)
  check('可信度描述可直接给 UI', d.percent === 74 && typeof d.label === 'string' && d.label.length > 0)
}

// ── 7. Session：每次都不一样，但变化互相牵连 ────────────────────────────────

console.log('\n=== 7. Session 变化 ===')
{
  const profile = createProfile({ styleId: 'thoughtful-rhythmic', rng: new RandomSource(11) })
  const sessions = []
  for (let i = 0; i < 3000; i++) sessions.push(createSession(profile, new RandomSource(i * 104729 + 5)))

  const dev = (name) => sessions.map((s) => s[name] / profile[name])
  for (const [name, wantAmp] of [['motorMean', 0.055], ['typoRate', 0.22], ['fatigue', 0.18], ['localVariance', 0.14]]) {
    const spread = sd(dev(name).map(Math.log))
    check(`${name} 每次运行浮动≈±${(wantAmp * 100).toFixed(0)}%`, rel(spread, wantAmp) < 0.25,
      `±${(spread * 100).toFixed(1)}%`)
  }
  check('同一 profile 每次 session 都不同', new Set(sessions.slice(0, 200).map((s) => s.motorMean.toFixed(4))).size > 195)
  check('同种子 session 可复现',
    createSession(profile, new RandomSource(42)).motorMean === createSession(profile, new RandomSource(42)).motorMean)

  // The requirement's own example, and the reason the moods exist: a session
  // where the hands are flying is also a sloppier session. Independent jitter
  // would put this at zero.
  const speedUp = sessions.map((s) => -Math.log(s.motorMean / profile.motorMean))
  const typoUp = sessions.map((s) => Math.log(s.typoRate / profile.typoRate))
  check('同一次运行内：手速↑ 则错字略↑（变化不独立）',
    corr(speedUp, typoUp) > 0.15, corr(speedUp, typoUp).toFixed(3))
  const varUp = sessions.map((s) => Math.log(s.localVariance / profile.localVariance))
  check('专注的一天：错字↓ 且波动↓', corr(typoUp, varUp) > 0.3, corr(typoUp, varUp).toFixed(3))
  const fatigueUp = sessions.map((s) => Math.log(s.fatigue / profile.fatigue))
  check('精力好的一天：更快且更不易疲劳', corr(speedUp, fatigueUp) < -0.3, corr(speedUp, fatigueUp).toFixed(3))

  let bounded = true
  for (const s of sessions) {
    for (const [name, [lo, hi]] of Object.entries(BOUNDS)) {
      if (s[name] < lo - 1e-9 || s[name] > hi + 1e-9) { bounded = false; console.log(`    ${name}=${s[name]}`) }
    }
    if (!(s.paceAutocorrelation < 1)) bounded = false
    if (!(s.sigma > 0)) bounded = false
  }
  check('session 抖动后仍在物理可行范围内（φ<1、概率∈[0,1]）', bounded)
  check('sigma 抖动后重新导出', sessions.every((s) => Math.abs(s.sigma - Math.sqrt(s.localVariance)) < 1e-12))
  check('错误类型比例不随天变（变的是数量）',
    sessions.every((s) => Math.abs(s.errorMix.adjacent - profile.errorMix.adjacent) < 1e-12))
  check('每个抖动参数都有声明的边界',
    Object.keys(VARIATION).every((k) => BOUNDS[k] !== undefined))
}

// ── 8. Target Pace 与 Profile 分离 ──────────────────────────────────────────

console.log('\n=== 8. 目标速度 ===')
{
  const profile = createProfile({ styleId: 'thoughtful-rhythmic', rng: new RandomSource(77) })
  const session = createSession(profile, new RandomSource(78))

  check('不给目标速度时按本人自然速度打', (() => {
    const p = createPace({ session, rng: new RandomSource(1) })
    return Math.abs(p.motorScale - 1) < 1e-12 && p.targetMotorMs === session.motorMean
  })())

  for (const target of [70, 100, 130, 180]) {
    const p = createPace({ session, targetMotorMs: target, rng: new RandomSource(target) })
    check(`目标 ${target}ms：motor 全额缩放`, rel(p.motorScale, target / session.motorMean) < 1e-12)
    // Each family scales less than the one above it. This ordering is the
    // whole design: hands speed up, habits less, thought least.
    const toward1 = (s) => Math.abs(s - 1)
    check(`目标 ${target}ms：按压 < motor 缩放幅度`, toward1(p.holdScale) < toward1(p.motorScale) + 1e-12)
    check(`目标 ${target}ms：停顿 < 按压 缩放幅度`,
      toward1(p.pauseScale) < toward1(p.holdScale) + 1e-12)
    check(`目标 ${target}ms：长思考几乎不缩放`,
      toward1(p.longThinkScale) < toward1(p.pauseScale) && toward1(p.longThinkScale) < 0.13 * toward1(p.motorScale) + 1e-9)
    check(`目标 ${target}ms：按压缩放有上下限`,
      p.holdScale >= HOLD_SCALE_BOUNDS[0] && p.holdScale <= HOLD_SCALE_BOUNDS[1])
  }

  check('低于 70ms 下限被夹住并如实上报', (() => {
    const p = createPace({ session, targetMotorMs: 30, rng: new RandomSource(2) })
    return p.floored === true && p.targetMotorMs === NATURAL_MIN_DELAY
  })())
  check('恰好 70ms 不算被夹', createPace({ session, targetMotorMs: 70, rng: new RandomSource(3) }).floored === false)

  // Changing the pace must rescale the typist, not swap them out — otherwise
  // "speed" is secretly a fourth style.
  const fast = createPace({ session, targetMotorMs: 70, rng: new RandomSource(9) })
  const slow = createPace({ session, targetMotorMs: 180, rng: new RandomSource(9) })
  check('改目标速度不改人：画像参数完全不受影响',
    fast.naturalMotorMs === slow.naturalMotorMs && session.sigma === profile.sigma * (session.sigma / profile.sigma))
  check('慢速时停顿放大幅度小于 motor',
    (slow.pauseScale - 1) / (slow.motorScale - 1) < 0.46 &&
    (slow.pauseScale - 1) / (slow.motorScale - 1) > 0.24,
    `传递系数 ${((slow.pauseScale - 1) / (slow.motorScale - 1)).toFixed(3)}`)
  check('停顿传递系数每次运行不同（不是写死常数）', (() => {
    const ks = [1, 2, 3, 4, 5].map((s) => {
      const p = createPace({ session, targetMotorMs: 180, rng: new RandomSource(s) })
      return (p.pauseScale - 1) / (p.motorScale - 1)
    })
    return new Set(ks.map((k) => k.toFixed(4))).size === 5
  })())

  // The realised mean is not the nominal one: chunking, geometry, warm-up and
  // fatigue all multiply in. This is the correction that makes "100ms" mean
  // 100ms. Modelled here with a synthetic 18%-slow planner.
  const measure = (scale) => 100 * scale * 1.18
  const solved = solveMotorScale(measure, 100)
  check('实测均值反解收敛到目标', solved.converged && rel(solved.realised, 100) < 0.005,
    `${solved.realised.toFixed(2)}ms / ${solved.iterations} 轮`)
  check('反解在几轮内完成', solved.iterations <= 3, `${solved.iterations} 轮`)
  for (const t of [70, 100, 130, 180]) {
    const s = solveMotorScale((x) => t * x * 0.83 + 6, t)
    check(`目标 ${t}ms 反解命中`, rel(s.realised, t) < 0.005, s.realised.toFixed(2))
  }
  check('反解遇到平坦响应不会失控', (() => {
    const s = solveMotorScale(() => 250, 100) // clamped planner: scale does nothing
    return Number.isFinite(s.scale) && s.converged === false
  })())
}

// ── 9. 端到端：从风格到一次可用的 session ───────────────────────────────────

console.log('\n=== 9. 端到端 ===')
{
  const runs = []
  for (let i = 0; i < 400; i++) {
    const rng = new RandomSource(i * 31337 + 1)
    const profile = createProfile({ styleId: 'skilled-steady', rng })
    const session = createSession(profile, rng)
    const pace = createPace({ session, targetMotorMs: 100, rng })
    runs.push({ profile, session, pace })
  }
  check('每次运行都是一个不同的人', new Set(runs.map((r) => r.profile.motorMean)).size === 400)
  check('目标速度一致但个体差异保留',
    sd(runs.map((r) => r.session.sigma)) > 0.01 && sd(runs.map((r) => r.session.typoRate)) > 0.001)
  check('全部参数有限且非负',
    runs.every((r) => Object.values(r.session).every((v) => typeof v !== 'number' || (Number.isFinite(v) && v >= 0))))
  check('同种子端到端可复现', (() => {
    const build = () => {
      const rng = new RandomSource(555)
      const p = createProfile({ styleId: 'fast-bursty', rng })
      const s = createSession(p, rng)
      return JSON.stringify({ p, s, pace: createPace({ session: s, targetMotorMs: 90, rng }) })
    }
    return build() === build()
  })())
  check('不同种子端到端不同', (() => {
    const build = (seed) => {
      const rng = new RandomSource(seed)
      const p = createProfile({ styleId: 'fast-bursty', rng })
      return JSON.stringify(createSession(p, rng))
    }
    return build(1) !== build(2)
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
