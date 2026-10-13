'use strict'
const assert = require('node:assert/strict')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { simulate } = require('./humanlike-bench')
let passed = 0
for (const text of ['Hello there, this is a typing test. '.repeat(40), '你好世界，中文和 English 123 混排。\n'.repeat(40)]) {
  for (const rate of [0, 0.1, 0.2]) {
    for (const seed of [1, 42, 24301]) for (const inject of ['auto', 'unicode']) {
      const plan = planEvents([...text], { mode: 'natural', inject, baseDelay: 200, seed, typo: rate > 0, typoRate: rate })
      let elapsed = 0, previousHold = 0, depth = 0
      for (const event of plan.events) {
        elapsed += event.gapBasis === 'press' ? Math.max(4, event.gap - previousHold) : event.gap
        const cp = event.t === 'back' ? 8 : event.ch.codePointAt(0)
        previousHold = cp === 8 || cp === 9 || cp === 10 || (inject !== 'unicode' && cp >= 32 && cp <= 126) ? event.hold : 0
        if (inject !== 'unicode' && event.shiftStart) elapsed += event.shiftLead
        if (inject !== 'unicode' && event.shiftEnd) previousHold += event.shiftLag
        elapsed += previousHold
        depth += event.t === 'back' ? -1 : 1
        assert.ok(depth >= 0, 'backspace cannot cross the start of this run')
      }
      assert.equal(replay(plan.events), text)
      assert.ok(Math.abs(elapsed - plan.runMs) / elapsed <= 0.002, `${elapsed} != ${plan.runMs}`)
      assert.equal(simulate(plan.events, inject).durationMs, plan.runMs)
      passed++
    }
  }
}
console.log(`Schedule duration: ${passed} passed, 0 failed`)
