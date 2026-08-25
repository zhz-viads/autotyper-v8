'use strict'

// A TypingProfile: who is typing, independent of how fast they are being asked
// to type this time.
//
// With no calibration data the profile is a person drawn from a style prior.
// As real keystrokes accumulate the style's contribution fades and the measured
// one takes over — smoothly, because a hard switch at some threshold would mean
// the 999th key changes nothing and the 1000th changes everything, and the user
// would feel exactly that.

const { getStyle, DEFAULT_STYLE } = require('./style-priors')
const { sampleTypist, clamp01 } = require('./traits')

// Half weight at a thousand keystrokes, with the curve steep enough that a
// short calibration is treated as the weak evidence it is. The exponent is what
// makes the specified points line up: 300 keys → 20%, 1000 → 50%, 3000 → 78%,
// 6000 → 89%, approaching but never reaching 100% (there is always some chance
// the sample was a bad day).
const CONFIDENCE_HALF = 1000
const CONFIDENCE_SHAPE = 1.15
const CONFIDENCE_CAP = 0.97

/**
 * How much of the profile should come from measured data.
 * @param {number} keys total calibrated keystrokes
 */
function confidenceFor(keys) {
  if (!(keys > 0)) return 0
  const k = Math.pow(keys, CONFIDENCE_SHAPE)
  const h = Math.pow(CONFIDENCE_HALF, CONFIDENCE_SHAPE)
  return Math.min(CONFIDENCE_CAP, k / (k + h))
}

// How each parameter is blended.
//
// Durations and multipliers blend geometrically: halfway between 100ms and
// 200ms is 141ms, not 150ms, because these are scales — the arithmetic mean of
// two speeds is biased toward the slower one and would make every blended
// profile drift slow. Rates and probabilities blend arithmetically; they are
// proportions, and the arithmetic mean is what a proportion means.
const LOG_BLENDED = new Set([
  'motorMean', 'commaPause', 'periodPause', 'dwellMean',
  'warmupLength', 'correctionLatency',
])

function blendValue(name, styleVal, personalVal, w) {
  if (personalVal === undefined || !Number.isFinite(personalVal)) return styleVal
  if (LOG_BLENDED.has(name)) {
    // Both must be positive for a geometric blend to mean anything.
    if (styleVal > 0 && personalVal > 0) {
      return Math.exp((1 - w) * Math.log(styleVal) + w * Math.log(personalVal))
    }
  }
  return (1 - w) * styleVal + w * personalVal
}

/** Error shares blend as a mixture and are renormalised, never left off-simplex. */
function blendMix(styleMix, personalMix, w) {
  if (!personalMix) return { ...styleMix }
  const out = {}
  let sum = 0
  for (const type of new Set([...Object.keys(styleMix), ...Object.keys(personalMix)])) {
    const v = (1 - w) * (styleMix[type] || 0) + w * (personalMix[type] || 0)
    out[type] = v
    sum += v
  }
  if (sum > 0) for (const type of Object.keys(out)) out[type] /= sum
  return out
}

/**
 * Build the profile a run will be planned from.
 *
 * @param {object} opts
 * @param {string} [opts.styleId]      prior to use, and the fallback for
 *                                     anything the personal data does not cover
 * @param {object} [opts.personal]     stored PersonalProfile, or null
 * @param {RandomSource} opts.rng
 * @param {number} [opts.blend]        override the confidence weighting
 */
function createProfile({ styleId = DEFAULT_STYLE, personal = null, rng, blend }) {
  const style = getStyle(personal?.styleId || styleId)
  const drawn = sampleTypist(style, rng.fork('typist'))

  const keys = personal?.keys || 0
  const w = blend !== undefined ? clamp01(blend) : confidenceFor(keys)

  if (w <= 0 || !personal) {
    return { ...drawn, source: 'style', confidence: 0, personalKeys: keys }
  }

  const out = { ...drawn, source: w >= CONFIDENCE_CAP ? 'personal' : 'blended', confidence: w, personalKeys: keys }

  for (const [name, styleVal] of Object.entries(drawn)) {
    if (typeof styleVal !== 'number') continue
    out[name] = blendValue(name, styleVal, personal[name], w)
  }
  out.warmupLength = Math.round(out.warmupLength)

  // sigma is derived, not independent: blending it separately from
  // localVariance would let the two disagree.
  out.sigma = Math.sqrt(out.localVariance)

  if (personal.chunk) {
    out.chunk = {}
    for (const [name, styleVal] of Object.entries(drawn.chunk)) {
      out.chunk[name] = blendValue(name, styleVal, personal.chunk[name], w)
    }
  }
  out.errorMix = blendMix(drawn.errorMix, personal.errorMix, w)

  return out
}

/**
 * The confidence bar the UI shows, and the words next to it.
 */
function describeConfidence(keys) {
  const w = confidenceFor(keys)
  const label = keys <= 0 ? '未校准，使用内置风格'
    : w < 0.3 ? '样本较少，主要仍是内置风格'
      : w < 0.65 ? '个人特征已能看出'
        : w < 0.9 ? '主要是你自己的模型'
          : '基本完全是你自己的模型'
  return { keys, confidence: w, percent: Math.round(w * 100), label }
}

module.exports = {
  createProfile,
  confidenceFor,
  describeConfidence,
  blendValue,
  blendMix,
  CONFIDENCE_HALF,
  CONFIDENCE_SHAPE,
  CONFIDENCE_CAP,
}
