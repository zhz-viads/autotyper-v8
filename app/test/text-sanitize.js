'use strict'

// Invisible-character cleanup.
//
// Everything this suite is about is by definition impossible to see in the
// output, so every fixture is built from explicit code points rather than
// pasted literals. A test file that says "check the zero-width space is gone"
// and contains a real zero-width space is a test file nobody can review, and
// one careless editor save away from testing nothing at all.
//
// The interesting half is not what gets removed. It is what must survive:
// U+200D holding an emoji family together, U+FE0F making a heart render as an
// emoji, tag characters spelling out a flag's subdivision. Strip those and the
// cleanup becomes a corruption.
//
// Touches no Win32 API and no keyboard.
//
//   node test/text-sanitize.js [--verbose]

const {
  sanitize, describeCleanup, DROP, SPACE_LIKE, LINE_LIKE,
} = require('../electron/typer/model/text')

const VERBOSE = process.argv.includes('--verbose')

const failures = []
const notes = []

function check(name, condition, detail) {
  const line = `${name}${detail ? '  (' + detail + ')' : ''}`
  if (condition) notes.push(`  PASS  ${line}`)
  else failures.push(`  FAIL  ${line}`)
}

const U = (...cps) => String.fromCodePoint(...cps)
const clean = (s) => sanitize(s).text

// Named so the assertions read as prose instead of hex.
const ZWSP = U(0x200b)
const ZWNJ = U(0x200c)
const ZWJ = U(0x200d)
const BOM = U(0xfeff)
const NBSP = U(0x00a0)
const NNBSP = U(0x202f)
const SHY = U(0x00ad)
const RLO = U(0x202e)
const WJ = U(0x2060)
const LSEP = U(0x2028)
const PSEP = U(0x2029)
const VS16 = U(0xfe0f)
const IDEO_SPACE = U(0x3000)

const MAN = U(0x1f468)
const WOMAN = U(0x1f469)
const GIRL = U(0x1f467)
const HEART = U(0x2764)
const BLACK_FLAG = U(0x1f3f4)
const SCOTLAND_TAGS = U(0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f)

// ── Left alone ──────────────────────────────────────────────────────────────

{
  const untouched = [
    ['ASCII 原样通过', 'Hello, world! (a+b)*c = 42;'],
    ['中文原样通过', '这是一段中文，带全角标点：破折号——省略号……'],
    ['换行与制表符原样通过', 'line one\n\tindented\nline three'],
    ['全角空格是可见字符，不动', `第一列${IDEO_SPACE}第二列`],
    ['emoji 与扩展区汉字原样通过', `${MAN}${HEART} 𠮷𩸽`],
  ]
  for (const [name, text] of untouched) {
    const r = sanitize(text)
    check(name, r.text === text && r.total === 0, `total=${r.total}`)
  }

  check('空输入不炸', clean('') === '' && clean(null) === '' && clean(undefined) === '')
}

// ── Dropped outright ────────────────────────────────────────────────────────

{
  check('零宽空格被删除', clean(`ab${ZWSP}cd`) === 'abcd')
  check('BOM 被删除（含串中间的）', clean(`${BOM}ab${BOM}cd`) === 'abcd')
  check('软连字符被删除', clean(`sepa${SHY}rate`) === 'separate')
  check('双向覆盖符被删除', clean(`user${RLO}gnp.exe`) === 'usergnp.exe')
  check('word joiner 被删除', clean(`a${WJ}b`) === 'ab')

  // Every entry in the table, not just the handful spelled out above — a name
  // in a map nothing exercises is a name that can be wrong forever.
  let allDropped = true
  for (const cp of DROP.keys()) {
    if (clean(`a${U(cp)}b`) !== 'ab') { allDropped = false; break }
  }
  check('DROP 表中每个字符都真被删除', allDropped, `${DROP.size} 个`)
}

// ── Replaced, not deleted ───────────────────────────────────────────────────

{
  // The tempting bug: treating a no-break space as invisible junk and deleting
  // it, which silently welds two words together.
  check('不换行空格变成普通空格，而不是被删掉', clean(`hello${NBSP}world`) === 'hello world')
  check('窄不换行空格同样变成空格', clean(`12${NNBSP}km`) === '12 km')

  let allSpaced = true
  for (const cp of SPACE_LIKE.keys()) {
    if (clean(`a${U(cp)}b`) !== 'a b') { allSpaced = false; break }
  }
  check('SPACE_LIKE 表中每个字符都变成一个空格', allSpaced, `${SPACE_LIKE.size} 个`)

  check('行分隔符变成换行', clean(`a${LSEP}b`) === 'a\nb')
  check('段分隔符变成换行', clean(`a${PSEP}b`) === 'a\nb')

  let allLines = true
  for (const cp of LINE_LIKE.keys()) {
    if (clean(`a${U(cp)}b`) !== 'a\nb') { allLines = false; break }
  }
  check('LINE_LIKE 表中每个字符都变成换行', allLines, `${LINE_LIKE.size} 个`)
}

// ── Carriage returns ────────────────────────────────────────────────────────

{
  // inject.js maps 0x0A to VK_RETURN and nothing to 0x0D, so an unhandled CR
  // goes out as a raw code point and most editors answer with a second break.
  check('CRLF 折成一个换行', clean('a\r\nb') === 'a\nb')
  check('整段 CRLF 文本不多打换行',
    clean('one\r\ntwo\r\nthree') === 'one\ntwo\nthree')
  check('孤立 CR 变成换行', clean('a\rb') === 'a\nb')
  check('LF 本身不受影响', clean('a\nb') === 'a\nb')

  const r = sanitize('a\r\nb\rc')
  check('CR 处理会被记录', r.total === 2, `total=${r.total}`)
}

// ── Load-bearing invisibles that must survive ───────────────────────────────

{
  const family = `${MAN}${ZWJ}${WOMAN}${ZWJ}${GIRL}`
  check('emoji 家庭里的 ZWJ 保留（删掉会拆成三个人）',
    clean(family) === family, `${Array.from(clean(family)).length} 个码点`)

  const heart = `${HEART}${VS16}`
  check('变体选择符跟在 emoji 后保留（删掉红心变成印刷符号）', clean(heart) === heart)

  const flag = `${BLACK_FLAG}${SCOTLAND_TAGS}`
  check('旗帜标签序列保留（删掉苏格兰旗变成黑旗）',
    clean(flag) === flag, `${Array.from(clean(flag)).length} 个码点`)

  check('汉字后的变体选择符保留', clean(`葛${U(0xfe00)}`) === `葛${U(0xfe00)}`)

  const mixed = `你好 ${family} 世界 ${flag}${ZWSP} 结束`
  check('清理与保留可以在同一段里共存',
    clean(mixed) === `你好 ${family} 世界 ${flag} 结束`)
}

// ── The same characters when they are not doing a job ───────────────────────

{
  check('字母之间的 ZWJ 被删除', clean(`ab${ZWJ}cd`) === 'abcd')
  check('汉字之间的 ZWJ 被删除', clean(`中${ZWJ}文`) === '中文')
  check('字母之间的 ZWNJ 被删除', clean(`ab${ZWNJ}cd`) === 'abcd')
  check('非 emoji 后的变体选择符被删除', clean(`a${VS16}b`) === 'ab')

  // Tag characters with no flag in front are the steganography case: this is
  // how a string carries a payload that renders as nothing at all.
  check('无旗帜前缀的标签字符被删除', clean(`hello${SCOTLAND_TAGS}`) === 'hello')
  check('标签字符藏在普通文字中间也被删除',
    clean(`he${U(0xe0041)}llo`) === 'hello')

  // Two joiners in a row: the second must be judged by what the author wrote,
  // not by what the first one turned into.
  check('连续 ZWJ 逐个按原文邻居判定', clean(`a${ZWJ}${ZWJ}b`) === 'ab')
}

// ── The report ──────────────────────────────────────────────────────────────

{
  const r = sanitize(`a${ZWSP}b${ZWSP}c${NBSP}d${BOM}`)
  check('总数等于各项之和',
    r.total === r.changes.reduce((n, c) => n + c.count, 0) && r.total === 4,
    `total=${r.total}`)
  check('同一个码点合并计数',
    r.changes.find((c) => c.cp === 0x200b).count === 2)
  check('按出现次数降序', r.changes[0].count === 2)
  check('每项都有可读的名字与动作',
    r.changes.every((c) => c.label && ['drop', 'space', 'newline'].includes(c.action)))

  const lines = describeCleanup(r.changes)
  check('describeCleanup 每项一行且带 U+ 码位',
    lines.length === r.changes.length && lines.every((l) => /^U\+[0-9A-F]{4,6} /.test(l)),
    lines[0])

  check('清理后长度 = 原长 - 删除数',
    Array.from(r.text).length === Array.from(`a${ZWSP}b${ZWSP}c${NBSP}d${BOM}`).length - 3)
}

// ── Switch it off ───────────────────────────────────────────────────────────

{
  const dirty = `a${ZWSP}b${NBSP}c\r\nd`
  const r = sanitize(dirty, { enabled: false })
  check('关掉后仍规范换行，但保留可选隐形字符', r.text === `a${ZWSP}b${NBSP}c\nd` && r.total > 0)
  check('关掉后仍移除危险控制符和 ANSI，规范 VT/FF',
    sanitize('a\b\x7f\x1b[31mb\r\nc\rd\v\f', { enabled: false }).text === 'ab\nc\nd\n\n')
}

// ── Invariants ──────────────────────────────────────────────────────────────

{
  const samples = [
    `a${ZWSP}${NBSP}b\r\nc${BOM}`,
    `${MAN}${ZWJ}${WOMAN} ${HEART}${VS16} ${BLACK_FLAG}${SCOTLAND_TAGS}`,
    `中文${ZWJ}混排 ${NNBSP}english${SHY}text${PSEP}尾`,
    'plain ascii only',
    `${RLO}${WJ}${LSEP}${SHY}`,
  ]

  let idempotent = true
  let stable = true
  let noLoneSurrogate = false
  for (const s of samples) {
    const once = sanitize(s)
    const twice = sanitize(once.text)
    if (twice.text !== once.text) idempotent = false
    // A second pass finding nothing is the stronger claim: it means the first
    // pass did not leave behind something it would have removed.
    if (twice.total !== 0) stable = false
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(once.text)) {
      noLoneSurrogate = true
    }
  }
  check('幂等：再清一次结果不变', idempotent)
  check('第二遍找不到任何可清理的字符', stable)
  check('不会撕开代理对（emoji / 扩展区汉字）', !noLoneSurrogate)

  // Nothing outside the three tables plus the contextual set may ever change.
  let onlyKnown = true
  for (let cp = 0x20; cp <= 0x2ffff; cp += 7) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue
    const s = `a${U(cp)}b`
    if (clean(s) === s) continue
    const known = DROP.has(cp) || SPACE_LIKE.has(cp) || LINE_LIKE.has(cp) ||
      cp === 0x200c || cp === 0x200d ||
      (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    if (!known) { onlyKnown = false; console.log(`    unexpected change at U+${cp.toString(16)}`); break }
  }
  check('扫描码位空间：只有已知字符会被改动', onlyKnown)
}

// ── Report ──────────────────────────────────────────────────────────────────

if (VERBOSE) notes.forEach((n) => console.log(n))
console.log('\n' + '='.repeat(62))
if (failures.length) {
  failures.forEach((f) => console.log(f))
  console.log('='.repeat(62))
  console.log(`  通过 ${notes.length} 项，失败 ${failures.length} 项`)
  console.log('='.repeat(62))
  process.exit(1)
}
console.log('='.repeat(62))
console.log(`  通过 ${notes.length} 项，失败 0 项`)
console.log('='.repeat(62))
