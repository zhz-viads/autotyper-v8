'use strict'

// Checking the personal model against the person.
//
// A trained profile is a set of measurements; the planner turns it back into
// keystrokes. Whether the two meet is an empirical question, so it is asked
// empirically: plan the training passages with the profile, record the plan
// the way the training box records a person, and measure that record with the
// same function the person was measured with. Whatever comes back different
// is the model not yet being them.
//
// The same loop answers "what is my speed?". The delay setting asks the
// planner for a mean letter-to-letter interval, but calibration reports the
// mean of gaps short enough not to count as pauses — and for an uneven typist
// that trimmed mean sits well below the untrimmed one. Solving for the setting
// whose measured result is the person's measured speed puts "用我的速度" where
// the person actually is.

const { planEvents } = require('./planner')
const { measure } = require('./calibration')

// The training passages, verbatim. src/App.vue types them; the two copies are
// held identical by test/personal-fidelity.js.
const TRAINING_PASSAGES = Object.freeze([
  'Morning light came through the kitchen window. The kettle hummed.\nI wrote a short list for the day: call the bakery,\nreturn two books, and water the plants.\nNone of it was urgent. Still, I liked having a list.\nCrossing things off felt good, so I started early.\nThe easiest job came first. It always does, somehow.\nBy noon, the list was short, and the tea was cold.',
  'The train was late again, but nobody seemed to mind.\nA boy beside me was folding paper birds, one after another.\nHe lined them up on his knee. There were nine, then ten.\nWhen the doors finally opened, he stood up slowly.\nHe left the whole flock on the seat. Nobody touched it.\nI hope the next passenger kept one, or maybe two.\nSmall things travel further than we think, I suppose.',
  'Learning to type well is mostly patience, not talent.\nLook at the screen, not your hands. Let small mistakes go.\nSpeed comes later, almost by accident, like a habit.\nIf a word trips you up, slow down for a moment.\nThen return to your normal pace, and keep going.\nRhythm matters more than force. Breathe, and relax.\nTomorrow, the same lines will feel lighter, I promise.',
  'We walked along the river until the path turned to gravel.\nThe water was low, clear, and surprisingly cold.\nDucks drifted past in a neat line. Nobody had arranged them.\nOn the way back, we stopped at a little cafe by the bridge.\nWe ordered soup, bread, and far too much tea, as usual.\nLater, the light faded. The hills turned blue, then grey.\nIt was a long walk, but nobody complained, not even once.',
])

// The worker never presses a key sooner than this after the last release.
const MIN_GAP = 4

/** The training box's class label for a produced character. */
function keyClass(ch) {
  if (ch === ' ' || ch === '\n') return ch
  if (ch === ',' || ch === ';') return ','
  if (ch === '.' || ch === '?' || ch === '!') return '.'
  return 'key'
}

/**
 * What the training box would have recorded had this plan been typed into it:
 * one { ch, key, down, up } per keystroke, timed by the worker's rules (the
 * same clock as duration()). Shift is not recorded, but its lead delays the
 * key it modifies and its lag delays the one after.
 */
function recordOf(events) {
  const out = []
  let prev = null
  for (const ev of events) {
    const lead = ev.shiftStart ? ev.shiftLead || 0 : 0
    const lag = ev.shiftEnd ? ev.shiftLag || 0 : 0
    const wait = !prev ? 0 : ev.gapBasis === 'press' ? Math.max(MIN_GAP, ev.gap - prev.trail) : ev.gap
    const down = (prev ? prev.down + prev.trail : 0) + wait + lead
    const back = ev.t === 'back'
    out.push({ ch: back ? 'Backspace' : keyClass(ev.ch), key: back ? 'Backspace' : ev.ch, down, up: down + ev.hold })
    prev = { down, trail: ev.hold + lag }
  }
  return out
}

const median = (values) => {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!s.length) return null
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/**
 * Plan every passage with the profile and measure the result, as calibration
 * would have measured the person.
 *
 * @param {object} personal  stored PersonalProfile
 * @param {object} [opts]
 * @param {number} [opts.delay]   requested pace, ms; the profile's own by default
 * @param {number} [opts.seeds]   plans per passage
 * @returns {object} the median of each measured field across all plans
 */
function simulateTraining(personal, { delay, seeds = 6, passages = TRAINING_PASSAGES } = {}) {
  const baseDelay = delay ?? ownDelay(personal)
  const fields = {}
  for (const text of passages) {
    const chars = [...text]
    for (let seed = 1; seed <= seeds; seed++) {
      const plan = planEvents(chars, { mode: 'natural', inject: 'auto', baseDelay, seed, personal, typo: true })
      const result = measure({ events: recordOf(plan.events), outputChars: chars.length, reference: text })
      if (!result.ok) continue
      for (const [name, value] of Object.entries(result.profile)) {
        if (Number.isFinite(value)) (fields[name] || (fields[name] = [])).push(value)
      }
    }
  }
  return Object.fromEntries(Object.entries(fields).map(([name, values]) => [name, median(values)]))
}

/** The delay setting this profile types at its own speed with. */
function ownDelay(personal) {
  if (personal?.ownDelay > 0) return personal.ownDelay
  return personal?.motorMean > 0 ? personal.motorMean : null
}

/**
 * Solve for the delay setting whose measured motor speed is the person's.
 *
 * Measured speed is close to proportional in the setting, so a ratio step
 * converges in two or three passes. Seeds are fixed, so the answer is too.
 *
 * @returns {number|null} ms per character, or null without a measured speed
 */
function fitOwnDelay(personal, { seeds = 3, passes = 3 } = {}) {
  const target = personal?.motorMean
  if (!(target > 0)) return null
  let delay = target
  for (let pass = 0; pass < passes; pass++) {
    const measured = simulateTraining({ ...personal, ownDelay: delay }, { delay, seeds }).motorMean
    if (!(measured > 0)) break
    const step = Math.min(1.6, Math.max(0.625, target / measured))
    delay *= step
    if (Math.abs(step - 1) < 0.01) break
  }
  return Math.round(Math.min(5000, Math.max(70, delay)))
}

module.exports = { TRAINING_PASSAGES, recordOf, simulateTraining, fitOwnDelay, ownDelay }
