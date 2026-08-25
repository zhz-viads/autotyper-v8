'use strict'

// Foreground-window handoff is asynchronous on Windows. A single sample taken
// just after the app hides can briefly see the desktop, taskbar, or no window at
// all. Keep the decision pure here so the worker can require several matching
// observations before a target is allowed to receive any keys.

const BLOCKED_TITLES = new Set([
  'Program Manager',
  'Task Switching',
  'Windows Input Experience',
])

function normaliseHwnd(value) {
  if (value == null) return ''
  const hwnd = String(value)
  return hwnd === '0' ? '' : hwnd
}

function isEligibleTarget(sample, selfHwnds = []) {
  const hwnd = normaliseHwnd(sample && sample.hwnd)
  const title = String((sample && sample.title) || '').trim()
  if (!hwnd || !title) return false
  if (new Set(selfHwnds.map(String)).has(hwnd)) return false
  return !BLOCKED_TITLES.has(title)
}

function createTargetTracker({ selfHwnds = [], hint = '', stableSamples = 3 } = {}) {
  const expected = normaliseHwnd(hint)
  let candidate = ''
  let count = 0

  return {
    observe(sample) {
      const hwnd = normaliseHwnd(sample && sample.hwnd)
      if (!isEligibleTarget(sample, selfHwnds) || (expected && hwnd !== expected)) {
        candidate = ''
        count = 0
        return null
      }

      if (candidate === hwnd) count++
      else {
        candidate = hwnd
        count = 1
      }

      if (count < stableSamples) return null
      return {
        hwnd,
        title: String(sample.title).trim(),
        samples: count,
        usedHint: !!expected,
      }
    },
  }
}

module.exports = { createTargetTracker, isEligibleTarget }
