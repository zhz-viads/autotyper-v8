'use strict'
const assert = require('node:assert/strict')
const { planKeyClasses } = require('../electron/typer/model/event-timing')
const { planEvents, replay } = require('../electron/typer/model/planner')

let passed = 0
function check(name, fn) { fn(); passed++; console.log(`PASS ${name}`) }
function pair(ch, seed = 42, gap = 250) {
  const events = [
    { t: ch === 'back' ? 'back' : 'key', ch: ch === 'back' ? undefined : ch, gap: 250, gapBasis: 'press', hold: 80 },
    { t: 'key', ch: 'g', gap, gapBasis: 'press', hold: 80 },
  ]
  return planKeyClasses(events, { mode: 'natural', seed })
}

check('key categories have bounded, distinct dwell and following gaps', () => {
  for (const ch of [' ', '\n', 'q', '3']) {
    const events = pair(ch)
    assert.ok(events[0].hold > 80, ch)
  }
  assert.ok(pair('back')[0].hold < 80)
  assert.ok(pair('back')[1].gap < 250)
  assert.ok(pair('\n')[1].gap > 250)
  assert.ok(pair('q')[1].gap > 250)
  assert.ok(pair('3')[1].gap > 250)
  assert.equal(pair('h')[0].hold, 80)
})
check('named stream is deterministic and seed dependent', () => {
  assert.deepEqual(pair('3', 42), pair('3', 42))
  assert.notDeepEqual(pair('3', 42), pair('3', 43))
})
check('long thinking pauses are not multiplied and stable mode is unchanged', () => {
  assert.ok(pair('back', 42, 15000)[1].gap >= 14950)
  const events = pair('\n')
  const stable = planKeyClasses(events, { mode: 'stable', seed: 99 })
  assert.strictEqual(stable, events)
})
check('planner remains replayable and has no main-key rollover', () => {
  const text = 'NASA 123\nPinky q. backspace'
  const events = planEvents([...text], { mode: 'natural', baseDelay: 220, seed: 42, typo: false }).events
  assert.equal(replay(events), text)
  for (let i = 0; i + 1 < events.length; i++) {
    if (events[i + 1].gapBasis === 'press') assert.ok(events[i].hold <= Math.max(0, events[i + 1].gap - 6))
  }
})
console.log(`Key class timing: ${passed} passed, 0 failed`)
