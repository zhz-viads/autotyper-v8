'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { table, lengths, unambiguousGroupLength } = require('../electron/typer/model/pinyin-lengths')
const { planRun } = require('../electron/typer/rhythm')
const { planEvents, replay } = require('../electron/typer/model/planner')

let passed = 0
function check(name, fn) { fn(); passed++; console.log(`PASS ${name}`) }

check('production 3500-char table and shipped Unicode notice match verified fixtures', () => {
  assert.equal(table.unicodeVersion, '17.0.0')
  assert.equal(lengths.size, 3500)
  const root = path.join(__dirname, '..')
  assert.ok(fs.readFileSync(path.join(root, 'electron/typer/model/pinyin-lengths-uni17.json'))
    .equals(fs.readFileSync(path.join(root, 'test/fixtures/pinyin-lengths-uni17.json'))))
  assert.ok(fs.readFileSync(path.join(root, 'UNICODE-LICENSE.txt'))
    .equals(fs.readFileSync(path.join(root, 'test/fixtures/UNICODE-LICENSE.txt'))))
  assert.equal(unambiguousGroupLength(['乐'], 0, 1), null)
  assert.equal(unambiguousGroupLength(['女'], 0, 1), 2)
})
check('unique full-pinyin length affects equal-sized groups; candidate delay is planned', () => {
  const short = [...'一二'], long = [...'中华']
  const opts = { mode: 'natural', baseDelay: 220, seed: 42, typo: false }
  const a = planRun(short, opts), b = planRun(long, opts)
  assert.ok(a.groupStart[0] && b.groupStart[0])
  assert.ok(b.pinyinLengths[0] > a.pinyinLengths[0])
  assert.ok(b.delays[0] > a.delays[0])
  assert.ok(a.candidateMs[0] >= 70 && b.candidateMs[0] >= 70)
  assert.deepEqual(a, planRun(short, opts))
  const ambiguous = planRun([...'音乐'], opts)
  assert.equal(ambiguous.pinyinLengths[0], 0)
  assert.ok(ambiguous.candidateMs[0] > 0)
})
check('every Chinese homophone correction deletes and recommits the full word', () => {
  const text = '我们每天学习中文，这个事情和那个地方都在变化。音乐让大家开心，我们再说一遍。'.repeat(10)
  let checked = 0
  for (let seed = 1; seed <= 80; seed++) {
    const plan = planRun([...text], { mode: 'natural', baseDelay: 220, seed, typo: true, typoRate: 0.3 })
    assert.equal(replay(plan.events), text)
    for (const mistake of plan.typos.values()) {
      if (mistake.kind !== 'wrong-homophone') continue
      assert.equal(mistake.ops.filter((op) => op.back).length, mistake.skip + 1)
      checked++
    }
  }
  assert.ok(checked > 20)
})
check('successful injection simulation still matches Chinese plan duration', () => {
  const { simulate } = require('./humanlike-bench')
  const text = '我们认真记录中文变化。'.repeat(3)
  const plan = planEvents([...text], { mode: 'natural', baseDelay: 220, seed: 20261012, typo: true })
  assert.equal(replay(plan.events), text)
  assert.equal(simulate(plan.events).durationMs, plan.runMs)
})
console.log(`Pinyin timing: ${passed} passed, 0 failed`)
