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
    const screen = []
    let fixing = false
    mistake.ops.forEach((op, k) => {
      const notice = !!op.back && !fixing
      if (op.back) { screen.pop(); fixing = true } else {
        const offset = screen.reduce((n, x) => n + x.width, 0)
        const width = !fixing && mistake.kind === 'insertion' && k === 1 ? 0 :
          !fixing && mistake.kind === 'omission' && k === 0 ? 2 : 1
        const wrong = !fixing && mistake.kind !== 'restart' &&
          (width !== 1 || op.ch !== chars[i + offset])
        screen.push({ width, wrong, ch: op.ch, meant: chars[i + offset] })
      }
      const wrong = screen.find((x) => x.wrong)
      const preview = {
        ahead: screen.reduce((n, x) => n + x.width, 0),
        state: fixing ? (mistake.kind === 'restart' ? 'restart' : 'fix') : wrong ? 'slip' : 'type',
        notice,
        ...(wrong ? { wrong: wrong.ch, meant: wrong.meant } : {}),
      }
      events.push({
        t: op.back ? 'back' : 'key', ch: op.back ? undefined : op.ch,
        gap: k === 0 ? delays[i] : op.delay || 0, gapBasis: k === 0 ? 'press' : 'release',
        hold: dwells[i], pauseKind: k === 0 ? pauseKinds[i] || null : null,
        advance: k === mistake.ops.length - 1 ? advance : 0,
        lines: k === mistake.ops.length - 1 ? lines : 0,
        // What the run is doing, for the live view: which kind of slip, and the
        // character that was meant where it started.
        slip: mistake.kind, meant: chars[i], preview,
      })
    })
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
  // A fork of its own, so choosing a side moves none of the timing draws.
  const sides = new RandomSource(opts.seed).fork('shift-side')
  const candidates = []
  events.forEach((ev, i) => {
    const key = ev.t === 'key' ? keyForChar(ev.ch) : null
    const needs = !!key?.shift
    const next = events[i + 1]
    ev.shiftLead = rng.int(lead - 5, lead + 5)
    ev.shiftLag = rng.int(lag - 4, lag + 4)
    ev.shiftStart = needs && !events[i - 1]?.shiftHold
    // [Engineering assumption] Keep Shift through an adjacent capital only
    // while the release-to-next-press wait is at most 300ms.
    ev.shiftHold = needs && capital(ev) && capital(next) && next.gapBasis === 'press' &&
      Math.max(4, next.gap - ev.hold) <= 300
    ev.shiftEnd = needs && !ev.shiftHold
    // A held run keeps the Shift it started with.
    if (ev.shiftStart && key.hand === 0) candidates.push({ i, score: sides.next() })
  })
  candidates.sort((a, b) => a.score - b.score)
  const selected = candidates.filter((c) => c.score < RIGHT_SHIFT_SHARE).slice(0, 4)
  // Only article-sized samples get a floor; short text keeps the 4% chance.
  if (!selected.length && candidates.length * RIGHT_SHIFT_SHARE >= 1) selected.push(candidates[0])
  const starts = new Set(selected.map((c) => c.i))
  let right = false
  events.forEach((ev, i) => {
    delete ev.shiftSide
    if (ev.shiftStart) right = starts.has(i)
    if (right && (ev.shiftStart || ev.shiftHold || ev.shiftEnd)) ev.shiftSide = 'right'
    if (ev.shiftEnd) right = false
  })
  return events
}

// [用户偏好 2026-11-08] Every capital on the left Shift showed up in a key
// counter as no right Shift at all; the user wants the right one now and then,
// one to four times in an article with about 120 Shifts. Only a key on the
// left hand ever takes it; the right hand's own keys keep the left Shift.
const RIGHT_SHIFT_SHARE = 0.04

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
