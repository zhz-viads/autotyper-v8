'use strict'

// Sequences the hand has stopped spelling out.
//
// Geometry explains how long it takes to move a finger from one key to
// another. It does not explain why `the` is faster than `teh` when the fingers
// travel identically, or why a practised typist produces `tion` at a rate their
// own same-finger transitions say is impossible. Frequent sequences stop being
// executed as individual keystrokes and start being executed as one learned
// movement, planned in advance and run open-loop. That is a separate effect
// from key distance and it multiplies on top of it.
//
// The v6 model had the first third of this: 78 common bigrams, one flat 18%
// discount. Two things were missing, and both are why prose still read as
// slightly mechanical. Trigrams are chunked more strongly than bigrams — `the`
// is not `th` plus a discounted `e`, it is one unit — and whole common words
// are chunked more strongly again, which is why the top hundred words of
// English come out faster than their letters can account for.
//
// Compounding is capped. Three layers of discount on the last letter of a
// common word inside a common trigram would otherwise reach a speed no hand
// produces, and a floor is a more honest way to say that than pretending the
// layers are independent.
//
// Consumes no randomness — a pure lookup over the text, like fingers.js, so
// wiring it in moves nothing in the RNG stream. Per-typist variation arrives as
// the `speedup` argument, which the planner takes from the profile it already
// sampled.

/**
 * Letter pairs frequent enough to be run as one movement. Frequency ordering
 * from the Google Books English corpus; the cut is at roughly 0.15% of all
 * bigrams, which is where the measured advantage stops being distinguishable
 * from noise.
 */
const BIGRAMS = new Set([
  'th', 'he', 'in', 'er', 'an', 're', 'on', 'at', 'en', 'nd', 'ti', 'es', 'or',
  'te', 'of', 'ed', 'is', 'it', 'al', 'ar', 'st', 'to', 'nt', 'ng', 'se', 'ha',
  'as', 'ou', 'io', 'le', 've', 'co', 'me', 'de', 'hi', 'ri', 'ro', 'ic', 'ne',
  'ea', 'ra', 'ce', 'li', 'ch', 'll', 'be', 'ma', 'si', 'om', 'ur', 'ca', 'el',
  'ta', 'la', 'ns', 'di', 'fo', 'ho', 'pe', 'ec', 'pr', 'no', 'ct', 'us', 'ac',
  'ot', 'il', 'tr', 'ly', 'nc', 'et', 'ut', 'ss', 'so', 'rs', 'un', 'lo', 'wa',
])

/** The same idea one level up, where the chunking is stronger. */
const TRIGRAMS = new Set([
  'the', 'and', 'ing', 'ion', 'tio', 'ent', 'ati', 'for', 'her', 'ter',
  'hat', 'tha', 'ere', 'con', 'res', 'ver', 'all', 'ons', 'nce', 'men',
  'ith', 'ted', 'ers', 'pro', 'thi', 'wit', 'are', 'ess', 'not', 'ive',
  'was', 'ect', 'rea', 'com', 'eve', 'per', 'int', 'est', 'sta', 'cti',
  'ica', 'ist', 'ear', 'ain', 'one', 'our', 'iti', 'rat', 'oth', 'ell',
  'ort', 'ide', 'ust', 'ance', 'ment', 'tion',
].filter((t) => t.length === 3))

/**
 * Words typed as a single unit rather than assembled from letters. Roughly the
 * hundred most frequent words of written English, which between them are about
 * half of all running text — so this layer applies far more often than its
 * size suggests.
 */
const COMMON_WORDS = new Set([
  'the', 'be', 'to', 'of', 'and', 'a', 'in', 'that', 'have', 'i',
  'it', 'for', 'not', 'on', 'with', 'he', 'as', 'you', 'do', 'at',
  'this', 'but', 'his', 'by', 'from', 'they', 'we', 'say', 'her', 'she',
  'or', 'an', 'will', 'my', 'one', 'all', 'would', 'there', 'their', 'what',
  'so', 'up', 'out', 'if', 'about', 'who', 'get', 'which', 'go', 'me',
  'when', 'make', 'can', 'like', 'time', 'no', 'just', 'him', 'know', 'take',
  'people', 'into', 'year', 'your', 'good', 'some', 'could', 'them', 'see', 'other',
  'than', 'then', 'now', 'look', 'only', 'come', 'its', 'over', 'think', 'also',
  'back', 'after', 'use', 'two', 'how', 'our', 'work', 'first', 'well', 'way',
  'even', 'new', 'want', 'because', 'any', 'these', 'give', 'day', 'most', 'us',
  'is', 'was', 'are', 'were', 'been', 'has', 'had', 'said', 'more', 'very',
])

/** Fallback discount when the caller has no profile to draw one from. */
const BIGRAM_SPEEDUP = 0.82

// How much more strongly the larger units chunk, expressed as a share of the
// bigram discount so that a slow, unpractised typist (small discount) gets a
// proportionally small advantage at every level rather than an implausibly
// large one at the top.
const TRIGRAM_GAIN = 1.30
const WORD_GAIN = 0.50

// Floor on the combined discount. Reached only where all three layers land at
// once, which is exactly where treating them as independent stops being true.
const FLOOR = 0.60

const isLetter = (ch) => ch.length === 1 && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))
const isWordChar = (ch) => isLetter(ch) || ch === "'"

/**
 * Per-character chunk multipliers for a whole text.
 *
 * Computed in one pass up front rather than looked up per keystroke, because
 * the word layer needs to know where the word ends before it can decide
 * anything about its second character.
 *
 * @param {string[]} chars     text split by code point
 * @param {{ speedup?: number }} [opts]  this typist's bigram discount
 * @returns {Float64Array} multiplier on the interval before each character
 */
function planChunks(chars, opts = {}) {
  const s = opts.speedup ?? BIGRAM_SPEEDUP
  const bi = s
  const tri = 1 - (1 - s) * TRIGRAM_GAIN
  const word = 1 - (1 - s) * WORD_GAIN

  const out = new Float64Array(chars.length)
  out.fill(1)
  if (chars.length === 0) return out

  // Word layer. The first character of the word is excluded: recognising the
  // word and launching the movement happens before it, not during it, and the
  // planner already has a word-start cost of its own.
  for (let i = 0; i < chars.length;) {
    if (!isWordChar(chars[i])) { i++; continue }
    let end = i
    while (end < chars.length && isWordChar(chars[end])) end++
    if (COMMON_WORDS.has(chars.slice(i, end).join('').toLowerCase())) {
      for (let k = i + 1; k < end; k++) out[k] *= word
    }
    i = end
  }

  // N-gram layer. A trigram supersedes the bigram inside it rather than
  // stacking with it — the whole point of a trigram being one unit is that its
  // last two characters are not separately planned.
  for (let i = 1; i < chars.length; i++) {
    if (!isLetter(chars[i]) || !isLetter(chars[i - 1])) continue
    if (i >= 2 && isLetter(chars[i - 2]) &&
        TRIGRAMS.has((chars[i - 2] + chars[i - 1] + chars[i]).toLowerCase())) {
      out[i] *= tri
      continue
    }
    if (BIGRAMS.has((chars[i - 1] + chars[i]).toLowerCase())) out[i] *= bi
  }

  for (let i = 0; i < out.length; i++) if (out[i] < FLOOR) out[i] = FLOOR
  return out
}

/**
 * Single-pair discount, kept for callers that only have two characters in hand.
 * Same answer as the bigram layer of planChunks.
 */
function bigramFactor(prev, ch, speedup = BIGRAM_SPEEDUP) {
  return BIGRAMS.has((String(prev) + String(ch)).toLowerCase()) ? speedup : 1
}

module.exports = {
  planChunks,
  bigramFactor,
  BIGRAMS,
  TRIGRAMS,
  COMMON_WORDS,
  BIGRAM_SPEEDUP,
  TRIGRAM_GAIN,
  WORD_GAIN,
  FLOOR,
}
