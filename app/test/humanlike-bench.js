'use strict'

// Deterministic, offline observations, not a detector or a human-equivalence test.
// Dhakal et al., CHI 2018, Table 3: https://doi.org/10.1145/3173574.3174220
// Participant means/SDs are descriptive, NOT acceptance intervals for our seeds.
// No new timing parameter is introduced by this benchmark.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { planRun } = require('../electron/typer/rhythm')
const { keyForChar } = require('../electron/typer/keyboard-map')
const PINYIN = require('../electron/typer/model/pinyin-lengths-uni17.json')
const PINYIN_LENGTHS = new Map(Object.entries(PINYIN.groups).flatMap(([lengths, chars]) => [...chars].map((ch) => [ch, lengths.split(',').map(Number)])))

const SEEDS = [1, 42, 123, 2026, 24301, 65537, 20260805, 20261012]
const SPEED_BANDS = [120, 180, 220, 260, 320]
const TEXT = (
  'NASA and HTTP use capitals. We copy a short message, then check each word carefully.\n' +
  'The quiet reader types minimum, afternoon, question, and extraordinary. Price: $123.45; code: A9-B7!\n\n' +
  'A new paragraph starts here. Left and right hands alternate while a small error is corrected.\n'
).repeat(4)
const REFERENCE = {
  source: 'Dhakal et al. (2018), CHI, Table 3; DOI 10.1145/3173574.3174220',
  url: 'https://userinterfaces.aalto.fi/136Mkeystrokes/resources/chi-18-analysis.pdf',
  population: 'English transcription, 168960 volunteers; published participant summaries, not 8 preset targets',
  participantMeanIkiMs: 238.66, participantSdIkiMs: 111.60,
  participantMeanDwellMs: 116.25, participantSdDwellMs: 23.88,
  participantMeanCorrectionPercent: 6.31, participantSdCorrectionPercent: 4.48,
}
const METRIC_REFERENCES = Object.fromEntries([
  'ikiMedianMs', 'ikiCv', 'ikiLognormalKs', 'ikiTailPercent', 'lag1', 'sameFingerAlternateRatio',
  'withinBetweenWordRatio', 'pauseLocations', 'pauseDurations', 'plannedErrorPercent',
  'correctionLatency', 'shiftLeadLag', 'dwellByClass', 'pauseClasses',
].map((name) => [name, { researchRange: null, status: 'No verified comparable interval; observation only, no assertion' }]))
METRIC_REFERENCES.ikiMeanMs = { researchRange: null, descriptive: REFERENCE, caveat: 'Benchmark event-weighted, paper participant-weighted; paper excludes IKI above 5000ms' }
METRIC_REFERENCES.dwellMs = { researchRange: null, source: REFERENCE.url, descriptiveMean: 116.25, descriptiveSd: 23.88 }
METRIC_REFERENCES.correctionKeyPercent = { researchRange: null, source: REFERENCE.url, descriptiveMean: 6.31, descriptiveSd: 4.48, caveat: 'Paper counts correction keystrokes, not planned error episodes' }
METRIC_REFERENCES.detectionLag = { source: 'https://doi.org/10.1037/a0030014', descriptive: 'Corrected errors: 50% immediate, 22% after 1 key, 12% after 2, 5% after 3, 11% after 4+; sampled before word-boundary truncation' }
METRIC_REFERENCES.firstBackIki = { source: 'https://doi.org/10.1037/a0030014', descriptiveMeanMs: 469, caveat: 'Experiment 3 mean IKI preceding Backspace, not full onset-to-correction latency or a tolerance interval' }

const mean = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
function quantile(xs, q) {
  if (!xs.length) return null
  const ys = [...xs].sort((a, b) => a - b)
  const i = (ys.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i)
  return ys[lo] + (ys[hi] - ys[lo]) * (i - lo)
}
function distribution(xs) {
  const avg = mean(xs)
  return { n: xs.length, mean: avg, p10: quantile(xs, 0.1), p50: quantile(xs, 0.5), p90: quantile(xs, 0.9), p99: quantile(xs, 0.99),
    cv: avg > 0 ? Math.sqrt(mean(xs.map((x) => (x - avg) ** 2))) / avg : null }
}
function correlation(xs, ys) {
  if (xs.length < 2 || xs.length !== ys.length) return null
  const a = mean(xs), b = mean(ys)
  let cross = 0, va = 0, vb = 0
  for (let i = 0; i < xs.length; i++) { cross += (xs[i] - a) * (ys[i] - b); va += (xs[i] - a) ** 2; vb += (ys[i] - b) ** 2 }
  return va && vb ? cross / Math.sqrt(va * vb) : null
}
function normalCdf(x) {
  // Abramowitz-Stegun 7.1.26 approximation; numerical constants, not model targets.
  const z = Math.abs(x) / Math.sqrt(2), t = 1 / (1 + 0.3275911 * z)
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z)
  return (1 + (x < 0 ? -erf : erf)) / 2
}
function lognormalFit(xs) {
  const ys = xs.filter((x) => x > 0).sort((a, b) => a - b), logs = ys.map(Math.log)
  const mu = mean(logs), sigma = Math.sqrt(mean(logs.map((x) => (x - mu) ** 2)))
  if (!ys.length || !sigma) return { mu, sigma, ks: null }
  let ks = 0
  ys.forEach((x, i) => { const cdf = normalCdf((Math.log(x) - mu) / sigma); ks = Math.max(ks, Math.abs(cdf - i / ys.length), Math.abs((i + 1) / ys.length - cdf)) })
  // Parameters fitted on the same sample: this is a distance, NOT a KS p-value.
  return { mu, sigma, ks }
}
function position(chars, index) {
  if (index === 0) return 'start'
  const prev = chars[index - 1]
  if (prev === '\n') return 'paragraph'
  if (/[.!?]/.test(prev)) return 'sentence'
  if (/[,;:]/.test(prev)) return 'comma'
  if (/\s/.test(prev)) return 'word'
  return 'within'
}
function simulate(events, mode = 'auto') {
  // Real Injector, fake US-QWERTY Win32 boundary: never loads koffi/SendInput.
  let clock = 0, current = null
  const down = new Map(), shift = [], physical = [], timeline = []
  const w = {
    VK: { LSHIFT: 16, RETURN: 13, TAB: 9, BACK: 8 },
    KEYEVENTF_KEYUP: 2, KEYEVENTF_SCANCODE: 8, KEYEVENTF_UNICODE: 4, KEYEVENTF_EXTENDEDKEY: 1,
    scanCodeFor: (vk) => ({ scan: vk, extended: false }), isDeadKey: () => false,
    VkKeyScanExW: (cp) => { const k = keyForChar(String.fromCodePoint(cp)); return k ? k.key.toUpperCase().charCodeAt(0) | (k.shift ? 0x100 : 0) : -1 },
    keyInput: (wVk, wScan, dwFlags) => ({ u: { ki: { wVk, wScan, dwFlags } } }),
    sendInputs: (inputs) => {
      for (const event of inputs) {
        const ki = event.u.ki
        if (ki.dwFlags & 4) continue
        const code = ki.wScan || ki.wVk
        if (ki.dwFlags & 2) {
          const press = down.get(code)
          assert.ok(press, 'unmatched release in successful injection')
          const record = { ...press, up: clock, hold: clock - press.at }
          ;(code === 16 ? shift : physical).push(record)
          down.delete(code)
        } else {
          assert.ok(!down.has(code), 'duplicate physical down')
          down.set(code, { at: clock, event: current })
        }
      }
      return inputs.length
    },
  }
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/typer/inject.js'), 'utf8'), {
    module, require: (name) => { assert.equal(name, './win32'); return w },
  })
  const inj = new module.exports.Injector({ hkl: 1, mode })
  let lastHold = 0
  for (const ev of events) {
    clock += ev.gapBasis === 'press' ? Math.max(4, ev.gap - lastHold) : ev.gap
    current = ev
    const at = clock
    const result = inj.sendPlanned(ev, (ms) => { clock += ms })
    assert.equal(result.ok, true)
    lastHold = result.trailingMs ?? (clock - at)
    timeline.push({ ev, at: at + ((result.elapsedMs ?? lastHold) - lastHold), hold: lastHold })
  }
  assert.equal(down.size, 0)
  return { timeline, physical, shift, durationMs: clock }
}
function collect(band) {
  const chars = [...TEXT], iki = [], dwell = [], same = [], alternating = [], within = [], between = [], lead = [], lag = []
  const lagX = [], lagY = [], types = {}, dwellClasses = {}, pauses = {}, opportunities = {}, pauseClasses = {}, onsetToBack = []
  const detectionLags = [], firstBackIki = [], repeatedBackIki = []
  let mistakes = 0, backspaces = 0, physicalCount = 0, totalEvents = 0
  for (const seed of SEEDS) {
    const opts = { mode: 'natural', baseDelay: band, seed, typo: true }
    const plan = planEvents(chars, opts), raw = planRun(chars, opts)
    assert.equal(replay(plan.events), TEXT)
    raw.pauseKinds.forEach((kind, i) => { if (kind) (pauseClasses[kind] ||= []).push(raw.pauseMs[i]) })
    for (const mistake of raw.typos.values()) {
      types[mistake.kind] = (types[mistake.kind] || 0) + 1
      if (Number.isInteger(mistake.detectionLag)) detectionLags.push(mistake.detectionLag)
    }
    mistakes += raw.typos.size
    const sim = simulate(plan.events)
    assert.ok(Math.abs(sim.durationMs - plan.runMs) < 0.000001, 'estimate equals successful US-QWERTY simulated schedule')
    totalEvents += plan.events.length
    physicalCount += sim.physical.length + sim.shift.length
    const sequence = [], output = []
    let source = 0, wrongSince = null, previous = null, correcting = false
    for (const record of sim.timeline) {
      const { ev, at } = record
      if (previous) { const interval = at - previous.at; iki.push(interval); sequence.push(interval) }
      if (ev.t === 'back') {
        assert.ok(output.length, 'backspace crosses the beginning of this run')
        backspaces++
        if (previous) (previous.ev.t === 'back' ? repeatedBackIki : firstBackIki).push(at - previous.at)
        if (wrongSince !== null) { onsetToBack.push(at - wrongSince); wrongSince = null }
        output.pop()
      } else {
        output.push(ev.ch)
        if (!correcting && wrongSince === null && !TEXT.startsWith(output.join(''))) { wrongSince = at; correcting = true }
      }
      if (!correcting && ev.advance === 1 && previous?.ev.advance === 1) {
        const interval = at - previous.at
        const a = keyForChar(previous.ev.ch || ''), b = keyForChar(ev.ch || '')
        if (/^[a-z]$/i.test(previous.ev.ch || '') && /^[a-z]$/i.test(ev.ch || '') && a && b) {
          within.push(interval)
          if (a.hand === b.hand && a.finger === b.finger) same.push(interval)
          if (a.hand !== b.hand) alternating.push(interval)
        }
        if (/\s/.test(previous.ev.ch || '') && /^[a-z]$/i.test(ev.ch || '')) between.push(interval)
      }
      if (ev.gapBasis === 'press') {
        const site = position(chars, source), interval = previous ? at - previous.at : at
        opportunities[site] = (opportunities[site] || 0) + 1
        // 1000/2000ms are report bin edges, NOT asserted human target values.
        if (interval >= 1000) (pauses[site] ||= []).push(interval)
      }
      source += ev.advance
      if (ev.advance > 0) { correcting = false; wrongSince = null }
      previous = record
    }
    assert.equal(output.join(''), TEXT)
    lagX.push(...sequence.slice(0, -1)); lagY.push(...sequence.slice(1))
    for (const r of sim.physical) {
      dwell.push(r.hold)
      const k = keyForChar(r.event.ch || '')
      const label = r.event.t === 'back' ? 'backspace' : r.event.ch === ' ' ? 'space' : r.event.ch === '\n' ? 'enter' : k?.y === 0 ? 'number-row' : k?.finger === 0 ? 'pinky' : 'other'
      ;(dwellClasses[label] ||= []).push(r.hold)
    }
    for (const r of sim.shift) {
      const mains = sim.physical.filter((p) => p.at >= r.at && p.up <= r.up)
      assert.ok(mains.length)
      lead.push(mains[0].at - r.at); lag.push(r.up - mains[mains.length - 1].up)
      ;(dwellClasses.shift ||= []).push(r.hold)
    }
  }
  const ratio = (a, b) => b.length && quantile(b, 0.5) ? quantile(a, 0.5) / quantile(b, 0.5) : null
  return { id: `speed-${band}`, name: `${band} ms/字`, baseDelay: band, plans: SEEDS.length,
    sourceCharacters: chars.length * SEEDS.length, events: totalEvents,
    iki: distribution(iki), ikiUpTo5000: distribution(iki.filter((x) => x <= 5000)),
    lognormal: lognormalFit(iki), tail2000Percent: iki.filter((x) => x >= 2000).length / iki.length * 100,
    lag1: correlation(lagX, lagY), dwell: distribution(dwell),
    dwellByClass: Object.fromEntries(Object.entries(dwellClasses).map(([key, values]) => [key, distribution(values)])),
    sameFingerAlternateRatio: ratio(same, alternating), sameFingerN: same.length, alternateN: alternating.length,
    withinBetweenWordRatio: ratio(within, between), withinN: within.length, betweenN: between.length,
    pauses: Object.fromEntries(Object.keys(opportunities).map((key) => [key, { opportunities: opportunities[key], ...distribution(pauses[key] || []) }])),
    pauseClasses: Object.fromEntries(Object.entries(pauseClasses).map(([key, values]) => [key, distribution(values)])),
    plannedErrorPercent: mistakes / (chars.length * SEEDS.length) * 100, errorTypes: types,
    correctionKeyPercent: backspaces / physicalCount * 100, correctionLatency: distribution(onsetToBack),
    detectionLag: distribution(detectionLags), firstBackIki: distribution(firstBackIki), repeatedBackIki: distribution(repeatedBackIki),
    shiftLead: distribution(lead), shiftLag: distribution(lag), finalUncorrectedCharacters: 0 }
}
function benchmark() {
  return { schema: 2, seeds: SEEDS, speedBands: SPEED_BANDS, corpus: TEXT, reference: REFERENCE, metricReferences: METRIC_REFERENCES,
    definitions: {
      timing: 'Logical simulated send-batch timestamps, zero OS jitter; US-QWERTY, no dead keys; not measured hardware times',
      iki: 'Main-key down to next main-key down, including correction keys, excluding Shift; do not concatenate seed boundaries for lag-1',
      pause: 'Normal planned gap >=1000ms; preceding source character classification; bins are analysis choices, not human targets',
      dwellClasses: 'Mutually exclusive main-key classes: backspace, space, enter, number-row, pinky, other; Shift separately',
      errors: 'Episodes/source characters; first divergent output key to first Backspace down; distinct from correction-key percentage',
      limits: 'No verified acceptance intervals. No rollover by user decision. English corpus only; Chinese Unicode commits are not physical pinyin strokes.',
    }, rows: SPEED_BANDS.map(collect), chinese: chineseBenchmark() }
}
function chineseBenchmark() {
  const text = '我们每天学习中文，认真记录每一个变化。春天的花园充满阳光，孩子们一起观察天空。\n老师带着学生走进图书馆，阅读科学知识，然后回家整理笔记。银行门口有人骑车经过，音乐教室传来歌声。\n\n'.repeat(8)
  const chars = [...text]
  const rows = SPEED_BANDS.map((band) => {
    const lengths = [], durations = [], bySize = {}, allDurations = []
    let ambiguousGroups = 0, missingGroups = 0
    const selectionDelays = []
    for (const seed of SEEDS) {
      const opts = { mode: 'natural', seed, baseDelay: band, typo: false }
      const raw = planRun(chars, opts), plan = planEvents(chars, opts), sim = simulate(plan.events)
      assert.equal(replay(plan.events), text)
      assert.ok(Math.abs(sim.durationMs - plan.runMs) < 1e-6)
      raw.candidateMs.forEach((value) => { if (value > 0) selectionDelays.push(value) })
      for (let i = 1; i < chars.length; i++) {
        if (!raw.groupStart[i]) continue // Exclude the initial reading delay.
        const size = raw.groupLen[i], readings = chars.slice(i, i + size).map((ch) => PINYIN_LENGTHS.get(ch))
        if (readings.some((r) => !r)) { missingGroups++; continue }
        if (readings.some((r) => r.length !== 1)) { ambiguousGroups++; continue }
        const length = readings.reduce((sum, r) => sum + r[0], 0)
        const duration = sim.timeline[i + size - 1].at - (sim.timeline[i - 1].at + sim.timeline[i - 1].hold)
        lengths.push(length); durations.push(duration); allDurations.push(duration)
        const bucket = bySize[size] ||= { lengths: [], durations: [] }
        bucket.lengths.push(length); bucket.durations.push(duration)
      }
    }
    return { id: `speed-${band}`, name: `${band} ms/字`, groups: lengths.length, ambiguousGroups, missingGroups,
      candidateDelay: distribution(selectionDelays),
      pinyinLengthDurationCorrelation: correlation(lengths, durations), duration: distribution(allDurations),
      withinCharacterCount: Object.fromEntries(Object.entries(bySize).map(([size, bucket]) => [size, { n: bucket.lengths.length, correlation: correlation(bucket.lengths, bucket.durations) }])) }
  })
  return { corpus: text, seeds: SEEDS, researchRange: null, tableCharacters: PINYIN_LENGTHS.size,
    source: PINYIN.source, license: PINYIN.license,
    definition: 'Planner pseudo-word groups, not linguistic segmentation. Error-free Unicode commit path. Unambiguous full-pinyin length now shapes timing; ambiguous lengths keep inherited estimate. Candidate delay is modelled, not a real IME selection key. Total includes structural pauses; within-size correlations expose character-count confounding.', rows }
}
function markdown(result) {
  const n = (value, digits = 2) => value === null ? '待定' : value.toFixed(digits)
  const lines = ['# 拟真模型基准（第 9 阶段自适应与第 6 阶段迭代）', '',
    `固定 ${SEEDS.length} 个 seed × ${SPEED_BANDS.length} 个速度档，共 ${SEEDS.length * SPEED_BANDS.length} 份英文计划；每份 ${[...TEXT].length} 字符。耗时与回放均由离线真实 Injector 桩核对，不发送按键。`, '',
    '| 速度档 | IKI 中位/ms | CV | 对数正态 KS 距离 | ≥2s/% | lag-1 | 按压均值/ms | 同指/换手 | 词内/词间 | 错误事件/% | 纠错中位/ms | Shift 提前/滞后/ms |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|']
  for (const r of result.rows) lines.push(`| ${r.name} | ${n(r.iki.p50)} | ${n(r.iki.cv, 3)} | ${n(r.lognormal.ks, 3)} | ${n(r.tail2000Percent)} | ${n(r.lag1, 3)} | ${n(r.dwell.mean)} | ${n(r.sameFingerAlternateRatio)} | ${n(r.withinBetweenWordRatio)} | ${n(r.plannedErrorPercent)} | ${n(r.correctionLatency.p50)} | ${n(r.shiftLead.p50)}/${n(r.shiftLag.p50)} |`)
  lines.push('', '## 研究对照与适用边界', '',
    '[Dhakal 等，CHI 2018，表 3](https://userinterfaces.aalto.fi/136Mkeystrokes/resources/chi-18-analysis.pdf)：参与者平均 IKI 为 238.66ms（参与者间 SD 111.60ms），平均按压 116.25ms（SD 23.88ms），纠错按键比例 6.31%（SD 4.48%）。这是描述统计，不是通过区间，不能把均值 ± SD 当验收门槛。本表按事件汇总、主键 IKI 不含 Shift；速度档并非原论文八簇的复现。原研究允许 rollover，本程序按用户要求禁止，所以不可承诺整体现实等价。', '',
    '| 指标 | 研究参考区间 | 当前处理 |', '|---|---|---|',
    '| IKI 均值、按压、纠错按键比例 | 仅上述描述统计，未确认可迁移区间 | 记录，不做拟真通过断言 |',
    '| IKI 中位、CV、KS、长尾、lag-1 | 待定 | 固定口径记录，KS 不是 p 值 |',
    '| 同指/换手、词内/词间、停顿分类与概率 | 待定 | 中位数比、位置和机会数仅描述 |',
    '| 四类新增错误比例、纠错延迟、Shift 提前/滞后、分键类按压 | 待定 | 工程参数单独标注；不声称研究目标 |',
    '', '1s/2s 仅为统计分箱边界，不是研究目标或新增模型参数。停顿按前一个原文字符归类；“段末”在本语料中指换行后。纠错延迟从首次偏离目标前缀的发键到首次退格；重复字符错误不会错误地从第一个正确字符计时。Shift 为桩中计划的逻辑时差，不声称系统硬件实测。',
    '', '## 分键类按压（中位 ms；互斥主键类别，Shift 另计）', '',
    '| 速度档 | 空格 | 回车 | 退格 | Shift | 小指（非数字行） | 数字行 | 其他 |', '|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const r of result.rows) lines.push(`| ${r.name} | ${['space', 'enter', 'backspace', 'shift', 'pinky', 'number-row', 'other'].map((k) => n(r.dwellByClass[k]?.p50 ?? null)).join(' | ')} |`)
  lines.push('', '## 停顿位置（≥1s 次数 / 可观察机会数）', '', '| 速度档 | 首键 | 逗号类 | 句末 | 段末 | 词边界 | 词内 |', '|---|---:|---:|---:|---:|---:|---:|')
  for (const r of result.rows) lines.push(`| ${r.name} | ${['start', 'comma', 'sentence', 'paragraph', 'word', 'within'].map((k) => `${r.pauses[k]?.n || 0}/${r.pauses[k]?.opportunities || 0}`).join(' | ')} |`)
  lines.push('', '## 6.2 分类停顿（样本数／加量中位 ms；均为工程假设、非研究区间）', '',
    '| 速度档 | 阅读 | 长词计划 | 数字符号 | 段末回看 | 注意力离开 |', '|---|---:|---:|---:|---:|---:|')
  for (const r of result.rows) lines.push(`| ${r.name} | ${['reading', 'word', 'symbol', 'review', 'attention'].map((k) => `${r.pauseClasses[k]?.n || 0}/${n(r.pauseClasses[k]?.p50 ?? null)}`).join(' | ')} |`)
  lines.push('', '## 6.3 纠错时序（模型中位 ms，研究均值不可作通过区间）', '',
    '| 速度档 | 首次退格前 IKI | 连续退格 IKI | 从首次偏离到退格 | 已标注错误发现间隔中位（键） |',
    '|---|---:|---:|---:|---:|')
  for (const r of result.rows) lines.push(`| ${r.name} | ${n(r.firstBackIki.p50)} | ${n(r.repeatedBackIki.p50)} | ${n(r.correctionLatency.p50)} | ${n(r.detectionLag.p50)} |`)
  lines.push('', '## 中文节奏（6.5 接入后的计划观察）', '',
    'Unicode 17.0.0 Unihan 的 kTGH 2013 序号 1–3500 确定字集，kTGHZ2013 提取所有无声调全拼长度；3500 字全部有记录。Unicode License V3 通知在应用根目录随数据保留。全拼长度唯一的组已接入规划，多音字如“乐”无法凭单字表确定上下文读音，保留原估法并在评估中跳过。候选选择是附加时延，不是真的按了空格／数字键。', '',
    '| 速度档 | 可测组数 | 歧义跳过 | 未覆盖跳过 | 全拼长度/耗时 r | 固定 2 字组 r | 固定 3 字组 r | 固定 4 字组 r | 候选延迟中位/ms |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const r of result.chinese.rows) lines.push(`| ${r.name} | ${r.groups} | ${r.ambiguousGroups} | ${r.missingGroups} | ${n(r.pinyinLengthDurationCorrelation, 3)} | ${[2, 3, 4].map((size) => n(r.withinCharacterCount[size]?.correlation ?? null, 3)).join(' | ')} | ${n(r.candidateDelay.p50)} |`)
  lines.push('', '分组通常为 2–4 字；合并单字尾时可达 5 字，也可能有独立单字组，不是假称完成中文分词。耗时含组前结构停顿，剔除首组阅读；固定字数列用于观察字数混杂。全拼长度不等于实际 IME 键数（可能有简拼），相关性没有已核实的目标区间，不作为拟真通过断言。[Unihan 字段定义](https://www.unicode.org/reports/tr38/)；[官方许可](https://www.unicode.org/license.txt)。',
    '', '完整 p10/p50/p90/p99、错误类型构成、Shift 分布与样本数见同名 JSON 基线。没有依据的列不进行数值验收。第 9 阶段及 6.1–6.5 已改动 natural 计划；此表是新基线，不宣称整体人体等价。')
  return lines.join('\n') + '\n'
}
if (require.main === module) {
  const result = benchmark()
  const baseline = path.resolve(__dirname, 'fixtures/humanlike-baseline')
  if (process.argv.includes('--update')) {
    fs.writeFileSync(baseline + '.json', JSON.stringify(result, null, 2) + '\n')
    fs.writeFileSync(baseline + '.md', markdown(result))
    console.log('Updated deterministic humanlike baseline (explicit --update).')
  }
  if (process.argv.includes('--check')) {
    const checks = [
      () => assert.deepEqual(result, JSON.parse(fs.readFileSync(baseline + '.json', 'utf8'))),
      () => assert.deepEqual(result, benchmark()),
      () => assert.equal(distribution([1, 2, 3]).p50, 2),
      () => assert.equal(correlation([1, 2, 3], [2, 4, 6]), 1),
      () => assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6),
      () => assert.equal(PINYIN_LENGTHS.size, 3500),
      () => assert.deepEqual(PINYIN, JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/pinyin-lengths-uni17.json'), 'utf8'))),
      () => assert.equal([...Object.values(PINYIN.groups).join('')].length, 3500),
      () => assert.deepEqual(PINYIN_LENGTHS.get('女'), [2]),
      () => assert.deepEqual(PINYIN_LENGTHS.get('行'), [4]),
      () => assert.deepEqual(PINYIN_LENGTHS.get('乐'), [2, 3]),
      () => assert.ok([...PINYIN_LENGTHS.values()].every((lengths) => lengths.every((length) => Number.isInteger(length) && length > 0 && length <= 6))),
      () => assert.match(fs.readFileSync(path.join(__dirname, 'fixtures/UNICODE-LICENSE.txt'), 'utf8'), /UNICODE LICENSE V3/),
      () => assert.equal(fs.readFileSync(path.join(__dirname, '../UNICODE-LICENSE.txt'), 'utf8'),
        fs.readFileSync(path.join(__dirname, 'fixtures/UNICODE-LICENSE.txt'), 'utf8')),
    ]
    let passed = 0
    for (const check of checks) { check(); passed++ }
    console.log(`Humanlike benchmark: ${passed} passed, 0 failed; ${result.rows.length} English + ${result.chinese.rows.length} Chinese replay/timing groups; no human-equivalence assertions`)
  } else if (!process.argv.includes('--update')) console.log(process.argv.includes('--json') ? JSON.stringify(result, null, 2) : markdown(result))
}
module.exports = { benchmark, markdown, distribution, correlation, simulate }
