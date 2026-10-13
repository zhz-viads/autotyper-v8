<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'

const status = ref('READY')
const text = ref('')
const mode = ref('natural')
const inject = ref('auto')
const delay = ref(80)
// Blank means the adaptive model owns the error rate. A number is an explicit
// override for users who want the human trace to be more or less visible.
const errorPercent = ref(null)
const MAX_ERROR_PERCENT = 20
const countdownSecs = ref(5)
// Keep the app visible by default. Hiding is now an explicit opt-in so a
// target-detection error always has somewhere visible to explain itself.
const hideWhileTyping = ref(false)
const cleanHidden = ref(true)
const showOverlay = ref(false)
const countdownRemaining = ref(0)
const typedChars = ref(0)
const currentLine = ref(1)
const statusMsg = ref('')
const errorMsg = ref('')
const fileInput = ref(null)

// Filled in by the worker once it has looked at the real target window.
const runInfo = ref(null)
const durationResult = ref(null)
const previewEstimateMs = ref(null)
const remainingEstimateMs = ref(0)
const actualElapsedMs = ref(null)
const inspection = ref(null)
let inspectionRequest = 0
watch([text, cleanHidden], async () => {
  const request = ++inspectionRequest
  inspection.value = null
  if (!busy.value) runInfo.value = null
  try {
    const result = await window.autoTyper.inspectText({ text: text.value, cleanHidden: cleanHidden.value })
    if (request === inspectionRequest) inspection.value = result
  } catch (error) {
    if (request === inspectionRequest) { inspection.value = null; statusMsg.value = `文本检查失败：${error.message}` }
  }
})
const displayedText = computed(() => runInfo.value?.runText ?? inspection.value?.text ?? text.value)

// The seed the next run will use. Estimates and the run share it, so a quoted
// finish time describes the schedule that actually executes; a finished run
// draws a fresh one so consecutive runs are still different people.
const newRunSeed = () => (Math.random() * 0x100000000) >>> 0
const runSeed = ref(newRunSeed())

let cdTimer = null

// `tone` drives one colour per state across the badge, progress bar, caret and
// pause chip, so a glance at any of them says the same thing.
const STATUS_CONFIG = {
  READY:     { en: 'READY',     zh: '就绪',     tone: 'idle' },
  COUNTDOWN: { en: 'COUNTDOWN', zh: '倒计时',   tone: 'count' },
  TYPING:    { en: 'TYPING',    zh: '正在输入', tone: 'run' },
  PAUSED:    { en: 'PAUSED',    zh: '已暂停',   tone: 'pause' },
  STOPPED:   { en: 'STOPPED',   zh: '已中止',   tone: 'idle' },
  DONE:      { en: 'DONE',      zh: '输入完成', tone: 'done' },
  ERROR:     { en: 'ERROR',     zh: '出错',     tone: 'fault' },
}

// Why the run is paused, for the chip in the status bar. Codes match PAUSE_* in
// electron/typer/control.js. Filled by separate presentation-only listeners
// further down so the pause handlers themselves stay exactly as tested.
const pauseReason = ref(1)
const PAUSE_CHIPS = {
  1: { code: 'USER', zh: '用户暂停' },
  2: { code: 'FOCUS', zh: '窗口切走' },
  3: { code: 'MOD', zh: '修饰键' },
  4: { code: 'CAPS', zh: '大小写' },
  5: { code: 'IME', zh: '输入法' },
}
const pauseChip = computed(() => status.value === 'PAUSED' ? (PAUSE_CHIPS[pauseReason.value] || PAUSE_CHIPS[1]) : null)

const MODES = [
  { id: 'natural', title: '真人自动', desc: '按速度连续生成打字员，含停顿、纠错与疲劳' },
  { id: 'stable',  title: '快速直输', desc: '固定间隔，无停顿、无故意错字' },
]

const INJECT_MODES = [
  { id: 'auto', title: '标准模式（扫描码优先）', desc: '英文与符号走扫描码，中文与 emoji 走 Unicode' },
  { id: 'unicode', title: '兼容模式（全量 Unicode）', desc: '无需切换英文输入法，适合其他电脑或读不到输入法状态的程序' },
]

// Rough per-mode multiplier for the pre-start estimate; the worker reports the
// exact planned duration once it has built the real schedule.
//
// Owned by the engine and read on mount, the same way naturalMinDelay is. It
// used to be a second copy of the planner's table, which meant retuning a mode
// left this quoting the old number with nothing to catch the drift. The literal
// below is only the guess used for the first frame.
const modeEtaFactor = ref({ natural: 1.2, stable: 1.0, slow: 2.9 })

const autoTypistGroup = computed(() => '按速度生成本轮打字员')

const busy = computed(() => ['TYPING', 'COUNTDOWN', 'PAUSED'].includes(status.value))

const stats = computed(() => {
  const t = displayedText.value
  // Count by code point so an emoji or an extension-block hanzi is one unit —
  // the same way the typing engine counts them.
  const chars = runInfo.value?.total ?? [...t].length
  const lines = t ? t.split('\n').length : 0
  const tabs = (t.match(/\t/g) || []).length
  // The run's own figure only while it runs; afterwards the settings may have
  // changed and the card would otherwise keep quoting the finished run.
  const runEstimate = busy.value ? runInfo.value?.estimateMs : 0
  const estimateMs = runEstimate || durationResult.value?.totalMs || previewEstimateMs.value || 0
  const progress = chars > 0 ? Math.min(100, Math.round((typedChars.value / chars) * 100)) : 0
  return { chars, lines, tabs, estimateMs, progress }
})

const nextPreview = computed(() => {
  const cps = [...displayedText.value]
  return cps.slice(typedChars.value, typedChars.value + 40).join('')
    .replace(/\r/g, '').replace(/\n/g, '↵') || '暂无后续内容'
})

// The tail of what has already gone out, shown dimmed before the caret so the
// feed reads as a position in the text rather than a bare snippet.
const recentTyped = computed(() => {
  const cps = [...displayedText.value]
  return cps.slice(Math.max(0, typedChars.value - 14), typedChars.value).join('')
    .replace(/\r/g, '').replace(/\n/g, '↵')
})

// ── Target duration ─────────────────────────────────────────────────────────
//
// The engine plans the whole schedule before typing, so the exact duration for
// a given interval is knowable up front — which means the question can be asked
// backwards: name a finishing time and let it solve for the interval.

// Empty rather than 0 so the field shows its placeholder instead of a stray 0.
const targetMinutes = ref(null)

// 拟真 has a speed floor; 稳定 does not. Read from the engine so the two cannot
// drift apart, with the engine's own value as the starting guess.
const naturalMinDelay = ref(70)
const speedFloor = computed(() => mode.value === 'stable' ? 10 : naturalMinDelay.value)

// Nudging the slider below the floor would otherwise be silently ignored.
watch([mode, delay], () => {
  if (delay.value < speedFloor.value) delay.value = speedFloor.value
})

// Presentation: how far along its track the slider is (it stops at 1000 even
// though the number field accepts up to 5000), and the countdown ring's arc.
const SLIDER_MAX = 1000
const sliderFill = computed(() => {
  const span = SLIDER_MAX - speedFloor.value
  const pos = span > 0 ? (Math.min(delay.value, SLIDER_MAX) - speedFloor.value) / span : 0
  return `${Math.round(Math.max(0, Math.min(1, pos)) * 100)}%`
})
const RING_LENGTH = 490 // ≈ 2π × 78, the ring's radius in the overlay SVG
const countdownArc = computed(() => {
  const total = countdownSecs.value > 0 ? countdownSecs.value : 1
  return RING_LENGTH * (1 - Math.max(0, countdownRemaining.value) / total)
})
const solving = ref(false)
const durationBounds = ref(null)
let boundsTimer = null
let boundsRequest = 0

function fmtDuration(ms) {
  const s = Math.round(ms / 1000)
  if (s < 90) return `${s} 秒`
  const m = Math.floor(s / 60)
  const rest = s % 60
  return rest ? `${m} 分 ${rest} 秒` : `${m} 分`
}

async function planDuration(targetMs, delayRange = { min: 10, max: 5000 }) {
  return window.autoTyper.planDuration({
    cleanHidden: cleanHidden.value,
    text: text.value,
    mode: mode.value,
    inject: inject.value,
    typoRate: mode.value === 'natural' && errorPercent.value !== null && errorPercent.value !== ''
      ? errorPercent.value / 100
      : undefined,
    targetMs,
    delayRange,
    seed: runSeed.value,
  })
}

async function refreshDurationBounds() {
  const request = ++boundsRequest
  if (!stats.value.chars) {
    durationBounds.value = null
    previewEstimateMs.value = null
    return
  }
  try {
    const [range, current] = await Promise.all([
      planDuration(0),
      planDuration(0, { min: delay.value, max: delay.value }),
    ])
    if (request !== boundsRequest) return
    durationBounds.value = range ? { minMs: range.minMs, maxMs: range.maxMs } : null
    previewEstimateMs.value = current?.totalMs || null
  } catch {
    if (request === boundsRequest) {
      durationBounds.value = null
      previewEstimateMs.value = null
    }
  }
}

// Bumped whenever an input the solver depends on changes, so a slow solve for
// the old text or seed cannot land on top of the new one.
let solveRequest = 0

async function applyTargetDuration() {
  if (!(targetMinutes.value > 0) || !stats.value.chars) return
  const request = ++solveRequest
  solving.value = true
  try {
    const r = await planDuration(targetMinutes.value * 60000)
    if (r && request === solveRequest) {
      durationResult.value = r
      delay.value = r.delay
    }
  } catch { /* the estimate is a convenience; a failure must not block typing */ }
  finally { if (request === solveRequest) solving.value = false }
}

const durationHint = computed(() => {
  if (!stats.value.chars) return ''
  const r = durationResult.value
  if (r) {
    if (r.clamped === 'min') return `最快也要 ${fmtDuration(r.minMs)}（间隔已压到 ${r.delay}ms/字），达不到这么快`
    if (r.clamped === 'max') return `最慢只到 ${fmtDuration(r.maxMs)}（间隔 ${r.delay}ms/字），拖不了这么久`
    if (r.clamped === 'gap') return `该目标位于节奏阶跃间隙，当前最近估时 ${fmtDuration(r.totalMs)}，不能保证误差在 1% 内`
    return `已定为 ${r.delay}ms/字 · 预计 ${fmtDuration(r.totalMs)}`
  }
  if (durationBounds.value) {
    const current = previewEstimateMs.value ? `当前设置约 ${fmtDuration(previewEstimateMs.value)} · ` : ''
    return `${current}${stats.value.chars} 字可调范围 ${fmtDuration(durationBounds.value.minMs)}–${fmtDuration(durationBounds.value.maxMs)}`
  }
  return ''
})

// Re-planning on every keystroke would be wasteful on a long chapter.
function scheduleBoundsRefresh() {
  clearTimeout(boundsTimer)
  boundsTimer = setTimeout(refreshDurationBounds, 400)
}

// Any of these changes the schedule, so a solved result no longer applies.
// `delay` is deliberately not in this list: applying a solve writes the solved
// delay, and clearing the result on that write threw every solve away before
// it could be shown — the "unreachable target" warning never appeared.
watch([text, mode, inject, errorPercent, cleanHidden], () => {
  solveRequest++
  solving.value = false
  durationResult.value = null
  scheduleBoundsRefresh()
})

// A hand-picked interval means the solved one no longer applies.
watch(delay, (v) => {
  if (durationResult.value && durationResult.value.delay !== v) durationResult.value = null
  scheduleBoundsRefresh()
})

// A new seed is a new person: re-quote, and re-solve if a target was in force.
watch(runSeed, () => {
  const hadSolved = !!durationResult.value
  solveRequest++
  solving.value = false
  durationResult.value = null
  scheduleBoundsRefresh()
  if (hadSolved) applyTargetDuration()
})

const footerStatus = computed(() => {
  switch (status.value) {
    case 'READY':     return statusMsg.value || '就绪，可以开始输入'
    case 'COUNTDOWN': return `倒计时 ${countdownRemaining.value}s · 请切换到目标输入框`
    case 'TYPING':    return `正在输入 · ${typedChars.value} / ${stats.value.chars} 字符 · 第 ${currentLine.value} / ${stats.value.lines} 行 · 计划剩余 ${fmtDuration(remainingEstimateMs.value)}`
    case 'PAUSED':    return statusMsg.value || '已暂停 · 按 F8 或点击继续'
    case 'STOPPED':   return `已中止 · 已输入 ${typedChars.value} 字符`
    case 'DONE':      return `输入完成 · 共 ${typedChars.value} 字符${actualElapsedMs.value !== null ? ` · 实际经过 ${fmtDuration(actualElapsedMs.value)}` : ''}`
    case 'ERROR':     return errorMsg.value || '出错'
    default:          return ''
  }
})

// ── Settings persistence ────────────────────────────────────────────────────

const SETTINGS_KEY = 'auto-typer-v6-settings'
const HIDE_PREFERENCE_VERSION = 1
const INJECT_PREFERENCE_VERSION = 1

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (!raw) return
    const s = JSON.parse(raw)
    // Old v6/v7 settings included a third slow mode. It now maps to the human
    // selector; only the explicit no-pause fast mode remains separate.
    mode.value = s.mode === 'stable' ? 'stable' : 'natural'
    // Old builds persisted an injection value before compatibility mode became
    // an explicit user choice. Only honour Unicode after the new migration
    // marker exists, so a stale legacy setting cannot silently change input.
    inject.value = s.injectPreferenceVersion === INJECT_PREFERENCE_VERSION && s.inject === 'unicode'
      ? 'unicode'
      : 'auto'
    if (typeof s.delay === 'number') delay.value = s.delay
    if (typeof s.errorPercent === 'number') errorPercent.value = normalizeErrorPercent(s.errorPercent)
    if (typeof s.countdownSecs === 'number') countdownSecs.value = s.countdownSecs
    if (typeof s.targetMinutes === 'number') targetMinutes.value = s.targetMinutes
    if (typeof s.cleanHidden === 'boolean') cleanHidden.value = s.cleanHidden
    // Older builds saved hideWhileTyping=true by default. Only honour this
    // preference after the new visible-by-default migration marker exists.
    if (s.hidePreferenceVersion === HIDE_PREFERENCE_VERSION &&
        typeof s.hideWhileTyping === 'boolean') hideWhileTyping.value = s.hideWhileTyping
  } catch { /* corrupt settings shouldn't block startup */ }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      mode: mode.value,
      inject: inject.value,
      injectPreferenceVersion: INJECT_PREFERENCE_VERSION,
      delay: delay.value,
      errorPercent: errorPercent.value,
      countdownSecs: countdownSecs.value,
      targetMinutes: targetMinutes.value,
      hideWhileTyping: hideWhileTyping.value,
      cleanHidden: cleanHidden.value,
      hidePreferenceVersion: HIDE_PREFERENCE_VERSION,
    }))
  } catch { /* quota / private mode — not worth surfacing */ }
}

watch([mode, inject, delay, errorPercent, countdownSecs, targetMinutes, hideWhileTyping, cleanHidden],
  saveSettings)

function normalizeErrorPercent(value) {
  if (value === null || value === '') return null
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return null
  return Math.min(MAX_ERROR_PERCENT, Math.max(0, numeric))
}

watch(errorPercent, (value) => {
  const normalized = normalizeErrorPercent(value)
  if (normalized !== value) errorPercent.value = normalized
})

// ── Actions ─────────────────────────────────────────────────────────────────

function validate() {
  if (!text.value.replace(/\r?\n/g, '').trim()) return '文本内容不能为空'
  if (delay.value < 10 || delay.value > 5000) return '间隔需在 10–5000ms 之间'
  if (errorPercent.value !== null && errorPercent.value !== '' &&
      (!(errorPercent.value >= 0) || errorPercent.value > MAX_ERROR_PERCENT)) {
    return `错误率需在 0–${MAX_ERROR_PERCENT}% 之间，留空表示自动`
  }
  if (countdownSecs.value < 1 || countdownSecs.value > 60) return '倒计时需在 1–60 秒之间'
  return null
}

async function handleStart() {
  if (busy.value) return
  const err = validate()
  if (err) { statusMsg.value = err; return }
  const snapshot = text.value
  const cleanup = cleanHidden.value
  try {
    const result = await window.autoTyper.inspectText({ text: snapshot, cleanHidden: cleanup })
    if (busy.value || text.value !== snapshot || cleanHidden.value !== cleanup) return
    inspection.value = result
    if (!result.text.trim()) { statusMsg.value = '清理后没有可输入的文本'; return }
  } catch (error) { statusMsg.value = `文本检查失败，未开始：${error.message}`; return }
  statusMsg.value = ''
  errorMsg.value = ''
  runInfo.value = null
  remainingEstimateMs.value = 0
  actualElapsedMs.value = null
  typedChars.value = 0
  currentLine.value = 1
  status.value = 'COUNTDOWN'
  countdownRemaining.value = countdownSecs.value
  showOverlay.value = true
  // The user is about to click into the target, where this window no longer
  // receives ESC; the main process watches it globally until typing starts.
  window.autoTyper.watchCountdownEscape().catch(() => {})
  cdTimer = setInterval(() => {
    countdownRemaining.value--
    if (countdownRemaining.value <= 0) {
      clearInterval(cdTimer); cdTimer = null
      showOverlay.value = false
      beginTyping()
    }
  }, 1000)
}

function resetRunState() {
  // A run that got as far as typing used its seed up; a cancelled countdown
  // did not, so the finish time already quoted stays valid.
  const seedUsed = status.value === 'TYPING' || status.value === 'PAUSED'
  if (cdTimer) window.autoTyper.unwatchCountdownEscape().catch(() => {})
  clearInterval(cdTimer); cdTimer = null
  showOverlay.value = false
  countdownRemaining.value = 0
  typedChars.value = 0
  currentLine.value = 1
  runInfo.value = null
  statusMsg.value = ''
  errorMsg.value = ''
  status.value = 'READY'
  if (seedUsed) runSeed.value = newRunSeed()
}

async function beginTyping() {
  status.value = 'TYPING'
  try {
    await window.autoTyper.startTyping({
      text: text.value,
      cleanHidden: cleanHidden.value,
      mode: mode.value,
      // Same seed the estimate was planned with; see runSeed.
      seed: runSeed.value,
      inject: inject.value,
      delay: delay.value,
      // Part of the human model, not a separate option: in 模拟真人 mode the
      // mistakes come with the rhythm, the key distances and the real keys.
      typo: mode.value === 'natural',
      typoRate: mode.value === 'natural' && errorPercent.value !== null && errorPercent.value !== ''
        ? errorPercent.value / 100
        : undefined,
      hideWhileTyping: hideWhileTyping.value,
    })
  } catch (e) {
    status.value = 'ERROR'
    errorMsg.value = '启动失败：' + String(e)
  }
}

function handleCancelCountdown() {
  resetRunState()
}

function handlePause() { window.autoTyper.pauseTyping() }
function handleResume() { window.autoTyper.resumeTyping() }

function handleStop() {
  if (status.value === 'TYPING' || status.value === 'PAUSED') window.autoTyper.stopTyping()
  resetRunState()
}

async function pasteClipboard() {
  if (busy.value) return
  try { text.value = await navigator.clipboard.readText() } catch { /* no clipboard permission */ }
}

function importTxt() { if (!busy.value) fileInput.value?.click() }

function readTextFile(f) {
  const r = new FileReader()
  r.onload = (ev) => { if (!busy.value) text.value = ev.target.result || '' }
  r.readAsText(f, 'utf-8')
}

function onFileChange(e) {
  const f = e.target.files?.[0]
  if (f) readTextFile(f)
  e.target.value = ''
}

// Without this, dropping a file anywhere on the window made Chromium navigate
// to it and the whole UI disappeared (the main process now also refuses the
// navigation). A dropped file is read the same way 导入 .txt reads one.
function onDragOver(e) { e.preventDefault() }
function onDrop(e) {
  e.preventDefault()
  const f = e.dataTransfer?.files?.[0]
  if (f && !busy.value) readTextFile(f)
}

function onKeydown(e) {
  if (e.key === 'Escape' && status.value === 'COUNTDOWN') handleCancelCountdown()
}

function minimize() { window.autoTyper.minimize() }
function hideToTray() { window.autoTyper.hide() }
function closeApp() { window.autoTyper.close() }

onMounted(() => {
  loadSettings()
  window.autoTyper.engineLimits()
    .then((l) => {
      if (l && l.naturalMinDelay) naturalMinDelay.value = l.naturalMinDelay
      if (l && l.modeEtaFactor) modeEtaFactor.value = l.modeEtaFactor
    })
    .catch(() => { /* keep the built-in guess */ })
  window.autoTyper.removeAllListeners()

  window.autoTyper.onStarted((d) => {
    // 'started' can land just after the user hit 停止 during the pre-typing
    // window-hide delay; don't drag a finished run back into TYPING.
    if (status.value === 'COUNTDOWN' || status.value === 'TYPING') {
      runInfo.value = { ...d, currentWindowTitle: d.targetTitle }
      remainingEstimateMs.value = d.estimateMs || 0
      actualElapsedMs.value = null
      status.value = 'TYPING'
    }
  })
  window.autoTyper.onProgress((d) => {
    if (status.value === 'TYPING' || status.value === 'PAUSED') {
      typedChars.value = d.typed
      currentLine.value = d.line
      if (Number.isFinite(d.remainingMs)) remainingEstimateMs.value = Math.max(0, d.remainingMs)
    }
  })
  window.autoTyper.onDone((d) => {
    if (status.value === 'TYPING' || status.value === 'PAUSED') {
      typedChars.value = d.typed
      remainingEstimateMs.value = 0
      actualElapsedMs.value = Number.isFinite(d.elapsedMs) ? d.elapsedMs : null
      status.value = 'DONE'
    }
    runSeed.value = newRunSeed()
  })
  window.autoTyper.onStopped((d) => {
    if (status.value === 'COUNTDOWN') return
    resetRunState()
    if (d?.midCorrection) statusMsg.value = '已停止，可能留下 1 处未纠正的错字，请检查目标文本'
  })
  window.autoTyper.onPaused((d) => {
    if (status.value !== 'TYPING' && status.value !== 'PAUSED') return
    status.value = 'PAUSED'
    const reason = d && d.reason
    statusMsg.value = (d && d.message) || (reason === 2
      ? '目标窗口变化，已自动暂停 · 切回原窗口并松开鼠标，稳定约 400ms 后才可继续'
      : reason === 3
      ? '检测到你按住了 Ctrl / Alt / Win，已暂停以免误触发快捷键 · 松开自动继续'
      : reason === 4
        ? '大写锁定（Caps Lock）已打开或按住了 Shift，英文会打错大小写，已暂停 · 关闭大写锁定或松开 Shift 后自动继续'
        : '已暂停 · 按 F8 或点击继续')
    if (d && d.userPaused && reason !== 1) statusMsg.value += ' · 用户暂停仍保留，按 F8 或点击继续解除'
  })
  window.autoTyper.onResumed((d) => {
    if (status.value !== 'TYPING' && status.value !== 'PAUSED') return
    status.value = 'TYPING'
    statusMsg.value = ''
    if (runInfo.value && d && d.inject) runInfo.value = { ...runInfo.value, inject: d.inject, ime: d.ime }
  })
  window.autoTyper.onCountdownEscape(() => {
    if (status.value === 'COUNTDOWN') handleCancelCountdown()
  })
  window.autoTyper.onWindowChanged((d) => {
    if (status.value !== 'TYPING' && status.value !== 'PAUSED') return
    if (runInfo.value && d && typeof d.currentTitle === 'string') {
      runInfo.value = { ...runInfo.value, currentWindowTitle: d.currentTitle || '(无标题)' }
    }
    if (d && d.monitor) return
    status.value = 'PAUSED'
    statusMsg.value = '目标窗口变化，已自动暂停 · 切回原窗口并松开鼠标，稳定约 400ms 后才可继续'
  })
  window.autoTyper.onError((d) => {
    status.value = 'ERROR'
    errorMsg.value = (d && d.message) || '未知错误'
    if (d && d.typed != null) typedChars.value = d.typed
    runSeed.value = newRunSeed()
  })

  // Presentation only: remember which PAUSE_* reason the status-bar chip should
  // show. IPC allows several listeners per channel, so the handlers above (and
  // the tests that run them in isolation) are untouched.
  window.autoTyper.onPaused((d) => { pauseReason.value = (d && d.reason) || 1 })
  window.autoTyper.onWindowChanged((d) => { if (!(d && d.monitor)) pauseReason.value = 2 })

  window.addEventListener('keydown', onKeydown)
  window.addEventListener('dragover', onDragOver)
  window.addEventListener('drop', onDrop)
})

onUnmounted(() => {
  window.autoTyper.removeAllListeners()
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('dragover', onDragOver)
  window.removeEventListener('drop', onDrop)
  clearInterval(cdTimer)
})
</script>

<template>
  <div id="root" :data-tone="STATUS_CONFIG[status].tone">
    <!-- Custom title bar (frame:false) -->
    <div class="titlebar">
      <div class="titlebar-drag"><span class="titlebar-id">AUTOTYPER <b>//</b> V8</span></div>
      <div class="titlebar-btns">
        <button class="tb-btn" @click="hideToTray" title="隐藏到托盘">▾</button>
        <button class="tb-btn tb-min" @click="minimize" title="最小化">—</button>
        <button class="tb-btn tb-close" @click="closeApp" title="退出">✕</button>
      </div>
    </div>

    <div class="shell">
      <header class="app-header">
        <div class="logo-icon">字</div>
        <div class="brand">
          <h1>自动打字器<span class="ver">V8</span></h1>
          <p class="sub">SCANCODE INJECTION · HUMAN RHYTHM</p>
        </div>
        <div class="readouts">
          <div class="readout">
            <span>TARGET</span>
            <b>{{ runInfo ? (runInfo.targetTitle || '(无标题)') : '—' }}</b>
          </div>
          <div class="readout readout-wide">
            <span>PATH</span>
            <b>{{ runInfo && runInfo.inject
              ? (runInfo.inject.mode === 'scancode' ? '扫描码 + Unicode' : '全量 Unicode')
              : (inject === 'auto' ? '扫描码优先' : '全量 Unicode') }}</b>
          </div>
          <div class="badge">
            <span class="badge-dot"></span>
            <span class="badge-en">{{ STATUS_CONFIG[status].en }}</span>
            <span class="badge-zh">{{ STATUS_CONFIG[status].zh }}</span>
          </div>
        </div>
      </header>

      <main class="app-main">
        <!-- Left: text + stats + preview -->
        <section class="text-section">
          <div class="section-header">
            <div class="section-title"><span class="en">SOURCE</span><span class="zh">文本内容</span></div>
            <div class="btn-row">
              <button class="btn-outline" :disabled="busy" @click="pasteClipboard">
                <svg class="icon" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><rect x="3.5" y="2.5" width="7" height="9.5" rx="1"/><path d="M5.5 2.5V1.5h3v1"/></svg>
                剪贴板
              </button>
              <button class="btn-outline" :disabled="busy" @click="importTxt">
                <svg class="icon" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M3 1.5h5l3 3v8H3z"/><path d="M8 1.5v3h3"/></svg>
                导入 .txt
              </button>
            </div>
          </div>

          <!-- Locked while paused too: the run keeps typing the text it started
               with, so an edit there would only make the preview and progress lie. -->
          <div :class="['source', busy ? 'source-locked' : '']">
            <textarea
              v-model="text"
              class="text-area"
              placeholder="在这里输入或粘贴需要自动输入的文字..."
              :readonly="busy"
            ></textarea>
            <span v-if="busy" class="lock-tag">LOCKED · {{ status === 'PAUSED' ? '暂停中' : status === 'COUNTDOWN' ? '倒计时' : '运行中' }}</span>
          </div>

          <label class="check"><input type="checkbox" v-model="cleanHidden" :disabled="busy" /> 输入前清理隐形字符</label>
          <div v-if="inspection?.total" class="notice">
            将清理 {{ inspection.total }} 处不可见字符或换行格式：<code>{{ inspection.lines.join('；') }}</code>
          </div>

          <div class="stats-grid">
            <div class="stat-card">
              <div class="stat-label">字符 <i>CHARS</i></div>
              <div class="stat-value">{{ stats.chars }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">行数 <i>LINES</i></div>
              <div class="stat-value">{{ stats.lines }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">Tab <i>TABS</i></div>
              <div class="stat-value">{{ stats.tabs }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">预计耗时{{ runInfo?.ime && (Number(runInfo.ime.hkl) >>> 0) !== 0x04090409 ? '（近似）' : '' }} <i>ETA</i></div>
              <div class="stat-value stat-eta">{{ stats.estimateMs > 0 ? fmtDuration(stats.estimateMs) : '计算中…' }}</div>
            </div>
          </div>

          <!-- What the engine actually decided, once it can see the target -->
          <div v-if="runInfo" :class="['run-card', runInfo.inject && runInfo.inject.downgraded ? 'run-warn' : '']">
            <div class="run-line">
              <span class="run-key">WINDOW 当前窗口</span>
              <span :class="['run-val', runInfo.currentWindowTitle && runInfo.currentWindowTitle !== runInfo.targetTitle ? 'warn' : '']">{{ runInfo.currentWindowTitle || runInfo.targetTitle || '(无标题)' }}</span>
            </div>
            <div class="run-line" v-if="runInfo.currentWindowTitle && runInfo.currentWindowTitle !== runInfo.targetTitle">
              <span class="run-key">LOCK 锁定目标</span>
              <span class="run-val">{{ runInfo.targetTitle || '(无标题)' }} · 切回后自动继续</span>
            </div>
            <div class="run-line">
              <span class="run-key">INJECT 注入方式</span>
              <span class="run-val">
                {{ runInfo.inject && runInfo.inject.mode === 'scancode' ? '真实按键（扫描码）' : 'Unicode 注入' }}
                <template v-if="runInfo.inject && runInfo.inject.counts">
                  · 扫描码 {{ runInfo.inject.counts.scancodeable }} / Unicode {{ runInfo.inject.counts.unicodeOnly }}
                </template>
              </span>
            </div>
            <div class="run-line" v-if="runInfo.ime">
              <span class="run-key">IME 目标输入法</span>
              <span class="run-val">
                <template v-if="runInfo.ime.open === null">读不到输入法状态 · 按当前注入模式保护</template>
                <template v-else-if="runInfo.ime.open === 0">英文模式 · 英文走真实按键</template>
                <template v-else-if="runInfo.ime.open === 1">输入法已开启 · 恢复前检查转换模式，必要时保持暂停</template>
                <template v-else>读不到输入法状态 · CJK 布局按中文状态保护</template>
              </span>
            </div>
            <div class="run-line" v-if="runInfo.typist">
              <span class="run-key">TYPIST 本轮打字员</span>
              <span class="run-val">{{ runInfo.typist.name }} · 本轮错误率 {{ ((runInfo.typist.effectiveTypoRate ?? runInfo.typist.typoRate) * 100).toFixed(1) }}%</span>
            </div>
            <div class="run-reason" v-if="runInfo.inject && runInfo.inject.reason">{{ runInfo.inject.reason }}</div>
          </div>

          <div v-if="status === 'ERROR'" class="err-card">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M8 1.8 15 14H1z"/><path d="M8 6.2v3.6M8 11.6v.4"/></svg>
            <div><b>STOPPED</b>{{ errorMsg }}</div>
          </div>

          <div class="preview-card">
            <div class="preview-header">
              <span class="preview-title">FEED 输入预览</span>
              <span class="preview-pos">第 {{ currentLine }} 行 · 已输入 {{ typedChars }} 字符</span>
            </div>
            <div class="preview-content">
              <span class="preview-done">{{ recentTyped }}</span><span class="caret" aria-hidden="true"></span><span class="preview-next">{{ nextPreview }}</span>
            </div>
          </div>
        </section>

        <!-- Right sidebar: what people change every run first, the rest folded away -->
        <aside class="sidebar">
          <div class="panel panel-primary">
            <div class="panel-title">
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><rect x="1" y="3.5" width="12" height="7" rx="1"/><path d="M3.5 6h1M6.5 6h1M9.5 6h1M4 8.2h6"/></svg>
              <span class="zh">输入节奏</span><span class="en">MODE</span>
            </div>
            <div class="seg">
              <button
                v-for="m in MODES"
                :key="m.id"
                :class="['seg-btn', mode === m.id ? 'seg-active' : '']"
                :aria-pressed="mode === m.id"
                @click="mode = m.id"
                :disabled="busy"
              >
                <b>{{ m.title }}</b>
                <span>{{ m.desc }}</span>
              </button>
            </div>
            <p v-if="inject === 'auto'" class="panel-note warn-note">
              <strong>开始前把目标窗口的输入法切到英文。</strong>
              文本含英文而目标仍是中文状态时，会在第一个按键前停止。
            </p>
            <p v-else class="panel-note">
              兼容模式不要求切换英文输入法；英文也会逐字走 Unicode，普通文本框最稳。
            </p>
          </div>

          <div class="panel panel-primary">
            <div class="panel-title">
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><circle cx="7" cy="7.5" r="5.5"/><path d="M7 7.5 9.5 5M7 1V2"/></svg>
              <span class="zh">速度</span><span class="en">INTERVAL</span>
            </div>
            <div class="speed-head">
              <label class="speed-big">
                <input type="number" v-model.number="delay" :min="speedFloor" max="5000" class="big-input" :disabled="busy" aria-label="平均运动间隔（毫秒/字）" />
                <small>MS/字</small>
              </label>
              <div class="speed-group" v-if="mode === 'natural'">{{ autoTypistGroup }}</div>
            </div>
            <input type="range" :min="speedFloor" max="1000" v-model.number="delay" class="slider" :style="{ '--fill': sliderFill }" :disabled="busy" aria-label="平均运动间隔滑块" />
            <div class="preset-row">
              <button class="preset-btn" @click="delay = 300" :disabled="busy">慢 300ms</button>
              <button class="preset-btn" @click="delay = 220" :disabled="busy">中 220ms</button>
              <button class="preset-btn" @click="delay = speedFloor" :disabled="busy">快 {{ speedFloor }}ms</button>
            </div>
            <p v-if="mode !== 'stable'" class="panel-note">
              平均运动间隔最低 {{ naturalMinDelay }}ms/字；每轮按速度连续生成打字员。
              更快请用「快速直输」。
            </p>

            <div class="duration-box">
              <div class="speed-row">
                <span class="speed-label">目标总时长（分钟）</span>
                <input
                  type="number" v-model.number="targetMinutes" min="0" step="0.5"
                  class="num-input" :disabled="busy" placeholder="不限"
                />
              </div>
              <button
                class="btn-line"
                :disabled="busy || !stats.chars || !(targetMinutes > 0) || solving"
                @click="applyTargetDuration"
              >{{ solving ? '规划中…' : '按这个时长自动定速度' }}</button>
              <p class="duration-hint" v-if="durationHint">{{ durationHint }}</p>
            </div>
          </div>

          <details class="panel panel-fold">
            <summary class="panel-title">
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M2 7h3l1.5-3 2 6L10 7h2"/></svg>
              <span class="zh">注入方式</span>
              <span class="fold-value">{{ inject === 'auto' ? '标准' : '兼容' }}</span>
              <svg class="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="m4.5 3 3 3-3 3"/></svg>
            </summary>
            <div class="fold-body">
              <div class="seg seg-stack">
                <button
                  v-for="m in INJECT_MODES"
                  :key="m.id"
                  :class="['seg-btn', inject === m.id ? 'seg-active' : '']"
                  :aria-pressed="inject === m.id"
                  @click="inject = m.id"
                  :disabled="busy"
                >
                  <b>{{ m.title }}</b>
                  <span>{{ m.desc }}</span>
                </button>
              </div>
            </div>
          </details>

          <details class="panel panel-fold">
            <summary class="panel-title">
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><circle cx="7" cy="4.5" r="2.5"/><path d="M2 12.5c.8-2.5 2.7-3.5 5-3.5s4.2 1 5 3.5"/></svg>
              <span class="zh">模型设置</span>
              <span class="fold-value">{{ mode === 'stable' ? '不启用' : '自适应' }}</span>
              <svg class="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="m4.5 3 3 3-3 3"/></svg>
            </summary>
            <div class="fold-body">
              <div v-if="mode === 'natural'" class="speed-row">
                <span class="speed-label">手动错误率（%）</span>
                <input type="number" v-model.number="errorPercent" min="0" :max="MAX_ERROR_PERCENT" step="0.5"
                  class="num-input" :disabled="busy" placeholder="自动" />
              </div>
              <p class="panel-note" v-if="mode === 'natural'">
                手动错误率最高 {{ MAX_ERROR_PERCENT }}%，超出会自动限制；留空跟随自适应模型。
              </p>
            </div>
          </details>

          <details class="panel panel-fold">
            <summary class="panel-title">
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M7 1.5 12 3.5v3.8c0 2.6-2 4.5-5 5.2-3-.7-5-2.6-5-5.2V3.5z"/></svg>
              <span class="zh">启动与安全</span>
              <span class="fold-value">倒计时 {{ countdownSecs }}s</span>
              <svg class="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="m4.5 3 3 3-3 3"/></svg>
            </summary>
            <div class="fold-body">
              <div class="speed-row">
                <span class="speed-label">倒计时秒数</span>
                <input type="number" v-model.number="countdownSecs" min="1" max="60" class="num-input" />
              </div>
              <label class="check">
                <input type="checkbox" v-model="hideWhileTyping" :disabled="busy" />
                打字时隐藏窗口到托盘
              </label>
              <p class="panel-note">默认保持软件可见；开始后切到目标输入框。未识别到目标时不会发送按键，并会在这里提示。</p>
              <div class="guard-list">
                <div>每个字符校验目标窗口</div>
                <div>按住 Ctrl / Alt / Win、大写锁定或 Shift 时自动暂停</div>
                <div>ESC 停止 · F8 暂停 / 继续</div>
                <div>注入被拦截立即停止，不会漏字</div>
              </div>
            </div>
          </details>
        </aside>
      </main>

      <footer class="app-footer">
        <div class="progress-track">
          <div class="progress-fill" :style="{ width: stats.progress + '%' }"></div>
        </div>
        <div class="footer-body">
          <div class="footer-info">
            <div class="footer-line">
              <span v-if="pauseChip" class="pause-chip" :title="pauseChip.zh">{{ pauseChip.code }} · {{ pauseChip.zh }}</span>
              <span class="footer-status">{{ footerStatus }}</span>
            </div>
            <div class="footer-hint">
              ESC 停止并重置 · F8 暂停 / 继续 · ▾ 收进托盘 · ✕ 退出
            </div>
          </div>
          <div class="action-row">
            <template v-if="['READY', 'STOPPED', 'DONE', 'ERROR'].includes(status)">
              <button class="act act-go" @click="handleStart">
                <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="M4 2.5v9l7.5-4.5z"/></svg>开始输入
              </button>
            </template>
            <template v-if="status === 'COUNTDOWN'">
              <button class="act act-halt" @click="handleCancelCountdown">取消</button>
            </template>
            <template v-if="status === 'TYPING'">
              <button class="act act-hold" @click="handlePause">
                <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.5" width="2.5" height="9" rx=".5"/><rect x="8" y="2.5" width="2.5" height="9" rx=".5"/></svg>暂停
              </button>
              <button class="act act-halt" @click="handleStop">
                <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1"/></svg>停止
              </button>
            </template>
            <template v-if="status === 'PAUSED'">
              <button class="act act-go" @click="handleResume">
                <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="M4 2.5v9l7.5-4.5z"/></svg>继续
              </button>
              <button class="act act-halt" @click="handleStop">
                <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1"/></svg>停止
              </button>
            </template>
          </div>
        </div>
      </footer>
    </div>

    <Transition name="overlay">
      <div v-if="showOverlay" class="overlay" @click.self="handleCancelCountdown">
        <div class="overlay-card">
          <div class="ring">
            <svg viewBox="0 0 168 168" aria-hidden="true">
              <circle cx="84" cy="84" r="78" class="ring-track" />
              <circle cx="84" cy="84" r="78" class="ring-arc" :stroke-dasharray="RING_LENGTH" :stroke-dashoffset="countdownArc" />
            </svg>
            <span class="cd-num">{{ countdownRemaining }}</span>
          </div>
          <div class="cd-title">请切换到目标输入框</div>
          <div class="cd-sub">ESC 取消（在任何窗口按都有效）· 最后一秒即将开始输入</div>
          <button class="act act-halt" @click="handleCancelCountdown">取消倒计时</button>
        </div>
      </div>
    </Transition>

    <input ref="fileInput" type="file" accept=".txt" style="display:none" @change="onFileChange" />
  </div>
</template>

<style scoped>
/* ── Design tokens ────────────────────────────────
   Dark HUD: blue-biased near-black, one glow colour (the project accent
   #00c9a7), state colours for the run, data set in a monospace readout face.
   Every colour below this block comes from these variables. */
#root {
  --void: #0a0e14;
  --bar: #070a0e;
  --panel: #0f151d;
  --panel-hi: #141c26;
  --well: #080c11;
  --line: #1d2834;
  --line-hi: #2a3a4a;
  --line-hover: #3a4f63;
  --ink: #e6edf3;
  --ink-2: #93a1ae;
  --ink-3: #6b7a88;
  --signal: #00c9a7;
  --signal-hi: #19dcbb;
  --signal-ink: #04110e;
  --signal-dim: rgba(0, 201, 167, 0.14);
  --signal-edge: rgba(0, 201, 167, 0.32);
  --grid: rgba(0, 201, 167, 0.035);
  --halo: #0f1a24;
  --count: #4cc9ff;
  --pause: #f5b74a;
  --pause-ink: #f3d39a;
  --done: #7ee787;
  --fault: #ff6b78;
  --fault-ink: #ffc2c8;
  --danger-bg: #c42b1c;
  --white: #ffffff;
  --scrim: rgba(4, 7, 10, 0.92);

  --ui: 'Microsoft YaHei UI', 'Segoe UI', 'PingFang SC', system-ui, sans-serif;
  --mono: 'Cascadia Mono', 'Cascadia Code', Consolas, 'SFMono-Regular', Menlo, monospace;

  --fs-cap: 11px;
  --fs-body: 12px;
  --fs-ui: 13px;
  --fs-head: 17px;
  --fs-num: 20px;
  --fs-big: 26px;

  --sp-1: 4px;
  --sp-2: 6px;
  --sp-3: 10px;
  --sp-4: 14px;
  --sp-5: 20px;

  --r: 6px;
  --r-sm: 4px;
  --glow: 0 0 0 1px rgba(0, 201, 167, 0.35), 0 0 18px rgba(0, 201, 167, 0.18);
  --glow-soft: 0 0 8px;

  --tone: var(--ink-3);
}
#root[data-tone="count"] { --tone: var(--count); }
#root[data-tone="run"]   { --tone: var(--signal); }
#root[data-tone="pause"] { --tone: var(--pause); }
#root[data-tone="done"]  { --tone: var(--done); }
#root[data-tone="fault"] { --tone: var(--fault); }

/* ── Root ─────────────────────────────────────── */
#root {
  display: flex;
  flex-direction: column;
  height: 100vh;
  color: var(--ink);
  font: var(--fs-ui)/1.5 var(--ui);
  overflow: hidden;
  background:
    linear-gradient(var(--grid) 1px, transparent 1px) 0 0 / 24px 24px,
    linear-gradient(90deg, var(--grid) 1px, transparent 1px) 0 0 / 24px 24px,
    radial-gradient(1200px 500px at 70% -10%, var(--halo) 0%, transparent 60%),
    var(--void);
}
button, input, select, textarea { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--signal); outline-offset: 2px; }

/* ── Title bar ────────────────────────────────── */
.titlebar {
  display: flex;
  align-items: center;
  height: 30px;
  background: var(--bar);
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.titlebar-drag {
  flex: 1;
  height: 100%;
  display: flex;
  align-items: center;
  padding-left: 12px;
  -webkit-app-region: drag;
}
.titlebar-id { font: 600 10px/1 var(--mono); letter-spacing: 0.18em; color: var(--ink-3); }
.titlebar-id b { color: var(--signal); font-weight: 600; }
.titlebar-btns { display: flex; -webkit-app-region: no-drag; }
.tb-btn {
  width: 44px;
  height: 30px;
  border: none;
  background: transparent;
  color: var(--ink-2);
  font-size: var(--fs-body);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.tb-btn:hover { background: var(--panel-hi); color: var(--ink); }
.tb-close:hover { background: var(--danger-bg); color: var(--white); }

/* ── Shell & header ───────────────────────────── */
.shell { flex: 1; display: flex; flex-direction: column; min-height: 0; }

.app-header {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  padding: 12px var(--sp-5) 10px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.logo-icon {
  position: relative;
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
  font: 700 18px/1 var(--ui);
  color: var(--signal);
  border: 1px solid rgba(0, 201, 167, 0.5);
  border-radius: var(--r-sm);
  background: var(--signal-dim);
  box-shadow: inset 0 0 14px rgba(0, 201, 167, 0.2);
}
.logo-icon::after { content: ''; position: absolute; inset: 3px; border: 1px dashed rgba(0, 201, 167, 0.25); border-radius: 2px; }
.brand { min-width: 0; }
h1 { margin: 0; font-size: var(--fs-head); font-weight: 600; letter-spacing: 0.02em; }
.ver { font: 600 var(--fs-cap)/1 var(--mono); color: var(--signal); margin-left: var(--sp-2); letter-spacing: 0.08em; }
.sub { margin: 3px 0 0; font: 500 10px/1 var(--mono); letter-spacing: 0.16em; color: var(--ink-3); }

.readouts { margin-left: auto; display: flex; align-items: center; gap: var(--sp-5); min-width: 0; }
.readout { display: grid; gap: 3px; text-align: right; min-width: 0; }
.readout span { font: 600 10px/1 var(--mono); letter-spacing: 0.16em; color: var(--ink-3); }
.readout b { font: 500 var(--fs-body)/1.2 var(--ui); color: var(--ink-2); max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.badge {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  padding: 6px 12px 6px 10px;
  border: 1px solid color-mix(in srgb, var(--tone) 55%, transparent);
  background: color-mix(in srgb, var(--tone) 10%, transparent);
  border-radius: var(--r-sm);
  color: var(--tone);
  white-space: nowrap;
  transition: color 0.2s, border-color 0.2s, background 0.2s;
}
.badge-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tone); box-shadow: var(--glow-soft) var(--tone); }
.badge-en { font: 600 var(--fs-cap)/1 var(--mono); letter-spacing: 0.12em; }
.badge-zh { font-size: var(--fs-body); color: var(--ink); }

/* ── Main split ───────────────────────────────── */
.app-main { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 300px; }

.text-section {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  padding: var(--sp-4) var(--sp-4) var(--sp-4) var(--sp-5);
  overflow-y: auto;
}
/* In the minimum window the run and error cards can outgrow the column; it
   scrolls rather than pushing the feed out of reach. */
.text-section::-webkit-scrollbar { width: 4px; }
.text-section::-webkit-scrollbar-thumb { background: var(--line-hi); border-radius: 2px; }
.section-header { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-3); }
.section-title { display: flex; align-items: baseline; gap: 8px; }
.section-title .en { font: 600 10px/1 var(--mono); letter-spacing: 0.18em; color: var(--signal); }
.section-title .zh { font-size: var(--fs-ui); font-weight: 600; }
.btn-row { display: flex; gap: var(--sp-2); }

.btn-outline {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  height: 28px;
  padding: 0 var(--sp-3);
  background: var(--panel);
  border: 1px solid var(--line-hi);
  border-radius: var(--r-sm);
  color: var(--ink-2);
  font-size: var(--fs-body);
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s;
}
.btn-outline:hover:not(:disabled) { color: var(--ink); border-color: var(--line-hover); }
.btn-outline:disabled { opacity: 0.45; cursor: default; }
.icon { width: 13px; height: 13px; flex-shrink: 0; }

/* text well */
.source {
  position: relative;
  flex: 1;
  min-height: 90px;
  display: flex;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--well);
  transition: border-color 0.2s;
}
.source:focus-within { border-color: var(--signal-edge); }
.source-locked { border-color: color-mix(in srgb, var(--tone) 35%, var(--line)); }
.text-area {
  flex: 1;
  width: 100%;
  padding: var(--sp-3) 12px;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--ink);
  font: var(--fs-ui)/1.7 var(--ui);
  user-select: text;
}
.text-area::placeholder { color: var(--ink-3); }
.text-area::-webkit-scrollbar { width: 6px; }
.text-area::-webkit-scrollbar-thumb { background: var(--line-hi); border-radius: 3px; }
.lock-tag {
  position: absolute;
  top: 8px;
  right: 10px;
  padding: 3px 6px;
  font: 600 10px/1 var(--mono);
  letter-spacing: 0.12em;
  color: var(--tone);
  border: 1px solid currentColor;
  border-radius: 3px;
  background: var(--void);
  pointer-events: none;
}

.check { display: inline-flex; align-items: center; gap: 8px; color: var(--ink-2); font-size: var(--fs-body); cursor: pointer; }
.check input {
  appearance: none;
  width: 14px;
  height: 14px;
  margin: 0;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border: 1px solid var(--line-hi);
  border-radius: 3px;
  background: var(--panel);
  cursor: pointer;
}
.check input:checked { background: var(--signal); border-color: var(--signal); }
.check input:checked::after {
  content: '';
  width: 7px;
  height: 4px;
  border: 2px solid var(--signal-ink);
  border-top: 0;
  border-right: 0;
  transform: rotate(-45deg) translate(1px, -1px);
}
.check input:disabled { opacity: 0.5; cursor: default; }

.notice {
  padding: 7px var(--sp-3);
  border: 1px solid rgba(245, 183, 74, 0.4);
  border-radius: var(--r-sm);
  background: rgba(245, 183, 74, 0.07);
  color: var(--pause-ink);
  font-size: var(--fs-body);
  line-height: 1.5;
}
.notice code { font: var(--fs-cap) var(--mono); color: var(--pause); }

/* stats */
.stats-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--panel);
  flex-shrink: 0;
}
.stat-card { padding: 8px 12px; display: grid; gap: var(--sp-1); min-width: 0; }
.stat-card + .stat-card { border-left: 1px solid var(--line); }
.stat-label { display: flex; gap: var(--sp-2); align-items: baseline; font-size: var(--fs-cap); color: var(--ink-2); }
.stat-label i { font: normal 600 10px/1 var(--mono); letter-spacing: 0.14em; color: var(--ink-3); }
.stat-value {
  font: 500 var(--fs-num)/1.15 var(--mono);
  font-variant-numeric: tabular-nums;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.stat-eta { font: 600 16px/1.45 var(--ui); font-variant-numeric: tabular-nums; }

/* run info */
.run-card {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--panel);
  flex-shrink: 0;
}
.run-warn { border-color: rgba(245, 183, 74, 0.45); }
.run-line { display: grid; gap: 2px; padding: 6px 12px; min-width: 0; border-top: 1px solid var(--line); }
.run-line:nth-child(-n+2) { border-top: none; }
.run-line:nth-child(odd) { border-right: 1px solid var(--line); }
.run-key { font: 600 10px/1.3 var(--mono); letter-spacing: 0.12em; color: var(--ink-3); }
.run-val { font-size: var(--fs-body); color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.run-val.warn { color: var(--pause); }
.run-reason { grid-column: 1 / -1; padding: 6px 12px; border-top: 1px solid var(--line); font-size: var(--fs-cap); color: var(--ink-2); line-height: 1.5; }

.err-card {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: var(--sp-3);
  padding: var(--sp-3) 12px;
  border: 1px solid rgba(255, 107, 120, 0.45);
  border-radius: var(--r);
  background: rgba(255, 107, 120, 0.08);
  color: var(--fault-ink);
  font-size: var(--fs-body);
  line-height: 1.55;
  flex-shrink: 0;
  user-select: text;
}
.err-card svg { width: 16px; height: 16px; color: var(--fault); margin-top: 2px; }
.err-card b { display: block; font: 600 10px/1.5 var(--mono); letter-spacing: 0.14em; color: var(--fault); }

/* feed */
.preview-card {
  display: grid;
  gap: var(--sp-2);
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--well);
  flex-shrink: 0;
}
.preview-header { display: flex; justify-content: space-between; gap: var(--sp-3); }
.preview-title { font: 600 10px/1.4 var(--mono); letter-spacing: 0.16em; color: var(--ink-3); }
.preview-pos { font-size: var(--fs-cap); line-height: 1.4; font-variant-numeric: tabular-nums; color: var(--ink-2); white-space: nowrap; }
.preview-content { font: var(--fs-ui)/1.5 var(--ui); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.preview-done { color: var(--ink-3); }
.preview-next { color: var(--ink); }
.caret {
  display: inline-block;
  width: 8px;
  height: 15px;
  margin: 0 2px;
  vertical-align: -2px;
  background: var(--tone);
  box-shadow: var(--glow-soft) var(--tone);
}
#root[data-tone="run"] .caret { animation: caret-blink 1s steps(1) infinite; }
@keyframes caret-blink { 50% { opacity: 0; } }

/* ── Sidebar ──────────────────────────────────── */
.sidebar {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  padding: 12px var(--sp-4);
  border-left: 1px solid var(--line);
  background: rgba(10, 14, 20, 0.72);
  overflow-y: auto;
}
.sidebar::-webkit-scrollbar { width: 4px; }
.sidebar::-webkit-scrollbar-thumb { background: var(--line-hi); border-radius: 2px; }

.panel {
  position: relative;
  display: grid;
  gap: 9px;
  padding: var(--sp-3) 12px;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--panel);
  flex-shrink: 0;
}
.panel-primary { border-color: rgba(0, 201, 167, 0.28); }
.panel-primary::before,
.panel-primary::after {
  content: '';
  position: absolute;
  width: 8px;
  height: 8px;
  border-color: var(--signal);
  border-style: solid;
  pointer-events: none;
}
.panel-primary::before { top: -1px; left: -1px; border-width: 1px 0 0 1px; border-top-left-radius: var(--r); }
.panel-primary::after { bottom: -1px; right: -1px; border-width: 0 1px 1px 0; border-bottom-right-radius: var(--r); }

.panel-title { display: flex; align-items: center; gap: 8px; }
.panel-title > svg { width: 14px; height: 14px; color: var(--signal); flex-shrink: 0; }
.panel-title .zh { font-size: 12.5px; font-weight: 600; }
.panel-title .en { margin-left: auto; font: 600 10px/1 var(--mono); letter-spacing: 0.16em; color: var(--ink-3); }

.panel-note { margin: 0; font-size: var(--fs-cap); color: var(--ink-2); line-height: 1.55; }
.warn-note { color: var(--pause-ink); }
.warn-note strong { color: var(--pause); font-weight: 600; }

/* segmented choices */
.seg { display: grid; grid-template-columns: 1fr 1fr; border: 1px solid var(--line-hi); border-radius: 5px; overflow: hidden; }
.seg-stack { grid-template-columns: 1fr; }
.seg-btn {
  display: grid;
  gap: 2px;
  align-content: start;
  padding: 7px 8px;
  border: none;
  background: transparent;
  color: var(--ink-2);
  text-align: left;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.seg-btn + .seg-btn { border-left: 1px solid var(--line-hi); }
.seg-stack .seg-btn + .seg-btn { border-left: none; border-top: 1px solid var(--line-hi); }
.seg-btn b { font-size: 12.5px; font-weight: 600; }
.seg-btn span { font-size: var(--fs-cap); color: var(--ink-3); line-height: 1.4; }
.seg-btn:hover:not(:disabled) { background: var(--panel-hi); color: var(--ink); }
.seg-active { background: var(--signal-dim); color: var(--ink); box-shadow: inset 0 -2px 0 var(--signal); }
.seg-active b { color: var(--signal); }
.seg-active:hover:not(:disabled) { background: var(--signal-dim); }
.seg-btn:disabled { cursor: default; }
.seg-btn:disabled:not(.seg-active) { opacity: 0.5; }

/* speed */
.speed-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 8px; }
.speed-big { display: flex; align-items: baseline; gap: 5px; }
.big-input {
  width: 92px;
  padding: 0;
  border: none;
  border-bottom: 1px dashed var(--line-hi);
  background: transparent;
  color: var(--ink);
  font: 500 var(--fs-big)/1.1 var(--mono);
  font-variant-numeric: tabular-nums;
  outline: none;
}
.big-input:focus { border-bottom-color: var(--signal); }
.big-input:disabled { color: var(--ink-2); }
.big-input { appearance: textfield; }
.big-input::-webkit-inner-spin-button,
.big-input::-webkit-outer-spin-button { appearance: none; margin: 0; }
.speed-big small { font: 600 10px/1 var(--mono); letter-spacing: 0.08em; color: var(--ink-3); white-space: nowrap; }
.speed-group { font-size: var(--fs-cap); color: var(--ink-2); text-align: right; line-height: 1.4; max-width: 140px; }

.slider { appearance: none; width: 100%; height: 18px; margin: 0; background: transparent; cursor: pointer; }
.slider::-webkit-slider-runnable-track {
  height: 3px;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--signal) var(--fill, 0%), var(--line-hi) var(--fill, 0%));
}
.slider::-webkit-slider-thumb {
  appearance: none;
  width: 12px;
  height: 12px;
  margin-top: -4.5px;
  border: 2px solid var(--signal);
  border-radius: 2px;
  background: var(--void);
  box-shadow: 0 0 8px rgba(0, 201, 167, 0.5);
}
.slider:disabled { cursor: default; opacity: 0.5; }

.preset-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; }
.preset-btn {
  padding: 5px 0;
  border: 1px solid var(--line-hi);
  border-radius: var(--r-sm);
  background: var(--panel-hi);
  color: var(--ink-2);
  font: var(--fs-cap) var(--mono);
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s;
}
.preset-btn:hover:not(:disabled) { color: var(--ink); border-color: var(--line-hover); }
.preset-btn:disabled { opacity: 0.45; cursor: default; }

.speed-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.speed-label { font-size: var(--fs-body); color: var(--ink-2); }
.num-input,
.model-select {
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--line-hi);
  border-radius: var(--r-sm);
  background: var(--well);
  color: var(--ink);
  outline: none;
  transition: border-color 0.15s;
}
.num-input { width: 80px; font: var(--fs-body) var(--mono); text-align: right; }
.model-select { width: 150px; font-size: var(--fs-body); cursor: pointer; }
.model-select option { background: var(--panel); color: var(--ink); }
.num-input:focus,
.model-select:focus { border-color: var(--signal); }
.num-input:disabled,
.model-select:disabled { opacity: 0.5; cursor: default; }
.num-input::placeholder { color: var(--ink-3); }

.duration-box { display: grid; gap: 8px; padding-top: 9px; border-top: 1px dashed var(--line); }
.btn-line {
  height: 28px;
  border: 1px solid rgba(0, 201, 167, 0.45);
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--signal);
  font-size: var(--fs-body);
  cursor: pointer;
  transition: background 0.15s;
}
.btn-line:hover:not(:disabled) { background: var(--signal-dim); }
.btn-line:disabled { opacity: 0.45; cursor: default; }
.duration-hint { margin: 0; font-size: var(--fs-cap); line-height: 1.55; font-variant-numeric: tabular-nums; color: var(--ink-2); }

/* folded panels */
.panel-fold { padding: 0; gap: 0; }
.panel-fold summary { list-style: none; padding: 9px 12px; cursor: pointer; user-select: none; }
.panel-fold summary::-webkit-details-marker { display: none; }
.panel-fold summary:hover .zh { color: var(--ink); }
.fold-value {
  margin-left: auto;
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-cap);
  line-height: 1;
  color: var(--ink-2);
}
.chev { width: 12px; height: 12px; color: var(--ink-3); flex-shrink: 0; transition: transform 0.15s; }
.panel-fold[open] .chev { transform: rotate(90deg); }
.fold-body { display: grid; gap: 9px; padding: 0 12px var(--sp-3); }

.guard-list { display: grid; gap: 5px; font-size: var(--fs-cap); color: var(--ink-2); }
.guard-list div { display: flex; align-items: center; gap: 8px; }
.guard-list div::before {
  content: '';
  width: 5px;
  height: 5px;
  flex-shrink: 0;
  border-radius: 1px;
  background: var(--signal);
  box-shadow: 0 0 6px var(--signal);
}

/* ── Footer ───────────────────────────────────── */
.app-footer { flex-shrink: 0; border-top: 1px solid var(--line); background: rgba(5, 8, 11, 0.78); }
.progress-track { position: relative; height: 3px; background: var(--line); overflow: hidden; }
.progress-fill {
  position: absolute;
  inset: 0 auto 0 0;
  background: var(--tone);
  box-shadow: 0 0 10px var(--tone);
  transition: width 0.25s ease, background 0.2s;
}
#root[data-tone="run"] .progress-fill::after {
  content: '';
  position: absolute;
  inset: 0;
  width: 60px;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.55), transparent);
  animation: progress-sweep 1.6s linear infinite;
}
@keyframes progress-sweep { from { transform: translateX(-60px); } to { transform: translateX(1100px); } }

.footer-body { display: flex; align-items: center; gap: var(--sp-4); padding: var(--sp-3) var(--sp-5); }
.footer-info { flex: 1; min-width: 0; display: grid; gap: var(--sp-1); }
.footer-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pause-chip {
  flex-shrink: 0;
  padding: 3px 6px;
  border: 1px solid color-mix(in srgb, var(--tone) 55%, transparent);
  border-radius: 3px;
  background: color-mix(in srgb, var(--tone) 10%, transparent);
  color: var(--tone);
  font: 600 10px/1 var(--mono);
  letter-spacing: 0.1em;
  white-space: nowrap;
}
.footer-status { font-size: 12.5px; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.footer-hint { font-size: var(--fs-cap); line-height: 1.3; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.action-row { display: flex; gap: 8px; flex-shrink: 0; }
.act {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 36px;
  min-width: 108px;
  padding: 0 var(--sp-4);
  border: 1px solid;
  border-radius: 5px;
  font-size: var(--fs-ui);
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, box-shadow 0.15s;
}
.act svg { width: 13px; height: 13px; }
.act-go { background: var(--signal); border-color: var(--signal); color: var(--signal-ink); box-shadow: var(--glow); }
.act-go:hover { background: var(--signal-hi); }
.act-hold { background: rgba(245, 183, 74, 0.1); border-color: rgba(245, 183, 74, 0.6); color: var(--pause); }
.act-hold:hover { background: rgba(245, 183, 74, 0.18); }
.act-halt { background: transparent; border-color: rgba(255, 107, 120, 0.55); color: var(--fault); }
.act-halt:hover { background: rgba(255, 107, 120, 0.1); }

/* ── Countdown overlay ────────────────────────── */
.overlay { position: fixed; inset: 30px 0 0; z-index: 100; display: grid; place-items: center; background: var(--scrim); }
.overlay-card { display: grid; justify-items: center; gap: var(--sp-4); text-align: center; }
.ring { position: relative; width: 168px; height: 168px; display: grid; place-items: center; }
.ring svg { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); }
.ring-track { fill: none; stroke: var(--line); stroke-width: 3; }
.ring-arc { fill: none; stroke: var(--count); stroke-width: 3; stroke-linecap: round; transition: stroke-dashoffset 0.9s linear; }
.ring::after {
  content: '';
  position: absolute;
  inset: 14px;
  border-radius: 50%;
  border-top: 1px solid rgba(76, 201, 255, 0.7);
  animation: ring-spin 1.2s linear infinite;
}
@keyframes ring-spin { to { transform: rotate(360deg); } }
.cd-num { font: 300 72px/1 var(--mono); color: var(--count); text-shadow: 0 0 24px rgba(76, 201, 255, 0.55); }
.cd-title { font-size: 16px; font-weight: 600; }
.cd-sub { font-size: var(--fs-body); line-height: 1.5; color: var(--ink-2); }
.overlay-card .act { min-width: 140px; }

.overlay-enter-active, .overlay-leave-active { transition: opacity 0.2s; }
.overlay-enter-from, .overlay-leave-to { opacity: 0; }

/* ── Narrow window (minimum 860 × 620) ────────── */
@media (max-width: 1000px) {
  .app-main { grid-template-columns: 1fr 272px; }
  .readout-wide { display: none; }
  .readout b { max-width: 140px; }
  .speed-head { flex-direction: column; align-items: flex-start; gap: 4px; }
  .speed-group { text-align: left; max-width: none; }
  .act { min-width: 92px; padding: 0 12px; }
}
@media (max-height: 660px) {
  .app-header { padding-block: 8px 7px; }
  .logo-icon { width: 32px; height: 32px; font-size: 15px; }
  .text-section { gap: 8px; padding-block: 10px; }
  .stat-value { font-size: 17px; }
  .stat-eta { font-size: 14px; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
</style>
