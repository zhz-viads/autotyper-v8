'use strict'
const assert = require('node:assert/strict')
const calibration = require('../electron/typer/model/calibration')
let stored = { keys: 500, motorMean: 0, dwellMean: 0, sessions: 1 }
stored = calibration.merge(stored, { keys: 500, motorMean: 200, dwellMean: 90 })
assert.equal(stored.motorMean, 100)
assert.equal(stored.dwellMean, 45)
const bounded = calibration.merge({ keys: 500, motorMean: 100 }, { keys: 500, motorMean: 1000 })
assert.ok(bounded.motorMean <= 135)
assert.equal(calibration.measure(null).ok, false)
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const storage = require('../electron/typer/model/storage')
const { createProfile } = require('../electron/typer/model/profile')
const { RandomSource } = require('../electron/typer/model/random')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotyper-storage-test-'))
const target = storage.fileFor(dir)
const originalRename = fs.renameSync
try {
  fs.writeFileSync(target, JSON.stringify({ version: 1, profile: {
    keys: 500, motorMean: 'broken', localVariance: -1, dwellMean: null,
    errorMix: { neighbor: 'bad', transpose: 0.2 }, chunk: [],
  } }))
  const personal = storage.load(dir)
  assert.equal(personal.motorMean, undefined)
  assert.equal(personal.localVariance, undefined)
  assert.equal(personal.chunk, undefined)
  assert.deepEqual(personal.errorMix, { transpose: 0.2 })
  const profile = createProfile({ personal, rng: new RandomSource(1) })
  function finite(object) { for (const value of Object.values(object)) { if (typeof value === 'number') assert.ok(Number.isFinite(value)); else if (value && typeof value === 'object') finite(value) } }
  finite(profile)
  let attempts = 0
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    attempts = 0
    fs.renameSync = (...args) => { if (++attempts < 3) throw Object.assign(new Error('locked'), { code }); return originalRename(...args) }
    storage.save(dir, { keys: 100, motorMean: 180 })
    assert.equal(attempts, 3)
  }
  assert.equal(storage.load(dir).motorMean, 180)
  fs.renameSync = () => { throw Object.assign(new Error('denied'), { code: 'EIO' }) }
  assert.throws(() => storage.save(dir, { keys: 100 }), /denied/)
  fs.writeFileSync(target, '{corrupt')
  assert.equal(storage.load(dir), null)
} finally {
  fs.renameSync = originalRename
  for (const file of [target, target + '.tmp']) { if (fs.existsSync(file)) fs.unlinkSync(file) }
  fs.rmdirSync(dir)
}
const { planTypos } = require('../electron/typer/typo')
const { planEvents, replay } = require('../electron/typer/model/planner')
const chars = [...'        我们𠮷好']
const groupStart = new Uint8Array(chars.length), groupLen = new Uint8Array(chars.length)
groupStart[8] = 1; groupLen[8] = 3
for (let seed = 1; seed <= 200; seed++) {
  assert.equal(planTypos(chars, { seed, rate: 1, groupStart, groupLen }).has(8), false)
  const plan = planEvents(chars, { mode: 'natural', seed, typo: true, typoRate: 0.2 })
  assert.equal(replay(plan.events), chars.join(''))
}
console.log('Model robustness: 8 passed, 0 failed')
