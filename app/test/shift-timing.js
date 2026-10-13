'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { keyForChar } = require('../electron/typer/keyboard-map')
const { simulate } = require('./humanlike-bench')
let passed = 0
function test(name, fn) { fn(); passed++; console.log(`PASS ${name}`) }
function fixture() {
  const f = { down: new Set(), log: [], time: 0, reject: null }
  const w = {
    VK: { LSHIFT: 16, RETURN: 13, TAB: 9, BACK: 8 },
    KEYEVENTF_KEYUP: 2, KEYEVENTF_SCANCODE: 8, KEYEVENTF_UNICODE: 4, KEYEVENTF_EXTENDEDKEY: 1,
    scanCodeFor: (vk) => ({ scan: vk, extended: false }), isDeadKey: () => false,
    VkKeyScanExW: (cp) => { const k = keyForChar(String.fromCodePoint(cp)); return k ? k.key.toUpperCase().charCodeAt(0) | (k.shift ? 256 : 0) : -1 },
    keyInput: (wVk, wScan, dwFlags) => ({ u: { ki: { wVk, wScan, dwFlags } } }),
    sendInputs: (events) => {
      if (f.reject?.(events)) return 0
      for (const e of events) {
        const k = e.u.ki, code = k.wScan || k.wVk
        f.log.push({ code, up: !!(k.dwFlags & 2), time: f.time })
        if (k.dwFlags & 2) f.down.delete(code)
        else { assert.ok(!f.down.has(code)); f.down.add(code) }
        assert.ok([...f.down].filter((x) => x !== 16).length <= 1, 'no main-key rollover')
      }
      return events.length
    },
  }
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/typer/inject.js'), 'utf8'), { module: mod, require: () => w })
  f.inj = new mod.exports.Injector({ hkl: 1 })
  f.sleep = (ms) => { f.time += ms }
  return f
}
const text = 'NASA HTTP a!\nABC'
const plan = planEvents([...text], { mode: 'natural', baseDelay: 200, seed: 42, typo: false })
test('planner positive bounded lead/lag and deterministic capital runs', () => {
  for (const ev of plan.events) {
    assert.ok(ev.shiftLead >= 30 && ev.shiftLead <= 60)
    assert.ok(ev.shiftLag >= 20 && ev.shiftLag <= 40)
  }
  assert.equal(plan.events.filter((e) => e.shiftStart).length, 4)
  assert.equal(plan.events.filter((e) => e.shiftEnd).length, 4)
  assert.equal(replay(plan.events), text)
  assert.equal(simulate(plan.events).durationMs, plan.runMs)
})
test('simulated Shift batches have positive lead and lag around each held run', () => {
  const sim = simulate(plan.events)
  assert.equal(sim.shift.length, 4)
  for (const modifier of sim.shift) {
    const mains = sim.physical.filter((key) => key.at >= modifier.at && key.up <= modifier.up)
    assert.ok(mains.length > 0)
    assert.ok(mains[0].at - modifier.at >= 30 && mains[0].at - modifier.at <= 60)
    assert.ok(modifier.up - mains[mains.length - 1].up >= 20 && modifier.up - mains[mains.length - 1].up <= 40)
  }
})
test('NASA holds Shift once, main keys never overlap', () => {
  const f = fixture()
  for (const ev of plan.events.slice(0, 4)) assert.ok(f.inj.sendPlanned(ev, f.sleep).ok)
  assert.equal(f.log.filter((x) => x.code === 16 && !x.up).length, 1)
  assert.equal(f.log.filter((x) => x.code === 16 && x.up).length, 1)
  assert.equal(f.down.size, 0)
})
test('a long capital-to-capital wait releases Shift before the wait', () => {
  const slow = planEvents([...'NASA'], { mode: 'natural', baseDelay: 3000, seed: 42, typo: false })
  const f = fixture()
  for (let i = 0; i < slow.events.length; i++) {
    const ev = slow.events[i], next = slow.events[i + 1]
    if (ev.shiftHold) assert.ok(next.gap - ev.hold <= 300)
    assert.ok(f.inj.sendPlanned(ev, f.sleep).ok)
    if (!ev.shiftHold) assert.ok(!f.down.has(16))
  }
  assert.ok(f.log.filter((x) => x.code === 16 && !x.up).length > 1)
  assert.equal(f.down.size, 0)
})
test('stop at every event boundary releases every owned key', () => {
  for (let cut = 0; cut <= plan.events.length; cut++) {
    const f = fixture()
    for (const ev of plan.events.slice(0, cut)) assert.ok(f.inj.sendPlanned(ev, f.sleep).ok)
    assert.ok(f.inj.releaseAll(f.sleep))
    assert.equal(f.down.size, 0)
  }
})
test('pause at every event boundary releases, resume reapplies a full lead', () => {
  for (let cut = 0; cut < plan.events.length; cut++) {
    const f = fixture()
    for (const ev of plan.events.slice(0, cut)) assert.ok(f.inj.sendPlanned(ev, f.sleep).ok)
    assert.ok(f.inj.releaseAll(f.sleep))
    assert.equal(f.down.size, 0)
    const mark = f.log.length
    assert.ok(f.inj.sendPlanned(plan.events[cut], f.sleep).ok)
    const log = f.log.slice(mark), shift = log.find((x) => x.code === 16 && !x.up), main = log.find((x) => x.code !== 16 && !x.up)
    if (shift) assert.equal(main.time - shift.time, plan.events[cut].shiftLead)
    for (const ev of plan.events.slice(cut + 1)) assert.ok(f.inj.sendPlanned(ev, f.sleep).ok)
    assert.equal(f.down.size, 0)
  }
})
test('control change during lead delivers no letter and resumes safely', () => {
  const f = fixture(), ev = plan.events[0]
  assert.equal(f.inj.sendPlanned(ev, f.sleep, () => false).interrupted, true)
  assert.equal(f.down.size, 0)
  assert.equal(f.log.filter((x) => x.code !== 16 && !x.up).length, 0)
  assert.ok(f.inj.sendPlanned(ev, f.sleep).ok)
  assert.ok(f.inj.releaseAll(f.sleep))
  assert.equal(f.log.filter((x) => x.code !== 16 && !x.up).length, 1)
})
test('exception at every sleep phase retains keys for cleanup', () => {
  const ev = plan.events[plan.events.length - 1]
  for (const failAt of [1, 2, 3]) {
    const f = fixture(); let count = 0
    assert.throws(() => f.inj.sendPlanned(ev, (ms) => { f.sleep(ms); if (++count === failAt) throw Error('interrupt') }))
    assert.ok(f.inj.releaseAll(f.sleep)); assert.equal(f.down.size, 0)
  }
})
test('failed main release never retries a delivered main down', () => {
  const f = fixture(), ev = plan.events[0]
  f.reject = (events) => events.some((e) => e.u.ki.wScan !== 16 && (e.u.ki.dwFlags & 2))
  assert.equal(f.inj.sendPlanned(ev, f.sleep).reason, 'release-failed')
  f.reject = null
  assert.ok(f.inj.releaseAll(f.sleep)); assert.equal(f.down.size, 0)
  assert.equal(f.log.filter((x) => x.code !== 16 && !x.up).length, 1)
})
console.log(`Shift timing: ${passed} passed, 0 failed`)
