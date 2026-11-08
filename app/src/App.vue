<script setup>
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'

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

// ── Personal model ──────────────────────────────────────────────────────────
//
// The engine keeps the measured profile on disk and answers with a summary;
// the renderer only remembers whether the user chose to type with it. It is
// sent as a flag, never as numbers, so the estimate and the run read the same
// stored profile.
const personal = ref(null)
const usePersonalModel = ref(false)
// Bumped after a training sitting is saved or the profile is cleared: the
// schedule changed even though no visible setting did.
const personalVersion = ref(0)
const hasPersonal = computed(() => !!personal.value?.hasProfile)
const personalActive = computed(() => mode.value === 'natural' && usePersonalModel.value && hasPersonal.value)
const myDelay = computed(() => personal.value?.stats?.recommendedDelay ?? null)

async function refreshPersonal() {
  try {
    const p = await window.autoTyper.modelPersonal()
    personal.value = p || null
  } catch {
    personal.value = null
  }
  if (!hasPersonal.value) usePersonalModel.value = false
}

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
  const from = typedChars.value + liveAhead.value
  return cps.slice(from, from + 40).join('')
    .replace(/\r/g, '').replace(/\n/g, '↵') || '暂无后续内容'
})

// The tail of what has already gone out, shown dimmed before the caret so the
// feed reads as a position in the text rather than a bare snippet.
const recentTyped = computed(() => {
  const cps = [...displayedText.value]
  return cps.slice(Math.max(0, typedChars.value - 14), typedChars.value).join('')
    .replace(/\r/g, '').replace(/\n/g, '↵')
})

// ── What the run is doing ───────────────────────────────────────────────────
//
// The worker says, key by key, whether the typist is typing, stopping to
// think, has slipped or is fixing it, and which keys of a mistake are on the
// screen beyond the committed count. Presentation only.
const liveActivity = ref(null)
const livePending = ref('')
// How many characters of the source the keys on screen stand for, so the
// preview carries on after them instead of showing "gox|fox".
const liveAhead = ref(0)
const pendingIsWrong = ref(false)
// The feed shows the phase of the last operation, including a correct prefix.
function showActivity(activity, pending, ahead) {
  livePending.value = pending || ''
  pendingIsWrong.value = ['slip', 'notice', 'fix'].includes(activity?.state)
  liveAhead.value = pending && Number.isInteger(ahead) && ahead > 0 ? ahead : 0
  liveActivity.value = activity || null
}
function clearActivity() {
  liveActivity.value = null
  livePending.value = ''
  pendingIsWrong.value = false
  liveAhead.value = 0
}

const PAUSE_WORDS = {
  reading: '读下一句',
  review: '回头看一眼刚写的',
  word: '长单词，先想想怎么拼',
  symbol: '找符号键',
  attention: '停下来想一下',
}
const SLIP_WORDS = {
  neighbor: (a) => a.wrong ? `手滑：想打 ${a.meant}，按成了 ${a.wrong}` : `手滑：按到了 ${a.meant} 旁边的键`,
  transpose: () => '两个字母打反了',
  double: (a) => `${a.meant} 多按了一下`,
  omission: () => '漏打了一个字母',
  insertion: () => '两个键一起按了下去',
  case: () => '大小写按错了',
  'shift-carry': () => 'Shift 松晚了，第二个字母也成了大写',
  multiword: () => '整个词打歪了',
  'space-before-punctuation': () => '标点前多按了一个空格',
  'wrong-homophone': () => '输入法选错了同音字',
}

// tone: 'run' typing, 'think' a stop, 'slip' a mistake on screen, 'fix' correcting.
const activityView = computed(() => {
  if (status.value === 'PAUSED') return { tone: 'hold', text: '已暂停' }
  if (status.value === 'DONE') return { tone: 'done', text: '这一段打完了' }
  if (status.value !== 'TYPING') return { tone: 'idle', text: busy.value ? '准备开始' : '开始后在这里看它怎么打' }
  const a = liveActivity.value
  const pace = personalActive.value ? '按你的节奏在打' : '按本轮打字员的节奏在打'
  if (!a || a.state === 'type') return { tone: 'run', text: pace }
  if (a.state === 'pause') {
    const words = PAUSE_WORDS[a.kind] || '停顿一下'
    return { tone: 'think', text: a.ms >= 1000 ? `${words} · ${(a.ms / 1000).toFixed(1)} 秒` : words }
  }
  if (a.state === 'restart' || (a.state === 'notice' && a.slip === 'restart')) return { tone: 'think', text: '犹豫了，删掉重打' }
  if (a.state === 'notice') return { tone: 'slip', text: '发现打错了' }
  if (a.state === 'fix') return { tone: 'fix', text: '退格改回来' }
  const words = SLIP_WORDS[a.slip]
  const wrong = a.wrong
  return { tone: 'slip', text: words ? words({ meant: shownChar(a.meant), wrong: wrong && shownChar(wrong) }) : '打错了一个字' }
})
watch(status, (now) => { if (now !== 'TYPING' && now !== 'PAUSED') clearActivity() })
const shownChar = (ch) => ch === ' ' ? '空格' : ch === '\n' ? '回车' : /^[a-z]$/.test(ch) ? ch.toUpperCase() : ch
const pendingShown = computed(() => livePending.value.replace(/\n/g, '↵'))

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
    usePersonalModel: personalActive.value,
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
    durationBounds.value = range ? { minMs: range.minMs, maxMs: range.maxMs, sampled: !!range.sampled } : null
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
    // "我的模型" is not monotonic in speed, so its extremes are only the ones tried.
    if (r.clamped === 'min' && r.sampled) return `试过的速度里最快要 ${fmtDuration(r.minMs)}（${r.delay}ms/字），没找到更快的`
    if (r.clamped === 'max' && r.sampled) return `试过的速度里最慢到 ${fmtDuration(r.maxMs)}（${r.delay}ms/字），没找到更慢的`
    if (r.clamped === 'min') return `最快也要 ${fmtDuration(r.minMs)}（间隔已压到 ${r.delay}ms/字），达不到这么快`
    if (r.clamped === 'max') return `最慢只到 ${fmtDuration(r.maxMs)}（间隔 ${r.delay}ms/字），拖不了这么久`
    if (r.clamped === 'gap') return `这次没找到误差 1% 内的速度，最接近的是 ${r.delay}ms/字 · 预计 ${fmtDuration(r.totalMs)}`
    return `已定为 ${r.delay}ms/字 · 预计 ${fmtDuration(r.totalMs)}`
  }
  if (durationBounds.value) {
    const current = previewEstimateMs.value ? `当前设置约 ${fmtDuration(previewEstimateMs.value)} · ` : ''
    const about = durationBounds.value.sampled ? '约' : ''
    return `${current}${stats.value.chars} 字可调范围${about} ${fmtDuration(durationBounds.value.minMs)}–${fmtDuration(durationBounds.value.maxMs)}`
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

// Switching to or from the personal model, or retraining it, changes the
// schedule the same way; kept apart so the list above stays the tested one.
watch([personalActive, personalVersion], () => {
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
    if (typeof s.usePersonalModel === 'boolean') usePersonalModel.value = s.usePersonalModel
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
      usePersonalModel: usePersonalModel.value,
    }))
  } catch { /* quota / private mode — not worth surfacing */ }
}

watch([mode, inject, delay, errorPercent, countdownSecs, targetMinutes, hideWhileTyping, cleanHidden, usePersonalModel],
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
  // The dialog sits on top of the main UI; a keyboard route around it must not
  // start a countdown behind it.
  if (trainingOpen.value) return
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
      usePersonalModel: personalActive.value,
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
  if (e.key === 'Escape' && trainingOpen.value) { e.preventDefault(); closeTraining(); return }
  if (e.key === 'Escape' && status.value === 'COUNTDOWN') handleCancelCountdown()
}

// ── Typing training ─────────────────────────────────────────────────────────
//
// The user types a fixed passage into this window's own text box. Only key
// classes and relative times go to the engine; the passage, what was typed and
// the physical key codes stay here. Anything that would put non-typing time or
// non-typed text into the sample — leaving the box, pasting, an IME
// composition — restarts the passage instead of being measured.

// Several short lines each, so line breaks are measured as well as commas and
// full stops. electron/typer/model/fit.js holds the same text to check the
// model against (test/personal-fidelity.js keeps the two identical).
const TRAINING_TEXTS = [
  'Morning light came through the kitchen window. The kettle hummed.\nI wrote a short list for the day: call the bakery,\nreturn two books, and water the plants.\nNone of it was urgent. Still, I liked having a list.\nCrossing things off felt good, so I started early.\nThe easiest job came first. It always does, somehow.\nBy noon, the list was short, and the tea was cold.',
  'The train was late again, but nobody seemed to mind.\nA boy beside me was folding paper birds, one after another.\nHe lined them up on his knee. There were nine, then ten.\nWhen the doors finally opened, he stood up slowly.\nHe left the whole flock on the seat. Nobody touched it.\nI hope the next passenger kept one, or maybe two.\nSmall things travel further than we think, I suppose.',
  'Learning to type well is mostly patience, not talent.\nLook at the screen, not your hands. Let small mistakes go.\nSpeed comes later, almost by accident, like a habit.\nIf a word trips you up, slow down for a moment.\nThen return to your normal pace, and keep going.\nRhythm matters more than force. Breathe, and relax.\nTomorrow, the same lines will feel lighter, I promise.',
  'We walked along the river until the path turned to gravel.\nThe water was low, clear, and surprisingly cold.\nDucks drifted past in a neat line. Nobody had arranged them.\nOn the way back, we stopped at a little cafe by the bridge.\nWe ordered soup, bread, and far too much tea, as usual.\nLater, the light faded. The hills turned blue, then grey.\nIt was a long walk, but nobody complained, not even once.',
]

// Keys that would move the caret or add text the passage does not have.
const TRAINING_BLOCKED_KEYS = new Set(['Tab', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])

const trainingOpen = ref(false)
// 'typing' → 'saving' → 'result'
const trainingPhase = ref('typing')
const trainingIndex = ref(0)
const trainingTyped = ref('')
const trainingNotice = ref('')
const trainingResult = ref(null)
const trainingInput = ref(null)
const trainingElapsed = ref(0)
const trainingBackspaces = ref(0)
const forgetArmed = ref(false)
// Plain arrays, never reactive: they go through IPC as they are.
let trainingEvents = []
let trainingKeysDown = new Map()
let trainingStart = null
let trainingTicker = null
// The box as the recorded keys explain it, and keys whose edit is still to come.
let trainingConfirmed = ''
let trainingPending = []
let forgetTimer = null
// Which sitting is on screen. A save that returns after the user has closed
// or restarted the dialog must not land on the sitting that replaced it.
let trainingSitting = 0

const trainingReference = computed(() => TRAINING_TEXTS[trainingIndex.value % TRAINING_TEXTS.length])

const trainingCorrect = computed(() => {
  const reference = trainingReference.value
  const typed = trainingTyped.value
  let n = 0
  while (n < typed.length && n < reference.length && typed[n] === reference[n]) n++
  return n
})

// One entry per reference character: done, wrong (typed but different) or
// still to come, plus where the caret sits.
const trainingMarks = computed(() => {
  const typed = trainingTyped.value
  return [...trainingReference.value].map((ch, i) => ({
    ch,
    state: i < trainingCorrect.value ? 'done' : i < typed.length ? 'wrong' : i === typed.length ? 'next' : 'todo',
  }))
})

const trainingLiveCpm = computed(() => {
  if (trainingElapsed.value < 3000 || !trainingCorrect.value) return null
  return Math.round(trainingCorrect.value / (trainingElapsed.value / 60000))
})

function trainingKeyClass(key) {
  if (key === 'Backspace') return 'Backspace'
  if (key === 'Enter') return '\n'
  if (key === ' ') return ' '
  if (key === ',' || key === ';') return ','
  if (key === '.' || key === '?' || key === '!') return '.'
  return key.length === 1 ? 'key' : null
}

function stopTrainingTicker() {
  clearInterval(trainingTicker)
  trainingTicker = null
}

function resetTraining(notice = '') {
  trainingSitting++
  stopTrainingTicker()
  trainingEvents = []
  trainingKeysDown = new Map()
  trainingStart = null
  trainingConfirmed = ''
  trainingPending = []
  trainingTyped.value = ''
  trainingElapsed.value = 0
  trainingBackspaces.value = 0
  trainingNotice.value = notice
  trainingResult.value = null
  trainingPhase.value = 'typing'
}

function focusTraining() {
  nextTick(() => trainingInput.value?.focus())
}

function openTraining() {
  if (busy.value) return
  // Start each sitting on a different passage, so repeated training does not
  // turn into memorising one paragraph.
  trainingIndex.value = (personal.value?.sessions || 0) % TRAINING_TEXTS.length
  resetTraining()
  trainingOpen.value = true
  focusTraining()
}

function nextTrainingPassage() {
  trainingIndex.value = (trainingIndex.value + 1) % TRAINING_TEXTS.length
  resetTraining()
  focusTraining()
}

function retryTrainingPassage() {
  resetTraining()
  focusTraining()
}

function closeTraining() {
  resetTraining()
  trainingOpen.value = false
}

function onTrainingKeydown(e) {
  if (trainingPhase.value !== 'typing') return
  // Escape is handled for the whole window in onKeydown.
  if (e.key === 'Escape') return
  if (e.isComposing || e.key === 'Process' || e.keyCode === 229) {
    e.preventDefault()
    resetTraining('检测到中文输入法正在组字，这一段已重来。请先切到英文输入法（Shift 或 Ctrl+Space）。')
    return
  }
  if (e.ctrlKey || e.altKey || e.metaKey || TRAINING_BLOCKED_KEYS.has(e.key)) { e.preventDefault(); return }
  const ch = trainingKeyClass(e.key)
  if (!ch) return
  // Auto-repeat edits the box without a new key press, so one held key would
  // delete or insert several characters while being measured once.
  if (e.repeat) { e.preventDefault(); return }
  // Nothing to delete: the box does not change, so nothing is recorded.
  if (ch === 'Backspace' && !trainingTyped.value) { e.preventDefault(); return }
  if (trainingStart === null) {
    trainingStart = e.timeStamp
    trainingTicker = setInterval(() => { trainingElapsed.value = performance.now() - trainingStart }, 250)
  }
  // `key` is the character produced, so the sitting can be replayed against
  // the passage to see which keys were missed. Only ever passage text.
  const key = ch === '\n' ? '\n' : e.key
  const event = { ch, key, down: Math.round((e.timeStamp - trainingStart) * 10) / 10 }
  trainingEvents.push(event)
  trainingPending.push(key)
  trainingKeysDown.set(e.code, event)
  if (ch === 'Backspace') trainingBackspaces.value++
}

function onTrainingKeyup(e) {
  const event = trainingKeysDown.get(e.code)
  if (!event || trainingStart === null) return
  trainingKeysDown.delete(e.code)
  event.up = Math.round((e.timeStamp - trainingStart) * 10) / 10
}

function onTrainingPaste(e) {
  e.preventDefault()
  if (trainingPhase.value === 'typing') trainingNotice.value = '训练框不能粘贴，请照着原文手动打。'
}

// The sitting is replayed as keys added and deleted at the end, so the box
// only ever changes there: the caret stays at the end, and any other kind of
// edit (a selection typed over, a drop, an IME commit) restarts the passage.
const TRAINING_EDITS = new Set(['insertText', 'insertLineBreak', 'deleteContentBackward'])

function caretToEnd(el) {
  const end = el.value.length
  if (el.selectionStart !== end || el.selectionEnd !== end) el.setSelectionRange(end, end)
}

function onTrainingPointer(e) {
  e.preventDefault()
  e.currentTarget.focus()
  caretToEnd(e.currentTarget)
}

function onTrainingBeforeInput(e) {
  if (trainingPhase.value !== 'typing') return
  const el = e.currentTarget
  const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length
  if (TRAINING_EDITS.has(e.inputType) && atEnd) return
  e.preventDefault()
  resetTraining('训练框只能在末尾打字和退格，这一段已重来。')
}

// Every change to the box must be the next recorded key: one character added
// at the end, or one taken off it. An edit no key explains (an editing command
// run on the box, say) restarts the passage rather than skew the replay.
function onTrainingInput(e) {
  if (trainingPhase.value !== 'typing') return
  const value = e.currentTarget.value
  const key = trainingPending.shift()
  const expected = key === undefined ? null
    : key === 'Backspace' ? [...trainingConfirmed].slice(0, -1).join('') : trainingConfirmed + key
  if (value === expected) { trainingConfirmed = value; return }
  resetTraining('训练框只能在末尾打字和退格，这一段已重来。')
}

function onTrainingComposition() {
  if (trainingPhase.value !== 'typing') return
  resetTraining('检测到中文输入法正在组字，这一段已重来。请先切到英文输入法（Shift 或 Ctrl+Space）。')
}

// Time spent outside the box is not typing time; keeping it would read as one
// enormous pause. Wired to the box's blur and to the window losing focus or
// being hidden, since not every way out of the window blurs the box first.
function onTrainingBlur() {
  if (trainingOpen.value && trainingPhase.value === 'typing' && trainingStart !== null) {
    resetTraining('离开了训练框，这一段已重来（离开的时间不能算进你的节奏）。')
  }
}

function onVisibilityChange() {
  if (document.hidden) onTrainingBlur()
}

watch(trainingTyped, (typed) => {
  if (trainingOpen.value && trainingPhase.value === 'typing' && trainingStart !== null &&
      typed === trainingReference.value) finishTraining()
})

async function finishTraining() {
  const sitting = trainingSitting
  stopTrainingTicker()
  trainingElapsed.value = performance.now() - trainingStart
  trainingPhase.value = 'saving'
  trainingNotice.value = ''
  const events = trainingEvents.map((e) => ({ ...e }))
  trainingEvents = []
  trainingKeysDown = new Map()
  let outcome
  try {
    outcome = await window.autoTyper.modelCalibrate({
      events, outputChars: [...trainingReference.value].length, reference: trainingReference.value,
    })
      || { ok: false, reason: '没有收到结果' }
  } catch (error) {
    outcome = { ok: false, reason: `保存失败：${error.message}` }
  }
  // Saved is saved, whether or not the dialog is still showing this sitting.
  if (outcome.ok) {
    personal.value = outcome
    personalVersion.value++
  }
  if (sitting !== trainingSitting || !trainingOpen.value) return
  trainingResult.value = outcome
  trainingPhase.value = 'result'
}

// The habits the model has picked up, as short labels. Only what has been
// measured: an older profile simply shows fewer.
function habitChips(stats) {
  if (!stats) return []
  const chips = []
  if (stats.weakKeys?.length) {
    chips.push({ key: 'weak', label: '易错键', value: stats.weakKeys.map((w) => w.key.toUpperCase()).join(' · ') })
  }
  if (stats.spaceBeforePunct >= 0.03) chips.push({ key: 'space', label: '标点前多空格', value: fmtPct(stats.spaceBeforePunct) })
  const lineStop = Math.max(stats.enterLeadMs || 0, stats.enterPauseMs || 0)
  if (lineStop > 0) chips.push({ key: 'line', label: '换行停顿', value: `${(lineStop / 1000).toFixed(1)} 秒` })
  return chips
}
const personalHabits = computed(() => habitChips(personal.value?.stats))

function useMyDelay() {
  if (myDelay.value !== null && !busy.value) delay.value = myDelay.value
}

function applyMyModel() {
  if (!hasPersonal.value || busy.value) return
  mode.value = 'natural'
  usePersonalModel.value = true
  useMyDelay()
  closeTraining()
}

// Two clicks, because the profile is the sum of every sitting so far.
async function forgetPersonal() {
  if (busy.value) return
  if (!forgetArmed.value) {
    forgetArmed.value = true
    clearTimeout(forgetTimer)
    forgetTimer = setTimeout(() => { forgetArmed.value = false }, 3000)
    return
  }
  clearTimeout(forgetTimer)
  forgetArmed.value = false
  try {
    await window.autoTyper.modelForget()
    statusMsg.value = '已清除你的打字模型'
  } catch (error) {
    statusMsg.value = `清除失败：${error.message}`
  }
  await refreshPersonal()
  personalVersion.value++
}

const fmtMs = (v) => (Number.isFinite(v) ? `${Math.round(v)}` : '—')
const fmtPct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—')

function minimize() { window.autoTyper.minimize() }
function hideToTray() { window.autoTyper.hide() }
function closeApp() { window.autoTyper.close() }

onMounted(() => {
  loadSettings()
  refreshPersonal()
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
  window.autoTyper.onProgress((d) => {
    if (status.value === 'TYPING' || status.value === 'PAUSED') showActivity(d && d.activity, d && d.pending, d && d.ahead)
  })

  window.addEventListener('keydown', onKeydown)
  window.addEventListener('dragover', onDragOver)
  window.addEventListener('drop', onDrop)
  window.addEventListener('blur', onTrainingBlur)
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onUnmounted(() => {
  window.autoTyper.removeAllListeners()
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('dragover', onDragOver)
  window.removeEventListener('drop', onDrop)
  window.removeEventListener('blur', onTrainingBlur)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  clearInterval(cdTimer)
  stopTrainingTicker()
  clearTimeout(forgetTimer)
})
</script>

<template>
  <div id="root" :data-tone="STATUS_CONFIG[status].tone">
    <!-- Custom title bar (frame:false) -->
    <div class="titlebar">
      <div class="titlebar-drag"></div>
      <div class="titlebar-btns">
        <button class="tb-btn" @click="hideToTray" title="隐藏到托盘" aria-label="隐藏到托盘">
          <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M3 4.5 6 7.5l3-3"/><path d="M2.5 10h7"/></svg>
        </button>
        <button class="tb-btn tb-min" @click="minimize" title="最小化" aria-label="最小化">
          <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M2.5 6h7"/></svg>
        </button>
        <button class="tb-btn tb-close" @click="closeApp" title="退出" aria-label="退出">
          <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="m3 3 6 6M9 3 3 9"/></svg>
        </button>
      </div>
    </div>

    <!-- Inert while training: the dialog is the only thing the keyboard can reach. -->
    <div class="shell" :inert="trainingOpen">
      <header class="app-header">
        <div class="logo-icon">字</div>
        <div class="brand">
          <h1>自动打字器<span class="ver">V8</span></h1>
          <p class="sub">真实按键，按人的节奏输入</p>
        </div>
        <div class="readouts">
          <div class="readout">
            <span>目标窗口</span>
            <b>{{ runInfo ? (runInfo.targetTitle || '(无标题)') : '—' }}</b>
          </div>
          <div class="readout readout-wide">
            <span>输入通道</span>
            <b>{{ runInfo && runInfo.inject
              ? (runInfo.inject.mode === 'scancode' ? '扫描码 + Unicode' : '全量 Unicode')
              : (inject === 'auto' ? '扫描码优先' : '全量 Unicode') }}</b>
          </div>
          <div class="badge">
            <span class="badge-dot"></span>
            <span class="badge-zh">{{ STATUS_CONFIG[status].zh }}</span>
          </div>
        </div>
      </header>

      <main class="app-main">
        <!-- Left: text + stats + preview -->
        <section class="text-section">
          <div class="section-header">
            <div class="section-title"><span class="zh">文本内容</span></div>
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
            <span v-if="busy" class="lock-tag">已锁定 · {{ status === 'PAUSED' ? '暂停中' : status === 'COUNTDOWN' ? '倒计时' : '运行中' }}</span>
          </div>

          <label class="check"><input type="checkbox" v-model="cleanHidden" :disabled="busy" /> 输入前清理隐形字符</label>
          <div v-if="inspection?.total" class="notice">
            将清理 {{ inspection.total }} 处不可见字符或换行格式：<code>{{ inspection.lines.join('；') }}</code>
          </div>

          <div class="stats-grid">
            <div class="stat-card">
              <div class="stat-label">字符</div>
              <div class="stat-value">{{ stats.chars }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">行数</div>
              <div class="stat-value">{{ stats.lines }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">Tab</div>
              <div class="stat-value">{{ stats.tabs }}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">预计耗时{{ runInfo?.ime && (Number(runInfo.ime.hkl) >>> 0) !== 0x04090409 ? '（近似）' : '' }}</div>
              <div class="stat-value stat-eta">{{ stats.estimateMs > 0 ? fmtDuration(stats.estimateMs) : '计算中…' }}</div>
            </div>
          </div>

          <!-- The live view: what the typist is doing right now, and the text
               around the caret as it stands on screen, a mistake included. -->
          <div class="feed" :data-act="activityView.tone">
            <div class="feed-head">
              <span class="feed-dot" aria-hidden="true"></span>
              <span class="feed-act" aria-live="polite">{{ activityView.text }}</span>
              <span class="feed-pos">第 {{ currentLine }} 行 · {{ typedChars }} / {{ stats.chars }}</span>
            </div>
            <div class="feed-line">
              <span class="feed-done">{{ recentTyped }}</span><span v-if="pendingShown" :class="pendingIsWrong ? 'feed-pending' : 'feed-done'">{{ pendingShown }}</span><span class="caret" aria-hidden="true"></span><span class="feed-next">{{ nextPreview }}</span>
            </div>
          </div>

          <!-- What the engine actually decided, once it can see the target -->
          <div v-if="runInfo" :class="['run-card', runInfo.inject && runInfo.inject.downgraded ? 'run-warn' : '']">
            <div class="run-line">
              <span class="run-key">当前窗口</span>
              <span :class="['run-val', runInfo.currentWindowTitle && runInfo.currentWindowTitle !== runInfo.targetTitle ? 'warn' : '']">{{ runInfo.currentWindowTitle || runInfo.targetTitle || '(无标题)' }}</span>
            </div>
            <div class="run-line" v-if="runInfo.currentWindowTitle && runInfo.currentWindowTitle !== runInfo.targetTitle">
              <span class="run-key">锁定目标</span>
              <span class="run-val">{{ runInfo.targetTitle || '(无标题)' }} · 切回后自动继续</span>
            </div>
            <div class="run-line">
              <span class="run-key">注入方式</span>
              <span class="run-val">
                {{ runInfo.inject && runInfo.inject.mode === 'scancode' ? '真实按键（扫描码）' : 'Unicode 注入' }}
                <template v-if="runInfo.inject && runInfo.inject.counts">
                  · 扫描码 {{ runInfo.inject.counts.scancodeable }} / Unicode {{ runInfo.inject.counts.unicodeOnly }}
                </template>
              </span>
            </div>
            <div class="run-line" v-if="runInfo.ime">
              <span class="run-key">目标输入法</span>
              <span class="run-val">
                <template v-if="runInfo.ime.open === null">读不到输入法状态 · 按当前注入模式保护</template>
                <template v-else-if="runInfo.ime.open === 0">英文模式 · 英文走真实按键</template>
                <template v-else-if="runInfo.ime.open === 1">输入法已开启 · 恢复前检查转换模式，必要时保持暂停</template>
                <template v-else>读不到输入法状态 · CJK 布局按中文状态保护</template>
              </span>
            </div>
            <div class="run-line" v-if="runInfo.typist">
              <span class="run-key">本轮打字员</span>
              <span class="run-val">{{ runInfo.typist.name }} · 本轮错误率 {{ ((runInfo.typist.effectiveTypoRate ?? runInfo.typist.typoRate) * 100).toFixed(1) }}%</span>
            </div>
            <div class="run-reason" v-if="runInfo.inject && runInfo.inject.reason">{{ runInfo.inject.reason }}</div>
          </div>

          <div v-if="status === 'ERROR'" class="err-card">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M8 1.8 15 14H1z"/><path d="M8 6.2v3.6M8 11.6v.4"/></svg>
            <div><b>已停止</b>{{ errorMsg }}</div>
          </div>

        </section>

        <!-- Right sidebar: what people change every run first, the rest folded away -->
        <aside class="sidebar">
          <div class="panel panel-primary">
            <div class="panel-title">
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><rect x="1" y="3.5" width="12" height="7" rx="1"/><path d="M3.5 6h1M6.5 6h1M9.5 6h1M4 8.2h6"/></svg>
              <span class="zh">输入节奏</span>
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
              <span class="zh">速度</span>
            </div>
            <div class="speed-head">
              <label class="speed-big">
                <input type="number" v-model.number="delay" :min="speedFloor" max="5000" class="big-input" :disabled="busy" aria-label="平均运动间隔（毫秒/字）" />
                <small>ms / 字</small>
              </label>
              <div class="speed-group" v-if="mode === 'natural'">{{ personalActive ? '按我的模型生成本轮节奏' : autoTypistGroup }}</div>
            </div>
            <input type="range" :min="speedFloor" max="1000" v-model.number="delay" class="slider" :style="{ '--fill': sliderFill }" :disabled="busy" aria-label="平均运动间隔滑块" />
            <div class="preset-row">
              <button class="preset-btn" @click="delay = 300" :disabled="busy">慢 300ms</button>
              <button class="preset-btn" @click="delay = 220" :disabled="busy">中 220ms</button>
              <button class="preset-btn" @click="delay = speedFloor" :disabled="busy">快 {{ speedFloor }}ms</button>
            </div>
            <button
              v-if="mode === 'natural' && myDelay !== null"
              :class="['btn-line', 'btn-mine', delay === myDelay ? 'btn-mine-on' : '']"
              :disabled="busy"
              @click="useMyDelay"
            >{{ delay === myDelay ? `正在用我的速度 · ${myDelay}ms/字` : `用我的速度 · ${myDelay}ms/字` }}</button>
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
              <span class="fold-value">{{ mode === 'stable' ? '不启用' : personalActive ? '我的模型' : '自适应' }}</span>
              <svg class="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="m4.5 3 3 3-3 3"/></svg>
            </summary>
            <div class="fold-body">
              <div v-if="mode === 'natural'" class="seg">
                <button
                  :class="['seg-btn', !personalActive ? 'seg-active' : '']"
                  :aria-pressed="!personalActive"
                  :disabled="busy"
                  @click="usePersonalModel = false"
                >
                  <b>自动匹配</b>
                  <span>按速度从内置打字员里生成</span>
                </button>
                <button
                  :class="['seg-btn', personalActive ? 'seg-active' : '']"
                  :aria-pressed="personalActive"
                  :disabled="busy || !hasPersonal"
                  @click="usePersonalModel = true"
                >
                  <b>我的模型</b>
                  <span>{{ hasPersonal ? `${personal.percent}% 来自你的训练` : '先做一次打字训练' }}</span>
                </button>
              </div>
              <div v-if="hasPersonal" class="mine-card">
                <div class="mine-head">
                  <span class="mine-label">{{ personal.label }}</span>
                  <span class="mine-count">{{ personal.sessions }} 次 · {{ personal.keys }} 键</span>
                </div>
                <div class="conf-track" aria-hidden="true"><div class="conf-fill" :style="{ width: personal.percent + '%' }"></div></div>
                <div class="mine-metrics">
                  <div><b>{{ fmtMs(personal.stats?.charsPerMinute) }}</b><span>字/分钟</span></div>
                  <div><b>{{ fmtMs(personal.stats?.recommendedDelay) }}</b><span>ms 我的速度</span></div>
                  <div><b>{{ fmtPct(personal.stats?.typoRate) }}</b><span>纠错率</span></div>
                </div>
                <div v-if="personalHabits.length" class="mine-habits">
                  <span v-for="h in personalHabits" :key="h.key" class="habit">{{ h.label }}<b>{{ h.value }}</b></span>
                </div>
              </div>
              <div class="mine-actions">
                <button class="btn-line" :disabled="busy" @click="openTraining">{{ hasPersonal ? '再练一段' : '开始打字训练' }}</button>
                <button v-if="hasPersonal" :class="['btn-forget', forgetArmed ? 'btn-forget-armed' : '']" :disabled="busy" @click="forgetPersonal">
                  {{ forgetArmed ? '再点一次确认清除' : '清除我的数据' }}
                </button>
              </div>
              <div v-if="mode === 'natural'" class="speed-row">
                <span class="speed-label">手动错误率（%）</span>
                <input type="number" v-model.number="errorPercent" min="0" :max="MAX_ERROR_PERCENT" step="0.5"
                  class="num-input" :disabled="busy" placeholder="自动" />
              </div>
              <p class="panel-note" v-if="mode === 'natural'">
                手动错误率最高 {{ MAX_ERROR_PERCENT }}%，超出会自动限制；留空跟随{{ personalActive ? '我的模型' : '自适应模型' }}。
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
              <span v-if="pauseChip" class="pause-chip" :title="pauseChip.zh">{{ pauseChip.zh }}</span>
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

    <Transition name="overlay">
      <div v-if="trainingOpen" class="overlay train-overlay">
        <div class="train-card" role="dialog" aria-label="打字训练">
          <div class="train-head">
            <div class="section-title"><span class="zh">打字训练</span></div>
            <span class="train-round">第 {{ (personal?.sessions || 0) + (trainingResult?.ok ? 0 : 1) }} 次训练 · 段落 {{ trainingIndex % TRAINING_TEXTS.length + 1 }} / {{ TRAINING_TEXTS.length }}</span>
            <button class="tb-btn train-close" title="关闭（Esc）" @click="closeTraining">✕</button>
          </div>

          <template v-if="trainingPhase !== 'result'">
            <p class="panel-note">
              照着下面这段英文打一遍，按你平时的速度就行，行尾的 ↵ 按回车，打错了用退格改；和原文完全一致时自动结束。
              <span class="warn-note"><strong>先把输入法切到英文。</strong></span>
            </p>
            <div class="train-ref" aria-hidden="true"><template v-for="(m, i) in trainingMarks" :key="i"><span
              :class="['tc', 'tc-' + m.state, { 'tc-enter': m.ch === '\n' }]">{{ m.ch === '\n' ? '↵' : m.ch }}</span><br
              v-if="m.ch === '\n'"></template></div>
            <textarea
              ref="trainingInput"
              v-model="trainingTyped"
              class="train-input"
              spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off"
              :readonly="trainingPhase === 'saving'"
              placeholder="从这里开始打字，按下第一个键开始计时"
              aria-label="训练输入框"
              @keydown="onTrainingKeydown"
              @keyup="onTrainingKeyup"
              @beforeinput="onTrainingBeforeInput"
              @input="onTrainingInput"
              @mousedown="onTrainingPointer"
              @select="caretToEnd($event.currentTarget)"
              @paste="onTrainingPaste"
              @drop.prevent
              @compositionstart="onTrainingComposition"
              @blur="onTrainingBlur"
            ></textarea>
            <div class="train-live">
              <span><i>进度</i>{{ trainingCorrect }} / {{ trainingReference.length }}</span>
              <span><i>用时</i>{{ (trainingElapsed / 1000).toFixed(1) }} 秒</span>
              <span><i>速度</i>{{ trainingLiveCpm ?? '—' }} 字/分钟</span>
              <span><i>退格</i>{{ trainingBackspaces }}</span>
            </div>
            <p v-if="trainingNotice" class="notice">{{ trainingNotice }}</p>
            <div class="train-foot">
              <span class="train-privacy">最近最多 60 次练习的原文、实际按键（含纠错）和按键时间，全留本机；点“清除我的数据”并确认会删除模型和练习记录</span>
              <span v-if="trainingPhase === 'saving'" class="train-saving">正在计算模型…</span>
              <button v-else class="btn-outline" @mousedown.prevent @click="nextTrainingPassage">换一段</button>
            </div>
          </template>

          <template v-else-if="trainingResult?.ok">
            <div class="train-hero">
              <div class="hero-main">
                <span class="hero-num">{{ fmtMs(trainingResult.stats?.charsPerMinute) }}</span>
                <span class="hero-unit">字/分钟</span>
              </div>
              <p class="hero-sub">
                平均 {{ fmtMs(trainingResult.stats?.averageMsPerChar) }} ms/字，含停顿和纠错。
                本段用时 {{ (trainingElapsed / 1000).toFixed(1) }} 秒。
              </p>
            </div>
            <div class="stats-grid train-stats">
              <div class="stat-card">
                <div class="stat-label">运动间隔</div>
                <div class="stat-value">{{ fmtMs(trainingResult.stats?.motorMsPerChar) }}<small> ms</small></div>
                <div class="stat-foot">扣除停顿后；「用我的速度」是 {{ fmtMs(trainingResult.stats?.recommendedDelay) }} ms</div>
              </div>
              <div class="stat-card">
                <div class="stat-label">纠错率（估算）</div>
                <div class="stat-value">{{ fmtPct(trainingResult.stats?.typoRate) }}</div>
                <div class="stat-foot">按连续退格计次</div>
              </div>
              <div class="stat-card">
                <div class="stat-label">停顿</div>
                <div class="stat-value">{{ fmtPct(trainingResult.stats?.pauseRate) }}</div>
                <div class="stat-foot">中位 {{ fmtMs(trainingResult.stats?.pauseMedianMs) }} ms</div>
              </div>
              <div class="stat-card">
                <div class="stat-label">按压时长</div>
                <div class="stat-value">{{ fmtMs(trainingResult.stats?.dwellMeanMs) }}<small> ms</small></div>
                <div class="stat-foot">每个键按住多久</div>
              </div>
            </div>
            <div class="mine-card">
              <div class="mine-head">
                <span class="mine-label">模型可信度 {{ trainingResult.percent }}% · {{ trainingResult.label }}</span>
                <span class="mine-count">累计 {{ trainingResult.sessions }} 次 · {{ trainingResult.keys }} 键</span>
              </div>
              <div class="conf-track" aria-hidden="true"><div class="conf-fill" :style="{ width: trainingResult.percent + '%' }"></div></div>
              <div v-if="habitChips(trainingResult.stats).length" class="mine-habits">
                <span v-for="h in habitChips(trainingResult.stats)" :key="h.key" class="habit">{{ h.label }}<b>{{ h.value }}</b></span>
              </div>
              <p class="panel-note">以上是合并全部训练后的数字；多练几段更准，单次异常不会把模型带偏。</p>
            </div>
            <div class="train-foot">
              <button class="btn-outline" @click="nextTrainingPassage">再练一段</button>
              <button class="btn-outline" @click="closeTraining">完成</button>
              <button class="act act-go" @click="applyMyModel">启用我的模型{{ myDelay !== null ? `，速度 ${myDelay}ms/字` : '' }}</button>
            </div>
          </template>

          <template v-else>
            <div class="err-card">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M8 1.8 15 14H1z"/><path d="M8 6.2v3.6M8 11.6v.4"/></svg>
              <div><b>没有保存</b>这一段没有保存：{{ trainingResult?.reason || '原因未知' }}</div>
            </div>
            <div class="train-foot">
              <button class="btn-outline" @click="closeTraining">关闭</button>
              <button class="act act-go" @click="retryTrainingPassage">重新练这一段</button>
            </div>
          </template>
        </div>
      </div>
    </Transition>

    <input ref="fileInput" type="file" accept=".txt" style="display:none" @change="onFileChange" />
  </div>
</template>

<style scoped>
/* ── Design tokens ────────────────────────────────
   Graphite: blue-biased near-black, one accent (the project's #00c9a7) used
   for what is active, state colours for the run, numbers in a monospace face.
   No glows or grid: depth comes from surface steps and offset shadows.
   Every colour below this block comes from these variables. */
#root {
  /* Graphite rather than black: surfaces step up in small, even increments
     and are separated by hairlines, so the panels read as layers of one
     material instead of boxes drawn on a grid. */
  --void: #0b0f14;
  --bar: #080b0f;
  --panel: #10161d;
  --panel-hi: #171f28;
  --well: #0b1016;
  --line: rgba(148, 170, 190, 0.11);
  --line-hi: rgba(148, 170, 190, 0.19);
  --line-hover: rgba(148, 170, 190, 0.32);
  --sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.028), rgba(255, 255, 255, 0) 48px);
  --lift: inset 0 1px 0 rgba(255, 255, 255, 0.035), 0 10px 28px -18px rgba(0, 0, 0, 0.85);
  --ink: #e8eef4;
  --ink-2: #9aa8b5;
  --ink-3: #6f7e8c;
  --signal: #00c9a7;
  --signal-hi: #19dcbb;
  --signal-ink: #04110e;
  --signal-dim: rgba(0, 201, 167, 0.14);
  --signal-edge: rgba(0, 201, 167, 0.32);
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

  --fs-cap: 11.5px;
  --fs-body: 12.5px;
  --fs-ui: 13px;
  --fs-head: 17px;
  --fs-num: 20px;
  --fs-big: 26px;

  --sp-1: 4px;
  --sp-2: 6px;
  --sp-3: 10px;
  --sp-4: 14px;
  --sp-5: 20px;

  --r: 10px;
  --r-sm: 7px;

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
    radial-gradient(1200px 500px at 70% -10%, var(--halo) 0%, transparent 60%),
    var(--void);
}
button, input, select, textarea { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--signal); outline-offset: 2px; }
#root ::selection { background: rgba(0, 201, 167, 0.28); color: var(--ink); }
#root textarea, #root input { caret-color: var(--signal); }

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
.titlebar-btns { display: flex; -webkit-app-region: no-drag; }
.tb-btn {
  display: grid;
  place-items: center;
  width: 44px;
  height: 30px;
  border: none;
  background: transparent;
  color: var(--ink-2);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.tb-btn svg { width: 12px; height: 12px; }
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
  color: var(--signal-ink);
  border-radius: 9px;
  background: linear-gradient(160deg, var(--signal-hi), var(--signal) 70%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.3), 0 6px 14px -8px rgba(0, 201, 167, 0.7);
}
.brand { min-width: 0; }
h1 { margin: 0; font-size: var(--fs-head); font-weight: 600; letter-spacing: 0.02em; }
.ver { font: 600 var(--fs-cap)/1 var(--mono); color: var(--signal); margin-left: var(--sp-2); letter-spacing: 0.04em; }
.sub { margin: 4px 0 0; font-size: var(--fs-cap); line-height: 1; color: var(--ink-3); }

.readouts { margin-left: auto; display: flex; align-items: center; gap: var(--sp-5); min-width: 0; }
.readout { display: grid; gap: 4px; text-align: right; min-width: 0; }
.readout span { font-size: 11px; line-height: 1; color: var(--ink-3); }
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
.badge-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tone); }
#root[data-tone="run"] .badge-dot { animation: breathe 1.8s ease-in-out infinite; }
.badge-zh { font-size: var(--fs-body); color: var(--ink); }
@keyframes breathe { 50% { opacity: 0.35; } }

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
  padding: 3px 8px;
  font-size: 11px;
  line-height: 1.3;
  color: var(--tone);
  border: 1px solid color-mix(in srgb, var(--tone) 50%, transparent);
  border-radius: 999px;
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
  background: var(--sheen), var(--panel);
  box-shadow: var(--lift);
  flex-shrink: 0;
}
.stat-card { padding: 10px 14px; display: grid; gap: var(--sp-1); min-width: 0; }
.stat-card + .stat-card { border-left: 1px solid var(--line); }
.stat-label { display: flex; gap: var(--sp-2); align-items: baseline; font-size: var(--fs-cap); color: var(--ink-2); }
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
.run-key { font-size: 11px; line-height: 1.3; color: var(--ink-3); }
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
.err-card b { display: block; font-size: var(--fs-cap); font-weight: 600; line-height: 1.5; color: var(--fault); }

/* live view: one colour per thing the typist is doing */
.feed {
  --act: var(--ink-3);
  display: grid;
  gap: 8px;
  padding: 11px 14px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--well);
  flex-shrink: 0;
  transition: border-color 0.25s;
}
.feed[data-act="run"]   { --act: var(--signal); }
.feed[data-act="think"] { --act: var(--count); }
.feed[data-act="slip"]  { --act: var(--fault); border-color: rgba(255, 107, 120, 0.3); }
.feed[data-act="fix"]   { --act: var(--pause); border-color: rgba(245, 183, 74, 0.28); }
.feed[data-act="hold"]  { --act: var(--pause); }
.feed[data-act="done"]  { --act: var(--done); }
.feed-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.feed-dot { width: 7px; height: 7px; flex-shrink: 0; border-radius: 50%; background: var(--act); transition: background 0.2s; }
.feed[data-act="think"] .feed-dot { animation: breathe 1.4s ease-in-out infinite; }
.feed-act {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-ui);
  font-weight: 600;
  color: color-mix(in srgb, var(--act) 65%, var(--ink));
  transition: color 0.2s;
}
.feed-pos { margin-left: auto; flex-shrink: 0; font: var(--fs-cap)/1 var(--mono); font-variant-numeric: tabular-nums; color: var(--ink-3); }
.feed-line { font: 15px/1.6 var(--ui); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.feed-done { color: var(--ink-3); }
.feed-next { color: var(--ink); }
.feed-pending {
  color: var(--fault-ink);
  text-decoration: underline wavy var(--fault);
  text-decoration-thickness: 1px;
  text-underline-offset: 4px;
}
.feed[data-act="fix"] .feed-pending { color: var(--pause-ink); text-decoration-color: var(--pause); }
.caret {
  display: inline-block;
  width: 2px;
  height: 18px;
  margin: 0 1px;
  vertical-align: -4px;
  border-radius: 1px;
  background: var(--act);
}
.feed[data-act="run"] .caret { animation: caret-blink 1.06s steps(1) infinite; }
@keyframes caret-blink { 50% { opacity: 0; } }

/* ── Sidebar ──────────────────────────────────── */
.sidebar {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px var(--sp-4) 16px;
  border-left: 1px solid var(--line);
  background: rgba(9, 13, 18, 0.6);
  overflow-y: auto;
}
.sidebar::-webkit-scrollbar { width: 4px; }
.sidebar::-webkit-scrollbar-thumb { background: var(--line-hi); border-radius: 2px; }

.panel {
  position: relative;
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--sheen), var(--panel);
  box-shadow: var(--lift);
  flex-shrink: 0;
}
.panel-primary { border-color: var(--line-hi); }

.panel-title { display: flex; align-items: center; gap: 8px; }
.panel-title > svg { width: 14px; height: 14px; color: var(--signal); flex-shrink: 0; }
.panel-title .zh { font-size: 12.5px; font-weight: 600; }

.panel-note { margin: 0; font-size: var(--fs-cap); color: var(--ink-2); line-height: 1.55; }
.warn-note { color: var(--pause-ink); }
.warn-note strong { color: var(--pause); font-weight: 600; }

/* segmented choices */
.seg { display: grid; grid-template-columns: 1fr 1fr; border: 1px solid var(--line-hi); border-radius: var(--r-sm); overflow: hidden; }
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
.speed-head { display: grid; gap: 4px; }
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
.speed-big small { font-size: var(--fs-cap); color: var(--ink-3); white-space: nowrap; }
.speed-group { font-size: var(--fs-cap); color: var(--ink-3); line-height: 1.4; }

.slider { appearance: none; width: 100%; height: 18px; margin: 0; background: transparent; cursor: pointer; }
.slider::-webkit-slider-runnable-track {
  height: 3px;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--signal) var(--fill, 0%), var(--line-hi) var(--fill, 0%));
}
.slider::-webkit-slider-thumb {
  appearance: none;
  width: 14px;
  height: 14px;
  margin-top: -5.5px;
  border: 2px solid var(--signal);
  border-radius: 50%;
  background: var(--void);
  box-shadow: 0 2px 6px -1px rgba(0, 0, 0, 0.6);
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
  border-radius: 50%;
  background: var(--signal);
}

/* ── Footer ───────────────────────────────────── */
.app-footer { flex-shrink: 0; border-top: 1px solid var(--line); background: rgba(5, 8, 11, 0.78); }
.progress-track { position: relative; height: 3px; background: var(--line); overflow: hidden; }
.progress-fill {
  position: absolute;
  inset: 0 auto 0 0;
  background: var(--tone);
  transition: width 0.25s ease, background 0.2s;
}

.footer-body { display: flex; align-items: center; gap: var(--sp-4); padding: var(--sp-3) var(--sp-5); }
.footer-info { flex: 1; min-width: 0; display: grid; gap: var(--sp-1); }
.footer-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pause-chip {
  flex-shrink: 0;
  padding: 3px 8px;
  border: 1px solid color-mix(in srgb, var(--tone) 55%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--tone) 10%, transparent);
  color: var(--tone);
  font-size: 11px;
  line-height: 1.2;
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
  border-radius: var(--r-sm);
  font-size: var(--fs-ui);
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, box-shadow 0.15s;
}
.act svg { width: 13px; height: 13px; }
.act-go {
  background: linear-gradient(180deg, var(--signal-hi), var(--signal));
  border-color: var(--signal);
  color: var(--signal-ink);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25), 0 8px 18px -10px rgba(0, 201, 167, 0.8);
}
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

/* ── Personal model (sidebar) ─────────────────── */
.btn-mine { border-style: dashed; }
.btn-mine-on { border-style: solid; background: var(--signal-dim); }
.mine-card { display: grid; gap: 9px; padding: 11px 12px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--well); }
.mine-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.mine-label { font-size: var(--fs-cap); color: var(--ink); }
.mine-count { font: var(--fs-cap) var(--mono); color: var(--ink-3); white-space: nowrap; }
.conf-track { height: 3px; border-radius: 2px; background: var(--line); overflow: hidden; }
.conf-fill { height: 100%; background: var(--signal); transition: width 0.4s; }
.mine-metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--sp-2); }
.mine-metrics div { display: grid; gap: 1px; min-width: 0; }
.mine-metrics b { font: 500 15px/1.2 var(--mono); font-variant-numeric: tabular-nums; color: var(--ink); }
.mine-metrics span { font-size: var(--fs-cap); color: var(--ink-3); white-space: nowrap; }
.mine-habits { display: flex; flex-wrap: wrap; gap: 5px; padding-top: 8px; border-top: 1px solid var(--line); }
.habit {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--panel-hi);
  font-size: var(--fs-cap);
  color: var(--ink-2);
  white-space: nowrap;
}
.habit b { font: 600 var(--fs-cap) var(--mono); color: var(--signal); }
.mine-actions { display: grid; grid-template-columns: 1fr auto; gap: var(--sp-2); }
.btn-forget {
  height: 28px;
  padding: 0 var(--sp-3);
  border: 1px solid var(--line-hi);
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--ink-3);
  font: inherit;
  font-size: var(--fs-cap);
  cursor: pointer;
}
.btn-forget:hover:not(:disabled) { color: var(--fault); border-color: rgba(255, 107, 120, 0.55); }
.btn-forget-armed { color: var(--fault); border-color: var(--fault); background: rgba(255, 107, 120, 0.1); }
.btn-forget:disabled { opacity: 0.45; cursor: default; }

/* ── Training dialog ──────────────────────────── */
.train-overlay { padding: var(--sp-5); }
.train-card {
  display: grid;
  gap: var(--sp-4);
  width: min(780px, 100%);
  max-height: 100%;
  overflow-y: auto;
  padding: var(--sp-4) var(--sp-5) var(--sp-5);
  border: 1px solid rgba(0, 201, 167, 0.28);
  border-radius: var(--r);
  background: var(--panel);
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.5);
}
.train-head { display: flex; align-items: center; gap: var(--sp-4); margin-right: calc(-1 * var(--sp-3)); }
.train-round { margin-left: auto; font: var(--fs-cap) var(--mono); color: var(--ink-3); }
.train-close { width: 34px; height: 28px; border-radius: var(--r-sm); }
.train-ref {
  padding: var(--sp-4);
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--well);
  font: 15px/1.9 var(--mono);
  white-space: pre-wrap;
  user-select: none;
}
.tc { color: var(--ink-3); }
.tc-done { color: var(--ink); }
.tc-wrong { color: var(--fault-ink); background: rgba(255, 107, 120, 0.22); border-radius: 2px; }
.tc-next { color: var(--ink-2); box-shadow: inset 0 -2px 0 var(--signal); }
.train-input {
  height: 92px;
  padding: var(--sp-3) 12px;
  border: 1px solid var(--line-hi);
  border-radius: var(--r);
  background: var(--well);
  color: var(--ink);
  font: 15px/1.6 var(--mono);
  resize: none;
  outline: none;
}
.train-input:focus { border-color: var(--signal); box-shadow: 0 0 0 1px var(--signal-edge); }
.train-input::placeholder { color: var(--ink-3); }
.train-live { display: flex; flex-wrap: wrap; gap: var(--sp-2) var(--sp-5); font: var(--fs-body) var(--mono); font-variant-numeric: tabular-nums; color: var(--ink); }
.train-live i { margin-right: 6px; font-style: normal; font-size: var(--fs-cap); color: var(--ink-3); }
.train-foot { display: flex; align-items: center; justify-content: flex-end; gap: var(--sp-2); }
.train-privacy { margin-right: auto; font-size: var(--fs-cap); color: var(--ink-3); }
.train-saving { font-size: var(--fs-body); color: var(--signal); }
.train-hero { display: grid; gap: var(--sp-1); }
.hero-main { display: flex; align-items: baseline; gap: var(--sp-3); }
.hero-num { font: 600 44px/1 var(--mono); font-variant-numeric: tabular-nums; color: var(--signal); text-shadow: 0 0 22px rgba(0, 201, 167, 0.25); }
.hero-unit { font-size: var(--fs-ui); color: var(--ink-2); }
.hero-sub { margin: 0; font-size: var(--fs-body); color: var(--ink-2); }
.train-stats .stat-value small { font-size: var(--fs-body); color: var(--ink-3); }
.stat-foot { font-size: 10.5px; color: var(--ink-3); line-height: 1.4; }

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
