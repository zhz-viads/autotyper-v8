'use strict'

// Slow changes inside one typing session.
//
// A typist template describes a population-sized range, not a frozen timeline.
// The actual run gets its own warm-up length, fatigue onset and two smooth
// attention waves.  Everything is a function of elapsed milliseconds so the
// same number of characters does not imply the same fatigue at different
// speeds.  This module owns a separate RNG stream and therefore cannot move the
// keystroke-level random draws in rhythm.js.

const { createRng } = require('./random')

const clamp = (lo, hi, value) => Math.max(lo, Math.min(hi, value))

// The error multiplier of rested hands at average focus.
const FRESH_ERROR_MUL = 0.94
const lerp = (lo, hi, t) => lo + (hi - lo) * t

function sample(rng, lo, hi) {
  return lerp(lo, hi, rng())
}

/**
 * A measured person who says so: the longer they type, the more they miss and
 * the slower they go, and it shows within minutes rather than an hour. Scales
 * the drawn fatigue by how much of the plan is theirs (`weight`), leaving the
 * random draws — and so every non-personal plan — untouched.
 * [工程假设] Onset ×0.35, time constant ×0.5, slowdown ×2, error drift ×2.5
 * at full weight: earliest onset under a minute, errors up to ~2.1× fresh.
 * The planned multiplier is diluted on the way to the screen (each slip's
 * quiet stretch, the per-key cap), so what shows is about half of it; more
 * drift than this only raises the whole run and flattens the weak letters.
 */
function personalWear(params, weight) {
  const w = clamp(0, 1, weight || 0)
  return {
    fatigueOnsetMs: params.fatigueOnsetMs * (1 - 0.65 * w),
    fatigueTauMs: params.fatigueTauMs * (1 - 0.5 * w),
    fatiguePace: params.fatiguePace * (1 + w),
    errorDrift: params.errorDrift * (1 + 1.5 * w),
  }
}

/**
 * Create one session's smooth time course.
 *
 * `activeMs` is time spent moving the hands; `wallMs` is the whole task,
 * including pauses.  `at` is pure: planning the same timestamp twice returns
 * the same state and evaluating it does not consume randomness.
 */
function createTimeCourse({ seed = 0, profile, template }) {
  const rng = createRng((seed ^ 0x7f4a7c15) >>> 0)

  // Map the old broad per-person ranges to deliberately gentler within-session
  // changes.  Between-person variation remains much larger than time drift.
  const warmSpan = clamp(0, 1, (profile.warmupPeak - 1.18) / 0.37)
  const fatigueSpan = clamp(0, 1, (profile.fatigueMax - 0.08) / 0.20)
  const templateFatigue = clamp(0.75, 1.25, template.fatigue || 1)
  const templateThink = clamp(0.8, 1.2, template.thinkSession || template.think || 1)
  const templatePause = clamp(0.8, 1.2, template.pauseSession || template.pause || 1)

  const params = Object.freeze({
    // Hands settle in after roughly 8–28 seconds of actual movement.
    warmupTauMs: sample(rng, 8000, 28000),
    warmupPace: lerp(0.045, 0.14, warmSpan) * sample(rng, 0.88, 1.12),

    // Fatigue is almost invisible in a short paragraph. It starts after a few
    // minutes and approaches a modest ceiling over tens of minutes.
    fatigueOnsetMs: sample(rng, 2.5, 7.5) * 60000,
    fatigueTauMs: sample(rng, 16, 42) * 60000,
    fatiguePace: lerp(0.035, 0.12, fatigueSpan) * templateFatigue * sample(rng, 0.9, 1.1),

    // Two incommensurate waves make fluent and slower stretches without a
    // visible cycle or a step change. Their average is zero over a long run.
    focusPeriod1Ms: sample(rng, 22, 58) * 1000,
    focusPeriod2Ms: sample(rng, 75, 190) * 1000,
    focusPhase1: sample(rng, 0, Math.PI * 2),
    focusPhase2: sample(rng, 0, Math.PI * 2),
    focusAmplitude: sample(rng, 0.018, 0.050) * clamp(0.8, 1.25, template.variation || 1),

    // Error/hesitation drift is more visible than hold-time drift. Dwell is
    // intentionally restrained because key-down duration is relatively stable.
    errorDrift: sample(rng, 0.22, 0.42) * templateFatigue,
    thinkDrift: sample(rng, 0.12, 0.28) * templateFatigue * templateThink,
    pauseDrift: sample(rng, 0.08, 0.22) * templateFatigue * templatePause,
    dwellDrift: sample(rng, 0.012, 0.035) * templateFatigue,
  })
  const worn = personalWear(params, profile.personalFatigue)
  const errorCeiling = 1.55 + 0.55 * (profile.personalFatigue || 0)
  // A worn-down measured hand may slow further than the population's ceiling.
  const paceCeiling = 1.28 + 0.10 * (profile.personalFatigue || 0)

  function at(activeMs = 0, wallMs = 0) {
    const active = Math.max(0, activeMs)
    const wall = Math.max(0, wallMs)

    const warm = Math.exp(-active / params.warmupTauMs)
    const fatigueAge = Math.max(0, wall - worn.fatigueOnsetMs)
    const fatigue = 1 - Math.exp(-fatigueAge / worn.fatigueTauMs)

    const wave1 = Math.sin((Math.PI * 2 * wall / params.focusPeriod1Ms) + params.focusPhase1)
    const wave2 = Math.sin((Math.PI * 2 * wall / params.focusPeriod2Ms) + params.focusPhase2)
    const focus = clamp(-1, 1, wave1 * 0.62 + wave2 * 0.38)

    // Positive focus means a fluent/fast stretch. Warm-up and fatigue only
    // raise the motor interval; the waves can move it in either direction.
    const paceMul = clamp(0.88, paceCeiling,
      (1 + params.warmupPace * warm) *
      (1 + worn.fatiguePace * fatigue) *
      (1 - params.focusAmplitude * focus))

    return {
      warmup: warm,
      fatigue,
      focus,
      paceMul,
      errorMul: clamp(0.72, errorCeiling, FRESH_ERROR_MUL + worn.errorDrift * fatigue - 0.10 * focus),
      thinkMul: clamp(0.78, 1.45, 0.96 + params.thinkDrift * fatigue - 0.08 * focus),
      pauseMul: clamp(0.82, 1.38, 0.98 + params.pauseDrift * fatigue - 0.05 * focus),
      dwellMul: clamp(0.96, 1.08,
        1 + 0.018 * warm + params.dwellDrift * fatigue - 0.008 * focus),
    }
  }

  return { at, params }
}

module.exports = { createTimeCourse, FRESH_ERROR_MUL }
