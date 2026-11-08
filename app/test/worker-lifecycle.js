'use strict'
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { stopAndDispose } = require('../electron/worker-lifecycle')
const C = require('../electron/typer/control')

async function main() {
  for (const mode of ['finished', 'exit', 'timeout', 'error', 'late-error']) {
    const worker = new EventEmitter()
    let terminations = 0
    worker.terminate = async () => { terminations++ }
    const ctl = new Int32Array(C.createControl())
    const pending = stopAndDispose(worker, ctl, 30)
    assert.equal(Atomics.load(ctl, C.IDX_STOP), 1)
    assert.equal(terminations, 0)
    worker.emit('message', { type: 'stopped' })
    assert.equal(terminations, 0, 'stopped precedes finally, so do not terminate yet')
    if (mode === 'finished') worker.emit('message', { type: 'finished' })
    if (mode === 'exit') worker.emit('exit', 0)
    if (mode === 'error') worker.emit('error', new Error('worker crash during disposal'))
    if (mode === 'late-error') { worker.emit('message', { type: 'finished' }); worker.emit('error', new Error('late crash')) }
    await pending
    assert.equal(terminations, 1)
    assert.equal(worker.listenerCount('message'), 0)
    assert.equal(worker.listenerCount('exit'), 0)
    assert.equal(worker.listenerCount('error'), 0)
    console.log(`PASS worker disposal: ${mode}`)
  }
  for (const held of [false, true]) {
    const worker = new EventEmitter()
    worker.terminate = async () => {}
    const ctl = new Int32Array(C.createControl())
    Atomics.store(ctl, C.IDX_SHIFT_HELD, held ? 1 : 0)
    let releases = 0
    const pending = stopAndDispose(worker, ctl, 30, async () => { releases++; return true })
    worker.emit('message', { type: 'finished' })
    assert.equal(await pending, true)
    assert.equal(releases, held ? 1 : 0)
    assert.equal(Atomics.load(ctl, C.IDX_SHIFT_HELD), 0)
  }
  {
    const worker = new EventEmitter()
    worker.terminate = async () => {}
    const ctl = new Int32Array(C.createControl())
    Atomics.store(ctl, C.IDX_SHIFT_HELD, 1)
    const pending = stopAndDispose(worker, ctl, 30, async () => false)
    worker.emit('message', { type: 'finished' })
    assert.equal(await pending, false)
    assert.equal(Atomics.load(ctl, C.IDX_SHIFT_HELD), 1, 'failed fallback stays observable')
  }
  const fs = require('node:fs')
  const path = require('node:path')
  const vm = require('node:vm')
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8')
  const fallbackSource = source.slice(source.indexOf('async function releaseTerminatedShift()'), source.indexOf('function disposeWorker()'))
  for (const accepted of [true, false]) {
    const calls = [], messages = []
    const native = {
      KEYEVENTF_SCANCODE: 8, KEYEVENTF_KEYUP: 2,
      keyInput: (vk, scan, flags) => ({ vk, scan, flags }),
      sendInputs: (events) => { calls.push(events); return accepted ? events.length : 0 },
    }
    const context = {
      require: (name) => { assert.equal(name, './typer/win32'); return native },
      setTimeout: (callback) => callback(),
      log: () => {}, send: (...args) => messages.push(args),
    }
    vm.runInNewContext(fallbackSource, context)
    assert.equal(await context.releaseTerminatedShift(), accepted)
    assert.equal(calls.length, accepted ? 1 : 5)
    // Either Shift may have been held: both are released together.
    for (const events of calls) {
      assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ vk: 0, scan: 0x2a, flags: 10 }, { vk: 0, scan: 0x36, flags: 10 }])
    }
    assert.equal(messages.length, accepted ? 0 : 1)
    if (!accepted) assert.equal(messages[0][0], 'typing-error')
  }
  const stopSource = source.slice(source.indexOf('function stopTyping()'), source.indexOf('async function startTyping('))
  for (const replaced of [false, true, 'starting', 'release-failed']) {
    let callback, shown = 0
    const messages = []
    const context = {
      worker: {}, ctl: new Int32Array(C.createControl()), C, Atomics, hideWhileTyping: true, startGeneration: 0,
      setTimeout: (fn) => { callback = fn }, send: (...args) => messages.push(args), showWindow: () => shown++,
    }
    context.disposeWorker = async () => {
      context.worker = null
      if (replaced === 'starting') context.startGeneration++
      return replaced === 'release-failed' ? [false] : []
    }
    vm.runInNewContext(stopSource + '; stopTyping()', context)
    if (replaced === true) context.worker = {}
    await callback()
    assert.equal(messages.length, replaced ? 0 : 1)
    assert.equal(shown, replaced === 'release-failed' || !replaced ? 1 : 0)
    if (!replaced) assert.equal(messages[0][0], 'typing-stopped')
  }
  const gate = source.slice(source.indexOf('async function startTyping('), source.indexOf('  // Load the native keyboard bridge')) + '\nreturn true\n}'
  for (const interruption of ['none', 'stop', 'quit', 'newer', 'release-failed']) {
    let released
    let shown = 0
    const context = { startGeneration: 0, isQuitting: false, showWindow: () => shown++, disposeWorker: () => new Promise((resolve) => { released = resolve }) }
    vm.runInNewContext(gate, context)
    const pending = context.startTyping({})
    let finished = false
    pending.then(() => { finished = true })
    await Promise.resolve()
    assert.equal(finished, false, 'new worker must wait for old key cleanup')
    if (interruption === 'stop' || interruption === 'newer') context.startGeneration++
    if (interruption === 'quit') context.isQuitting = true
    released(interruption === 'release-failed' ? [false] : [])
    assert.equal(await pending, interruption === 'none' ? true : undefined)
    assert.equal(shown, interruption === 'release-failed' ? 1 : 0)
  }
  assert.match(fs.readFileSync(path.join(__dirname, '../src/App.vue'), 'utf8'), /onStopped\(\(d\) => \{\s*if \(status.value === 'COUNTDOWN'\) return/)
  console.log('Worker lifecycle: 20 passed, 0 failed')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
