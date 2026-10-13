'use strict'

// How fast, as a separate question from how.
//
// The profile says what kind of typist this is. The target pace says how
// quickly they are being asked to work right now. Conflating the two is the
// mistake v6 made — `baseDelay` was simultaneously "this person's natural
// speed" and "the speed I want" — which meant asking for a faster run did not
// speed a typist up, it swapped them for a different typist.
//
// Here the target only ever *scales* what the profile already decided, and not
// everything scales the same way:
//
//   motor timing   fully. Moving a finger to the next key is the thing that
//                  gets faster when someone types faster.
//   key hold       partly, and bounded. Fast typists do press more briefly, but
//                  not proportionally, and a switch takes what it takes.
//   pauses         weakly. A comma is still a comma.
//   long thinking  barely at all. Faster hands are not a faster mind — this is
//                  the one that gives the game away when it is scaled with the
//                  rest, because a person who "thinks" three times faster
//                  simply reads as a machine with a smaller delay constant.

const { clamp } = require('./traits')

// Below this the model would have to overlap keystrokes — the next key going
// down before the last comes up — which this injector cannot do. Rather than
// fake it, the floor is enforced and reported. (Kept here rather than in the
// planner because it is a property of what a human hand can do, which is a
// model question, not a scheduling one.)
// [研究推导] Dhakal et al. 2018 report very fast intervals in the 136M-stroke
// corpus (DOI 10.1145/3173574.3174220). [工程假设] The pre-existing 70ms floor
// is retained as an extreme, not treated as a typical sustainable speed.
const NATURAL_MIN_DELAY = 70

// How much of the motor scaling carries into each other timing family.
// [工程假设] Layer transfer strengths; these are not published target ranges.
const HOLD_TRANSFER = 0.5
const PAUSE_TRANSFER = [0.25, 0.45] // sampled per session
const LONG_THINK_TRANSFER = [0.05, 0.12]

// A hold that scaled without limit would end up either inhumanly brief or
// absurdly long at the extremes of the pace range.
const HOLD_SCALE_BOUNDS = [0.55, 1.8] // [工程假设]

/**
 * Work out the scaling for one run.
 *
 * @param {object} opts
 * @param {object} opts.session       from session.js — has `motorMean`
 * @param {number} [opts.targetMotorMs] wanted mean interval between keystrokes;
 *                                      omit to type at the profile's own speed
 * @param {RandomSource} opts.rng
 * @returns {{ targetMotorMs, motorScale, holdScale, pauseScale,
 *             longThinkScale, floored: boolean }}
 */
function createPace({ session, targetMotorMs, rng }) {
  const natural = session.motorMean
  let target = Number.isFinite(targetMotorMs) && targetMotorMs > 0 ? targetMotorMs : natural

  const floored = target < NATURAL_MIN_DELAY
  if (floored) target = NATURAL_MIN_DELAY

  const motorScale = target / natural

  const r = rng.fork('pace')
  const pauseTransfer = r.uniform(PAUSE_TRANSFER[0], PAUSE_TRANSFER[1])
  const longTransfer = r.uniform(LONG_THINK_TRANSFER[0], LONG_THINK_TRANSFER[1])

  return {
    targetMotorMs: target,
    naturalMotorMs: natural,
    motorScale,
    holdScale: clamp(1 + (motorScale - 1) * HOLD_TRANSFER, HOLD_SCALE_BOUNDS[0], HOLD_SCALE_BOUNDS[1]),
    pauseScale: 1 + (motorScale - 1) * pauseTransfer,
    longThinkScale: 1 + (motorScale - 1) * longTransfer,
    floored,
  }
}

/**
 * Correct the motor scale so the *realised* mean interval hits the target.
 *
 * `motorScale` alone does not get there. Every keystroke also passes through
 * finger geometry, chunk speed-ups, warm-up, fatigue and the pace state, and
 * none of those has a mean of exactly 1 — so a plan built at scale 1.0 comes
 * out somewhere near the target but not on it, by an amount that depends on the
 * text. Asking for 100ms and quietly getting 118ms is the kind of thing nobody
 * notices until they time a run.
 *
 * Realised mean is very close to proportional in the scale, so the ratio step
 * `s ← s · target/measured` converges in two or three passes. That is cheap:
 * planning a 3000-character chapter takes about a millisecond.
 *
 * @param {(scale: number) => number} measure  plans at a scale, returns the
 *                                             realised mean motor interval
 * @param {number} target                      wanted mean, ms
 * @returns {{ scale: number, realised: number, iterations: number,
 *             converged: boolean }}
 */
function solveMotorScale(measure, target, { start = 1, tolerance = 0.005, maxIterations = 6 } = {}) {
  let scale = start
  let realised = measure(scale)
  let i = 0

  for (; i < maxIterations; i++) {
    if (!(realised > 0)) break
    if (Math.abs(realised - target) / target <= tolerance) break
    // Guard against a wild step if the relationship is locally flat — for
    // instance when almost every interval is sitting on a clamp.
    const step = clamp(target / realised, 0.25, 4)
    scale *= step
    realised = measure(scale)
  }

  return {
    scale,
    realised,
    iterations: i,
    converged: realised > 0 && Math.abs(realised - target) / target <= tolerance,
  }
}

module.exports = {
  createPace,
  solveMotorScale,
  NATURAL_MIN_DELAY,
  HOLD_TRANSFER,
  PAUSE_TRANSFER,
  LONG_THINK_TRANSFER,
  HOLD_SCALE_BOUNDS,
}
