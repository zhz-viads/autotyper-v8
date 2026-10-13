'use strict'

// Safe offline classification and mocked SendInput only. Native coverage uses
// an already-loaded US International HKL; never load/activate another layout.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const koffi = require('koffi')
const w = require('../electron/typer/win32')
const { Injector, planInjection } = require('../electron/typer/inject')
let passed = 0
let failed = 0
let skipped = 0
function test(name, body) {
  try { body(); passed++; console.log(`PASS ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`) }
}

// Exercise the production wrappers with a mocked FFI boundary, including the
// exact Win32 map type and high bit (no installed dead-key layout required).
const calls = []
let mapResult = 0
const fakeKoffi = {
  struct: (name) => name, union: (name) => name,
  sizeof: (name) => name === 'INPUT' ? 40 : 24,
  load: () => ({ func: (signature) => (...args) => {
    const name = signature.match(/\b(\w+)\(/)[1]
    calls.push({ name, args })
    if (name === 'MapVirtualKeyExW') return mapResult
    if (name === 'GetKeyboardLayout') return 0x8040804
    if (name === 'ImmGetDefaultIMEWnd') return 9
    if (name === 'SendMessageTimeoutW') { args[6][0] = args[2] === 1 ? 17 : 1; return 1 }
    return 1
  } }),
}
const bindingModule = { exports: {} }
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/typer/win32.js'), 'utf8'), {
  module: bindingModule, Buffer,
  require: (name) => { assert.equal(name, 'koffi'); return fakeKoffi },
})
const bindings = bindingModule.exports
test('Win32 dead-key probe uses MAPVK_VK_TO_CHAR and the target HKL', () => {
  mapResult = 0x80000027
  assert.equal(bindings.isDeadKey(0xde, 0x00020409), true)
  const call = calls.at(-1)
  assert.equal(call.name, 'MapVirtualKeyExW')
  assert.deepEqual(Array.from(call.args), [0xde, 2, 0x00020409])
})
test('Win32 dead-key probe tests bit 31 rather than bit 15', () => {
  mapResult = 0x8000
  assert.equal(bindings.isDeadKey(0xde, 1), false)
  mapResult = 0
  assert.equal(bindings.isDeadKey(0xde, 1), false)
})
test('Win32 resume snapshot reads layout, IME open and conversion mode', () => {
  calls.length = 0
  const state = bindings.readKeyboardState(123)
  assert.equal(state.hkl, 0x8040804)
  assert.equal(state.langId, 0x804)
  assert.equal(state.open, 1)
  assert.equal(state.conversion, 17)
  const messages = calls.filter((call) => call.name === 'SendMessageTimeoutW')
  assert.deepEqual(messages.map((call) => call.args[2]), [5, 1])
  assert.ok(messages.every((call) => call.args[1] === 0x0283 && call.args[5] === 400))
})

// Install the hard no-input barrier before any test can create an Injector.
w.sendInputs = () => { throw new Error('Unmocked SendInput is forbidden in this suite') }
const original = { VkKeyScanExW: w.VkKeyScanExW, isDeadKey: w.isDeadKey, scanCodeFor: w.scanCodeFor }
const HKl_INTL = 0x00020409
const deadChars = new Set([..."'\"`^~"].map((ch) => ch.codePointAt(0)))
w.VkKeyScanExW = (cp) => cp > 0x7f ? -1 : cp
w.isDeadKey = (vk, hkl) => hkl === HKl_INTL && deadChars.has(vk)
w.scanCodeFor = (vk) => ({ scan: vk & 0xff, extended: false })

for (const ch of "'\"`^~") {
  test(`mock dead key ${JSON.stringify(ch)} uses Unicode with no space compensation`, () => {
    const inj = new Injector({ hkl: HKl_INTL })
    const plan = inj.classify(ch.codePointAt(0))
    assert.equal(plan.path, 'unicode')
    assert.equal(plan.deadKey, true)
    const batch = inj._buildEvents(plan)
    assert.equal(batch.events.length, 2)
    assert.ok(batch.events.every((event) => event.u.ki.wScan === ch.codePointAt(0)))
  })
}
test('mock US International still uses scancode for a', () => {
  assert.equal(new Injector({ hkl: HKl_INTL }).classify(0x61).path, 'scancode')
})
test('whole-text preflight accepts the explicit dead-key exception', () => {
  const plan = planInjection("a'\"", HKl_INTL, 'auto', 0x409, true)
  assert.equal(plan.blocked, false)
  assert.equal(plan.counts.deadKeyUnicode, 2)
  assert.equal(plan.counts.scancodeable, 1)
  assert.equal(plan.counts.unicodeOnly, 2)
  assert.equal(plan.counts.signalUnsupported, 0)
})
test('other unrepresentable ASCII remains blocked', () => {
  const lookup = w.VkKeyScanExW
  try {
    w.VkKeyScanExW = (cp) => cp === 0x78 ? -1 : lookup(cp)
    assert.equal(planInjection('x', HKl_INTL, 'auto', 0x409, true).blocked, true)
  } finally { w.VkKeyScanExW = lookup }
})
test('IME still blocks real ASCII keys beside dead keys', () => {
  assert.equal(planInjection("a'", HKl_INTL, 'auto', 0x804, false).blocked, true)
})
test('successful dead-key sends count characters, not classifications or retries', () => {
  const batches = []
  const barrier = w.sendInputs
  try {
    w.sendInputs = (events) => { batches.push(events); return batches.length === 1 ? 0 : events.length }
    const inj = new Injector({ hkl: HKl_INTL })
    inj.classify(0x27)
    inj.classify(0x27)
    assert.equal(inj.stats.deadKey, 0)
    assert.equal(inj.sendChar("'", () => {}, 100).retry, true)
    assert.equal(batches.length, 1, 'Injector must return to the worker before retrying')
    inj.stats.retries++ // The worker owns guarded retries.
    assert.equal(inj.sendChar("'", () => {}, 100).ok, true)
    assert.equal(inj.stats.deadKey, 1)
    assert.equal(inj.stats.unicode, 1)
    assert.equal(inj.stats.retries, 1)
    assert.ok(batches.every((batch) => batch.length === 2))
  } finally { w.sendInputs = barrier }
})
test('all-dead-key preflight keeps runtime dead-key attribution', () => {
  const plan = planInjection("'\"", HKl_INTL, 'auto', 0x409, true)
  assert.equal(plan.blocked, false)
  const inj = new Injector({ hkl: HKl_INTL, mode: plan.mode })
  assert.equal(inj.classify(0x27).deadKey, true)
})
test('dead keys have no Caps Lock or held Shift exposure', () => {
  assert.deepEqual(new Injector({ hkl: HKl_INTL }).caseExposure("'"), { caps: false, shift: false })
})
test('ordinary-layout quotes remain scancodes', () => {
  assert.equal(new Injector({ hkl: 0x4090409 }).classify(0x27).path, 'scancode')
})
test('surrogate pair remains one atomic four-event batch', () => {
  const batches = []
  const barrier = w.sendInputs
  try {
    w.sendInputs = (events) => { batches.push(events); return events.length }
    const inj = new Injector({ hkl: HKl_INTL })
    assert.equal(inj.sendChar('\u{20000}', () => {}, 100).ok, true)
    assert.equal(batches.length, 1)
    assert.equal(batches[0].length, 4)
    assert.equal(inj.stats.deadKey, 0)
  } finally { w.sendInputs = barrier }
})

Object.assign(w, original)
const user32 = koffi.load('user32.dll')
const getLayouts = user32.func('int GetKeyboardLayoutList(int nBuff, _Out_ uintptr_t *lpList)')
const layouts = Array(getLayouts(0, null)).fill(0)
getLayouts(layouts.length, layouts)
// Windows may encode the installed layout ID in the high word of an HKL.
const intl = layouts.find((hkl) => [0x00020409, 0xf0020409].includes(Number(BigInt(hkl) & 0xffffffffn)))
for (const [ch, expected] of [["'", 'unicode'], ['"', 'unicode'], ['a', 'scancode']]) {
  const name = `native US International 00020409 ${JSON.stringify(ch)} -> ${expected}`
  if (intl === undefined) {
    skipped++
    console.log(`SKIP ${name}: layout not in the loaded HKL list; not installed or activated by this test`)
  } else {
    test(name, () => {
      assert.equal(new Injector({ hkl: intl }).classify(ch.codePointAt(0)).path, expected)
    })
  }
}
console.log(`\nDead keys: ${passed} passed, ${failed} failed, ${skipped} skipped`)
process.exitCode = failed ? 1 : 0
