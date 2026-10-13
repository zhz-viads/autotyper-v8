'use strict'

// Deterministic, offline contract for the continuous adaptive person. Neither
// the duration sweep nor replay loads Win32 or sends a keyboard event.
const assert = require('node:assert/strict')
const { adaptiveTypist, buildPlan, planRun, NATURAL_MIN_DELAY } = require('../electron/typer/rhythm')
const { planEvents, replay } = require('../electron/typer/model/planner')

const english = [...'The quick brown fox types NASA and HTTP, then pauses at a comma and reads the next sentence. '.repeat(2)]
const mixed = [...'今天我们检查 English、NASA 和数字 12345 的节奏，再写一段中文。\n'.repeat(3)]
const reviewedMixed = [...'周一上午我们讨论了 Project Alpha 的进度，David 说 API 还差两个接口。\n下午三点再开会，记得带上 report.pdf 和测试数据！'.repeat(2)]
const seeds = [1, 11, 42, 24301, 31337, 20261012, 777777]
let worstStep = { increase: 0 }, worstDrop = { decrease: 0 }
let correctedStep = { increase: 0 }, correctedDrop = { decrease: 0 }
for (const [kind, chars] of [['English', english], ['mixed', mixed], ['reviewed mixed', reviewedMixed]]) for (const seed of seeds) {
  let previous = null, previousCorrected = null
  for (let delay = 70; delay <= 1000; delay++) {
    // The 1ms continuity contract applies to the base typist only. Optional
    // corrections have a discrete event count, so their jumps are reported
    // here and validated by the separate solver and replay contracts.
    const value = planRun(chars, { mode: 'natural', baseDelay: delay, seed, typo: false }).runMs
    if (previous !== null) {
      const delta = (value - previous) / previous
      if (delta > worstStep.increase) worstStep = { increase: delta, kind, seed, delay }
      if (delta < worstDrop.decrease) worstDrop = { decrease: delta, kind, seed, delay }
    }
    previous = value
    const withCorrections = planRun(chars, { mode: 'natural', baseDelay: delay, seed, typo: true }).runMs
    if (previousCorrected !== null) {
      const delta = (withCorrections - previousCorrected) / previousCorrected
      if (delta > correctedStep.increase) correctedStep = { increase: delta, kind, seed, delay }
      if (delta < correctedDrop.decrease) correctedDrop = { decrease: delta, kind, seed, delay }
    }
    previousCorrected = withCorrections
  }
}
console.log(`Adaptive duration sweep: max adjacent increase ${(worstStep.increase * 100).toFixed(3)}% ` +
  `(${worstStep.kind}, seed ${worstStep.seed}, ${worstStep.delay}ms); max drop ` +
  `${(worstDrop.decrease * 100).toFixed(3)}%`)
console.log(`Optional corrections (descriptive, discrete event count): max increase ` +
  `${(correctedStep.increase * 100).toFixed(3)}%, max drop ${(correctedDrop.decrease * 100).toFixed(3)}%`)
assert.ok(worstStep.increase <= 0.02, 'adjacent base-typist duration jump exceeds 2%')
assert.ok(worstDrop.decrease >= 0, 'base-typist duration decreased as requested pace slowed')

// "ms/字" is the executed press-to-press interval between adjacent letters:
// the worker never presses sooner than the previous physical key's hold plus
// Shift lag plus 4ms, and a key opening a Shift press waits its Shift lead.
// Measured here from the EventPlan by those execution rules, independently of
// the planner's own calibration helper. A capital-heavy text is included
// because Shift lead/lag is exactly what the planned gap alone leaves out.
const capitals = [...'NASA and ESA met JPL at HTTP Labs; The API Team sent JSON, XML and CSV Files to Dr Smith. '.repeat(2)]
const executedLetterInterval = (events) => {
  const physical = (ev) => ev.t === 'back' || /^[\x20-\x7e\t\n]$/.test(ev.ch)
  let sum = 0, count = 0
  for (let i = 1; i < events.length; i++) {
    const ev = events[i], prev = events[i - 1]
    if (!/^[A-Za-z]$/.test(ev.ch || '') || !/^[A-Za-z]$/.test(prev.ch || '') || ev.gapBasis !== 'press') continue
    const prevHold = physical(prev) ? prev.hold + (prev.shiftEnd ? prev.shiftLag : 0) : 0
    sum += prevHold + Math.max(4, ev.gap - prevHold) + (physical(ev) && ev.shiftStart ? ev.shiftLead : 0)
    count++
  }
  return sum / count
}
let worstMotor = { error: 0 }
for (const [kind, chars] of [['English', english], ['capitals', capitals]]) {
  for (const delay of [70, 85, 100, 120, 180, 220, 260, 320, 500]) for (const seed of seeds) {
    const plan = planRun(chars, { mode: 'natural', baseDelay: delay, seed, typo: false })
    const realised = executedLetterInterval(plan.events)
    const error = Math.abs(realised - delay) / delay
    if (error > worstMotor.error) worstMotor = { error, kind, delay, seed, realised }
    assert.equal(plan.typist.id, 'adaptive')
    assert.equal(plan.typist.minDelay, NATURAL_MIN_DELAY)
    assert.deepEqual(plan, planRun(chars, { mode: 'natural', baseDelay: delay, seed, typo: false }))
  }
}
assert.ok(worstMotor.error <= 0.03, `executed letter interval outside ±3%: ${JSON.stringify(worstMotor)}`)
const statistics = (xs) => {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length) / Math.abs(mean)
}
const spreadText = [...'the quick brown fox types quite carefully and slowly. '.repeat(40)]
const letterSpread = (delay) => {
  const plan = buildPlan(spreadText, { mode: 'natural', baseDelay: delay, seed: 42 })
  return statistics([...plan.delays].filter((_, i) =>
    i && /^[A-Za-z]$/.test(spreadText[i]) && /^[A-Za-z]$/.test(spreadText[i - 1])))
}
assert.ok(letterSpread(1000) > letterSpread(70) + 0.04,
  'slow natural typing must have a wider observed letter-gap distribution')
const people = Array.from({ length: 30 }, (_, seed) => {
  const p = buildPlan(english, { mode: 'natural', baseDelay: 220, seed }).typist
  return [p.typoRate, p.thinkP, p.variation, p.dwell]
})
const cvs = ['typoRate', 'thinkP', 'variation', 'dwell'].map((name, i) => [name, statistics(people.map((p) => p[i]))])
for (const [name, cv] of cvs) assert.ok(cv > 0 && Number.isFinite(cv), `${name} must vary across people`)
// 200 people per speed, so the check does not depend on a lucky seed batch.
// Nobody may sit exactly on an extreme template's value: a hard clamp used to
// put about half the people at 70ms and 1000ms on one identical number.
const { HUMAN_TYPIST_TEMPLATES } = require('../electron/typer/rhythm')
for (const delay of [70, 120, 220, 500, 1000]) {
  const population = Array.from({ length: 200 }, (_, seed) => adaptiveTypist(delay, 1000 + seed))
  for (const name of ['think', 'pause', 'dwell', 'typoRate', 'variation']) {
    const values = population.map((person) => person[name])
    const variation = statistics(values)
    assert.ok(variation > 0.02, `${name} loses individual variation at ${delay}ms: ${variation}`)
    const anchors = HUMAN_TYPIST_TEMPLATES.map((t) => t[name])
    const edges = [Math.min(...anchors), Math.max(...anchors)]
    const piled = values.filter((v) => edges.some((edge) => Math.abs(v - edge) < 1e-9)).length
    assert.equal(piled, 0, `${piled}/200 people piled on a template edge for ${name} at ${delay}ms`)
  }
}
for (const target of [120, 180, 220, 260, 320]) {
  const p = adaptiveTypist(target, 42)
  assert.ok(Math.abs(p.weights.reduce((sum, item) => sum + item.weight, 0) - 1) < 1e-12)
  assert.equal(p.id, 'adaptive')
}
for (const chars of [english, mixed]) for (const seed of seeds) {
  const plan = planEvents(chars, { mode: 'natural', baseDelay: 220, seed, typo: true })
  assert.equal(replay(plan.events), chars.join(''))
  let count = 0
  for (const event of plan.events) {
    if (event.t === 'back') { count--; assert.ok(count >= 0, 'Backspace crossed start of run') }
    else count++
  }
}
console.log(`Adaptive model: motor worst ${(worstMotor.error * 100).toFixed(3)}%; parameter CV ` +
  cvs.map(([name, cv]) => `${name}=${cv.toFixed(3)}`).join(', ') + '; replay/backspace pass')
