'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { measure, merge } = require('../electron/typer/model/calibration')
const { planEvents, replay } = require('../electron/typer/model/planner')
const storage = require('../electron/typer/model/storage')
const { fitOwnDelay, TRAINING_PASSAGES } = require('../electron/typer/model/fit')

function sample(scale = 1) {
  let down = 0
  const events = []
  for (let i = 0; i <= 52; i++) {
    if (i > 0) down += (i === 10 || i === 36 ? 600 : 100) * scale
    const ch = i === 20 || i === 21 || i === 40 ? 'Backspace' : i % 4 === 0 ? ' ' : 'key'
    events.push({ ch, down, up: down + 75 })
  }
  return { events, outputChars: 47 }
}

// The same sitting with the characters it produced, and the passage they
// rebuild — a sample in the training box's current format.
function typedSample() {
  const reference = TRAINING_PASSAGES[0]
  const events = [...reference].map((key, i) => ({
    key, ch: key === ' ' || key === '\n' ? key : /[,;]/.test(key) ? ',' : /[.!?]/.test(key) ? '.' : 'key',
    down: i * 100, up: i * 100 + 75,
  }))
  return { reference, outputChars: [...reference].length, events }
}

function checkMeasurements() {
  const input = sample()
  const { ok, profile, quality } = measure(input)
  assert.equal(ok, true)
  assert.equal(profile.keys, 53)
  assert.equal(profile.motorMean, 100)
  assert.equal(profile.averageMsPerChar, 6200 / 46)
  assert.equal(profile.dwellMean, 75)
  assert.equal(profile.thinkingRate, 2 / 52)
  assert.equal(profile.pauseMedian, 600)
  assert.equal(profile.typoRate, 2 / 50)
  assert.equal(quality.corrections, 2)
  assert.equal(quality.transitions, 50)
  assert.equal(quality.pauses, 2)
  assert.equal(measure({ events: input.events }).profile.averageMsPerChar, undefined)
  assert.equal(measure({ events: input.events.slice(0, 20) }).ok, false)
  assert.equal(measure({ ...input, outputChars: 100 }).ok, false)
  assert.equal(measure({ ...input, events: input.events.slice().reverse() }).ok, false)

  const personal = merge(merge(null, profile), measure(sample(2)).profile)
  assert.equal(personal.keys, 106)
  assert.equal(personal.sessions, 2)
  assert.equal(personal.motorMean, 135)
  console.log('PASS calibration measures pace, holds, pauses and corrections and merges valid sittings')
}

function checkPlan() {
  const chars = [...'A quiet room, a careful writer. Ready for the next sentence? '.repeat(20)]
  const opts = { mode: 'natural', seed: 42, baseDelay: 260, inject: 'scancode', typo: true }
  const personal = {
    keys: 6000, motorMean: 260, localVariance: 0.01, paceAutocorrelation: 0.5,
    dwellMean: 150, dwellSigma: 0.15, typoRate: 0.14, boundaryThinkingRate: 0.18,
    commaPause: 900, periodPause: 1450, pauseMedian: 800, warmupSlowdown: 0.5,
  }

  const adaptive = planEvents(chars, opts)
  const trained = planEvents(chars, { ...opts, personal })
  // Mean, not sum: the trained typist also makes more corrections, and only
  // the last key of a correction advances the text.
  const holds = (plan) => {
    const letters = plan.events.filter((event) => event.advance && /[a-z]/.test(event.ch))
    return letters.reduce((sum, event) => sum + event.hold, 0) / letters.length
  }
  const reading = (plan) => plan.events.filter((event) => event.pauseKind === 'reading')
    .reduce((sum, event) => sum + event.gap, 0)
  assert.equal(adaptive.meta.typist.selection, 'adaptive')
  assert.equal(trained.meta.typist.selection, 'personal')
  assert.equal(trained.meta.typist.effectiveBase, opts.baseDelay)
  assert.ok(trained.meta.typist.confidence > 0.8)
  assert.ok(holds(trained) > holds(adaptive))
  assert.ok(reading(trained) > reading(adaptive))
  assert.ok(trained.meta.typoCount > adaptive.meta.typoCount)
  assert.equal(replay(trained.events), chars.join(''))
  assert.deepEqual(planEvents(chars, { ...opts, personal }), trained)
  assert.equal(planEvents(chars, { ...opts, personal, typoRate: 0 }).meta.typoCount, 0)
  assert.deepEqual(planEvents(chars, { ...opts, personal: null }), adaptive)
  for (const mode of ['stable', 'slow']) {
    const base = { ...opts, mode, typo: false }
    assert.deepEqual(planEvents(chars, { ...base, personal }), planEvents(chars, base))
  }
  console.log('PASS personal model changes the executable plan, respects requested speed and overrides, and replays exactly')
}

async function checkIpc() {
  const main = path.resolve(__dirname, '../electron/main.js')
  const actualRequire = createRequire(main)
  const handlers = new Map()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotyper-personal-'))
  let runWorker
  class TypingWorker extends EventEmitter {
    constructor() { super(); runWorker = this }
    postMessage(message) { this.message = message }
  }
  const mockModules = {
    electron: {
      app: { getPath: () => dir, requestSingleInstanceLock: () => false, quit() {} },
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    },
    './log': { log() {} },
    './diagnostics': { isSelfCheck: () => false },
    './typer/win32': { GetForegroundWindow: () => 321, windowTitle: () => 'Test target' },
    worker_threads: { Worker: TypingWorker },
  }
  const context = vm.createContext({
    process: { env: {}, argv: [], on() {} },
    require: (name) => mockModules[name] ?? actualRequire(name),
    __dirname: path.dirname(main),
    setTimeout: (fn) => fn(),
    setInterval: () => null,
  })
  vm.runInContext(fs.readFileSync(main, 'utf8'), context, { filename: main })
  const invoke = (channel, payload) => handlers.get(channel)({ sender: { id: 1 } }, payload)
  try {
    assert.equal(invoke('model-personal').stats, null)
    assert.equal(invoke('model-calibrate', { events: [] }).ok, false)
    assert.equal(fs.existsSync(storage.fileFor(dir)), false)
    // A passage the keystrokes cannot rebuild is refused, not half-measured.
    assert.equal(invoke('model-calibrate', { ...sample(), reference: 'Private reference' }).ok, false)
    assert.equal(fs.existsSync(storage.fileFor(dir)), false)
    assert.equal(invoke('model-calibrate', { ...typedSample(), typed: 'Private typed text' }).ok, false)
    const extraEvent = typedSample()
    extraEvent.events[0].privateText = 'must never be persisted'
    assert.equal(invoke('model-calibrate', extraEvent).ok, false)
    assert.equal(fs.existsSync(storage.fileFor(dir)), false)
    const first = invoke('model-calibrate', typedSample())
    assert.equal(first.ok, true)
    // "My speed" is the setting the planner, measured like the person, comes
    // out at their speed with — the solved own pace, not the raw trimmed mean.
    const own = (profile) => fitOwnDelay(profile)
    assert.equal(first.stats.recommendedDelay, own(storage.load(dir)))
    assert.ok(first.stats.recommendedDelay >= 70 && first.stats.recommendedDelay <= 160)
    assert.equal(first.stats.charsPerMinute, 600)
    const second = invoke('model-calibrate', sample(2))
    assert.equal(second.sessions, 2)
    const stored = storage.load(dir)
    assert.equal(stored.ownDelay, own(stored))
    assert.equal(invoke('model-personal').stats.recommendedDelay, stored.ownDelay)
    // A chosen speed is what "use my speed" offers, and later sittings keep it;
    // the measured pace underneath is still re-solved.
    storage.save(dir, { ...stored, preferredDelay: 310 })
    assert.equal(invoke('model-personal').stats.recommendedDelay, 310)
    const third = invoke('model-calibrate', sample(3))
    assert.equal(third.stats.recommendedDelay, 310)
    assert.equal(storage.load(dir).ownDelay, own(storage.load(dir)))
    storage.save(dir, stored)
    const raw = fs.readFileSync(storage.fileFor(dir), 'utf8')
    assert.doesNotMatch(raw, /Private|events|reference|typed/)
    // Numbers, and per-key [tries, misses] counts: nothing that spells the text.
    const pair = (v) => Array.isArray(v) && v.length === 2 && v.every(Number.isSafeInteger)
    const counts = (v, key) => v && typeof v === 'object' && Object.keys(v).every((k) => key.test(k)) &&
      Object.values(v).every(Number.isSafeInteger)
    for (const [name, value] of Object.entries(JSON.parse(raw).profile)) {
      if (name === 'keyStats') assert.ok(Object.values(value).every(pair) && Object.keys(value).every((k) => /^[a-z]$/.test(k)))
      else if (name === 'pairStats') assert.ok(Object.values(value).every(pair) && Object.keys(value).every((k) => /^[a-z]{2}$/.test(k)))
      else if (name === 'confusions') assert.ok(counts(value, /^[a-z]{2}$/), name)
      else if (name === 'slipKinds') assert.ok(counts(value, /^[a-z]+$/), name)
      else if (['punctSpace', 'shiftCarry', 'restarts', 'midWordStop'].includes(name)) assert.ok(pair(value), name)
      else assert.ok(Number.isFinite(value), name)
    }
    assert.ok(JSON.parse(raw).profile.keyStats, 'the replayed sitting is counted per key')
    // The accepted training sittings are kept apart, for re-counting later;
    // the refused one with the wrong passage is not among them.
    const kept = fs.readdirSync(storage.sampleDirFor(dir))
    assert.equal(kept.length, 1)
    for (const file of kept) {
      const saved = JSON.parse(fs.readFileSync(path.join(storage.sampleDirFor(dir), file), 'utf8'))
      assert.ok(Array.isArray(saved.events) && saved.events.length > 40)
      assert.equal(saved.typed, undefined)
      assert.notEqual(saved.reference, 'Private reference')
    }

    const text = 'The renderer uses the same calibrated plan as the worker. '.repeat(5)
    const options = { text, mode: 'natural', inject: 'unicode', seed: 25, usePersonalModel: true }
    const estimate = await invoke('plan-duration', { ...options, delayRange: { min: 260, max: 260 } })
    await invoke('start-typing', { ...options, delay: 260, personal: { keys: 9000 } })
    runWorker.emit('message', { type: 'ready' })
    const personal = runWorker.message.opts.personal
    assert.equal(personal.keys, typedSample().events.length + 53)
    assert.equal(estimate.totalMs, planEvents([...text], {
      ...options, typo: true, baseDelay: 260, personal,
    }).runMs)

    fs.writeFileSync(storage.fileFor(dir) + '.tmp', raw)
    assert.equal(invoke('model-forget').cleared, true)
    assert.equal(invoke('model-forget').cleared, false)
    assert.equal(fs.existsSync(storage.fileFor(dir) + '.tmp'), false)
    assert.equal(fs.existsSync(storage.sampleDirFor(dir)), false, 'forgetting the model forgets its sittings')
    assert.equal(invoke('model-personal').hasProfile, false)
    const fallback = await invoke('plan-duration', { ...options, delayRange: { min: 260, max: 260 } })
    assert.equal(fallback.totalMs, planEvents([...text], { ...options, typo: true, baseDelay: 260 }).runMs)
    console.log('PASS real IPC handlers reject unknown fields, archive only fixed sittings, share the worker profile with estimates, and forget it')
  } finally {
    await vm.runInContext('durationClient.close()', context)
    storage.clear(dir)
    fs.rmdirSync(dir)
  }
}

async function main() {
  checkMeasurements()
  checkPlan()
  await checkIpc()
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
