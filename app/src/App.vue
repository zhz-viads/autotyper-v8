<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'

const status = ref('READY')
const text = ref('')
const mode = ref('natural')
const inject = ref('auto')
const delay = ref(80)
// Blank means the selected typist owns the error rate. A number is an explicit
// override for users who want the human trace to be more or less visible.
const errorPercent = ref(null)
const MAX_ERROR_PERCENT = 20
const typistId = ref('auto')
const humanTypists = ref([])
const countdownSecs = ref(5)
// Keep the app visible by default. Hiding is now an explicit opt-in so a
// target-detection error always has somewhere visible to explain itself.
const hideWhileTyping = ref(false)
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

let cdTimer = null

const STATUS_CONFIG = {
  READY:     { label: 'READY 就绪',       cls: 'badge-ready' },
  COUNTDOWN: { label: 'COUNTDOWN 倒计时', cls: 'badge-countdown' },
  TYPING:    { label: 'TYPING 正在输入',  cls: 'badge-typing' },
  PAUSED:    { label: 'PAUSED 已暂停',    cls: 'badge-paused' },
  STOPPED:   { label: 'STOPPED 已中止',   cls: 'badge-stopped' },
  DONE:      { label: 'DONE 输入完成',    cls: 'badge-done' },
  ERROR:     { label: 'ERROR 出错',       cls: 'badge-stopped' },
}

const MODES = [
  { id: 'natural', title: '真人自动', desc: '按速度匹配 8 类打字员，含停顿、纠错与疲劳' },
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

const autoTypistGroup = computed(() => {
  if (mode.value === 'stable') return '快速直输 · 不启用打字员模型'
  if (typistId.value !== 'auto') {
    const fixed = humanTypists.value.find((t) => t.id === typistId.value)
    return fixed ? `固定模型 · ${fixed.name}` : '固定模型'
  }
  if (delay.value <= 195) return '高速组 · 高速精准型 / 高速易错型'
  if (delay.value <= 238) return '均速组 · 均衡 / 换手 / 右手优势 / 易错型'
  return '慢速组 · 慢速谨慎型 / 慢速换手型'
})

const busy = computed(() => ['TYPING', 'COUNTDOWN', 'PAUSED'].includes(status.value))

const stats = computed(() => {
  const t = text.value.replace(/\r/g, '')
  // Count by code point so an emoji or an extension-block hanzi is one unit —
  // the same way the typing engine counts them.
  const chars = [...t].length
  const lines = t ? t.split('\n').length : 0
  const tabs = (t.match(/\t/g) || []).length
  const estimateMs = runInfo.value?.estimateMs || durationResult.value?.totalMs || previewEstimateMs.value || 0
  const progress = chars > 0 ? Math.min(100, Math.round((typedChars.value / chars) * 100)) : 0
  return { chars, lines, tabs, estimateMs, progress }
})

const nextPreview = computed(() => {
  const cps = [...text.value]
  return cps.slice(typedChars.value, typedChars.value + 40).join('')
    .replace(/\r/g, '').replace(/\n/g, '↵') || '暂无后续内容'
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
const selectedTypist = computed(() => humanTypists.value.find((t) => t.id === typistId.value))
const delayFloor = computed(() => {
  if (mode.value === 'stable') return 10
  return typistId.value === 'auto'
    ? naturalMinDelay.value
    : (selectedTypist.value?.minDelay || naturalMinDelay.value)
})

function applyTypistTiming() {
  if (mode.value !== 'natural' || typistId.value === 'auto') return
  if (selectedTypist.value?.anchorMs) delay.value = selectedTypist.value.anchorMs
}

// Nudging the slider below the floor would otherwise be silently ignored.
watch([mode, delay, typistId, humanTypists], () => {
  if (delay.value < delayFloor.value) delay.value = delayFloor.value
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
    text: text.value,
    mode: mode.value,
    typistId: typistId.value,
    typoRate: mode.value === 'natural' && errorPercent.value !== null && errorPercent.value !== ''
      ? errorPercent.value / 100
      : undefined,
    targetMs,
    delayRange,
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

async function applyTargetDuration() {
  if (!(targetMinutes.value > 0) || !stats.value.chars) return
  solving.value = true
  try {
    const r = await planDuration(targetMinutes.value * 60000)
    if (r) {
      durationResult.value = r
      delay.value = r.delay
    }
  } catch { /* the estimate is a convenience; a failure must not block typing */ }
  finally { solving.value = false }
}

const durationHint = computed(() => {
  if (!stats.value.chars) return ''
  const r = durationResult.value
  if (r) {
    if (r.clamped === 'min') return `最快也要 ${fmtDuration(r.minMs)}（间隔已压到 ${r.delay}ms/字），达不到这么快`
    if (r.clamped === 'max') return `最慢只到 ${fmtDuration(r.maxMs)}（间隔 ${r.delay}ms/字），拖不了这么久`
    return `已定为 ${r.delay}ms/字 · 预计 ${fmtDuration(r.totalMs)}`
  }
  if (durationBounds.value) {
    const current = previewEstimateMs.value ? `当前设置约 ${fmtDuration(previewEstimateMs.value)} · ` : ''
    return `${current}${stats.value.chars} 字可调范围 ${fmtDuration(durationBounds.value.minMs)}–${fmtDuration(durationBounds.value.maxMs)}`
  }
  return ''
})

// Re-planning on every keystroke would be wasteful on a long chapter.
watch([text, mode, typistId, errorPercent, delay], () => {
  durationResult.value = null
  clearTimeout(boundsTimer)
  boundsTimer = setTimeout(refreshDurationBounds, 400)
})

// A hand-picked interval means the solved one no longer applies.
watch(delay, (v) => {
  if (durationResult.value && durationResult.value.delay !== v) durationResult.value = null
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
    if (typeof s.typistId === 'string') typistId.value = s.typistId
    if (typeof s.countdownSecs === 'number') countdownSecs.value = s.countdownSecs
    if (typeof s.targetMinutes === 'number') targetMinutes.value = s.targetMinutes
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
      typistId: typistId.value,
      countdownSecs: countdownSecs.value,
      targetMinutes: targetMinutes.value,
      hideWhileTyping: hideWhileTyping.value,
      hidePreferenceVersion: HIDE_PREFERENCE_VERSION,
    }))
  } catch { /* quota / private mode — not worth surfacing */ }
}

watch([mode, inject, delay, errorPercent, typistId, countdownSecs, targetMinutes, hideWhileTyping],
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

function handleStart() {
  const err = validate()
  if (err) { statusMsg.value = err; return }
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
  clearInterval(cdTimer); cdTimer = null
  showOverlay.value = false
  countdownRemaining.value = 0
  typedChars.value = 0
  currentLine.value = 1
  runInfo.value = null
  statusMsg.value = ''
  errorMsg.value = ''
  status.value = 'READY'
}

async function beginTyping() {
  status.value = 'TYPING'
  try {
    await window.autoTyper.startTyping({
      text: text.value.replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
      mode: mode.value,
      // A solved auto run pins the person chosen during duration planning, so
      // the worker executes the same timing curve whose finish time was quoted.
      typistId: durationResult.value?.typistId || typistId.value,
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
function handleResume() { window.autoTyper.resumeTyping(); status.value = 'TYPING'; statusMsg.value = '' }

function handleStop() {
  if (status.value === 'TYPING' || status.value === 'PAUSED') window.autoTyper.stopTyping()
  resetRunState()
}

async function pasteClipboard() {
  try { text.value = await navigator.clipboard.readText() } catch { /* no clipboard permission */ }
}

function importTxt() { fileInput.value?.click() }

function onFileChange(e) {
  const f = e.target.files?.[0]
  if (!f) return
  const r = new FileReader()
  r.onload = (ev) => { text.value = ev.target.result || '' }
  r.readAsText(f, 'utf-8')
  e.target.value = ''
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
      if (l && Array.isArray(l.humanTypists)) {
        humanTypists.value = l.humanTypists
        if (typistId.value !== 'auto' && !humanTypists.value.some((t) => t.id === typistId.value)) {
          typistId.value = 'auto'
        }
      }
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
  })
  window.autoTyper.onStopped(() => resetRunState())
  window.autoTyper.onPaused((d) => {
    if (status.value !== 'TYPING' && status.value !== 'PAUSED') return
    status.value = 'PAUSED'
    statusMsg.value = d && d.reason === 3
      ? '检测到你按住了 Ctrl / Alt / Win，已暂停以免误触发快捷键 · 松开自动继续'
      : '已暂停 · 按 F8 或点击继续'
  })
  window.autoTyper.onResumed(() => {
    if (status.value !== 'TYPING' && status.value !== 'PAUSED') return
    status.value = 'TYPING'
    statusMsg.value = ''
  })
  window.autoTyper.onWindowChanged((d) => {
    if (status.value !== 'TYPING' && status.value !== 'PAUSED') return
    if (runInfo.value && d && typeof d.currentTitle === 'string') {
      runInfo.value = { ...runInfo.value, currentWindowTitle: d.currentTitle || '(无标题)' }
    }
    if (d && d.monitor) return
    status.value = 'PAUSED'
    statusMsg.value = '目标窗口变化，已自动暂停 · 切回原窗口自动继续，或按 F8 强制继续'
  })
  window.autoTyper.onError((d) => {
    status.value = 'ERROR'
    errorMsg.value = (d && d.message) || '未知错误'
    if (d && d.typed != null) typedChars.value = d.typed
  })

  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  window.autoTyper.removeAllListeners()
  window.removeEventListener('keydown', onKeydown)
  clearInterval(cdTimer)
})
</script>

<template>
  <div id="root">
    <!-- Custom title bar (frame:false) -->
    <div class="titlebar">
      <div class="titlebar-drag"></div>
      <div class="titlebar-btns">
        <button class="tb-btn" @click="hideToTray" title="隐藏到托盘">▾</button>
        <button class="tb-btn tb-min" @click="minimize" title="最小化">—</button>
        <button class="tb-btn tb-close" @click="closeApp" title="退出">✕</button>
      </div>
    </div>

    <div class="shell">
      <header class="app-header">
        <div class="logo-area">
          <div class="logo-icon">字</div>
          <div>
            <h1>自动打字器 <span class="ver">v8</span></h1>
            <p class="sub">Real Scancode Injection · Human Rhythm</p>
          </div>
        </div>
        <div :class="['badge', STATUS_CONFIG[status].cls]">{{ STATUS_CONFIG[status].label }}</div>
      </header>

      <main class="app-main">
        <!-- Left: text + stats + preview -->
        <section class="text-section">
          <div class="section-header">
            <div>
              <div class="section-title">文本内容</div>
            </div>
            <div class="btn-row">
              <button class="btn-outline" @click="pasteClipboard"><span class="icon">⎘</span> 剪贴板</button>
              <button class="btn-outline" @click="importTxt"><span class="icon">📄</span> 导入 .txt</button>
            </div>
          </div>

          <textarea
            v-model="text"
            class="text-area"
            placeholder="在这里输入或粘贴需要自动输入的文字..."
            :readonly="status === 'TYPING' || status === 'COUNTDOWN'"
          ></textarea>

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
              <div class="stat-label">预计耗时</div>
              <div class="stat-value">{{ stats.estimateMs > 0 ? fmtDuration(stats.estimateMs) : '计算中…' }}</div>
            </div>
          </div>

          <!-- What the engine actually decided, once it can see the target -->
          <div v-if="runInfo" :class="['run-card', runInfo.inject && runInfo.inject.downgraded ? 'run-warn' : '']">
            <div class="run-line">
              <span class="run-key">当前窗口</span>
              <span class="run-val">{{ runInfo.currentWindowTitle || runInfo.targetTitle || '(无标题)' }}</span>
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
                <template v-if="runInfo.ime.open === null">未检测（强制 Unicode）</template>
                <template v-else-if="runInfo.ime.open === 0">英文模式 · 英文走真实按键</template>
                <template v-else-if="runInfo.ime.open === 1">中文状态 · 含英文时会在输入前停止</template>
                <template v-else>读不到输入法状态 · CJK 布局按中文状态保护</template>
              </span>
            </div>
            <div class="run-line" v-if="runInfo.typist">
              <span class="run-key">本轮打字员</span>
              <span class="run-val">{{ runInfo.typist.name }} · 本轮错误率 {{ ((runInfo.typist.effectiveTypoRate ?? runInfo.typist.typoRate) * 100).toFixed(1) }}%</span>
            </div>
            <div class="run-reason">{{ runInfo.inject && runInfo.inject.reason }}</div>
          </div>

          <div v-if="status === 'ERROR'" class="err-card">{{ errorMsg }}</div>

          <div class="preview-card">
            <div class="preview-header">
              <span class="preview-title">输入预览</span>
              <span class="preview-pos">第 {{ currentLine }} 行 · 已输入 {{ typedChars }} 字符</span>
            </div>
            <div class="preview-content">
              <span class="preview-label">下一段：</span>{{ nextPreview }}
            </div>
          </div>
        </section>

        <!-- Right sidebar -->
        <aside class="sidebar">
          <div class="panel">
            <div class="panel-title"><span class="panel-icon">⌨</span> 输入节奏</div>
            <div class="mode-list">
              <button
                v-for="m in MODES"
                :key="m.id"
                :class="['mode-btn', mode === m.id ? 'mode-active' : '']"
                @click="mode = m.id"
                :disabled="busy"
              >
                <div class="mode-name">{{ m.title }}</div>
                <div class="mode-desc">{{ m.desc }}</div>
              </button>
            </div>
            <p v-if="inject === 'auto'" class="panel-note warn-note">
              <strong>开始前把目标窗口的输入法切到英文。</strong>
              文本含英文而目标仍是中文状态时，会在第一个按键前停止。
            </p>
            <p v-else class="panel-note">
              兼容模式不要求切换英文输入法；英文也会逐字走 Unicode，普通文本框最稳。
            </p>
            <p v-if="mode === 'natural'" class="panel-note">{{ autoTypistGroup }}</p>
          </div>

          <div class="panel">
            <div class="panel-title"><span class="panel-icon">🔌</span> 注入方式</div>
            <div class="mode-list">
              <button
                v-for="m in INJECT_MODES"
                :key="m.id"
                :class="['mode-btn', inject === m.id ? 'mode-active' : '']"
                @click="inject = m.id"
                :disabled="busy"
              >
                <div class="mode-name">{{ m.title }}</div>
                <div class="mode-desc">{{ m.desc }}</div>
              </button>
            </div>
          </div>

          <div class="panel">
            <div class="panel-title"><span class="panel-icon">⚙</span> 模型设置</div>
            <div class="speed-row">
              <span class="speed-label">打字模型</span>
              <select v-model="typistId" class="model-select" :disabled="busy || mode === 'stable'" @change="applyTypistTiming">
                <option value="auto">自动按速度切换（默认）</option>
                <option v-for="t in humanTypists" :key="t.id" :value="t.id">
                  {{ t.name }} · 基础 {{ t.anchorMs }}ms · 最低 {{ t.minDelay }}ms
                </option>
              </select>
            </div>
            <div v-if="mode === 'natural'" class="speed-row model-error-row">
              <span class="speed-label">手动错误率（%）</span>
              <input type="number" v-model.number="errorPercent" min="0" :max="MAX_ERROR_PERCENT" step="0.5"
                class="num-input" :disabled="busy" placeholder="自动" />
            </div>
            <p class="panel-note" v-if="mode === 'natural'">
              手动错误率最高 {{ MAX_ERROR_PERCENT }}%，超出会自动限制；留空跟随模型。固定模型只固定习惯类型，每轮仍会变化。
            </p>
          </div>

          <div class="panel">
            <div class="panel-title"><span class="panel-icon">⏱</span> 速度设置</div>
            <div class="speed-row">
              <span class="speed-label">基础间隔 ms/字</span>
              <input type="number" v-model.number="delay" :min="delayFloor" max="5000" class="num-input" :disabled="busy" />
            </div>
            <input type="range" :min="delayFloor" max="1000" v-model.number="delay" class="slider" :disabled="busy" />
            <div class="preset-row">
              <button class="preset-btn" @click="delay = 300" :disabled="busy">慢 300ms</button>
              <button class="preset-btn" @click="delay = 220" :disabled="busy">中 220ms</button>
              <button class="preset-btn" @click="delay = delayFloor" :disabled="busy">快 {{ delayFloor }}ms</button>
            </div>
            <p v-if="mode !== 'stable'" class="panel-note">
              <template v-if="typistId === 'auto'">自动模式最低 {{ naturalMinDelay }}ms/字，并按速度匹配打字员。</template>
              <template v-else>{{ selectedTypist?.name }}：基础 {{ selectedTypist?.anchorMs }}ms/字，最低 {{ delayFloor }}ms/字。</template>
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
                class="preset-btn wide"
                :disabled="busy || !stats.chars || !(targetMinutes > 0) || solving"
                @click="applyTargetDuration"
              >{{ solving ? '规划中…' : '按这个时长自动定速度' }}</button>
              <p class="panel-note" v-if="durationHint">{{ durationHint }}</p>
            </div>
          </div>

          <div class="panel">
            <div class="panel-title"><span class="panel-icon">▶</span> 启动设置</div>
            <div class="speed-row">
              <span class="speed-label">倒计时秒数</span>
              <input type="number" v-model.number="countdownSecs" min="1" max="60" class="num-input" />
            </div>
            <label class="typo-check">
              <input type="checkbox" v-model="hideWhileTyping" :disabled="busy" />
              打字时隐藏窗口到托盘
            </label>
            <p class="panel-note">默认保持软件可见；开始后切到目标输入框。未识别到目标时不会发送按键，并会在这里提示。</p>
          </div>

          <div class="panel">
            <div class="panel-title"><span class="panel-icon">🛡</span> 安全控制</div>
            <div class="check-item"><span class="check-dot"></span>每个字符校验目标窗口</div>
            <div class="check-item"><span class="check-dot"></span>按住 Ctrl / Alt / Win 自动暂停</div>
            <div class="check-item"><span class="check-dot"></span>ESC 停止 · F8 暂停 / 继续</div>
            <div class="check-item"><span class="check-dot"></span>注入被拦截立即停止，不会漏字</div>
          </div>
        </aside>
      </main>

      <footer class="app-footer">
        <div class="progress-track">
          <div class="progress-fill" :style="{ width: stats.progress + '%' }"></div>
        </div>
        <div class="footer-body">
          <div class="footer-info">
            <div class="footer-status">{{ footerStatus }}</div>
            <div class="footer-hint">
              ESC 停止并重置 · F8 暂停 / 继续 · ▾ 收进托盘 · ✕ 退出
            </div>
          </div>
          <div class="action-row">
            <template v-if="['READY', 'STOPPED', 'DONE', 'ERROR'].includes(status)">
              <button class="btn-start" @click="handleStart">▶ 开始输入</button>
            </template>
            <template v-if="status === 'COUNTDOWN'">
              <button class="btn-stop" @click="handleCancelCountdown">取消</button>
            </template>
            <template v-if="status === 'TYPING'">
              <button class="btn-pause" @click="handlePause">⏸ 暂停</button>
              <button class="btn-stop" @click="handleStop">■ 停止</button>
            </template>
            <template v-if="status === 'PAUSED'">
              <button class="btn-start" @click="handleResume">▶ 继续</button>
              <button class="btn-stop" @click="handleStop">■ 停止</button>
            </template>
          </div>
        </div>
      </footer>
    </div>

    <Transition name="overlay">
      <div v-if="showOverlay" class="overlay" @click.self="handleCancelCountdown">
        <div class="overlay-card">
          <div class="cd-num">{{ countdownRemaining }}</div>
          <div class="cd-title">请切换到目标输入框</div>
          <div class="cd-sub">ESC 取消 · 最后一秒即将开始输入</div>
          <button class="btn-cancel" @click="handleCancelCountdown">取消倒计时</button>
        </div>
      </div>
    </Transition>

    <input ref="fileInput" type="file" accept=".txt" style="display:none" @change="onFileChange" />
  </div>
</template>

<style scoped>
/* ── Reset & root ─────────────────────────────── */
#root {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background: #111111;
  color: #f2f2f2;
  font-family: 'Microsoft YaHei UI', 'Segoe UI', sans-serif;
  overflow: hidden;
}

/* ── Title bar ────────────────────────────────── */
.titlebar {
  display: flex;
  align-items: center;
  height: 28px;
  background: #0d0d0d;
  flex-shrink: 0;
}
.titlebar-drag {
  flex: 1;
  height: 100%;
  -webkit-app-region: drag;
}
.titlebar-btns {
  display: flex;
  -webkit-app-region: no-drag;
}
.tb-btn {
  width: 46px;
  height: 28px;
  border: none;
  background: transparent;
  color: #8a8a8a;
  font-size: 12px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.tb-btn:hover { background: #2a2a2a; color: #f2f2f2; }
.tb-close:hover { background: #c42b1c; color: #fff; }

/* ── Shell ────────────────────────────────────── */
.shell {
  flex: 1;
  display: flex;
  flex-direction: column;
  border: 1px solid #2a2a2a;
  border-top: none;
  background: #151515;
  overflow: hidden;
}

/* ── Header ───────────────────────────────────── */
.app-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 68px;
  padding: 0 20px;
  background: #111111;
  border-bottom: 1px solid #2a2a2a;
  flex-shrink: 0;
}
.logo-area {
  display: flex;
  align-items: center;
  gap: 12px;
}
.logo-icon {
  width: 40px;
  height: 40px;
  border-radius: 14px;
  background: #00c9a7;
  color: #111111;
  display: grid;
  place-items: center;
  font-size: 18px;
  font-weight: 700;
  flex-shrink: 0;
}
h1 {
  font-size: 17px;
  font-weight: 600;
  letter-spacing: -0.3px;
  margin: 0;
}
.ver {
  font-size: 12px;
  color: #00c9a7;
  font-weight: 700;
  vertical-align: 2px;
}
.sub {
  font-size: 12px;
  color: #8a8a8a;
  margin: 0;
}

/* Status badge */
.badge {
  padding: 5px 14px;
  border-radius: 999px;
  border: 1px solid;
  font-size: 13px;
  font-weight: 500;
}
.badge-ready     { background: rgba(113,113,122,0.15); color: #d4d4d8; border-color: #52525b; }
.badge-countdown { background: rgba(20,184,166,0.12); color: #5eead4; border-color: rgba(20,184,166,0.4); }
.badge-typing    { background: rgba(34,197,94,0.12);  color: #86efac; border-color: rgba(34,197,94,0.4); }
.badge-paused    { background: rgba(245,158,11,0.12); color: #fcd34d; border-color: rgba(245,158,11,0.4); }
.badge-stopped   { background: rgba(239,68,68,0.12);  color: #fca5a5; border-color: rgba(239,68,68,0.4); }
.badge-done      { background: rgba(34,197,94,0.15);  color: #4ade80; border-color: rgba(34,197,94,0.5); }

/* ── Main layout ──────────────────────────────── */
.app-main {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr 330px;
  overflow: hidden;
}

/* ── Text section ─────────────────────────────── */
.text-section {
  display: flex;
  flex-direction: column;
  padding: 16px 20px;
  background: #111111;
  border-right: 1px solid #2a2a2a;
  overflow-y: auto;
  gap: 12px;
}
.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.section-title { font-size: 14px; font-weight: 600; }
.section-sub { font-size: 12px; color: #8a8a8a; margin-top: 2px; }
.btn-row { display: flex; gap: 8px; }
.btn-outline {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 12px;
  background: #1a1a1a;
  border: 1px solid #2a2a2a;
  border-radius: 8px;
  color: #d4d4d4;
  font-size: 12px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.btn-outline:hover { background: #2a2a2a; border-color: #3a3a3a; }
.icon { font-style: normal; }

.text-area {
  flex: 1;
  min-height: 200px;
  resize: none;
  background: #151515;
  border: 1px solid #2a2a2a;
  border-radius: 14px;
  padding: 14px 16px;
  font-size: 14px;
  line-height: 1.8;
  color: #e8e8e8;
  font-family: inherit;
  outline: none;
  transition: border-color 0.2s;
}
.text-area:focus { border-color: #00c9a7; }
.text-area::placeholder { color: #555; }
.text-area[readonly] { opacity: 0.7; cursor: default; }

/* Stats grid */
.stats-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
  flex-shrink: 0;
}
.stat-card {
  background: #1a1a1a;
  border: 1px solid #2a2a2a;
  border-radius: 12px;
  padding: 10px 12px;
}
.stat-label { font-size: 11px; color: #8a8a8a; }
.stat-value { font-size: 17px; font-weight: 600; margin-top: 2px; }

/* Run info / error */
.run-card {
  background: #1a1a1a;
  border: 1px solid #2a2a2a;
  border-left: 3px solid #00c9a7;
  border-radius: 10px;
  padding: 10px 12px;
  flex-shrink: 0;
}
.run-warn { border-left-color: #d97706; }
.run-line { display: flex; gap: 10px; font-size: 12px; margin-bottom: 3px; }
.run-key { color: #8a8a8a; flex-shrink: 0; width: 60px; }
.run-val { color: #d4d4d4; word-break: break-all; }
.run-reason { font-size: 11px; color: #8a8a8a; line-height: 1.5; margin-top: 5px; }

.err-card {
  background: rgba(239,68,68,0.08);
  border: 1px solid rgba(239,68,68,0.35);
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 12px;
  color: #fca5a5;
  line-height: 1.6;
  flex-shrink: 0;
}

/* Preview card */
.preview-card {
  background: #1a1a1a;
  border: 1px solid #2a2a2a;
  border-radius: 14px;
  padding: 12px 14px;
  flex-shrink: 0;
}
.preview-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.preview-title { font-size: 13px; font-weight: 500; color: #d4d4d4; }
.preview-pos { font-size: 11px; color: #8a8a8a; }
.preview-content {
  background: #111111;
  border: 1px solid #2a2a2a;
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 13px;
  color: #b0b0b0;
  min-height: 40px;
  word-break: break-all;
}
.preview-label { color: #00c9a7; }

/* ── Sidebar ──────────────────────────────────── */
.sidebar {
  display: flex;
  flex-direction: column;
  padding: 10px;
  gap: 7px;
  background: #151515;
  overflow-y: auto;
}
.panel {
  background: #1a1a1a;
  border: 1px solid #2a2a2a;
  border-radius: 12px;
  padding: 10px 12px;
  flex-shrink: 0;
}
.panel-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 600;
  color: #d4d4d4;
  margin-bottom: 7px;
}
.panel-icon { color: #00c9a7; }
.panel-note {
  font-size: 11px;
  color: #8a8a8a;
  line-height: 1.5;
  margin-top: 8px;
}
.warn-note { color: #d1a04a; }

/* Mode buttons */
.mode-list { display: flex; flex-direction: column; gap: 6px; }
.mode-btn {
  text-align: left;
  background: #111111;
  border: 1px solid #2a2a2a;
  border-radius: 10px;
  padding: 10px 12px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
  color: #d4d4d4;
}
.mode-btn:hover { border-color: rgba(0,201,167,0.5); }
.mode-btn:disabled { opacity: 0.55; cursor: default; }
.mode-active { background: rgba(0,201,167,0.08); border-color: #00c9a7 !important; color: #fff; }
.mode-name { font-size: 13px; font-weight: 600; }
.mode-desc { font-size: 11px; color: #8a8a8a; margin-top: 3px; line-height: 1.4; }

.typo-check {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: #b0b0b0;
  margin-top: 8px;
  cursor: pointer;
}
.typo-check input { accent-color: #00c9a7; cursor: pointer; }

/* Speed */
.speed-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.speed-label { font-size: 12px; color: #8a8a8a; }
.duration-box { margin-top: 14px; padding-top: 12px; border-top: 1px solid #2a2a2a; }
.preset-btn.wide { width: 100%; margin-top: 8px; }
.num-input {
  width: 72px;
  height: 30px;
  background: #111111;
  border: 1px solid #2a2a2a;
  border-radius: 8px;
  color: #f2f2f2;
  font-size: 13px;
  text-align: center;
  outline: none;
  transition: border-color 0.15s;
}
.num-input:focus { border-color: #00c9a7; }
.model-select {
  width: 190px;
  height: 32px;
  background: #111111;
  border: 1px solid #2a2a2a;
  border-radius: 8px;
  color: #f2f2f2;
  font-size: 12px;
  padding: 0 8px;
  outline: none;
}
.model-select:focus { border-color: #00c9a7; }
.model-select:disabled { opacity: 0.55; }
.model-error-row { margin-top: 10px; }
.slider { width: 100%; accent-color: #00c9a7; cursor: pointer; }
.preset-row { display: grid; grid-template-columns: repeat(3,1fr); gap: 6px; margin-top: 8px; }
.preset-btn {
  height: 28px;
  background: #111111;
  border: 1px solid #2a2a2a;
  border-radius: 7px;
  color: #b0b0b0;
  font-size: 11px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.preset-btn:hover { border-color: #00c9a7; color: #f2f2f2; }

/* Safety checks */
.check-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #b0b0b0;
  margin-bottom: 6px;
}
.check-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #00c9a7;
  flex-shrink: 0;
}

/* ── Footer ───────────────────────────────────── */
.app-footer {
  background: #111111;
  border-top: 1px solid #2a2a2a;
  padding: 12px 20px 14px;
  flex-shrink: 0;
}
.progress-track {
  height: 4px;
  background: #2a2a2a;
  border-radius: 2px;
  overflow: hidden;
  margin-bottom: 10px;
}
.progress-fill {
  height: 100%;
  background: #00c9a7;
  border-radius: 2px;
  transition: width 0.25s ease;
}
.footer-body {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.footer-info { flex: 1; min-width: 0; }
.footer-status {
  font-size: 13px;
  color: #d4d4d4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.footer-hint { font-size: 11px; color: #666; margin-top: 3px; }
.action-row { display: flex; gap: 8px; flex-shrink: 0; }

/* Action buttons */
.btn-start, .btn-pause, .btn-stop {
  height: 40px;
  padding: 0 18px;
  border-radius: 10px;
  border: none;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
}
.btn-start { background: #00c9a7; color: #111111; }
.btn-start:hover { background: #00b092; }
.btn-pause { background: #d97706; color: #111111; }
.btn-pause:hover { background: #b45309; }
.btn-stop { background: #dc2626; color: #fff; }
.btn-stop:hover { background: #b91c1c; }

/* ── Countdown overlay ────────────────────────── */
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0,0,0,0.72);
  display: grid;
  place-items: center;
  z-index: 100;
}
.overlay-card {
  width: 340px;
  background: #1a1a1a;
  border: 1px solid #2a2a2a;
  border-radius: 24px;
  padding: 36px 32px;
  text-align: center;
}
.cd-num {
  font-size: 80px;
  font-weight: 700;
  color: #00c9a7;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.cd-title { font-size: 18px; font-weight: 600; margin-top: 20px; }
.cd-sub { font-size: 13px; color: #8a8a8a; margin-top: 8px; line-height: 1.5; }
.btn-cancel {
  margin-top: 24px;
  height: 38px;
  padding: 0 22px;
  border-radius: 10px;
  border: 1px solid #3a3a3a;
  background: #2a2a2a;
  color: #d4d4d4;
  font-size: 13px;
  cursor: pointer;
  transition: background 0.15s;
}
.btn-cancel:hover { background: #3a3a3a; }

/* Overlay transition */
.overlay-enter-active, .overlay-leave-active { transition: opacity 0.2s ease; }
.overlay-enter-active .overlay-card,
.overlay-leave-active .overlay-card { transition: transform 0.2s ease, opacity 0.2s ease; }
.overlay-enter-from { opacity: 0; }
.overlay-leave-to { opacity: 0; }
.overlay-enter-from .overlay-card { transform: scale(0.96) translateY(8px); opacity: 0; }
.overlay-leave-to .overlay-card { transform: scale(0.96) translateY(8px); opacity: 0; }

</style>
