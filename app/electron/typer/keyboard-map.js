'use strict'

// Physical QWERTY geometry, used only by the rhythm and typo models to decide
// how long a human would take between two keys and which key they'd fat-finger.
// Actual injection never consults this — it asks the real layout via
// VkKeyScanExW. So a non-US layout still types correctly; only the *timing*
// model degrades to "close enough".

// Key origin per row, in key widths, matching ANSI stagger:
// digits start at 0, Tab is 1.5u so Q starts at 1.5, Caps is 1.75u, Shift 2.25u.
const ROWS = [
  { y: 0, x0: 0.0, keys: '`1234567890-=' },
  { y: 1, x0: 1.5, keys: 'qwertyuiop[]\\' },
  { y: 2, x0: 1.75, keys: "asdfghjkl;'" },
  { y: 3, x0: 2.25, keys: 'zxcvbnm,./' },
]

// Touch-typing finger assignment. hand: 0 = left, 1 = right.
// finger: 0 = pinky, 1 = ring, 2 = middle, 3 = index, 4 = thumb.
const FINGERS = [
  { hand: 0, finger: 0, keys: '`1qaz' },
  { hand: 0, finger: 1, keys: '2wsx' },
  { hand: 0, finger: 2, keys: '3edc' },
  { hand: 0, finger: 3, keys: '45rtfgvb' },
  { hand: 1, finger: 3, keys: '67yuhjnm' },
  { hand: 1, finger: 2, keys: '8ik,' },
  { hand: 1, finger: 1, keys: '9ol.' },
  { hand: 1, finger: 0, keys: "0-=p[]\\;'/" },
]

// US shifted character -> unshifted key on the same physical switch.
const SHIFT_PAIRS = {
  '~': '`', '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6',
  '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=',
  '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/',
}

/** key char -> { x, y, hand, finger } */
const KEYS = new Map()

for (const row of ROWS) {
  for (let i = 0; i < row.keys.length; i++) {
    KEYS.set(row.keys[i], { x: row.x0 + i, y: row.y, hand: -1, finger: -1 })
  }
}
KEYS.set(' ', { x: 5.0, y: 4, hand: 0, finger: 4 })

for (const group of FINGERS) {
  for (const ch of group.keys) {
    const k = KEYS.get(ch)
    if (k) { k.hand = group.hand; k.finger = group.finger }
  }
}

/** Euclidean distance between two physical keys, in key widths. */
function keyDistance(a, b) {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return Math.sqrt(dx * dx + dy * dy)
}

// Physically adjacent keys, for neighbour typos. 1.3 key widths catches the
// horizontal, vertical and staggered-diagonal neighbours without reaching two
// columns over (a -> q,w,s,z but not a -> x).
const NEIGHBORS = new Map()
{
  const letters = [...KEYS.keys()].filter((c) => c !== ' ')
  for (const a of letters) {
    const ka = KEYS.get(a)
    const near = letters.filter((b) => b !== a && keyDistance(ka, KEYS.get(b)) <= 1.3)
    NEIGHBORS.set(a, near)
  }
}

/**
 * Physical key that produces `ch` on US QWERTY.
 * Returns null for anything the model doesn't cover (CJK, emoji, tabs).
 */
function keyForChar(ch) {
  if (ch === ' ') return { key: ' ', shift: false, ...KEYS.get(' ') }
  const lower = ch.toLowerCase()
  if (lower !== ch && KEYS.has(lower)) {
    return { key: lower, shift: true, ...KEYS.get(lower) }
  }
  if (KEYS.has(ch)) return { key: ch, shift: false, ...KEYS.get(ch) }
  const base = SHIFT_PAIRS[ch]
  if (base && KEYS.has(base)) return { key: base, shift: true, ...KEYS.get(base) }
  return null
}

/** Physically adjacent characters to `ch`, same case. Empty when unmodelled. */
function neighborsOf(ch) {
  const info = keyForChar(ch)
  if (!info || info.key === ' ') return []
  const near = NEIGHBORS.get(info.key) || []
  if (!info.shift) return near
  // Preserve case/shift state so a typo in "Hello" stays plausible.
  return near.map((c) => {
    const up = c.toUpperCase()
    if (up !== c) return up
    for (const [shifted, base] of Object.entries(SHIFT_PAIRS)) {
      if (base === c) return shifted
    }
    return c
  })
}

/**
 * How much slower a human is at this key given the previous one.
 * Same finger twice in a row is the classic bottleneck; alternating hands is
 * the classic speed-up.
 *
 * **Superseded by `model/fingers.js`, which the planner uses instead.** This
 * version collapses every same-hand pair that is not same-finger into one flat
 * term, so it cannot express roll direction, row changes or finger
 * independence. Kept because rhythm-stats.js classifies measured intervals with
 * it: checking the new model against the old model's coarse prediction is worth
 * more as an independent cross-check than the two would be if they shared code.
 */
function digraphFactor(prevCh, ch) {
  const a = prevCh == null ? null : keyForChar(prevCh)
  const b = keyForChar(ch)
  if (!a || !b) return 1.0
  if (a.hand !== b.hand) return 0.78
  if (a.finger === b.finger) {
    // Same finger, different key: it has to physically travel.
    return a.key === b.key ? 1.15 : 1.45
  }
  return 1.0 + 0.06 * keyDistance(a, b)
}

module.exports = { keyForChar, neighborsOf, digraphFactor, keyDistance, KEYS }
