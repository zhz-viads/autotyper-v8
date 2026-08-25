'use strict'

// Every random number the typing model draws comes from here.
//
// Two reasons this is a module rather than scattered `Math.random()` calls.
//
// The first is reproducibility: a session that misbehaves has to be replayable
// from its seed alone, which means no layer may reach for entropy of its own.
//
// The second is subtler and is what `fork` exists for. The model is a stack of
// layers that each draw from the stream in turn, so with one shared stream the
// draws are positional — insert a layer, or make an existing one consume one
// extra number, and every layer after it sees different values. That is not a
// theoretical worry: it is why the v6 planner had to hand-mix a separate seed
// for Chinese word grouping (`groupRngFor`), and it is why adding a layer used
// to invalidate every statistical baseline at once. A forked stream is derived
// from the parent's *seed* and a name, never from its position, so each layer
// owns a stream nothing else can perturb.

// ── Seeding ─────────────────────────────────────────────────────────────────

/** FNV-1a over a string, for turning stream names into numbers. */
function hashString(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** splitmix32 finalizer: scrambles nearby seeds into unrelated streams. */
function mixSeed(a, b) {
  let x = ((a >>> 0) + Math.imul(b >>> 0, 0x9e3779b9)) >>> 0
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad)
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97)
  return (x ^ (x >>> 15)) >>> 0
}

/** Accepts a number, a string, or nothing (random). */
function normalizeSeed(seed) {
  if (seed === undefined || seed === null) return (Math.random() * 0x100000000) >>> 0
  if (typeof seed === 'string') return hashString(seed)
  return seed >>> 0
}

/**
 * mulberry32. Kept bit-for-bit identical to the v6 planner's generator so the
 * schedules — and the statistical baselines built on them — do not move when
 * the code around them is rearranged.
 */
function createRng(seed) {
  let a = (seed >>> 0) || 0x9e3779b9
  return function rng() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── Free functions ──────────────────────────────────────────────────────────
//
// The class below is the interface new code should use. These stay exported
// because the existing planner calls them positionally, and changing that is a
// behaviour change dressed up as a refactor.

/** Standard normal, Box-Muller. */
function gaussian(rng) {
  let u = 0
  while (u === 0) u = rng() // log(0) is -Infinity
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng())
}

/** Log-normal with the given *arithmetic mean* (not median). */
function logNormal(rng, mean, sigma) {
  const mu = Math.log(mean) - (sigma * sigma) / 2
  return Math.exp(mu + sigma * gaussian(rng))
}

function uniform(rng, lo, hi) {
  return lo + rng() * (hi - lo)
}

/**
 * Gamma, Marsaglia-Tsang. The workhorse for pause lengths: unlike a log-normal
 * it can be given a shape that is nearly symmetric *or* sharply skewed, which
 * is the difference between "pause before a comma" and "stopped to think".
 */
function gamma(rng, shape, scale = 1) {
  if (!(shape > 0)) return 0
  // Below 1 the acceptance method breaks down; boost and correct.
  if (shape < 1) {
    const g = gamma(rng, shape + 1, scale)
    let u = 0
    while (u === 0) u = rng()
    return g * Math.pow(u, 1 / shape)
  }
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (;;) {
    let x
    let v
    do {
      x = gaussian(rng)
      v = 1 + c * x
    } while (v <= 0)
    v = v * v * v
    let u = 0
    while (u === 0) u = rng()
    const x2 = x * x
    if (u < 1 - 0.0331 * x2 * x2) return d * v * scale
    if (Math.log(u) < 0.5 * x2 + d * (1 - v + Math.log(v))) return d * v * scale
  }
}

/**
 * Beta. This is how a latent trait is drawn: bounded to [0,1] by construction,
 * and its two parameters set both where the mass sits and how tightly — so a
 * style prior can say "skilled, and reliably so" or "skilled on average, but it
 * varies a lot" without any clamping.
 */
function beta(rng, a, b) {
  const x = gamma(rng, a)
  const y = gamma(rng, b)
  const s = x + y
  return s === 0 ? 0.5 : x / s
}

// ── RandomSource ────────────────────────────────────────────────────────────

class RandomSource {
  /**
   * @param {number|string} [seed] omit for a genuinely random session
   */
  constructor(seed) {
    this.seed = normalizeSeed(seed)
    this._rng = createRng(this.seed)
    this._children = new Map()
  }

  /** Raw uniform in [0,1). */
  next() { return this._rng() }

  uniform(lo, hi) { return uniform(this._rng, lo, hi) }

  /** Inclusive integer range. */
  int(lo, hi) {
    return Math.min(hi, lo + Math.floor(this._rng() * (hi - lo + 1)))
  }

  normal(mu = 0, sigma = 1) { return mu + sigma * gaussian(this._rng) }

  /**
   * Log-normal, parameterised either way round.
   *   logNormal({ mean: 700, sigma: 0.9 })    arithmetic mean is 700
   *   logNormal({ median: 700, sigma: 0.9 })  half the draws fall below 700
   * They are not the same number — at sigma 0.9 the mean sits ~50% above the
   * median — and mixing them up is the usual way a pause model ends up far
   * slower than intended.
   */
  logNormal({ mean, median, sigma }) {
    if (median !== undefined) return Math.exp(Math.log(median) + sigma * gaussian(this._rng))
    return logNormal(this._rng, mean, sigma)
  }

  gamma(shape, scale = 1) { return gamma(this._rng, shape, scale) }

  beta(a, b) { return beta(this._rng, a, b) }

  bool(p) { return this._rng() < p }

  pick(arr) { return arr[Math.min(arr.length - 1, Math.floor(this._rng() * arr.length))] }

  /**
   * Weighted choice over `[[value, weight], ...]` or `{ value: weight }`.
   * Zero and negative weights are ignored, so a style can switch an error type
   * off by setting it to 0 rather than by being removed from the table.
   */
  weighted(entries) {
    const list = Array.isArray(entries) ? entries : Object.entries(entries)
    let total = 0
    for (const [, w] of list) if (w > 0) total += w
    if (total <= 0) return list.length ? list[0][0] : undefined
    let r = this._rng() * total
    for (const [value, w] of list) {
      if (!(w > 0)) continue
      r -= w
      if (r <= 0) return value
    }
    return list[list.length - 1][0]
  }

  /**
   * A stateful AR(1) walk with unit stationary variance.
   *
   * `phi` near 1 means the value drifts over hundreds of keystrokes instead of
   * jittering per key — which is the whole difference between a typist who
   * speeds up and slows down in waves and one who is redrawn from scratch every
   * character. Returns a function; call it once per step.
   */
  correlated(phi) {
    const innovation = Math.sqrt(1 - phi * phi)
    const rng = this._rng
    let state = gaussian(rng) // start in the stationary distribution, not at 0
    return function step() {
      state = phi * state + innovation * gaussian(rng)
      return state
    }
  }

  /**
   * An independent stream named `tag`.
   *
   * Derived from this source's seed, never from its current position: two runs
   * with the same seed get the same child stream no matter how many numbers the
   * parent drew in between. Asking twice for the same name returns the same
   * stream, so a layer can fork lazily without keeping a reference.
   */
  fork(tag) {
    const key = String(tag)
    let child = this._children.get(key)
    if (!child) {
      child = new RandomSource(mixSeed(this.seed, hashString(key)))
      this._children.set(key, child)
    }
    return child
  }
}

module.exports = {
  RandomSource,
  createRng,
  gaussian,
  logNormal,
  uniform,
  gamma,
  beta,
  hashString,
  mixSeed,
  normalizeSeed,
}
