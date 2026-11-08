'use strict'

const { RandomSource } = require('./random')
const { SENTENCE_END, CLAUSE_END, atWordBoundary } = require('./text')

// [工程假设] Category probabilities and log-normal shapes are provisional.
// The cited keystroke studies do not give transferable five-category targets.
// Each category has a different tail; these are not research acceptance ranges.
const CLASSES = Object.freeze({
  reading: { probability: 0.78, median: 430, sigma: 0.60, min: 160, max: 4500 },
  word: { probability: 0.23, median: 550, sigma: 0.78, min: 180, max: 6500 },
  symbol: { probability: 0.33, median: 610, sigma: 0.82, min: 200, max: 7500 },
  review: { probability: 0.72, median: 1050, sigma: 0.95, min: 350, max: 11000 },
  attention: { probability: 0.025, median: 2300, sigma: 1.10, min: 700, max: 15000 },
})

// [工程假设] A measured stop at a line break: the population's reading-after-
// a-line-break shape (reading ×1.5), with room for a long think.
const LINE_STOP = Object.freeze({ ...CLASSES.reading, median: CLASSES.reading.median * 1.5, max: CLASSES.review.max })
const LETTER = /^[A-Za-z]$/

function kindAt(chars, i, wordLength) {
  const ch = chars[i], prev = chars[i - 1]
  if (ch === '\n' && chars[i + 1] === '\n') return 'review'
  if (prev === '\n' || SENTENCE_END.has(prev) || CLAUSE_END.has(prev)) return 'reading'
  const symbol = (c) => typeof c === 'string' && /^[0-9@$#%&*+=_\/\\-]$/.test(c)
  if (symbol(ch) && !symbol(prev)) return 'symbol'
  if (/^[A-Za-z]$/.test(ch) && !/^[A-Za-z]$/.test(prev) && wordLength >= 8) return 'word'
  return atWordBoundary(prev) ? 'attention' : null
}

/**
 * A measured person's own stop at this position, if there is one: before a
 * line break, after one, or after a comma or full stop.
 * @returns {{ probability: number, median: number, own: boolean }|null}
 */
function personalStopAt(chars, i, stops) {
  if (!stops) return null
  const ch = chars[i], prev = chars[i - 1]
  const stop = ch === '\n' && chars[i + 1] !== '\n' ? stops.lineEnd
    : prev === '\n' && chars[i - 2] !== '\n' ? stops.lineStart
      : SENTENCE_END.has(prev) ? stops.period
        : CLAUSE_END.has(prev) ? stops.comma : null
  return stop ? { ...stop, own: ch === '\n' || prev === '\n' } : null
}

function createPausePlanner({ seed, chars, timed, profile, pace }) {
  const rng = new RandomSource(seed).fork('classified-pauses')
  return function pauseAt(i, wordLength, insideCommit, timeState) {
    if (insideCommit) return null
    const own = personalStopAt(chars, i, profile.stops)
    // Ending a line is not a class of its own for the population, only for
    // someone measured stopping there.
    let kind = own && chars[i] === '\n' ? 'reading' : kindAt(chars, i, wordLength)
    // A measured person also stops between two letters of one word, thinking
    // what comes next. It is attention, only somewhere the population is not.
    const midWord = !kind && profile.midWordStop && LETTER.test(chars[i]) && LETTER.test(chars[i - 1])
    if (midWord) kind = 'attention'
    if (!kind) return null
    const spec = CLASSES[kind]
    const local = rng.fork(`position-${i}`).fork(midWord ? 'mid-word' : kind)
    // Reference clock is seed/text-position based: incidence changes smoothly
    // over a session but not discontinuously when requested speed changes 1ms.
    const course = timed.at(i * 220, i * 220)
    const baseProbability = midWord ? profile.midWordStop.probability
      : kind === 'reading' && own ? own.probability
        : kind === 'attention' ? profile.attentionProbability ?? spec.probability
          : kind === 'word' ? profile.wordProbability ?? spec.probability : spec.probability
    const probability = Math.min(0.98, baseProbability *
      (1 + 0.16 * course.warmup + 0.34 * course.fatigue))
    if (!local.bool(probability)) return null
    let median = spec.median
    if (midWord) median = profile.midWordStop.median
    else if (kind === 'attention') median = profile.attentionPause ?? median
    if (kind === 'reading' && own) median = own.median
    else if (kind === 'reading') {
      if (SENTENCE_END.has(chars[i - 1])) median = profile.periodPause ?? median
      else if (CLAUSE_END.has(chars[i - 1])) median = profile.commaPause ?? median
    }
    let ms = local.logNormal({ median, sigma: spec.sigma })
    ms = Math.max(spec.min, Math.min(own?.own ? LINE_STOP.max : spec.max, ms))
    // [工程假设] Reading after a line break needs more look-ahead than after a
    // clause; a blank line is a paragraph transition, not another comma. A
    // measured line-break stop already is that look-ahead.
    if (kind === 'reading' && chars[i - 1] === '\n' && !own?.own) {
      ms *= chars[i - 2] === '\n' ? 2.2 : 1.5
    }
    const speedScale = kind === 'attention' ? pace.longThinkScale : pace.pauseScale
    const length = Math.max(1, Math.round(ms * speedScale * profile.pauseScale * (timeState?.pauseMul || 1)))
    return { kind, ms: length }
  }
}

module.exports = { CLASSES, LINE_STOP, kindAt, createPausePlanner }
