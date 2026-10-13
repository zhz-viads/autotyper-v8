'use strict'

// Pure seams for the worker: tests supply keyboard snapshots, time and input
// state. This module never loads Win32 or sends a key itself.
const C = require('./control')

function createKeyboardSession({ text, requested, readState, planInjection, createInjector }) {
  let state = null
  let plan = null
  let injector = null

  function refresh() {
    const next = readState()
    const changed = !state || ['hkl', 'langId', 'open', 'conversion'].some((key) => next[key] !== state[key])
    if (changed) {
      // Native and full-shape conversion can transform ASCII even with the
      // same HKL and open status. Unknown CJK state remains fail-closed.
      const imeClear = next.open === 0 || (next.open === 1 && Number.isInteger(next.conversion) && (next.conversion & 0x09) === 0)
      plan = planInjection(text, next.hkl, requested, next.langId, imeClear)
      state = { ...next }
    }
    if (!plan.blocked && (!injector || injector.hkl !== state.hkl || injector.mode !== plan.mode)) {
      const replacement = createInjector({ hkl: state.hkl, mode: plan.mode })
      // Switching layouts invalidates classification, not already-sent totals.
      if (injector) replacement.stats = injector.stats
      injector = replacement
    }
    return { ...plan, state, changed }
  }

  return { refresh, get injector() { return injector } }
}

function createPauseController({ ctl, readF8, escapeDown, mouseActive, now, sleep, guard, beforeResume, post }) {
  // Discard pre-session taps and require a new press if F8 is already held.
  let f8WasDown = (readF8() & 0x8000) !== 0
  let focusPending = false
  let quietSince = null

  function pollControl() {
    if (Atomics.load(ctl, C.IDX_STOP) || escapeDown()) return 'stop'
    // The low bit catches a complete tap between polls; the high-bit edge is
    // a fallback if another reader consumes it. Holding F8 toggles only once.
    const f8 = readF8()
    const down = (f8 & 0x8000) !== 0
    const tapped = !f8WasDown && ((f8 & 1) !== 0 || down)
    f8WasDown = down
    if (tapped) {
      let previous
      do {
        previous = Atomics.load(ctl, C.IDX_PAUSE)
      } while (Atomics.compareExchange(ctl, C.IDX_PAUSE, previous, previous ? C.PAUSE_NONE : C.PAUSE_UI) !== previous)
    }
    return Atomics.load(ctl, C.IDX_PAUSE) ? 'pause' : null
  }

  function automaticReason(ev) {
    const reason = guard(ev)
    if (reason === C.PAUSE_WINDOW) {
      focusPending = true
      quietSince = null
      return reason
    }
    if (focusPending) {
      if (mouseActive()) quietSince = null
      else if (quietSince === null) quietSince = now()
      if (quietSince === null || now() - quietSince < 400) return C.PAUSE_WINDOW
    }
    return reason
  }

  function pauseLoop(initialReason, ev) {
    if (initialReason === C.PAUSE_WINDOW) {
      focusPending = true
      quietSince = null
    }
    Atomics.store(ctl, C.IDX_STATE, C.STATE_PAUSED)
    let lastNotice = ''
    for (;;) {
      if (pollControl() === 'stop') return 'stop'
      let reason = automaticReason(ev)
      let message = ''
      let checked = null
      if (reason === C.PAUSE_NONE && !Atomics.load(ctl, C.IDX_PAUSE)) {
        checked = beforeResume()
        // IME reads can block on a foreign window; sample controls and target
        // again afterwards. A cached exposure from the old HKL is not safe.
        if (pollControl() === 'stop') return 'stop'
        reason = automaticReason(ev)
        if (reason === C.PAUSE_NONE && checked.blocked) {
          reason = C.PAUSE_IME
          message = `输入法或键盘布局已变化，保持暂停。${checked.reason}；调整后可继续`
        }
      }
      Atomics.store(ctl, C.IDX_AUTO_PAUSE, reason)
      const userPaused = Atomics.load(ctl, C.IDX_PAUSE) !== C.PAUSE_NONE
      // A concurrent UI resume may clear the latch after the eligibility
      // check above. Never skip revalidation on that path; loop once more.
      if (!userPaused && reason === C.PAUSE_NONE && checked) {
        focusPending = false
        Atomics.store(ctl, C.IDX_STATE, C.STATE_TYPING)
        post('resumed', { inject: checked, ime: checked.state })
        return null
      }
      const notice = `${reason}:${userPaused}:${message}`
      if (notice !== lastNotice) {
        post(reason === C.PAUSE_WINDOW ? 'window-changed' : 'paused', {
          reason: reason || C.PAUSE_UI, userPaused, message,
        })
        lastNotice = notice
      }
      sleep(25)
    }
  }

  return { pollControl, pauseLoop }
}

module.exports = { createKeyboardSession, createPauseController }
