'use strict'

// What the text itself says about how it will be typed: where words and
// sentences end, which characters an IME commits in batches, and how a run of
// Chinese is cut into the words it commits as.
//
// This lives apart from the rhythm planner because both the rhythm model and
// the error model need it. They used to get it by requiring each other — the
// planner pulled the error model in lazily halfway down the file to break the
// cycle — which worked only as long as nobody touched the load order.

const { createRng } = require('./random')

// ── Invisible characters ────────────────────────────────────────────────────
//
// Text that arrives by paste carries characters nobody typed and nobody can
// see: zero-width spaces, bidi overrides, byte-order marks, the no-break space
// Word substitutes after a number, the tag characters used to hide data inside
// an ordinary-looking string. The injector reproduces them faithfully — it can
// send any code point Unicode can express — so pasted fragments deposit
// invisible breakage into the target document, and breakage you cannot see is
// breakage you cannot debug: a no-break space that refuses to wrap, a soft
// hyphen that hides from search, a BOM in the middle of an identifier.
//
// What this is NOT: a way to remove a watermark from AI-written text. The
// statistical watermarks that actually exist (SynthID-Text and its relatives)
// live in *which words the model chose*, not in hidden characters, and survive
// retyping completely untouched. Mainstream chat models do not embed invisible
// characters at all. This cleans up paste damage. Nothing here defeats a
// watermark, and nothing here should be described as if it did.

/** No legitimate use in typed prose. Dropped outright. */
const DROP = new Map([
  [0x200b, 'ZERO WIDTH SPACE'],
  [0x200e, 'LEFT-TO-RIGHT MARK'],
  [0x200f, 'RIGHT-TO-LEFT MARK'],
  [0x202a, 'LEFT-TO-RIGHT EMBEDDING'],
  [0x202b, 'RIGHT-TO-LEFT EMBEDDING'],
  [0x202c, 'POP DIRECTIONAL FORMATTING'],
  [0x202d, 'LEFT-TO-RIGHT OVERRIDE'],
  [0x202e, 'RIGHT-TO-LEFT OVERRIDE'],
  [0x2066, 'LEFT-TO-RIGHT ISOLATE'],
  [0x2067, 'RIGHT-TO-LEFT ISOLATE'],
  [0x2068, 'FIRST STRONG ISOLATE'],
  [0x2069, 'POP DIRECTIONAL ISOLATE'],
  [0x2060, 'WORD JOINER'],
  [0x2061, 'FUNCTION APPLICATION'],
  [0x2062, 'INVISIBLE TIMES'],
  [0x2063, 'INVISIBLE SEPARATOR'],
  [0x2064, 'INVISIBLE PLUS'],
  [0x00ad, 'SOFT HYPHEN'],
  [0x180e, 'MONGOLIAN VOWEL SEPARATOR'],
  [0xfeff, 'ZERO WIDTH NO-BREAK SPACE (BOM)'],
])

/**
 * Look like a space, are not one. Replaced with a real space, never deleted —
 * deleting them runs the neighbouring words together, which is worse than the
 * problem and much harder to spot afterwards.
 *
 * U+3000 IDEOGRAPHIC SPACE is deliberately absent: in Chinese typography it is
 * a visible, intended character, not paste damage.
 */
const SPACE_LIKE = new Map([
  [0x00a0, 'NO-BREAK SPACE'],
  [0x2000, 'EN QUAD'], [0x2001, 'EM QUAD'],
  [0x2002, 'EN SPACE'], [0x2003, 'EM SPACE'],
  [0x2004, 'THREE-PER-EM SPACE'], [0x2005, 'FOUR-PER-EM SPACE'],
  [0x2006, 'SIX-PER-EM SPACE'], [0x2007, 'FIGURE SPACE'],
  [0x2008, 'PUNCTUATION SPACE'], [0x2009, 'THIN SPACE'],
  [0x200a, 'HAIR SPACE'],
  [0x202f, 'NARROW NO-BREAK SPACE'],
  [0x205f, 'MEDIUM MATHEMATICAL SPACE'],
])

/** Line breaks nothing on Windows understands as a line break. */
const LINE_LIKE = new Map([
  [0x2028, 'LINE SEPARATOR'],
  [0x2029, 'PARAGRAPH SEPARATOR'],
])

/**
 * Characters that are invisible but sometimes load-bearing, kept or dropped by
 * what sits next to them.
 *
 * Blanket-stripping these is the obvious implementation and it is wrong. U+200D
 * is what holds an emoji sequence together — delete it and the family 👨‍👩‍👧
 * becomes three separate people. U+FE0F is what makes ❤️ render as an emoji
 * rather than a dingbat. U+E0067 and friends look like pure steganography until
 * they spell out the subdivision in a 🏴󠁧󠁢󠁳󠁣󠁴󠁿 flag.
 */
function isEmojiLike(cp) {
  return (
    (cp >= 0x1f000 && cp <= 0x1ffff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2b00 && cp <= 0x2bff) ||
    (cp >= 0x2190 && cp <= 0x21ff) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    cp === 0x00a9 || cp === 0x00ae || cp === 0x2122 || cp === 0x303d ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff)
  )
}

/** Scripts where a joiner is spelling rather than decoration. */
function isJoiningScript(cp) {
  return (
    (cp >= 0x0590 && cp <= 0x08ff) ||   // Hebrew, Arabic, Syriac, Thaana, N'Ko
    (cp >= 0x0900 && cp <= 0x0dff) ||   // Devanagari through Sinhala
    (cp >= 0x0e00 && cp <= 0x0e7f) ||   // Thai
    (cp >= 0x1000 && cp <= 0x109f) ||   // Myanmar
    (cp >= 0xfb1d && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfefc)
  )
}

const isVariationSelector = (cp) =>
  (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)

const isTagChar = (cp) => cp >= 0xe0000 && cp <= 0xe007f

const SENTENCE_END = new Set(['.', '!', '?', '。', '！', '？', '…', '؟'])
const CLAUSE_END = new Set([',', ';', ':', '，', '、', '；', '：', '—', ')', '）', '"', '"'])
const WORD_BREAK = new Set([' ', '\n', '\t'])

/**
 * True when the next character starts a new word.
 *
 * Thinking happens between words, never inside one. Nobody types "bro", stops
 * for three seconds, then types "wn" — once a word is under way the hand
 * finishes it. Every pause longer than a keystroke has to be gated on this.
 */
function atWordBoundary(prevCh) {
  return WORD_BREAK.has(prevCh) || SENTENCE_END.has(prevCh) || CLAUSE_END.has(prevCh)
}

/** CJK ideographs — the characters an IME commits in batches. */
function isIdeograph(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ffff)
  )
}

/**
 * Stream used for word grouping.
 *
 * Its own, deliberately: how a Chinese run is cut into words must not depend on
 * how many random numbers the rest of the planner happened to consume, or
 * nothing outside the planner could reproduce the same grouping. This is the
 * hand-rolled ancestor of `RandomSource.fork` and is kept bit-for-bit as it was
 * so existing schedules do not move.
 */
function groupRngFor(seed) {
  return createRng((seed ^ 0x2f6a88b5) >>> 0)
}

/**
 * Split runs of ideographs into 2–4 character "words", the unit an IME commits.
 * Returns arrays parallel to `chars`: which group each index starts, and how
 * long that group is.
 */
function planIdeographGroups(chars, rng) {
  const groupStart = new Uint8Array(chars.length)
  const groupLen = new Uint8Array(chars.length)

  let i = 0
  while (i < chars.length) {
    if (!isIdeograph(chars[i].codePointAt(0))) { i++; continue }

    let runEnd = i
    while (runEnd < chars.length && isIdeograph(chars[runEnd].codePointAt(0))) runEnd++

    let p = i
    while (p < runEnd) {
      const remaining = runEnd - p
      // Prefer 2, then 3, then 4 — matching real Chinese word lengths — and
      // never leave a 1-character tail hanging off a longer run.
      let len
      if (remaining <= 4) {
        len = remaining
      } else {
        const r = rng()
        len = r < 0.55 ? 2 : r < 0.85 ? 3 : 4
        if (remaining - len === 1) len += 1
      }
      groupStart[p] = 1
      groupLen[p] = len
      p += len
    }
    i = runEnd
  }
  return { groupStart, groupLen }
}

// Names for the control characters most likely to arrive in pasted text.
const CONTROL_NAMES = {
  0x00: 'NULL',
  0x07: 'BELL',
  0x08: 'BACKSPACE',
  0x1b: 'ESCAPE (terminal colour codes)',
  0x7f: 'DELETE',
}

/**
 * Strip invisible paste damage out of text before it is typed.
 *
 * Runs on the original string, not a partially-rewritten one: every contextual
 * decision looks at the neighbours the author actually wrote. Deciding against
 * a moving target means a run of two joiners would judge the second by what the
 * first turned into, which is how "keep it if it is doing a job" quietly
 * becomes "keep the first one and drop the rest".
 *
 * @param {string} text
 * @param {{ enabled?: boolean }} [opts]  pass `enabled: false` to type verbatim
 * @returns {{ text: string, changes: Array<{cp,label,action,count}>, total: number }}
 */
function sanitize(text, opts = {}) {
  const raw = String(text ?? '')

  const src = Array.from(raw)
  const out = []
  const tally = new Map()

  const note = (cp, label, action) => {
    let e = tally.get(cp)
    if (!e) { e = { cp, label, action, count: 0 }; tally.set(cp, e) }
    e.count++
  }
  const cpAt = (i) => (i >= 0 && i < src.length ? src[i].codePointAt(0) : -1)

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    const cp = ch.codePointAt(0)

    // CR is not in any table: it is visible to nothing and maps to no key, so
    // inject.js sends it as a raw code point and most editors answer with a
    // second line break. Pasted Windows text types every paragraph twice.
    if (cp === 0x0d) {
      if (cpAt(i + 1) === 0x0a) note(0x0d, 'CARRIAGE RETURN (CRLF)', 'drop')
      else { note(0x0d, 'CARRIAGE RETURN (lone CR)', 'newline'); out.push('\n') }
      continue
    }

    // Other C0 controls and DEL are not text, but every one of them maps to a
    // real key or a key-like WM_CHAR: a pasted terminal log's ESC (0x1B) would
    // press Escape in the target, and a literal backspace (0x08) would delete
    // what the user already had there. Page/line tabulation break the line.
    // A whole ANSI CSI sequence (ESC [ params final), e.g. a colour code in a
    // pasted terminal log. Dropping only the ESC would type "[31m" verbatim.
    if (cp === 0x1b && cpAt(i + 1) === 0x5b) {
      let j = i + 2
      while (j < src.length && cpAt(j) >= 0x20 && cpAt(j) <= 0x3f) j++
      const fin = cpAt(j)
      if (fin >= 0x40 && fin <= 0x7e) {
        note(0x1b, 'ANSI ESCAPE SEQUENCE', 'drop')
        i = j
        continue
      }
    }
    if (cp === 0x0b || cp === 0x0c) {
      note(cp, cp === 0x0b ? 'LINE TABULATION' : 'FORM FEED', 'newline')
      out.push('\n')
      continue
    }
    if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a) || cp === 0x7f) {
      note(cp, CONTROL_NAMES[cp] || 'CONTROL CHARACTER', 'drop')
      continue
    }

    if (cp < 0x80 || opts.enabled === false) { out.push(ch); continue }

    if (DROP.has(cp)) { note(cp, DROP.get(cp), 'drop'); continue }

    if (SPACE_LIKE.has(cp)) { note(cp, SPACE_LIKE.get(cp), 'space'); out.push(' '); continue }

    if (LINE_LIKE.has(cp)) { note(cp, LINE_LIKE.get(cp), 'newline'); out.push('\n'); continue }

    if (cp === 0x200d) {
      // Holding two emoji together, or two letters of a script that joins.
      const prev = cpAt(i - 1); const next = cpAt(i + 1)
      const load = (isEmojiLike(prev) && isEmojiLike(next)) ||
                   (isJoiningScript(prev) && isJoiningScript(next))
      if (load) { out.push(ch); continue }
      note(cp, 'ZERO WIDTH JOINER', 'drop')
      continue
    }

    if (cp === 0x200c) {
      const prev = cpAt(i - 1); const next = cpAt(i + 1)
      if (isJoiningScript(prev) && isJoiningScript(next)) { out.push(ch); continue }
      note(cp, 'ZERO WIDTH NON-JOINER', 'drop')
      continue
    }

    if (isVariationSelector(cp)) {
      const prev = cpAt(i - 1)
      if (isEmojiLike(prev) || isIdeograph(prev)) { out.push(ch); continue }
      note(cp, 'VARIATION SELECTOR', 'drop')
      continue
    }

    if (isTagChar(cp)) {
      // Legitimate only as the payload of an emoji tag sequence, which always
      // begins at a black flag. Walk back over the tags already seen.
      let j = i - 1
      while (j >= 0 && isTagChar(cpAt(j))) j--
      if (cpAt(j) === 0x1f3f4) { out.push(ch); continue }
      note(cp, 'TAG CHARACTER (hidden data)', 'drop')
      continue
    }

    out.push(ch)
  }

  const changes = [...tally.values()].sort((a, b) => b.count - a.count || a.cp - b.cp)
  return {
    text: out.join(''),
    changes,
    total: changes.reduce((n, c) => n + c.count, 0),
  }
}

/** One line per finding, for the UI and for the log. */
function describeCleanup(changes) {
  const verb = { drop: '删除', space: '换成空格', newline: '换成换行' }
  return changes.map((c) => {
    const hex = c.cp.toString(16).toUpperCase().padStart(4, '0')
    return `U+${hex} ${c.label} ×${c.count} → ${verb[c.action] || c.action}`
  })
}

module.exports = {
  SENTENCE_END,
  CLAUSE_END,
  WORD_BREAK,
  atWordBoundary,
  isIdeograph,
  groupRngFor,
  planIdeographGroups,
  sanitize,
  describeCleanup,
  DROP,
  SPACE_LIKE,
  LINE_LIKE,
}
