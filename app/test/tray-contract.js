'use strict'

// Static contract for the ordinary system-tray lifecycle. Electron's Tray and
// BrowserWindow objects only exist inside Electron, but these wiring guarantees
// are cheap to lock down without launching a desktop session.

const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const main = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8')
const app = fs.readFileSync(path.join(root, 'src', 'App.vue'), 'utf8')
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
const worker = fs.readFileSync(path.join(root, 'electron', 'typer', 'worker.js'), 'utf8')
const win32 = fs.readFileSync(path.join(root, 'electron', 'typer', 'win32.js'), 'utf8')

const checks = []
function check(name, condition) {
  checks.push({ name, condition: !!condition })
}

check('custom close uses BrowserWindow close lifecycle',
  /ipcMain\.handle\('win-close', \(\) => mainWindow\?\.close\(\)\)/.test(main))
check('close handler exits the whole application',
  /mainWindow\.on\('close', \(\) => \{ if \(!isQuitting\) quitApp\(\) \}\)/.test(main))
check('renderer cross has fixed exit semantics',
  /class="tb-btn tb-close" @click="closeApp" title="退出" aria-label="退出">\s*<svg[^>]*>.*?<\/svg>\s*<\/button>/s.test(app))
check('renderer keeps a separate hide-to-tray control',
  /class="tb-btn" @click="hideToTray" title="隐藏到托盘" aria-label="隐藏到托盘">\s*<svg[^>]*>.*?<\/svg>\s*<\/button>/s.test(app))
check('tray left click restores the main window', /tray\.on\('click', showWindow\)/.test(main))
check('tray menu can show the window', /label: '显示主窗口'/.test(main))
check('tray menu can pause, resume and stop',
  /label: '暂停'/.test(main) && /label: '继续'/.test(main) && /label: '停止输入'/.test(main))
check('tray menu has an explicit exit action', /label: '退出', click: quitApp/.test(main))
check('obsolete close-to-tray preference is removed',
  !/closeQuits|closeToTray|trayPreferenceVersion/.test(app))
check('stopping or pressing ESC acknowledgement resets the complete run state',
  /function resetRunState\(\)[\s\S]{0,500}typedChars\.value = 0[\s\S]{0,300}runInfo\.value = null[\s\S]{0,300}status\.value = 'READY'/.test(app) &&
  /onStopped\(\(d\) => \{\s*if \(status.value === 'COUNTDOWN'\) return\s*resetRunState\(\)/.test(app) && /d\?\.midCorrection/.test(app))
check('late progress cannot restore a stopped run',
  /onProgress\(\(d\) => \{[\s\S]{0,180}status\.value === 'TYPING'[\s\S]{0,180}typedChars\.value = d\.typed/.test(app))
check('foreground target title is monitored during a run',
  /setInterval\(\(\) => publishTargetWindow\(w\), 250\)/.test(main) &&
  /runInfo\.currentWindowTitle \|\| runInfo\.targetTitle/.test(app))
check('manual error rate has one explicit 20 percent ceiling',
  /const MAX_ERROR_PERCENT = 20/.test(app) && /:max="MAX_ERROR_PERCENT"/.test(app))
check('typed error rates are clamped instead of blocking Start',
  /Math\.min\(MAX_ERROR_PERCENT, Math\.max\(0, numeric\)\)/.test(app) &&
  /watch\(errorPercent,[\s\S]{0,180}errorPercent\.value = normalized/.test(app))
check('persisted legacy error rates are clamped on load',
  /errorPercent\.value = normalizeErrorPercent\(s\.errorPercent\)/.test(app))
check('the UI explains the error-rate ceiling',
  /手动错误率最高 \{\{ MAX_ERROR_PERCENT \}\}%，超出会自动限制/.test(app))
check('pre-start estimate comes from the production planner',
  /planDuration\(0, \{ min: delay\.value, max: delay\.value \}\)/.test(app) &&
  !/chars \* delay\.value \* factor/.test(app))
check('the current estimate and adjustable range share one readout',
  /当前设置约 \$\{fmtDuration\(previewEstimateMs\.value\)\}/.test(app))
check('worker progress carries schedule-based remaining time',
  /remainingMs: Math\.max\(0, plan\.runMs - plannedElapsedMs\)/.test(worker) &&
  /remainingMs: msg\.remainingMs/.test(main))
check('completed runs report actual elapsed time',
  /elapsedMs: Math\.max\(0, now\(\) - typingStartedAt\)/.test(worker) &&
  /实际经过 \$\{fmtDuration\(actualElapsedMs\.value\)\}/.test(app))
check('modern Notepad gets a bounded Unicode redraw',
  worker.includes('refreshLiveUnicode = /^Notepad$/i.test(w.windowClass(targetHwndNum))') &&
  /unicodeSinceRefresh >= 4/.test(worker) &&
  /w\.refreshWindow\(targetHwndNum\)/.test(worker))
check('Win32 redraw invalidates the target and all children',
  /RedrawWindow\(hwnd, null, 0, RDW_INVALIDATE \| RDW_ALLCHILDREN\)/.test(win32) && !/RDW_UPDATENOW/.test(win32))
check('window document title matches V8', /<title>自动打字器 v8<\/title>/.test(html))
check('footer describes reset and exit behaviour',
  /ESC 停止并重置[\s\S]{0,80}✕ 退出/.test(app))

const failures = checks.filter((x) => !x.condition)
for (const item of checks) console.log(`  ${item.condition ? 'PASS' : 'FAIL'}  ${item.name}`)
console.log(`\n  ${checks.length - failures.length}/${checks.length} passed`)
process.exit(failures.length ? 1 : 0)
