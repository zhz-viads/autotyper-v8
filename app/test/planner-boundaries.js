'use strict'
const assert = require('node:assert/strict')
const { buildPlan, solveBaseDelay } = require('../electron/typer/rhythm')
let passed = 0
for (const [value, expected] of [[-5, 10], [0, 10], [Infinity, 80], [NaN, 80], [undefined, 80], [9000, 5000]]) {
  const plan = buildPlan([...'abc'], { mode: 'stable', baseDelay: value, seed: 1 })
  assert.equal(plan.delays[1], expected)
  assert.ok(Number.isFinite(plan.totalMs) && plan.totalMs >= 0)
  passed++
}
const chars = [...'A simple test for unknown typists.']
assert.deepEqual(buildPlan(chars, { typistId: 'missing', seed: 1 }), buildPlan(chars, { typistId: 'auto', seed: 1 }))
passed++
assert.deepEqual(solveBaseDelay(chars, { typistId: 'missing', seed: 1 }, 50000), solveBaseDelay(chars, { typistId: 'auto', seed: 1 }, 50000))
passed++
for (const bounds of [{ min: NaN, max: Infinity }, { min: 8000, max: -10 }]) {
  const result = solveBaseDelay(chars, { seed: 1 }, 50000, bounds)
  assert.ok(result.delay >= 70 && result.delay <= 5000 && Number.isFinite(result.totalMs))
  passed++
}
console.log(`Planner boundaries: ${passed} passed, 0 failed`)
