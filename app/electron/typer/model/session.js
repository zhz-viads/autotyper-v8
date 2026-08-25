'use strict'

// One sitting.
//
// The same person is not the same twice. They are a little quicker or slower
// than usual, a little more or less careful, and — this is the part that
// matters — those two things move together. A day where the hands are flying is
// also a day with more slips; a day of careful attention is also a day of more
// hesitation. Jittering each parameter independently would wash that out and
// leave nothing but noise around the mean.
//
// So a session draws two moods, and every parameter's deviation is a loading on
// them plus a little that is nobody's business but its own.

const { clamp } = require('./traits')

// `amp` is the one-standard-deviation deviation, on the log scale — 0.22 means
// a typical session sits about 22% off this person's usual value, and an
// unusual one twice that. The bands come from what a person actually varies by
// between sittings; speed barely moves, error rate moves a lot.
//
// `energy` is how hard they are going today, `focus` how much care they are
// taking. The signs are the whole point: energy makes them faster *and*
// sloppier, focus makes them more accurate *and* more hesitant.
const VARIATION = {
  motorMean: { amp: 0.055, energy: -0.75, focus: -0.15 },
  localVariance: { amp: 0.14, energy: 0.25, focus: -0.65 },
  paceAutocorrelation: { amp: 0.030, energy: -0.15, focus: 0.45 },
  fatigue: { amp: 0.18, energy: -0.70, focus: -0.10 },
  typoRate: { amp: 0.22, energy: 0.40, focus: -0.58 },
  thinkingRate: { amp: 0.17, energy: -0.30, focus: -0.35 },
  longThinkRate: { amp: 0.20, energy: -0.25, focus: -0.40 },
  commaPause: { amp: 0.12, energy: -0.45, focus: 0.15 },
  periodPause: { amp: 0.12, energy: -0.45, focus: 0.15 },
  correctionLatency: { amp: 0.15, energy: 0.20, focus: -0.60 },
  detectRate: { amp: 0.10, energy: 0.10, focus: 0.70 },
  burstRate: { amp: 0.20, energy: 0.70, focus: -0.10 },
  warmupSlowdown: { amp: 0.14, energy: -0.55, focus: -0.15 },
  warmupLength: { amp: 0.16, energy: -0.35, focus: -0.30 },
  dwellMean: { amp: 0.07, energy: -0.40, focus: 0.05 },
}

// Bounds that exist for the model's sake rather than the person's: an
// autocorrelation at or above 1 is a random walk that never returns, a
// probability outside [0,1] is not a probability, and a pace floor of zero
// would let a bad draw ask for keystrokes closer together than the injector can
// physically place them.
const BOUNDS = {
  motorMean: [40, 900],
  localVariance: [0.02, 0.40],
  paceAutocorrelation: [0.50, 0.985],
  fatigue: [0, 0.60],
  typoRate: [0, 0.25],
  thinkingRate: [0, 0.60],
  longThinkRate: [0, 0.15],
  commaPause: [60, 3000],
  periodPause: [120, 6000],
  correctionLatency: [0, 8],
  detectRate: [0.05, 0.995],
  burstRate: [0, 0.75],
  warmupSlowdown: [0, 0.70],
  warmupLength: [3, 200],
  dwellMean: [45, 170],
}

/**
 * Draw a session from a profile.
 *
 * @param {object} profile  from profile.js
 * @param {RandomSource} rng
 * @returns {object} the same parameters, moved by today's mood
 */
function createSession(profile, rng) {
  const r = rng.fork('session')
  const energy = r.normal()
  const focus = r.normal()

  const out = { ...profile, mood: { energy, focus } }

  for (const [name, spec] of Object.entries(VARIATION)) {
    const base = profile[name]
    if (!Number.isFinite(base)) continue

    const shared = spec.energy * energy + spec.focus * focus
    const unique = Math.sqrt(Math.max(0, 1 - spec.energy ** 2 - spec.focus ** 2))
    const deviation = spec.amp * (shared + unique * r.normal())

    const bounds = BOUNDS[name]
    const value = base * Math.exp(deviation)
    out[name] = bounds ? clamp(value, bounds[0], bounds[1]) : value
  }

  out.warmupLength = Math.round(out.warmupLength)
  // Derived, so it has to be recomputed after the jitter rather than jittered
  // on its own — otherwise sigma and localVariance drift apart and the two
  // stop describing the same typist.
  out.sigma = Math.sqrt(out.localVariance)

  // Chunk speed-ups move a little too: which pairs feel automatic today is not
  // quite what it was yesterday. One shared nudge, because they are all the
  // same underlying fluency.
  const chunkNudge = Math.exp(0.05 * (0.6 * energy + 0.4 * r.normal()) * -1)
  out.chunk = {}
  for (const [name, v] of Object.entries(profile.chunk)) {
    out.chunk[name] = clamp(v * chunkNudge, 0.55, 1)
  }

  // Which kinds of mistake happen is a property of the hands, not the day, so
  // the mix is carried through unchanged. How *many* happen is `typoRate`,
  // which the mood moves plenty.
  out.errorMix = { ...profile.errorMix }

  return out
}

module.exports = { createSession, VARIATION, BOUNDS }
