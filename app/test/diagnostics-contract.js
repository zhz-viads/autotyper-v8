'use strict'

// Contract for the environment-check feature.
//
// The interesting failures here are the ones nothing else would catch: a
// non-ASCII byte creeping into env-check.ps1 (PowerShell 5.1 reads a BOM-less
// UTF-8 script as ANSI, and this project has already lost an assignment that
// way), a message key referenced by the script but never defined, and the
// self-check path quietly acquiring a dependency on the single-instance lock —
// which would make it exit without checking anything whenever a copy is
// already sitting in the tray.
//
// Everything here is static or pure. Nothing launches Electron and nothing
// presses a key.

const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const projectRoot = path.join(root, '..')
const extras = path.join(projectRoot, 'dist-extras')

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8')

const main = read(root, 'electron', 'main.js')
const diagIndex = read(root, 'electron', 'diagnostics', 'index.js')
const panel = read(root, 'electron', 'diagnostics', 'panel.html')
const preload = read(root, 'electron', 'diagnostics', 'preload.js')
const packer = read(root, 'make-portable-v8.ps1')
const ps1Path = path.join(extras, 'tools', 'env-check.ps1')
const ps1 = read(ps1Path)
const bat = read(extras, '环境检查.bat')
const messagesRaw = read(extras, 'tools', 'env-check.messages.json')

const checks = require(path.join(root, 'electron', 'diagnostics', 'checks.js'))

const results = []
function check(name, condition) {
  results.push({ name, condition: !!condition })
}

// ── The ASCII rule, both halves ─────────────────────────────────────────────

const ps1Bytes = fs.readFileSync(ps1Path)
const nonAscii = [...ps1Bytes].filter((b) => b > 127)
check('env-check.ps1 is ASCII-only (PS 5.1 reads BOM-less UTF-8 as ANSI)', nonAscii.length === 0)
check('环境检查.bat is ASCII-only (cmd reads .bat in the console codepage)',
  [...Buffer.from(bat, 'utf8')].every((b) => b <= 127))
check('the packaging script refuses to ship a non-ASCII env-check.ps1',
  /env-check\.ps1 must be ASCII-only/.test(packer))

// ── Message keys: every reference resolves, nothing is orphaned ─────────────

let messages = null
let parseError = ''
try { messages = JSON.parse(messagesRaw) } catch (err) { parseError = String(err.message) }
check(`env-check.messages.json parses${parseError ? ` (${parseError})` : ''}`, !!messages)

if (messages) {
  const used = new Set([...ps1.matchAll(/\$MSG\.([A-Za-z0-9_]+)/g)].map((m) => m[1]))
  const defined = new Set(Object.keys(messages).filter((k) => k !== '_comment'))
  const missing = [...used].filter((k) => !defined.has(k))
  const orphans = [...defined].filter((k) => !used.has(k))

  check(`every $MSG key the script uses is defined${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`,
    missing.length === 0)
  check(`no orphaned message keys${orphans.length ? ` (orphans: ${orphans.join(', ')})` : ''}`,
    orphans.length === 0)
  check('the script reads the messages as UTF-8 explicitly',
    /ReadAllText\(\$messagesPath, \[System\.Text\.Encoding\]::UTF8\)/.test(ps1))
  check('every message value is a string', Object.values(messages).every((v) => typeof v === 'string'))
  check('the report filename is a bare name, not a path',
    typeof messages.report_file_name === 'string' && !/[\\/]/.test(messages.report_file_name))
}

// ── The self-check entry point ──────────────────────────────────────────────

check('--self-check is detected before anything else runs',
  /const SELF_CHECK = diagnostics\.isSelfCheck\(process\.argv\)/.test(main))
check('--self-check bypasses the single-instance lock',
  /if \(SELF_CHECK\) \{[\s\S]{0,400}?\} else if \(!app\.requestSingleInstanceLock\(\)\)/.test(main))
check('--self-check creates no window and no tray',
  !/if \(SELF_CHECK\) \{[\s\S]{0,400}?createWindow\(\)/.test(main))
check('--self-check exits with the app exit code', /app\.exit\(code\)/.test(main))
check('the self-check writes JSON to a file rather than stdout',
  /fs\.writeFileSync\(outFile, JSON\.stringify\(report/.test(diagIndex))
check('--out is honoured', /^--out=\(\.\+\)\$/m.test(diagIndex.replace(/\\/g, '')) ||
  /--out=/.test(diagIndex))
check('an uncaught exception is logged and shown instead of dying silently',
  /process\.on\('uncaughtException'/.test(main) && /showErrorBox/.test(main))
check('the tray offers the environment check', /label: '环境检查…', click: \(\) => diagnostics\.openDiagnostics\(\)/.test(main))

// ── Log points that make "types nothing" diagnosable ────────────────────────

for (const tag of ['TYPING_REQUEST', 'TYPING_STARTED', 'TYPING_ERROR', 'WORKER_ERROR', 'KOFFI_LOAD_FAIL']) {
  check(`main.js logs ${tag}`, new RegExp(`log\\('${tag}'`).test(main))
}

// ── The injection self-test cannot escape our own window ────────────────────

const injectSource = fs.readFileSync(path.join(root, 'electron', 'diagnostics', 'checks.js'), 'utf8')
check('the injection test re-checks the foreground window before every keystroke',
  /for \(const ch of sample\) \{[\s\S]{0,220}?GetForegroundWindow\(\)\) !== String\(hwnd\)/.test(injectSource))
check('losing focus aborts the injection test rather than typing on',
  /reason: 'focus-lost'/.test(injectSource))
check('a partial batch releases Shift on the way out',
  (injectSource.match(/injector\.releaseShift\(\)/g) || []).length >= 2)
check('the diagnostics preload exposes only diag-* channels',
  !/typing-|start-typing/.test(preload) && /ipcRenderer\.invoke\('diag-/.test(preload))
check('the page exposes the read hook the main process calls',
  /window\.__readTarget = \(\) =>/.test(panel) && /window\.__readTarget\(\)/.test(diagIndex))

// ── Check items are well formed ─────────────────────────────────────────────

const report = checks.collect({ appDir: root, packaged: false, userDataDir: '' })
const ids = report.items.map((x) => x.id)
const levels = new Set(['pass', 'warn', 'fail', 'info', 'skip'])

check('collect() returns items', report.items.length >= 8)
check('every item has an id, a title and a detail',
  report.items.every((x) => x.id && x.title && typeof x.detail === 'string'))
check('every item level is one of the five known levels',
  report.items.every((x) => levels.has(x.level)))
check(`item ids are unique${ids.length !== new Set(ids).size ? ` (dupes in: ${ids.join(', ')})` : ''}`,
  ids.length === new Set(ids).size)
check('every failing item tells the user what to do',
  report.items.filter((x) => x.level === 'fail').every((x) => x.fix.length > 0))
check('the verdict follows the counts',
  report.verdict === (report.summary.fail > 0 ? 'fail' : report.summary.warn > 0 ? 'warn' : 'pass'))
check('a source checkout does not report missing distribution files',
  report.items.find((x) => x.id === 'files').level === 'skip')

// ── The text report ─────────────────────────────────────────────────────────

const text = checks.formatText(report, ['2026-01-01 00:00:00.000 SAMPLE key=value'])
check('the text report carries every item title',
  report.items.every((x) => text.includes(x.title)))
check('the text report carries every fix', report.items.every((x) => !x.fix || text.includes(x.fix)))
check('the text report embeds the log tail', text.includes('SAMPLE key=value'))
check('the text report uses CRLF so Notepad shows line breaks', text.includes('\r\n'))
check('the saved report is written with a BOM', /`﻿\$\{text\}`/.test(diagIndex))

// ── describeInjectionTest covers every outcome ──────────────────────────────

const outcomes = [
  [{ mode: 'scancode', sample: 'Test123', ok: true, typed: 'Test123' }, 'pass'],
  [{ mode: 'scancode', sample: 'Test123', ok: false, reason: 'mismatch', typed: 'Tst123' }, 'fail'],
  [{ mode: 'scancode', sample: 'Test123', ok: false, reason: 'blocked', typed: '' }, 'fail'],
  [{ mode: 'unicode', sample: '测试 abc', ok: false, reason: 'focus-lost', typed: '测' }, 'skip'],
]
for (const [raw, expected] of outcomes) {
  const built = checks.describeInjectionTest(raw)
  check(`injection outcome "${raw.reason || 'ok'}" reports ${expected}`, built.level === expected)
}
check('a failed injection test always says what to try',
  outcomes.filter(([, lvl]) => lvl === 'fail')
    .every(([raw]) => checks.describeInjectionTest(raw).fix.length > 0))

const states = [
  [{ open: 0, conversion: null }, 'pass'],
  [{ open: 1, conversion: 0 }, 'pass'],
  [{ open: 1, conversion: 1 }, 'fail'],
  [{ open: 1, conversion: 8 }, 'fail'],
  [{ open: 1, conversion: null }, 'fail'],
  [{ open: null, conversion: null }, 'fail'],
]
for (const [state, expected] of states) {
  const w = { readKeyboardState: () => ({ hkl: 0, langId: 0x0804, ...state }) }
  const report = checks.checkInjectionPlan(w, 1, 'a')
  check(`target diagnostics agree with the typing engine for IME ${JSON.stringify(state)}`, report.level === expected)
}

// ── The packaged ZIP carries the checker ────────────────────────────────────

for (const entry of ['tools/env-check.ps1', 'tools/env-check.messages.json', 'tools/manifest.json']) {
  check(`the portable ZIP includes ${entry}`, packer.includes(`$top + "${entry}"`))
}
check('portable packaging verifies critical hashes against the finalized manifest',
  /ConvertFrom-Json/.test(packer) && /Get-Sha256Hex \$file\.FullName/.test(packer) &&
  /throw "Manifest does not match the packaged file/.test(packer))
check('env-check.ps1 verifies the manifest it is shipped with',
  /manifest\.json/.test(ps1) && /Get-FileHash -LiteralPath \$full -Algorithm SHA256/.test(ps1))
check('the launcher passes its own folder as -AppDir', /-AppDir "%~dp0\."/.test(bat))

check('target sampling has an explicit delayed button', panel.includes('id="btn-target"') && panel.includes('refresh(true)'))
check('delayed sampling waits without blocking the main thread', /options\?\.delayed === true[\s\S]{0,100}setTimeout\(resolve, 5000\)/.test(diagIndex))
check('refresh failures are visible', /检查失败：/.test(panel) && /catch \(err\)/.test(panel))
check('save failures are visible', /保存失败：/.test(panel))
check('second-instance forwards the diagnose flag', /second-instance[\s\S]{0,120}argv.includes\('--diagnose'\)[\s\S]{0,70}diagnostics.openDiagnostics/.test(main))
check('target guidance no longer promises automatic unrequested sampling', /5 秒后采样目标/.test(read(root, 'electron', 'diagnostics', 'checks.js')))
const failures = results.filter((x) => !x.condition)
for (const entry of results) console.log(`  ${entry.condition ? 'PASS' : 'FAIL'}  ${entry.name}`)
console.log(`\n  ${results.length - failures.length}/${results.length} passed`)
process.exit(failures.length ? 1 : 0)
