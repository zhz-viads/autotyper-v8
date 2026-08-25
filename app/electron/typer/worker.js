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

const {
  IDX_STOP, IDX_PAUSE, IDX_TYPED, IDX_LINE, IDX_STATE, IDX_TOTAL,
  PAUSE_NONE, PAUSE_UI, PAUSE_WINDOW, PAUSE_MODIFIER,
  STATE_IDLE, STATE_TYPING, STATE_PAUSED, STATE_DONE, STATE_STOPPED, STATE_ERROR,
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


function post(type, payload) {
  parentPort.postMessage({ type, ...payload })
}

/** Blocking sleep. Accurate to well under a millisecond with timeBeginPeriod(1). */
function preciseSleep(ms) {
  if (ms <= 0) return
  const target = now() + ms
  if (ms > 2) Atomics.wait(sleepWord, 0, 0, ms - 1.2)
  while (now() < target) { /* spin out the last ~1ms */ }
}

let f8Was = false

/** Rising edge on F8, so holding the key doesn't toggle repeatedly. */
function f8Tapped() {
  const down = w.isKeyDown(w.VK.F8)
  const edge = down && !f8Was
  f8Was = down
  return edge
}

/**
 * Cheap checks safe to run inside a sleep: user-initiated stop and pause only.
 * @returns {'stop'|'pause'|null}
 */
function pollControl() {
  if (Atomics.load(ctl, IDX_STOP)) return 'stop'
  if (w.isKeyDown(w.VK.ESCAPE)) return 'stop'
  if (f8Tapped()) {
    Atomics.store(ctl, IDX_PAUSE, PAUSE_UI)
    return 'pause'
  }
  if (Atomics.load(ctl, IDX_PAUSE) !== PAUSE_NONE) return 'pause'
  return null
}

/**
 * Sleep `ms`, bailing out early if something needs attention. Wakes at most
 * 25ms after a stop or pause arrives.
 */
function sleepInterruptible(ms) {
  const target = now() + ms
  for (;;) {
    const sig = pollControl()
    if (sig) return sig
    const left = target - now()
    if (left <= 0) return null
    if (left > 25) { Atomics.wait(sleepWord, 0, 0, 25); continue }
    preciseSleep(left)
    return null
  }
}

/**
 * Checks that must pass before each keystroke — this is where v5 leaked
 * characters, by only looking every 50th one.
 * @returns {number} a PAUSE_* reason, or PAUSE_NONE
 */
function guardTarget(targetHwnd) {
  if (String(w.GetForegroundWindow()) !== targetHwnd) return PAUSE_WINDOW
  // A physically held Ctrl/Alt/Win turns the next injected character into a
  // shortcut. Wait it out rather than firing Ctrl+S at somebody's document.
  if (w.isCommandModifierDown()) return PAUSE_MODIFIER
  return PAUSE_NONE
}

/**
 * Sit in the paused state until something releases it.
 * @returns {'stop'|null}
 */
function pauseLoop(reason, targetHwnd) {
  Atomics.store(ctl, IDX_PAUSE, reason)
  Atomics.store(ctl, IDX_STATE, STATE_PAUSED)
  post(reason === PAUSE_WINDOW ? 'window-changed' : 'paused', { reason })

  for (;;) {
    if (Atomics.load(ctl, IDX_STOP)) return 'stop'
    if (w.isKeyDown(w.VK.ESCAPE)) return 'stop'

    if (f8Tapped()) break
    if (Atomics.load(ctl, IDX_PAUSE) === PAUSE_NONE) break

    // Auto-resume only when the original condition clears — and for a window
    // change, only when focus returns to the exact window we started on.
    if (reason === PAUSE_WINDOW && String(w.GetForegroundWindow()) === targetHwnd) break
    if (reason === PAUSE_MODIFIER && !w.isCommandModifierDown()) break

    Atomics.wait(sleepWord, 0, 0, 60)
  }

  Atomics.store(ctl, IDX_PAUSE, PAUSE_NONE)
  Atomics.store(ctl, IDX_STATE, STATE_TYPING)
  post('resumed')
  return null
}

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

  const hkl = w.layoutForWindow(targetHwndNum)
  const langId = w.langIdFromLayout(hkl)

  // Real keys are only possible with the target's IME out of the way. Whether
  // it is out of the way is the user's call, not ours: switching somebody
  // else's input method from the outside works on classic IMM windows and
  // silently fails on the TSF ones most modern apps use, which produces the
  // worst outcome of all — believing the IME is closed when it is not, and
  // feeding scancodes into a pinyin composition. So this only *reads* the
  // state and reports it.
  const requested = opts.inject || 'auto'
  const ime = { open: requested === 'unicode' ? null : w.imeIsOpen(targetHwndNum) }
  const imeClear = ime.open === 0

  const injectPlan = planInjection(text, hkl, requested, langId, imeClear)
  if (injectPlan.blocked) {
    fail(injectPlan.reason, { typed: 0, total })
    return
  }
  const injector = new Injector({ hkl, mode: injectPlan.mode })

  // One call, and the last time this file thinks about behaviour: schedule,
  // mistakes and the time the mistakes cost, flattened into keystrokes. The
  // estimate the UI shows has to be the same number, or it will always run long.
  const plan = planEvents(chars, {
    mode: opts.mode,
    baseDelay: opts.delay,
    typistId: opts.typistId || 'auto',
    seed: opts.seed,
    typo: opts.typo !== false,
    // Omit the rate unless the caller deliberately overrides it. The selected
    // speed-compatible typist owns their normal error frequency.
    typoRate: opts.typoRate,
  })
  const events = plan.events

  post('started', {
    total,
    estimateMs: plan.runMs,
    typoMs: plan.typoMs,
    inject: injectPlan,
    ime: { open: ime.open },
    targetTitle: target.title,
    targetAcquire: {
      waitMs: target.waitMs,
      samples: target.samples,
      usedHint: target.usedHint,
    },
    typoCount: plan.meta.typoCount,
    keystrokes: plan.meta.keystrokes,
    typist: plan.meta.typist,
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
  const refreshLiveUnicode = /notepad/i.test(target.title)

  // Time already spent holding the previous key. A 'press'-based gap measures
  // key-down to key-down, so the hold has to come out of the gap that follows
  // it — otherwise adding realistic holds would quietly slow everything down.
  // Unicode injection has no key to hold, so nothing comes off.
  let lastDwell = 0

  const emit = (ev) => {
    const res = ev.t === 'back'
      // A dropped backspace during a correction would leave the wrong character
      // behind, so it gets the same treatment as a dropped keystroke.
      ? injector.sendBackspace(preciseSleep, ev.hold)
      : injector.sendChar(ev.ch, preciseSleep, ev.hold)
    if (!res.ok) throw new InjectError(res.reason)
    lastDwell = res.path === 'scancode' ? ev.hold : 0
    plannedElapsedMs += lastDwell
    if (refreshLiveUnicode && res.path === 'unicode' && ++unicodeSinceRefresh >= 4) {
      w.refreshWindow(targetHwndNum)
      unicodeSinceRefresh = 0
    }
  }

  const progress = () => ({
    typed,
    total,
    line,
    remainingMs: Math.max(0, plan.runMs - plannedElapsedMs),
    elapsedMs: Math.max(0, now() - typingStartedAt),
  })

  try {
    for (let i = 0; i < events.length; ) {
      const ev = events[i]

      if (!alreadySlept) {
        const wait = ev.gapBasis === 'press' ? Math.max(MIN_GAP, ev.gap - lastDwell) : ev.gap
        const sig = sleepInterruptible(wait)
        if (sig === 'stop') return stopped(typed, total)
        plannedElapsedMs += wait
        if (sig === 'pause') {
          if (pauseLoop(Atomics.load(ctl, IDX_PAUSE) || PAUSE_UI, targetHwnd) === 'stop') {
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
      const guard = guardTarget(targetHwnd)
      if (guard !== PAUSE_NONE) {
        if (pauseLoop(guard, targetHwnd) === 'stop') return stopped(typed, total)
        continue
      }

      emit(ev)
      typed += ev.advance
      line += ev.lines
      i++

      alreadySlept = false
      Atomics.store(ctl, IDX_TYPED, typed)
      Atomics.store(ctl, IDX_LINE, line)

      const t = now()
      if (t - lastPost >= 50 || typed === total) {
        lastPost = t
        post('progress', progress())
      }
    }

    if (refreshLiveUnicode && unicodeSinceRefresh > 0) w.refreshWindow(targetHwndNum)
    Atomics.store(ctl, IDX_STATE, STATE_DONE)
    post('progress', { ...progress(), remainingMs: 0 })
    post('done', { typed, total, elapsedMs: Math.max(0, now() - typingStartedAt), stats: injector.stats })
  } catch (err) {
    if (err instanceof InjectError) {
      injector.releaseShift()
      fail(describeInjectFailure(err.reason), { typed, total })
    } else {
      fail(String((err && err.stack) || err), { typed, total })
    }
  } finally {
    w.timeEndPeriod(1)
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
  post('stopped', { typed, total })
}

function fail(message, extra = {}) {
  Atomics.store(ctl, IDX_STATE, STATE_ERROR)
  post('error', { message, ...extra })
}

parentPort.on('message', (msg) => {
  if (msg.type !== 'start') return
  try {
    run(msg.text, msg.opts)
  } catch (err) {
    fail(String((err && err.stack) || err))
  } finally {
    // The thread is single-use: the main process terminates it after this.
    post('finished')
  }
})

post('ready')
