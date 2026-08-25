'use strict'

// What a pair of hands charges for going from one key to the next.
//
// This replaces the four-bucket rule that lived in keyboard-map.js — alternate
// hands 0.78, same finger 1.45, same key 1.15, everything else 1 + 0.06·distance
// — which got the two extremes right and treated the entire middle of the
// distribution as one flat number. That middle is most of English. Every
// same-hand pair that is not a same-finger pair came out within 12% of every
// other one, so `we` and `ws` cost the same, and a roll down the home row cost
// the same as a jump from the top row to the bottom.
//
// The structure the flat bucket was hiding, in the order it matters:
//
//   * Rolls have a direction. A sequence running from the pinky toward the
//     index finger (`ver`, `sad`) is measurably faster than the same fingers in
//     the opposite order (`rev`, `das`) — the hand closes more easily than it
//     opens. This is the largest same-hand effect and the old model had no
//     representation of it at all.
//   * Row changes cost, and they cost on top of whatever else is happening.
//   * Adjacent fingers are slower than distant ones. Ring and middle share
//     tendons; index and pinky move independently.
//   * The pinky is the slowest finger on either hand, in every context.
//   * Same finger twice is not one number. Travelling from `e` to `c` is
//     further than `e` to `d` and takes correspondingly longer.
//
// Sources are the same two studies the rest of the rhythm model is calibrated
// against: Dhakal et al., CHI'18 (136M keystrokes, 168k typists) for the
// aggregate interval structure, and Feit et al., CHI'16 (how-we-type, motion
// capture) for which finger actually presses which key and what it costs to
// move it.
//
// Consumes no randomness. That is deliberate and load-bearing: this module is a
// pure lookup over geometry, so dropping it into the planner does not move a
// single draw in the RNG stream, and any statistical change measured afterwards
// is attributable to the cost model rather than to the schedule sampling
// different numbers. Per-typist variation is applied by the caller, which scales
// the deviation from 1 by the profile's `digraphStrength`.

const { keyForChar, keyDistance } = require('../keyboard-map')

// Alternating hands. The next finger is already travelling while the current
// one is still going down, so the two movements overlap almost completely.
const ALTERNATE = 0.78

// The same key twice. No travel at all — only the finger lifting far enough to
// re-trigger the switch, which is why a doubled letter is quick but not free.
const REPEAT_KEY = 1.15

// The same finger on a different key: lift, travel, land, with nothing
// overlapping. The worst thing a hand can be asked to do.
const SAME_FINGER_BASE = 1.34
const SAME_FINGER_PER_UNIT = 0.16

// Rolls, by direction. Closing the hand (pinky → index) against opening it.
const ROLL_INWARD = 0.94
const ROLL_OUTWARD = 1.08

// Per row of vertical travel, applied on top. Halved across hands, where the
// movement happens while the other hand is busy.
const ROW_COST = 0.075

// Neighbouring fingers do not move fully independently.
const ADJACENT_FINGER = 1.045

// The pinky, wherever it appears in the pair.
const PINKY = 1.055

// The space bar. Struck by a thumb that is idle the rest of the time, so it
// never contends with the finger before or after it — the one transition that
// is fast regardless of what surrounds it. (The pause that opens a new word is
// a separate, larger effect the planner applies on top; this is only the
// mechanics of the thumb.)
const THUMB = 0.88

const THUMB_FINGER = 4
const PINKY_FINGER = 0

// Nothing a hand does lands outside this. The clamp exists so that a future
// term added to the product cannot silently produce a factor no finger could
// justify.
const MIN_FACTOR = 0.70
const MAX_FACTOR = 2.10

const clamp = (f) => Math.max(MIN_FACTOR, Math.min(MAX_FACTOR, f))

/**
 * Cost of typing `ch` immediately after `prevCh`, as a multiplier on the base
 * interval. 1.0 means "no opinion" — either character is outside the modelled
 * layout (CJK, emoji, tab), where geometry says nothing useful.
 *
 * @param {string|null} prevCh
 * @param {string} ch
 * @returns {number}
 */
function transferFactor(prevCh, ch) {
  const a = prevCh == null ? null : keyForChar(prevCh)
  const b = keyForChar(ch)
  if (!a || !b) return 1.0

  if (a.finger === THUMB_FINGER || b.finger === THUMB_FINGER) return THUMB

  const rows = Math.abs(a.y - b.y)
  const pinky = a.finger === PINKY_FINGER || b.finger === PINKY_FINGER

  if (a.hand !== b.hand) {
    let f = ALTERNATE * (1 + ROW_COST * rows * 0.5)
    if (pinky) f *= PINKY
    return clamp(f)
  }

  if (a.finger === b.finger) {
    if (a.key === b.key) return clamp(pinky ? REPEAT_KEY * PINKY : REPEAT_KEY)
    let f = SAME_FINGER_BASE + SAME_FINGER_PER_UNIT * keyDistance(a, b)
    if (pinky) f *= PINKY
    return clamp(f)
  }

  // Same hand, different fingers: a roll. Finger indices run 0 = pinky to
  // 3 = index, so an increasing index is the hand closing.
  let f = b.finger > a.finger ? ROLL_INWARD : ROLL_OUTWARD
  f *= 1 + ROW_COST * rows
  if (Math.abs(a.finger - b.finger) === 1) f *= ADJACENT_FINGER
  if (pinky) f *= PINKY
  return clamp(f)
}

/**
 * How the pair would be described in a table of results.
 *
 * Used by the tests and by the statistics report, so that the categories being
 * measured are the categories the model actually distinguishes rather than a
 * second classifier that can drift away from it.
 *
 * @returns {'unmodelled'|'thumb'|'alternate'|'repeat'|'same-finger'|'roll-in'|'roll-out'}
 */
function classify(prevCh, ch) {
  const a = prevCh == null ? null : keyForChar(prevCh)
  const b = keyForChar(ch)
  if (!a || !b) return 'unmodelled'
  if (a.finger === THUMB_FINGER || b.finger === THUMB_FINGER) return 'thumb'
  if (a.hand !== b.hand) return 'alternate'
  if (a.finger === b.finger) return a.key === b.key ? 'repeat' : 'same-finger'
  return b.finger > a.finger ? 'roll-in' : 'roll-out'
}

module.exports = {
  transferFactor,
  classify,
  MIN_FACTOR,
  MAX_FACTOR,
  ALTERNATE,
  REPEAT_KEY,
  SAME_FINGER_BASE,
  ROLL_INWARD,
  ROLL_OUTWARD,
  THUMB,
}
