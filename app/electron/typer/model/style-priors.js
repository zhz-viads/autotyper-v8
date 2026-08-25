'use strict'

// The three built-in typing styles, as priors rather than presets.
//
// A style does not say "sigma is 0.15 and the error rate is 2.5%". It says what
// kind of person this is — how skilled, how steady, how much they push — and
// what range each behaviour is allowed to occupy. The actual numbers are drawn
// per session in traits.js. Run the same style a hundred times and you get a
// hundred people who happen to resemble each other, not one person a hundred
// times.
//
// Two layers of data live here:
//
//   traits  — a prior over the six latent traits, on the logit scale so the
//             values are bounded in (0,1) by construction and can be given a
//             correlation structure that actually holds.
//   params  — for each observable behaviour, the range this style occupies and
//             which traits decide where inside that range a given person lands.
//
// Nothing here is read directly by the planner. traits.js turns it into numbers.

// ── Trait correlation ───────────────────────────────────────────────────────
//
// Traits are not drawn independently — that is the single biggest thing wrong
// with the v6 profile, where a maximally skilled typist could also be the most
// error-prone one. Two shared factors do the work:
//
//   F1 "competence"  — the general keyboard-ability factor. Loads positively on
//                      skill, consistency, attention and correction awareness.
//   F2 "drive"       — how hard this person pushes. Loads positively on
//                      aggressiveness and negatively on the traits that pushing
//                      costs you: steadiness, care, stamina.
//
// Each trait's latent value is
//     z = mu + sigma * ( a·F1 + b·F2 + sqrt(1 - a² - b²)·e )
// so the loadings are fractions of that trait's own spread, its variance comes
// out exactly right, and Corr(z_i, z_j) = a_i·a_j + b_i·b_j — a correlation you
// can predict on paper and check in a test. Requires a² + b² ≤ 1.
//
// These are claims about people, not about styles, so they are shared by all
// three rather than restated in each.
const LOADINGS = {
  skill: { competence: 0.65, drive: 0.15 },
  consistency: { competence: 0.55, drive: -0.45 },
  attention: { competence: 0.60, drive: -0.35 },
  endurance: { competence: 0.35, drive: -0.50 },
  aggressiveness: { competence: 0.10, drive: 0.75 },
  correctionAwareness: { competence: 0.60, drive: -0.20 },
}

const TRAIT_NAMES = Object.keys(LOADINGS)

// ── Styles ──────────────────────────────────────────────────────────────────
//
// `traits[t] = { mean, spread }`
//   mean   where this style centres the trait, in (0,1)
//   spread how wide, on the logit scale. 0.85 puts most of a style within about
//          ±0.13 of its mean; 1.0 spreads them noticeably wider.
//
// `params[p] = { range: [lo, hi], drive: { trait: weight }, median?, gain? }`
//   Where in `range` a person lands is decided by the driving traits — see
//   position() in traits.js. Negative weight means "more of this trait puts you
//   lower in the range". Nobody ever lands outside `range`, however unusual.
//   `median` moves the whole population's centre without touching the bounds;
//   `gain` narrows how much of the range gets used.
//
// The between-style differences live in the ranges. The within-style
// differences come from the traits. That split is deliberate: it is what lets
// two styles be clearly different on average and still overlap heavily, which
// is how kinds of people actually work.

const STYLES = {
  'skilled-steady': {
    id: 'skilled-steady',
    name: '熟练稳定型',
    englishName: 'Skilled Steady',
    tagline: '节奏稳定、熟练组合快、错误较少',
    traits: {
      skill: { mean: 0.82, spread: 0.85 },
      consistency: { mean: 0.80, spread: 0.85 },
      attention: { mean: 0.74, spread: 0.90 },
      endurance: { mean: 0.74, spread: 0.90 },
      aggressiveness: { mean: 0.45, spread: 1.00 },
      correctionAwareness: { mean: 0.78, spread: 0.90 },
    },
    params: {
      motorMean: { range: [88, 150], drive: { skill: -0.62, aggressiveness: -0.38 } },
      // Specified as "median 0.07, range 0.04~0.12" — below the mid-point, so
      // the median is stated rather than left to fall where it may.
      localVariance: { range: [0.04, 0.12], median: 0.07, drive: { consistency: -0.62, skill: -0.38 } },
      paceAutocorrelation: { range: [0.90, 0.97], drive: { consistency: 0.75, endurance: 0.25 } },
      warmupLength: { range: [15, 40], drive: { skill: -0.60, attention: -0.40 } },
      warmupSlowdown: { range: [0.05, 0.18], drive: { skill: -0.65, endurance: -0.35 } },
      fatigue: { range: [0.04, 0.13], drive: { endurance: -0.75, aggressiveness: 0.25 } },
      typoRate: { range: [0.005, 0.022], drive: { attention: -0.45, skill: -0.35, aggressiveness: 0.20 } },
      thinkingRate: { range: [0.02, 0.07], drive: { skill: -0.55, attention: 0.45 } },
      commaPause: { range: [150, 400], drive: { skill: -0.55, aggressiveness: -0.45 } },
      periodPause: { range: [350, 850], drive: { skill: -0.55, aggressiveness: -0.45 } },
      longThinkRate: { range: [0.002, 0.010], drive: { skill: -0.60, attention: 0.40 } },
      correctionLatency: { range: [0.2, 2.0], drive: { correctionAwareness: -0.65, attention: -0.35 } },
      detectRate: { range: [0.55, 0.92], drive: { correctionAwareness: 0.65, attention: 0.35 } },
      burstRate: { range: [0.03, 0.13], drive: { aggressiveness: 0.60, skill: 0.40 } },
      dwellMean: { range: [66, 104], drive: { skill: -0.60, aggressiveness: -0.40 } },
      dwellSigma: { range: [0.20, 0.30], drive: { consistency: -1.0 } },
    },
    // Multipliers on the interval for a pair or word typed as one learned
    // movement. Lower is faster; "strong" for every level of chunking.
    chunk: {
      bigram: { range: [0.76, 0.90], drive: { skill: -1.0 } },
      trigram: { range: [0.70, 0.86], drive: { skill: -1.0 } },
      word: { range: [0.66, 0.84], drive: { skill: -1.0 } },
    },
    // Shares of each error type. Sampled inside these ranges, then normalised;
    // `premature` is the "other" bucket and takes whatever is left.
    errorMix: {
      adjacent: { range: [0.30, 0.45], drive: { skill: -1.0 } },
      transpose: { range: [0.25, 0.40], drive: { aggressiveness: 1.0 } },
      omission: { range: [0.10, 0.20], drive: { attention: -1.0 } },
      duplicate: { range: [0.05, 0.15], drive: { aggressiveness: 1.0 } },
    },
  },

  'thoughtful-rhythmic': {
    id: 'thoughtful-rhythmic',
    name: '思考节奏型',
    englishName: 'Thoughtful Rhythmic',
    tagline: '连续输入与自然停顿并存',
    recommended: true,
    traits: {
      skill: { mean: 0.55, spread: 0.95 },
      consistency: { mean: 0.50, spread: 0.95 },
      attention: { mean: 0.56, spread: 0.95 },
      endurance: { mean: 0.50, spread: 0.95 },
      aggressiveness: { mean: 0.45, spread: 1.00 },
      correctionAwareness: { mean: 0.55, spread: 0.95 },
    },
    params: {
      motorMean: { range: [95, 190], drive: { skill: -0.62, aggressiveness: -0.38 } },
      localVariance: { range: [0.09, 0.19], drive: { consistency: -0.62, skill: -0.38 } },
      paceAutocorrelation: { range: [0.86, 0.95], drive: { consistency: 0.75, endurance: 0.25 } },
      warmupLength: { range: [25, 70], drive: { skill: -0.60, attention: -0.40 } },
      warmupSlowdown: { range: [0.10, 0.30], drive: { skill: -0.65, endurance: -0.35 } },
      fatigue: { range: [0.07, 0.22], drive: { endurance: -0.75, aggressiveness: 0.25 } },
      typoRate: { range: [0.012, 0.040], drive: { attention: -0.45, skill: -0.35, aggressiveness: 0.20 } },
      thinkingRate: { range: [0.05, 0.16], drive: { skill: -0.55, attention: 0.45 } },
      commaPause: { range: [200, 650], drive: { skill: -0.55, aggressiveness: -0.45 } },
      periodPause: { range: [500, 1400], drive: { skill: -0.55, aggressiveness: -0.45 } },
      // "Occasional", and the reason this style reads as thinking rather than
      // merely slow: the long stops are what a reader notices.
      longThinkRate: { range: [0.006, 0.028], drive: { skill: -0.60, attention: 0.40 } },
      correctionLatency: { range: [0.5, 3.2], drive: { correctionAwareness: -0.65, attention: -0.35 } },
      detectRate: { range: [0.45, 0.85], drive: { correctionAwareness: 0.65, attention: 0.35 } },
      burstRate: { range: [0.06, 0.20], drive: { aggressiveness: 0.60, skill: 0.40 } },
      dwellMean: { range: [70, 112], drive: { skill: -0.60, aggressiveness: -0.40 } },
      dwellSigma: { range: [0.23, 0.34], drive: { consistency: -1.0 } },
    },
    chunk: {
      bigram: { range: [0.82, 0.94], drive: { skill: -1.0 } },
      trigram: { range: [0.78, 0.92], drive: { skill: -1.0 } },
      word: { range: [0.74, 0.90], drive: { skill: -1.0 } },
    },
    errorMix: {
      adjacent: { range: [0.30, 0.50], drive: { skill: -1.0 } },
      transpose: { range: [0.15, 0.30], drive: { aggressiveness: 1.0 } },
      omission: { range: [0.10, 0.20], drive: { attention: -1.0 } },
      duplicate: { range: [0.05, 0.15], drive: { aggressiveness: 1.0 } },
    },
  },

  'fast-bursty': {
    id: 'fast-bursty',
    name: '爆发易错型',
    englishName: 'Fast Bursty',
    tagline: '短时间输入很快，波动和纠错更多',
    traits: {
      skill: { mean: 0.68, spread: 0.90 },
      consistency: { mean: 0.30, spread: 0.95 },
      attention: { mean: 0.38, spread: 0.95 },
      endurance: { mean: 0.35, spread: 0.95 },
      aggressiveness: { mean: 0.85, spread: 0.85 },
      correctionAwareness: { mean: 0.52, spread: 0.95 },
    },
    params: {
      motorMean: { range: [78, 145], drive: { skill: -0.62, aggressiveness: -0.38 } },
      localVariance: { range: [0.13, 0.25], drive: { consistency: -0.62, skill: -0.38 } },
      paceAutocorrelation: { range: [0.80, 0.92], drive: { consistency: 0.75, endurance: 0.25 } },
      warmupLength: { range: [8, 35], drive: { skill: -0.60, attention: -0.40 } },
      warmupSlowdown: { range: [0.03, 0.18], drive: { skill: -0.65, endurance: -0.35 } },
      fatigue: { range: [0.10, 0.30], drive: { endurance: -0.75, aggressiveness: 0.25 } },
      typoRate: { range: [0.025, 0.070], drive: { attention: -0.45, skill: -0.35, aggressiveness: 0.20 } },
      thinkingRate: { range: [0.03, 0.10], drive: { skill: -0.55, attention: 0.45 } },
      commaPause: { range: [120, 450], drive: { skill: -0.55, aggressiveness: -0.45 } },
      periodPause: { range: [350, 1000], drive: { skill: -0.55, aggressiveness: -0.45 } },
      longThinkRate: { range: [0.003, 0.014], drive: { skill: -0.60, attention: 0.40 } },
      correctionLatency: { range: [0.3, 2.6], drive: { correctionAwareness: -0.65, attention: -0.35 } },
      detectRate: { range: [0.50, 0.90], drive: { correctionAwareness: 0.65, attention: 0.35 } },
      // Bursting is the defining behaviour, so the floor is high: even the
      // calmest person drawn from this style still runs in bursts.
      burstRate: { range: [0.18, 0.42], drive: { aggressiveness: 0.60, skill: 0.40 } },
      dwellMean: { range: [60, 98], drive: { skill: -0.60, aggressiveness: -0.40 } },
      dwellSigma: { range: [0.26, 0.38], drive: { consistency: -1.0 } },
    },
    chunk: {
      bigram: { range: [0.72, 0.88], drive: { skill: -1.0 } },
      trigram: { range: [0.68, 0.84], drive: { skill: -1.0 } },
      word: { range: [0.66, 0.84], drive: { skill: -1.0 } },
    },
    errorMix: {
      adjacent: { range: [0.20, 0.40], drive: { skill: -1.0 } },
      transpose: { range: [0.25, 0.45], drive: { aggressiveness: 1.0 } },
      omission: { range: [0.05, 0.15], drive: { attention: -1.0 } },
      duplicate: { range: [0.10, 0.25], drive: { aggressiveness: 1.0 } },
    },
  },
}

const DEFAULT_STYLE = 'thoughtful-rhythmic'

/** The three styles as the UI wants them: no parameters, just who they are. */
function listStyles() {
  return Object.values(STYLES).map((s) => ({
    id: s.id,
    name: s.name,
    englishName: s.englishName,
    tagline: s.tagline,
    recommended: !!s.recommended,
  }))
}

function getStyle(id) {
  return STYLES[id] || STYLES[DEFAULT_STYLE]
}

module.exports = { STYLES, LOADINGS, TRAIT_NAMES, DEFAULT_STYLE, listStyles, getStyle }
