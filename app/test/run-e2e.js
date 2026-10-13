'use strict'

// End-to-end typing test: drives the real worker against a real Win32 edit
// control and diffs the result character by character.
//
// ⚠ THIS TAKES OVER THE KEYBOARD for the duration of the run. Everything it
// types goes into its own top-most window, but do not touch the machine while
// it runs — moving focus will (correctly) pause the typer and stall the test.
//
//   node test/run-e2e.js --all
//   node test/run-e2e.js --file fixtures/mixed.txt --mode stable --delay 25
//
// Flags: --file --mode --delay --inject --typo --seed --keep

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { Worker } = require('worker_threads')

const C = require('../electron/typer/control')
const w = require('../electron/typer/win32')

const WORKER_PATH = path.join(__dirname, '..', 'electron', 'typer', 'worker.js')
const TMP = path.join(os.tmpdir(), 'at-v6-e2e')

// ── Args ────────────────────────────────────────────────────────────────────

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')
    ? process.argv[i + 1]
    : fallback
}
const has = (name) => process.argv.includes('--' + name)

// ── Target window (WinForms, driven from PowerShell) ────────────────────────

const TARGET_PS1 = `
param([string]$SignalFile, [string]$OutFile, [string]$Title)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# TopMost only controls z-order, not keyboard focus, and Windows refuses to let
# a background process call SetForegroundWindow on its own. Attaching to the
# current foreground thread's input queue first is the standard way around it —
# without this the test types into whatever app happens to be focused.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FG {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetFocus(IntPtr h);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  // The IME is switched to English (closed) rather than disabled. A disabled
  // IME leaves the typer unable to read the open status, and the fail-closed
  // guard treats "unknown" on a Chinese layout as Chinese mode. A closed IME is
  // also what a real user has after pressing Shift, so the guard's allow path
  // is exercised for real.
  [DllImport("imm32.dll")] public static extern IntPtr ImmGetContext(IntPtr hWnd);
  [DllImport("imm32.dll")] public static extern bool ImmReleaseContext(IntPtr hWnd, IntPtr hIMC);
  [DllImport("imm32.dll")] public static extern bool ImmSetOpenStatus(IntPtr hIMC, bool open);
  [DllImport("imm32.dll")] public static extern bool ImmSetConversionStatus(IntPtr hIMC, uint conv, uint sent);
  public static void CloseIme(IntPtr h) {
    IntPtr c = ImmGetContext(h);
    if (c == IntPtr.Zero) return;
    ImmSetConversionStatus(c, 0, 0);
    ImmSetOpenStatus(c, false);
    ImmReleaseContext(h, c);
  }
  public static void Force(IntPtr h) {
    uint fg = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
    uint me = GetCurrentThreadId();
    if (fg != me) AttachThreadInput(fg, me, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    SetFocus(h);
    if (fg != me) AttachThreadInput(fg, me, false);
  }
}
"@ 2>$null

$form = New-Object System.Windows.Forms.Form
$form.Text = $Title
$form.Width = 900
$form.Height = 600
$form.TopMost = $true
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen

$tb = New-Object System.Windows.Forms.RichTextBox
$tb.Multiline = $true
$tb.Dock = [System.Windows.Forms.DockStyle]::Fill
$tb.Font = New-Object System.Drawing.Font("Consolas", 10)
$tb.ScrollBars = [System.Windows.Forms.RichTextBoxScrollBars]::Vertical
$tb.AcceptsTab = $true
$tb.WordWrap = $false
$form.Controls.Add($tb)

$null = $form.Show()
$null = $form.Activate()
$null = $tb.Focus()
[System.Windows.Forms.Application]::DoEvents()

[FG]::CloseIme($tb.Handle)

# Keep insisting for a couple of seconds; the shell sometimes hands focus back.
for ($i = 0; $i -lt 12; $i++) {
    [FG]::Force($form.Handle)
    $null = $tb.Focus()
    [FG]::CloseIme($tb.Handle)
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 120
}

$deadline = (Get-Date).AddMinutes(20)
while (-not (Test-Path $SignalFile)) {
    if ((Get-Date) -gt $deadline) { break }
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 25
}
[System.Windows.Forms.Application]::DoEvents()
$enc = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($OutFile, $tb.Text, $enc)
$form.Close()
`.trim()

function openTarget(title) {
  const ps1 = path.join(TMP, 'target.ps1')
  const signal = path.join(TMP, 'done.flag')
  const out = path.join(TMP, 'actual.txt')

  for (const f of [signal, out]) { try { fs.unlinkSync(f) } catch { /* not there */ } }
  fs.writeFileSync(ps1, '﻿' + TARGET_PS1, 'utf8')

  const proc = spawn('powershell.exe', [
    '-ExecutionPolicy', 'Bypass', '-NoProfile', '-WindowStyle', 'Hidden',
    '-File', ps1, '-SignalFile', signal, '-OutFile', out, '-Title', title,
  ], { windowsHide: true, stdio: 'ignore' })

  return { proc, signal, out }
}

// ── Typing run ──────────────────────────────────────────────────────────────

function runWorker(text, opts, onEvent, expectTitle) {
  return new Promise((resolve) => {
    const control = C.createControl()
    const ctl = new Int32Array(control)
    const worker = new Worker(WORKER_PATH, { workerData: { control } })
    let settled = null

    const finish = (result) => {
      if (settled) return
      settled = result
      worker.terminate().catch(() => {})
      resolve(result)
    }

    worker.on('message', (msg) => {
      onEvent(msg)
      if (msg.type === 'ready') {
        worker.postMessage({ type: 'start', text, opts })
      } else if (msg.type === 'started' && expectTitle && msg.targetTitle !== expectTitle) {
        // Second line of defence: focus slipped between the gate and the first
        // keystroke. Stop before more than a character or two escapes.
        Atomics.store(ctl, C.IDX_STOP, 1)
        console.log(`  ❌ 引擎抓到的目标窗口是「${msg.targetTitle}」，不是测试窗口，已立即停止`)
      } else if (msg.type === 'done') {
        finish({ ok: true, typed: msg.typed, total: msg.total, stats: msg.stats })
      } else if (msg.type === 'stopped') {
        finish({ ok: false, reason: '被中止', typed: msg.typed })
      } else if (msg.type === 'error') {
        finish({ ok: false, reason: msg.message, typed: msg.typed })
      }
    })

    worker.on('error', (err) => finish({ ok: false, reason: String(err && err.stack) }))
    worker.on('exit', () => finish({ ok: false, reason: 'worker 提前退出' }))

    // Hard ceiling so a wedged run can't hang the suite forever.
    setTimeout(() => {
      Atomics.store(ctl, C.IDX_STOP, 1)
      setTimeout(() => finish({ ok: false, reason: '超时' }), 2000)
    }, 20 * 60 * 1000).unref()
  })
}

// ── Diff ────────────────────────────────────────────────────────────────────

function diff(expected, actual) {
  const e = Array.from(expected)
  const a = Array.from(actual)
  const max = Math.max(e.length, a.length)
  const rows = []
  let line = 1
  let col = 1

  const show = (c) => {
    if (c === undefined) return '<EOF>'
    if (c === '\n') return '<LF>'
    if (c === '\t') return '<TAB>'
    if (c === ' ') return '<SP>'
    return c
  }

  for (let i = 0; i < max; i++) {
    if (e[i] !== a[i]) {
      const from = Math.max(0, i - 14)
      const ctx = e.slice(from, from + 30).join('').replace(/\n/g, '\\n').replace(/\t/g, '\\t')
      rows.push(`    #${i}  L${line}:C${col}  期望=[${show(e[i])}]  实际=[${show(a[i])}]  上下文:[${ctx}]`)
      if (rows.length >= 20) { rows.push('    ...（只显示前 20 处）'); break }
    }
    if (e[i] === '\n') { line++; col = 1 } else col++
  }
  return { count: rows.length, rows, expectedLen: e.length, actualLen: a.length }
}

// ── One case ────────────────────────────────────────────────────────────────

async function runCase(cs) {
  const file = path.isAbsolute(cs.file) ? cs.file : path.join(__dirname, cs.file)
  const raw = fs.readFileSync(file, 'utf8')
  const expected = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const cpCount = Array.from(expected).length

  console.log('\n' + '─'.repeat(66))
  console.log(`用例：${cs.name}`)
  console.log(`  文件=${path.basename(file)}  字符=${cpCount}  模式=${cs.mode}  间隔=${cs.delay}ms  注入=${cs.inject}  错字=${cs.typo ? '开' : '关'}`)

  const title = `AutoTyper v6 E2E — ${cs.name}`
  const target = openTarget(title)

  // Hard gate: never send a single keystroke until the foreground window is
  // provably ours. Without this the suite once typed 3300 characters into a
  // chat app because TopMost had put the window on top without giving it focus.
  const focused = await waitFor(() => w.windowTitle(w.GetForegroundWindow()) === title, 12000)
  if (!focused) {
    const actual = w.windowTitle(w.GetForegroundWindow())
    try { fs.writeFileSync(target.signal, '1') } catch { /* window may be gone */ }
    try { target.proc.kill() } catch { /* already gone */ }
    console.log(`  ❌ ABORT：目标窗口没能拿到焦点，当前前台窗口是「${actual}」`)
    console.log('     已中止，未输入任何字符。请关闭会抢焦点的程序后重试。')
    return { name: cs.name, pass: false, elapsed: '0.0', diffs: -1, reason: `焦点在「${actual}」` }
  }
  await sleep(400)

  const started = Date.now()
  let lastLog = 0
  const result = await runWorker(expected, {
    mode: cs.mode,
    delay: cs.delay,
    inject: cs.inject,
    typo: cs.typo,
    seed: cs.seed,
  }, (msg) => {
    if (msg.type === 'started') {
      console.log(`  引擎：${msg.inject.mode}  ${msg.inject.reason}`)
      console.log(`  目标窗口：${msg.targetTitle}`)
      console.log(`  计划耗时 ${(msg.estimateMs / 1000).toFixed(1)}s，错字事件 ${msg.typoCount} 个`)
    } else if (msg.type === 'progress') {
      const now = Date.now()
      if (now - lastLog > 5000) {
        lastLog = now
        console.log(`  ... ${msg.typed}/${msg.total}  已用 ${((now - started) / 1000).toFixed(0)}s`)
      }
    } else if (msg.type === 'window-changed') {
      console.log('  ！目标窗口被抢走，已自动暂停（不要动键鼠）')
    } else if (msg.type === 'paused') {
      console.log(`  ！暂停，reason=${msg.reason}`)
    }
  }, title)

  const elapsed = ((Date.now() - started) / 1000).toFixed(1)

  fs.writeFileSync(target.signal, '1')
  await waitFor(() => fs.existsSync(target.out), 8000)
  await sleep(250)

  let actual = ''
  try { actual = fs.readFileSync(target.out, 'utf8') } catch { /* window died */ }
  actual = actual.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  try { target.proc.kill() } catch { /* already gone */ }

  const d = diff(expected, actual)
  const pass = result.ok && d.count === 0 && d.expectedLen === d.actualLen

  console.log(`  用时 ${elapsed}s  期望 ${d.expectedLen} 字符 / 实际 ${d.actualLen} 字符`)
  if (result.stats) {
    console.log(`  注入统计：扫描码 ${result.stats.scancode} · Unicode ${result.stats.unicode} · 重试 ${result.stats.retries}`)
  }
  if (!result.ok) console.log(`  引擎未正常结束：${result.reason}`)
  if (d.count) { console.log(`  差异 ${d.count} 处：`); d.rows.forEach((r) => console.log(r)) }
  console.log(pass ? '  ✅ PASS' : '  ❌ FAIL')

  return { name: cs.name, pass, elapsed, diffs: d.count, reason: result.ok ? null : result.reason }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeout) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(50)
  }
  return false
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  fs.mkdirSync(TMP, { recursive: true })

  const cases = has('all')
    ? [
        { name: '中英混排（v5 回归基准）', file: 'fixtures/mixed.txt', mode: 'stable', delay: 22, inject: 'auto', typo: false, seed: 1 },
        { name: '纯 ASCII（扫描码路径）', file: 'fixtures/ascii.txt', mode: 'stable', delay: 20, inject: 'scancode', typo: false, seed: 2 },
        { name: 'emoji + 扩展区汉字（代理对）', file: 'fixtures/unicode.txt', mode: 'stable', delay: 25, inject: 'auto', typo: false, seed: 3 },
        { name: '自然节奏 + 错字纠正', file: 'fixtures/ascii.txt', mode: 'natural', delay: 18, inject: 'auto', typo: true, seed: 4 },
        // The three stable-mode cases run too fast to hold a key down, so they
        // never touch the two-batch press/release path. This one does: 拟真 mode
        // floors at 70ms, which leaves room for a real hold on every keystroke.
        { name: '真实按键 + 按压时长', file: 'fixtures/ascii.txt', mode: 'natural', delay: 70, inject: 'scancode', typo: false, seed: 5 },
        // And this one is the only case that exercises Chinese mistakes —
        // a whole word commits wrong, gets backspaced out, and is retyped.
        { name: '中文错字（选错同音字 / 整词重选）', file: 'fixtures/mixed.txt', mode: 'natural', delay: 100, inject: 'auto', typo: true, seed: 6 },
      ]
    : [{
        name: arg('name', '自定义'),
        file: arg('file', 'fixtures/mixed.txt'),
        mode: arg('mode', 'stable'),
        delay: parseInt(arg('delay', '25'), 10),
        inject: arg('inject', 'auto'),
        typo: has('typo'),
        seed: parseInt(arg('seed', '1'), 10),
      }]

  console.log('='.repeat(66))
  console.log('自动打字器 v6 · 端到端测试')
  console.log('⚠ 接下来会接管键盘，请不要触碰键盘鼠标，也不要切换窗口')
  console.log('='.repeat(66))

  const results = []
  for (const cs of cases) {
    results.push(await runCase(cs))
    await sleep(600)
  }

  console.log('\n' + '='.repeat(66))
  console.log('汇总')
  for (const r of results) {
    console.log(`  ${r.pass ? '✅' : '❌'} ${r.name.padEnd(28)} ${r.elapsed}s  差异=${r.diffs}${r.reason ? '  ' + r.reason : ''}`)
  }
  const failed = results.filter((r) => !r.pass).length
  console.log('='.repeat(66))
  console.log(`  ${results.length - failed}/${results.length} 通过`)
  console.log('='.repeat(66))

  if (!has('keep')) { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* best effort */ } }
  process.exit(failed ? 1 : 0)
}

main().catch((err) => { console.error(err); process.exit(1) })
