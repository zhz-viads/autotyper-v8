'use strict'

// Deliberate mistakes, for when you want the output to look typed rather than
// pasted. Off by default: it is the one feature that is at odds with "100%
// accuracy" during typing — the *final* text is always identical, but the
// keystroke stream contains wrong characters and backspaces on the way there.
//
// v5 inserted one random letter and immediately deleted it, which is not how
// people mistype. Real errors are overwhelmingly adjacent-key slips,
// transpositions, and doubled letters — and they usually go unnoticed for a
// character or two before the hand goes back to fix them.

const { neighborsOf, keyForChar } = require('./keyboard-map')
const { createRng } = require('./model/random')
const { isIdeograph } = require('./model/text')

const NO_TYPO_BEFORE = 2 // let a couple of characters land before slipping up

// Chinese goes wrong somewhere else entirely. There is no adjacent key to slip
// onto: the pinyin is invisible while you type it and what lands on screen is
// whichever candidate the IME picked. So the mistake is a *word* mistake —
// the wrong homophone commits, and you see it only after it appears.
//
// Same-sound characters that IMEs routinely offer in the wrong order. Listed
// one way and mirrored at load, so 的→得 and 得→的 are both reachable.
const HOMOPHONE_PAIRS = [
  ['的', '得'], ['的', '地'], ['得', '地'],
  ['在', '再'], ['做', '作'], ['他', '她'], ['她', '它'], ['他', '它'],
  ['那', '哪'], ['以', '已'], ['像', '象'], ['有', '又'], ['是', '事'],
  ['时', '识'], ['和', '合'], ['到', '道'], ['就', '旧'], ['说', '硕'],
  ['个', '各'], ['来', '莱'], ['里', '理'], ['这', '着'], ['要', '药'],
  ['会', '汇'], ['能', '嫩'], ['多', '夺'], ['对', '队'], ['还', '孩'],
  ['看', '刊'], ['想', '响'], ['知', '之'], ['道', '到'], ['听', '厅'],
  ['意', '义'], ['经', '精'], ['自', '字'], ['己', '几'], ['成', '城'],
  ['起', '气'], ['声', '生'], ['心', '新'], ['向', '像'], ['明', '名'],
  ['行', '形'], ['体', '题'], ['面', '免'], ['间', '简'], ['直', '值'],
]

const HOMOPHONES = new Map()
for (const [a, b] of HOMOPHONE_PAIRS) {
  if (!HOMOPHONES.has(a)) HOMOPHONES.set(a, [])
  if (!HOMOPHONES.has(b)) HOMOPHONES.set(b, [])
  HOMOPHONES.get(a).push(b)
  HOMOPHONES.get(b).push(a)
}

function uniform(rng, lo, hi) {
  return Math.round(lo + rng() * (hi - lo))
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length) % arr.length]
}

/** A character we're willing to mistype: modelled key, not whitespace. */
function typeable(ch) {
  if (!ch || ch === '\n' || ch === '\t') return false
  const k = keyForChar(ch)
  return !!k && k.key !== ' '
}

/**
 * Plan the mistakes.
 *
 * @param {string[]} chars   text split by code point
 * @param {object} opts      { rate, rates, seed }
 * @returns {Map<number, { ops: Array, skip: number, kind: string }>}
 *          Keyed by the source index the mistake starts at. `ops` replaces the
 *          normal keystroke for that index; `skip` is how many *additional*
 *          source characters the ops already cover.
 */
function planTypos(chars, opts = {}) {
  const { rate = 0.10, seed = (Math.random() * 0xffffffff) >>> 0 } = opts
  const rng = createRng(seed ^ 0x5bf03635)
  const events = new Map()

  const rates = opts.rates
  const hasTimedRate = rates && rates.length && Array.from(rates).some((x) => x > 0)
  if (rate <= 0 && !hasTimedRate) return events

  // Some days you are sloppier than others. Like every other constant in the
  // human model, the error rate is drawn per run rather than fixed.
  const sessionMul = 0.78 + rng() * 0.5
  const rateAt = (i) => Math.max(0, Math.min(0.5,
    (rates && Number.isFinite(rates[i]) ? rates[i] : rate) * sessionMul))

  const { groupStart, groupLen } = opts

  let i = NO_TYPO_BEFORE
  while (i < chars.length - 1) {
    // A Chinese mistake belongs to a whole word and can only happen at the
    // moment that word commits, so it is only ever considered at a word start.
    const inWord = groupStart && groupStart[i] ? groupLen[i] : 0
    if (inWord) {
      // The rate is per candidate keystroke, but a Chinese word is one decision
      // covering several characters — rolled per word it would be three times
      // rarer than the same rate in English. Scale by the word length so the
      // two languages come out at a comparable density of visible mistakes.
      if (rng() < Math.min(0.6, rateAt(i) * inWord)) {
        const ev = buildWordEvent(chars, i, inWord, rng)
        if (ev) {
          events.set(i, ev)
          i += ev.skip + 1 + NO_TYPO_BEFORE
          continue
        }
      }
      i += inWord // never start a mistake inside a committed word
      continue
    }

    if (rng() >= rateAt(i) || !typeable(chars[i])) { i++; continue }

    const ev = buildEvent(chars, i, rng)
    if (!ev) { i++; continue }

    events.set(i, ev)
    i += ev.skip + 1 + NO_TYPO_BEFORE // don't stack mistakes back to back
  }
  return events
}

/**
 * Extra milliseconds the mistakes add to a run.
 *
 * Each event replaces the keystrokes for `skip + 1` source characters with its
 * own `ops`, so the cost is the ops' own delays and holds minus the schedule
 * those characters would have used.
 */
function typoOverheadMs(delays, dwells, typos) {
  let extra = 0
  for (const [i, ev] of typos) {
    for (let k = 1; k < ev.ops.length; k++) extra += ev.ops[k].delay || 0
    // Every op is a keystroke, and every keystroke is held down.
    extra += (ev.ops.length - (ev.skip + 1)) * (dwells[i] || 0)
    for (let k = 1; k <= ev.skip; k++) extra -= delays[i + k] || 0
  }
  return Math.max(0, Math.round(extra))
}

function buildEvent(chars, i, rng) {
  const roll = rng()
  if (roll < 0.6) return buildNeighbor(chars, i, rng)
  if (roll < 0.85) return buildTranspose(chars, i, rng)
  return buildDouble(chars, i, rng)
}

/**
 * Hit the key next door, notice `lag` characters later, backspace and redo.
 */
function buildNeighbor(chars, i, rng) {
  const near = neighborsOf(chars[i])
  if (!near.length) return null

  const maxLag = Math.min(2, chars.length - 1 - i)
  let lag = 0
  const r = rng()
  if (r > 0.45 && maxLag >= 1) lag = 1
  if (r > 0.8 && maxLag >= 2) lag = 2

  const window = chars.slice(i, i + lag + 1)
  if (!window.every(typeable)) return null

  const wrong = pick(rng, near)
  if (wrong === chars[i]) return null

  const ops = [{ ch: wrong, delay: 0 }]
  for (let k = 1; k <= lag; k++) {
    ops.push({ ch: chars[i + k], delay: uniform(rng, 60, 150) })
  }
  // The pause where they spot it.
  ops.push({ back: true, delay: uniform(rng, 130, 420) })
  for (let k = 1; k <= lag; k++) {
    ops.push({ back: true, delay: uniform(rng, 40, 95) })
  }
  for (let k = 0; k <= lag; k++) {
    ops.push({ ch: chars[i + k], delay: uniform(rng, 55, 130) })
  }
  return { ops, skip: lag, kind: 'neighbor' }
}

/** Type the next two characters in the wrong order, then fix both. */
function buildTranspose(chars, i, rng) {
  const a = chars[i]
  const b = chars[i + 1]
  if (!typeable(a) || !typeable(b) || a === b) return null

  const ops = [
    { ch: b, delay: 0 },
    { ch: a, delay: uniform(rng, 45, 110) },
    { back: true, delay: uniform(rng, 150, 450) },
    { back: true, delay: uniform(rng, 40, 90) },
    { ch: a, delay: uniform(rng, 60, 140) },
    { ch: b, delay: uniform(rng, 55, 120) },
  ]
  return { ops, skip: 1, kind: 'transpose' }
}

/**
 * A Chinese word commits with the wrong character in it.
 *
 * The whole word appears at once — that is what an IME commit is — so the
 * mistake is invisible until it is on screen. Then the hand goes back: delete
 * from the end of the word to the bad character, and retype from there.
 *
 * Two flavours: fix just the tail from the bad character (the common case), or
 * scrap the whole word and pick again. Both leave the correct text behind.
 */
function buildWordEvent(chars, i, len, rng) {
  const word = chars.slice(i, i + len)
  if (word.length < 1 || !word.every((c) => isIdeograph(c.codePointAt(0)))) return null

  // Which characters of this word could plausibly come out wrong?
  const options = []
  for (let j = 0; j < word.length; j++) {
    const alts = HOMOPHONES.get(word[j])
    if (alts && alts.length) options.push({ j, alts })
  }
  if (!options.length) return null

  const chosen = pick(rng, options)
  const wrong = pick(rng, chosen.alts)
  if (wrong === word[chosen.j]) return null

  // The word commits: characters land together, near-instantly.
  const ops = []
  for (let j = 0; j < word.length; j++) {
    ops.push({ ch: j === chosen.j ? wrong : word[j], delay: j === 0 ? 0 : uniform(rng, 15, 40) })
  }

  // Reading it back and spotting the wrong character.
  const wholeWord = rng() < 0.35
  const from = wholeWord ? 0 : chosen.j
  const deletes = word.length - from

  ops.push({ back: true, delay: uniform(rng, 220, 700) })
  for (let k = 1; k < deletes; k++) ops.push({ back: true, delay: uniform(rng, 45, 110) })

  // Retyping: the pinyin goes in again before anything reappears.
  for (let j = from; j < word.length; j++) {
    ops.push({ ch: word[j], delay: j === from ? uniform(rng, 260, 620) : uniform(rng, 15, 40) })
  }

  return { ops, skip: len - 1, kind: wholeWord ? 'reselect-word' : 'wrong-homophone' }
}

/** Bounce the key — type it twice, delete one. */
function buildDouble(chars, i, rng) {
  const a = chars[i]
  const ops = [
    { ch: a, delay: 0 },
    { ch: a, delay: uniform(rng, 25, 70) },
    { back: true, delay: uniform(rng, 120, 380) },
  ]
  return { ops, skip: 0, kind: 'double' }
}

module.exports = { planTypos, typoOverheadMs, HOMOPHONES }
