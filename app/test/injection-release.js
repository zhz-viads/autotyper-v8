'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
let passed = 0
function test(name, body) { body(); passed++; console.log(`PASS ${name}`) }
function fixture(results = []) {
  const calls = []
  const w = {
    VK: { LSHIFT: 16, RETURN: 13, TAB: 9, BACK: 8 },
    KEYEVENTF_KEYUP: 2, KEYEVENTF_SCANCODE: 8, KEYEVENTF_UNICODE: 4, KEYEVENTF_EXTENDEDKEY: 1,
    scanCodeFor: (vk) => ({ scan: vk, extended: false }),
    VkKeyScanExW: (cp) => cp === 65 ? 0x141 : 65,
    isDeadKey: () => false,
    keyInput: (wVk, wScan, dwFlags) => ({ u: { ki: { wVk, wScan, dwFlags } } }),
    sendInputs: (events) => { calls.push(events); const next = results.shift(); if (next instanceof Error) throw next; return next ?? events.length },
  }
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/typer/inject.js'), 'utf8'), {
    module: mod, require: (name) => { assert.equal(name, './win32'); return w },
  })
  return { inj: new mod.exports.Injector({ hkl: 1 }), calls, w }
}
test('partial shifted press releases the modifier then retries safely', () => {
  const f = fixture([1])
  assert.equal(f.inj.sendChar('A', () => {}, 80).retry, true)
  assert.equal(f.inj.sendChar('A', () => {}, 80).ok, true)
  assert.ok(f.calls[1].every((e) => e.u.ki.dwFlags & 2))
  assert.equal(f.inj.pendingUps.size, 0)
})
test('partial release replays the full main-key and Shift up batch', () => {
  const f = fixture([2, 1, 0, 2])
  assert.equal(f.inj.sendChar('A', () => {}, 80).ok, true)
  assert.equal(f.calls.length, 4)
  assert.deepEqual(f.calls[1], f.calls[2])
  assert.deepEqual(f.calls[2], f.calls[3])
  assert.ok(f.calls.slice(1).every((batch) => batch.every((e) => e.u.ki.dwFlags & 2)))
})
test('persistent release failure retains the main key for finally retry', () => {
  const f = fixture([2, 0, 0, 0, 0, 0])
  assert.equal(f.inj.sendChar('A', () => {}, 80).reason, 'release-failed')
  assert.equal(f.inj.pendingUps.size, 2)
  assert.equal(f.inj.releaseAll(), true)
  assert.equal(f.inj.pendingUps.size, 0)
  assert.equal(f.calls.filter((batch) => batch.some((e) => !(e.u.ki.dwFlags & 2))).length, 1)
})
test('exception during hold still has a complete release batch', () => {
  const f = fixture()
  assert.throws(() => f.inj.sendChar('A', () => { throw new Error('hold failed') }, 80))
  assert.equal(f.inj.releaseAll(), true)
  assert.equal(f.calls[1].length, 2)
})
test('native press exception conservatively retains all possible keys', () => {
  const f = fixture([new Error('native failure')])
  assert.throws(() => f.inj.sendChar('A', () => {}, 80))
  assert.equal(f.inj.pendingUps.size, 2)
  assert.equal(f.inj.releaseAll(), true)
})
test('partial delivered character is not duplicated', () => {
  const f = fixture([2])
  assert.equal(f.inj.sendChar('A', () => {}, 0).ok, true)
  assert.equal(f.calls.length, 2)
  assert.ok(f.calls[1].every((e) => e.u.ki.dwFlags & 2))
})
test('atomic surrogate remains one batch and partial delivery is fatal', () => {
  const f = fixture([1])
  assert.equal(f.inj.sendChar('😀', () => {}, 80).reason, 'surrogate-torn')
  assert.equal(f.calls[0].length, 4)
  assert.equal(f.inj.pendingUps.size, 0)
})
test('releaseAll without held keys does not send unrelated key-ups', () => {
  const f = fixture()
  assert.equal(f.inj.releaseAll(), true)
  assert.equal(f.calls.length, 0)
})
console.log(`Injection release: ${passed} passed, 0 failed`)
