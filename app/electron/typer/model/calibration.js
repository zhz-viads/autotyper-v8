'use strict'

// Measuring a real person.
//
// The renderer records what the keyboard actually did during a calibration
// paragraph — every key down, every key up, every backspace — and this turns
// that into the same parameters a style prior would have supplied. From then on
// profile.js blends the two, weighted by how much evidence there is.
//
// Two things this deliberately does not do.
//
// It does not trust a single sitting. Someone typing a calibration passage is
// not typing normally: they are being watched, the text is unfamiliar, and the
// first line is always slower. So every update is a bounded move toward the new
// measurement rather than a replacement, and one strange session cannot undo a
// good model.
//
// It does not treat every gap as a keystroke. A person who stops to look at the
// screen leaves a two-second hole in the middle of the sample, and averaging
// that in would report their motor speed as half what it is. Gaps are split
// into motor intervals and pauses first, and the split is measured, not assumed.

const { clamp } = require('./traits')

// A gap longer than this multiple of the median is somebody thinking, not
// somebody moving a finger. Chosen from the shape of real interval
// distributions: motor intervals are log-normal and sit within a factor of two
// or so of the median, while pauses are an order of magnitude out.
const PAUSE_THRESHOLD = 2.5

// Minimum sample before a field is worth reporting at all.
const MIN_SAMPLES = { motor: 40, dwell: 25, pause: 6, correction: 3 }
const MAX_EVENTS = 10000
const MAX_COUNT = 1e9

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length
const median = (a) => {
  if (!a.length) return 0
  const s = [...a].sort((x, y) => x - y)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

function logSd(values) {
  if (values.length < 2) return 0
  const logs = values.map(Math.log)
  const m = mean(logs)
  return Math.sqrt(logs.reduce((s, x) => s + (x - m) ** 2, 0) / (logs.length - 1))
}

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

const PUNCTUATION = new Set([',', '.', '!', '?', ';', ':'])
const isLetter = (ch) => typeof ch === 'string' && /^[A-Za-z]$/.test(ch)
const isUpper = (ch) => isLetter(ch) && ch === ch.toUpperCase()
const isBackEvent = (e) => e.backspace || e.ch === 'Backspace' || e.key === 'Backspace'

/** Down-to-down gaps worth timing, in order. */
function gapsOf(events) {
  const gaps = []
  for (let i = 1; i < events.length; i++) {
    const g = events[i].down - events[i - 1].down
    if (g >= 1 && g < 60000) gaps.push(g)
  }
  return gaps
}

/**
 * What a slip looked like, from the key that went wrong and the one after it.
 * The kinds are typo.js's: an extra key with the right one right behind it is
 * two keys pressed together (an insertion); the next letter first is a
 * transposition; the previous one again is a bounce.
 */
function slipKind(ref, pos, key, next) {
  const expected = ref[pos]
  if (key.toLowerCase() === expected.toLowerCase()) return 'case'
  if (next === null) return key === ref[pos - 1] ? 'double' : 'substitution'
  if (key === ref[pos + 1] && next === expected) return 'transpose'
  if (next === expected) return 'insertion'
  if (key === ref[pos + 1]) return 'omission'
  if (key === ref[pos - 1]) return 'double'
  return 'substitution'
}

/**
 * Replay the sitting against the passage it was typed from.
 *
 * The class labels alone say a mistake happened; the passage says which key
 * was meant when it did. Only positions reached with everything before them
 * still correct are counted, because once the box is wrong every following
 * key is off by the same slip and would blame keys that were hit perfectly.
 *
 * Counts, not rates, are kept, so later sittings add evidence rather than
 * averaging two small fractions.
 *
 * The replay only appends and deletes at the end, as the training box allows.
 * A sitting it cannot explain — the text it rebuilds is not the passage, a
 * backspace with nothing to delete, a key that is not one character — was
 * edited some other way, and every count from it would be blamed on the wrong
 * keys, so it comes back `null`.
 *
 * Besides which letters are missed, it keeps which letter pairs (`pairStats`),
 * what the wrong key was (`confusions`, "lk" = meant l, hit k), what kind of
 * slip it was (`slipKinds`), how often Shift is still down for the second
 * letter of a capitalised word (`shiftCarry`), how often correct letters are
 * deleted and typed again (`restarts`) and how often the hand stops inside a
 * word (`midWordStop`).
 *
 * @returns {{ habits: object, corrections: number } | null}
 */
function replayHabits(events, reference) {
  const ref = [...reference]
  const typed = []
  let firstWrong = -1
  let backRun = false
  const keyStats = {}, pairStats = {}, confusions = {}, slipKinds = {}
  let punctTries = 0, punctSpace = 0
  let capTries = 0, capCarry = 0
  let otherRetypes = 0
  const capPositions = new Set(), wordPositions = new Set(), restartPositions = new Set()
  const wordLength = (pos) => {
    if (pos < 2 || isLetter(ref[pos - 1])) return 0
    let n = 0
    while (isLetter(ref[pos + n]) && n < 12) n++
    return n >= 3 ? n : 0
  }
  const restartLengths = []
  let restartRun = 0
  let runRestart = false
  const finishBackRun = () => {
    if (!restartRun) return
    const pos = typed.length
    const length = wordLength(pos)
    if (length && restartRun < length && wordPositions.has(pos)) {
      if (!restartPositions.has(pos)) {
        restartPositions.add(pos)
        restartLengths.push(restartRun)
      }
    } else otherRetypes++
    restartRun = 0
  }
  let midTries = 0, midStops = 0
  const midPauses = []
  const lags = []
  const cut = median(gapsOf(events)) * PAUSE_THRESHOLD
  // A slip waits for the key after it before its kind is known.
  let pending = null
  const settle = (next) => {
    if (!pending) return
    const kind = slipKind(ref, pending.pos, pending.key, next)
    slipKinds[kind] = (slipKinds[kind] || 0) + 1
    const meant = ref[pending.pos]
    if (kind === 'substitution' && isLetter(meant) && isLetter(pending.key)) {
      const pair = meant.toLowerCase() + pending.key.toLowerCase()
      confusions[pair] = (confusions[pair] || 0) + 1
    }
    pending = null
  }
  // Backspace runs that undid an actual slip. Deleting a correct letter and
  // typing it again is hesitation, not a mistake the planner should repeat.
  let corrections = 0
  let prev = null
  for (const e of events) {
    if (isBackEvent(e)) {
      if (!typed.length) return null
      settle(null)
      if (!backRun) {
        runRestart = firstWrong < 0
        restartRun = 0
        // How many keys went down after the slip before the hand came back.
        if (!runRestart) {
          corrections++
          lags.push(typed.length - 1 - firstWrong)
        }
      }
      if (runRestart) restartRun++
      backRun = true
      typed.pop()
      if (firstWrong >= typed.length) firstWrong = -1
      prev = e
      continue
    }
    if (backRun) finishBackRun()
    const wasBack = backRun
    backRun = false
    const key = e.key === 'Enter' ? '\n' : e.key
    if (typeof key !== 'string' || [...key].length !== 1) return null
    settle(key)
    const pos = typed.length
    const expected = ref[pos]
    if (firstWrong < 0 && expected !== undefined) {
      if (isLetter(expected)) {
        const k = expected.toLowerCase()
        const stat = keyStats[k] || (keyStats[k] = [0, 0])
        stat[0]++
        // Wrong letter, not wrong case: Shift timing is a different habit.
        const missed = key.toLowerCase() !== k
        if (missed) stat[1]++
        if (isLetter(ref[pos - 1])) {
          const pair = ref[pos - 1].toLowerCase() + k
          const pairStat = pairStats[pair] || (pairStats[pair] = [0, 0])
          pairStat[0]++
          if (missed) pairStat[1]++
          // A stop between two letters of one word, timed only on a clean run.
          if (prev && !wasBack && Number.isFinite(prev.down)) {
            const gap = e.down - prev.down
            if (gap >= 1 && gap < 30000) {
              midTries++
              if (gap > cut) { midStops++; midPauses.push(gap) }
            }
          }
        } else {
          if (wordLength(pos)) wordPositions.add(pos)
        }
        // "On" coming out as "ON": Shift released one letter late.
        if (pos >= 3 && !isUpper(expected) && isUpper(ref[pos - 1]) && !isLetter(ref[pos - 2]) && !capPositions.has(pos)) {
          capPositions.add(pos)
          capTries++
          if (key === expected.toUpperCase()) capCarry++
        }
      }
      // Reaching for the space bar where the word ends in punctuation.
      if (PUNCTUATION.has(expected) && isLetter(ref[pos - 1])) {
        punctTries++
        if (key === ' ') punctSpace++
      }
      if (key !== expected) pending = { pos, key }
    }
    typed.push(key)
    if (firstWrong < 0 && key !== expected) firstWrong = pos
    prev = e
  }
  settle(null)
  if (backRun) finishBackRun()
  if (typed.join('') !== reference) return null
  const out = {}
  if (Object.keys(keyStats).length) out.keyStats = keyStats
  if (Object.keys(pairStats).length) out.pairStats = pairStats
  if (Object.keys(confusions).length) out.confusions = confusions
  if (Object.keys(slipKinds).length) out.slipKinds = slipKinds
  if (punctTries >= MIN_SAMPLES.pause) out.punctSpace = [punctTries, punctSpace]
  if (capTries) out.shiftCarry = [capTries, capCarry]
  if (wordPositions.size) out.restarts = [wordPositions.size, restartPositions.size]
  out.otherRetypes = otherRetypes
  if (restartLengths.length) out.restartLength = clamp(mean(restartLengths), 1, 6)
  if (midTries) out.midWordStop = [midTries, midStops]
  if (midPauses.length >= MIN_SAMPLES.correction) out.midWordPause = median(midPauses)
  if (lags.length >= MIN_SAMPLES.correction) out.detectionLag = clamp(mean(lags), 0, 6)
  return { habits: out, corrections }
}

/** Sum [tries, hits] count pairs, per key for keyStats. */
function addCounts(a, b) {
  if (!Array.isArray(a)) a = [0, 0]
  const tries = a[0] + b[0], hits = a[1] + b[1]
  if (!tries) return [0, 0]
  const scale = Math.min(1, MAX_COUNT / tries)
  return [Math.round(tries * scale), Math.min(MAX_COUNT, Math.round(hits * scale))]
}
function addPairMaps(a, b) {
  const out = { ...(a && typeof a === 'object' ? a : {}) }
  for (const [k, pair] of Object.entries(b)) out[k] = addCounts(out[k], pair)
  return out
}
function addNumberMaps(a, b) {
  const out = { ...(a && typeof a === 'object' ? a : {}) }
  for (const [k, n] of Object.entries(b)) out[k] = Math.min(MAX_COUNT, (Number.isFinite(out[k]) ? out[k] : 0) + n)
  return out
}
const COUNT_FIELDS = {
  otherRetypes: (a, b) => Math.min(MAX_COUNT, (a || 0) + b),
  punctSpace: addCounts,
  shiftCarry: addCounts,
  restarts: addCounts,
  midWordStop: addCounts,
  keyStats: addPairMaps,
  pairStats: addPairMaps,
  confusions: addNumberMaps,
  slipKinds: addNumberMaps,
}

/**
 * Turn one calibration sitting into measured parameters.
 *
 * @param {object} sample
 * @param {Array<{ch: string, down: number, up: number, backspace?: boolean}>} sample.events
 *        one entry per physical keystroke, in order, timestamps in ms
 * @param {number} [sample.outputChars]  number of characters in the completed exercise
 * @param {string} [sample.reference]   the passage itself; with each event's
 *        `key` (the character produced, or 'Backspace') it lets the sitting be
 *        replayed to see which keys were missed. When given, the replay must
 *        rebuild exactly this text or the sitting is rejected.
 * @returns {{ ok: boolean, reason?: string, profile?: object, quality: object }}
 */
function measure(sample = {}) {
  if (!sample || typeof sample !== 'object') sample = {}
  const events = Array.isArray(sample.events) ? sample.events : []
  if (events.length > MAX_EVENTS) {
    return { ok: false, reason: '这轮样本太长，请分段练习', quality: { keys: events.length } }
  }
  // A line break is one class however the recorder spelled it.
  const usable = events.filter((e) => e && Number.isFinite(e.down) && e.down >= 0)
    .map((e) => e.ch === 'Enter' ? { ...e, ch: '\n' } : e)

  // A sitting that names its passage has to be explained by it. Older samples
  // without one are timing only, and keep the timing-only path below.
  let replayed = null
  if (sample.reference !== undefined) {
    const reference = sample.reference
    const length = typeof reference === 'string' ? [...reference].length : 0
    if (length < 2 || length > MAX_EVENTS ||
        (sample.outputChars !== undefined && sample.outputChars !== length)) {
      return { ok: false, reason: '训练原文无效，请重新练习', quality: { keys: usable.length } }
    }
    replayed = replayHabits(usable, reference)
    if (!replayed) {
      return { ok: false, reason: '击键记录和成稿对不上（可能用鼠标改过文字），请重打这一段', quality: { keys: usable.length } }
    }
  }

  if (usable.length <= MIN_SAMPLES.motor) {
    return {
      ok: false,
      reason: `样本太少（${usable.length} 键），至少需要 ${MIN_SAMPLES.motor + 1} 键`,
      quality: { keys: usable.length },
    }
  }

  // ── Intervals ─────────────────────────────────────────────────────────────
  const gaps = []
  for (let i = 1; i < usable.length; i++) {
    const g = usable[i].down - usable[i - 1].down
    if (g < 0) {
      return { ok: false, reason: '击键记录顺序无效，请重新练习', quality: { keys: usable.length } }
    }
    if (g >= 1 && g < 60000) gaps.push(g)
  }
  if (gaps.length < MIN_SAMPLES.motor) {
    return { ok: false, reason: '有效击键间隔太少', quality: { keys: usable.length } }
  }

  const cut = median(gaps) * PAUSE_THRESHOLD
  const motor = gaps.filter((g) => g <= cut)
  const pauses = gaps.filter((g) => g > cut)
  if (motor.length < MIN_SAMPLES.motor) {
    return { ok: false, reason: '连续输入的部分太少，请一次多打一些', quality: { keys: usable.length } }
  }

  const profile = {
    habitVersion: 2,
    keys: usable.length,
    motorMean: mean(motor),
    // The model's sigma is the standard deviation of log intervals; localVariance
    // is its square. Measured here the same way round, so the two definitions
    // cannot drift apart.
    localVariance: logSd(motor) ** 2,
    paceAutocorrelation: clamp(autocorr1(motor.map(Math.log)), 0.5, 0.985),
  }

  // ── Holds ─────────────────────────────────────────────────────────────────
  const holds = usable
    .filter((e) => Number.isFinite(e.up) && e.up > e.down)
    .map((e) => e.up - e.down)
    .filter((h) => h > 5 && h < 600)
  if (holds.length >= MIN_SAMPLES.dwell) {
    profile.dwellMean = mean(holds)
    profile.dwellSigma = clamp(logSd(holds), 0.1, 0.6)
  }

  // ── Pauses ────────────────────────────────────────────────────────────────
  // Which punctuation a pause follows says more than the pause length alone:
  // stopping after a full stop is planning the next sentence, stopping after a
  // comma is only catching up.
  const after = { comma: [], period: [], space: [] }
  for (let i = 1; i < usable.length; i++) {
    const prev = usable[i - 1].ch
    const g = usable[i].down - usable[i - 1].down
    if (!(g > 0) || g > 30000) continue
    if (prev === ' ') after.space.push(g)
    else if (prev === ',' || prev === '，' || prev === ';' || prev === '；') after.comma.push(g)
    else if (prev === '.' || prev === '。' || prev === '!' || prev === '?' || prev === '！' || prev === '？') after.period.push(g)
  }
  if (after.comma.length >= MIN_SAMPLES.pause) profile.commaPause = median(after.comma)
  if (after.period.length >= MIN_SAMPLES.pause) profile.periodPause = median(after.period)
  profile.thinkingRate = pauses.length / gaps.length
  if (pauses.length) profile.pauseMedian = median(pauses)
  if (after.space.length >= MIN_SAMPLES.pause) {
    profile.boundaryThinkingRate = after.space.filter((gap) => gap > cut).length / after.space.length
    // Reaching for the first key of the next word, as a share of the usual gap.
    profile.wordStartReach = median(after.space) / median(gaps)
  }

  // ── Mistakes ──────────────────────────────────────────────────────────────
  // A backspace is the only visible evidence that something went wrong, and a
  // run of them is one mistake, not five. Counting the runs rather than the
  // keys is what keeps a single bad word from reading as a 5% error rate.
  let runs = 0
  let backspaces = 0
  const latencies = []
  let sinceRun = 0
  for (let i = 0; i < usable.length; i++) {
    const isBack = usable[i].backspace || usable[i].ch === 'Backspace' || usable[i].ch === '\b'
    if (isBack) {
      backspaces++
      if (i === 0 || !(usable[i - 1].backspace || usable[i - 1].ch === 'Backspace' || usable[i - 1].ch === '\b')) {
        runs++
        // How many keys went by between the slip and noticing it. The run
        // length is how far back they had to go, which is the same number.
        latencies.push(sinceRun)
      }
      sinceRun = 0
    } else {
      sinceRun++
    }
  }
  const outputKeys = usable.length - backspaces
  // With the passage, only runs that undid a real slip; without it, every run.
  if (replayed) runs = replayed.corrections
  profile.typoRate = clamp(runs / Math.max(1, outputKeys), 0, 0.25)
  if (sample.outputChars !== undefined) {
    const count = sample.outputChars
    if (!Number.isSafeInteger(count) || count < 2 || count > outputKeys) {
      return { ok: false, reason: '成稿字数与击键记录不符，请重新练习', quality: { keys: usable.length } }
    }
    // There are N - 1 intervals between the first and last of N characters.
    // Corrections and pauses still take time in the completed exercise.
    profile.averageMsPerChar = (usable.at(-1).down - usable[0].down) / (count - 1)
  }
  if (latencies.length >= MIN_SAMPLES.correction) {
    // Distance back is one key for the slip itself plus whatever followed it.
    profile.correctionLatency = clamp(median(latencies) - 1, 0, 8)
  }

  // ── Line breaks ───────────────────────────────────────────────────────────
  // Finishing a line and starting the next are two different stops: the first
  // is deciding the line is done, the second is reading what comes next.
  const enterLead = [], enterFollow = []
  for (let i = 1; i < usable.length; i++) {
    const g = usable[i].down - usable[i - 1].down
    if (!(g > 0) || g > 30000) continue
    if (usable[i].ch === '\n') enterLead.push(g)
    if (usable[i - 1].ch === '\n') enterFollow.push(g)
  }
  if (enterLead.length >= MIN_SAMPLES.pause) profile.enterLead = median(enterLead)
  if (enterFollow.length >= MIN_SAMPLES.pause) profile.enterPause = median(enterFollow)

  // ── Which keys, and how ───────────────────────────────────────────────────
  if (replayed) Object.assign(profile, replayed.habits)

  // ── Warm-up ───────────────────────────────────────────────────────────────
  // Only claimable with enough text that "the start" and "the middle" are
  // different things; a 200-key sample cannot see it.
  if (motor.length >= 300) {
    const head = median(motor.slice(0, 30))
    const body = median(motor.slice(Math.floor(motor.length / 3)))
    if (body > 0) profile.warmupSlowdown = clamp(head / body - 1, 0, 0.7)
  }

  return {
    ok: true,
    profile,
    quality: {
      keys: usable.length,
      transitions: motor.length,
      pauses: pauses.length,
      corrections: runs,
      // Fields the sample was too small to support, so the UI can say which
      // parts of the model are still coming from the style prior.
      missing: ['dwellMean', 'commaPause', 'periodPause', 'correctionLatency', 'warmupSlowdown']
        .filter((k) => profile[k] === undefined),
    },
  }
}

// How far a single sitting is allowed to move an established value. Without
// this, one session typed on a laptop in a moving car rewrites the model.
const MAX_MOVE = 0.35

/**
 * Fold a new measurement into the stored profile.
 *
 * The weight given to the new sample is its share of the total evidence, so
 * the first session counts for everything and the tenth barely moves anything —
 * and each field is clamped so no single sitting can move a value by more than
 * a third even if the arithmetic says it should.
 *
 * @param {object|null} stored   existing PersonalProfile, or null
 * @param {object} measured     `profile` from measure()
 * @returns {object} the merged PersonalProfile
 */
function merge(stored, measured) {
  const addedKeys = Math.min(MAX_COUNT, measured.keys || 0)
  if (!stored || !stored.keys) {
    return { ...measured, keys: addedKeys, sessions: 1, updated: Date.now() }
  }

  const w = clamp(addedKeys / (stored.keys + addedKeys), 0, 1)
  const out = { ...stored }

  for (const [name, value] of Object.entries(measured)) {
    if (name === 'habitVersion') { out[name] = value; continue }
    if (COUNT_FIELDS[name]) { out[name] = COUNT_FIELDS[name](stored[name], value); continue }
    if (name === 'keys' || !Number.isFinite(value)) continue
    const prev = stored[name]
    if (!Number.isFinite(prev)) { out[name] = value; continue }
    const blended = prev * (1 - w) + value * w
    out[name] = prev <= 0 ? blended : clamp(blended, prev * (1 - MAX_MOVE), prev * (1 + MAX_MOVE))
  }

  out.keys = Math.min(MAX_COUNT, stored.keys + addedKeys)
  out.sessions = Math.min(MAX_COUNT, (stored.sessions || 1) + 1)
  out.updated = Date.now()
  return out
}

module.exports = { measure, merge, PAUSE_THRESHOLD, MIN_SAMPLES, MAX_MOVE, SLIP_KINDS: ['substitution', 'insertion', 'transpose', 'double', 'omission', 'case'] }
