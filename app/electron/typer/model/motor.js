'use strict'

// The typist's motor state, as a chain rather than a curve.
//
// Everything upstream of this file models a keystroke's cost from what it is:
// which fingers move, how far, whether the sequence is one the hand knows. That
// produces a plausible cost for every keystroke independently, and independence
// is exactly what real typing does not have. A person does not sample a fresh
// speed for each key. They fall into a run of fluent typing and stay in it for a
// dozen characters, hit something that stalls them, then spend a few keys
// getting back up to pace. The interesting structure is in the runs.
//
// The v6 model reached for this with an AR(1) walk on the log interval, which
// gives correlated speed but only one kind of it: a smooth drift where every
// deviation is the same shape and the same size in both directions. A stall is
// not a drift. It is short, one-directional, and followed by a recovery that
// looks nothing like the stall itself. Those are states, so this models states.
//
//   NORMAL      baseline
//   FLOW        a run of familiar text executed as one movement, faster and
//               steadier than baseline
//   HESITATION  a brief stall, one to three keys
//   RECOVERY    the settling period after a stall; not yet back to pace
//   FATIGUED    an episodic stretch of flagging, distinct from the smooth
//               monotonic fatigue drift rhythm.js already applies
//
// Transitions are driven by context (is the next stretch chunked, is this a
// word boundary, how far into the text are we) rather than by a fixed period,
// so no two runs stall in the same places and the schedule cannot be read as a
// repeating cycle.
//
// **Uses its own random stream.** Derived from the seed by name, the way
// `groupRngFor` does, so that adding this layer does not move a single draw in
// the planner's main stream — which is what keeps every statistic calibrated
// against the previous model still comparable. This is the rule that round 1-B
// learned the hard way: a new layer that shares the main stream silently
// relocates every draw after it and invalidates every baseline.

const { createRng } = require('./random')
const { classify } = require('./fingers')

const NORMAL = 'normal'
const FLOW = 'flow'
const HESITATION = 'hesitation'
const RECOVERY = 'recovery'
const FATIGUED = 'fatigued'

const STATES = [NORMAL, FLOW, HESITATION, RECOVERY, FATIGUED]

/**
 * This layer's own stream. Same construction as `groupRngFor`: derived from the
 * seed alone, so the states are reproducible from the seed by anything that
 * wants to check them, and independent of how many numbers other layers drew.
 */
function motorRngFor(seed) {
  return createRng((seed ^ 0x7a3b1d05) >>> 0)
}

const uniform = (rng, lo, hi) => lo + rng() * (hi - lo)

/**
 * Draw this typist's motor tendencies.
 *
 * Every number here is sampled per run rather than fixed, for the reason the
 * rest of the model samples: with constants, two runs of the same text share a
 * skeleton, and comparing them hands over the rule set. Ranges are wide enough
 * to be different people and narrow enough that nobody lands outside what a
 * hand does.
 */
function makeMotorProfile(rng) {
  return {
    // How much faster a fluent run is, and how much a stall costs. Hesitation
    // is deliberately the largest departure from baseline: it is the one a
    // listener would notice if it were missing.
    flowSpeed: uniform(rng, 0.74, 0.88),
    hesSpeed: uniform(rng, 1.35, 1.90),
    recSpeed: uniform(rng, 1.10, 1.35),
    fatSpeed: uniform(rng, 1.06, 1.22),

    // Mean run lengths in keystrokes. Sampled geometrically at use, so the
    // distribution has a tail rather than a fixed period.
    flowLen: uniform(rng, 5, 14),
    hesLen: uniform(rng, 1.0, 2.6),
    recLen: uniform(rng, 2, 6),
    fatLen: uniform(rng, 25, 110),

    // Entry rates. pFlow applies only where the text is actually familiar,
    // pHes only at word boundaries, pFat only in the back half and rising.
    pFlow: uniform(rng, 0.06, 0.20),
    pHes: uniform(rng, 0.015, 0.065),
    pFat: uniform(rng, 0.004, 0.018),

    // A same-finger jump is where fluent runs actually break: the hand has to
    // stop and reposition, which is the physical opposite of a roll.
    flowBreakOnSameFinger: uniform(rng, 0.45, 0.85),
  }
}

/** Geometric run length with the given mean, at least 1. */
function runLength(rng, mean) {
  const p = 1 / Math.max(1, mean)
  return 1 + Math.floor(Math.log(1 - rng()) / Math.log(1 - p))
}

/**
 * Per-character motor multipliers for a whole text.
 *
 * @param {string[]} chars
 * @param {object} opts
 * @param {number} opts.seed
 * @param {Float64Array} [opts.chunk]  per-index chunk multipliers from chunks.js;
 *   values below 1 mark text this typist runs as a learned movement, which is
 *   where fluent runs start
 * @param {(prev: string, ch: string) => boolean} [opts.isBoundary]
 * @param {boolean} [opts.enabled=true]
 * @returns {{ mul: Float64Array, states: string[], profile: object, counts: object }}
 */
function planMotor(chars, opts = {}) {
  const n = chars.length
  const mul = new Float64Array(n)
  mul.fill(1)
  const states = new Array(n).fill(NORMAL)
  const counts = Object.fromEntries(STATES.map((s) => [s, 0]))

  if (opts.enabled === false || n === 0) {
    counts[NORMAL] = n
    return { mul, states, profile: null, counts }
  }

  const rng = motorRngFor(opts.seed >>> 0)
  const p = makeMotorProfile(rng)
  const chunk = opts.chunk
  const isBoundary = opts.isBoundary || (() => false)

  let state = NORMAL
  let left = 0

  for (let i = 0; i < n; i++) {
    const prev = i > 0 ? chars[i - 1] : null
    const ch = chars[i]

    if (left > 0) {
      left--
    } else if (state !== NORMAL) {
      // Leaving a stall goes through recovery rather than snapping back to
      // pace; leaving anything else returns to baseline.
      if (state === HESITATION) {
        state = RECOVERY
        left = runLength(rng, p.recLen) - 1
      } else {
        state = NORMAL
      }
    }

    if (state === FLOW) {
      // A fluent run survives only while the hand keeps rolling. Repositioning
      // the same finger is what actually ends one.
      const cls = prev == null ? 'unmodelled' : classify(prev, ch)
      if ((cls === 'same-finger' || cls === 'repeat') && rng() < p.flowBreakOnSameFinger) {
        state = NORMAL
        left = 0
      }
    }

    if (state === NORMAL) {
      const boundary = prev != null && isBoundary(prev, ch)

      // Fatigue first: it is a background condition, not a reaction to the
      // text, and it should be able to interrupt a stretch of ordinary typing.
      const depth = n > 1 ? i / (n - 1) : 0
      if (rng() < p.pFat * depth * depth) {
        state = FATIGUED
        left = runLength(rng, p.fatLen) - 1
      } else if (boundary && rng() < p.pHes) {
        // Stalls happen between words, never inside one. The same rule the
        // pause model follows, for the same reason: once a word is under way
        // the hand finishes it.
        state = HESITATION
        left = runLength(rng, p.hesLen) - 1
      } else if (chunk && chunk[i] < 1 && rng() < p.pFlow) {
        state = FLOW
        left = runLength(rng, p.flowLen) - 1
      }
    }

    switch (state) {
      case FLOW: mul[i] = p.flowSpeed; break
      case HESITATION: mul[i] = p.hesSpeed; break
      case RECOVERY: mul[i] = p.recSpeed; break
      case FATIGUED: mul[i] = p.fatSpeed; break
      default: mul[i] = 1
    }
    states[i] = state
    counts[state]++
  }

  return { mul, states, profile: p, counts }
}

module.exports = {
  planMotor,
  makeMotorProfile,
  motorRngFor,
  runLength,
  STATES,
  NORMAL,
  FLOW,
  HESITATION,
  RECOVERY,
  FATIGUED,
}
