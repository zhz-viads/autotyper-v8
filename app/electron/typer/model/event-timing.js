'use strict'

const { RandomSource } = require('./random')
const { keyForChar } = require('../keyboard-map')

function flatten(chars, delays, dwells, typos, pauseKinds = []) {
  const events = []
  for (let i = 0; i < chars.length;) {
    const mistake = typos.get(i)
    if (!mistake) {
      events.push({ t: 'key', ch: chars[i], gap: delays[i], gapBasis: 'press', hold: dwells[i], pauseKind: pauseKinds[i] || null, advance: 1, lines: chars[i] === '\n' ? 1 : 0 })
      i++
      continue
    }
    const advance = mistake.skip + 1
    const lines = chars.slice(i, i + advance).filter((ch) => ch === '\n').length
    mistake.ops.forEach((op, k) => events.push({
      t: op.back ? 'back' : 'key', ch: op.back ? undefined : op.ch,
      gap: k === 0 ? delays[i] : op.delay || 0, gapBasis: k === 0 ? 'press' : 'release',
      hold: dwells[i], pauseKind: k === 0 ? pauseKinds[i] || null : null,
      advance: k === mistake.ops.length - 1 ? advance : 0,
      lines: k === mistake.ops.length - 1 ? lines : 0,
    }))
    i += advance
  }
  return events
}

function planKeyClasses(events, opts) {
  if (opts.mode === 'stable' || !events.length) return events
  const rng = new RandomSource(opts.seed).fork('key-class-timing')
  // [工程假设] Conservative per-person relative differences.
  // Dhakal et al. 2018 report overall dwell (116.25ms participant mean), not
  // portable numeric targets for these individual physical-key classes.
  // DOI: 10.1145/3173574.3174220. The separate modifier class is represented
  // by Shift's planned lead/held run/lag, rather than an independent tap.
  const ranges = {
    space: { hold: [1.04, 1.10], next: [0.98, 1.02] },
    enter: { hold: [1.08, 1.14], next: [1.04, 1.09] },
    backspace: { hold: [0.90, 0.96], next: [0.89, 0.95] },
    pinky: { hold: [1.02, 1.08], next: [1.02, 1.06] },
    number: { hold: [1.07, 1.13], next: [1.03, 1.07] },
  }
  const factors = Object.fromEntries(Object.entries(ranges).map(([name, span]) => [name, {
    hold: rng.fork(`${name}-hold`).uniform(...span.hold),
    next: rng.fork(`${name}-next`).uniform(...span.next),
  }]))
  const category = (ev) => {
    if (ev.t === 'back') return 'backspace'
    if (ev.ch === ' ') return 'space'
    if (ev.ch === '\n') return 'enter'
    const key = keyForChar(ev.ch)
    if (key?.y === 0) return 'number'
    return key?.finger === 0 ? 'pinky' : null
  }
  for (let i = 0; i < events.length; i++) {
    const ev = events[i], next = events[i + 1]
    const factor = factors[category(ev)]
    if (!factor) continue
    ev.hold = Math.max(0, Math.round(ev.hold * factor.hold))
    if (next) {
      // Only the motor-sized part changes; a 15-second thinking pause is not
      // multiplied because the preceding key happened to be Backspace.
      next.gap = Math.max(0, Math.round(next.gap + Math.min(400, next.gap) * (factor.next - 1)))
    }
  }
  // The injection path has no main-key rollover. An adjusted hold must still
  // end before the next press-based gap; release-based gaps need no such cap.
  for (let i = 0; i + 1 < events.length; i++) {
    const room = events[i + 1].gap - 6
    if (events[i + 1].gapBasis === 'press' && events[i].hold > room) {
      events[i].hold = room >= 28 ? room : 0
    }
  }
  return events
}

function planShift(events, opts) {
  if (opts.mode === 'stable' || opts.inject === 'unicode') return events
  const rng = new RandomSource(opts.seed).fork('shift-timing')
  // [工程假设] 30–60ms lead, 20–40ms lag: short positive separation,
  // narrower than a normal main-key dwell; no claimed empirical Shift range.
  const lead = rng.int(35, 55), lag = rng.int(24, 36)
  const capital = (ev) => ev?.t === 'key' && /^[A-Z]$/.test(ev.ch)
  events.forEach((ev, i) => {
    const needs = ev.t === 'key' && !!keyForChar(ev.ch)?.shift
    const next = events[i + 1]
    ev.shiftLead = rng.int(lead - 5, lead + 5)
    ev.shiftLag = rng.int(lag - 4, lag + 4)
    ev.shiftStart = needs && !events[i - 1]?.shiftHold
    // [Engineering assumption] Keep Shift through an adjacent capital only
    // while the release-to-next-press wait is at most 300ms.
    ev.shiftHold = needs && capital(ev) && capital(next) && next.gapBasis === 'press' &&
      Math.max(4, next.gap - ev.hold) <= 300
    ev.shiftEnd = needs && !ev.shiftHold
  })
  return events
}

function duration(events, inject = 'auto') {
  let total = 0, previousHold = 0
  for (const ev of events) {
    const cp = ev.t === 'back' ? 8 : ev.ch.codePointAt(0)
    const physical = cp === 8 || cp === 9 || cp === 10 || (inject !== 'unicode' && cp >= 32 && cp <= 126)
    total += ev.gapBasis === 'press' ? Math.max(4, ev.gap - previousHold) : ev.gap
    const lead = physical && ev.shiftStart ? ev.shiftLead : 0
    const lag = physical && ev.shiftEnd ? ev.shiftLag : 0
    previousHold = physical ? ev.hold + lag : 0
    total += lead + previousHold
  }
  return total
}

module.exports = { flatten, planKeyClasses, planShift, duration }
