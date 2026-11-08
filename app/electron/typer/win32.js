'use strict'

// Win32 bindings via koffi (Node-API, no rebuild needed under Electron).
// Verified under Electron 33 / win32-x64: sizeof(INPUT) === 40.

const koffi = require('koffi')

// ── Structs ─────────────────────────────────────────────────────────────────
// INPUT is a tagged union. On x64 the union is 32 bytes (MOUSEINPUT is the
// largest member) and INPUT is 40 bytes with 4 bytes of padding after `type`.
// koffi computes that layout itself; assertSizes() below guards against drift.

const KEYBDINPUT = koffi.struct('KEYBDINPUT', {
  wVk: 'uint16',
  wScan: 'uint16',
  dwFlags: 'uint32',
  time: 'uint32',
  dwExtraInfo: 'uintptr_t',
})

const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
  dx: 'int32',
  dy: 'int32',
  mouseData: 'uint32',
  dwFlags: 'uint32',
  time: 'uint32',
  dwExtraInfo: 'uintptr_t',
})

const HARDWAREINPUT = koffi.struct('HARDWAREINPUT', {
  uMsg: 'uint32',
  wParamL: 'uint16',
  wParamH: 'uint16',
})

const INPUT_UNION = koffi.union('INPUT_UNION', {
  ki: KEYBDINPUT,
  mi: MOUSEINPUT,
  hi: HARDWAREINPUT,
})

const INPUT = koffi.struct('INPUT', {
  type: 'uint32',
  u: INPUT_UNION,
})

const INPUT_SIZE = koffi.sizeof(INPUT)

// ── Libraries ───────────────────────────────────────────────────────────────

const user32 = koffi.load('user32.dll')
const winmm = koffi.load('winmm.dll')
const imm32 = koffi.load('imm32.dll')

// Pointer-typed values (HWND / HKL) are declared as uintptr_t so they come back
// as plain integers we can compare and pass around without koffi wrappers.
const SendInput = user32.func('uint32 SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)')
const GetForegroundWindow = user32.func('uintptr_t GetForegroundWindow()')
const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(uintptr_t hWnd, void *lpdwProcessId)')
const GetKeyboardLayout = user32.func('uintptr_t GetKeyboardLayout(uint32 idThread)')
const VkKeyScanExW = user32.func('int16 VkKeyScanExW(uint16 ch, uintptr_t dwhkl)')
const MapVirtualKeyExW = user32.func('uint32 MapVirtualKeyExW(uint32 uCode, uint32 uMapType, uintptr_t dwhkl)')
const GetAsyncKeyState = user32.func('int16 GetAsyncKeyState(int vKey)')
const GetKeyState = user32.func('int16 GetKeyState(int nVirtKey)')
const GetWindowTextW = user32.func('int GetWindowTextW(uintptr_t hWnd, _Out_ uint16 *lpString, int nMaxCount)')
const GetClassNameW = user32.func('int GetClassNameW(uintptr_t hWnd, _Out_ uint16 *lpClassName, int nMaxCount)')
const RedrawWindow = user32.func('int RedrawWindow(uintptr_t hWnd, void *lprcUpdate, uintptr_t hrgnUpdate, uint32 flags)')

const timeBeginPeriod = winmm.func('uint32 timeBeginPeriod(uint32 uPeriod)')
const timeEndPeriod = winmm.func('uint32 timeEndPeriod(uint32 uPeriod)')

// Talking to another process's IME. SendMessageTimeoutW rather than
// SendMessageW: this blocks on the target's message loop, and a busy or hung
// application would otherwise wedge the typing thread before a key is pressed.
const SendMessageTimeoutW = user32.func(
  'uintptr_t SendMessageTimeoutW(uintptr_t hWnd, uint32 Msg, uintptr_t wParam, uintptr_t lParam, uint32 fuFlags, uint32 uTimeout, _Out_ uintptr_t *lpdwResult)'
)
const ImmGetDefaultIMEWnd = imm32.func('uintptr_t ImmGetDefaultIMEWnd(uintptr_t hWnd)')

// ── Constants ───────────────────────────────────────────────────────────────

const INPUT_KEYBOARD = 1

const KEYEVENTF_EXTENDEDKEY = 0x0001
const KEYEVENTF_KEYUP = 0x0002
const KEYEVENTF_UNICODE = 0x0004
const KEYEVENTF_SCANCODE = 0x0008

const MAPVK_VK_TO_VSC_EX = 4
const MAPVK_VK_TO_CHAR = 2

// IME control via the default IME window. IMC_* travel as the wParam of
// WM_IME_CONTROL and work across processes, which is how every input-automation
// tool on Windows reads and flips the input mode of somebody else's window.
const WM_IME_CONTROL = 0x0283
const IMC_GETOPENSTATUS = 0x0005
const IMC_GETCONVERSIONMODE = 0x0001

const SMTO_ABORTIFHUNG = 0x0002
const IME_SEND_TIMEOUT_MS = 400
const RDW_INVALIDATE = 0x0001
const RDW_ALLCHILDREN = 0x0080

const VK = {
  LBUTTON: 0x01,
  RBUTTON: 0x02,
  BACK: 0x08,
  TAB: 0x09,
  RETURN: 0x0d,
  SHIFT: 0x10,
  CONTROL: 0x11,
  MENU: 0x12, // Alt
  CAPITAL: 0x14, // Caps Lock
  ESCAPE: 0x1b,
  F8: 0x77,
  LSHIFT: 0xa0,
  RSHIFT: 0xa1,
  LWIN: 0x5b,
  RWIN: 0x5c,
}

// Virtual keys whose scancode needs the extended-key prefix. MapVirtualKeyExW
// with MAPVK_VK_TO_VSC_EX returns 0xE0xx for these; we split the prefix off and
// set KEYEVENTF_EXTENDEDKEY instead.
const EXTENDED_PREFIX = 0xe000

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Throws if the FFI layout does not match the Win32 x64 ABI. */
function assertSizes() {
  if (INPUT_SIZE !== 40) {
    throw new Error(`sizeof(INPUT) = ${INPUT_SIZE}, expected 40 (win32-x64 ABI mismatch)`)
  }
  if (koffi.sizeof(KEYBDINPUT) !== 24) {
    throw new Error(`sizeof(KEYBDINPUT) = ${koffi.sizeof(KEYBDINPUT)}, expected 24`)
  }
}

/** Blank keyboard INPUT record; callers overwrite the fields they need. */
function keyInput(wVk, wScan, dwFlags) {
  return {
    type: INPUT_KEYBOARD,
    u: { ki: { wVk, wScan, dwFlags, time: 0, dwExtraInfo: 0 } },
  }
}

/**
 * Send a batch of INPUT records in a single SendInput call.
 * Returns the number of events the OS actually injected — callers must check
 * this equals inputs.length. A short count means the input stream was blocked
 * partway (UIPI, another app's low-level hook, a locked desktop).
 */
function sendInputs(inputs) {
  return SendInput(inputs.length, inputs, INPUT_SIZE)
}

/** True when the physical key is currently held down. */
function isKeyDown(vk) {
  return (GetAsyncKeyState(vk) & 0x8000) !== 0
}

/**
 * True when a modifier that turns injected characters into shortcuts is
 * physically held. Shift is deliberately excluded: the scancode path presses
 * Shift itself, and a held Shift only changes case rather than triggering a
 * command.
 */
function isCommandModifierDown() {
  return isKeyDown(VK.CONTROL) || isKeyDown(VK.MENU) || isKeyDown(VK.LWIN) || isKeyDown(VK.RWIN)
}

/**
 * True when Caps Lock is toggled on. Scancodes go through the layout, so the
 * target applies Caps Lock to them exactly as it would to a physical key.
 */
function isCapsLockOn() {
  return (GetKeyState(VK.CAPITAL) & 1) !== 0
}

/** Keyboard layout (HKL) of the thread owning `hwnd`; 0 falls back to ours. */
function layoutForWindow(hwnd) {
  const tid = hwnd ? GetWindowThreadProcessId(hwnd, null) : 0
  return GetKeyboardLayout(tid)
}

/** Low word of an HKL is the input language id, e.g. 0x0804 = zh-CN. */
function langIdFromLayout(hkl) {
  return Number(BigInt(hkl) & 0xffffn)
}

/** Window title, used for the "target window" readout in the UI. */
function windowTitle(hwnd) {
  if (!hwnd) return ''
  const buf = Buffer.alloc(512 * 2)
  const n = GetWindowTextW(hwnd, buf, 512)
  if (n <= 0) return ''
  return buf.toString('ucs2', 0, n * 2)
}

function windowClass(hwnd) {
  if (!hwnd) return ''
  const buf = Buffer.alloc(512 * 2)
  const n = GetClassNameW(hwnd, buf, 512)
  return n > 0 ? buf.toString('ucs2', 0, n * 2) : ''
}

/** Request a glyph repaint without synchronously entering the target thread. */
function refreshWindow(hwnd) {
  if (!hwnd) return false
  try {
    return !!RedrawWindow(hwnd, null, 0, RDW_INVALIDATE | RDW_ALLCHILDREN)
  } catch {
    return false
  }
}

// ── IME ─────────────────────────────────────────────────────────────────────
//
// A Chinese IME sitting in front of the target window turns real scancodes into
// pinyin candidates, so knowing whether one is open decides whether English can
// go in as real keys.
//
// Read-only on purpose. Closing somebody else's IME from outside works on
// classic IMM windows and quietly fails on the TSF ones most modern apps use —
// and a failed close that reports success is the worst possible outcome, since
// it sends scancodes straight into a pinyin composition. Detect and report;
// switching the input method stays the user's decision.

/** The IME window serving `hwnd`, or 0 when the app has no IMM context. */
function imeWindow(hwnd) {
  if (!hwnd) return 0
  try { return ImmGetDefaultIMEWnd(hwnd) } catch { return 0 }
}

/**
 * One WM_IME_CONTROL round trip.
 * @returns {number|null} the reply, or null if the window is gone or hung.
 */
function imeControl(imeHwnd, sub, value) {
  if (!imeHwnd) return null
  const out = [0]
  try {
    const sent = SendMessageTimeoutW(imeHwnd, WM_IME_CONTROL, sub, value, SMTO_ABORTIFHUNG, IME_SEND_TIMEOUT_MS, out)
    if (!sent) return null
  } catch {
    return null
  }
  return Number(out[0])
}

/** 1 = IME open (composing CJK), 0 = closed (direct input), null = unknown. */
function imeIsOpen(hwnd) {
  const r = imeControl(imeWindow(hwnd), IMC_GETOPENSTATUS, 0)
  return r === null ? null : (r ? 1 : 0)
}

/** Conversion flags, or null when the target IME cannot be read. */
function imeConversionMode(hwnd) {
  return imeControl(imeWindow(hwnd), IMC_GETCONVERSIONMODE, 0)
}

/** Read-only snapshot, refreshed before every pause-to-typing transition. */
function readKeyboardState(hwnd) {
  const hkl = layoutForWindow(hwnd)
  return { hkl, langId: langIdFromLayout(hkl), open: imeIsOpen(hwnd), conversion: imeConversionMode(hwnd) }
}

/** Do not use ToUnicodeEx here: probing must not alter pending dead-key state. */
function isDeadKey(vk, hkl) {
  return (MapVirtualKeyExW(vk, MAPVK_VK_TO_CHAR, hkl) & 0x80000000) !== 0
}

/**
 * Scancode for a virtual key. Returns { scan, extended }; scan === 0 means the
 * layout has no physical key for it.
 */
function scanCodeFor(vk, hkl) {
  const raw = MapVirtualKeyExW(vk, MAPVK_VK_TO_VSC_EX, hkl)
  if (!raw) return { scan: 0, extended: false }
  if ((raw & 0xff00) === EXTENDED_PREFIX) {
    return { scan: raw & 0xff, extended: true }
  }
  return { scan: raw & 0xff, extended: false }
}

module.exports = {
  assertSizes,
  keyInput,
  sendInputs,
  isKeyDown,
  isCommandModifierDown,
  isCapsLockOn,
  layoutForWindow,
  langIdFromLayout,
  windowTitle,
  refreshWindow,
  windowClass,
  scanCodeFor,
  imeWindow,
  imeIsOpen,
  imeConversionMode,
  readKeyboardState,
  isDeadKey,
  GetForegroundWindow,
  VkKeyScanExW,
  GetAsyncKeyState,
  timeBeginPeriod,
  timeEndPeriod,
  INPUT_SIZE,
  INPUT_KEYBOARD,
  KEYEVENTF_EXTENDEDKEY,
  KEYEVENTF_KEYUP,
  KEYEVENTF_UNICODE,
  KEYEVENTF_SCANCODE,
  VK,
}
