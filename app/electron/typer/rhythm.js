'use strict'

// Human typing rhythm.
//
// v5 drew every gap from an independent uniform range, which is the one thing
// real typing is not: human inter-key intervals are log-normal, correlated in
// time (you speed up and slow down in waves), shaped by which fingers move, and
// punctuated by thinking pauses at clause and sentence boundaries. Chinese is
// different again — you type pinyin with nothing on screen, then a whole word
// commits at once.
//
// The whole schedule is planned up front so it can be inspected offline by
// test/rhythm-stats.js without touching the keyboard.

const { keyForChar } = require('./keyboard-map')
// Key-to-key cost and learned-sequence discount, each a pure lookup over the
// text. Neither draws a random number, so moving them out of this file did not
// shift a single value in the schedule's RNG stream.
const { transferFactor } = require('./model/fingers')
const { planChunks, bigramFactor } = require('./model/chunks')
const { planMotor } = require('./model/motor')
const { createRng, gaussian, logNormal, uniform, RandomSource } = require('./model/random')
const { createPace, solveMotorScale } = require('./model/pace')
const { createTimeCourse } = require('./model/time-course')
const { createPausePlanner } = require('./model/pauses')
const { unambiguousGroupLength } = require('./model/pinyin-lengths')
const {
  SENTENCE_END, CLAUSE_END, WORD_BREAK,
  atWordBoundary, isIdeograph, groupRngFor, planIdeographGroups,
} = require('./model/text')
function isLatinLetter(ch) { return typeof ch === 'string' && /^[A-Za-z]$/.test(ch) }
// No longer lazy: with the shared pieces living in ./model, the planner and the
// error model no longer require each other and the cycle is gone.
const { planTypos } = require('./typo')
const { flatten, planKeyClasses, planShift, duration } = require('./model/event-timing')

const MIN_DELAY = 8
const MAX_DELAY = 30000

// Floor for the human-simulation modes. 70ms per character is about 170 words a
// minute — already at the very top of what a person sustains, and below it the
// model stops being able to hold keys down for a plausible length of time. Ask
// for less and 拟真 quietly stops being 拟真, so it is refused rather than faked;
// 稳定 mode has no floor because it never claimed to be a person.
//
// Owned by the pace controller — it is a fact about hands, not about scheduling
// — and re-exported here so existing callers keep working.
const { NATURAL_MIN_DELAY } = require('./model/pace')

// Bounds on how long a finger rests on the key. Real keystrokes hold for
// roughly 60–120ms and the hold shortens as the typist speeds up; sending down
// and up together produces a 0ms hold, which is the single most obvious tell in
// the event stream. Only the scancode path can express this — Unicode injection
// has no physical key to hold.
//
// The mean and spread inside these bounds are per-typist and live in
// makeProfile; only the limits every hand shares are fixed here.
const DWELL_MIN = 28
const DWELL_MAX = 190
// A held key must not eat into the gap before the next one, or the whole
// schedule slows down; this is the margin left for the release itself.
const DWELL_GAP_MARGIN = 6

// Thinking. One distribution, not two: splitting it into "short hesitation
// 400–1200ms" and "long stop 2000–9000ms" left nothing between 1.2s and 2s and
// made an eight-second stop as likely as a two-second one. Real pause lengths
// are heavy-tailed — mostly under a second, occasionally enormous — which is a
// log-normal, so that is what this draws from.
const PAUSE_MEDIAN = 700
const PAUSE_SIGMA = 0.95
const PAUSE_MIN = 220
const PAUSE_MAX = 15000

// Looking at the text before the first keystroke.
const THINK_FIRST_MIN = 350
const THINK_FIRST_MAX = 1400

// [研究推导] Eight behaviour reference points adapted from the descriptive
// clusters in Dhakal et al. 2018 (DOI 10.1145/3173574.3174220). These
// parameters are engineering approximations, not the paper's fitted values.
// The reference points are continuously blended by target speed; no template
// is selected or exposed as a fixed user-facing typist.
const HUMAN_TYPIST_TEMPLATES = Object.freeze([
  { id: 'slow-careful', name: '慢速谨慎型', anchorMs: 258, minDelay: 180, weight: 38012,
    variation: 0.72, burst: 0.68, geometry: 0.88, chunk: 0.84, think: 1.55,
    pause: 1.35, tail: 0.85, fatigue: 1.05, state: 0.78, hand: 'balanced', typoRate: 0.008, dwell: 18 },
  { id: 'slow-alternating', name: '慢速换手易错型', anchorMs: 249, minDelay: 165, weight: 12930,
    variation: 1.35, burst: 1.15, geometry: 1.40, chunk: 0.90, think: 1.30,
    pause: 1.25, tail: 1.20, fatigue: 1.15, state: 1.15, hand: 'alternating', typoRate: 0.050, dwell: 12 },
  { id: 'average-error-prone', name: '均速易错型', anchorMs: 229, minDelay: 145, weight: 13397,
    variation: 1.40, burst: 1.25, geometry: 1.14, chunk: 0.98, think: 1.00,
    pause: 0.90, tail: 1.30, fatigue: 1.15, state: 1.22, hand: 'alternating', typoRate: 0.060, dwell: 6 },
  { id: 'average-right-hand', name: '均速右手优势型', anchorMs: 226, minDelay: 130, weight: 15498,
    variation: 0.95, burst: 1.00, geometry: 1.12, chunk: 1.02, think: 0.95,
    pause: 1.00, tail: 1.00, fatigue: 1.00, state: 1.00, hand: 'right', typoRate: 0.020, dwell: 4 },
  { id: 'average-alternating', name: '均速换手型', anchorMs: 223, minDelay: 120, weight: 7731,
    variation: 1.08, burst: 1.12, geometry: 1.45, chunk: 1.08, think: 0.80,
    pause: 0.85, tail: 0.90, fatigue: 1.00, state: 1.08, hand: 'alternating', typoRate: 0.028, dwell: 0 },
  { id: 'average-balanced', name: '均速均衡型', anchorMs: 212, minDelay: 110, weight: 22980,
    variation: 0.72, burst: 0.75, geometry: 0.98, chunk: 1.08, think: 0.95,
    pause: 0.92, tail: 0.85, fatigue: 0.94, state: 0.90, hand: 'balanced', typoRate: 0.015, dwell: 0 },
  { id: 'fast-error-prone', name: '高速易错型', anchorMs: 186, minDelay: 85, weight: 19757,
    variation: 1.55, burst: 1.50, geometry: 1.18, chunk: 1.20, think: 0.68,
    pause: 0.72, tail: 1.35, fatigue: 1.18, state: 1.30, hand: 'right', typoRate: 0.055, dwell: -14 },
  { id: 'fast-precise', name: '高速精准型', anchorMs: 176, minDelay: 70, weight: 35068,
    variation: 0.60, burst: 0.82, geometry: 1.10, chunk: 1.35, think: 0.72,
    pause: 0.78, tail: 0.72, fatigue: 0.84, state: 0.82, hand: 'right', typoRate: 0.006, dwell: -18 },
])

/** Continuous person from nearby population anchors, with seed-only offsets. */
function adaptiveTypist(target, seed = 0) {
  const rng = new RandomSource(seed).fork('adaptive-person')
  // [研究推导] Eight reference populations adapted from Dhakal et al. 2018.
  // [工程假设] Existing log-distance sigma=0.13 and sqrt(population) weighting.
  const raw = HUMAN_TYPIST_TEMPLATES.map((t) =>
    Math.exp(-0.5 * (Math.log(target / t.anchorMs) / 0.13) ** 2) * Math.sqrt(t.weight))
  const sum = raw.reduce((a, b) => a + b, 0)
  const weights = sum > 0 ? raw.map((x) => x / sum) :
    HUMAN_TYPIST_TEMPLATES.map((_, i) => i === (target < 176 ? 7 : 0) ? 1 : 0)
  const ranked = HUMAN_TYPIST_TEMPLATES.map((t, i) => ({ name: t.name, weight: weights[i] }))
    .sort((a, b) => b.weight - a.weight)
  const result = { id: 'adaptive', name: `接近 ${ranked[0].name} ${Math.round(ranked[0].weight * 100)}% · ${ranked[1].name} ${Math.round(ranked[1].weight * 100)}%`,
    selection: 'adaptive', weights: ranked, minDelay: NATURAL_MIN_DELAY }
  const blend = (name, values, logarithmic) => {
    const xs = logarithmic ? values.map(Math.log) : values
    const avg = xs.reduce((v, x, i) => v + weights[i] * x, 0)
    const weightedSd = Math.sqrt(xs.reduce((v, x, i) => v + weights[i] * (x - avg) ** 2, 0))
    const populationMean = xs.reduce((sum, x) => sum + x, 0) / xs.length
    const populationSd = Math.sqrt(xs.reduce((sum, x) => sum + (x - populationMean) ** 2, 0) / xs.length)
    // [Engineering assumption] Preserve at least 35% of population spread at
    // the speed extremes, where one anchor otherwise absorbs almost all weight.
    const sd = Math.max(weightedSd, 0.35 * populationSd)
    // [工程假设] kappa=0.6 retains nearby population spread without changing
    // the smooth speed curve. Every z comes from a named seed-only fork.
    const shifted = avg + rng.fork(name).normal() * 0.6 * sd
    // [工程假设] The eight templates are population centroids, not the edge
    // of human variation, so the limits sit 25% of their range beyond the
    // extreme templates, and are approached smoothly (tanh) rather than
    // clamped. A hard clamp piled ~half of all people at the speed extremes
    // onto one identical value, because the blended mean already sits there.
    // Still continuous in speed for a fixed seed: avg, sd and z all are.
    const lo = Math.min(...xs), hi = Math.max(...xs), margin = 0.25 * (hi - lo)
    const room = shifted >= avg ? hi + margin - avg : avg - (lo - margin)
    const bounded = room > 0
      ? avg + Math.sign(shifted - avg) * room * Math.tanh(Math.abs(shifted - avg) / room)
      : avg
    return logarithmic ? Math.exp(bounded) : bounded
  }
  const templates = HUMAN_TYPIST_TEMPLATES
  for (const name of ['variation', 'burst', 'geometry', 'chunk', 'think', 'pause', 'tail', 'fatigue', 'state', 'typoRate']) {
    result[name] = blend(name, templates.map((t) => t[name]), true)
  }
  result.dwell = blend('dwell', templates.map((t) => t.dwell), false)
  result.anchorMs = blend('anchorMs', templates.map((t) => t.anchorMs), true)
  for (const [name, hand, when, factor] of [
    ['rightFast', 'right', true, 0.88], ['rightSlow', 'right', true, 1.14],
    ['alternateFast', 'alternating', true, 0.86], ['alternateSlow', 'alternating', true, 1.10],
  ]) result[name] = blend(name, templates.map((t) => t.hand === hand && when ? factor : 1), true)
  return result
}

function applyTemplate(profile, template) {
  profile.typoRate = template.typoRate
  profile.template = template
  return profile
}

/**
 * Draw a typist.
 *
 * Every number the schedule is built from is sampled here, once per run,
 * instead of living as a constant in this file. Fixed constants are the real
 * tell: with them, two runs of the same text share an identical skeleton — the
 * warm-up always lasts exactly forty characters, `th` is always exactly 18%
 * faster, the same finger twice always costs exactly 45%. Compare two outputs
 * and the rule set falls out. Sampling the rules themselves means the only
 * thing two runs share is the shape of the distribution they came from.
 *
 * The ranges are wide enough to cover different people, narrow enough that
 * nobody lands outside what a person does.
 */
function makeProfile(rng, template) {
  return applyTemplate({
    // Getting going: the first few dozen characters of a session are typed
    // noticeably slower than the same text mid-run, because the hands are still
    // finding the keys. And wearing out: over a long document speed drops, but
    // it saturates rather than growing without bound, so a short note is
    // unaffected while a 5000-character chapter ends measurably slower than it
    // started.
    warmupChars: Math.round(uniform(rng, 22, 65)),
    warmupPeak: uniform(rng, 1.18, 1.55),
    fatigueMax: uniform(rng, 0.08, 0.28),
    fatigueScale: uniform(rng, 1700, 3800),

    // Spread, and burstiness as an AR(1) walk. phi near 1 makes the speed drift
    // in long waves over many characters instead of jittering per keystroke;
    // the innovation scale in buildPlan is derived from phi so the stationary
    // deviation stays ~1 whatever phi this person drew. burstStrength is the
    // exponent, so 0.22 is roughly ±25% at one sigma.
    sigmaShift: uniform(rng, -0.05, 0.05),
    burstPhi: uniform(rng, 0.87, 0.955),
    burstStrength: uniform(rng, 0.15, 0.30),

    // How much this person's hands care about geometry and habit.
    digraphStrength: uniform(rng, 0.7, 1.35),
    bigramSpeedup: uniform(rng, 0.74, 0.92),
    wordStartFactor: uniform(rng, 1.12, 1.34),
    wordInnerFactor: uniform(rng, 0.90, 0.99),
    oddCharFactor: uniform(rng, 1.15, 1.5),

    // Punctuation and paragraph breathing room, as multipliers on the ranges.
    pauseScale: uniform(rng, 0.7, 1.45),
    // Per word boundary, not per character. How often this person stops to
    // think at all, and how long those stops tend to run.
    thinkP: uniform(rng, 0.06, 0.20),
    pauseMedian: uniform(rng, PAUSE_MEDIAN * 0.7, PAUSE_MEDIAN * 1.4),
    pauseSigma: uniform(rng, PAUSE_SIGMA * 0.8, PAUSE_SIGMA * 1.2),

    // Reading the first line.
    thinkFirst: uniform(rng, THINK_FIRST_MIN, THINK_FIRST_MAX),

    // Hands: how heavily this person rests on the keys.
    dwellMean: uniform(rng, 68, 108),
    dwellSigma: uniform(rng, 0.22, 0.34),
    dwellFloor: uniform(rng, DWELL_MIN, DWELL_MIN + 12),

    // Chinese: how long the pinyin for one character takes to peck out.
    pinyinPerChar: uniform(rng, 78, 178),
    commitSpread: uniform(rng, 14, 42),
  }, template)
}

/**
 * Build the full delay schedule.
 *
 * @param {string[]} chars  text split by code point
 * @param {object} opts     { mode, baseDelay, seed }
 * @returns {{ delays: Int32Array, totalMs: number }}
 *          delays[i] is how long to wait *before* emitting chars[i].
 */
function buildPlan(chars, opts = {}) {
  const { mode = 'natural', seed = (Math.random() * 0xffffffff) >>> 0 } = opts
  const baseDelay = Number.isFinite(opts.baseDelay) ? Math.min(5000, Math.max(10, opts.baseDelay)) : 80
  const rng = createRng(seed)
  const delays = new Int32Array(chars.length)
  const dwells = new Int32Array(chars.length)
  const errorMultipliers = new Float64Array(chars.length)
  errorMultipliers.fill(1)
  const pauseKinds = new Array(chars.length).fill(null)
  const pauseMs = new Int32Array(chars.length)
  const pinyinLengths = new Uint16Array(chars.length)
  const candidateMs = new Int32Array(chars.length)

  const empty = new Uint8Array(chars.length)
  if (chars.length === 0) {
    return { delays, dwells, errorMultipliers, groupStart: empty, groupLen: empty, pauseKinds, pauseMs, pinyinLengths, candidateMs, totalMs: 0 }
  }

  // "Stable" is the deliberately mechanical mode: a fixed gap, exactly as the
  // UI describes it. None of the humanising layers apply — including the hold,
  // which stays constant rather than being sampled.
  if (mode === 'stable') {
    delays.fill(baseDelay)
    delays[0] = 0
    dwells.fill(clampDwell(Math.round(baseDelay * 0.6), baseDelay))
    return { delays, dwells, errorMultipliers, groupStart: empty, groupLen: empty, pauseKinds, pauseMs, pinyinLengths, candidateMs, totalMs: baseDelay * (chars.length - 1) }
  }

  // The floor is what keeps 拟真 honest: past this point a person is physically
  // overlapping keystrokes, which this injector cannot do, so a faster setting
  // would produce something no hand could have made.
  const requestedBase = Math.max(NATURAL_MIN_DELAY, baseDelay)
  const effectiveBase = requestedBase
  const template = adaptiveTypist(effectiveBase, seed)
  template.thinkSession = template.think
  template.pauseSession = template.pause
  const pace = createPace({ session: { motorMean: template.anchorMs }, targetMotorMs: effectiveBase,
    rng: new RandomSource(seed) })
  const profile = makeProfile(rng, template)
  const timed = opts.timeCourse === false ? null : createTimeCourse({ seed, profile, template })
  const pauseAt = timed ? createPausePlanner({ seed, chars, timed, profile, pace }) : null
  if (timed) {
    // A fixed template must be visible as a different person, not merely as a
    // different label. The session still supplies broad random ranges, while
    // these multipliers separate hesitation frequency, pause length and tail
    // weight strongly enough to survive aggressive speed scaling.
    profile.thinkP = Math.max(0.025, Math.min(0.36, profile.thinkP * template.thinkSession))
    profile.pauseScale = Math.max(0.45, Math.min(1.90, profile.pauseScale * template.pauseSession))
    profile.pauseSigma = Math.max(0.55, Math.min(1.45, profile.pauseSigma * (template.tail || 1)))
    profile.thinkFirst *= Math.sqrt(template.thinkSession)
  }

  // The calibrated scale affects movement fully. Other timing families use
  // their own transfer rates from pace.js.
  const scale = Number.isFinite(opts._motorScale) ? opts._motorScale : pace.motorScale
  const meanBase = (mode === 'slow' ? 2.8 : 1) * template.anchorMs * scale
  // Slower typing is less regular typing. Measured across 168k people, fast
  // typists sit near 120ms between keys and vary little, while slow ones spread
  // from 480ms to 900ms with several times the deviation — so the spread has to
  // grow with the interval instead of staying fixed.
  // (Dhakal et al., CHI'18, 136M keystrokes; Feit et al., CHI'16.)
  const sigmaBase = mode === 'slow' ? 0.30 : 0.35 + (effectiveBase - 80) * 0.0003
  const sigma = Math.max(0.26, Math.min(0.52, sigmaBase + profile.sigmaShift))

  // Its own stream, not the main one: how a Chinese run is cut into words must
  // not depend on how many random numbers the profile happened to consume, or
  // nothing outside this function could ever reproduce the same grouping.
  const { groupStart, groupLen } = planIdeographGroups(chars, groupRngFor(seed))

  // Word length changes how far ahead the hand can plan. Short words are often
  // launched as one compact movement; long words start cautiously, gather
  // speed through the familiar middle, then may need a small reposition near
  // the tail. Keep the length beside every Latin letter so the hot loop can
  // combine it with position, geometry and this session's micro-roll.
  const latinWordLength = new Uint16Array(chars.length)
  for (let start = 0; start < chars.length;) {
    if (!isLatinLetter(chars[start])) { start++; continue }
    let end = start + 1
    while (end < chars.length && isLatinLetter(chars[end])) end++
    const length = end - start
    for (let i = start; i < end; i++) latinWordLength[i] = length
    start = end
  }

  // Which sequences this typist runs as one learned movement. Needs the whole
  // text at once — whether the second letter of a word is chunked depends on
  // how the word ends — and consumes no randomness, so where it sits relative
  // to the sampling above does not matter.
  const chunkMul = planChunks(chars, { speedup: profile.bigramSpeedup })
  const motor = planMotor(chars, {
    seed,
    chunk: chunkMul,
    isBoundary: (prev) => atWordBoundary(prev),
  })
  // Templates redistribute movement cost without changing the speed control's
  // overall level. This is crucial: selecting a different kind of person must
  // not silently turn a requested 220ms into 190ms. Only modelled keyboard
  // transitions participate, so Chinese and rare symbols are not distorted by
  // an English hand-usage cluster.
  const movementMul = new Float64Array(chars.length)
  movementMul.fill(1)
  let movementSum = 0
  let movementCount = 0
  for (let i = 1; i < chars.length; i++) {
    const prevKey = keyForChar(chars[i - 1])
    const key = keyForChar(chars[i])
    if (!prevKey || !key) continue

    const transfer = transferFactor(chars[i - 1], chars[i])
    const baseTransfer = 1 + (transfer - 1) * profile.digraphStrength
    const tunedTransfer = 1 + (transfer - 1) * profile.digraphStrength * template.geometry
    const tunedChunk = 1 - (1 - chunkMul[i]) * template.chunk
    let factor = tunedTransfer / Math.max(0.1, baseTransfer)
    factor *= tunedChunk / Math.max(0.1, chunkMul[i])
    factor *= Math.pow(motor.mul[i], template.state)
    factor *= key.hand === 1 ? template.rightFast : template.rightSlow
    factor *= prevKey.hand !== key.hand ? template.alternateFast : template.alternateSlow
    movementMul[i] = factor
    movementSum += factor
    movementCount++
  }
  const movementNormaliser = movementCount > 0 ? movementCount / movementSum : 1
  for (let i = 1; i < chars.length; i++) {
    if (movementMul[i] !== 1) movementMul[i] *= movementNormaliser
  }

  let burst = 0
  let total = 0
  let activeMs = 0
  let wallMs = 0
  let motorSum = 0, motorCount = 0
  const letterRng = createRng((seed ^ 0x6c8e9cf5) >>> 0)
  let latinWordPos = isLatinLetter(chars[0]) ? 0 : -1
  let letterRoll = gaussian(letterRng)

  // Reading the first line and deciding to start. A run that begins on the
  // exact millisecond it was told to is the easiest thing in the world to spot.
  // Same ceiling as every other gap: at a 5000ms base this used to wait up to
  // ~108s before the first key, which looks exactly like a hung program.
  delays[0] = Math.min(MAX_DELAY, Math.round(profile.thinkFirst * pace.pauseScale))
  total += delays[0]
  wallMs += delays[0]

  const firstState = timed ? timed.at(activeMs, wallMs) : null
  if (firstState) errorMultipliers[0] = firstState.errorMul

  // The first key is pressed out of a resting hand, so it is held a touch
  // longer than one in the middle of a run.
  dwells[0] = clampDwell(Math.round(logNormal(rng,
    profile.dwellMean * pace.holdScale * 1.1 * (firstState?.dwellMul || 1), profile.dwellSigma)),
    undefined, profile.dwellFloor)

  for (let i = 1; i < chars.length; i++) {
    const ch = chars[i]
    const prev = chars[i - 1]
    const cp = ch.codePointAt(0)
    const timeState = timed ? timed.at(activeMs, wallMs) : null
    if (timeState) errorMultipliers[i] = timeState.errorMul

    burst = profile.burstPhi * burst + Math.sqrt(1 - profile.burstPhi * profile.burstPhi) * gaussian(rng)
    const modelledKey = keyForChar(ch)
    const burstStrength = modelledKey ? profile.burstStrength * template.burst : profile.burstStrength
    const burstFactor = Math.exp(burstStrength * burst)

    let ms
    if (isIdeograph(cp)) {
      if (groupStart[i]) {
        // Typing the pinyin for the whole group: nothing appears on screen for
        // this long, then the group commits.
        ms = groupLen[i] * uniform(rng, profile.pinyinPerChar * 0.75, profile.pinyinPerChar * 1.25) * scale * burstFactor
      } else {
        // Rest of the group lands in one commit — near-instant.
        ms = uniform(rng, profile.commitSpread * 0.6, profile.commitSpread * 1.5) * Math.min(scale, 1.5)
      }
    } else {
      const keySigma = modelledKey
        ? Math.max(0.24, Math.min(0.58, sigma * template.variation))
        : sigma
      ms = logNormal(rng, meanBase, keySigma)
      // How much geometry costs varies by person: a trained touch typist pays
      // more for a same-finger pair than someone hunting with two fingers.
      ms *= 1 + (transferFactor(prev, ch) - 1) * profile.digraphStrength
      ms *= chunkMul[i]
      ms *= movementMul[i]
      const startsWord = WORD_BREAK.has(prev) || SENTENCE_END.has(prev) || CLAUSE_END.has(prev)
      ms *= startsWord ? profile.wordStartFactor : profile.wordInnerFactor

      // A word is not one constant-speed macro. Each letter has its own landing
      // time: the first reaches out from a boundary, the middle usually rolls
      // faster as the movement becomes familiar, and the final letter eases
      // slightly before the hand changes word. A correlated micro-roll keeps
      // neighbouring letters related without making any two words replay the
      // same pattern. Keyboard geometry and hand/finger costs still apply on
      // top, so this is a small within-word layer rather than fake random noise.
      if (isLatinLetter(ch)) {
        if (!isLatinLetter(prev)) {
          latinWordPos = 0
          letterRoll = gaussian(letterRng)
        } else {
          latinWordPos++
          letterRoll = 0.58 * letterRoll + Math.sqrt(1 - 0.58 * 0.58) * gaussian(letterRng)
        }
        const endsWord = !isLatinLetter(chars[i + 1])
        const wordLength = latinWordLength[i]
        const onsetFactor = latinWordPos === 0 ? uniform(letterRng, 1.06, 1.14) : 1
        const middleFactor = Math.max(0.90,
          1 - Math.min(4, latinWordPos) * uniform(letterRng, 0.012, 0.026))
        const finishFactor = endsWord ? uniform(letterRng, 1.02, 1.08) : 1
        let wordLengthFactor = 1
        if (wordLength <= 4) {
          // Short words are easier to prepare as one movement, especially
          // after the first letter has established the word.
          if (latinWordPos > 0) wordLengthFactor *= uniform(letterRng, 0.95, 0.99)
        } else if (wordLength >= 8) {
          // Long words need more look-ahead at launch and a mild late-word
          // adjustment; neither point is fixed because reading familiarity
          // varies from occurrence to occurrence.
          if (latinWordPos === 0) {
            wordLengthFactor *= 1 + Math.min(0.09, (wordLength - 6) * uniform(letterRng, 0.009, 0.016))
          } else if (latinWordPos >= 6) {
            wordLengthFactor *= 1 + Math.min(0.08, (latinWordPos - 5) * uniform(letterRng, 0.008, 0.015))
          }
        }
        const letterMicro = Math.exp(letterRoll * (0.035 + 0.035 * template.variation))
        ms *= onsetFactor * middleFactor * finishFactor * wordLengthFactor * letterMicro
      } else {
        latinWordPos = -1
      }
      ms *= burstFactor
      // Characters with no modelled key (rare symbols) are a touch slower —
      // a human hunts for them.
      if (!keyForChar(ch) && ch !== '\n' && ch !== '\t') ms *= profile.oddCharFactor
    }

    // Warm-up follows active hand time; fatigue follows whole task time. The
    // legacy character-count curve remains available only for the historical
    // bit-for-bit regression test.
    if (timeState) {
      ms *= timeState.paceMul
    } else {
      if (i < profile.warmupChars) ms *= 1 + (profile.warmupPeak - 1) * (1 - i / profile.warmupChars)
      ms *= 1 + profile.fatigueMax * (1 - Math.exp(-i / profile.fatigueScale))
    }
    const motorMs = ms

    // Characters that arrive inside one IME commit appear on screen together.
    // Nothing can happen *between* them — no punctuation pause, no hesitation,
    // no getting up for coffee — because by then they have already landed.
    const insideCommit = isIdeograph(cp) && !groupStart[i]

    // The legacy motor-isolation test keeps historical structural pauses.
    // The classified layer is added after the motor/time-course pass so that
    // a long sampled pause cannot move later focus waves across a 1ms target
    // change and break the base-model monotonicity contract.
    if (timed) {
      // Handled below, after the motor pass.
    } else if (insideCommit) {
      // nothing: the whole word committed in one keystroke
    } else if (prev === '\n') {
      const pause = pace.pauseScale * profile.pauseScale
      ms += uniform(rng, 350, 900) * pause
      if (i >= 2 && chars[i - 2] === '\n') ms += uniform(rng, 700, 1800) * pause
    } else if (SENTENCE_END.has(prev)) {
      const pause = pace.pauseScale * profile.pauseScale
      ms += uniform(rng, 280, 900) * pause
    } else if (CLAUSE_END.has(prev)) {
      const pause = pace.pauseScale * profile.pauseScale
      ms += uniform(rng, 140, 340) * pause
    }

    // Thinking: only ever between words, never inside one, and drawn from a
    // single heavy-tailed distribution so that most stops are brief and the
    // long ones stay genuinely rare.
    const canThink = !insideCommit && (atWordBoundary(prev) || groupStart[i])
    if (canThink && !timeState) {
      // timeCourse:false is the historical motor-isolation test path only.
      if (rng() < profile.thinkP) {
        const think = Math.exp(Math.log(profile.pauseMedian) + profile.pauseSigma * gaussian(rng))
        ms += Math.max(PAUSE_MIN, Math.min(PAUSE_MAX, think)) * pace.longThinkScale * profile.pauseScale
      }
    }

    // A natural-mode physical key must have enough room to come back up before
    // the next one goes down. The old planner sampled the gap first and simply
    // collapsed the previous hold to 0ms whenever that sample was too short;
    // the fastest templates therefore emitted a visible share of impossible
    // down/up-in-one-batch keystrokes. Preserve the sampled per-key dwell here,
    // but cap how much of it is protected so a long press does not flatten the
    // fast tail. The later clamp can still shorten the press; it no longer has
    // to erase it altogether. Unicode-only characters need no such floor.
    const holdFloor = Math.ceil(profile.dwellFloor)
    const physicalGapFloor = keyForChar(prev)
      ? Math.max(holdFloor, Math.min(dwells[i - 1], holdFloor + 8)) + DWELL_GAP_MARGIN
      : MIN_DELAY
    const clamped = Math.max(physicalGapFloor, Math.min(MAX_DELAY, Math.round(ms)))
    if (modelledKey && isLatinLetter(ch) && isLatinLetter(prev)) { motorSum += clamped; motorCount++ }
    delays[i] = clamped
    total += clamped
    activeMs += Math.max(MIN_DELAY, Math.min(MAX_DELAY, motorMs))
    wallMs += clamped

    // Fast stretches are typed with shorter, lighter presses; the exponent
    // keeps the hold from swinging as widely as the gaps do.
    const dwellMean = modelledKey
      ? Math.max(55, Math.min(125, (profile.dwellMean + template.dwell) * pace.holdScale))
      : profile.dwellMean * pace.holdScale
    dwells[i] = clampDwell(
      Math.round(logNormal(rng, dwellMean * (timeState?.dwellMul || 1), profile.dwellSigma) /
        Math.pow(burstFactor, 0.4)),
      undefined, profile.dwellFloor)
  }

  // A hold runs concurrently with the wait before the *next* character, so it
  // can never be longer than that wait — otherwise the schedule the statistics
  // were validated against would silently stretch.
  for (let i = 0; i < chars.length - 1; i++) {
    dwells[i] = clampDwell(dwells[i], delays[i + 1], profile.dwellFloor)
  }

  const pinyinRng = new RandomSource(seed).fork('pinyin-length-timing')
  const selectionRng = new RandomSource(seed).fork('pinyin-candidate')
  for (let i = 0; i < chars.length; i++) {
    if (!groupStart[i]) continue
    const letters = unambiguousGroupLength(chars, i, groupLen[i])
    if (letters !== null) {
      pinyinLengths[i] = letters
      // [工程假设] The inherited per-character pinyin cost corresponds to
      // about 3.2 full-pinyin letters. A narrow independent group factor keeps
      // this a length effect, not a random re-roll of the whole motor plan.
      const ratio = letters / (3.2 * groupLen[i]) *
        pinyinRng.fork(`group-${i}`).uniform(0.94, 1.06)
      const revised = i === 0
        ? delays[i] + Math.round(letters * profile.pinyinPerChar / 3.2)
        : Math.round(delays[i] * ratio)
      const bounded = Math.max(i === 0 ? 0 : MIN_DELAY, Math.min(MAX_DELAY, revised))
      total += bounded - delays[i]
      delays[i] = bounded
    }
    // [工程假设] This is an IME candidate-selection *pause*, not an injected
    // Space/number key. The Unicode commit path cannot control the real IME.
    const choice = selectionRng.fork(`group-${i}`)
    const selection = Math.round(Math.max(70, Math.min(650,
      choice.logNormal({ median: 180, sigma: 0.45 }))))
    const added = Math.max(0, Math.min(MAX_DELAY, delays[i] + selection) - delays[i])
    delays[i] += added
    candidateMs[i] = added
    total += added
    if (i > 0) dwells[i - 1] = clampDwell(dwells[i - 1], delays[i], profile.dwellFloor)
  }

  if (pauseAt) for (let i = 1; i < chars.length; i++) {
    const insideCommit = isIdeograph(chars[i].codePointAt(0)) && !groupStart[i]
    const extra = pauseAt(i, latinWordLength[i], insideCommit, timed.at(i * 220, i * 220))
    if (!extra) continue
    const added = Math.max(0, Math.min(MAX_DELAY, delays[i] + extra.ms) - delays[i])
    if (!added) continue
    delays[i] += added
    pauseKinds[i] = extra.kind
    pauseMs[i] = added
    total += added
  }

  // The grouping goes out with the schedule: a Chinese mistake happens to a
  // whole word at the moment it commits, so the typo planner needs to know
  // where the words are — and it must be the same grouping this plan used.
  const result = {
    delays, dwells, errorMultipliers, groupStart, groupLen, pauseKinds, pauseMs,
    pinyinLengths, candidateMs, totalMs: total,
    motorMeanMs: motorCount ? motorSum / motorCount : null,
    typist: { id: template.id, name: template.name, anchorMs: template.anchorMs,
      minDelay: NATURAL_MIN_DELAY, effectiveBase, selection: 'adaptive', weights: template.weights,
      typoRate: template.typoRate, thinkP: profile.thinkP, variation: template.variation,
      dwell: template.dwell, motorMeanMs: motorCount ? motorSum / motorCount : null,
      motorStates: motor.counts,
      dynamics: timed ? { clock: 'elapsed-ms', ...timed.params } : { clock: 'legacy-chars' } },
  }
  if (opts._motorScale === undefined && motorCount) {
    const target = mode === 'slow' ? effectiveBase * 2.8 : effectiveBase
    // "ms/字" promises the executed press-to-press interval between letters,
    // which is more than the planned motor gap: per-key-class adjustments,
    // the previous key's hold as a floor, and a Shift lead whenever a capital
    // needs Shift pressed again. Calibrate on a smooth estimate of that
    // interval. Measuring it exactly inside the iteration was tried and
    // rejected: the 300ms Shift-hold threshold switches discretely with
    // speed, so the calibrated scale stepped and total duration dropped as
    // the requested pace slowed.
    const solved = solveMotorScale((candidate) =>
      executedLetterEstimate(chars, buildPlan(chars, { ...opts, seed, _motorScale: candidate }), { ...opts, seed }),
    target, { start: pace.motorScale, tolerance: 0, maxIterations: 3 })
    return buildPlan(chars, { ...opts, seed, _motorScale: solved.scale })
  }
  return result
}

/**
 * Smooth estimate of the executed press-to-press interval between adjacent
 * Latin letters. Follows the worker's rules (a press never comes sooner than
 * the previous physical key's hold + 4ms; a key that presses Shift first waits
 * its lead), except that Shift being released between two capitals is
 * weighted by a linear ramp over a 280–320ms wait instead of planShift's hard
 * 300ms switch. [工程假设] The ramp width is chosen only to keep the estimate
 * continuous and increasing in the motor scale.
 * @returns {number|null} null when the text has no adjacent letter pair
 */
function executedLetterEstimate(chars, plan, opts) {
  const events = planShift(planKeyClasses(
    flatten(chars, plan.delays, plan.dwells, new Map(), plan.pauseKinds), opts), opts)
  const unicodeOnly = opts.inject === 'unicode'
  const capital = (ch) => /^[A-Z]$/.test(ch || '')
  let sum = 0, count = 0
  for (let i = 1; i < events.length; i++) {
    const ev = events[i], prev = events[i - 1]
    if (!isLatinLetter(ev.ch) || !isLatinLetter(prev.ch) || ev.gapBasis !== 'press') continue
    const wait = Math.max(4, ev.gap - prev.hold)
    const ramp = Math.min(1, Math.max(0, (wait - 280) / 40))
    // A capital followed by a lowercase letter always releases Shift; two
    // capitals release it only when the wait crosses the hold threshold.
    const prevLag = unicodeOnly || !capital(prev.ch) ? 0
      : (capital(ev.ch) ? ramp : 1) * (prev.shiftLag || 0)
    const prevHold = unicodeOnly ? 0 : prev.hold + prevLag
    let interval = Math.max(ev.gap, prevHold + 4)
    if (!unicodeOnly && capital(ev.ch)) {
      interval += (capital(prev.ch) ? ramp : 1) * (ev.shiftLead || 0)
    }
    sum += interval
    count++
  }
  return count ? sum / count : null
}

/**
 * The schedule plus the mistakes, and what the mistakes cost in time.
 *
 * Correcting a slip means extra keystrokes, extra holds and a pause to notice
 * it — at a 10% error rate that is a fifth of the running time, so anything
 * quoting a duration has to include it or it is quoting a fantasy.
 */
function planRun(chars, opts = {}) {
  opts = { ...opts, seed: Number.isInteger(opts.seed) ? opts.seed >>> 0 : (Math.random() * 0x100000000) >>> 0 }
  const plan = buildPlan(chars, opts)
  const baseEvents = planShift(planKeyClasses(flatten(chars, plan.delays, plan.dwells, new Map(), plan.pauseKinds), opts), opts)
  plan.totalMs = duration(baseEvents, opts.inject)
  if (!opts.typo || chars.length === 0) {
    return { ...plan, events: baseEvents, typos: new Map(), typoMs: 0, runMs: plan.totalMs }
  }

  const effectiveTypoRate = Number.isFinite(opts.typoRate)
    ? opts.typoRate
    : (plan.typist?.typoRate ?? 0.02)
  if (plan.typist) plan.typist.effectiveTypoRate = effectiveTypoRate
  const typos = planTypos(chars, {
    rate: effectiveTypoRate,
    rates: plan.errorMultipliers && Array.from(plan.errorMultipliers,
      (mul) => effectiveTypoRate * mul),
    seed: opts.seed,
    groupStart: plan.groupStart,
    groupLen: plan.groupLen,
  })
  const events = typos.size ? planShift(planKeyClasses(flatten(chars, plan.delays, plan.dwells, typos, plan.pauseKinds), opts), opts) : baseEvents
  const runMs = duration(events, opts.inject)
  return { ...plan, events, typos, typoMs: runMs - plan.totalMs, runMs }
}

/**
 * Keep a hold inside human range, and inside the gap that follows it.
 *
 * Stable mode can deliberately request intervals below ~40ms, where a strictly
 * sequential injector cannot fit a physical hold. In that mechanical mode the
 * hold is dropped rather than silently missing the requested speed. Natural
 * modes protect enough room in buildPlan, so mapped physical keys should not
 * reach that fallback.
 * @returns {number} milliseconds to hold, or 0 for no hold at all
 */
function clampDwell(ms, nextGap, floor = DWELL_MIN) {
  const lo = Math.max(DWELL_MIN, floor)
  const v = Math.max(lo, Math.min(DWELL_MAX, ms))
  if (nextGap === undefined) return v
  const room = nextGap - DWELL_GAP_MARGIN
  if (room < lo) return 0
  return Math.min(v, room)
}

/**
 * Work out the base interval that makes a given text take a wanted length of
 * time.
 *
 * There is no closed form: structural pauses scale with the base interval,
 * Chinese in-word bursts saturate, and everything is clamped at both ends. But
 * time-dependent decisions can leave small discontinuities. Probe both integer
 * neighbours and report an unresolved gap rather than claiming exact reachability.
 *
 * The seed is pinned during the search so every probe sees the same random
 * draws — otherwise the measurements wander and the search cannot converge.
 *
 * @returns {{ delay: number, totalMs: number, minMs: number, maxMs: number,
 *             clamped: 'min'|'max'|'gap'|null }}
 *          `clamped` says the wanted time was outside what this text can do.
 */
function solveBaseDelay(chars, opts = {}, targetMs, bounds = {}) {
  const floor = opts.mode === 'stable' ? 10 : NATURAL_MIN_DELAY
  const min = Math.max(Number.isFinite(bounds.min) ? Math.min(5000, bounds.min) : 10, floor)
  const max = Math.max(Number.isFinite(bounds.max) ? Math.min(5000, bounds.max) : 5000, min)
  const seed = opts.seed ?? 0x5eed
  const solveWith = () => {
    const at = (d) => planRun(chars, { ...opts, baseDelay: d, seed }).runMs
    const minMs = at(min)
    const maxMs = at(max)
    if (!(targetMs > 0) || targetMs <= minMs) return { delay: min, totalMs: minMs, minMs, maxMs, clamped: 'min' }
    if (targetMs >= maxMs) return { delay: max, totalMs: maxMs, minMs, maxMs, clamped: 'max' }

    let lo = min
    let hi = max
    for (let i = 0; i < 30 && hi - lo > 0.01; i++) {
      const mid = (lo + hi) / 2
      if (at(mid) < targetMs) lo = mid
      else hi = mid
    }

    let delay = Math.max(min, Math.min(max, Math.round(hi * 100) / 100))
    let totalMs = at(delay)
    // Pause decisions can make small local discontinuities. Preserve the
    // established random plans; inspect neighbouring integer delays explicitly.
    const center = delay
    for (let candidate = Math.max(min, center - 3); candidate <= Math.min(max, center + 3); candidate++) {
      const value = at(candidate)
      if (Math.abs(value - targetMs) < Math.abs(totalMs - targetMs)) { delay = candidate; totalMs = value }
    }
    return { delay, totalMs, minMs, maxMs, clamped: Math.abs(totalMs - targetMs) / targetMs > 0.01 ? 'gap' : null }
  }

  return solveWith()

}

/** Rough multiplier used for the pre-start time estimate in the UI. */
const MODE_ETA_FACTOR = { natural: 1.2, stable: 1.0, slow: 2.9 }

module.exports = {
  buildPlan,
  planRun,
  solveBaseDelay,
  makeProfile,
  adaptiveTypist,
  groupRngFor,
  atWordBoundary,
  bigramFactor,
  clampDwell,
  NATURAL_MIN_DELAY,
  DWELL_MIN,
  DWELL_MAX,
  createRng,
  gaussian,
  logNormal,
  isIdeograph,
  planIdeographGroups,
  MODE_ETA_FACTOR,
  HUMAN_TYPIST_TEMPLATES,
}
