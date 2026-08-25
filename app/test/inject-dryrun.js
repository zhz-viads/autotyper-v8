'use strict'

// Dry run of the injection engine: it resolves real layouts and builds real
// INPUT batches, but never calls SendInput. Safe to run any time — nothing is
// typed. Catches classification and event-layout bugs before the keyboard test.
//
//   node test/inject-dryrun.js

const fs = require('fs')
const path = require('path')
const w = require('../electron/typer/win32')
const { Injector, planInjection } = require('../electron/typer/inject')
const appSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.vue'), 'utf8')

const failures = []
const passes = []

function check(name, cond, detail) {
  ;(cond ? passes : failures).push(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`)
}

w.assertSizes()
console.log(`sizeof(INPUT) = ${w.INPUT_SIZE}`)

const hkl = w.layoutForWindow(w.GetForegroundWindow())
const langId = w.langIdFromLayout(hkl)
console.log(`当前前台窗口布局 HKL=0x${Number(hkl).toString(16)}  langId=0x${langId.toString(16)}`)

// ── Classification ──────────────────────────────────────────────────────────

console.log('\n=== 字符分类（强制 scancode 模式下的路径判定） ===')
{
  const inj = new Injector({ hkl, mode: 'scancode' })
  const rows = [
    ['a', 'scancode', false],
    ['A', 'scancode', true],
    ['z', 'scancode', false],
    ['1', 'scancode', false],
    ['!', 'scancode', true],
    [' ', 'scancode', false],
    ['/', 'scancode', false],
    ['?', 'scancode', true],
    ['\n', 'scancode', false],
    ['\t', 'scancode', false],
    ['中', 'unicode', false],
    ['。', 'unicode', false],
    ['😀', 'unicode', false],
    ['𠮷', 'unicode', false],
    ['€', null, false],
  ]

  for (const [ch, wantPath, wantShift] of rows) {
    const plan = inj.classify(ch.codePointAt(0))
    const label = JSON.stringify(ch)
    const desc = plan.path === 'scancode'
      ? `scancode scan=0x${plan.scan.toString(16)} shift=${plan.shift} ext=${plan.extended}`
      : `unicode units=[${plan.units.map((u) => '0x' + u.toString(16)).join(', ')}]`
    console.log(`  ${label.padEnd(10)} → ${desc}`)

    if (wantPath) check(`${label} 走 ${wantPath} 路径`, plan.path === wantPath, plan.path)
    if (wantPath === 'scancode') check(`${label} shift=${wantShift}`, plan.shift === wantShift, String(plan.shift))
  }

  // Surrogate pairs must come out as exactly two units in the right order.
  const emoji = inj.classify('😀'.codePointAt(0))
  check('emoji 拆成 2 个 UTF-16 单元', emoji.units.length === 2, String(emoji.units.length))
  check('emoji 高代理正确', emoji.units[0] === 0xd83d, '0x' + emoji.units[0].toString(16))
  check('emoji 低代理正确', emoji.units[1] === 0xde00, '0x' + emoji.units[1].toString(16))

  const extB = inj.classify('𠮷'.codePointAt(0))
  check('扩展 B 区汉字拆成 2 个单元', extB.units.length === 2, String(extB.units.length))
  check('扩展 B 区代理值正确', extB.units[0] === 0xd842 && extB.units[1] === 0xdfb7,
    '0x' + extB.units[0].toString(16) + ',0x' + extB.units[1].toString(16))
}

// ── Event batches ───────────────────────────────────────────────────────────

console.log('\n=== INPUT 批次构造 ===')
{
  const inj = new Injector({ hkl, mode: 'scancode' })

  const lower = inj._buildEvents(inj.classify('a'.codePointAt(0)))
  check('小写字母 = 2 个事件（按下+抬起）', lower.events.length === 2, String(lower.events.length))
  check('小写字母 deliveredAfter=1', lower.deliveredAfter === 1, String(lower.deliveredAfter))
  check('小写字母第一个事件不带 KEYUP', (lower.events[0].u.ki.dwFlags & w.KEYEVENTF_KEYUP) === 0)
  check('小写字母走 SCANCODE 标志', (lower.events[0].u.ki.dwFlags & w.KEYEVENTF_SCANCODE) !== 0)
  check('SCANCODE 事件的 wVk 必须为 0', lower.events[0].u.ki.wVk === 0, String(lower.events[0].u.ki.wVk))

  const upper = inj._buildEvents(inj.classify('A'.codePointAt(0)))
  check('大写字母 = 4 个事件（含 Shift 按放）', upper.events.length === 4, String(upper.events.length))
  check('大写字母 deliveredAfter=2', upper.deliveredAfter === 2, String(upper.deliveredAfter))
  check('Shift 先按下', upper.events[0].u.ki.wScan === inj.shiftScan && (upper.events[0].u.ki.dwFlags & w.KEYEVENTF_KEYUP) === 0)
  check('Shift 最后抬起', upper.events[3].u.ki.wScan === inj.shiftScan && (upper.events[3].u.ki.dwFlags & w.KEYEVENTF_KEYUP) !== 0)
  check('Shift 扫描码 = 0x2a', inj.shiftScan === 0x2a, '0x' + inj.shiftScan.toString(16))

  const cjk = inj._buildEvents(inj.classify('中'.codePointAt(0)))
  check('单个汉字 = 2 个 UNICODE 事件', cjk.events.length === 2, String(cjk.events.length))
  check('汉字带 UNICODE 标志', (cjk.events[0].u.ki.dwFlags & w.KEYEVENTF_UNICODE) !== 0)
  check('汉字非 atomic', cjk.atomic === false)

  const emoji = inj._buildEvents(inj.classify('😀'.codePointAt(0)))
  check('emoji = 4 个事件，一次 SendInput 发出', emoji.events.length === 4, String(emoji.events.length))
  check('emoji 标记为 atomic（代理对不能撕开）', emoji.atomic === true)
  check('emoji deliveredAfter = 全部 4 个', emoji.deliveredAfter === 4, String(emoji.deliveredAfter))
  check('emoji 单元顺序为 hi,hi,lo,lo',
    emoji.events[0].u.ki.wScan === 0xd83d && emoji.events[1].u.ki.wScan === 0xd83d &&
    emoji.events[2].u.ki.wScan === 0xde00 && emoji.events[3].u.ki.wScan === 0xde00)

  const enter = inj._buildEvents(inj.classify(0x0a))
  check('换行走 VK_RETURN 扫描码 0x1c', enter.events[0].u.ki.wScan === 0x1c, '0x' + enter.events[0].u.ki.wScan.toString(16))
  const tab = inj._buildEvents(inj.classify(0x09))
  check('Tab 走扫描码 0x0f', tab.events[0].u.ki.wScan === 0x0f, '0x' + tab.events[0].u.ki.wScan.toString(16))
  const back = inj._buildEvents(inj.classify(0x08))
  check('Backspace 走扫描码 0x0e', back.events[0].u.ki.wScan === 0x0e, '0x' + back.events[0].u.ki.wScan.toString(16))
}

// ── Forced unicode mode ─────────────────────────────────────────────────────

console.log('\n=== 强制 Unicode 模式 ===')
{
  const inj = new Injector({ hkl, mode: 'unicode' })
  check("'a' 在强制模式下走 unicode", inj.classify(0x61).path === 'unicode')
  check("'A' 在强制模式下走 unicode", inj.classify(0x41).path === 'unicode')
  // Control keys still need real keys — Unicode can't produce Enter.
  check('换行在强制模式下仍走扫描码', inj.classify(0x0a).path === 'scancode')
  check('Tab 在强制模式下仍走扫描码', inj.classify(0x09).path === 'scancode')
}

// ── planInjection / IME guard ───────────────────────────────────────────────

console.log('\n=== 注入模式决策（含中日韩输入法降级） ===')
{
  // Character mapping has to go through a layout that is actually loaded, so
  // both cases use the real HKL and vary only the language id — that is the
  // input the IME guard actually keys on.
  const LANG_ZH = 0x0804
  const LANG_EN = 0x0409

  const a = planInjection('hello world', hkl, 'auto', LANG_EN)
  console.log(`  en 布局 + ASCII  → ${a.mode}  ${a.reason}`)
  check('英文布局 + ASCII → 扫描码', a.mode === 'scancode' && !a.downgraded, a.mode)

  const b = planInjection('hello world', hkl, 'auto', LANG_ZH)
  console.log(`  zh 布局 + ASCII  → ${b.mode}  拦截=${b.blocked}`)
  check('中文输入状态 + ASCII → 输入前拦截且不降级',
    b.mode === 'blocked' && b.blocked && !b.downgraded && b.latin === 'blocked', b.mode)

  const c = planInjection('全是中文没有字母', hkl, 'auto', LANG_ZH)
  console.log(`  zh 布局 + 纯中文 → ${c.mode}  降级=${c.downgraded}`)

  const c2 = planInjection('中文第一行\n中文第二行', hkl, 'auto', LANG_ZH)
  check('纯中文沿用 Unicode，空格/换行仍可走原有混合路径',
    c.mode === 'unicode' && !c.downgraded && c2.mode === 'scancode' && !c2.blocked, `${c.mode}/${c2.mode}`)

  const d = planInjection('hello', hkl, 'scancode', LANG_ZH)
  check('显式扫描码模式同样受 IME 硬保护', d.mode === 'blocked' && d.blocked, d.mode)
  check('扫描码模式 + 中文输入法时说明切换方法', d.reason.includes('切到英文'), d.reason)

  const e = planInjection('hello', hkl, 'unicode', LANG_EN)
  check('强制 Unicode 生效', e.mode === 'unicode', e.mode)

  // Compatibility mode is the cross-machine fallback. It must not depend on
  // whichever keyboard layouts happen to be loaded on the test computer.
  const g = planInjection('hello', 0x04090409, 'unicode', LANG_EN)
  check('兼容模式不依赖目标键盘布局', g.mode === 'unicode' && !g.blocked, g.mode)

  const f = planInjection('abc中文😀', hkl, 'auto', LANG_EN)
  console.log(`  混排统计：扫描码 ${f.counts.scancodeable} / Unicode ${f.counts.unicodeOnly}`)
  check('混排统计正确且 3 个英文字符必须走扫描码',
    f.counts.scancodeable === 3 && f.counts.unicodeOnly === 3 &&
    f.counts.signalRequired === 3 && f.counts.signalUnsupported === 0,
    `${f.counts.signalRequired}/${f.counts.signalUnsupported}`)
}

check('界面提供显式 Unicode 兼容模式',
  /id:\s*'unicode'[\s\S]*?兼容模式（全量 Unicode）/.test(appSource))
check('兼容模式设置使用版本标记，旧设置不能静默启用',
  /INJECT_PREFERENCE_VERSION\s*=\s*1/.test(appSource) &&
  /s\.injectPreferenceVersion\s*===\s*INJECT_PREFERENCE_VERSION/.test(appSource) &&
  /injectPreferenceVersion:\s*INJECT_PREFERENCE_VERSION/.test(appSource))

// ── IME closed: the case that unlocks real keys on a Chinese machine ────────

console.log('\n=== 输入法在英文模式时的分流（英文真实按键 / 中文 Unicode） ===')
{
  const LANG_ZH = 0x0804

  const closed = planInjection('hello 世界', hkl, 'auto', LANG_ZH, true)
  console.log(`  zh 布局 + 输入法英文模式 → ${closed.mode}  英文=${closed.latin} 中文=${closed.cjk}`)
  check('检测到英文模式后不再降级', closed.mode === 'scancode' && !closed.downgraded, closed.mode)
  check('英文走扫描码', closed.latin === 'scancode', closed.latin)
  check('中文始终走 Unicode', closed.cjk === 'unicode', closed.cjk)

  const open = planInjection('hello 世界', hkl, 'auto', LANG_ZH, false)
  check('输入法在中文状态时不再全量降级', open.mode === 'blocked' && open.blocked && !open.downgraded, open.mode)
  check('拦截时说清楚要怎么办', open.reason.includes('切到英文'), open.reason)

  const forced = planInjection('hello', hkl, 'unicode', LANG_ZH, true)
  check('强制 Unicode 不受输入法状态影响', forced.mode === 'unicode' && forced.latin === 'unicode', forced.mode)

  // Per-character routing must survive the whole-text decision.
  const inj = new Injector({ hkl, mode: closed.mode })
  check('英文模式下 a 走扫描码', inj.classify(0x61).path === 'scancode')
  check('英文模式下 中 仍走 Unicode', inj.classify('中'.codePointAt(0)).path === 'unicode')
}

console.log('\n=== 按压时长（按下与抬起分成两批） ===')
{
  const inj = new Injector({ hkl, mode: 'scancode' })

  const plain = inj._splitPhases(inj.classify(0x61)) // 'a'
  check('无 Shift：按下 1 个事件', plain.down.length === 1, String(plain.down.length))
  check('无 Shift：抬起 1 个事件', plain.up.length === 1, String(plain.up.length))
  check('按下事件不带 KEYUP 标志', (plain.down[0].u.ki.dwFlags & w.KEYEVENTF_KEYUP) === 0)
  check('抬起事件带 KEYUP 标志', (plain.up[0].u.ki.dwFlags & w.KEYEVENTF_KEYUP) !== 0)
  check('两批用同一个扫描码', plain.down[0].u.ki.wScan === plain.up[0].u.ki.wScan)

  const shifted = inj._splitPhases(inj.classify(0x41)) // 'A'
  check('带 Shift：按下 = Shift↓ + 键↓', shifted.down.length === 2, String(shifted.down.length))
  check('带 Shift：抬起 = 键↑ + Shift↑', shifted.up.length === 2, String(shifted.up.length))
  check('Shift 先按下', shifted.down[0].u.ki.wScan === inj.shiftScan)
  check('Shift 后抬起', shifted.up[1].u.ki.wScan === inj.shiftScan)

  // Both halves together must be exactly what the single-batch build produces,
  // or the two paths would put different event streams on the wire.
  const single = inj._buildEvents(inj.classify(0x41)).events
  const joined = [...shifted.down, ...shifted.up]
  const same = single.length === joined.length && single.every((e, i) =>
    e.u.ki.wVk === joined[i].u.ki.wVk &&
    e.u.ki.wScan === joined[i].u.ki.wScan &&
    e.u.ki.dwFlags === joined[i].u.ki.dwFlags)
  check('拆分后事件流与单批一致', same)

  check('Unicode 字符不走保持路径', inj.classify('中'.codePointAt(0)).path === 'unicode')
}

// ── Key state reads ─────────────────────────────────────────────────────────

console.log('\n=== 按键状态读取 ===')
{
  const esc = w.isKeyDown(w.VK.ESCAPE)
  const mod = w.isCommandModifierDown()
  console.log(`  ESC 当前按下=${esc}  Ctrl/Alt/Win 当前按下=${mod}`)
  check('isKeyDown 返回布尔值', typeof esc === 'boolean')
  check('isCommandModifierDown 返回布尔值', typeof mod === 'boolean')
  check('窗口标题可读', typeof w.windowTitle(w.GetForegroundWindow()) === 'string')
}

// ── Report ──────────────────────────────────────────────────────────────────

console.log('\n' + '='.repeat(60))
failures.forEach((f) => console.log(f))
console.log(`  通过 ${passes.length} 项，失败 ${failures.length} 项`)
console.log('='.repeat(60))
process.exit(failures.length ? 1 : 0)
