'use strict'

// The typing loop, on its own thread.
//
// It has to block precisely (sub-millisecond sleeps between keystrokes) which
// is exactly what you must never do on Electron's main thread. Running here
// keeps the UI, the tray and the stop button responsive while the loop is free
// to sit in Atomics.wait.
//
// Control flows the other way through a SharedArrayBuffer rather than the
// %TEMP% flag files v5 polled with Test-Path: no filesystem, no latency, and
// nothing left behind on disk.
//
// This file is a scheduler and nothing else. It receives a finished EventPlan
// and executes it: wait, check it is still safe to type, press. It contains no
// model — no idea what a bigram is, no notion of fatigue, nothing to decide.
// The one calculation left is subtracting the last key's hold from the next
// gap, which cannot be precomputed because only the injector knows whether the
// key went out as a scancode (held) or as a Unicode event (not held).

const { parentPort, workerData } = require('worker_threads')

const w = require('./win32')
const { Injector, planInjection } = require('./inject')
const { planEvents } = require('./model/planner')
const { sanitize } = require('./model/text')
const { createTargetTracker } = require('./target')
const { createKeyboardSession, createPauseController } = require('./runtime-safety')

const {
  IDX_STOP, IDX_TYPED, IDX_LINE, IDX_STATE, IDX_TOTAL, IDX_SHIFT_HELD,
  PAUSE_NONE, PAUSE_UI, PAUSE_WINDOW, PAUSE_MODIFIER, PAUSE_CASE,
  STATE_IDLE, STATE_TYPING, STATE_DONE, STATE_STOPPED, STATE_ERROR,
} = require('./control')

const ctl = new Int32Array(workerData.control)

// Dedicated word for Atomics.wait. It is never written, so every wait runs to
// its timeout — this is a precise sleep, not a signal.
const sleepWord = new Int32Array(new SharedArrayBuffer(4))

const now = () => performance.now()

// Floor for the wait between two key-downs once the previous key's hold has
// been subtracted. Not zero: two SendInput batches back to back would put the
// next key down in the same millisecond the last one came up.
const MIN_GAP = 4
const TARGET_ACQUIRE_TIMEOUT_MS = 6000
const TARGET_SAMPLE_MS = 70
const TARGET_STABLE_SAMPLES = 3
const RETRY_BACKOFF_MS = [20, 40, 80, 160, 320]


let terminalMessage = null
function post(type, payload) {
  // The parent disposes the thread on a terminal result. Publish it only after
  // cleanup, so a failed key release can replace a premature success/stop.
  if (type === 'done' || type === 'stopped' || type === 'error') {
    terminalMessage = { type, ...payload }
    return
  }
  parentPort.postMessage({ type, ...payload })
}

/** Blocking sleep. Accurate to well under a millisecond with timeBeginPeriod(1). */
function preciseSleep(ms) {
  if (ms <= 0) return
  const target = now() + ms
  if (ms > 2) Atomics.wait(sleepWord, 0, 0, ms - 1.2)
  while (now() < target) { /* spin out the last ~1ms */ }
}

const slept = { waitMs: 0, keySleepMs: 0, retryMs: 0, releaseRetryMs: 0, skippedWaitMs: 0 }
function keySleep(ms, kind) {
  const from = now()
  try { preciseSleep(ms) } finally {
    slept[kind === 'release-retry' ? 'releaseRetryMs' : 'keySleepMs'] += now() - from
  }
}

let runtimeControl
let midCorrection = false

/**
 * Cheap checks safe to run inside a sleep: user-initiated stop and pause only.
 * @returns {'stop'|'pause'|null}
 */
function pollControl() {
  return runtimeControl.pollControl()
}

/**
 * Sleep `ms`, bailing out early if something needs attention. Wakes at most
 * 25ms after a stop or pause arrives.
 */
function sleepInterruptible(ms, checkHeld = () => null, bucket = 'waitMs') {
  const target = now() + ms
  for (;;) {
    const heldSignal = checkHeld()
    if (heldSignal) return heldSignal
    const sig = pollControl()
    if (sig) return sig
    const left = target - now()
    if (left <= 0) return null
    const from = now()
    if (left > 25) {
      Atomics.wait(sleepWord, 0, 0, 25)
      slept[bucket] += now() - from
      continue
    }
    preciseSleep(left)
    slept[bucket] += now() - from
  }
}

/**
 * Checks that must pass before each keystroke — this is where v5 leaked
 * characters, by only looking every 50th one.
 * @returns {number} a PAUSE_* reason, or PAUSE_NONE
 */
function guardTarget(targetHwnd, ev, injector) {
  if (String(w.GetForegroundWindow()) !== targetHwnd) return PAUSE_WINDOW
  // A physically held Ctrl/Alt/Win turns the next injected character into a
  // shortcut. Wait it out rather than firing Ctrl+S at somebody's document.
  if (w.isCommandModifierDown()) return PAUSE_MODIFIER
  // Scancodes go through the layout, so Caps Lock and a physically held Shift
  // apply to them: "Hello" came out as "hELLO" and the run still reported
  // success. Only checked for characters it can affect, so Chinese text and
  // compatibility mode never pause for it.
  if (ev && ev.t !== 'back' && caseStateWouldChange(injector.caseExposure(ev.ch), injector.shiftHeld)) return PAUSE_CASE
  return PAUSE_NONE
}

function caseStateWouldChange(exposure, ownShift = false) {
  return (exposure.caps && w.isCapsLockOn()) || (exposure.shift && !ownShift && w.isKeyDown(w.VK.SHIFT))
}

/**
 * Sit in the paused state until something releases it.
 * @returns {'stop'|null}
 */
function pauseLoop(reason, ev, injector) {
  if (injector && !injector.releaseAll(keySleep)) throw new InjectError('release-failed')
  const from = now()
  try { return runtimeControl.pauseLoop(reason, ev) } finally { pausedMs += now() - from }
}

// Where the run's time went, for the log: the quoted plan, the part of it
// consumed from the schedule (plannedMs includes skipped waits), actual sleep
// buckets, paused wall time and remaining execution overhead.
let pausedMs = 0
let timingReport = () => null

function acquireTarget(opts) {
  const tracker = createTargetTracker({
    selfHwnds: opts.selfHwnds || [],
    hint: opts.targetHwndHint || '',
    stableSamples: TARGET_STABLE_SAMPLES,
  })
  const startedAt = now()

  while (now() - startedAt < TARGET_ACQUIRE_TIMEOUT_MS) {
    if (Atomics.load(ctl, IDX_STOP) || w.isKeyDown(w.VK.ESCAPE)) return { stopped: true }

    const hwndNum = w.GetForegroundWindow()
    const sample = {
      hwnd: String(hwndNum || 0),
      title: hwndNum ? w.windowTitle(hwndNum) : '',
    }
    const accepted = tracker.observe(sample)
    if (accepted) {
      return {
        ok: true,
        hwndNum,
        hwnd: accepted.hwnd,
        title: accepted.title,
        samples: accepted.samples,
        usedHint: accepted.usedHint,
        waitMs: Math.round(now() - startedAt),
      }
    }

    Atomics.wait(sleepWord, 0, 0, TARGET_SAMPLE_MS)
  }

  const expected = String(opts.targetTitleHint || '').trim()
  const suffix = expected ? `（等待的是“${expected}”）` : ''
  return {
    ok: false,
    message: `没有检测到稳定的目标输入界面${suffix}，本次没有发送任何按键。请把倒计时设为 5 秒，点击开始后切到目标输入框并保持不动。`,
  }
}

function run(rawText, opts) {
  midCorrection = false
  timingReport = () => null
  w.assertSizes()

  // Before anything counts, plans or types it. Doing this first is the whole
  // point: the progress total, the duration estimate, the injection plan and
  // the keystrokes then all describe the same string. Clean it later and the
  // progress bar is counting characters that will never be pressed.
  const clean = sanitize(rawText, { enabled: opts.cleanHidden !== false })
  const text = clean.text

  const chars = Array.from(text)
  const total = chars.length
  Atomics.store(ctl, IDX_TOTAL, total)

  if (total === 0) {
    Atomics.store(ctl, IDX_STATE, STATE_DONE)
    post('done', { typed: 0, total: 0 })
    return
  }

  const target = acquireTarget(opts)
  if (target.stopped) return stopped(0, total)
  if (!target.ok) {
    fail(target.message, { typed: 0, total })
    return
  }
  const targetHwndNum = target.hwndNum
  const targetHwnd = target.hwnd

  // Real keys are only possible with the target's IME out of the way. Whether
  // it is out of the way is the user's call, not ours: switching somebody
  // else's input method from the outside works on classic IMM windows and
  // silently fails on the TSF ones most modern apps use, which produces the
  // worst outcome of all — believing the IME is closed when it is not, and
  // feeding scancodes into a pinyin composition. So this only *reads* the
  // state and reports it.
  const requested = opts.inject || 'auto'
  const keyboard = createKeyboardSession({
    text, requested,
    readState: () => w.readKeyboardState(targetHwndNum),
    planInjection,
    createInjector: (settings) => new Injector({ ...settings, onShiftHeld: (held) => Atomics.store(ctl, IDX_SHIFT_HELD, held ? 1 : 0) }),
  })
  const injectPlan = keyboard.refresh()
  if (injectPlan.blocked) {
    fail(injectPlan.reason, { typed: 0, total })
    return
  }
  let injector = keyboard.injector
  const mouseActiveNow = () => {
    const left = w.GetAsyncKeyState(w.VK.LBUTTON)
    const right = w.GetAsyncKeyState(w.VK.RBUTTON)
    return ((left | right) & 0x8001) !== 0
  }
  runtimeControl = createPauseController({
    ctl,
    readF8: () => w.GetAsyncKeyState(w.VK.F8),
    escapeDown: () => w.isKeyDown(w.VK.ESCAPE),
    mouseActive: mouseActiveNow,
    now,
    sleep: (ms) => Atomics.wait(sleepWord, 0, 0, ms),
    guard: (ev) => guardTarget(targetHwnd, ev, injector),
    beforeResume: () => {
      const result = keyboard.refresh()
      if (!result.blocked) injector = keyboard.injector
      return result
    },
    post,
  })

  // Resolve the seed once. Left undefined, the rhythm and typo planners each
  // drew their own Math.random seed, so no run could be reproduced from its log.
  const seed = Number.isInteger(opts.seed) ? opts.seed >>> 0 : (Math.random() * 0x100000000) >>> 0

  // One call, and the last time this file thinks about behaviour: schedule,
  // mistakes and the time the mistakes cost, flattened into keystrokes. The
  // estimate the UI shows has to be the same number, or it will always run long.
  const plan = planEvents(chars, {
    mode: opts.mode,
    inject: opts.inject,
    baseDelay: opts.delay,
    seed,
    personal: opts.personal,
    typo: opts.typo !== false,
    // Omit the rate unless the caller deliberately overrides it. The selected
    // speed-compatible typist owns their normal error frequency.
    typoRate: opts.typoRate,
  })
  const events = plan.events

  post('started', {
    total,
    runText: text,
    estimateMs: plan.runMs,
    typoMs: plan.typoMs,
    inject: injectPlan,
    ime: injectPlan.state,
    targetTitle: target.title,
    targetAcquire: {
      waitMs: target.waitMs,
      samples: target.samples,
      usedHint: target.usedHint,
    },
    typoCount: plan.meta.typoCount,
    keystrokes: plan.meta.keystrokes,
    typist: plan.meta.typist,
    seed,
    // Silently altering what the user asked to type would be its own kind of
    // bug, so every change is reported even though none of them are visible.
    cleaned: { total: clean.total, changes: clean.changes },
  })

  w.timeBeginPeriod(1)
  Atomics.store(ctl, IDX_STATE, STATE_TYPING)

  let typed = 0
  let line = 1
  let lastPost = 0
  let alreadySlept = false
  let plannedElapsedMs = 0
  let unicodeSinceRefresh = 0
  const typingStartedAt = now()
  pausedMs = 0
  for (const key of Object.keys(slept)) slept[key] = 0
  timingReport = () => ({
    clock: 'after-target-acquisition-and-planning; includes-final-release',
    planMs: Math.round(plan.runMs),
    ...Object.fromEntries(Object.entries(slept).map(([key, value]) => [key, Math.round(value)])),
    overheadMs: Math.round(Math.max(0, now() - typingStartedAt - pausedMs -
      slept.waitMs - slept.keySleepMs - slept.retryMs - slept.releaseRetryMs)),
    plannedMs: Math.round(plannedElapsedMs),
    elapsedMs: Math.round(now() - typingStartedAt),
    pausedMs: Math.round(pausedMs),
  })
  const refreshLiveUnicode = /^Notepad$/i.test(w.windowClass(targetHwndNum))

  // Time already spent holding the previous key. A 'press'-based gap measures
  // key-down to key-down, so the hold has to come out of the gap that follows
  // it — otherwise adding realistic holds would quietly slow everything down.
  // Unicode injection has no key to hold, so nothing comes off.
  let lastDwell = 0
  let retryAttempt = 0
  const checkHeld = () => {
    if (!injector.shiftHeld) return null
    if (String(w.GetForegroundWindow()) === targetHwnd && !mouseActiveNow()) return null
    if (!injector.releaseAll(keySleep)) throw new InjectError('release-failed')
    return 'held-change'
  }

  const emit = (ev) => {
    const res = ev.shiftLead ? injector.sendPlanned(ev, keySleep,
      () => !pollControl() && guardTarget(targetHwnd, ev, injector) === PAUSE_NONE) : ev.t === 'back'
      // A dropped backspace during a correction would leave the wrong character
      // behind, so it gets the same treatment as a dropped keystroke.
      ? injector.sendBackspace(keySleep, ev.hold)
      : injector.sendChar(ev.ch, keySleep, ev.hold)
    if (res.retry) return res
    if (!res.ok) throw new InjectError(res.reason)
    lastDwell = res.path === 'scancode' ? (res.trailingMs ?? ev.hold) : 0
    plannedElapsedMs += res.elapsedMs ?? lastDwell
    if (refreshLiveUnicode && res.path === 'unicode' && ++unicodeSinceRefresh >= 4) {
      w.refreshWindow(targetHwndNum)
      unicodeSinceRefresh = 0
    }
    return res
  }

  // What is on screen past the committed count: the keys of a mistake in
  // progress, wrong ones included. Only the live view reads it.
  const pending = []
  let inFix = false
  let ahead = 0
  let activity = { state: 'type' }
  const progress = () => ({
    typed,
    total,
    line,
    remainingMs: Math.max(0, plan.runMs - plannedElapsedMs),
    elapsedMs: Math.max(0, now() - typingStartedAt),
    activity,
    pending: pending.join(''),
    ahead,
  })
  // A change of what the run is doing is posted at once; plain typing is
  // throttled like before.
  const report = (next, force = false) => {
    const changed = next.state !== activity.state || next.slip !== activity.slip
    activity = next
    const t = now()
    if (changed || force || t - lastPost >= 50) {
      lastPost = t
      post('progress', progress())
    }
  }

  try {
    for (let i = 0; i < events.length; ) {
      const ev = events[i]

      if (!alreadySlept) {
        const wait = ev.gapBasis === 'press' ? Math.max(MIN_GAP, ev.gap - lastDwell) : ev.gap
        // Say what the wait is before sleeping through it: spotting a slip,
        // or a stop to think or read.
        if (ev.slip && ev.t === 'back' && !inFix) report({ state: 'notice', slip: ev.slip, meant: ev.meant })
        // A planned stop, or a gap long enough to see whatever the speed.
        else if ((ev.pauseKind && wait >= 300) || wait >= 1500) report({ state: 'pause', kind: ev.pauseKind || null, ms: wait })
        const beforeWait = slept.waitMs
        const sig = sleepInterruptible(wait, checkHeld)
        if (sig) slept.skippedWaitMs += Math.max(0, wait - (slept.waitMs - beforeWait))
        if (sig === 'stop') {
          plannedElapsedMs += Math.min(wait, slept.waitMs - beforeWait)
          return stopped(typed, total)
        }
        plannedElapsedMs += wait
        if (sig === 'pause' || sig === 'held-change') {
          if (pauseLoop(sig === 'held-change' ? PAUSE_WINDOW : PAUSE_UI, ev, injector) === 'stop') {
            return stopped(typed, total)
          }
          alreadySlept = true // resume types immediately
          continue
        }
        alreadySlept = true
      }

      // Every keystroke, including the ones inside a correction. Before this
      // was one flat list, the correction sequence ran as a nested loop that
      // never got here — so losing focus part-way through fixing a typo sent
      // the rest of the fix, backspaces and all, into whatever window had taken
      // over.
      const control = pollControl()
      if (control === 'stop') return stopped(typed, total)
      if (control === 'pause') {
        if (pauseLoop(PAUSE_UI, ev, injector) === 'stop') return stopped(typed, total)
        continue
      }
      const guard = guardTarget(targetHwnd, ev, injector)
      if (guard !== PAUSE_NONE) {
        if (pauseLoop(guard, ev, injector) === 'stop') return stopped(typed, total)
        continue
      }

      const result = emit(ev)
      if (result.interrupted) continue
      if (result.retry) {
        if (retryAttempt >= RETRY_BACKOFF_MS.length) throw new InjectError('blocked')
        injector.stats.retries++
        const signal = sleepInterruptible(RETRY_BACKOFF_MS[retryAttempt++], checkHeld, 'retryMs')
        if (signal === 'stop') return stopped(typed, total)
        if (signal === 'held-change' && pauseLoop(PAUSE_WINDOW, ev, injector) === 'stop') return stopped(typed, total)
        // Re-enter pollControl + guardTarget before any new down-event.
        continue
      }
      retryAttempt = 0
      midCorrection = ev.advance === 0
      typed += ev.advance
      line += ev.lines
      i++

      alreadySlept = false
      Atomics.store(ctl, IDX_TYPED, typed)
      Atomics.store(ctl, IDX_LINE, line)

      let next = { state: 'type' }
      if (ev.slip) {
        if (ev.t === 'back') { pending.pop(); inFix = true } else pending.push(ev.ch)
        ahead = ev.preview?.ahead ?? pending.length
        if (ev.advance > 0) { pending.length = 0; inFix = false; ahead = 0 }
        else next = { state: ev.preview?.state || (inFix ? 'fix' : 'slip'), slip: ev.slip,
          meant: ev.preview?.meant || ev.meant, wrong: ev.preview?.wrong }
      }
      report(next, !!ev.slip || typed === total)
    }

    if (refreshLiveUnicode && unicodeSinceRefresh > 0) w.refreshWindow(targetHwndNum)
    Atomics.store(ctl, IDX_STATE, STATE_DONE)
    post('progress', { ...progress(), remainingMs: 0 })
    post('done', { typed, total, elapsedMs: Math.max(0, now() - typingStartedAt), stats: injector.stats, timing: timingReport() })
  } catch (err) {
    if (err instanceof InjectError) {
      fail(describeInjectFailure(err.reason), { typed, total })
    } else {
      fail(String((err && err.stack) || err), { typed, total })
    }
  } finally {
    try {
      if (!injector.releaseAll(keySleep)) fail(describeInjectFailure('release-failed'), { typed, total })
    } finally {
      if (terminalMessage) terminalMessage.timing = timingReport()
      w.timeEndPeriod(1)
    }
  }
}

class InjectError extends Error {
  constructor(reason) { super(reason); this.reason = reason }
}

function describeInjectFailure(reason) {
  if (reason === 'surrogate-torn') {
    return '一个增补字符（emoji / 扩展区汉字）注入到一半被打断，已停止以免写出半个字符'
  }
  if (reason === 'release-failed') {
    return '一个按键按下后抬起事件反复被拦截，为避免按键卡住自动重复，已立即停止'
  }
  return '键盘注入被系统拦截（目标窗口可能以管理员权限运行，或有其他程序挂了低级键盘钩子）。已停止，未输入的字符不会被漏掉'
}

function stopped(typed, total) {
  Atomics.store(ctl, IDX_STATE, STATE_STOPPED)
  post('stopped', { typed, total, midCorrection, timing: timingReport() })
}

function fail(message, extra = {}) {
  Atomics.store(ctl, IDX_STATE, STATE_ERROR)
  post('error', { message, ...extra })
}

parentPort.on('message', (msg) => {
  if (msg.type !== 'start') return
  terminalMessage = null
  try {
    run(msg.text, msg.opts)
  } catch (err) {
    fail(String((err && err.stack) || err))
  } finally {
    // The thread is single-use: the main process terminates it after this.
    if (terminalMessage) parentPort.postMessage(terminalMessage)
    post('finished')
  }
})

post('ready')
