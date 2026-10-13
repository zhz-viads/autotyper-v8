'use strict'

// The seam between the model and the keyboard.
//
// Everything above this line decides what a person would do. Everything below
// it presses keys. The interface between them is an EventPlan: a flat list of
// keystrokes with the gap before each one and how long to hold it, computed
// once, up front, for the whole text.
//
// Flat is the important word. The v6 worker walked three parallel structures at
// once — a delays array, a dwells array, and a map of mistakes keyed by source
// index — and reconstructed the schedule as it went, which meant the typing
// loop contained model logic and the model could not be inspected without
// running the injector. It also meant a correction sequence was a nested loop
// inside the main one, and that nested loop skipped the per-keystroke window
// check: lose focus halfway through fixing a typo and the remaining eight
// keystrokes went wherever focus had gone.
//
// One list fixes both. The scheduler does nothing but wait, check, and press.

const { planRun } = require('../rhythm')

/**
 * @typedef {object} TypingEvent
 * @property {'key'|'back'} t
 * @property {string} [ch]        the character, for 'key'
 * @property {number} gap         milliseconds to wait before this keystroke
 * @property {'press'|'release'} gapBasis  what `gap` is measured from — see below
 * @property {number} hold        milliseconds to hold the key down
 * @property {number} advance     source characters completed by this event
 * @property {number} lines       newlines completed by this event
 */

/**
 * Build the whole run.
 *
 * `gapBasis` exists because the two kinds of gap in the model are measured
 * differently and always have been. A normal keystroke's interval is key-down
 * to key-down, so the previous key's hold has already used part of it up and
 * has to come off. The gaps inside a correction sequence are measured from the
 * release of the last key, so nothing comes off. Collapsing the two would
 * silently speed corrections up by a hold's worth each and put the duration
 * estimate out by the same amount.
 *
 * The subtraction itself stays in the scheduler, not here: how long the last
 * key was really held depends on whether it went out as a scancode or as a
 * Unicode event, and only the injector knows that. That is one subtraction and
 * one clamp in the loop — the arithmetic of what actually happened, not model
 * logic.
 *
 * @param {string[]} chars  text split by code point
 * @param {object} opts     same options as rhythm.planRun
 * @returns {{ events: TypingEvent[], totalMs, typoMs, runMs, meta }}
 */
function planEvents(chars, opts = {}) {
  // For now the schedule still comes from the v6 planner. The person layer
  // (profile → session → pace) replaces what happens inside this call; the
  // EventPlan it produces, and everything downstream of it, does not change.
  const plan = planRun(chars, opts)
  const { events, typos } = plan

  return {
    events,
    totalMs: plan.totalMs,
    typoMs: plan.typoMs,
    runMs: plan.runMs,
    meta: {
      chars: chars.length,
      keystrokes: events.length,
      typoCount: typos.size,
      mode: opts.mode,
      seed: opts.seed,
      typist: plan.typist || null,
    },
  }
}

/**
 * Replay a plan into the text it would leave behind.
 *
 * The one claim that matters more than any timing statistic: however many
 * mistakes the model decides to make, the text on screen at the end is the text
 * that was asked for. Cheap enough to assert over thousands of plans offline,
 * which is where it belongs — finding out on the user's document is too late.
 */
function replay(events) {
  const out = []
  for (const ev of events) {
    if (ev.t === 'back') out.pop()
    else out.push(ev.ch)
  }
  return out.join('')
}

module.exports = { planEvents, replay }
