'use strict'

// Everything the environment check knows how to look at.
//
// One implementation, two callers: the diagnostics window (interactive, can
// run the real injection test because it owns a focused text box) and
// `--self-check` (headless, called by 环境检查.bat when nobody is watching).
// Keeping the checks here rather than in either caller is what makes the two
// reports comparable — a user pasting the bat's output and a user reading the
// window are looking at the same judgements.
//
// Two deliberate constraints:
//
//   * Nothing in this file is on the typing hot path. The read-only Win32
//     probes below are bound separately from `typer/win32.js` on purpose: that
//     file has bit-for-bit comparison tests behind it and a diagnostic feature
//     has no business editing it.
//   * Every check returns a *fix*, in Chinese, that the person in front of the
//     machine can actually carry out. "FAIL: SendInput 返回 0" helps nobody.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { isImeClear } = require('../typer/runtime-safety')

// Electron patches `fs` so that paths inside an .asar look like directories.
// The side effect is that stat()ing app.asar itself reports 0 bytes, which made
// the integrity check print a file size that would look, to anyone reading the
// report, exactly like the corruption it is meant to detect. `original-fs` is
// the unpatched module; outside Electron it does not exist and plain fs is
// already unpatched.
let rawFs = fs
try { rawFs = require('original-fs') } catch { rawFs = fs }

const PASS = 'pass'
const WARN = 'warn'
const FAIL = 'fail'
const INFO = 'info'
const SKIP = 'skip'

// Electron 33 is a Windows 10 1809 (build 17763) x64 binary. Below that the
// exe does not start at all, which is worth saying plainly rather than letting
// somebody hunt for antivirus.
const MIN_BUILD = 17763

// ── Read-only Win32 probes ──────────────────────────────────────────────────
//
// Loaded lazily. A machine where koffi itself is missing must still be able to
// run every other check and *say so* — that is the whole point of the report.

let probeCache
function probe() {
  if (probeCache !== undefined) return probeCache
  try {
    const koffi = require('koffi')
    const kernel32 = koffi.load('kernel32.dll')
    const advapi32 = koffi.load('advapi32.dll')
    const user32 = koffi.load('user32.dll')

    probeCache = {
      GetSystemMetrics: user32.func('int GetSystemMetrics(int nIndex)'),
      GetForegroundWindow: user32.func('uintptr_t GetForegroundWindow()'),
      GetWindowThreadProcessId: user32.func(
        'uint32 GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32 *lpdwProcessId)'
      ),
      GetCurrentProcess: kernel32.func('uintptr_t GetCurrentProcess()'),
      OpenProcess: kernel32.func('uintptr_t OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)'),
      CloseHandle: kernel32.func('int CloseHandle(uintptr_t hObject)'),
      QueryFullProcessImageNameW: kernel32.func(
        'int QueryFullProcessImageNameW(uintptr_t hProcess, uint32 dwFlags, _Out_ uint16 *lpExeName, _Inout_ uint32 *lpdwSize)'
      ),
      OpenProcessToken: advapi32.func('int OpenProcessToken(uintptr_t ProcessHandle, uint32 DesiredAccess, _Out_ uintptr_t *TokenHandle)'),
      GetTokenInformation: advapi32.func(
        'int GetTokenInformation(uintptr_t TokenHandle, int TokenInformationClass, _Out_ uint32 *TokenInformation, uint32 TokenInformationLength, _Out_ uint32 *ReturnLength)'
      ),
    }
  } catch {
    probeCache = null
  }
  return probeCache
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const TOKEN_QUERY = 0x0008
const TokenElevation = 20

/**
 * Is a process running elevated?
 *
 * `unknown` is a real answer here, not a failure to try. Opening the token of
 * a higher-integrity process from a normal one is denied by design — so being
 * unable to read it, having successfully opened the process itself, is itself
 * strong evidence that the target sits above us. That is exactly the condition
 * that makes SendInput silently do nothing, so it is reported as such.
 *
 * @returns {{ elevated: boolean|null, note: string }}
 */
function processElevation(pid) {
  const p = probe()
  if (!p) return { elevated: null, note: '原生组件未加载' }

  let handle = 0
  let token = 0
  try {
    handle = pid === 0
      ? p.GetCurrentProcess()
      : p.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (!handle) return { elevated: null, note: '无法打开目标进程' }

    const out = [0]
    if (!p.OpenProcessToken(handle, TOKEN_QUERY, out) || !out[0]) {
      return { elevated: null, note: '无法读取目标进程的权限令牌，通常说明它以更高权限（管理员）运行' }
    }
    token = out[0]

    const value = [0]
    const written = [0]
    if (!p.GetTokenInformation(token, TokenElevation, value, 4, written)) {
      return { elevated: null, note: '权限令牌读取失败' }
    }
    return { elevated: value[0] !== 0, note: '' }
  } catch (err) {
    return { elevated: null, note: String((err && err.message) || err) }
  } finally {
    try { if (token) p.CloseHandle(token) } catch { /* handle already gone */ }
    try { if (handle && pid !== 0) p.CloseHandle(handle) } catch { /* ditto */ }
  }
}

/** Full image path of a pid, or '' when it cannot be read. */
function processImage(pid) {
  const p = probe()
  if (!p || !pid) return ''
  let handle = 0
  try {
    handle = p.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (!handle) return ''
    const buf = Buffer.alloc(1024 * 2)
    const size = [1024]
    if (!p.QueryFullProcessImageNameW(handle, 0, buf, size)) return ''
    return buf.toString('ucs2', 0, size[0] * 2)
  } catch {
    return ''
  } finally {
    try { if (handle) p.CloseHandle(handle) } catch { /* nothing to do */ }
  }
}

function windowPid(hwnd) {
  const p = probe()
  if (!p || !hwnd) return 0
  try {
    const out = [0]
    p.GetWindowThreadProcessId(hwnd, out)
    return out[0]
  } catch {
    return 0
  }
}

// ── Individual checks ───────────────────────────────────────────────────────

const item = (id, level, title, detail, fix = '') => ({ id, level, title, detail, fix })

function checkSystem() {
  const release = os.release() // "10.0.26200"
  const build = Number(release.split('.')[2] || 0)
  const arch = process.arch
  const detail = `Windows ${release}（内部版本 ${build || '未知'}）· ${arch}`

  if (arch !== 'x64') {
    return item('system', FAIL, '系统与位数', detail,
      '这个包只支持 64 位 Windows 10 / 11。请在 64 位系统上运行。')
  }
  if (build && build < MIN_BUILD) {
    return item('system', FAIL, '系统与位数', detail,
      `程序底层要求 Windows 10 内部版本 ${MIN_BUILD}（1809）及以上，当前是 ${build}。请更新系统，或换一台机器。`)
  }
  return item('system', PASS, '系统与位数', detail)
}

/**
 * Where the program is running from. Double-clicking an exe inside Explorer's
 * ZIP preview extracts only that one file to a temp folder, so the app starts
 * with no resources beside it; a read-only or synced folder produces subtler
 * versions of the same trouble.
 */
function checkLocation(appDir) {
  const lower = appDir.toLowerCase()
  const notes = []
  let level = PASS
  let fix = ''

  const inArchiveTemp = /\\temp\\/.test(lower) &&
    (/temp\d*_/.test(lower) || /\\rar\$/.test(lower) || /\\7z[a-z0-9]+/.test(lower))
  if (inArchiveTemp) {
    level = FAIL
    notes.push('看起来是直接在压缩包里双击运行的')
    fix = '请右键压缩包选择“全部解压”，解压到桌面或 D 盘的普通文件夹，再运行里面的 自动打字器v8.exe。整个文件夹要一起解压，不能只复制 exe。'
  }

  if (lower.startsWith('\\\\')) {
    level = level === FAIL ? FAIL : WARN
    notes.push('位于网络共享路径')
    fix = fix || '请把整个文件夹复制到本机硬盘再运行。'
  }
  if (lower.includes('onedrive')) {
    level = level === FAIL ? FAIL : WARN
    notes.push('位于 OneDrive 同步目录')
    fix = fix || '请把整个文件夹移出 OneDrive 再运行，同步中的文件可能被临时占用或降级为占位文件。'
  }
  if (appDir.length > 200) {
    level = level === FAIL ? FAIL : WARN
    notes.push(`路径较长（${appDir.length} 个字符）`)
    fix = fix || '请把文件夹移到更短的路径，例如 D:\\AutoTyperV8。'
  }

  // Read-only is worth a probe rather than a guess: the program itself does not
  // write here, but a folder it cannot write to usually means the extraction
  // was not a real extraction.
  let writable = true
  try {
    const probeFile = path.join(appDir, `.write-probe-${process.pid}`)
    fs.writeFileSync(probeFile, 'x')
    fs.unlinkSync(probeFile)
  } catch {
    writable = false
  }
  if (!writable) notes.push('程序目录不可写（只读或权限受限）')

  const detail = `${appDir}${notes.length ? ` — ${notes.join('；')}` : ''}`
  return item('location', level, '程序所在位置', detail, fix)
}

/**
 * The files without which the app cannot type, whatever else is fine.
 *
 * Only meaningful against a packaged folder — a source checkout has no
 * `resources\` and would otherwise report a scary FAIL to whoever is running
 * the app from `npm run dev:app`.
 */
function checkFiles(appDir, packaged = true) {
  if (!packaged) {
    return item('files', SKIP, '关键文件是否齐全', '当前是开发环境（未打包），无需核对分发文件')
  }

  const required = [
    ['resources\\app.asar', path.join(appDir, 'resources', 'app.asar')],
    [
      'resources\\app.asar.unpacked\\...\\koffi.node',
      path.join(appDir, 'resources', 'app.asar.unpacked', 'node_modules', '@koromix',
        'koffi-win32-x64', 'win32_x64', 'koffi.node'),
    ],
  ]

  const missing = []
  const found = []
  for (const [label, file] of required) {
    try {
      const stat = rawFs.statSync(file)
      found.push(`${label}（${stat.size} 字节）`)
    } catch {
      missing.push(label)
    }
  }

  if (missing.length) {
    return item('files', FAIL, '关键文件是否齐全', `缺失：${missing.join('、')}`,
      '这几乎总是安全软件把文件当成风险删掉了。请打开安全软件的“隔离区/病毒查杀记录”找回它们并加入信任，然后重新完整解压一次。只复制 exe 是不够的。')
  }
  return item('files', PASS, '关键文件是否齐全', found.join('；'))
}

/** The native keyboard bridge — the single most common thing to go missing. */
function checkNative() {
  let w
  try {
    w = require('../typer/win32')
  } catch (err) {
    return {
      w: null,
      result: item('native', FAIL, '键盘组件（koffi）', `加载失败：${String((err && err.message) || err)}`,
        '请检查安全软件的隔离记录里有没有 koffi.node，把它恢复并加入信任；或者重新完整解压一次程序文件夹。'),
    }
  }

  try {
    w.assertSizes()
  } catch (err) {
    return {
      w,
      result: item('native', FAIL, '键盘组件（koffi）', String((err && err.message) || err),
        '这台机器上的组件与 64 位 Windows 的调用约定对不上。请确认用的是 64 位系统，并重新解压一份干净的程序。'),
    }
  }

  const p = probe()
  if (p) {
    try {
      const cx = p.GetSystemMetrics(0)
      if (!cx) throw new Error('GetSystemMetrics 返回 0')
      return { w, result: item('native', PASS, '键盘组件（koffi）', `已加载，Win32 调用正常（屏幕宽度 ${cx}px）`) }
    } catch (err) {
      return {
        w,
        result: item('native', FAIL, '键盘组件（koffi）', `实调 Win32 失败：${String((err && err.message) || err)}`,
          '安全软件可能拦截了本程序调用系统接口。请把整个程序文件夹加入安全软件的信任列表后重试。'),
      }
    }
  }
  return { w, result: item('native', WARN, '键盘组件（koffi）', '组件已加载，但诊断用的只读探针无法初始化') }
}

/** Our own elevation, so the target-window check has something to compare to. */
function checkSelfElevation() {
  const { elevated, note } = processElevation(0)
  if (elevated === true) {
    return item('self-elevation', INFO, '本程序权限', '正在以管理员身份运行')
  }
  if (elevated === false) {
    return item('self-elevation', INFO, '本程序权限', '普通用户权限（正常情况）')
  }
  return item('self-elevation', WARN, '本程序权限', `无法判定：${note}`)
}

/**
 * The layout decides whether English can go in as real keys. On a zh-CN machine
 * it never can while the IME is in Chinese mode — and the engine now stops
 * before the first keystroke rather than feeding scancodes into a pinyin
 * composition, which is precisely the "nothing happens" the user sees.
 */
function checkKeyboardLayout(w) {
  if (!w) return item('layout', SKIP, '本机键盘布局', '键盘组件未加载，跳过')
  try {
    const hkl = w.layoutForWindow(0)
    const langId = w.langIdFromLayout(hkl)
    const hex = `0x${langId.toString(16).padStart(4, '0')}`
    const CJK = { 0x0804: '中文（简体）', 0x0404: '中文（繁体）', 0x0411: '日文', 0x0412: '韩文' }
    if (CJK[langId]) {
      return item('layout', INFO, '本机键盘布局', `${CJK[langId]} ${hex}`,
        '中日韩布局下，只要目标窗口的输入法还在中文状态，英文就不能走真实按键。开始输入前请把目标窗口的输入法切到英文（Shift 或 Ctrl+Space），或者在设置里加一个 English (US) 键盘布局。')
    }
    return item('layout', PASS, '本机键盘布局', `${hex}（非中日韩，英文可走真实按键）`)
  } catch (err) {
    return item('layout', WARN, '本机键盘布局', String((err && err.message) || err))
  }
}

/**
 * The heart of the "opens fine but types nothing" investigation.
 *
 * Samples whichever window is in front right now and answers the two questions
 * the engine will ask when the user presses 开始: can we reach it at all
 * (UIPI), and would `planInjection` agree to send anything (IME).
 */
function checkTargetWindow(w, selfHwnds = [], sampleText = 'Test 测试 123') {
  if (!w) return [item('target', SKIP, '目标窗口体检', '键盘组件未加载，跳过')]

  const p = probe()
  let hwnd = 0
  try { hwnd = p ? p.GetForegroundWindow() : w.GetForegroundWindow() } catch { hwnd = 0 }
  const hwndStr = String(hwnd || 0)

  if (!hwnd) {
    return [item('target', WARN, '目标窗口体检', '当前没有前台窗口',
      '请先打开要输入文字的程序（记事本、微信、浏览器等）并点进它的输入框，再重新检查。')]
  }
  if (selfHwnds.map(String).includes(hwndStr)) {
    return [item('target', SKIP, '目标窗口体检', '当前前台窗口就是本程序，没有可体检的目标',
      '请点击“5 秒后采样目标”，再切到真正要输入文字的窗口（例如记事本）。本项只读取状态，不发送按键。')]
  }

  const title = w.windowTitle(hwnd) || '（无标题）'
  const pid = windowPid(hwnd)
  const image = processImage(pid)
  const exe = image ? path.basename(image) : '未知'
  const items = []

  // 1) Can we reach it at all?
  const self = processElevation(0)
  const target = processElevation(pid)
  const base = `${title} · ${exe}（PID ${pid || '未知'}）`

  if (target.elevated === true && self.elevated !== true) {
    items.push(item('target', FAIL, '目标窗口体检', `${base} — 目标以管理员身份运行，本程序不是`,
      'Windows 禁止普通程序向管理员程序发送按键（UIPI），所以一个字都进不去，而且不会有任何提示。请右键 自动打字器v8.exe 选择“以管理员身份运行”，再试一次。'))
  } else if (target.elevated === null && self.elevated !== true) {
    items.push(item('target', WARN, '目标窗口体检', `${base} — ${target.note || '权限无法判定'}`,
      '如果输入始终没反应，请右键 自动打字器v8.exe 选择“以管理员身份运行”后重试；这类情况多半是目标程序权限比本程序高。'))
  } else {
    items.push(item('target', PASS, '目标窗口体检', `${base} — 权限可达`))
  }

  // 2) Would the engine agree to send anything into it?
  items.push(checkInjectionPlan(w, hwnd, sampleText))
  return items
}

/**
 * Runs the real `planInjection` against the real target and reports its verdict
 * verbatim. The engine deliberately fails closed on an active CJK IME rather
 * than corrupting the text — correct, but from the outside it looks exactly
 * like a broken program, so the reason has to be visible somewhere.
 */
function checkInjectionPlan(w, hwnd, sampleText) {
  let planInjection
  try {
    ({ planInjection } = require('../typer/inject'))
  } catch (err) {
    return item('inject-plan', WARN, '注入可行性预判', String((err && err.message) || err))
  }

  try {
    const state = w.readKeyboardState(hwnd)
    const imeClear = isImeClear(state)
    const imeText = imeClear ? '英文/直接输入状态'
      : state.open === 1 && Number.isInteger(state.conversion) ? '中文或全角状态' : '读不到（多为 TSF 程序）'
    const plan = planInjection(sampleText, state.hkl, 'auto', state.langId, imeClear)
    const head = `示例文本「${sampleText}」· 目标输入法：${imeText}`

    if (plan.blocked) {
      return item('inject-plan', FAIL, '注入可行性预判', `${head} — 引擎会在按第一个键之前停止：${plan.reason}`,
        '把目标窗口的输入法切到英文状态（Shift 或 Ctrl+Space）后再开始；或者在本程序设置里把“注入方式”改成 Unicode，代价是英文不再走真实按键。读不到输入法状态时程序按最保守处理，这也会触发本项。')
    }
    return item('inject-plan', PASS, '注入可行性预判',
      `${head} — 会以 ${plan.mode} 方式输入（英文 ${plan.latin} / 中文 ${plan.cjk}）：${plan.reason}`)
  } catch (err) {
    return item('inject-plan', WARN, '注入可行性预判', String((err && err.message) || err))
  }
}

function checkUserData(userDataDir) {
  if (!userDataDir) return item('userdata', SKIP, '设置目录可写', '未提供路径，跳过')
  try {
    fs.mkdirSync(userDataDir, { recursive: true })
    const probeFile = path.join(userDataDir, `.write-probe-${process.pid}`)
    fs.writeFileSync(probeFile, 'x')
    fs.unlinkSync(probeFile)
    return item('userdata', PASS, '设置目录可写', userDataDir)
  } catch (err) {
    return item('userdata', WARN, '设置目录可写', `${userDataDir} — ${String((err && err.message) || err)}`,
      '设置和个人打字模型将无法保存，但不影响输入本身。')
  }
}

// ── Injection self-test ─────────────────────────────────────────────────────

const SCANCODE_SAMPLE = 'Test123'
const UNICODE_SAMPLE = '测试 abc'

/**
 * Type into our own window and check the characters arrived.
 *
 * This is the only check that presses real keys, so it is fenced accordingly:
 * the caller passes the HWND of the diagnostics window, and every batch is
 * preceded by a foreground check. If focus moves — the user alt-tabs, a toast
 * steals it — the test aborts rather than typing into somebody's document.
 *
 * @param {object} opts
 * @param {number} opts.hwnd     the diagnostics window
 * @param {string} opts.mode     'scancode' | 'unicode'
 * @param {function} opts.read   async, returns what the target text box contains
 * @param {function} opts.wait   async delay, so the renderer can keep up
 */
async function runInjectionTest({ hwnd, mode, read, wait }) {
  const w = require('../typer/win32')
  const { Injector } = require('../typer/inject')

  const sample = mode === 'unicode' ? UNICODE_SAMPLE : SCANCODE_SAMPLE
  if (!hwnd) return { mode, sample, ok: false, reason: 'no-window', typed: '' }

  const hkl = w.layoutForWindow(hwnd)
  const injector = new Injector({ hkl, mode })
  // A short blocking spin is fine here: it only ever runs for the key-hold, and
  // the async wait between characters is what keeps the window responsive.
  const spin = (ms) => {
    const until = Date.now() + ms
    while (Date.now() < until) { /* hold the key down */ }
  }

  for (const ch of sample) {
    if (String(w.GetForegroundWindow()) !== String(hwnd)) {
      injector.releaseShift()
      return { mode, sample, ok: false, reason: 'focus-lost', typed: await read() }
    }
    const res = injector.sendChar(ch, spin, 20)
    if (!res.ok) {
      injector.releaseShift()
      return { mode, sample, ok: false, reason: res.reason, typed: await read(), stats: injector.stats }
    }
    await wait(30)
  }

  await wait(120) // let the last keystroke reach the renderer
  const typed = await read()
  return { mode, sample, ok: typed === sample, reason: typed === sample ? '' : 'mismatch', typed, stats: injector.stats }
}

/** Turn one injection-test result into a report item. */
function describeInjectionTest(result) {
  const id = `inject-${result.mode}`
  const label = result.mode === 'unicode' ? '真实注入自测 · Unicode 路径' : '真实注入自测 · 扫描码路径'

  if (!result) return item(id, SKIP, label, '未运行')
  if (result.skipped) return item(id, SKIP, label, result.reason || '未运行', result.fix || '')

  if (result.ok) {
    return item(id, PASS, label, `已把「${result.sample}」原样打进本窗口的测试框`)
  }

  const got = result.typed ? `实际收到「${result.typed}」` : '测试框里什么都没收到'
  if (result.reason === 'focus-lost') {
    return item(id, SKIP, label, '测试过程中窗口失去焦点，已立即中止，没有向别的窗口发送按键',
      '请让本窗口保持在最前面，不要切走，然后重新点“重新检测”。')
  }
  if (result.reason === 'blocked' || result.reason === 'release-failed') {
    return item(id, FAIL, label, `${got}（按键被系统拦截：${result.reason}）`,
      '系统层面挡住了模拟按键。常见原因：安全软件的“防键盘模拟/防外挂”功能、或者有别的程序挂了低级键盘钩子。请把本程序加入安全软件白名单后重试。')
  }
  if (result.reason === 'mismatch') {
    return item(id, FAIL, label, `期望「${result.sample}」，${got}`,
      result.mode === 'scancode'
        ? '字符对不上通常是输入法把按键吃进了候选框。请把输入法切到英文状态再重测。'
        : '字符对不上说明目标程序对 Unicode 按键事件的处理与常规不同，请把这份报告发回给作者。')
  }
  return item(id, FAIL, label, `${got}（${result.reason || '未知原因'}）`)
}

// ── Report assembly ─────────────────────────────────────────────────────────

/**
 * Run every check that does not press a key.
 *
 * @param {object} opts
 * @param {string} opts.appDir        folder holding the exe
 * @param {string} [opts.userDataDir]
 * @param {string} [opts.version]
 * @param {string[]} [opts.selfHwnds] windows belonging to us, never a target
 * @param {object[]} [opts.extra]     already-built items (injection tests)
 */
function collect(opts = {}) {
  const items = []
  items.push(checkSystem())
  items.push(checkLocation(opts.appDir || path.dirname(process.execPath)))
  items.push(checkFiles(opts.appDir || path.dirname(process.execPath), opts.packaged !== false))

  const native = checkNative()
  items.push(native.result)
  items.push(checkSelfElevation())
  items.push(checkKeyboardLayout(native.w))
  items.push(...checkTargetWindow(native.w, opts.selfHwnds || []))
  items.push(checkUserData(opts.userDataDir))

  for (const extra of opts.extra || []) items.push(extra)

  const summary = { pass: 0, warn: 0, fail: 0, info: 0, skip: 0 }
  for (const entry of items) summary[entry.level] = (summary[entry.level] || 0) + 1

  return {
    generatedAt: new Date().toISOString(),
    version: opts.version || '',
    appDir: opts.appDir || path.dirname(process.execPath),
    execPath: process.execPath,
    host: { release: os.release(), arch: process.arch, cpus: os.cpus().length },
    items,
    summary,
    verdict: summary.fail > 0 ? FAIL : summary.warn > 0 ? WARN : PASS,
  }
}

/** Plain-text report — what the receiver sends back. */
function formatText(report, logLines = []) {
  const mark = { pass: '[通过]', warn: '[注意]', fail: '[失败]', info: '[信息]', skip: '[跳过]' }
  const lines = []
  lines.push('自动打字器 v8 · 环境检查报告')
  lines.push('='.repeat(52))
  lines.push(`生成时间：${new Date(report.generatedAt).toLocaleString()}`)
  if (report.version) lines.push(`程序版本：${report.version}`)
  lines.push(`程序位置：${report.appDir}`)
  lines.push(`系统信息：Windows ${report.host.release} · ${report.host.arch}`)
  lines.push(`总体结论：${mark[report.verdict]} 失败 ${report.summary.fail} · 注意 ${report.summary.warn} · 通过 ${report.summary.pass}`)
  lines.push('')

  for (const entry of report.items) {
    lines.push(`${mark[entry.level] || '[----]'} ${entry.title}`)
    lines.push(`    ${entry.detail}`)
    if (entry.fix) lines.push(`    → 怎么办：${entry.fix}`)
    lines.push('')
  }

  if (logLines.length) {
    lines.push('-'.repeat(52))
    lines.push(`最近 ${logLines.length} 条运行日志（最新在最后）`)
    lines.push('')
    for (const line of logLines) lines.push(line)
    lines.push('')
  }

  lines.push('-'.repeat(52))
  lines.push('把这份文件整个发回给作者即可。报告里没有你输入过的任何文字内容。')
  return lines.join('\r\n')
}

module.exports = {
  collect,
  formatText,
  runInjectionTest,
  describeInjectionTest,
  checkInjectionPlan,
  processElevation,
  processImage,
  windowPid,
  LEVELS: { PASS, WARN, FAIL, INFO, SKIP },
  SAMPLES: { SCANCODE_SAMPLE, UNICODE_SAMPLE },
  MIN_BUILD,
}
