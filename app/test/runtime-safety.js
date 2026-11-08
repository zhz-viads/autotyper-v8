'use strict'

// No native input: injectable state/time tests plus the real worker scheduler
// in a VM whose entire Win32 boundary is a fake. No Electron window is opened.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const C = require('../electron/typer/control')
const { planEvents } = require('../electron/typer/model/planner')
const { createKeyboardSession, createPauseController } = require('../electron/typer/runtime-safety')
let passed = 0
let failed = 0
function test(name, body) {
  try { body(); passed++; console.log(`PASS ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`) }
}

function keyboardFixture(initial = {}) {
  let snapshot = { hkl: 1, langId: 0x804, open: 0, conversion: 0, ...initial }
  const plans = []
  const injectors = []
  let reads = 0
  const session = createKeyboardSession({
    text: 'abc', requested: 'auto',
    readState: () => { reads++; return snapshot },
    planInjection: (text, hkl, requested, langId, clear) => {
      plans.push({ text, hkl, requested, langId, clear })
      return { blocked: langId === 0x804 && !clear, mode: 'scancode', reason: '请切到英文后继续' }
    },
    createInjector: (settings) => {
      const injector = { ...settings, cache: new Map(), stats: { scancode: 0 } }
      injectors.push(injector)
      return injector
    },
  })
  return { session, plans, injectors, get reads() { return reads }, set: (patch) => { snapshot = { ...snapshot, ...patch } } }
}

test('unchanged resume still reads state but does not replan', () => {
  const f = keyboardFixture()
  assert.equal(f.session.refresh().blocked, false)
  assert.equal(f.session.refresh().changed, false)
  assert.equal(f.reads, 2)
  assert.equal(f.plans.length, 1)
  assert.equal(f.injectors.length, 1)
})
for (const [name, patch] of [['HKL', { hkl: 2 }], ['open', { open: 1 }], ['conversion', { conversion: 1 }]]) {
  test(`${name} change replans before resume`, () => {
    const f = keyboardFixture()
    f.session.refresh()
    f.set(patch)
    assert.equal(f.session.refresh().changed, true)
    assert.equal(f.plans.length, 2)
  })
}
test('new HKL creates an empty classifier cache and preserves sent totals', () => {
  const f = keyboardFixture()
  f.session.refresh()
  f.session.injector.cache.set('old', 1)
  f.session.injector.stats.scancode = 3
  f.set({ hkl: 2 })
  f.session.refresh()
  assert.equal(f.injectors.length, 2)
  assert.equal(f.session.injector.hkl, 2)
  assert.equal(f.session.injector.cache.size, 0)
  assert.equal(f.session.injector.stats.scancode, 3)
})
for (const [name, state, blocked] of [
  ['native conversion', { open: 1, conversion: 1 }, true],
  ['full-shape conversion', { open: 1, conversion: 8 }, true],
  ['IME open in direct conversion', { open: 1, conversion: 0 }, false],
  ['unknown open status', { open: null, conversion: 0 }, true],
  ['unknown conversion', { open: 1, conversion: null }, true],
  ['missing conversion', { open: 1, conversion: undefined }, true],
]) {
  test(`${name} is handled conservatively`, () => {
    assert.equal(keyboardFixture(state).session.refresh().blocked, blocked)
  })
}
test('blocked HKL is not installed; switching back restores the safe plan', () => {
  const f = keyboardFixture()
  f.session.refresh()
  f.set({ hkl: 2, open: 1, conversion: 1 })
  assert.equal(f.session.refresh().blocked, true)
  assert.equal(f.session.injector.hkl, 1)
  f.set({ hkl: 1, open: 0, conversion: 0 })
  assert.equal(f.session.refresh().blocked, false)
  assert.equal(f.plans.length, 3)
})

function pauseFixture(initialF8 = 0) {
  const ctl = new Int32Array(C.createControl())
  const f = { ctl, time: 0, f8: initialF8, escape: false, reason: C.PAUSE_NONE, mouse: false, messages: [], reads: 0 }
  f.controller = createPauseController({
    ctl,
    readF8: () => { const value = f.f8; f.f8 &= 0x8000; return value },
    escapeDown: () => f.escape,
    mouseActive: () => f.mouse,
    now: () => f.time,
    sleep: (ms) => {
      f.time += ms
      if (f.time > 2000) throw new Error('Pause test did not terminate')
      if (f.tick) f.tick()
    },
    guard: () => f.reason,
    beforeResume: () => {
      f.reads++
      if (f.onRead) f.onRead()
      return { blocked: !!f.blocked, reason: '请切到英文后继续', state: {} }
    },
    post: (type, data) => f.messages.push({ type, ...data, time: f.time }),
  })
  f.stopAt = (time) => { if (f.time >= time) Atomics.store(ctl, C.IDX_STOP, 1) }
  return f
}
test('F8 tap from before controller creation does not pause the first poll', () => {
  const f = pauseFixture(1)
  assert.equal(f.controller.pollControl(), null)
  assert.equal(Atomics.load(f.ctl, C.IDX_PAUSE), C.PAUSE_NONE)
  f.f8 = 1
  assert.equal(f.controller.pollControl(), 'pause')
})
test('F8 held at controller creation requires release and a new press', () => {
  const f = pauseFixture(0x8001)
  assert.equal(f.controller.pollControl(), null)
  assert.equal(f.controller.pollControl(), null)
  assert.equal(Atomics.load(f.ctl, C.IDX_PAUSE), C.PAUSE_NONE)
  f.f8 = 0
  assert.equal(f.controller.pollControl(), null)
  f.f8 = 0x8000
  assert.equal(f.controller.pollControl(), 'pause')
})
test('F8 low-bit-only tap toggles the user pause latch', () => {
  const f = pauseFixture()
  f.f8 = 1
  assert.equal(f.controller.pollControl(), 'pause')
  assert.equal(Atomics.load(f.ctl, C.IDX_PAUSE), C.PAUSE_UI)
  f.f8 = 1
  assert.equal(f.controller.pollControl(), null)
})
test('held F8 does not repeatedly toggle and high-bit edge is a fallback', () => {
  const f = pauseFixture()
  f.f8 = 0x8000
  assert.equal(f.controller.pollControl(), 'pause')
  f.f8 = 0x8001
  assert.equal(f.controller.pollControl(), 'pause')
  f.f8 = 0
  f.controller.pollControl()
  f.f8 = 0x8001
  assert.equal(f.controller.pollControl(), null)
})
test('returning focus requires 400ms, not the next poll', () => {
  const f = pauseFixture()
  f.reason = C.PAUSE_WINDOW
  f.tick = () => { if (f.time === 25) f.reason = C.PAUSE_NONE }
  assert.equal(f.controller.pauseLoop(C.PAUSE_WINDOW), null)
  assert.equal(f.time, 425)
  assert.equal(f.reads, 1)
})
test('a second focus loss restarts the whole stability window', () => {
  const f = pauseFixture()
  f.tick = () => { f.reason = f.time === 250 ? C.PAUSE_WINDOW : C.PAUSE_NONE }
  assert.equal(f.controller.pauseLoop(C.PAUSE_WINDOW), null)
  assert.equal(f.time, 675)
})
for (const button of ['left', 'right']) {
  test(`${button} mouse drag must end before the 400ms stability window`, () => {
    const f = pauseFixture()
    f.mouse = true
    f.tick = () => { f.mouse = f.time < 200 }
    assert.equal(f.controller.pauseLoop(C.PAUSE_WINDOW), null)
    assert.equal(f.time, 600)
  })
}
test('a brief mouse click restarts the stability window', () => {
  const f = pauseFixture()
  f.tick = () => { f.mouse = f.time === 350 }
  f.controller.pauseLoop(C.PAUSE_WINDOW)
  assert.equal(f.time, 775)
})
test('a click during IME refresh cannot bypass focus settling', () => {
  const f = pauseFixture()
  f.onRead = () => { if (f.reads === 1) f.mouse = true }
  f.tick = () => { f.mouse = false }
  f.controller.pauseLoop(C.PAUSE_WINDOW)
  assert.equal(f.time, 825)
  assert.equal(f.reads, 2)
})
test('F8 during automatic pause remains latched after focus returns', () => {
  const f = pauseFixture()
  f.reason = C.PAUSE_WINDOW
  f.tick = () => {
    if (f.time === 25) f.f8 = 1
    if (f.time === 50) f.reason = C.PAUSE_NONE
    f.stopAt(700)
  }
  assert.equal(f.controller.pauseLoop(C.PAUSE_WINDOW), 'stop')
  assert.equal(Atomics.load(f.ctl, C.IDX_PAUSE), C.PAUSE_UI)
  assert.equal(Atomics.load(f.ctl, C.IDX_AUTO_PAUSE), C.PAUSE_NONE)
  assert.ok(!f.messages.some((m) => m.type === 'resumed'))
})
for (const reason of [C.PAUSE_MODIFIER, C.PAUSE_CASE]) {
  test(`user pause survives automatic reason ${reason} clearing`, () => {
    const f = pauseFixture()
    f.reason = reason
    f.tick = () => {
      if (f.time === 25) f.f8 = 1
      if (f.time === 50) f.reason = C.PAUSE_NONE
      f.stopAt(100)
    }
    assert.equal(f.controller.pauseLoop(reason), 'stop')
    assert.equal(Atomics.load(f.ctl, C.IDX_PAUSE), C.PAUSE_UI)
    assert.ok(!f.messages.some((m) => m.type === 'resumed'))
  })
}
test('UI/tray resume clears only the user latch, not unsafe focus', () => {
  const f = pauseFixture()
  Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_UI)
  f.reason = C.PAUSE_WINDOW
  f.tick = () => { Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_NONE); f.stopAt(100) }
  assert.equal(f.controller.pauseLoop(C.PAUSE_UI), 'stop')
  assert.ok(!f.messages.some((m) => m.type === 'resumed'))
})
test('revalidated blocked IME remains paused and reports an actionable message', () => {
  const f = pauseFixture()
  f.blocked = true
  f.tick = () => f.stopAt(100)
  assert.equal(f.controller.pauseLoop(C.PAUSE_UI), 'stop')
  assert.equal(Atomics.load(f.ctl, C.IDX_STATE), C.STATE_PAUSED)
  assert.equal(Atomics.load(f.ctl, C.IDX_AUTO_PAUSE), C.PAUSE_IME)
  assert.ok(f.messages.some((m) => m.reason === C.PAUSE_IME && m.message.includes('切到英文')))
  assert.ok(!f.messages.some((m) => m.type === 'resumed'))
})
test('safe IME resumes only after both user and automatic pauses clear', () => {
  const f = pauseFixture()
  f.blocked = true
  f.tick = () => {
    if (f.time === 25) f.f8 = 1
    if (f.time === 50) f.blocked = false
    if (f.time === 100) f.f8 = 1
  }
  assert.equal(f.controller.pauseLoop(C.PAUSE_UI), null)
  assert.equal(f.time, 100)
})
test('concurrent UI resume cannot skip the keyboard refresh', () => {
  const ctl = new Int32Array(C.createControl())
  Atomics.store(ctl, C.IDX_PAUSE, C.PAUSE_UI)
  let pauseReads = 0
  let refreshes = 0
  let sleeps = 0
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/typer/runtime-safety.js'), 'utf8'), {
    module, require: () => C,
    Atomics: {
      store: Atomics.store, compareExchange: Atomics.compareExchange,
      load: (array, index) => {
        const result = Atomics.load(array, index)
        if (index === C.IDX_PAUSE && ++pauseReads === 2) Atomics.store(array, index, C.PAUSE_NONE)
        return result
      },
    },
  })
  const controller = module.exports.createPauseController({
    ctl, readF8: () => 0, escapeDown: () => false, mouseActive: () => false,
    now: () => 0, guard: () => C.PAUSE_NONE,
    sleep: () => { assert.ok(++sleeps < 3) }, post: () => {},
    beforeResume: () => { refreshes++; return { blocked: false, state: {} } },
  })
  assert.equal(controller.pauseLoop(C.PAUSE_UI), null)
  assert.equal(sleeps, 1)
  assert.equal(refreshes, 1)
})
for (const signal of ['stop', 'escape', 'pause', 'focus']) {
  test(`${signal} arriving during IME read is checked before resuming`, () => {
    const f = pauseFixture()
    f.onRead = () => {
      if (signal === 'stop') Atomics.store(f.ctl, C.IDX_STOP, 1)
      if (signal === 'escape') f.escape = true
      if (signal === 'pause') Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_UI)
      if (signal === 'focus') f.reason = C.PAUSE_WINDOW
    }
    f.tick = () => f.stopAt(100)
    assert.equal(f.controller.pauseLoop(C.PAUSE_UI), 'stop')
    assert.ok(!f.messages.some((m) => m.type === 'resumed'))
  })
}

function runWorker(configure) {
  const ctl = new Int32Array(C.createControl())
  const f = {
    ctl, time: 0, target: 1, f8: 0, left: 0, right: 0, escape: false, caps: false,
    state: { hkl: 1, langId: 0x804, open: 0, conversion: 0 },
    messages: [], sent: [], injectors: [], reads: 0,
  }
  const VK = { F8: 0x77, ESCAPE: 0x1b, SHIFT: 0x10, LBUTTON: 1, RBUTTON: 2 }
  const fakeWin32 = {
    VK, assertSizes() {}, GetForegroundWindow: () => f.target, windowTitle: () => 'Safe fixture', windowClass: () => 'FixtureWindow',
    isCommandModifierDown: () => !!f.commandDown, isCapsLockOn: () => f.caps,
    isKeyDown: (key) => key === VK.ESCAPE && f.escape,
    GetAsyncKeyState: (key) => {
      if (key === VK.F8) { const value = f.f8; f.f8 &= 0x8000; return value }
      return key === VK.LBUTTON ? f.left : key === VK.RBUTTON ? f.right : 0
    },
    readKeyboardState: () => { f.reads++; if (f.onRead) f.onRead(); return { ...f.state } },
    timeBeginPeriod() {}, timeEndPeriod() {},
    refreshWindow() { throw new Error('Unexpected redraw') },
  }
  class FakeInjector {
    constructor(settings) { Object.assign(this, settings); this.stats = { scancode: 0 }; f.injectors.push(this) }
    caseExposure() { return { caps: true, shift: true } }
    sendChar(ch) {
      if (f.sendAttempt) { const result = f.sendAttempt(ch); if (result) return result }
      f.sent.push({ ch, hkl: this.hkl, time: f.time }); this.stats.scancode++; return { ok: true, path: 'scancode' }
    }
    releaseAll() { this.released = true; if (f.onRelease) f.onRelease(); return !f.releaseFails }
  }
  let onStart
  const parentPort = {
    on: (type, fn) => { onStart = fn },
    postMessage: (message) => { f.messages.push(message); if (f.onMessage) f.onMessage(message); if (message.type === 'started' && f.started) f.started() },
  }
  const stubs = {
    worker_threads: { parentPort, workerData: { control: ctl.buffer } },
    './win32': fakeWin32,
    './inject': {
      Injector: FakeInjector,
      planInjection: (text, hkl, requested, langId, clear) => ({
        mode: 'scancode', blocked: langId === 0x804 && !clear, reason: '请切到英文后继续',
      }),
    },
    './model/planner': { planEvents: () => ({
      events: f.events || [...'ab'].map((ch) => ({ t: 'char', ch, gap: 100, gapBasis: 'press', hold: 0, advance: 1, lines: 0 })),
      runMs: 200, typoMs: 0, meta: { typoCount: 0, keystrokes: 2 },
    }) },
    './model/text': require('../electron/typer/model/text'),
    './target': require('../electron/typer/target'),
    './control': C,
    './runtime-safety': { createKeyboardSession, createPauseController },
  }
  const fakeAtomics = {
    load: Atomics.load, store: Atomics.store,
    wait: (array, index, expected, ms) => {
      f.time += ms
      if (f.time > 5000) throw new Error('Worker test did not terminate')
      if (f.tick) f.tick()
    },
  }
  configure(f)
  if (f.realInjector) {
    f.down = new Set(); f.raw = []
    Object.assign(fakeWin32, {
      KEYEVENTF_KEYUP: 2, KEYEVENTF_SCANCODE: 8, KEYEVENTF_UNICODE: 4, KEYEVENTF_EXTENDEDKEY: 1,
      scanCodeFor: (vk) => ({ scan: vk, extended: false }), isDeadKey: () => false,
      VkKeyScanExW: (cp) => cp >= 65 && cp <= 90 ? cp | 256 : cp >= 97 && cp <= 122 ? cp - 32 : cp,
      keyInput: (wVk, wScan, dwFlags) => ({ u: { ki: { wVk, wScan, dwFlags } } }),
      isKeyDown: (key) => key === VK.SHIFT ? f.down.has(16) || !!f.physicalShift : key === VK.ESCAPE && f.escape,
      sendInputs: (events) => {
        f.attemptCount = (f.attemptCount || 0) + 1
        const interruption = f.onSendAttempt && f.onSendAttempt(f.attemptCount)
        if (interruption instanceof Error) throw interruption
        if (interruption === 0) return 0
        for (const e of events) {
          const k = e.u.ki, code = k.wScan || k.wVk, up = !!(k.dwFlags & 2)
          if (up) f.down.delete(code); else f.down.add(code)
          f.raw.push({ code, up, time: f.time })
          if (f.onKey) f.onKey(code, up)
        }
        f.batchCount = (f.batchCount || 0) + 1
        if (f.onBatch) f.onBatch(f.batchCount)
        return events.length
      },
    })
    Object.assign(VK, { LSHIFT: 16, RETURN: 13, TAB: 9, BACK: 8 })
    const mod = { exports: {} }
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/typer/inject.js'), 'utf8'), { module: mod, require: () => fakeWin32 })
    stubs['./inject'].Injector = mod.exports.Injector
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/typer/worker.js'), 'utf8'), {
    require: (name) => { if (!(name in stubs)) throw new Error(`Unmocked dependency: ${name}`); return stubs[name] },
    Atomics: fakeAtomics, Int32Array, SharedArrayBuffer,
    performance: { now: () => (f.time += 0.1) },
  }, { timeout: 2000 })
  onStart({ type: 'start', text: f.text || 'ab', opts: { inject: 'auto', seed: 123 } })
  const errors = f.messages.filter((m) => m.type === 'error')
  if (f.releaseFails) assert.equal(errors.length, 1)
  else if (f.allowError) assert.ok(errors.length <= 1)
  else assert.deepEqual(errors, [], 'Worker must not fail to make a safety test pass')
  return f
}
test('real worker: terminal success is sent only after key release', () => {
  const f = runWorker((f) => {
    f.onRelease = () => assert.ok(!f.messages.some((m) => ['done', 'stopped', 'error'].includes(m.type)))
  })
  assert.equal(f.messages.at(-2).type, 'done')
  assert.equal(f.messages.at(-1).type, 'finished')
})
test('real worker: stop during Shift lead releases it before terminal stop', () => {
  const f = runWorker((f) => {
    f.realInjector = true
    f.text = 'NASA'
    f.events = planEvents([...f.text], { mode: 'natural', baseDelay: 220, seed: 42, typo: false }).events
    f.onKey = (code, up) => {
      if (code === 16 && !up) Atomics.store(f.ctl, C.IDX_STOP, 1)
    }
  })
  assert.equal(f.down.size, 0)
  assert.equal(f.raw.filter((e) => e.code !== 16 && !e.up).length, 0)
  assert.ok(f.messages.some((m) => m.type === 'stopped'))
})
test('real worker: pause during held Shift releases, then reapplies lead', () => {
  let paused = false
  const f = runWorker((f) => {
    f.realInjector = true
    f.text = 'NASA'
    f.events = planEvents([...f.text], { mode: 'natural', baseDelay: 220, seed: 42, typo: false }).events
    f.onKey = (code, up) => {
      // Stop at the first capital's key-up, while the NASA modifier remains
      // physically held for the next planned capital.
      if (code === 78 && up && !paused) {
        assert.ok(f.down.has(16))
        paused = true
        Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_UI)
      }
    }
    f.onMessage = (message) => {
      if (message.type === 'paused') {
        assert.equal(f.down.size, 0, 'Shift must be up before paused is published')
        Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_NONE)
      }
    }
  })
  assert.ok(paused)
  assert.equal(f.down.size, 0)
  assert.equal(f.raw.filter((e) => e.code === 16 && !e.up).length, 2)
  assert.equal(f.raw.filter((e) => e.code === 16 && e.up).length, 2)
  const timing = f.messages.find(m => m.type === 'done').timing
  const plannedKeys = f.events.reduce((sum, e) => sum + e.hold + (e.shiftStart ? e.shiftLead : 0) + (e.shiftEnd ? e.shiftLag : 0), 0)
  assert.ok(timing.keySleepMs >= plannedKeys + f.events[1].shiftLead, JSON.stringify(timing))
  assert.ok(timing.pausedMs >= 0 && timing.releaseRetryMs === 0)
  assert.ok(f.messages.some((m) => m.type === 'done' && m.typed === 4))
})
test('real worker: every SendInput boundary is safe for control and environment interruptions', () => {
  const text = 'NASA'
  const planned = planEvents([...text], { mode: 'natural', baseDelay: 220, seed: 42, typo: false }).events
  const baseline = runWorker((f) => { f.realInjector = true; f.text = text; f.events = planned })
  const replay = (f) => f.raw.filter((e) => e.code !== 16 && !e.up).map((e) => String.fromCharCode(e.code)).join('')
  assert.equal(replay(baseline), text)
  for (const mode of ['stop', 'escape', 'pause', 'f8', 'focus', 'mouse', 'caps', 'shift', 'ctrl', 'reject', 'native-error']) {
    for (let cut = 1; cut <= baseline.batchCount; cut++) {
      let interrupted = false
      const f = runWorker((f) => {
        f.realInjector = true; f.text = text; f.events = planned
        f.allowError = mode === 'native-error'
        f.onSendAttempt = (n) => {
          if (n !== cut || interrupted || (mode !== 'reject' && mode !== 'native-error')) return undefined
          interrupted = true
          return mode === 'reject' ? 0 : new Error('Native input rejected once')
        }
        f.onBatch = (n) => {
          if (n !== cut || interrupted || mode === 'reject' || mode === 'native-error') return
          interrupted = true
          if (mode === 'stop') Atomics.store(f.ctl, C.IDX_STOP, 1)
          if (mode === 'escape') f.escape = true
          if (mode === 'pause') Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_UI)
          if (mode === 'f8') f.f8 = 1
          if (mode === 'focus') f.target = 2
          if (mode === 'mouse') f.left = 0x8000
          if (mode === 'caps') f.caps = true
          if (mode === 'shift') f.physicalShift = true
          if (mode === 'ctrl') f.commandDown = true
        }
        f.onMessage = (message) => {
          if (message.type === 'paused') {
            assert.equal(f.down.size, 0, `pause cut ${cut} left a held key`)
            Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_NONE)
            f.caps = false; f.physicalShift = false; f.commandDown = false
          }
          if (message.type === 'window-changed') {
            assert.equal(f.down.size, 0, `window cut ${cut} left a held key`)
            f.target = 1; f.left = 0
          }
        }
      })
      assert.ok(interrupted, `${mode} cut ${cut} was not reached`)
      assert.equal(f.down.size, 0, `${mode} cut ${cut} left a held key`)
      assert.equal(Atomics.load(f.ctl, C.IDX_SHIFT_HELD), 0)
      const output = replay(f)
      if (mode === 'stop' || mode === 'escape' || mode === 'native-error') assert.ok(text.startsWith(output), `${mode} cut ${cut}: ${output}`)
      else assert.equal(output, text, `pause cut ${cut}`)
      if (mode === 'native-error' && !f.messages.some((m) => m.type === 'error')) assert.equal(output, text)
    }
  }
})
for (const change of ['focus', 'mouse']) {
  test(`real worker: ${change} change during a held Shift releases before pausing`, () => {
    let triggered = false
    const f = runWorker((f) => {
      f.realInjector = true
      f.text = 'NASA'
      f.events = planEvents([...f.text], { mode: 'natural', baseDelay: 220, seed: 42, typo: false }).events
      f.onKey = (code, up) => {
        if (code === 78 && up && !triggered) {
          triggered = true
          if (change === 'focus') f.target = 2
          else f.left = 0x8000
        }
      }
      f.onMessage = (message) => {
        if (message.type === 'window-changed') {
          assert.equal(f.down.size, 0, 'Shift must be up before pause notification')
          Atomics.store(f.ctl, C.IDX_STOP, 1)
        }
      }
    })
    assert.ok(triggered)
    assert.equal(f.down.size, 0)
    assert.equal(f.raw.filter((e) => e.code !== 16 && !e.up).length, 1)
    assert.ok(f.messages.some((m) => m.type === 'window-changed'))
  })
}
test('real worker: cleanup failure replaces done with one visible error', () => {
  const f = runWorker((f) => { f.releaseFails = true })
  assert.ok(!f.messages.some((m) => m.type === 'done'))
  assert.match(f.messages.at(-2).message, /抬起事件/)
  assert.equal(f.messages.at(-1).type, 'finished')
})
for (const advance of [0, 1]) {
  test(`real worker: stop after advance ${advance} reports correction state without extra keys`, () => {
    const f = runWorker((f) => {
      f.events = [
        { t: 'key', ch: 'x', gap: 0, hold: 0, advance, lines: 0 },
        { t: 'back', gap: 20, hold: 0, advance: 1, lines: 0 },
      ]
      f.sendAttempt = () => { Atomics.store(f.ctl, C.IDX_STOP, 1) }
    })
    assert.equal(f.sent.length, 1)
    assert.equal(f.messages.find((m) => m.type === 'stopped').midCorrection, advance === 0)
  })
}
test('real worker: retry returns through focus guard before a second press', () => {
  let attempts = 0
  const f = runWorker((f) => {
    f.sendAttempt = () => { attempts++; f.target = 2; return { ok: false, retry: true } }
    f.tick = () => { if (attempts && f.time > 500) Atomics.store(f.ctl, C.IDX_STOP, 1) }
  })
  assert.equal(attempts, 1)
  assert.equal(f.sent.length, 0)
  assert.ok(f.messages.some((m) => m.type === 'window-changed'))
  assert.ok(f.injectors.every((inj) => inj.released))
})
test('real worker: stop during retry backoff prevents another press', () => {
  let attempts = 0
  const f = runWorker((f) => {
    f.sendAttempt = () => { attempts++; Atomics.store(f.ctl, C.IDX_STOP, 1); return { ok: false, retry: true } }
  })
  assert.equal(attempts, 1)
  assert.equal(f.sent.length, 0)
  assert.ok(f.messages.some((m) => m.type === 'stopped'))
})
test('real worker: safe retry sends each character only once', () => {
  let attempts = 0
  const f = runWorker((f) => {
    f.sendAttempt = () => { if (++attempts === 1) return { ok: false, retry: true } }
  })
  assert.equal(attempts, 3)
  assert.equal(f.sent.map((event) => event.ch).join(''), 'ab')
})
test('real worker: changed IME blocks resume and sends zero keys', () => {
  const f = runWorker((f) => {
    f.started = () => { f.state.open = 1; f.state.conversion = 1; Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_UI) }
    f.tick = () => {
      if (f.messages.some((m) => m.type === 'started')) Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_NONE)
      if (f.time > 700) Atomics.store(f.ctl, C.IDX_STOP, 1)
    }
  })
  assert.equal(f.sent.length, 0)
  assert.ok(f.messages.some((m) => m.type === 'paused' && m.reason === C.PAUSE_IME))
  assert.ok(f.messages.some((m) => m.type === 'stopped' && m.typed === 0))
})
test('real worker: changed HKL creates and uses a new injector before sending', () => {
  const f = runWorker((f) => {
    f.started = () => { Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_UI); f.state.hkl = 2 }
    f.tick = () => { if (f.messages.some((m) => m.type === 'started')) Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_NONE) }
  })
  assert.equal(f.injectors.length, 2)
  assert.deepEqual(f.sent.map((event) => event.hkl), [2, 2])
  const timing = f.messages.find(m => m.type === 'done').timing
  assert.ok(timing.pausedMs > 0 && timing.skippedWaitMs > 0, JSON.stringify(timing))
  assert.equal(timing.retryMs, 0)
  assert.ok(f.messages.some((m) => m.type === 'done' && m.typed === 2))
})
test('real worker: F8 tap during lost focus survives focus recovery', () => {
  const f = runWorker((f) => {
    let armed = false
    f.started = () => { armed = true; f.target = 2 }
    f.tick = () => {
      if (armed && f.messages.some((m) => m.type === 'window-changed')) { f.f8 = 1; f.target = 1; armed = false }
      if (f.time > 1000) Atomics.store(f.ctl, C.IDX_STOP, 1)
    }
  })
  assert.equal(f.sent.length, 0)
  assert.equal(Atomics.load(f.ctl, C.IDX_PAUSE), C.PAUSE_UI)
  assert.ok(!f.messages.some((m) => m.type === 'resumed'))
})
for (const button of ['left', 'right']) {
  test(`real worker: ${button} button holds focus recovery`, () => {
    const f = runWorker((f) => {
      f.started = () => { f.target = 2; f[button] = 0x8000 }
      f.tick = () => {
        if (f.messages.some((m) => m.type === 'window-changed')) f.target = 1
        if (f.time > 600) f[button] = 0
        if (f.time > 900) Atomics.store(f.ctl, C.IDX_STOP, 1)
      }
    })
    assert.equal(f.sent.length, 0)
    assert.ok(f.messages.some((m) => m.type === 'window-changed'))
  })
}

const appSource = fs.readFileSync(path.join(__dirname, '../src/App.vue'), 'utf8')
function rendererFixture() {
  const f = { status: { value: 'PAUSED' }, statusMsg: { value: 'Still paused' }, runInfo: { value: {} }, resumeRequests: 0 }
  const handlers = {}
  const source = appSource.slice(appSource.indexOf('  window.autoTyper.onPaused('), appSource.indexOf('  window.autoTyper.onCountdownEscape('))
  const context = {
    ...f,
    window: { autoTyper: {
      onPaused: (handler) => { handlers.paused = handler },
      onResumed: (handler) => { handlers.resumed = handler },
      resumeTyping: () => { f.resumeRequests++ },
    } },
  }
  vm.runInNewContext(source, context)
  vm.runInNewContext(appSource.match(/function handleResume\(\) \{[^}]*\}/)[0] + '; handleResume()', context)
  return { ...f, handlers }
}
test('renderer waits for worker approval instead of optimistic resume', () => {
  const f = rendererFixture()
  assert.equal(f.resumeRequests, 1)
  assert.equal(f.status.value, 'PAUSED')
  assert.equal(f.statusMsg.value, 'Still paused')
})
test('renderer shows blocked-state instructions and retained user pause', () => {
  const f = rendererFixture()
  f.handlers.paused({ reason: C.PAUSE_IME, message: '输入法已切到中文，请切回英文后继续', userPaused: true })
  assert.equal(f.status.value, 'PAUSED')
  assert.ok(f.statusMsg.value.includes('切回英文'))
  assert.ok(f.statusMsg.value.includes('用户暂停仍保留'))
})
test('worker-approved resume refreshes the displayed injection/IME state', () => {
  const f = rendererFixture()
  f.handlers.resumed({ inject: { mode: 'unicode' }, ime: { open: 0, conversion: 0 } })
  assert.equal(f.status.value, 'TYPING')
  assert.equal(f.runInfo.value.inject.mode, 'unicode')
  assert.equal(f.runInfo.value.ime.conversion, 0)
})


test('real worker: paused waits distinguish slept and deliberately skipped schedule', () => {
  let running = false, interrupted = false
  const f = runWorker((f) => {
    f.events = ['a', 'b'].map((ch, i) => ({ t: 'key', ch, gap: i ? 100 : 500, gapBasis: 'release', hold: 0, advance: 1, lines: 0 }))
    f.started = () => { running = true }
    f.tick = () => {
      if (running && !interrupted) { interrupted = true; Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_UI) }
    }
    f.onMessage = m => {
      if (m.type === 'paused') { f.time += 100; Atomics.store(f.ctl, C.IDX_PAUSE, C.PAUSE_NONE) }
    }
  })
  const timing = f.messages.find(m => m.type === 'done').timing
  assert.ok(timing.waitMs >= 100 && timing.waitMs < 200, JSON.stringify(timing))
  assert.ok(timing.skippedWaitMs > 400, JSON.stringify(timing))
  assert.ok(timing.pausedMs >= 100)
  assert.equal(timing.plannedMs, 600)
  assert.ok(timing.elapsedMs < timing.plannedMs)
  assert.match(timing.clock, /after-target-acquisition-and-planning/)
})

test('real worker: stopping mid-wait counts only elapsed sleep', () => {
  let running = false
  const f = runWorker(f => {
    f.events = [{ t: 'key', ch: 'a', gap: 500, gapBasis: 'release', hold: 0, advance: 1, lines: 0 }]
    f.started = () => { running = true }
    f.tick = () => { if (running) Atomics.store(f.ctl, C.IDX_STOP, 1) }
  })
  const t = f.messages.find(m => m.type === 'stopped').timing
  assert.ok(t.waitMs > 0 && t.waitMs < 100)
  assert.ok(t.skippedWaitMs > 400)
  assert.equal(f.sent.length, 0)
})

test('real worker: send retry and release backoff have separate timing buckets', () => {
  let attempts = 0
  const f = runWorker(f => {
    f.sendAttempt = () => ++attempts <= 2 ? { ok: false, retry: true } : undefined
  })
  const t = f.messages.find(m => m.type === 'done').timing
  assert.ok(t.retryMs >= 60 && t.retryMs < 65, JSON.stringify(t))
  assert.equal(t.releaseRetryMs, 0)
  const g = runWorker(f => {
    f.realInjector = true; f.text = 'a'
    f.events = planEvents(['a'], { mode: 'natural', baseDelay: 200, seed: 7, typo: false }).events
    f.onSendAttempt = n => n === 2 ? 0 : undefined
  })
  const release = g.messages.find(m => m.type === 'done').timing
  assert.ok(release.releaseRetryMs >= 15 && release.releaseRetryMs < 20, JSON.stringify(release))
  assert.equal(release.retryMs, 0)
  assert.equal(g.down.size, 0)
})

test('real worker: every correction operation flushes its exact preview before final completion', () => {
  const { flatten } = require('../electron/typer/model/event-timing')
  const events = flatten([...'fox'], [10, 10, 10], [0, 0, 0], new Map([[0, {
    kind: 'neighbor', skip: 2, ops: ['g','o','x',null,null,null,'f','o','x'].map(ch => ch === null ? { back: true, delay: 1 } : { ch, delay: 1 }),
  }]]))
  const f = runWorker(f => { f.realInjector = true; f.events = events; f.text = 'fox' })
  const frames = f.messages.filter(m => m.type === 'progress' && m.activity?.state !== 'notice')
  const expected = [['g',1],['go',2],['gox',3],['go',2],['g',1],['',0],['f',1],['fo',2],['',0]]
  assert.deepEqual(frames.slice(0,9).map(m => [m.pending,m.ahead]), expected)
  assert.equal(frames.at(-1).typed, 3)
  assert.equal(frames.at(-1).remainingMs, 0)
})

console.log(`\nRuntime safety: ${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
