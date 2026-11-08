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
const { createRng, RandomSource } = require('./model/random')
const { isIdeograph } = require('./model/text')

const NO_TYPO_BEFORE = 2 // let a couple of characters land before slipping up
const PERSONAL_QUIET = 1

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

const latin = (ch) => typeof ch === 'string' && /^[A-Za-z]$/.test(ch)
const upper = (ch) => latin(ch) && ch === ch.toUpperCase()
const lower = (ch) => latin(ch) && ch === ch.toLowerCase()

function availableLag(chars, i, max = 6) {
  let lag = 0
  while (lag < max && latin(chars[i + lag + 1])) lag++
  return lag
}

function sampleDetectionLag(source, maxLag, habits = null) {
  // A measured person notices at their own distance: geometric around their
  // mean, mixed with the population by how much of them is known.
  if (habits && habits.detectionLag !== null && source.fork('own-lag').next() < habits.weight) {
    const q = habits.detectionLag / (1 + habits.detectionLag)
    const own = Math.floor(Math.log(1 - source.fork('own-lag-length').next()) / Math.log(q || 1e-9))
    return Math.min(Math.max(0, own), maxLag)
  }
  // [研究数据] Crump & Logan 2013, experiment 3, corrected-error location:
  // 50% immediate, 22% after one key, 12% after two, 5% after three,
  // 11% after four or more. DOI: 10.1037/a0030014. A word boundary can
  // truncate the sampled lag; those constrained cases are reported separately.
  const u = source.next()
  const sampled = u < 0.50 ? 0 : u < 0.72 ? 1 : u < 0.84 ? 2 : u < 0.89 ? 3 : 4 + source.int(0, 2)
  return Math.min(sampled, maxLag)
}

function noticeDelay(source) {
  // [工程假设] Release-to-next-down draw; the previous hold is added by the
  // schedule. Median 310ms gives a down-to-down IKI near the 469ms mean in
  // Crump & Logan 2013's corrected-error sample. A single published mean
  // cannot identify the spread or full onset-to-correction latency.
  return Math.round(Math.max(120, Math.min(1400, source.logNormal({ median: 310, sigma: 0.55 }))))
}

function backspaceDelay(source) {
  // [工程假设] Repeated Backspaces are usually quicker than ordinary movement;
  // no portable numeric free-text distribution was verified.
  return source.int(35, 75)
}

function appendCorrection(ops, backCount, redo, source) {
  if (backCount <= 0) return null
  ops.push({ back: true, delay: noticeDelay(source.fork('notice')) })
  for (let k = 1; k < backCount; k++) ops.push({ back: true, delay: backspaceDelay(source.fork(`back-${k}`)) })
  // [工程假设] Retyped-key gaps remain provisional at 55–130ms.
  for (let k = 0; k < redo.length; k++) ops.push({ ch: redo[k], delay: source.fork(`redo-${k}`).int(55, 130) })
  return ops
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
  const behaviorRoot = new RandomSource(seed).fork('error-behavior')
  const events = new Map()

  const rates = opts.rates
  const hasTimedRate = rates && rates.length && Array.from(rates).some((x) => x > 0)
  if (rate <= 0 && !hasTimedRate) return events

  // Some days you are sloppier than others. Like every other constant in the
  // human model, the error rate is drawn per run rather than fixed.
  const sessionMul = 0.78 + rng() * 0.5
  // A measured person misses some letters more than others, and some only
  // after a particular letter.
  const habits = opts.habits || null
  const keyWeight = (i) => {
    const ch = chars[i]
    if (!habits || !latin(ch)) return 1
    let w = habits.keyWeights?.[ch.toLowerCase()] ?? 1
    if (habits.pairWeights && latin(chars[i - 1])) w *= habits.pairWeights[chars[i - 1].toLowerCase() + ch.toLowerCase()] ?? 1
    return w
  }
  const rateAt = (i) => Math.max(0, Math.min(0.5,
    (rates && Number.isFinite(rates[i]) ? rates[i] : rate) * sessionMul * keyWeight(i)))
  // The habits wear the same way the slips do: more of them late in a run.
  const wornAt = (i) => rate > 0 && rates && Number.isFinite(rates[i]) ? rates[i] / rate : 1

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

    // Two personal habits that start a word: second thoughts about its first
    // letters, and Shift still down for the letter after a capital.
    const wordStart = latin(chars[i]) && !latin(chars[i - 1])
    if (wordStart && habits?.restart > 0 &&
        behaviorRoot.fork(`restart-roll-${i}`).next() < habits.restart * wornAt(i)) {
      const ev = buildRestart(chars, i, behaviorRoot.fork(`restart-${i}`), habits)
      if (ev) {
        events.set(i, atOwnPace(ev, habits))
        i += ev.skip + 1 + NO_TYPO_BEFORE
        continue
      }
    }
    if (wordStart && habits?.shiftCarry > 0 && upper(chars[i]) && lower(chars[i + 1]) &&
        behaviorRoot.fork(`shift-carry-roll-${i}`).next() < habits.shiftCarry * wornAt(i)) {
      const ev = buildShiftCarry(chars, i, behaviorRoot.fork(`shift-carry-${i}`), habits)
      events.set(i, atOwnPace(ev, habits))
      i += ev.skip + 1 + NO_TYPO_BEFORE
      continue
    }

    if (habits?.spaceSlip > 0 && PUNCTUATION.has(chars[i]) && latin(chars[i - 1]) &&
        behaviorRoot.fork(`space-slip-roll-${i}`).next() < habits.spaceSlip * wornAt(i)) {
      events.set(i, atOwnPace(buildSpaceSlip(chars, i, behaviorRoot.fork(`space-slip-${i}`)), habits))
      i += 1 + NO_TYPO_BEFORE
      continue
    }

    if (rng() >= rateAt(i) || !typeable(chars[i])) { i++; continue }

    const ev = buildEvent(chars, i, rng, behaviorRoot.fork(`position-${i}`), habits)
    if (!ev) { i++; continue }

    events.set(i, atOwnPace(ev, habits))
    // Don't stack mistakes back to back. A measured person gets a shorter
    // quiet stretch: a long one swallows the letters they miss most.
    i += ev.skip + 1 + (habits ? PERSONAL_QUIET : NO_TYPO_BEFORE)
  }
  return events
}

function buildEvent(chars, i, rng, behavior, habits) {
  // A measured person's own mix of slips: more transpositions, or more two
  // keys at once, if that is what the training showed.
  if (habits?.kindShares && latin(chars[i])) {
    const kind = pickShare(habits.kindShares, behavior.fork('own-kind').next())
    const built = kind === 'substitution' ? buildNeighbor(chars, i, rng, behavior, habits) :
      kind === 'transpose' ? buildTranspose(chars, i, rng, behavior) :
        kind === 'omission' ? buildOmission(chars, i, behavior, habits) :
            kind === 'insertion' ? buildInsertion(chars, i, behavior, habits) :
              kind === 'case' ? buildCase(chars, i, behavior, habits) : buildMultiword(chars, i, behavior)
    if (built) return built
  }
  // [工程假设] New corrected-error types take 45% of eligible episodes;
  // within that share omission/insertion/case/whole-word weights are provisional.
  const novel = behavior.fork('new-type').next()
  if (novel < 0.45 && latin(chars[i])) {
    const kind = novel < 0.15 ? 'omission' : novel < 0.28 ? 'insertion' :
      novel < 0.37 ? 'case' : 'multiword'
    const built = kind === 'omission' ? buildOmission(chars, i, behavior, habits) :
      kind === 'insertion' ? buildInsertion(chars, i, behavior, habits) :
        kind === 'case' ? buildCase(chars, i, behavior, habits) : buildMultiword(chars, i, behavior)
    if (built) return built
  }
  // No bounced keys ("thhe"): the user asked for them gone (2026-11-08), so
  // their old 15% goes to the other two in proportion.
  const roll = rng()
  if (roll < 0.7) return buildNeighbor(chars, i, rng, behavior, habits)
  return buildTranspose(chars, i, rng, behavior)
}

/**
 * Hit the key next door, notice `lag` characters later, backspace and redo.
 */
function buildNeighbor(chars, i, rng, behavior, habits) {
  // A letter slips onto another letter, never up onto the number row.
  const near = latin(chars[i]) ? neighborsOf(chars[i]).filter(latin) : neighborsOf(chars[i])
  if (!near.length) return null

  const maxLag = Math.min(6, chars.length - 1 - i)
  const lag = sampleDetectionLag(behavior.fork('lag'), maxLag, habits)

  const window = chars.slice(i, i + lag + 1)
  if (!window.every(typeable)) return null

  // The key this person actually hits instead, when the training saw it.
  const own = habits?.confusions?.[chars[i].toLowerCase()]
  let wrong
  if (own && behavior.fork('own-wrong').next() < own.share) {
    const hit = pickCount(own.keys, behavior.fork('own-wrong-key').next())
    wrong = upper(chars[i]) ? hit.toUpperCase() : hit
  } else {
    wrong = pick(rng, near)
  }
  if (wrong === chars[i]) return null

  const ops = [{ ch: wrong, delay: 0 }]
  for (let k = 1; k <= lag; k++) {
    ops.push({ ch: chars[i + k], delay: uniform(rng, 60, 150) })
  }
  // The pause where they spot it.
  ops.push({ back: true, delay: noticeDelay(behavior.fork('notice')) })
  for (let k = 1; k <= lag; k++) {
    ops.push({ back: true, delay: backspaceDelay(behavior.fork(`back-${k}`)) })
  }
  for (let k = 0; k <= lag; k++) {
    ops.push({ ch: chars[i + k], delay: uniform(rng, 55, 130) })
  }
  return { ops, skip: lag, kind: 'neighbor', detectionLag: lag }
}

/** Type the next two characters in the wrong order, then fix both. */
function buildTranspose(chars, i, rng, behavior) {
  const a = chars[i]
  const b = chars[i + 1]
  if (!typeable(a) || !typeable(b) || a === b) return null

  const ops = [
    { ch: b, delay: 0 },
    { ch: a, delay: uniform(rng, 45, 110) },
    { back: true, delay: noticeDelay(behavior.fork('notice')) },
    { back: true, delay: backspaceDelay(behavior.fork('back-1')) },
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
 * Every wrong candidate is rejected as a whole word before recommitting it.
 */
function buildWordEvent(chars, i, len, rng) {
  const word = chars.slice(i, i + len)
  if (word.length < 1 || !word.every((c) => c.codePointAt(0) <= 0xffff && isIdeograph(c.codePointAt(0)))) return null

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
  const deletes = word.length

  ops.push({ back: true, delay: uniform(rng, 220, 700) })
  for (let k = 1; k < deletes; k++) ops.push({ back: true, delay: uniform(rng, 45, 110) })

  // Retyping: the pinyin goes in again before anything reappears.
  for (let j = 0; j < word.length; j++) {
    ops.push({ ch: word[j], delay: j === 0 ? uniform(rng, 260, 620) : uniform(rng, 15, 40) })
  }

  return { ops, skip: len - 1, kind: 'wrong-homophone' }
}

const PUNCTUATION = new Set([',', '.', '!', '?', ';', ':'])

/**
 * Slow a mistake's own keystrokes to a measured person's hand. Spotting the
 * slip is reading, not moving, so it stretches less.
 */
function atOwnPace(ev, habits) {
  const pace = habits?.correctionPace
  if (!(pace > 1)) return ev
  ev.ops.forEach((op, k) => {
    if (k === 0) return
    const noticing = op.back && !ev.ops[k - 1].back
    op.delay = Math.round(op.delay * (noticing ? Math.sqrt(pace) : pace))
  })
  return ev
}

/**
 * A personal habit, not a slip of the finger: the word is done, the thumb
 * reaches for the space bar out of rhythm, and only then the punctuation the
 * sentence needed. The space comes back out before the mark goes in.
 */
function buildSpaceSlip(chars, i, source) {
  const ops = [{ ch: ' ', delay: 0 }]
  appendCorrection(ops, 1, [chars[i]], source)
  return { ops, skip: 0, kind: 'space-before-punctuation', detectionLag: 0 }
}

/** The kind whose cumulative share first passes `u`. */
function pickShare(shares, u) {
  const entries = Object.entries(shares)
  const total = entries.reduce((s, [, p]) => s + p, 0)
  let acc = 0
  for (const [kind, p] of entries) {
    acc += p / total
    if (u < acc) return kind
  }
  return entries[entries.length - 1][0]
}

/** A key drawn in proportion to how often it was hit. */
function pickCount(keys, u) {
  const total = keys.reduce((s, [, n]) => s + n, 0)
  let acc = 0
  for (const [key, n] of keys) {
    acc += n / total
    if (u < acc) return key
  }
  return keys[keys.length - 1][0]
}

/**
 * Second thoughts: the first letters of a word go in, the hand stops, takes
 * them back out and starts the word again. Nothing was wrong — this is
 * thinking, so it is not counted as a correction.
 */
function buildRestart(chars, i, source, habits) {
  let length = 0
  while (latin(chars[i + length]) && length < 12) length++
  if (length < 3) return null
  const wanted = Math.round(habits.restartLength) + source.fork('length').int(-1, 1)
  const typed = Math.max(1, Math.min(length - 1, wanted))
  const original = chars.slice(i, i + typed)
  const ops = original.map((ch, k) => ({ ch, delay: k ? source.fork(`start-${k}`).int(70, 160) : 0 }))
  // [工程假设] The doubt itself: median 650ms, the restart 180–520ms after.
  const doubt = source.fork('doubt').logNormal({ median: 650, sigma: 0.5 })
  ops.push({ back: true, delay: Math.round(Math.max(250, Math.min(2500, doubt))) })
  for (let k = 1; k < typed; k++) ops.push({ back: true, delay: backspaceDelay(source.fork(`back-${k}`)) })
  original.forEach((ch, k) => ops.push({ ch, delay: k ? source.fork(`again-${k}`).int(55, 130) : source.fork('again').int(180, 520) }))
  return { ops, skip: typed - 1, kind: 'restart' }
}

/** "On" typed as "ON": Shift let go one letter late, spotted, fixed. */
function buildShiftCarry(chars, i, source, habits) {
  const lag = sampleDetectionLag(source.fork('lag'), availableLag(chars, i + 1), habits)
  const original = chars.slice(i + 1, i + 2 + lag)
  const ops = [{ ch: chars[i], delay: 0 }, { ch: chars[i + 1].toUpperCase(), delay: source.fork('carry').int(45, 110) }]
  original.slice(1).forEach((ch, k) => ops.push({ ch, delay: source.fork(`follow-${k}`).int(55, 130) }))
  appendCorrection(ops, lag + 1, original, source)
  return { ops, skip: lag + 1, kind: 'shift-carry', detectionLag: lag }
}

function buildOmission(chars, i, source, habits) {
  // [工程假设] Follow-up and retyped-key gaps below are narrow
  // provisional motor intervals, not published per-error timing ranges.
  const maxLag = availableLag(chars, i)
  if (!maxLag) return null // Omission cannot be visible until the next key.
  const lag = Math.min(maxLag, sampleDetectionLag(source.fork('lag'), maxLag, habits) + 1)
  const original = chars.slice(i, i + lag + 1)
  const ops = original.slice(1).map((ch, k) => ({ ch, delay: k ? source.fork(`follow-${k}`).int(55, 130) : 0 }))
  appendCorrection(ops, lag, original, source)
  return { ops, skip: lag, kind: 'omission', detectionLag: lag - 1 }
}

function buildInsertion(chars, i, source, habits) {
  // [工程假设] The extra-key gap and follow-up gaps retain
  // provisional 35–90ms and 55–130ms ranges, respectively.
  const lag = sampleDetectionLag(source.fork('lag'), availableLag(chars, i), habits)
  const original = chars.slice(i, i + lag + 1)
  const near = neighborsOf(chars[i]).filter(latin)
  if (!near.length) return null
  const extra = source.fork('extra').pick(near)
  const ops = [{ ch: chars[i], delay: 0 }, { ch: extra, delay: source.fork('insert-gap').int(35, 90) }]
  original.slice(1).forEach((ch, k) => ops.push({ ch, delay: source.fork(`follow-${k}`).int(55, 130) }))
  appendCorrection(ops, lag + 1, original.slice(1), source)
  return { ops, skip: lag, kind: 'insertion', detectionLag: lag }
}

function buildCase(chars, i, source, habits) {
  // [工程假设] Follow-up keys use the provisional 55–130ms gap.
  const lag = sampleDetectionLag(source.fork('lag'), availableLag(chars, i), habits)
  const original = chars.slice(i, i + lag + 1)
  const wrong = chars[i] === chars[i].toUpperCase() ? chars[i].toLowerCase() : chars[i].toUpperCase()
  const ops = [{ ch: wrong, delay: 0 }]
  original.slice(1).forEach((ch, k) => ops.push({ ch, delay: source.fork(`follow-${k}`).int(55, 130) }))
  appendCorrection(ops, lag + 1, original, source)
  return { ops, skip: lag, kind: 'case', detectionLag: lag }
}

function buildMultiword(chars, i, source) {
  // [工程假设] The retyped word uses 55–130ms follow-up gaps.
  if (latin(chars[i - 1])) return null
  let length = 0
  while (latin(chars[i + length]) && length <= 12) length++
  if (length < 3 || length > 12) return null
  const original = chars.slice(i, i + length)
  const wrong = original.map((ch, k) => k < 2 ? source.fork(`wrong-${k}`).pick(neighborsOf(ch).filter(latin)) : ch)
  if (wrong.some((ch) => !ch)) return null
  const ops = wrong.map((ch, k) => ({ ch, delay: k ? source.fork(`follow-${k}`).int(55, 130) : 0 }))
  appendCorrection(ops, length, original, source)
  return { ops, skip: length - 1, kind: 'multiword', detectionLag: length - 1 }
}

module.exports = { planTypos, sampleDetectionLag, HOMOPHONES }
