'use strict'

// Hybrid keystroke injection.
//
// Characters the active layout can actually produce are sent as real scancodes:
// the same event stream, in the same order, with the same timing a physical
// keyboard produces. Everything else (CJK, emoji, symbols the layout can't
// reach) falls back to KEYEVENTF_UNICODE, which bypasses the layout entirely
// and is the only way to enter those characters at all.
//
// What that buys, precisely, because it is easy to overclaim:
//
//   * `GetKeyState` / `GetAsyncKeyState`, ordinary window messages and every
//     normal application treat these as keystrokes, because they are.
//   * Anything reading dwell time or inter-key intervals sees plausible values
//     rather than the 0ms holds a naive injector produces.
//
// What it does not buy — and cannot, from user mode:
//
//   * A low-level keyboard hook (WH_KEYBOARD_LL) receives every one of these
//     with LLKHF_INJECTED set in KBDLLHOOKSTRUCT.flags. The kernel sets that bit
//     when it processes SendInput; nothing this process does to the payload
//     changes it, because the flag describes where the event came from rather
//     than what it contains. Software that checks it identifies injection
//     immediately, however faithful the scancodes are.
//   * Raw Input (WM_INPUT) and legacy DirectInput read from the HID stack,
//     which injected events never enter. Programs on those paths — many games
//     among them — tend not to see this input at all.
//
// Making either of those untrue needs a kernel-mode HID driver or a physical
// USB HID device, neither of which belongs in this program. An earlier version
// of this comment claimed games and low-level hooks "see them as genuine",
// which had it backwards on both counts.

const w = require('./win32')

// Injection paths.
const PATH_SCANCODE = 'scancode'
const PATH_UNICODE = 'unicode'

// The product guarantee is deliberately narrower than "every Unicode code
// point": English keyboard text must be a keyboard event, while CJK, emoji and
// characters that have no physical key keep the established Unicode path.
// ASCII printable characters cover English letters, digits, punctuation and
// spaces; these control characters are physical keys too.
function requiresScancode(cp) {
  return (cp >= 0x20 && cp <= 0x7e) || cp === 0x0a || cp === 0x09 || cp === 0x08
}

// Results of one SendInput batch.
const OK = 'ok'
const RETRY = 'retry' // nothing reached the target; re-sending is safe
const CORRUPT = 'corrupt' // a surrogate pair tore in half; not recoverable

// Input languages whose IME swallows scancodes into a candidate window.
const IME_LANG_IDS = new Set([0x0804, 0x0404, 0x0411, 0x0412]) // zh-CN, zh-TW, ja, ko

class Injector {
  /**
   * @param {object} opts
   * @param {number} opts.hkl      keyboard layout of the target window
   * @param {string} opts.mode     'auto' | 'scancode' | 'unicode'
   */
  constructor({ hkl, mode = 'auto', onShiftHeld = () => {} }) {
    this.hkl = hkl
    this.mode = mode
    this.shiftHeld = false
    this.onShiftHeld = onShiftHeld
    this.pendingUps = new Map()
    this.shiftScan = w.scanCodeFor(w.VK.LSHIFT, hkl).scan || 0x2a
    // Planned runs may reach for the right Shift; without its scancode they
    // stay on the left one.
    this.rightShiftScan = (w.VK.RSHIFT && w.scanCodeFor(w.VK.RSHIFT, hkl).scan) || this.shiftScan
    this.cache = new Map()
    this.stats = { scancode: 0, unicode: 0, retries: 0, deadKey: 0 }
  }

  /**
   * Decide how a single code point gets injected.
   * Cached: VkKeyScanExW/MapVirtualKeyExW are cheap but this runs per keystroke.
   */
  classify(cp) {
    const hit = this.cache.get(cp)
    if (hit) return hit

    const plan = this._classifyUncached(cp)
    this.cache.set(cp, plan)
    return plan
  }

  _classifyUncached(cp) {
    // Control characters map to real keys on every layout.
    if (cp === 0x0a) return this._vkPlan(w.VK.RETURN)
    if (cp === 0x09) return this._vkPlan(w.VK.TAB)
    if (cp === 0x08) return this._vkPlan(w.VK.BACK)

    if (this.mode === PATH_UNICODE) return this._unicodePlan(cp)

    // Outside the BMP there is no virtual key; it must go as a surrogate pair.
    if (cp > 0xffff) return this._unicodePlan(cp)

    const r = w.VkKeyScanExW(cp, this.hkl)
    if (r === -1) return this._unicodePlan(cp)

    const vk = r & 0xff
    const shiftState = (r >> 8) & 0xff

    // Ctrl (2) or Alt (4) in the shift state means AltGr. Pressing those for
    // real would fire application shortcuts, so route around it.
    if (shiftState & 0x06) return this._unicodePlan(cp)

    // A dead key composes with the next character instead of typing itself.
    // Unicode is an explicit exception to the strict ASCII scancode policy;
    // never compensate with a space or mutate the keyboard's compose state.
    if (w.isDeadKey(vk, this.hkl)) return { ...this._unicodePlan(cp), deadKey: true }

    const { scan, extended } = w.scanCodeFor(vk, this.hkl)
    if (!scan) return this._unicodePlan(cp)

    return {
      path: PATH_SCANCODE,
      scan,
      extended,
      shift: (shiftState & 0x01) !== 0,
    }
  }

  /**
   * Whether the target's own keyboard state could change what `ch` produces.
   * Only scancode characters are exposed — they go through the layout like a
   * physical key — and Enter/Tab/Backspace mean the same thing either way.
   * @returns {{ caps: boolean, shift: boolean }}
   *   caps:  Caps Lock would flip its case (a cased letter)
   *   shift: a physically held Shift would change it (any printable key)
   */
  caseExposure(ch) {
    const cp = ch.codePointAt(0)
    if (cp === 0x0a || cp === 0x09 || cp === 0x08) return { caps: false, shift: false }
    if (this.classify(cp).path !== PATH_SCANCODE) return { caps: false, shift: false }
    return { caps: ch.toLowerCase() !== ch.toUpperCase(), shift: true }
  }

  _vkPlan(vk) {
    const { scan, extended } = w.scanCodeFor(vk, this.hkl)
    if (!scan) return { path: PATH_SCANCODE, vk, scan: 0, extended: false, shift: false }
    return { path: PATH_SCANCODE, scan, extended, shift: false }
  }

  _unicodePlan(cp) {
    const units = []
    if (cp > 0xffff) {
      const v = cp - 0x10000
      units.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff))
    } else {
      units.push(cp)
    }
    return { path: PATH_UNICODE, units }
  }

  /** Build the INPUT batch for a plan. */
  _buildEvents(plan) {
    const events = []
    if (plan.path === PATH_UNICODE) {
      for (const unit of plan.units) {
        events.push(w.keyInput(0, unit, w.KEYEVENTF_UNICODE))
        events.push(w.keyInput(0, unit, w.KEYEVENTF_UNICODE | w.KEYEVENTF_KEYUP))
      }
      // Index of the event that actually delivers the character. For a lone
      // unit that is the key-down; for a surrogate pair nothing lands until the
      // final event, which is why a torn pair is unrecoverable.
      return { events, deliveredAfter: plan.units.length > 1 ? events.length : 1, atomic: plan.units.length > 1 }
    }

    const extFlag = plan.extended ? w.KEYEVENTF_EXTENDEDKEY : 0
    if (plan.shift) {
      events.push(w.keyInput(0, this.shiftScan, w.KEYEVENTF_SCANCODE))
    }
    if (plan.scan) {
      events.push(w.keyInput(0, plan.scan, w.KEYEVENTF_SCANCODE | extFlag))
      events.push(w.keyInput(0, plan.scan, w.KEYEVENTF_SCANCODE | w.KEYEVENTF_KEYUP | extFlag))
    } else {
      // Layout has no physical key; fall back to a virtual-key event.
      events.push(w.keyInput(plan.vk, 0, extFlag))
      events.push(w.keyInput(plan.vk, 0, w.KEYEVENTF_KEYUP | extFlag))
    }
    if (plan.shift) {
      events.push(w.keyInput(0, this.shiftScan, w.KEYEVENTF_SCANCODE | w.KEYEVENTF_KEYUP))
    }
    return { events, deliveredAfter: plan.shift ? 2 : 1, atomic: false }
  }

  /**
   * Same events as _buildEvents, split at the point where a real finger would
   * still be resting on the key. A physical keystroke holds for 60–120ms;
   * sending down and up in one batch produces a 0ms hold, which no human hand
   * can do and any hook that measures dwell time can see.
   */
  _splitPhases(plan) {
    const extFlag = plan.extended ? w.KEYEVENTF_EXTENDEDKEY : 0
    const down = []
    const up = []

    if (plan.shift) down.push(w.keyInput(0, this.shiftScan, w.KEYEVENTF_SCANCODE))
    if (plan.scan) {
      down.push(w.keyInput(0, plan.scan, w.KEYEVENTF_SCANCODE | extFlag))
      up.push(w.keyInput(0, plan.scan, w.KEYEVENTF_SCANCODE | w.KEYEVENTF_KEYUP | extFlag))
    } else {
      down.push(w.keyInput(plan.vk, 0, extFlag))
      up.push(w.keyInput(plan.vk, 0, w.KEYEVENTF_KEYUP | extFlag))
    }
    if (plan.shift) up.push(w.keyInput(0, this.shiftScan, w.KEYEVENTF_SCANCODE | w.KEYEVENTF_KEYUP))

    return { down, up }
  }

  /**
   * Send one batch.
   *
   * SendInput returns how many events it actually injected. A short count means
   * something (UIPI, another process's low-level hook, a locked desktop) cut the
   * stream mid-batch — so the count decides what really happened:
   *
   *   n === events.length  the character landed, keys are balanced
   *   n >= deliveredAfter  the character landed but keys are stuck down;
   *                        release them and call it a success
   *   n === 0              nothing landed; re-sending is safe
   *   otherwise            only leading modifiers landed; release and retry
   *
   * The v5 script treated any non-zero return as success, which silently
   * counted stuck-key cases as typed characters.
   */
  _sendTracked(events) {
    const before = new Map(this.pendingUps)
    const key = (ki) => `${ki.wVk}:${ki.wScan}:${ki.dwFlags & ~w.KEYEVENTF_KEYUP}`
    // If the native call throws, retain every possible down for final cleanup.
    for (const event of events) {
      const ki = event.u.ki
      if (!(ki.dwFlags & w.KEYEVENTF_KEYUP)) this.pendingUps.set(key(ki), w.keyInput(ki.wVk, ki.wScan, ki.dwFlags | w.KEYEVENTF_KEYUP))
    }
    const n = w.sendInputs(events)
    this.pendingUps = before
    for (const event of events.slice(0, n)) {
      const ki = event.u.ki
      if (ki.dwFlags & w.KEYEVENTF_KEYUP) this.pendingUps.delete(key(ki))
      else this.pendingUps.set(key(ki), w.keyInput(ki.wVk, ki.wScan, ki.dwFlags | w.KEYEVENTF_KEYUP))
    }
    return n
  }

  _sendBatch(built, sleep = () => {}) {
    const { events, deliveredAfter, atomic } = built
    const n = this._sendTracked(events)

    if (n === events.length) return OK
    if (n === 0) return RETRY

    // Partial injection: put the keyboard back into a sane state by replaying
    // the key-up half of everything that got pressed.
    if (!this.releaseAll(sleep)) return 'release-failed'

    if (atomic) return CORRUPT
    return n >= deliveredAfter ? OK : RETRY
  }

  /** Replay key-ups for the down-events that made it through. */
  _releasePartial(events, injected) {
    for (let i = 0; i < injected; i++) {
      const ki = events[i].u.ki
      if (ki.dwFlags & w.KEYEVENTF_KEYUP) continue
      this.pendingUps.set(`${ki.wVk}:${ki.wScan}:${ki.dwFlags}`, w.keyInput(ki.wVk, ki.wScan, ki.dwFlags | w.KEYEVENTF_KEYUP))
    }
    return this.releaseAll()
  }

  /**
   * Type one code point, retrying only when nothing was injected.
   * @returns {{ ok: boolean, reason?: string }}
   */
  sendCodePoint(cp, sleep, dwellMs = 0) {
    const plan = this.classify(cp)
    if (dwellMs > 0 && plan.path === PATH_SCANCODE) return this._sendHeld(plan, sleep, dwellMs)

    const built = this._buildEvents(plan)

    const res = this._sendBatch(built, sleep)
    if (res === OK) {
      this.stats[plan.path]++
      if (plan.deadKey) this.stats.deadKey++
      return { ok: true, path: plan.path }
    }
    return { ok: false, reason: res === CORRUPT ? 'surrogate-torn' : res, retry: res === RETRY }
  }

  /**
   * Press, hold for `dwellMs`, release.
   *
   * The press half follows the same rules as any other batch. The release half
   * does not: once the key is down the character has already been delivered, so
   * re-sending the press would duplicate it, while re-sending the release is
   * harmless — a key-up for a key that is already up does nothing. That
   * asymmetry is what makes holding a key safe to retry.
   */
  _sendHeld(plan, sleep, dwellMs) {
    const { down } = this._splitPhases(plan)
    const pressed = { events: down, deliveredAfter: plan.shift ? 2 : 1, atomic: false }

    const res = this._sendBatch(pressed, sleep)
    if (res !== OK) return { ok: false, reason: res, retry: res === RETRY }

    sleep(dwellMs)

    if (this.releaseAll(sleep)) {
      this.stats.scancode++
      return { ok: true, path: PATH_SCANCODE }
    }
    // The key is physically stuck down and will start auto-repeating. Stopping
    // is the only safe answer; the worker releases modifiers on the way out.
    return { ok: false, reason: 'release-failed' }
  }

  /** Type a single JS character or full surrogate pair. */
  sendChar(ch, sleep, dwellMs = 0) {
    return this.sendCodePoint(ch.codePointAt(0), sleep, dwellMs)
  }

  sendBackspace(sleep, dwellMs = 0) {
    return this.sendCodePoint(0x08, sleep, dwellMs)
  }

  /** Execute planner-owned modifier phases; never sample timing here. */
  sendPlanned(ev, sleep, beforePress = () => true) {
    const cp = ev.t === 'back' ? 8 : ev.ch.codePointAt(0)
    const plan = this.classify(cp)
    if (!ev.shiftLead || plan.path !== PATH_SCANCODE) {
      if (this.shiftHeld && !this.releaseAll(sleep)) return { ok: false, reason: 'release-failed' }
      return this.sendCodePoint(cp, sleep, ev.hold)
    }
    let lead = 0, lag = 0
    if (!plan.shift && this.shiftHeld && !this.releaseAll(sleep)) return { ok: false, reason: 'release-failed' }
    if (plan.shift && !this.shiftHeld) {
      const scan = ev.shiftSide === 'right' ? this.rightShiftScan : this.shiftScan
      const res = this._sendBatch({ events: [w.keyInput(0, scan, w.KEYEVENTF_SCANCODE)], deliveredAfter: 1, atomic: false }, sleep)
      if (res !== OK) return { ok: false, reason: res, retry: res === RETRY }
      this.shiftHeld = true
      this.onShiftHeld(true)
      lead = ev.shiftLead
      sleep(lead)
    }
    // A pause/stop/focus change during lead must not deliver the main key.
    if (!beforePress()) {
      if (!this.releaseAll(sleep)) return { ok: false, reason: 'release-failed' }
      return { ok: false, retry: true, interrupted: true }
    }
    const { down, up } = this._splitPhases({ ...plan, shift: false })
    const res = this._sendBatch({ events: down, deliveredAfter: 1, atomic: false }, sleep)
    if (res !== OK) {
      if (!this.releaseAll(sleep)) return { ok: false, reason: 'release-failed' }
      return { ok: false, reason: res, retry: res === RETRY }
    }
    sleep(ev.hold)
    // Release only the main key. A capital run retains its one Shift down.
    let released = false
    for (let attempt = 0; attempt < 5; attempt++) {
      try { if (this._sendTracked(up) === up.length) { released = true; break } }
      catch { /* Keep every possible key in pendingUps for final cleanup. */ }
      if (attempt < 4) sleep(15 * 2 ** attempt, 'release-retry')
    }
    if (!released) return { ok: false, reason: 'release-failed' }
    if (plan.shift && !ev.shiftHold) {
      lag = ev.shiftLag
      sleep(lag)
      if (!this.releaseAll(sleep)) return { ok: false, reason: 'release-failed' }
    }
    this.stats.scancode++
    return { ok: true, path: PATH_SCANCODE, elapsedMs: lead + ev.hold + lag, trailingMs: ev.hold + lag }
  }

  /** Replay the complete release batch; never resend a delivered key-down. */
  releaseAll(sleep = () => {}) {
    const ups = [...this.pendingUps.values()].reverse()
    if (!ups.length) return true
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        if (w.sendInputs(ups) === ups.length) {
          this.pendingUps.clear()
          this.shiftHeld = false
          this.onShiftHeld(false)
          return true
        }
      } catch { /* Retain the full batch for retry and final cleanup. */ }
      if (attempt < 4) sleep(15 * 2 ** attempt, 'release-retry')
    }
    return false
  }

  releaseShift(sleep) {
    return this.releaseAll(sleep)
  }
}

/**
 * Work out which injection mode to actually use for a body of text.
 *
 * Scancodes are the more faithful path but they go *through* the layout, so an
 * active CJK IME turns them into pinyin candidates instead of characters.
 * Accuracy wins over fidelity: downgrade to Unicode and say why.
 *
 * `langId` defaults to the one encoded in `hkl`; it is a separate parameter so
 * the IME-downgrade decision can be exercised without depending on which
 * keyboard layouts happen to be installed on the machine running the tests.
 *
 * @returns {{ mode: string, downgraded: boolean, reason: string, counts: object }}
 */
function planInjection(text, hkl, requested = 'auto', langId = w.langIdFromLayout(hkl), imeClear = false) {
  // A CJK layout only blocks scancodes while its IME is in native mode. If the
  // user has already switched to English — which the worker checks rather than
  // does — the layout is irrelevant and letters can go in as real keys.
  const imeActive = IME_LANG_IDS.has(langId) && !imeClear

  let scancodeable = 0
  let unicodeOnly = 0
  let signalRequired = 0
  let signalUnsupported = 0
  let imeSensitive = 0
  let deadKeyUnicode = 0
  let firstUnsupported = null
  const probe = new Injector({ hkl, mode: 'auto' })
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    if (cp === 0x0d) continue
    const classification = probe.classify(cp)
    const path = classification.path
    if (classification.deadKey) deadKeyUnicode++
    if (path === PATH_SCANCODE) scancodeable++
    else unicodeOnly++

    if (requiresScancode(cp)) {
      signalRequired++
      // Space, Enter, Tab and Backspace are safe when no pinyin composition is
      // active. Printable non-space ASCII can be transformed or swallowed by a
      // CJK IME, so only that subset needs the IME-open hard stop.
      if (cp >= 0x21 && cp <= 0x7e && !classification.deadKey) imeSensitive++
      if (path !== PATH_SCANCODE && !classification.deadKey) {
        signalUnsupported++
        if (firstUnsupported === null) firstUnsupported = ch
      }
    }
  }

  const counts = { scancodeable, unicodeOnly, signalRequired, signalUnsupported, imeSensitive, deadKeyUnicode }
  // What each half of the text ends up doing, for the UI to show plainly.
  const split = (latin) => ({ latin, cjk: 'unicode' })
  const blocked = (reason) => ({
    mode: 'blocked',
    blocked: true,
    downgraded: false,
    reason,
    counts,
    ...split('blocked'),
  })

  if (requested === 'unicode') {
    return { mode: 'unicode', blocked: false, downgraded: false, reason: '按设置强制 Unicode 注入', counts, ...split('unicode') }
  }

  // auto/scancode now share the strict mixed policy. An English/ASCII
  // character is never silently routed to Unicode, except identified dead
  // keys: their explicit Unicode path prevents unwanted composition.
  if (signalUnsupported > 0) {
    const shown = JSON.stringify(firstUnsupported)
    return blocked(`当前键盘布局无法用扫描码输出英文字符 ${shown}（共 ${signalUnsupported} 个），已在输入前停止；请切换到英文键盘布局后重试`)
  }

  // Scancodes pass through an active CJK IME. Sending them anyway would build
  // pinyin candidates and corrupt the final text, so strict mode fails closed.
  if (imeSensitive > 0 && imeActive) {
    return blocked('目标窗口输入法仍在中文状态；为保证英文 100% 走扫描码且不进入拼音候选框，已在输入前停止。请把目标窗口输入法切到英文状态后重新开始')
  }

  if (scancodeable === 0) {
    // Keep auto classification for all-dead-key text so runtime stats retain
    // the reason for the Unicode fallback, rather than bypassing the probe.
    return { mode: deadKeyUnicode ? 'auto' : 'unicode', blocked: false, downgraded: false, reason: '文本中的死键、中文与其他字符使用 Unicode 注入', counts, ...split('unicode') }
  }
  return {
    mode: 'scancode',
    blocked: false,
    downgraded: false,
    reason: '英文、数字与可直接输入的 ASCII 符号走扫描码；死键、中文与 emoji 使用 Unicode 注入',
    counts,
    ...split('scancode'),
  }
}

module.exports = { Injector, planInjection, requiresScancode, PATH_SCANCODE, PATH_UNICODE, IME_LANG_IDS }
