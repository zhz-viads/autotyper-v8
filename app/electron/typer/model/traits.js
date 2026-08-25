'use strict'

// Turning a style prior into one specific person.
//
// The v6 planner drew twenty parameters with twenty independent `uniform()`
// calls, which quietly asserts that how fast someone types tells you nothing
// about how often they mistype. It does. Skill, care and stamina travel
// together; pushing for speed costs steadiness and accuracy. A model that draws
// them independently produces people who cannot exist — the fastest typist in
// the sample is as likely as anyone to be the sloppiest — and no amount of
// tuning the individual ranges fixes it, because the problem is the
// independence, not the ranges.
//
// So traits are drawn first, correlated, and every observable parameter is a
// deterministic function of them. Nothing downstream draws a parameter directly.

const { LOADINGS, TRAIT_NAMES } = require('./style-priors')

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
const clamp01 = (v) => clamp(v, 0, 1)

// Logit scale, so a trait is bounded in (0,1) without ever being clipped there
// — clipping would pile people up at exactly 0 and 1, which is both unphysical
// and the kind of artefact that shows up in a histogram.
function logit(p) { return Math.log(p / (1 - p)) }
function sigmoid(z) { return 1 / (1 + Math.exp(-z)) }

// Abramowitz & Stegun 7.1.26; max error 1.5e-7, far below anything that
// matters when the output is "where in a range does this person sit".
function erf(x) {
  const sign = x < 0 ? -1 : 1
  const a = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * a)
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t
    - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a)
  return sign * y
}

function normalCdf(z) { return 0.5 * (1 + erf(z / Math.SQRT2)) }

/** Inverse of normalCdf, by bisection. Called a handful of times at most. */
function probit(p) {
  if (p <= 0) return -8
  if (p >= 1) return 8
  let lo = -8
  let hi = 8
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (normalCdf(mid) < p) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/**
 * Draw the six latent traits for one person.
 *
 * The two shared factors are drawn once and then enter every trait, which is
 * what makes the traits correlated. `sqrt(1 - a² - b²)` is the share of the
 * spread left for what is idiosyncratic to this trait, so each trait keeps
 * exactly the spread its style asked for.
 *
 * @param {object} style   entry from style-priors
 * @param {RandomSource} rng
 * @returns {object} trait name -> value in (0,1)
 */
function sampleTraits(style, rng) {
  const competence = rng.normal()
  const drive = rng.normal()

  const traits = {}
  const z = {}
  for (const name of TRAIT_NAMES) {
    const prior = style.traits[name]
    const load = LOADINGS[name]
    const shared = load.competence * competence + load.drive * drive
    const unique = Math.sqrt(Math.max(0, 1 - load.competence ** 2 - load.drive ** 2))
    // Standardised: how unusual this person is *for this style*, in standard
    // deviations. The trait value is what gets shown and stored; z is what the
    // parameter maps run on.
    z[name] = shared + unique * rng.normal()
    traits[name] = sigmoid(logit(prior.mean) + prior.spread * z[name])
  }
  return { traits, z }
}

// How much of each range a population actually occupies. At 1.0 the positions
// are uniform across the range; lower values pull people toward the middle.
//
// 0.9 keeps a style's typical member commoner than its extremes — a style is a
// kind of person, not a uniform lottery over an interval — while still using
// essentially the whole range. Below about 0.85 the styles stop overlapping:
// tails thin out, and an unusually careful Fast Bursty can no longer pass for
// an ordinary Thoughtful Rhythmic, which is half the requirement.
const DEFAULT_GAIN = 0.9

const sdCache = new WeakMap()

/**
 * Standard deviation of a driving combination.
 *
 * Averaging correlated standard normals does not give a standard normal: two
 * traits at weight 0.5 each come out with a spread well under 1. Dividing by
 * the true combined deviation is what keeps the population spread over the
 * whole declared range instead of huddling near its centre — which is exactly
 * what went wrong the first time this was written, and made every style behave
 * like a preset with a little noise on it.
 *
 * Computable in closed form because the loadings define the correlations:
 * Corr(i,j) = a_i·a_j + b_i·b_j.
 */
function combinedSd(drive) {
  const hit = sdCache.get(drive)
  if (hit !== undefined) return hit

  const names = Object.keys(drive)
  let total = 0
  for (const n of names) total += Math.abs(drive[n])
  if (total === 0) return 1

  let variance = 0
  for (const i of names) {
    for (const j of names) {
      const rho = i === j ? 1
        : LOADINGS[i].competence * LOADINGS[j].competence + LOADINGS[i].drive * LOADINGS[j].drive
      variance += (drive[i] / total) * (drive[j] / total) * rho
    }
  }
  const sd = Math.sqrt(Math.max(1e-6, variance))
  sdCache.set(drive, sd)
  return sd
}

const offsetCache = new WeakMap()

/** Shift that puts the population median on a specified value. */
function medianOffset(spec) {
  if (spec.median === undefined) return 0
  const hit = offsetCache.get(spec)
  if (hit !== undefined) return hit
  const [lo, hi] = spec.range
  const off = probit(clamp((spec.median - lo) / (hi - lo), 1e-4, 1 - 1e-4))
  offsetCache.set(spec, off)
  return off
}

/**
 * Where in a parameter's range this person lands, as a fraction in [0,1].
 *
 * The driving traits are combined, standardised, and pushed through the normal
 * CDF — monotone, so every "skill up means faster" relation survives intact,
 * while the result spans the range instead of a sliver of it. A style can also
 * name a `median`, which shifts the whole population without touching the
 * declared bounds.
 */
function position(spec, z) {
  const drive = spec.drive
  let total = 0
  for (const w of Object.values(drive)) total += Math.abs(w)
  if (total === 0) return 0.5

  let score = 0
  for (const [name, w] of Object.entries(drive)) score += (w / total) * (z[name] || 0)

  const gain = spec.gain === undefined ? DEFAULT_GAIN : spec.gain
  return clamp01(normalCdf((gain * score) / combinedSd(drive) + medianOffset(spec)))
}

/** Resolve one `{ range, drive }` spec against a person's standardised traits. */
function resolve(spec, z) {
  const [lo, hi] = spec.range
  return lo + (hi - lo) * position(spec, z)
}

/**
 * Error type shares.
 *
 * The declared ranges deliberately sum to more than 1 — they say what each type
 * can plausibly be, not how they divide up. So the four named types are drawn
 * independently and then normalised, with `premature` (the specified "other"
 * bucket) taking whatever is left. When the four already fill the budget it
 * keeps a small floor rather than vanishing, because a type that can never
 * happen is a type that should have been deleted instead.
 */
const PREMATURE_FLOOR = 0.03

function resolveErrorMix(style, z) {
  const mix = {}
  let sum = 0
  for (const [type, spec] of Object.entries(style.errorMix)) {
    mix[type] = resolve(spec, z)
    sum += mix[type]
  }

  if (sum <= 1 - PREMATURE_FLOOR) {
    mix.premature = 1 - sum
    return mix
  }
  const room = 1 - PREMATURE_FLOOR
  for (const type of Object.keys(style.errorMix)) mix[type] *= room / sum
  mix.premature = PREMATURE_FLOOR
  return mix
}

/**
 * Everything the planner needs about a person, derived from their traits.
 *
 * `localVariance` is variance on the log scale, so the log-normal's sigma is
 * its square root — which puts the three styles at roughly 0.20–0.35, 0.30–0.44
 * and 0.36–0.50. That band is not a coincidence: it is where the 136M-keystroke
 * study (Dhakal et al., CHI'18) puts real inter-key spread, and where the v6
 * planner's own measured sigma already sat.
 */
function deriveParams(style, traits, z) {
  const out = { styleId: style.id, traits }

  for (const [name, spec] of Object.entries(style.params)) {
    out[name] = resolve(spec, z)
  }
  out.warmupLength = Math.round(out.warmupLength)
  out.sigma = Math.sqrt(out.localVariance)

  out.chunk = {}
  for (const [name, spec] of Object.entries(style.chunk)) {
    out.chunk[name] = resolve(spec, z)
  }

  out.errorMix = resolveErrorMix(style, z)
  return out
}

/** Draw a person from a style prior: traits, then everything they imply. */
function sampleTypist(style, rng) {
  const { traits, z } = sampleTraits(style, rng)
  return deriveParams(style, traits, z)
}

/** Names of the parameters `deriveParams` produces, for blending and storage. */
function parameterNames(style) {
  return [...Object.keys(style.params), 'sigma']
}

module.exports = {
  sampleTraits,
  deriveParams,
  sampleTypist,
  resolve,
  resolveErrorMix,
  position,
  combinedSd,
  parameterNames,
  logit,
  sigmoid,
  normalCdf,
  probit,
  clamp,
  clamp01,
  DEFAULT_GAIN,
}
