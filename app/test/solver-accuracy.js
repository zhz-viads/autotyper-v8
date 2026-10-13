'use strict'
const assert = require('node:assert/strict')
const { planRun, solveBaseDelay } = require('../electron/typer/rhythm')
const corpora = [
  'The quick brown fox jumps over the lazy dog. Numbers 1234 and NASA. '.repeat(12),
  '我们每天学习中文，检查 English 和 NASA 的结果。\n'.repeat(20),
]
const seeds = [1, 42, 24301, 20261012, 777777, 73, 5001, 0x5eed]
let cases = 0, withinOnePercent = 0, worst = { error: 0 }, disclosedGaps = 0
for (const text of corpora) for (const seed of seeds) {
  const chars = [...text]
  const opts = { mode: 'natural', typo: true, seed }
  const range = solveBaseDelay(chars, opts, 0, { min: 70, max: 1000 })
  for (let i = 1; i <= 60; i++) {
    const target = range.minMs + (range.maxMs - range.minMs) * i / 61
    const solved = solveBaseDelay(chars, opts, target, { min: 70, max: 1000 })
    const actual = planRun(chars, { ...opts, baseDelay: solved.delay }).runMs
    assert.equal(actual, solved.totalMs, 'quote and execution must share one plan')
    const error = Math.abs(actual - target) / target
    cases++
    if (error <= 0.01) withinOnePercent++
    if (error > worst.error) worst = { error, text: corpora.indexOf(text), seed, target, delay: solved.delay }
    if (solved.clamped === 'gap') disclosedGaps++
    else assert.ok(error <= 0.01, `unreported solve gap: ${JSON.stringify(worst)}`)
  }
}
assert.ok(cases >= 960)
assert.ok(withinOnePercent / cases >= 0.99,
  `${withinOnePercent}/${cases} <=1%; worst ${JSON.stringify(worst)}`)
console.log(`Solver accuracy: ${withinOnePercent}/${cases} within 1%; worst ${(worst.error * 100).toFixed(3)}% ` +
  `at seed ${worst.seed}, target ${worst.target.toFixed(1)}ms; disclosed gaps ${disclosedGaps}`)
