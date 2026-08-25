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
const { createRng, gaussian, logNormal, uniform } = require('./model/random')
const { createTimeCourse } = require('./model/time-course')
const {
  SENTENCE_END, CLAUSE_END, WORD_BREAK,
  atWordBoundary, isIdeograph, groupRngFor, planIdeographGroups,
} = require('./model/text')
function isLatinLetter(ch) { return typeof ch === 'string' && /^[A-Za-z]$/.test(ch) }
// No longer lazy: with the shared pieces living in ./model, the planner and the
// error model no longer require each other and the cycle is gone.
const { planTypos, typoOverheadMs } = require('./typo')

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

// Eight behaviour families adapted from the eight clusters in the 136-million
// keystroke study. Their published clusters are descriptive, not eight fixed
// presets, so these remain overlapping templates: target speed narrows the
// plausible pool and the run seed chooses one nearby person. The requested
// speed never turns human layers off.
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

function templateRandom(seed) {
  let x = ((seed >>> 0) ^ 0x51ed270b) >>> 0
  x ^= x << 13; x ^= x >>> 17; x ^= x << 5
  return (x >>> 0) / 0x100000000
}

/** Pick among speed-compatible people; nearby clusters overlap on purpose. */
function chooseHumanTypist(baseDelay, seed = 0, preferredId = 'auto') {
  if (preferredId && preferredId !== 'auto') {
    const fixed = HUMAN_TYPIST_TEMPLATES.find((t) => t.id === preferredId)
    if (fixed) return fixed
  }
  const target = Math.max(NATURAL_MIN_DELAY, Number(baseDelay) || 238)
  const scored = HUMAN_TYPIST_TEMPLATES.map((t) => {
    const distance = Math.abs(Math.log(target / t.anchorMs))
    return { t, distance, score: Math.exp(-0.5 * Math.pow(distance / 0.13, 2)) * Math.sqrt(t.weight) }
  })
  let total = scored.reduce((sum, x) => sum + x.score, 0)
  if (!(total > 0)) return target < 215 ? HUMAN_TYPIST_TEMPLATES[7] : HUMAN_TYPIST_TEMPLATES[0]
  let pick = templateRandom(seed) * total
  for (const x of scored) {
    pick -= x.score
    if (pick <= 0) return x.t
  }
  return scored[scored.length - 1].t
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
function buildPlan(chars, opts) {
  const { mode = 'natural', baseDelay = 80, seed = (Math.random() * 0xffffffff) >>> 0 } = opts
  const rng = createRng(seed)
  const delays = new Int32Array(chars.length)
  const dwells = new Int32Array(chars.length)
  const errorMultipliers = new Float64Array(chars.length)
  errorMultipliers.fill(1)

  const empty = new Uint8Array(chars.length)
  if (chars.length === 0) {
    return { delays, dwells, errorMultipliers, groupStart: empty, groupLen: empty, totalMs: 0 }
  }

  // "Stable" is the deliberately mechanical mode: a fixed gap, exactly as the
  // UI describes it. None of the humanising layers apply — including the hold,
  // which stays constant rather than being sampled.
  if (mode === 'stable') {
    delays.fill(baseDelay)
    delays[0] = 0
    dwells.fill(clampDwell(Math.round(baseDelay * 0.6), baseDelay))
    return { delays, dwells, errorMultipliers, groupStart: empty, groupLen: empty, totalMs: baseDelay * (chars.length - 1) }
  }

  // The floor is what keeps 拟真 honest: past this point a person is physically
  // overlapping keystrokes, which this injector cannot do, so a faster setting
  // would produce something no hand could have made.
  const requestedBase = Math.max(NATURAL_MIN_DELAY, baseDelay)
  const selected = chooseHumanTypist(requestedBase, seed, opts.typistId)
  // Each kind of person has a different physical floor. A careful 258ms
  // typist cannot be turned into the 70ms precise typist merely by dragging a
  // common slider farther left; below their floor the requested interval is
  // clamped while all of their own rhythm characteristics remain active.
  const effectiveBase = Math.max(selected.minDelay || NATURAL_MIN_DELAY, requestedBase)
  // Locking a model fixes the kind of person, not a recording. These small
  // per-session deviations sit on top of the much richer random profile below,
  // so the same fixed model never repeats identical error or pause frequencies.
  const template = {
    ...selected,
    typoRate: Math.max(0.002, Math.min(0.12,
      selected.typoRate * (0.88 + 0.24 * templateRandom(seed ^ 0x3c6ef372)))),
    thinkSession: selected.think * (0.92 + 0.16 * templateRandom(seed ^ 0xa54ff53a)),
    pauseSession: selected.pause * (0.92 + 0.16 * templateRandom(seed ^ 0x510e527f)),
    dwell: selected.dwell + Math.round(-3 + 6 * templateRandom(seed ^ 0x9b05688c)),
  }
  const profile = makeProfile(rng, template)
  const timed = opts.timeCourse === false ? null : createTimeCourse({ seed, profile, template })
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

  const scale = effectiveBase / 80
  const meanBase = mode === 'slow' ? effectiveBase * 2.8 : effectiveBase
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
    if (template.hand === 'right') {
      factor *= key.hand === 1 ? 0.88 : 1.14
    } else if (template.hand === 'alternating') {
      factor *= prevKey.hand !== key.hand ? 0.86 : 1.10
    }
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
  const letterRng = createRng((seed ^ 0x6c8e9cf5) >>> 0)
  let latinWordPos = isLatinLetter(chars[0]) ? 0 : -1
  let letterRoll = gaussian(letterRng)

  // Reading the first line and deciding to start. A run that begins on the
  // exact millisecond it was told to is the easiest thing in the world to spot.
  delays[0] = Math.round(profile.thinkFirst * scale)
  total += delays[0]
  wallMs += delays[0]

  const firstState = timed ? timed.at(activeMs, wallMs) : null
  if (firstState) errorMultipliers[0] = firstState.errorMul

  // The first key is pressed out of a resting hand, so it is held a touch
  // longer than one in the middle of a run.
  dwells[0] = clampDwell(Math.round(logNormal(rng,
    profile.dwellMean * 1.1 * (firstState?.dwellMul || 1), profile.dwellSigma)),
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

    // Structural pauses come from what was just typed, not what's next.
    const pause = scale * profile.pauseScale * (timeState?.pauseMul || 1)
    if (insideCommit) {
      // nothing: the whole word committed in one keystroke
    } else if (prev === '\n') {
      ms += uniform(rng, 350, 900) * pause
      if (i >= 2 && chars[i - 2] === '\n') ms += uniform(rng, 700, 1800) * pause
    } else if (SENTENCE_END.has(prev)) {
      ms += uniform(rng, 280, 900) * pause
    } else if (CLAUSE_END.has(prev)) {
      ms += uniform(rng, 140, 340) * pause
    }

    // Thinking: only ever between words, never inside one, and drawn from a
    // single heavy-tailed distribution so that most stops are brief and the
    // long ones stay genuinely rare.
    const canThink = !insideCommit && (atWordBoundary(prev) || groupStart[i])
    if (canThink && rng() < Math.min(0.55, profile.thinkP * (timeState?.thinkMul || 1))) {
      const think = Math.exp(Math.log(profile.pauseMedian) + profile.pauseSigma * gaussian(rng))
      ms += Math.max(PAUSE_MIN, Math.min(PAUSE_MAX, think)) * pause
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
    delays[i] = clamped
    total += clamped
    activeMs += Math.max(MIN_DELAY, Math.min(MAX_DELAY, motorMs))
    wallMs += clamped

    // Fast stretches are typed with shorter, lighter presses; the exponent
    // keeps the hold from swinging as widely as the gaps do.
    const dwellMean = modelledKey
      ? Math.max(55, Math.min(125, profile.dwellMean + template.dwell))
      : profile.dwellMean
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

  // The grouping goes out with the schedule: a Chinese mistake happens to a
  // whole word at the moment it commits, so the typo planner needs to know
  // where the words are — and it must be the same grouping this plan used.
  return {
    delays, dwells, errorMultipliers, groupStart, groupLen, totalMs: total,
    typist: { id: template.id, name: template.name, anchorMs: template.anchorMs,
      minDelay: template.minDelay, effectiveBase,
      selection: opts.typistId && opts.typistId !== 'auto' ? 'fixed' : 'auto',
      typoRate: template.typoRate, motorStates: motor.counts,
      dynamics: timed ? { clock: 'elapsed-ms', ...timed.params } : { clock: 'legacy-chars' } },
  }
}

/**
 * The schedule plus the mistakes, and what the mistakes cost in time.
 *
 * Correcting a slip means extra keystrokes, extra holds and a pause to notice
 * it — at a 10% error rate that is a fifth of the running time, so anything
 * quoting a duration has to include it or it is quoting a fantasy.
 */
function planRun(chars, opts = {}) {
  const plan = buildPlan(chars, opts)
  if (!opts.typo || chars.length === 0) {
    return { ...plan, typos: new Map(), typoMs: 0, runMs: plan.totalMs }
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
  const typoMs = typoOverheadMs(plan.delays, plan.dwells, typos)
  return { ...plan, typos, typoMs, runMs: plan.totalMs + typoMs }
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
 * total duration never decreases as the interval grows, which is all a bisection
 * needs. Planning the real text is cheap enough (a 3000-character chapter plans
 * in about a millisecond) to just do it thirty times.
 *
 * The seed is pinned during the search so every probe sees the same random
 * draws — otherwise the measurements wander and the search cannot converge.
 *
 * @returns {{ delay: number, totalMs: number, minMs: number, maxMs: number,
 *             clamped: 'min'|'max'|null }}
 *          `clamped` says the wanted time was outside what this text can do.
 */
function solveBaseDelay(chars, opts = {}, targetMs, bounds = {}) {
  // 拟真 cannot be solved below its own floor: asking for a faster finish there
  // would hand back an interval the planner is going to ignore anyway.
  const fixedTypist = opts.typistId && opts.typistId !== 'auto'
    ? HUMAN_TYPIST_TEMPLATES.find((template) => template.id === opts.typistId)
    : null
  const floor = opts.mode === 'stable'
    ? 10
    : Math.max(NATURAL_MIN_DELAY, fixedTypist?.minDelay || NATURAL_MIN_DELAY)
  const min = Math.max(bounds.min ?? 10, floor)
  const max = Math.max(bounds.max ?? 5000, min)
  const seed = opts.seed ?? 0x5eed
  const solveWith = (runOpts) => {
    const at = (d) => planRun(chars, { ...runOpts, baseDelay: d, seed }).runMs
    const minMs = at(min)
    const maxMs = at(max)
    if (!(targetMs > 0) || targetMs <= minMs) return { delay: min, totalMs: minMs, minMs, maxMs, clamped: 'min' }
    if (targetMs >= maxMs) return { delay: max, totalMs: maxMs, minMs, maxMs, clamped: 'max' }

    let lo = min
    let hi = max
    for (let i = 0; i < 30 && hi - lo > 0.5; i++) {
      const mid = (lo + hi) / 2
      if (at(mid) < targetMs) lo = mid
      else hi = mid
    }

    const delay = Math.max(min, Math.min(max, Math.round(hi)))
    return { delay, totalMs: at(delay), minMs, maxMs, clamped: null }
  }

  const initial = solveWith(opts)
  const autoTypist = opts.mode !== 'stable' && (!opts.typistId || opts.typistId === 'auto')
  if (!autoTypist || initial.clamped || !(targetMs > 0)) return initial

  // Auto selection is deliberately speed-aware. If the bisection probes across
  // a template boundary, however, the duration can jump by tens of seconds and
  // there may be no interval that lands near the requested finish time. Pick
  // the speed-compatible person from the first pass, pin that person for this
  // run, then solve their continuous timing curve. The caller receives the ID
  // so the worker can execute the exact person whose duration was quoted.
  const resolvedTypistId = planRun(chars, {
    ...opts,
    baseDelay: initial.delay,
    seed,
  }).typist?.id
  if (!resolvedTypistId) return initial

  return {
    ...solveBaseDelay(chars, { ...opts, typistId: resolvedTypistId }, targetMs, bounds),
    typistId: resolvedTypistId,
  }
}

/** Rough multiplier used for the pre-start time estimate in the UI. */
const MODE_ETA_FACTOR = { natural: 1.2, stable: 1.0, slow: 2.9 }

module.exports = {
  buildPlan,
  planRun,
  solveBaseDelay,
  makeProfile,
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
  chooseHumanTypist,
}
