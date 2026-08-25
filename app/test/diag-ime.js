'use strict'

// Does a live CJK IME swallow our Unicode (VK_PACKET) injection?
//
// The E2E suite proves the engine against a target window whose IME has been
// detached with ImmDisableIME. Real applications do not have that luxury, so a
// green E2E run says nothing about what happens when the user's Microsoft Pinyin
// is switched on. This runs the same injection against three targets:
//
//   A. IME attached, forced OPEN   (Chinese input mode — the real-world case)
//   B. IME attached, forced CLOSED (English mode)
//   C. IME detached with ImmDisableIME (what E2E has always tested)
//
//   node test/diag-ime.js
//
// Takes over the keyboard for a few seconds. Everything goes into its own
// top-most window and nothing is sent until that window provably has focus.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const koffi = require('koffi')

const w = require('../electron/typer/win32')
const { Injector } = require('../electron/typer/inject')

const TMP = path.join(os.tmpdir(), 'at-v6-diag-ime')
const SAMPLE = '中文测试abc'

// ── Extra bindings: IME control ─────────────────────────────────────────────

const user32 = koffi.load('user32.dll')
const imm32 = koffi.load('imm32.dll')

const SendMessageW = user32.func('intptr_t SendMessageW(uintptr_t hWnd, uint32 Msg, uintptr_t wParam, uintptr_t lParam)')
const ImmGetDefaultIMEWnd = imm32.func('uintptr_t ImmGetDefaultIMEWnd(uintptr_t hWnd)')

const WM_IME_CONTROL = 0x0283
const IMC_GETCONVERSIONMODE = 0x0001
const IMC_SETCONVERSIONMODE = 0x0002
const IMC_GETOPENSTATUS = 0x0005
const IMC_SETOPENSTATUS = 0x0006

const IME_CMODE_NATIVE = 0x0001

function imeWnd(hwnd) {
  return ImmGetDefaultIMEWnd(hwnd)
}
function imeGetOpen(hwnd) {
  const h = imeWnd(hwnd)
  return h ? Number(SendMessageW(h, WM_IME_CONTROL, IMC_GETOPENSTATUS, 0)) : -1
}
function imeSetOpen(hwnd, open) {
  const h = imeWnd(hwnd)
  if (!h) return false
  SendMessageW(h, WM_IME_CONTROL, IMC_SETOPENSTATUS, open ? 1 : 0)
  return true
}
function imeGetConversion(hwnd) {
  const h = imeWnd(hwnd)
  return h ? Number(SendMessageW(h, WM_IME_CONTROL, IMC_GETCONVERSIONMODE, 0)) : -1
}
function imeSetConversion(hwnd, mode) {
  const h = imeWnd(hwnd)
  if (h) SendMessageW(h, WM_IME_CONTROL, IMC_SETCONVERSIONMODE, mode)
}

// ── Target window ───────────────────────────────────────────────────────────
// ASCII only: PowerShell 5.1 reads BOM-less UTF-8 as ANSI and a single Chinese
// comment can swallow the next line of code.

const TARGET_PS1 = `
param([string]$SignalFile, [string]$OutFile, [string]$Title, [int]$DisableIme = 0)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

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
  [DllImport("imm32.dll")] public static extern bool ImmDisableIME(uint idThread);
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

if ($DisableIme -eq 1) { $null = [FG]::ImmDisableIME([FG]::GetCurrentThreadId()) }

$form = New-Object System.Windows.Forms.Form
$form.Text = $Title
$form.Width = 700
$form.Height = 300
$form.TopMost = $true
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen

$tb = New-Object System.Windows.Forms.RichTextBox
$tb.Multiline = $true
$tb.Dock = [System.Windows.Forms.DockStyle]::Fill
$tb.Font = New-Object System.Drawing.Font("Consolas", 12)
$form.Controls.Add($tb)

$null = $form.Show()
$null = $form.Activate()
$null = $tb.Focus()
[System.Windows.Forms.Application]::DoEvents()

for ($i = 0; $i -lt 12; $i++) {
    [FG]::Force($form.Handle)
    $null = $tb.Focus()
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 100
}

$deadline = (Get-Date).AddMinutes(3)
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeout) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(50)
  }
  return false
}

function openTarget(title, disableIme, tag) {
  const ps1 = path.join(TMP, 'diag-target.ps1')
  const signal = path.join(TMP, `done-${tag}.flag`)
  const out = path.join(TMP, `out-${tag}.txt`)
  for (const f of [signal, out]) { try { fs.unlinkSync(f) } catch { /* not there */ } }
  fs.writeFileSync(ps1, '﻿' + TARGET_PS1, 'utf8')

  const proc = spawn('powershell.exe', [
    '-ExecutionPolicy', 'Bypass', '-NoProfile', '-WindowStyle', 'Hidden',
    '-File', ps1, '-SignalFile', signal, '-OutFile', out,
    '-Title', title, '-DisableIme', String(disableIme ? 1 : 0),
  ], { windowsHide: true, stdio: 'ignore' })

  return { proc, signal, out }
}

/** Inject SAMPLE with the real engine, recording every SendInput return code. */
function injectSample(hwnd) {
  const hkl = w.layoutForWindow(hwnd)
  const injector = new Injector({ hkl, mode: 'unicode' })
  const results = []
  const spin = (ms) => { const t = Date.now() + ms; while (Date.now() < t) { /* wait */ } }

  for (const ch of Array.from(SAMPLE)) {
    if (String(w.GetForegroundWindow()) !== String(hwnd)) {
      results.push({ ch, res: { ok: false, reason: 'focus-lost' } })
      break
    }
    results.push({ ch, res: injector.sendChar(ch, spin) })
    spin(30)
  }
  return { results, stats: injector.stats, hkl }
}

async function runCase({ name, tag, disableIme, forceOpen }) {
  const title = `AutoTyper v6 IME diag - ${tag}`
  console.log('\n' + '─'.repeat(64))
  console.log(`条件 ${name}`)

  const target = openTarget(title, disableIme, tag)
  const focused = await waitFor(() => w.windowTitle(w.GetForegroundWindow()) === title, 12000)
  if (!focused) {
    console.log(`  ABORT：目标窗口没拿到焦点（当前是「${w.windowTitle(w.GetForegroundWindow())}」），未发送任何按键`)
    try { fs.writeFileSync(target.signal, '1') } catch { /* gone */ }
    try { target.proc.kill() } catch { /* gone */ }
    return { name, landed: null, aborted: true }
  }
  await sleep(300)

  const hwnd = w.GetForegroundWindow()
  const hkl = w.layoutForWindow(hwnd)
  const defaultIme = imeWnd(hwnd)

  if (forceOpen !== undefined && defaultIme) {
    imeSetOpen(hwnd, forceOpen)
    if (forceOpen) imeSetConversion(hwnd, IME_CMODE_NATIVE)
    await sleep(250)
  }

  console.log(`  hkl=0x${Number(hkl).toString(16)}  默认IME窗口=${defaultIme}`)
  console.log(`  IME open=${imeGetOpen(hwnd)}  conversion=0x${(imeGetConversion(hwnd) >>> 0).toString(16)}`)

  const { results, stats } = injectSample(hwnd)
  const failed = results.filter((r) => !r.res.ok)
  console.log(`  注入：${results.length} 字符，失败 ${failed.length}${failed.length ? '（' + failed.map((f) => f.res.reason).join(',') + '）' : ''}，重试 ${stats.retries}`)

  await sleep(500)
  fs.writeFileSync(target.signal, '1')
  await waitFor(() => fs.existsSync(target.out), 8000)
  await sleep(250)

  let actual = ''
  try { actual = fs.readFileSync(target.out, 'utf8') } catch { /* window died */ }
  try { target.proc.kill() } catch { /* gone */ }

  const landed = actual.replace(/\r\n/g, '\n')
  const match = landed === SAMPLE
  console.log(`  期望 [${SAMPLE}]`)
  console.log(`  实际 [${landed}]  ${match ? '✅ 完全一致' : '❌ 不一致'}`)
  return { name, landed, match, aborted: false }
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true })
  console.log('='.repeat(64))
  console.log('v6 · 输入法状态 × Unicode 注入 对照实验')
  console.log('⚠ 会短暂接管键盘（约 15 秒），全部打进它自己的置顶窗口')
  console.log('='.repeat(64))

  const cases = [
    { name: 'A · IME 挂着且强制打开（中文模式）— 真实使用场景', tag: 'A-ime-open', disableIme: false, forceOpen: true },
    { name: 'B · IME 挂着但关闭（英文模式）', tag: 'B-ime-closed', disableIme: false, forceOpen: false },
    { name: 'C · ImmDisableIME（E2E 一直以来的条件）', tag: 'C-ime-disabled', disableIme: true },
  ]

  const results = []
  for (const cs of cases) {
    results.push(await runCase(cs))
    await sleep(700)
  }

  console.log('\n' + '='.repeat(64))
  console.log('结论')
  for (const r of results) {
    const verdict = r.aborted ? '未执行' : r.match ? '文本完整落地' : `落地=[${r.landed}]`
    console.log(`  ${r.aborted ? '⚠' : r.match ? '✅' : '❌'} ${r.name}\n      ${verdict}`)
  }
  console.log('='.repeat(64))

  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* best effort */ }
}

main().catch((err) => { console.error(err); process.exit(1) })
