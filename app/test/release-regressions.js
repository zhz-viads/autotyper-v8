'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { flatten, planShift } = require('../electron/typer/model/event-timing')
const { measure, merge } = require('../electron/typer/model/calibration')
const { planRun } = require('../electron/typer/rhythm')
const { TRAINING_PASSAGES } = require('../electron/typer/model/fit')
const storage = require('../electron/typer/model/storage')
let passed = 0
function test(name, fn) { fn(); passed++; console.log('PASS ' + name) }

const record = (keys) => keys.map((key, i) => ({ key,
  ch: key === 'Backspace' ? key : key === ' ' || key === '\n' ? key : /[,;]/.test(key) ? ',' : /[.!?]/.test(key) ? '.' : 'key',
  down: i * 200, up: i * 200 + 60 }))
const sample = () => ({ reference: TRAINING_PASSAGES[0], outputChars: TRAINING_PASSAGES[0].length,
  events: record([...TRAINING_PASSAGES[0]]) })

test('archive whitelist rejects text, nested extras, invalid key classes and times', () => {
  const good = sample()
  assert.deepEqual(storage.validateSample(good), good)
  for (const mutate of [
    s => { s.extra = 'secret' },
    s => { s.reference = 'a'.repeat(s.outputChars) },
    s => { s.outputChars-- },
    s => { s.events[0].extra = 'secret' },
    s => { s.events[0].key = 'ab' },
    s => { s.events[0].ch = 'unknown' },
    s => { s.events[0].down = -1 },
    s => { s.events[1].down = -1 },
    s => { s.events[0].up = Infinity },
    s => { s.events[0].up = -1 },
  ]) {
    const invalid = structuredClone(good); mutate(invalid)
    assert.throws(() => storage.validateSample(invalid))
  }
  assert.equal(storage.validateSample({ events: [{ ch: 'key', down: 0 }] }), null)
})

test('archive keeps distinct sittings, caps at 60 and clears both local stores', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotyper-archive-'))
  try {
    const names = new Set()
    for (let i = 0; i < 62; i++) names.add(storage.saveSample(dir, sample()))
    assert.equal(names.size, 62)
    assert.equal(fs.readdirSync(storage.sampleDirFor(dir)).length, 60)
    assert.equal(storage.saveSample(dir, { events: [] }), null)
    storage.save(dir, { keys: 100 })
    storage.clear(dir)
    assert.equal(fs.existsSync(storage.fileFor(dir)), false)
    assert.equal(fs.existsSync(storage.sampleDirFor(dir)), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('profile schema omits unknown and out-of-range fields and zero opportunities', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotyper-schema-'))
  try {
    storage.save(dir, { habitVersion: 2, keys: 123, sessions: 1, motorMean: 240, ownDelay: 1e12,
      secret: 123, errorMix: { premature: 0.1, invented: 0.5 }, punctSpace: [0, 0], restarts: [5, 6], shiftCarry: [2, 1],
      keyStats: { a: [1e12, 2], b: [10, 3], c: [1.5, 1] },
      confusions: { az: 2, aa: 1, a7: 1, za: 1e12 }, slipKinds: { invented: 100, case: 2 },
      localVariance: 999, typoRate: 1, otherRetypes: 3 })
    assert.deepEqual(storage.load(dir), { habitVersion: 2, keys: 123, sessions: 1, motorMean: 240, errorMix: { premature: 0.1 }, shiftCarry: [2, 1],
      keyStats: { b: [10, 3] }, confusions: { az: 2 }, slipKinds: { case: 2 }, otherRetypes: 3 })
    storage.save(dir, { keys: 123, motorMean: 240, shiftCarry: [3, 2], restarts: [16, 6], keyStats: { b: [10, 3] } })
    assert.deepEqual(storage.load(dir), { keys: 123, motorMean: 240, keyStats: { b: [10, 3] } })
    const retrained = merge(storage.load(dir), { keys: 50, habitVersion: 2, shiftCarry: [1, 1], restarts: [13, 1] })
    assert.deepEqual(retrained.shiftCarry, [1, 1])
    assert.equal(retrained.keys, 173)
    storage.save(dir, { keys: 1.5 })
    assert.equal(storage.load(dir), null)
    const merged = merge({ keys: 1e9, sessions: 1e9, punctSpace: [1e9, 5e8],
      confusions: { az: 1e9 }, otherRetypes: 1e9 },
      { keys: 100, punctSpace: [100, 50], confusions: { az: 100 }, otherRetypes: 1 })
    assert.equal(merged.keys, 1e9)
    assert.equal(merged.sessions, 1e9)
    assert.deepEqual(merged.punctSpace, [1e9, 5e8])
    assert.equal(merged.confusions.az, 1e9)
    assert.equal(merged.otherRetypes, 1e9)
  } finally { storage.clear(dir); fs.rmdirSync(dir) }
})

test('Shift carry has one first opportunity; correct non-prefix deletion is not a restart', () => {
  const reference = 'xx On summer. ' + 'plain words here. '.repeat(4)
  const keys = []
  for (let i = 0; i < reference.length; i++) {
    if (i === 4) keys.push('N', 'Backspace', 'N', 'Backspace')
    if (i === 6) keys.push('s', 'u', 'Backspace', 'Backspace', 's', 'u', 'Backspace', 'Backspace')
    keys.push(reference[i])
    if (reference[i] === '.') keys.push('Backspace', '.')
  }
  const result = measure({ reference, outputChars: reference.length, events: record(keys) })
  assert.equal(result.ok, true)
  assert.deepEqual(result.profile.shiftCarry, [1, 1])
  assert.deepEqual(result.profile.restarts, [13, 1])
  assert.equal(result.profile.restartLength, 2)
  assert.equal(result.profile.otherRetypes, 5)
})

test('zero punctuation opportunities produce the same plan as missing observations', () => {
  const chars = [...'One small word, another word. '.repeat(10)]
  const opts = { mode: 'natural', baseDelay: 280, seed: 13, personal: { keys: 4000, motorMean: 280 } }
  assert.deepEqual(planRun(chars, opts), planRun(chars, { ...opts, personal: { ...opts.personal, punctSpace: [0, 0] } }))
})

const cases = [
  ['neighbor', 'fox', ['g', 'o', 'x', null, null, null, 'f', 'o', 'x'],
    [1, 2, 3, 2, 1, 0, 1, 2, 3], ['slip','slip','slip','fix','fix','fix','fix','fix','fix']],
  ['insertion', 'fox', ['f', 'g', 'o', 'x', null, null, null, 'o', 'x'],
    [1, 1, 2, 3, 2, 1, 1, 2, 3], ['type','slip','slip','slip','fix','fix','fix','fix','fix']],
  ['omission', 'fox', ['o', 'x', null, null, 'f', 'o', 'x'],
    [2, 3, 2, 0, 1, 2, 3], ['slip','slip','fix','fix','fix','fix','fix']],
  ['transpose', 'fo', ['o', 'f', null, null, 'f', 'o'],
    [1, 2, 1, 0, 1, 2], ['slip','slip','fix','fix','fix','fix']],
  ['shift-carry', 'Fox', ['F', 'O', 'x', null, null, 'o', 'x'],
    [1, 2, 3, 2, 1, 2, 3], ['type','slip','slip','fix','fix','fix','fix']],
  ['restart', 'fo', ['f', 'o', null, null, 'f', 'o'],
    [1, 2, 1, 0, 1, 2], ['type','type','restart','restart','restart','restart']],
]
for (const [kind, reference, keys, ahead, phases] of cases) {
  test('every preview frame: ' + kind, () => {
    const ops = keys.map(ch => ch === null ? { back: true } : { ch })
    const events = flatten([...reference], reference.split('').map(() => 100), reference.split('').map(() => 60),
      new Map([[0, { kind, skip: reference.length - 1, ops }]]))
    assert.deepEqual(events.map(e => e.preview.ahead), ahead)
    assert.deepEqual(events.map(e => e.preview.state), phases)
    assert.equal(events.filter(e => e.preview.notice).length, 1)
    assert.equal(events.at(-1).advance, reference.length)
    if (kind === 'shift-carry') assert.equal(events[1].preview.wrong, 'O')
  })
}

test('right Shift is bounded per article, reproducible and timing-neutral', () => {
  for (const n of [1, 10, 24, 25, 120, 200]) for (let seed = 0; seed < 200; seed++) {
    const make = () => [...'A '.repeat(n)].map(ch => ({ t: 'key', ch, gap: 150, gapBasis: 'press', hold: 50 }))
    const events = planShift(make(), { mode: 'natural', inject: 'scancode', seed })
    const right = events.filter(e => e.shiftStart && e.shiftSide === 'right').length
    assert.ok(right >= (n >= 25 ? 1 : 0) && right <= Math.min(4, n))
    assert.deepEqual(events, planShift(make(), { mode: 'natural', inject: 'scancode', seed }))
  }
  const none = planShift([{ t: 'key', ch: 'H' }], { mode: 'natural', seed: 1 })
  assert.equal(none[0].shiftSide, undefined)
})
test('a single left-hand capital stays rare across short sentences', () => {
  let rights = 0
  for (let seed = 1; seed <= 200; seed++) {
    const { events } = require('../electron/typer/rhythm').planRun([...'The cat sat on the mat today.'],
      { mode: 'natural', baseDelay: 220, seed, typo: false })
    rights += events.filter(e => e.shiftStart && e.shiftSide === 'right').length
  }
  assert.ok(rights >= 2 && rights <= 16, `${rights}/200 short sentences used right Shift`)
  console.log(`Short-sentence right Shift: ${rights}/200`)
})
test('an article with about 120 Shift starts keeps one to four right Shifts', () => {
  const text = 'The quick Brown fox Saw a Dog and Told Ann. Rain came. '.repeat(18)
  for (let seed = 1; seed <= 200; seed++) {
    const { events } = require('../electron/typer/rhythm').planRun([...text],
      { mode: 'natural', baseDelay: 220, seed, typo: false })
    assert.equal(events.filter(e => e.shiftStart).length, 126)
    const right = events.filter(e => e.shiftStart && e.shiftSide === 'right').length
    assert.ok(right >= 1 && right <= 4, `seed ${seed}: ${right} right Shifts`)
  }
})
console.log('Release regressions: ' + passed + ' passed, 0 failed')
