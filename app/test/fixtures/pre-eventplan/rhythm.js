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

const { digraphFactor, keyForChar } = require('./keyboard-map')

const MIN_DELAY = 8
const MAX_DELAY = 30000

// Floor for the human-simulation modes. 70ms per character is about 170 words a
// minute — already at the very top of what a person sustains, and below it the
// model stops being able to hold keys down for a plausible length of time. Ask
// for less and 拟真 quietly stops being 拟真, so it is refused rather than faked;
// 稳定 mode has no floor because it never claimed to be a person.
const NATURAL_MIN_DELAY = 70

// How long a finger rests on the key. Real keystrokes hold for roughly 60–120ms
// and the hold shortens as the typist speeds up; sending down and up together
// produces a 0ms hold, which is the single most obvious tell in the event
// stream. Only the scancode path can express this — Unicode injection has no
// physical key to hold.
const DWELL_MEAN = 85
const DWELL_SIGMA = 0.28
const DWELL_MIN = 28
const DWELL_MAX = 190
// A held key must not eat into the gap before the next one, or the whole
// schedule slows down; this is the margin left for the release itself.
const DWELL_GAP_MARGIN = 6

// Burstiness: an AR(1) walk. phi near 1 makes the speed drift over many
// characters instead of jittering per keystroke; the innovation scale is chosen
// so the stationary standard deviation is ~1.
const BURST_PHI = 0.92
const BURST_INNOVATION = Math.sqrt(1 - BURST_PHI * BURST_PHI)
const BURST_STRENGTH = 0.22 // exp(0.22) ≈ ±25% at one sigma

// Getting up to speed. The first few dozen characters of a session are typed
// noticeably slower than the same text in the middle of a run — the hands are
// still finding the keys.
const WARMUP_CHARS = 40
const WARMUP_PEAK = 1.35

// Slowing down. Over a long document a typist loses speed; it saturates rather
// than growing without bound, so a short note is unaffected and a 5000-character
// chapter ends around 16% slower than it started.
const FATIGUE_MAX = 0.18
const FATIGUE_SCALE = 2500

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

// Letter pairs frequent enough to be executed as one motor program instead of
// two separate key presses. Measurably faster than key geometry alone predicts,
// which is why a distance model without them still reads as mechanical.
const FAST_BIGRAMS = new Set([
  'th', 'he', 'in', 'er', 'an', 're', 'on', 'at', 'en', 'nd', 'ti', 'es', 'or',
  'te', 'of', 'ed', 'is', 'it', 'al', 'ar', 'st', 'to', 'nt', 'ng', 'se', 'ha',
  'as', 'ou', 'io', 'le', 've', 'co', 'me', 'de', 'hi', 'ri', 'ro', 'ic', 'ne',
  'ea', 'ra', 'ce', 'li', 'ch', 'll', 'be', 'ma', 'si', 'om', 'ur', 'ca', 'el',
  'ta', 'la', 'ns', 'di', 'fo', 'ho', 'pe', 'ec', 'pr', 'no', 'ct', 'us', 'ac',
  'ot', 'il', 'tr', 'ly', 'nc', 'et', 'ut', 'ss', 'so', 'rs', 'un', 'lo', 'wa',
])
const BIGRAM_SPEEDUP = 0.82

const SENTENCE_END = new Set(['.', '!', '?', '。', '！', '？', '…', '؟'])
const CLAUSE_END = new Set([',', ';', ':', '，', '、', '；', '：', '—', ')', '）', '"', '"'])
const WORD_BREAK = new Set([' ', '\n', '\t'])

/**
 * True when the next character starts a new word.
 *
 * Thinking happens between words, never inside one. Nobody types "bro", stops
 * for three seconds, then types "wn" — once a word is under way the hand
 * finishes it. Every pause longer than a keystroke has to be gated on this.
 */
function atWordBoundary(prevCh) {
  return WORD_BREAK.has(prevCh) || SENTENCE_END.has(prevCh) || CLAUSE_END.has(prevCh)
}

/** Deterministic PRNG so plans are reproducible for tests. */
function createRng(seed) {
  let a = (seed >>> 0) || 0x9e3779b9
  return function rng() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function gaussian(rng) {
  // Box-Muller; u must be non-zero.
  let u = 0
  while (u === 0) u = rng()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng())
}

/** Log-normal sample with the given arithmetic mean. */
function logNormal(rng, mean, sigma) {
  const mu = Math.log(mean) - (sigma * sigma) / 2
  return Math.exp(mu + sigma * gaussian(rng))
}

function uniform(rng, lo, hi) {
  return lo + rng() * (hi - lo)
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
function makeProfile(rng) {
  return {
    // Getting going and wearing out.
    warmupChars: Math.round(uniform(rng, 22, 65)),
    warmupPeak: uniform(rng, 1.18, 1.55),
    fatigueMax: uniform(rng, 0.08, 0.28),
    fatigueScale: uniform(rng, 1700, 3800),

    // Spread and burstiness. phi near 1 means long slow waves of speed.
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
  }
}

/**
 * Speed-up for a letter pair typed as one learned movement rather than two
 * separate presses. Independent of key geometry: `th` is fast because it is
 * common, not because of where the keys sit.
 */
function bigramFactor(prev, ch, speedup = BIGRAM_SPEEDUP) {
  return FAST_BIGRAMS.has((prev + ch).toLowerCase()) ? speedup : 1
}

/** Stream used for word grouping, independent of the rest of the schedule. */
function groupRngFor(seed) {
  return createRng((seed ^ 0x2f6a88b5) >>> 0)
}

/** CJK ideographs — the characters an IME commits in batches. */
function isIdeograph(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ffff)
  )
}

/**
 * Split runs of ideographs into 2–4 character "words", the unit an IME commits.
 * Returns arrays parallel to `chars`: which group each index starts, and how
 * long that group is.
 */
function planIdeographGroups(chars, rng) {
  const groupStart = new Uint8Array(chars.length)
  const groupLen = new Uint8Array(chars.length)

  let i = 0
  while (i < chars.length) {
    if (!isIdeograph(chars[i].codePointAt(0))) { i++; continue }

    let runEnd = i
    while (runEnd < chars.length && isIdeograph(chars[runEnd].codePointAt(0))) runEnd++

    let p = i
    while (p < runEnd) {
      const remaining = runEnd - p
      // Prefer 2, then 3, then 4 — matching real Chinese word lengths — and
      // never leave a 1-character tail hanging off a longer run.
      let len
      if (remaining <= 4) {
        len = remaining
      } else {
        const r = rng()
        len = r < 0.55 ? 2 : r < 0.85 ? 3 : 4
        if (remaining - len === 1) len += 1
      }
      groupStart[p] = 1
      groupLen[p] = len
      p += len
    }
    i = runEnd
  }
  return { groupStart, groupLen }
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

  const empty = new Uint8Array(chars.length)
  if (chars.length === 0) {
    return { delays, dwells, groupStart: empty, groupLen: empty, totalMs: 0 }
  }

  // "Stable" is the deliberately mechanical mode: a fixed gap, exactly as the
  // UI describes it. None of the humanising layers apply — including the hold,
  // which stays constant rather than being sampled.
  if (mode === 'stable') {
    delays.fill(baseDelay)
    delays[0] = 0
    dwells.fill(clampDwell(Math.round(baseDelay * 0.6), baseDelay))
    return { delays, dwells, groupStart: empty, groupLen: empty, totalMs: baseDelay * (chars.length - 1) }
  }

  // The floor is what keeps 拟真 honest: past this point a person is physically
  // overlapping keystrokes, which this injector cannot do, so a faster setting
  // would produce something no hand could have made.
  const effectiveBase = Math.max(NATURAL_MIN_DELAY, baseDelay)
  const profile = makeProfile(rng)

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

  let burst = 0
  let total = 0

  // Reading the first line and deciding to start. A run that begins on the
  // exact millisecond it was told to is the easiest thing in the world to spot.
  delays[0] = Math.round(profile.thinkFirst * scale)
  total += delays[0]

  // The first key is pressed out of a resting hand, so it is held a touch
  // longer than one in the middle of a run.
  dwells[0] = clampDwell(Math.round(logNormal(rng, profile.dwellMean * 1.1, profile.dwellSigma)),
    undefined, profile.dwellFloor)

  for (let i = 1; i < chars.length; i++) {
    const ch = chars[i]
    const prev = chars[i - 1]
    const cp = ch.codePointAt(0)

    burst = profile.burstPhi * burst + Math.sqrt(1 - profile.burstPhi * profile.burstPhi) * gaussian(rng)
    const burstFactor = Math.exp(profile.burstStrength * burst)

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
      ms = logNormal(rng, meanBase, sigma)
      // How much geometry costs varies by person: a trained touch typist pays
      // more for a same-finger pair than someone hunting with two fingers.
      ms *= 1 + (digraphFactor(prev, ch) - 1) * profile.digraphStrength
      ms *= bigramFactor(prev, ch, profile.bigramSpeedup)
      const startsWord = WORD_BREAK.has(prev) || SENTENCE_END.has(prev) || CLAUSE_END.has(prev)
      ms *= startsWord ? profile.wordStartFactor : profile.wordInnerFactor
      ms *= burstFactor
      // Characters with no modelled key (rare symbols) are a touch slower —
      // a human hunts for them.
      if (!keyForChar(ch) && ch !== '\n' && ch !== '\t') ms *= profile.oddCharFactor
    }

    // Warming up and wearing out. Both act on the keystroke itself rather than
    // on the pauses around it — thinking time does not speed up once the hands
    // are warm.
    if (i < profile.warmupChars) ms *= 1 + (profile.warmupPeak - 1) * (1 - i / profile.warmupChars)
    ms *= 1 + profile.fatigueMax * (1 - Math.exp(-i / profile.fatigueScale))

    // Characters that arrive inside one IME commit appear on screen together.
    // Nothing can happen *between* them — no punctuation pause, no hesitation,
    // no getting up for coffee — because by then they have already landed.
    const insideCommit = isIdeograph(cp) && !groupStart[i]

    // Structural pauses come from what was just typed, not what's next.
    const pause = scale * profile.pauseScale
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
    if (canThink && rng() < profile.thinkP) {
      const think = Math.exp(Math.log(profile.pauseMedian) + profile.pauseSigma * gaussian(rng))
      ms += Math.max(PAUSE_MIN, Math.min(PAUSE_MAX, think)) * pause
    }

    const clamped = Math.max(MIN_DELAY, Math.min(MAX_DELAY, Math.round(ms)))
    delays[i] = clamped
    total += clamped

    // Fast stretches are typed with shorter, lighter presses; the exponent
    // keeps the hold from swinging as widely as the gaps do.
    dwells[i] = clampDwell(
      Math.round(logNormal(rng, profile.dwellMean, profile.dwellSigma) / Math.pow(burstFactor, 0.4)),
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
  return { delays, dwells, groupStart, groupLen, totalMs: total }
}

/**
 * The schedule plus the mistakes, and what the mistakes cost in time.
 *
 * Correcting a slip means extra keystrokes, extra holds and a pause to notice
 * it — at a 10% error rate that is a fifth of the running time, so anything
 * quoting a duration has to include it or it is quoting a fantasy.
 *
 * `typo.js` needs `createRng` from here, so it is required lazily: by the time
 * this runs the module is fully initialised and the cycle is harmless.
 */
function planRun(chars, opts = {}) {
  const plan = buildPlan(chars, opts)
  if (!opts.typo || chars.length === 0) {
    return { ...plan, typos: new Map(), typoMs: 0, runMs: plan.totalMs }
  }

  const { planTypos, typoOverheadMs } = require('./typo')
  const typos = planTypos(chars, {
    rate: opts.typoRate,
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
 * Below ~40ms per character a real typist is overlapping keys — the next one
 * goes down before the last comes up — which a strictly sequential injector
 * cannot reproduce. Rather than stretch the gap (and quietly miss the speed the
 * user asked for), the hold is dropped and that keystroke goes out as a single
 * batch, exactly as before.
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
  const floor = opts.mode === 'stable' ? 10 : NATURAL_MIN_DELAY
  const min = Math.max(bounds.min ?? 10, floor)
  const max = Math.max(bounds.max ?? 5000, min)
  const seed = opts.seed ?? 0x5eed
  const at = (d) => planRun(chars, { ...opts, baseDelay: d, seed }).runMs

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
}
