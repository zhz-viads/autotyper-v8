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

/**
 * Turn one calibration sitting into measured parameters.
 *
 * @param {object} sample
 * @param {Array<{ch: string, down: number, up: number, backspace?: boolean}>} sample.events
 *        one entry per physical keystroke, in order, timestamps in ms
 * @param {string} [sample.reference]  the text the user was asked to type
 * @param {string} [sample.typed]      what they ended up with
 * @returns {{ ok: boolean, reason?: string, profile?: object, quality: object }}
 */
function measure(sample = {}) {
  if (!sample || typeof sample !== 'object') sample = {}
  const events = Array.isArray(sample.events) ? sample.events : []
  const usable = events.filter((e) => e && Number.isFinite(e.down))

  if (usable.length < MIN_SAMPLES.motor) {
    return {
      ok: false,
      reason: `样本太少（${usable.length} 键），至少需要 ${MIN_SAMPLES.motor} 键`,
      quality: { keys: usable.length },
    }
  }

  // ── Intervals ─────────────────────────────────────────────────────────────
  const gaps = []
  for (let i = 1; i < usable.length; i++) {
    const g = usable[i].down - usable[i - 1].down
    if (g > 0 && g < 60000) gaps.push(g)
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
  const after = { comma: [], period: [] }
  for (let i = 1; i < usable.length; i++) {
    const prev = usable[i - 1].ch
    const g = usable[i].down - usable[i - 1].down
    if (!(g > 0) || g > 30000) continue
    if (prev === ',' || prev === '，' || prev === ';' || prev === '；') after.comma.push(g)
    else if (prev === '.' || prev === '。' || prev === '!' || prev === '?' || prev === '！' || prev === '？') after.period.push(g)
  }
  if (after.comma.length >= MIN_SAMPLES.pause) profile.commaPause = median(after.comma)
  if (after.period.length >= MIN_SAMPLES.pause) profile.periodPause = median(after.period)
  if (gaps.length) profile.thinkingRate = pauses.length / gaps.length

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
  profile.typoRate = clamp(runs / Math.max(1, usable.length - backspaces), 0, 0.25)
  if (latencies.length >= MIN_SAMPLES.correction) {
    // Distance back is one key for the slip itself plus whatever followed it.
    profile.correctionLatency = clamp(median(latencies) - 1, 0, 8)
  }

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
  const addedKeys = measured.keys || 0
  if (!stored || !stored.keys) {
    return { ...measured, keys: addedKeys, sessions: 1, updated: Date.now() }
  }

  const w = clamp(addedKeys / (stored.keys + addedKeys), 0, 1)
  const out = { ...stored }

  for (const [name, value] of Object.entries(measured)) {
    if (name === 'keys' || !Number.isFinite(value)) continue
    const prev = stored[name]
    if (!Number.isFinite(prev)) { out[name] = value; continue }
    const blended = prev * (1 - w) + value * w
    out[name] = prev <= 0 ? blended : clamp(blended, prev * (1 - MAX_MOVE), prev * (1 + MAX_MOVE))
  }

  out.keys = stored.keys + addedKeys
  out.sessions = (stored.sessions || 1) + 1
  out.updated = Date.now()
  return out
}

module.exports = { measure, merge, PAUSE_THRESHOLD, MIN_SAMPLES, MAX_MOVE }
