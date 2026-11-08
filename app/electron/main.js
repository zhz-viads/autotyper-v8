'use strict'

const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog } = require('electron')
const path = require('path')
const { Worker } = require('worker_threads')

const { log } = require('./log')
const diagnostics = require('./diagnostics')
const C = require('./typer/control')
const { isEligibleTarget } = require('./typer/target')
// Pure scheduling maths, no FFI — safe to run on the main thread.
const { NATURAL_MIN_DELAY, MODE_ETA_FACTOR } = require('./typer/rhythm')
const { DurationClient } = require('./duration-client')
const durationClient = new DurationClient()
const { listStyles, DEFAULT_STYLE } = require('./typer/model/style-priors')
const { createProfile, describeConfidence, weakKeys } = require('./typer/model/profile')
const { fitOwnDelay } = require('./typer/model/fit')
const { createSession } = require('./typer/model/session')
const { createPace } = require('./typer/model/pace')
const { RandomSource } = require('./typer/model/random')
const calibration = require('./typer/model/calibration')
const storage = require('./typer/model/storage')
const { sanitize, describeCleanup } = require('./typer/model/text')

const isDev = process.env.ELECTRON_DEV === '1'

// Started only to write an environment report — no window, no tray, and in
// particular no single-instance lock: the usual reason somebody runs this is
// that a copy is already sitting in the tray misbehaving, and the lock would
// make the check quit before it checked anything.
const SELF_CHECK = diagnostics.isSelfCheck(process.argv)
if (SELF_CHECK) app.disableHardwareAcceleration()

// A crash used to be completely silent: the window vanished and that was the
// entire diagnosis available to the person it happened to.
process.on('uncaughtException', (err) => {
  log('UNCAUGHT', { err })
  if (SELF_CHECK) return
  try {
    dialog.showErrorBox('自动打字器 v8 遇到未处理的错误',
      `${String((err && err.stack) || err)}\n\n详细日志已写入：\n${require('./log').logPath()}\n\n` +
      '可以双击程序文件夹里的「环境检查.bat」生成一份报告发回给作者。')
  } catch { /* the dialog itself can fail during shutdown */ }
})
const WORKER_PATH = path.join(__dirname, 'typer', 'worker.js')
const ICON_PATH = path.join(__dirname, '..', 'icon.png')

// The name shown in the title bar and the tray, in one place. It used to be
// spelled out at four call sites, which is how the window, the tooltip and the
// packaged exe drift apart from each other. Renaming for a release is this line
// plus package.json plus make-lnk-*.ps1 — and nothing else.
const APP_LABEL = '自动打字器 v8'

let mainWindow = null
let tray = null
let worker = null
let control = null
let ctl = null
let trayTimer = null
let targetWindowTimer = null
let lastTargetWindow = ''
let isQuitting = false
let hideWhileTyping = false

// ── Window ──────────────────────────────────────────────────────────────────

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 860,
    minHeight: 620,
    backgroundColor: '#0a0e14',
    frame: false,
    show: false,
    title: APP_LABEL,
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow.show())

  // The window only ever shows the bundled UI. A file dropped on it used to
  // navigate the frameless window to that file — the UI vanished, and a dropped
  // page would have inherited the preload bridge that starts typing.
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault())
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  // The cross is an ordinary exit. The separate down-arrow remains the one
  // explicit way to keep the app running in the tray.
  mainWindow.on('close', () => { if (!isQuitting) quitApp() })

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173')
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  }
}

function showWindow() {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

// ── Tray ────────────────────────────────────────────────────────────────────

function buildTrayMenu() {
  const typing = ctl ? Atomics.load(ctl, C.IDX_STATE) === C.STATE_TYPING : false
  const paused = ctl ? Atomics.load(ctl, C.IDX_STATE) === C.STATE_PAUSED : false

  return Menu.buildFromTemplate([
    { label: '显示主窗口', click: showWindow },
    { label: '环境检查…', click: () => diagnostics.openDiagnostics() },
    { type: 'separator' },
    { label: '暂停', enabled: typing, click: () => setPause(C.PAUSE_UI) },
    { label: '继续', enabled: paused, click: () => setPause(C.PAUSE_NONE) },
    { label: '停止输入', enabled: typing || paused, click: stopTyping },
    { type: 'separator' },
    { label: '退出', click: quitApp },
  ])
}

function createTray() {
  const image = nativeImage.createFromPath(ICON_PATH)
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image)
  tray.setToolTip(APP_LABEL)
  tray.on('click', showWindow)
  refreshTray()
}

function refreshTray() {
  if (!tray || tray.isDestroyed()) return
  tray.setContextMenu(buildTrayMenu())

  if (!ctl) { tray.setToolTip(`${APP_LABEL} · 就绪`); return }
  const state = Atomics.load(ctl, C.IDX_STATE)
  const typed = Atomics.load(ctl, C.IDX_TYPED)
  const total = Atomics.load(ctl, C.IDX_TOTAL)
  const label = {
    [C.STATE_TYPING]: '正在输入',
    [C.STATE_PAUSED]: '已暂停',
    [C.STATE_DONE]: '输入完成',
    [C.STATE_STOPPED]: '已中止',
    [C.STATE_ERROR]: '出错',
  }[state] || '就绪'
  tray.setToolTip(total > 0 ? `${APP_LABEL} · ${label} ${typed}/${total}` : `${APP_LABEL} · ${label}`)
}

function startTrayTimer() {
  stopTrayTimer()
  trayTimer = setInterval(refreshTray, 500)
}

function stopTrayTimer() {
  if (trayTimer) { clearInterval(trayTimer); trayTimer = null }
}

function stopTargetWindowMonitor() {
  if (targetWindowTimer) { clearInterval(targetWindowTimer); targetWindowTimer = null }
  lastTargetWindow = ''
}

function publishTargetWindow(w, monitor = true, force = false) {
  try {
    const hwndNum = w.GetForegroundWindow()
    const currentHwnd = String(hwndNum || 0)
    const currentTitle = hwndNum ? w.windowTitle(hwndNum) : ''
    const signature = `${currentHwnd}\0${currentTitle}`
    if (!force && signature === lastTargetWindow) return
    lastTargetWindow = signature
    send('window-changed', { monitor, currentHwnd, currentTitle })
  } catch { /* target safety remains enforced inside the worker */ }
}

function startTargetWindowMonitor(w) {
  stopTargetWindowMonitor()
  publishTargetWindow(w)
  targetWindowTimer = setInterval(() => publishTargetWindow(w), 250)
}

// ── Typing worker ───────────────────────────────────────────────────────────

const pendingDisposals = new Set()
let startGeneration = 0
async function releaseTerminatedShift() {
  try {
    const w = require('./typer/win32')
    // Either Shift may be the one held; a key-up for a key that is up does nothing.
    const ups = [0x2a, 0x36].map((scan) => w.keyInput(0, scan, w.KEYEVENTF_SCANCODE | w.KEYEVENTF_KEYUP))
    for (let attempt = 0; attempt < 5; attempt++) {
      if (w.sendInputs(ups) === ups.length) return true
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 15 * 2 ** attempt))
    }
  } catch (err) { log('SHIFT_RELEASE_FALLBACK_ERROR', { err }) }
  log('SHIFT_RELEASE_FALLBACK_FAILED')
  send('typing-error', { message: '强制停止后 Shift 抬起失败；请手动按一下 Shift，确认目标窗口状态。' })
  return false
}
function disposeWorker() {
  let disposal = Promise.resolve()
  stopTrayTimer()
  stopTargetWindowMonitor()
  if (worker) {
    const w = worker
    worker = null
    w.removeAllListeners()
    disposal = require('./worker-lifecycle').stopAndDispose(w, ctl, 1000, releaseTerminatedShift)
    pendingDisposals.add(disposal)
    disposal.finally(() => pendingDisposals.delete(disposal))
  }
  control = null
  ctl = null
  refreshTray()
  return Promise.all([...pendingDisposals])
}

function setPause(value) {
  if (!ctl) return
  Atomics.store(ctl, C.IDX_PAUSE, value)
  refreshTray()
}

function stopTyping() {
  const generation = ++startGeneration
  if (ctl) Atomics.store(ctl, C.IDX_STOP, 1)

  // The worker normally acknowledges with 'stopped' within ~25ms; this is the
  // backstop for a wedged one. It has to remember *which* worker it was asked
  // to kill — otherwise stopping and immediately starting again would let this
  // timer terminate the fresh run.
  const doomed = worker
  setTimeout(async () => {
    if (!doomed || worker !== doomed) return
    const snapshot = { typed: ctl ? Atomics.load(ctl, C.IDX_TYPED) : 0, total: ctl ? Atomics.load(ctl, C.IDX_TOTAL) : 0, forced: true }
    const cleanup = await disposeWorker()
    if (cleanup.includes(false)) { if (hideWhileTyping) showWindow(); return }
    if (worker || generation !== startGeneration) return // Include a new start still awaiting disposal.
    send('typing-stopped', snapshot)
    if (hideWhileTyping) showWindow()
  }, 1500)
}

async function startTyping(opts) {
  const generation = ++startGeneration
  const cleanup = await disposeWorker()
  if (cleanup.includes(false)) { showWindow(); return }
  if (generation !== startGeneration || isQuitting) return

  // Load the native keyboard bridge only when a run starts. Security software
  // sometimes quarantines koffi.node on another PC; requiring it at process
  // startup used to kill Electron before the window could explain the problem.
  let w
  try {
    w = require('./typer/win32')
  } catch (err) {
    log('KOFFI_LOAD_FAIL', { err })
    send('typing-error', {
      message: '键盘组件未能加载，程序界面仍可使用，但现在无法开始输入。安全软件可能隔离了 koffi.node；请重新完整解压程序文件夹，不要只复制 exe，并检查安全软件的隔离记录。可以双击程序文件夹里的「环境检查.bat」生成一份报告。',
      typed: 0,
      total: Array.from(String(opts.text || '')).length,
    })
    showWindow()
    return
  }

  control = C.createControl()
  ctl = new Int32Array(control)

  hideWhileTyping = opts.hideWhileTyping === true
  const personal = selectedPersonalProfile(opts.mode, opts.usePersonalModel)

  const selfHwnds = []
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      const buf = mainWindow.getNativeWindowHandle()
      selfHwnds.push(String(buf.readBigUInt64LE(0)), String(buf.readUInt32LE(0)))
    } catch { /* handle shape differs by platform; not fatal */ }
  }

  // Remember a real target before hiding. Windows focus handoff is not
  // instantaneous on every machine, so the worker uses this as an identity
  // hint and then independently confirms that it stays foreground.
  let targetHint = null
  try {
    const hwndNum = w.GetForegroundWindow()
    const sample = { hwnd: String(hwndNum || 0), title: w.windowTitle(hwndNum) }
    if (isEligibleTarget(sample, selfHwnds)) targetHint = sample
  } catch { /* the worker will perform the authoritative acquisition */ }

  log('TYPING_REQUEST', {
    chars: Array.from(String(opts.text || '')).length,
    mode: opts.mode,
    inject: opts.inject,
    hide: hideWhileTyping,
    hint: targetHint ? targetHint.title : '(无：点开始时前台窗口是本程序)',
  })

  if (hideWhileTyping && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide()
  }

  worker = new Worker(WORKER_PATH, { workerData: { control } })
  const self = worker

  worker.on('message', (msg) => {
    if (self !== worker) return // a late message from a worker we already replaced

    switch (msg.type) {
      case 'ready':
        // Give focus a moment to settle after hiding our own window before the
        // worker samples the foreground window.
        setTimeout(() => {
          if (self !== worker) return
          self.postMessage({
            type: 'start',
            text: opts.text,
            opts: {
              ...opts,
              personal,
              selfHwnds,
              targetHwndHint: targetHint && targetHint.hwnd,
              targetTitleHint: targetHint && targetHint.title,
            },
          })
          startTrayTimer()
        }, hideWhileTyping ? 220 : 60)
        break

      case 'started':
        log('TYPING_STARTED', {
          target: msg.targetTitle,
          waitMs: msg.targetAcquire && msg.targetAcquire.waitMs,
          usedHint: msg.targetAcquire && msg.targetAcquire.usedHint,
          inject: msg.inject && msg.inject.mode,
          reason: msg.inject && msg.inject.reason,
          ime: msg.ime && msg.ime.open,
          total: msg.total,
          seed: msg.seed,
          estimateMs: Number.isFinite(msg.estimateMs) ? Math.round(msg.estimateMs) : undefined,
        })
        send('typing-started', msg)
        startTargetWindowMonitor(w)
        refreshTray()
        break

      case 'progress':
        send('typing-progress', {
          typed: msg.typed,
          total: msg.total,
          line: msg.line,
          remainingMs: msg.remainingMs,
          elapsedMs: msg.elapsedMs,
          activity: msg.activity,
          pending: msg.pending,
          ahead: msg.ahead,
        })
        break

      case 'paused':
        send('typing-paused', { reason: msg.reason, message: msg.message, userPaused: msg.userPaused })
        refreshTray()
        break

      case 'window-changed':
        publishTargetWindow(w, false, true)
        send('typing-paused', { reason: msg.reason, message: msg.message, userPaused: msg.userPaused })
        refreshTray()
        break

      case 'resumed':
        publishTargetWindow(w, true, true)
        send('typing-resumed', { inject: msg.inject, ime: msg.ime })
        refreshTray()
        break

      case 'done':
        log('TYPING_DONE', { typed: msg.typed, total: msg.total, elapsedMs: msg.elapsedMs, stats: msg.stats, timing: msg.timing })
        send('typing-done', { typed: msg.typed, total: msg.total, elapsedMs: msg.elapsedMs, stats: msg.stats })
        if (hideWhileTyping) showWindow()
        disposeWorker()
        break

      case 'stopped':
        log('TYPING_STOPPED', { typed: msg.typed, total: msg.total, timing: msg.timing })
        send('typing-stopped', { typed: msg.typed, total: msg.total, midCorrection: !!msg.midCorrection })
        if (hideWhileTyping) showWindow()
        disposeWorker()
        break

      case 'error':
        // The single most valuable line in the log: this is what "opens fine
        // but types nothing" actually looks like from the inside.
        log('TYPING_ERROR', { message: msg.message, typed: msg.typed, total: msg.total })
        send('typing-error', { message: msg.message, typed: msg.typed, total: msg.total })
        // Always, not only when hide-while-typing was ticked: the user may have
        // sent the window to the tray by hand, and an error nobody can see looks
        // exactly like "pressed start, nothing happened".
        showWindow()
        disposeWorker()
        break
    }
  })

  worker.on('error', (err) => {
    if (self !== worker) return
    const raw = String((err && err.stack) || err)
    log('WORKER_ERROR', { err: raw })
    const message = /koffi|\.node|cannot find module/i.test(raw)
      ? '键盘组件在启动输入时被拦截或缺失。请重新完整解压程序文件夹，不要只复制 exe，并检查安全软件是否隔离了 koffi.node。'
      : raw
    send('typing-error', { message })
    showWindow()
    disposeWorker()
  })

  worker.on('exit', () => {
    if (self === worker) disposeWorker()
  })
}

// ── Countdown escape ────────────────────────────────────────────────────────
//
// The countdown runs in the renderer before any worker exists, and the renderer
// only receives ESC while its own window has focus — but the countdown is when
// the user has been told to click into the target. Without this an ESC pressed
// there was lost and typing started anyway.

let countdownEscTimer = null

function unwatchCountdownEscape() {
  if (countdownEscTimer) { clearInterval(countdownEscTimer); countdownEscTimer = null }
}

function watchCountdownEscape() {
  unwatchCountdownEscape()
  let w
  try {
    w = require('./typer/win32')
  } catch {
    return false // startTyping reports the missing keyboard component itself
  }
  // Rising edge only, so an ESC already held when the countdown begins does
  // not cancel it the instant it starts.
  let wasDown = w.isKeyDown(w.VK.ESCAPE)
  countdownEscTimer = setInterval(() => {
    const down = w.isKeyDown(w.VK.ESCAPE)
    if (down && !wasDown) {
      unwatchCountdownEscape()
      send('countdown-escape')
      return
    }
    wasDown = down
  }, 40)
  return true
}

// ── IPC ─────────────────────────────────────────────────────────────────────

ipcMain.handle('countdown-escape-watch', () => watchCountdownEscape())
ipcMain.handle('countdown-escape-unwatch', () => unwatchCountdownEscape())
ipcMain.handle('start-typing', (_e, opts) => {
  unwatchCountdownEscape()
  return startTyping(opts)
})
ipcMain.handle('stop-typing', () => stopTyping())
ipcMain.handle('pause-typing', () => setPause(C.PAUSE_UI))
ipcMain.handle('resume-typing', () => setPause(C.PAUSE_NONE))
ipcMain.handle('win-minimize', () => mainWindow?.minimize())
ipcMain.handle('win-hide', () => mainWindow?.hide())
// Go through BrowserWindow.close() so both the frameless cross and a native
// close request follow the same full-exit lifecycle.
ipcMain.handle('win-close', () => mainWindow?.close())
ipcMain.handle('app-version', () => app.getVersion())

// The engine owns its limits; the UI asks rather than keeping its own copy.
// modeEtaFactor is here because the renderer used to carry a duplicate of it,
// which meant retuning a mode in the planner left the UI quoting the old number
// with nothing to catch it.
ipcMain.handle('engine-limits', () => ({
  naturalMinDelay: NATURAL_MIN_DELAY,
  modeEtaFactor: MODE_ETA_FACTOR,
}))

// ── Typing model ────────────────────────────────────────────────────────────
//
// The renderer never constructs a profile itself — it asks. That keeps the one
// copy of the model in the engine, where the tests are, and means the UI cannot
// drift out of step with what will actually be typed.

function profileDir() { return app.getPath('userData') }

/**
 * The stored profile, with the delay setting that types at its own speed.
 * A profile saved before that was solved for gets it once, here, and keeps it.
 */
function loadPersonal() {
  const dir = profileDir()
  const personal = storage.load(dir)
  if (personal && !(personal.ownDelay > 0)) {
    try {
      const own = fitOwnDelay(personal)
      if (own > 0) storage.save(dir, { ...personal, ownDelay: own })
      return { ...personal, ownDelay: own }
    } catch (error) {
      console.warn('[model] own-pace fit failed:', error.message)
    }
  }
  return personal
}

function selectedPersonalProfile(mode, selected) {
  return mode === 'natural' && selected === true ? loadPersonal() : null
}

/** The three built-in styles: names and one-liners, no parameters. */
ipcMain.handle('model-styles', () => ({ styles: listStyles(), defaultStyle: DEFAULT_STYLE }))

/**
 * What the app knows about this user so far.
 * `confidence` is how much of the next run comes from them rather than a style.
 */
function personalSummary(personal) {
  const averageMsPerChar = personal?.averageMsPerChar || null
  const motorMsPerChar = personal?.motorMean || null
  // A speed the person chose for "use my speed" wins over the measured one;
  // the measured ownDelay stays the model's reference pace either way.
  const ownDelay = personal?.preferredDelay || personal?.ownDelay || motorMsPerChar
  return {
    hasProfile: !!personal,
    sessions: personal?.sessions || 0,
    updated: personal?.updated || null,
    ...describeConfidence(personal?.keys || 0),
    stats: personal ? {
      averageMsPerChar,
      charsPerMinute: averageMsPerChar === null ? null : 60000 / averageMsPerChar,
      motorMsPerChar,
      recommendedDelay: ownDelay === null ? null
        : Math.min(5000, Math.max(NATURAL_MIN_DELAY, Math.round(ownDelay))),
      typoRate: personal.typoRate ?? null,
      pauseRate: personal.thinkingRate ?? null,
      pauseMedianMs: personal.pauseMedian ?? null,
      dwellMeanMs: personal.dwellMean ?? null,
      weakKeys: weakKeys(personal.keyStats),
      spaceBeforePunct: personal.punctSpace ? personal.punctSpace[1] / personal.punctSpace[0] : null,
      enterPauseMs: personal.enterPause ?? null,
      enterLeadMs: personal.enterLead ?? null,
    } : null,
  }
}

ipcMain.handle('model-personal', () => personalSummary(loadPersonal()))

/**
 * A preview of the typist a run would use — for the UI to show what it is about
 * to do without starting it. Drawn from a fresh seed each time, exactly as a
 * real run would be, so what is shown is a fair sample rather than a fixed
 * example.
 */
ipcMain.handle('model-preview', (_e, { styleId, targetMotorMs, seed } = {}) => {
  const rng = new RandomSource(Number.isFinite(seed) ? seed : undefined)
  const personal = storage.load(profileDir())
  const profile = createProfile({ styleId, personal, rng })
  const session = createSession(profile, rng)
  const pace = createPace({ session, targetMotorMs, rng })
  return {
    seed: rng.seed,
    styleId: profile.styleId,
    source: profile.source,
    confidence: profile.confidence,
    naturalMotorMs: session.motorMean,
    targetMotorMs: pace.targetMotorMs,
    floored: pace.floored,
    scales: {
      motor: pace.motorScale,
      hold: pace.holdScale,
      pause: pace.pauseScale,
      longThink: pace.longThinkScale,
    },
    traits: profile.traits,
    behaviour: {
      typoRate: session.typoRate,
      thinkingRate: session.thinkingRate,
      localVariance: session.localVariance,
      fatigue: session.fatigue,
      burstRate: session.burstRate,
      errorMix: session.errorMix,
    },
  }
})

/**
 * Fold a calibration sitting into the personal model.
 *
 * Takes the raw keystroke record, not a summary: what counts as a pause and
 * what counts as a mistake is a modelling decision, and it belongs on this side
 * where it is tested, not in the UI.
 */
ipcMain.handle('model-calibrate', (_e, sample) => {
  try { storage.validateSample(sample) } catch (error) {
    return { ok: false, reason: error.message }
  }
  const result = calibration.measure(sample)
  if (!result.ok) return { ok: false, reason: result.reason, quality: result.quality }

  const dir = profileDir()
  const merged = calibration.merge(storage.load(dir), result.profile)
  // Re-solved on every sitting: the speed it answers for has just moved.
  try { merged.ownDelay = fitOwnDelay(merged) ?? undefined } catch (error) {
    delete merged.ownDelay
    console.warn('[model] own-pace fit failed:', error.message)
  }
  storage.save(dir, merged)
  try { storage.saveSample(dir, sample) } catch (error) {
    console.warn('[model] could not keep the training sitting:', error.message)
  }

  return { ok: true, quality: result.quality, ...personalSummary(merged) }
})

ipcMain.handle('model-forget', () => ({ cleared: storage.clear(profileDir()) }))

// "How fast do I have to type to finish this in 20 minutes?" — and, with no
// target given, "how fast can this possibly go?". Same planner the worker uses,
// so the answer is the schedule that will actually run, not an approximation.
ipcMain.handle('plan-duration', (_e, { text, mode, inject, typoRate, targetMs, delayRange, cleanHidden, seed, usePersonalModel }) => {
  // Same cleanup the worker will do, or the estimate is for a longer string
  // than the one that gets typed.
  const chars = Array.from(sanitize(text, { enabled: cleanHidden !== false }).text)
  if (chars.length === 0) return null
  // Mistakes and their corrections are part of the run, so they are part of the
  // answer: at a 10% error rate they are roughly a fifth of the total.
  // The renderer sends the seed the next run will use. Without it the solver
  // quoted a fixed person while the run drew a random one, and the finish time
  // was routinely ±20% off.
  const lane = `${_e.sender.id}:${targetMs > 0 ? 'solve' : delayRange?.min === delayRange?.max ? 'preview' : 'bounds'}`
  return durationClient.request(lane, { chars, opts: {
    mode,
    inject,
    typo: mode === 'natural',
    typoRate: Number.isFinite(typoRate) ? typoRate : undefined,
    personal: selectedPersonalProfile(mode, usePersonalModel),
    seed: Number.isInteger(seed) ? seed >>> 0 : undefined,
  }, targetMs, delayRange })
})

// What the cleanup would change, without typing anything. Lets the UI warn
// before the run rather than report after it — the whole class of problem here
// is that the user cannot see these characters, so being told afterwards that
// eleven of them were removed is not much of an explanation.
ipcMain.handle('inspect-text', (_e, { text, cleanHidden } = {}) => {
  const result = sanitize(text, { enabled: cleanHidden !== false })
  return {
    total: result.total,
    text: result.text,
    changes: result.changes,
    lines: describeCleanup(result.changes),
    length: Array.from(String(text ?? '')).length,
    cleanLength: Array.from(result.text).length,
  }
})

// ── Lifecycle ───────────────────────────────────────────────────────────────

let quitPromise = null
let quitReady = false
function quitApp() {
  if (quitPromise) return quitPromise
  isQuitting = true
  unwatchCountdownEscape()
  if (ctl) Atomics.store(ctl, C.IDX_STOP, 1)
  quitPromise = Promise.all([disposeWorker(), durationClient.close()]).then(([cleanup]) => {
    if (cleanup.includes(false)) {
      isQuitting = false
      quitPromise = null
      showWindow()
      return
    }
    if (tray && !tray.isDestroyed()) { tray.destroy(); tray = null }
    quitReady = true
    app.quit()
  })
  return quitPromise
}

ipcMain.handle('open-diagnostics', () => { diagnostics.openDiagnostics() })

if (SELF_CHECK) {
  // Report and leave. Nothing is shown, nothing is left running.
  app.whenReady().then(() => {
    const code = diagnostics.runSelfCheck(process.argv)
    app.exit(code)
  })
} else if (!app.requestSingleInstanceLock()) {
  // A second launch just surfaces the running instance instead of starting a
  // rival typing loop.
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--diagnose')) diagnostics.openDiagnostics()
    else showWindow()
  })

  app.whenReady().then(() => {
    log('APP_START', { version: app.getVersion(), exe: app.getPath('exe'), dev: isDev })
    createWindow()
    createTray()
    // 环境检查.bat offers this as the "show me the window" option, so the
    // graphical check is reachable without first getting the main UI working.
    if (process.argv.includes('--diagnose')) diagnostics.openDiagnostics()
  })

  // Closing starts graceful shutdown; hiding to tray is a separate UI action.
  app.on('window-all-closed', () => {})

  app.on('before-quit', (event) => {
    if (quitReady) return
    event.preventDefault()
    quitApp()
  })
}
