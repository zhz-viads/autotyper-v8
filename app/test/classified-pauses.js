'use strict'
const assert = require('node:assert/strict')
const { CLASSES, kindAt, createPausePlanner } = require('../electron/typer/model/pauses')
const { planRun } = require('../electron/typer/rhythm')
const { replay } = require('../electron/typer/model/planner')

let passed = 0
function check(name, fn) { fn(); passed++; console.log(`PASS ${name}`) }
const course = (warmup, fatigue) => ({ at: () => ({ warmup, fatigue, pauseMul: 1 }) })
const make = (seed, chars, timed = course(0, 0)) => createPausePlanner({
  seed, chars, timed, profile: { pauseScale: 1 }, pace: { pauseScale: 1, longThinkScale: 1 },
})

check('five disjoint text contexts are classified', () => {
  assert.deepEqual(Object.keys(CLASSES), ['reading', 'word', 'symbol', 'review', 'attention'])
  assert.equal(kindAt(['A', '.', 'B'], 2, 1), 'reading')
  assert.equal(kindAt([' ', 'e'], 1, 13), 'word')
  assert.equal(kindAt(['a', ' ', '1'], 2, 0), 'symbol')
  assert.equal(kindAt(['a', '\n', '\n'], 1, 0), 'review')
  assert.equal(kindAt(['a', ' ', 'b'], 2, 1), 'attention')
  assert.equal(kindAt(['a', 'b'], 1, 1), null)
})
check('classes have distinct long-tail shapes and named deterministic streams', () => {
  assert.equal(new Set(Object.values(CLASSES).map((x) => x.sigma)).size, 5)
  const chars = ['A', '.', 'B']
  for (let seed = 0; seed < 30; seed++) {
    assert.deepEqual(make(seed, chars)(2, 1, false, { pauseMul: 1 }),
      make(seed, chars)(2, 1, false, { pauseMul: 1 }))
    assert.equal(make(seed, chars)(2, 1, true, { pauseMul: 1 }), null)
  }
})
check('warmup and fatigue curves change incidence without speed-dependent draws', () => {
  const chars = ['A', '.', 'B']
  const count = (timed) => Array.from({ length: 200 }, (_, seed) => make(seed, chars, timed)(2, 1, false, { pauseMul: 1 })).filter(Boolean).length
  const neutral = count(course(0, 0)), warm = count(course(1, 0)), fatigued = count(course(0, 1))
  assert.ok(warm > neutral, `${neutral} vs ${warm}`)
  assert.ok(fatigued > neutral, `${neutral} vs ${fatigued}`)
})
check('planned categories match EventPlan and replay; stable mode stays mechanical', () => {
  const chars = [...'A long extraordinary word. 1234!\n\nSecond paragraph. '].concat(
    [...'Read another extraordinary word, then 9876.\n\n'].flatMap((ch) => [ch]))
  const plan = planRun(chars, { mode: 'natural', baseDelay: 220, seed: 42, typo: true })
  assert.equal(replay(plan.events), chars.join(''))
  assert.ok(plan.pauseKinds.some(Boolean))
  for (const ev of plan.events) if (ev.pauseKind) assert.ok(CLASSES[ev.pauseKind])
  const stable = planRun(chars, { mode: 'stable', baseDelay: 220, seed: 42, typo: false })
  assert.ok(stable.pauseKinds.every((x) => x === null))
})
console.log(`Classified pauses: ${passed} passed, 0 failed`)
