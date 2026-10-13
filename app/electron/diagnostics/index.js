'use strict'

// The two front doors onto `checks.js`.
//
//   openDiagnostics()  a window the user can read, with the one check that
//                      needs a focused text box: the real injection test.
//   runSelfCheck()     no window at all, for 环境检查.bat to call when the
//                      main program is not cooperating.
//
// The window is deliberately its own BrowserWindow with its own HTML rather
// than a tab inside the Vue app: the whole feature exists for machines where
// something is wrong, and the fewer moving parts between the user and the
// answer, the better. It also keeps this out of `src/`, which is owned by the
// other agent working on this project.

const fs = require('fs')
const path = require('path')
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')

const checks = require('./checks')
const { log, tail, logPath } = require('../log')

const PANEL = path.join(__dirname, 'panel.html')
const PRELOAD = path.join(__dirname, 'preload.js')
const ICON_PATH = path.join(__dirname, '..', '..', 'icon.png')

let win = null
let wired = false

// Injection results live here rather than in the page so that every rebuild of
// the report — including the text the user copies out — carries them. The
// alternative was formatting the report in the renderer, which is how a report
// and the thing it describes drift apart.
const injectionResults = new Map()

/** Folder the exe lives in — what the user actually extracted. */
function appDir() {
  try {
    if (app.isPackaged) return path.dirname(app.getPath('exe'))
  } catch { /* before ready, or not an app context */ }
  return path.join(__dirname, '..', '..')
}

function isPackaged() {
  try { return !!app.isPackaged } catch { return false }
}

function userDataDir() {
  try { return app.getPath('userData') } catch { return '' }
}

function selfHwnds() {
  const list = []
  for (const bw of BrowserWindow.getAllWindows()) {
    try {
      const buf = bw.getNativeWindowHandle()
      list.push(String(buf.readBigUInt64LE(0)), String(buf.readUInt32LE(0)))
    } catch { /* handle shape differs by platform */ }
  }
  return list
}

function buildReport(extra = []) {
  const injection = [...injectionResults.values()].map((raw) => checks.describeInjectionTest(raw))
  return checks.collect({
    appDir: appDir(),
    userDataDir: userDataDir(),
    version: safeVersion(),
    packaged: isPackaged(),
    selfHwnds: selfHwnds(),
    extra: [...injection, ...extra],
  })
}

function safeVersion() {
  try { return app.getVersion() } catch { return '' }
}

// ── Window ──────────────────────────────────────────────────────────────────

function wireIpc() {
  if (wired) return
  wired = true

  ipcMain.handle('diag-run', async (_event, options = {}) => {
    if (options?.delayed === true) await new Promise((resolve) => setTimeout(resolve, 5000))
    const report = buildReport()
    const logLines = tail(200)
    log('DIAG_RUN', { verdict: report.verdict, fail: report.summary.fail, warn: report.summary.warn })
    // The text is built here, from the same object the page renders, so the
    // copied report can never disagree with what is on screen.
    return { report, logLines, logPath: logPath(), text: checks.formatText(report, logLines) }
  })

  // The only check that presses keys. It is driven from the renderer because it
  // needs the test box focused, and it refuses to run unless this window is
  // genuinely in front — see the foreground guard inside runInjectionTest.
  ipcMain.handle('diag-inject', async (event, mode) => {
    const bw = BrowserWindow.fromWebContents(event.sender)
    if (!bw) return { item: null, raw: { mode, skipped: true, reason: '窗口已关闭' } }

    let hwnd = 0
    try { hwnd = Number(bw.getNativeWindowHandle().readBigUInt64LE(0)) } catch { hwnd = 0 }

    const read = () => event.sender.executeJavaScript('window.__readTarget()', true)
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    let raw
    try {
      raw = await checks.runInjectionTest({ hwnd, mode, read, wait })
    } catch (err) {
      raw = { mode, sample: '', ok: false, reason: String((err && err.message) || err), typed: '' }
    }
    injectionResults.set(mode, raw)
    log('DIAG_INJECT', { mode, ok: raw.ok, reason: raw.reason || '', typed: raw.typed || '' })
    return { item: checks.describeInjectionTest(raw), raw }
  })

  ipcMain.handle('diag-save', async (event, text) => {
    const suggested = path.join(defaultReportDir(), '环境检查报告.txt')
    const bw = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showSaveDialog(bw, {
      title: '保存环境检查报告',
      defaultPath: suggested,
      filters: [{ name: '文本文件', extensions: ['txt'] }],
    })
    if (picked.canceled || !picked.filePath) return { saved: false }
    // BOM on purpose: Notepad still guesses the encoding of a BOM-less UTF-8
    // file by codepage, and a report that opens as mojibake is a report nobody
    // reads.
    fs.writeFileSync(picked.filePath, `﻿${text}`, 'utf8')
    log('DIAG_SAVE', { file: picked.filePath })
    return { saved: true, filePath: picked.filePath }
  })

  ipcMain.handle('diag-open-log', () => shell.showItemInFolder(logPath()))
  ipcMain.handle('diag-close', (event) => BrowserWindow.fromWebContents(event.sender)?.close())
}

/** Bring up the diagnostics window, or focus the one already open. */
function openDiagnostics() {
  wireIpc()

  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return win
  }

  win = new BrowserWindow({
    width: 940,
    height: 780,
    minWidth: 720,
    minHeight: 560,
    backgroundColor: '#111111',
    title: '自动打字器 v8 · 环境检查',
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  win.on('closed', () => { win = null })
  win.loadFile(PANEL)
  log('DIAG_OPEN', {})
  return win
}

// ── Headless self-check ─────────────────────────────────────────────────────

function defaultReportDir() {
  const dir = appDir()
  try {
    const probeFile = path.join(dir, `.write-probe-${process.pid}`)
    fs.writeFileSync(probeFile, 'x')
    fs.unlinkSync(probeFile)
    return dir
  } catch {
    // The portable folder is often read-only; the desktop always is not.
    try { return app.getPath('desktop') } catch { return require('os').tmpdir() }
  }
}

function parseOut(argv) {
  for (const arg of argv) {
    const m = /^--out=(.+)$/.exec(arg)
    if (m) return m[1].replace(/^"|"$/g, '')
  }
  return path.join(path.dirname(logPath()), 'self-check.json')
}

/**
 * Write the machine-readable half of the report and exit.
 *
 * JSON to a file rather than stdout: this is a GUI-subsystem binary, so its
 * stdout is not reliably attached to whatever launched it. The exit code is
 * still the quick answer — 0 clean, 1 something failed, 2 the check itself
 * could not run.
 */
function runSelfCheck(argv) {
  const outFile = parseOut(argv)
  let code = 2
  let report = null

  try {
    report = buildReport()
    code = report.summary.fail > 0 ? 1 : 0
  } catch (err) {
    report = {
      generatedAt: new Date().toISOString(),
      error: String((err && err.stack) || err),
      items: [],
      summary: { pass: 0, warn: 0, fail: 1, info: 0, skip: 0 },
      verdict: 'fail',
    }
  }

  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8')
  } catch (err) {
    log('SELFCHECK_WRITE_FAIL', { file: outFile, err })
  }

  log('SELFCHECK', { code, out: outFile, verdict: report && report.verdict })
  return code
}

/** True when this process was started only to produce a report. */
function isSelfCheck(argv) {
  return argv.some((a) => a === '--self-check' || a === '--self-test')
}

module.exports = { openDiagnostics, runSelfCheck, isSelfCheck, buildReport }
