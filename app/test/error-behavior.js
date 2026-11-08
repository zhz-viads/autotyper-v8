'use strict'
const assert = require('node:assert/strict')
const { RandomSource } = require('../electron/typer/model/random')
const { sampleDetectionLag, planTypos } = require('../electron/typer/typo')
const { planEvents, replay } = require('../electron/typer/model/planner')

let passed = 0
function check(name, fn) { fn(); passed++; console.log(`PASS ${name}`) }

check('published corrected-error location proportions are sampled before boundary truncation', () => {
  const rng = new RandomSource(20261012).fork('lag-test')
  const bins = [0, 0, 0, 0, 0]
  for (let i = 0; i < 100000; i++) bins[Math.min(4, sampleDetectionLag(rng, 6))]++
  const target = [0.50, 0.22, 0.12, 0.05, 0.11]
  for (let i = 0; i < bins.length; i++) assert.ok(Math.abs(bins[i] / 100000 - target[i]) < 0.006)
  assert.equal(sampleDetectionLag(new RandomSource(42), 0), 0)
})
check('omission detection lag excludes the first replacement key', () => {
  const chars = [...'internationalization '.repeat(80)]
  let omissions = 0
  for (let seed = 1; seed <= 20; seed++) {
    for (const mistake of planTypos(chars, { rate: 0.25, seed }).values()) {
      if (mistake.kind !== 'omission') continue
      omissions++
      assert.equal(mistake.detectionLag, mistake.skip - 1)
      assert.ok(mistake.skip >= 1)
      assert.equal(mistake.ops.findIndex((op) => op.back), mistake.skip)
    }
  }
  assert.ok(omissions > 100)
})
check('all six English kinds appear with reproducible, bounded corrections', () => {
  const chars = [...('the quick brown fox types quietly with NASA and HTTP. ').repeat(20)]
  const kinds = new Set(), firstBack = [], repeatedBack = []
  for (let seed = 1; seed <= 50; seed++) {
    const a = planTypos(chars, { rate: 0.25, seed })
    assert.deepEqual(a, planTypos(chars, { rate: 0.25, seed }))
    for (const [i, mistake] of a) {
      kinds.add(mistake.kind)
      const before = chars.slice(i, i + mistake.skip + 1).join('')
      let output = '', depth = 0, backIndex = 0
      for (const op of mistake.ops) {
        if (op.back) {
          assert.ok(depth > 0, 'a mistake erased more than its own emitted characters')
          depth--; output = output.slice(0, -1)
          ;(backIndex++ ? repeatedBack : firstBack).push(op.delay)
        } else { output += op.ch; depth++ }
      }
      assert.equal(output, before)
      assert.ok(mistake.ops.every((op) => op.back || typeof op.ch === 'string'))
    }
  }
  // No bounced keys (user request 2026-11-08).
  assert.deepEqual([...kinds].sort(), ['case', 'insertion', 'multiword', 'neighbor', 'omission', 'transpose'])
  const average = (xs) => xs.reduce((sum, value) => sum + value, 0) / xs.length
  assert.ok(average(firstBack) > 330 && average(firstBack) < 390)
  assert.ok(average(repeatedBack) < average(firstBack) / 4)
})
check('a slipped letter lands on another letter, never a digit or symbol', () => {
  // q, w, e, ... sit right under the number row; their slips used to reach it.
  const chars = [...'quiet power tower query wetter equip input '.repeat(30)]
  let letters = 0
  for (let seed = 1; seed <= 60; seed++) {
    for (const [i, mistake] of planTypos(chars, { rate: 0.3, seed })) {
      for (const op of mistake.ops) {
        if (op.back) continue
        assert.ok(/^[A-Za-z ]$/.test(op.ch), `seed ${seed} at ${i}: ${mistake.kind} typed ${JSON.stringify(op.ch)}`)
        letters++
      }
    }
  }
  assert.ok(letters > 1000)
})
check('whole EventPlan replays exactly and Backspace never crosses run start', () => {
  const text = ('the quick brown fox types quietly with NASA and HTTP. ').repeat(10)
  for (let seed = 1; seed <= 100; seed++) {
    const plan = planEvents([...text], { mode: 'natural', baseDelay: 220, seed, typo: true, typoRate: 0.3 })
    assert.equal(replay(plan.events), text)
    let depth = 0
    for (const ev of plan.events) {
      depth += ev.t === 'back' ? -1 : 1
      assert.ok(depth >= 0)
      assert.ok(ev.t !== 'key' || ev.ch !== '\b')
    }
  }
})
console.log(`Error behavior: ${passed} passed, 0 failed`)
