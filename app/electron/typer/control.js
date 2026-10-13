'use strict'

// Layout of the SharedArrayBuffer the main thread and the typing worker use to
// talk to each other. Replaces v5's %TEMP% flag files: no disk, no polling
// latency, nothing to clean up if the process dies.

const IDX_STOP = 0
const IDX_PAUSE = 1
// IDX_PAUSE is exclusively the user's latch (UI, tray or F8). Automatic
// conditions must never clear it when focus or keyboard state recovers.
const IDX_TYPED = 2
const IDX_LINE = 3
const IDX_STATE = 4
const IDX_TOTAL = 5
const IDX_AUTO_PAUSE = 6
const IDX_SHIFT_HELD = 7
const CONTROL_SLOTS = 8

const PAUSE_NONE = 0
const PAUSE_UI = 1
const PAUSE_WINDOW = 2
const PAUSE_MODIFIER = 3
// Caps Lock on, or Shift physically held: a scancode letter would come out in
// the wrong case (and a held Shift turns digits into symbols).
const PAUSE_CASE = 4
const PAUSE_IME = 5

const STATE_IDLE = 0
const STATE_TYPING = 1
const STATE_PAUSED = 2
const STATE_DONE = 3
const STATE_STOPPED = 4
const STATE_ERROR = 5

function createControl() {
  return new SharedArrayBuffer(CONTROL_SLOTS * Int32Array.BYTES_PER_ELEMENT)
}

module.exports = {
  IDX_STOP, IDX_PAUSE, IDX_TYPED, IDX_LINE, IDX_STATE, IDX_TOTAL, IDX_AUTO_PAUSE, IDX_SHIFT_HELD, CONTROL_SLOTS,
  PAUSE_NONE, PAUSE_UI, PAUSE_WINDOW, PAUSE_MODIFIER, PAUSE_CASE, PAUSE_IME,
  STATE_IDLE, STATE_TYPING, STATE_PAUSED, STATE_DONE, STATE_STOPPED, STATE_ERROR,
  createControl,
}
