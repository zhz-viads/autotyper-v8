'use strict'

// Does "我的模型" type like the person it was trained on?
//
// Plans the training passages with a trained profile, records each plan the
// way the training box records a person, and measures the record with the
// calibration the person was measured with. The fields that matter must come
// back near the person — and the habits the person has must show up in the
// keystrokes, where the person would see them.
//
//   node test/personal-fidelity.js            the checks below
//   node test/personal-fidelity.js <profile>  also print the table for a
//                                             stored typing-profile.json

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { measure, merge } = require('../electron/typer/model/calibration')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { planRun, solveBaseDelay, correctionRate, PERSONAL_SLIP_SCALE } = require('../electron/typer/rhythm')
const { TRAINING_PASSAGES, recordOf, simulateTraining, fitOwnDelay } = require('../electron/typer/model/fit')
const { weakKeys } = require('../electron/typer/model/profile')
const { duration } = require('../electron/typer/model/event-timing')

// Synthetic engineering fixture, independently chosen simple fractions.
// No saved personal profile supplies these parameters or uniform counts.
const PERSON = Object.freeze({
  keys: 2400, sessions: 6, motorMean: 280, localVariance: 0.36, paceAutocorrelation: 0.65,
  dwellMean: 100, dwellSigma: 0.25, commaPause: 700, periodPause: 1100, thinkingRate: 0.08,
  pauseMedian: 1600, boundaryThinkingRate: 0.08, wordStartReach: 1.25, typoRate: 0.12,
  averageMsPerChar: 640, warmupSlowdown: 0.25, enterLead: 1800, enterPause: 3200,
  detectionLag: 1.5, punctSpace: [80, 16],
  keyStats: Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map((k) => [k, k === 'l' ? [100, 30] : [100, 8]])),
})

const ratio = (got, want) => got / want

function checkPassagesMatchUi() {
  const app = fs.readFileSync(path.join(__dirname, '../src/App.vue'), 'utf8')
  const literal = app.match(/const TRAINING_TEXTS = \[([\s\S]*?)\n\]/)
  assert.ok(literal, 'TRAINING_TEXTS not found in App.vue')
  // eslint-disable-next-line no-new-func
  const texts = Function(`return [${literal[1]}]`)()
  assert.deepEqual(texts, [...TRAINING_PASSAGES])
  for (const text of texts) {
    const lines = text.split('\n').length - 1
    const commas = (text.match(/[,;](?=[\s\S])/g) || []).length
    const stops = (text.match(/[.!?](?=[\s\S])/g) || []).length
    assert.ok(lines >= 6 && commas >= 6 && stops >= 6, 'each passage must measure line breaks, commas and full stops')
  }
  console.log('PASS training passages in the UI and the fitter are the same text, with enough of every stop to measure')
}

function checkHabitMeasurement() {
  // Type passage 1 by hand, as a script: every "l" first comes out as "k",
  // every full stop is preceded by a stray space, and each line break waits.
  const text = TRAINING_PASSAGES[0]
  const events = []
  let t = 0
  const press = (key, gap = 300) => {
    t += gap
    const ch = key === 'Backspace' ? 'Backspace' : key === ' ' || key === '\n' ? key
      : key === ',' || key === ';' ? ',' : key === '.' ? '.' : 'key'
    events.push({ ch, key, down: t, up: t + 80 })
  }
  for (const ch of text) {
    if (ch === 'l') { press('k'); press('Backspace', 500) }
    if (ch === '.') { press(' '); press('Backspace', 400) }
    press(ch, ch === '\n' ? 1500 : events.at(-1)?.key === '\n' ? 2500 : 300)
  }
  const { ok, profile } = measure({ events, outputChars: [...text].length, reference: text })
  assert.equal(ok, true)
  // Every "l" is tried twice, missed once; the retry counts as a try.
  const ls = [...text].filter((ch) => ch === 'l').length
  assert.deepEqual(profile.keyStats.l, [2 * ls, ls])
  assert.equal(profile.keyStats.e[1], 0)
  // Same for each full stop after a word; commas and colons go in first time.
  const marks = [...text].filter((ch, i) => /[,.!?;:]/.test(ch) && /[A-Za-z]/.test(text[i - 1])).length
  const stops = [...text].filter((ch, i) => ch === '.' && /[A-Za-z]/.test(text[i - 1])).length
  assert.deepEqual(profile.punctSpace, [marks + stops, stops])
  assert.equal(profile.detectionLag, 0)
  assert.equal(profile.enterLead, 1500)
  assert.equal(profile.enterPause, 2500)
  assert.ok(profile.wordStartReach > 0)
  assert.deepEqual(weakKeys(profile.keyStats).map((w) => w.key), ['l'])

  // Counts add across sittings instead of averaging.
  const twice = merge(merge(null, profile), profile)
  assert.deepEqual(twice.keyStats.l, [profile.keyStats.l[0] * 2, profile.keyStats.l[1] * 2])
  assert.deepEqual(twice.punctSpace, profile.punctSpace.map((n) => n * 2))
  console.log('PASS replaying a sitting against its passage finds the missed key, the stray space, the lag and the line-break stops')
}

function checkReplayIsExplained() {
  // A sitting whose keys only rebuild the text by appending and deleting at
  // the end — anything else was edited some other way and must not be counted.
  const record = (keys) => keys.map((key, i) => ({
    ch: key === 'Backspace' ? 'Backspace' : key === ' ' || key === '\n' ? key : 'key', key, down: i * 300, up: i * 300 + 80,
  }))
  const text = 'ab' + 'cd ef gh '.repeat(8)
  const clean = record([...text])
  assert.equal(measure({ events: clean, outputChars: [...text].length, reference: text }).ok, true)

  // Typed "xb", selected the x with the mouse and typed "a" over it, then went
  // on: the box shows the passage, the keys spell "xba…".
  const mouse = record(['x', 'b', 'a', ...text.slice(2)])
  const edited = measure({ events: mouse, outputChars: [...text].length, reference: text })
  assert.equal(edited.ok, false)
  assert.match(edited.reason, /对不上/)

  // A backspace with nothing to delete never changed the box.
  assert.equal(measure({ events: record(['Backspace', ...text]), outputChars: [...text].length, reference: text }).ok, false)
  // Keys that are not one character cannot be placed.
  const multi = record([...text])
  multi[3] = { ...multi[3], key: 'Process' }
  assert.equal(measure({ events: multi, outputChars: [...text].length, reference: text }).ok, false)

  // The reference itself has to be usable, and agree with the finished text.
  for (const reference of [42, '', 'x', 'y'.repeat(10001)]) {
    assert.equal(measure({ events: clean, reference }).ok, false, `reference ${String(reference).slice(0, 8)}`)
  }
  assert.equal(measure({ events: clean, outputChars: [...text].length - 1, reference: text }).ok, false)

  // Older samples carry no passage and are still measured for timing alone.
  const timing = clean.map(({ key, ...rest }) => rest)
  const old = measure({ events: timing, outputChars: [...text].length })
  assert.equal(old.ok, true)
  assert.equal(old.profile.keyStats, undefined)

  // With the passage, only backspaces that undid a real slip are corrections:
  // deleting a correct letter and typing it again is not one.
  const rate = (keys) => measure({ events: record(keys), outputChars: [...text].length, reference: text }).profile.typoRate
  assert.equal(rate([...text]), 0)
  assert.equal(rate(['a', 'b', 'Backspace', ...text.slice(1)]), 0)
  assert.ok(rate(['a', 'x', 'Backspace', ...text.slice(1)]) > 0.01)
  // Without it, every run still counts, as before.
  assert.ok(measure({ events: record(['a', 'b', 'Backspace', ...text.slice(1)]).map(({ key, ...rest }) => rest) }).profile.typoRate > 0.01)

  // A line break is a line break however the recorder spelled it.
  const lines = 'ab cd ef,\n'.repeat(8)
  const spelled = (enter) => record([...lines]).map((e) => e.key === '\n' ? { ...e, ch: enter, key: enter } : e)
  const a = measure({ events: spelled('\n'), outputChars: [...lines].length, reference: lines })
  const b = measure({ events: spelled('Enter'), outputChars: [...lines].length, reference: lines })
  assert.equal(a.ok && b.ok, true)
  assert.ok(Number.isFinite(b.profile.enterLead) && b.profile.enterLead === a.profile.enterLead)
  assert.equal(b.profile.enterPause, a.profile.enterPause)
  console.log('PASS a sitting the passage cannot explain is refused; old timing-only samples and either spelling of Enter still measure')
}

function checkRecordClock() {
  // The fitter's record runs on the worker's clock, Shift lead and lag included.
  const chars = [...'NASA and the BBC said: Alice met Bob at 9. OK? '.repeat(4)]
  const plan = planEvents(chars, { mode: 'natural', inject: 'scancode', baseDelay: 120, typo: true, seed: 5, personal: PERSON })
  const record = recordOf(plan.events)
  const [first, last] = [plan.events[0], plan.events.at(-1)]
  // The record starts at the first key; the run also waits before it.
  const before = first.gapBasis === 'press' ? Math.max(4, first.gap) : first.gap
  assert.ok(plan.events.some((ev) => ev.shiftStart && ev.shiftLead > 0))
  assert.equal(before + record.at(-1).up + (last.shiftEnd ? last.shiftLag : 0), duration(plan.events, 'scancode'))
  console.log('PASS the fitter records a plan on the same clock the worker types it')
}

function checkRoundTrip() {
  const ownDelay = fitOwnDelay(PERSON)
  assert.ok(ownDelay > PERSON.motorMean && ownDelay < PERSON.motorMean * 1.5, `own delay ${ownDelay}`)
  const twin = simulateTraining({ ...PERSON, ownDelay }, { delay: ownDelay, seeds: 6 })
  const within = (field, tolerance, want = PERSON[field]) => {
    const r = ratio(twin[field], want)
    assert.ok(Math.abs(r - 1) <= tolerance, `${field}: want ${want}, model ${twin[field]?.toFixed(3)}`)
  }
  within('motorMean', 0.04)
  // The user asked for fewer mistakes than they were measured making.
  within('typoRate', 0.2, PERSON.typoRate * PERSONAL_SLIP_SCALE)
  within('dwellMean', 0.15)
  within('commaPause', 0.2)
  within('enterLead', 0.3)
  within('enterPause', 0.3)
  within('averageMsPerChar', 0.2)
  assert.ok(Math.sqrt(twin.localVariance) > 0.55, 'an uneven typist stays uneven')
  console.log(`PASS the trained model, measured like its person, comes back as them (own pace ${ownDelay}ms)`)
}

function checkHabitsInKeystrokes() {
  const text = TRAINING_PASSAGES.join('\n').repeat(2)
  const chars = [...text]
  const opts = { mode: 'natural', inject: 'scancode', baseDelay: 400, typo: true }
  const lSeen = chars.filter((ch) => ch === 'l').length
  const otherSeen = chars.filter((ch) => /[a-km-z]/.test(ch)).length
  const punct = chars.filter((ch, i) => /[,.!?;:]/.test(ch) && /[A-Za-z]/.test(chars[i - 1])).length
  let lSlips = 0, otherSlips = 0, spaceSlips = 0
  for (let seed = 1; seed <= 6; seed++) {
    const run = planRun(chars, { ...opts, seed, personal: PERSON })
    assert.equal(replay(run.events), text)
    for (const [i, mistake] of run.typos) {
      if (mistake.kind === 'space-before-punctuation') spaceSlips++
      else if (chars[i] === 'l') lSlips++
      else if (/[a-z]/.test(chars[i])) otherSlips++
    }
  }
  // The synthetic weak key has 30 misses per 100 tries versus 8 for others.
  // Cooling-off stretches and caps compress the generated contrast.
  assert.ok(lSlips / lSeen > 1.6 * (otherSlips / otherSeen), `L ${lSlips}/${lSeen * 6} vs other ${otherSlips}/${otherSeen * 6}`)
  assert.ok(spaceSlips / (punct * 6) > 0.08, `space before punctuation ${spaceSlips}/${punct * 6}`)
  console.log('PASS the weak key is missed more, and the stray space before punctuation appears')
}

function checkWearsDown() {
  // A quarter of an hour of typing: later thirds miss more and move slower.
  const chars = [...TRAINING_PASSAGES.join('\n').repeat(2)]
  const thirds = { errors: [0, 0, 0], keys: [0, 0, 0], gaps: [[], [], []] }
  for (let seed = 1; seed <= 8; seed++) {
    const plan = planEvents(chars, { mode: 'natural', inject: 'scancode', baseDelay: 400, typo: true, seed, personal: PERSON })
    const record = recordOf(plan.events)
    const end = record.at(-1).down
    let back = false
    record.forEach((e, i) => {
      const third = Math.min(2, Math.floor(e.down / end * 3))
      if (e.ch === 'Backspace') { if (!back) thirds.errors[third]++; back = true; return }
      back = false
      thirds.keys[third]++
      const prev = record[i - 1]
      if (prev && e.ch === 'key' && prev.ch === 'key') thirds.gaps[third].push(e.down - prev.down)
    })
  }
  const rate = (k) => thirds.errors[k] / thirds.keys[k]
  const med = (a) => a.sort((x, y) => x - y)[a.length >> 1]
  assert.ok(rate(2) > rate(0) * 1.1, `errors ${rate(0).toFixed(3)} → ${rate(2).toFixed(3)}`)
  assert.ok(med(thirds.gaps[2]) > med(thirds.gaps[0]), 'later letters come slower')
  const overall = thirds.errors.reduce((a, b) => a + b) / thirds.keys.reduce((a, b) => a + b)
  const [lo, hi] = [0.08, 0.14].map((x) => x * PERSONAL_SLIP_SCALE)
  assert.ok(overall > lo && overall < hi, `overall corrections ${overall.toFixed(3)}`)
  console.log(`PASS over a long run the hands tire: corrections ${(rate(0) * 100).toFixed(1)}% → ${(rate(2) * 100).toFixed(1)}%, letters slower`)
}

function checkMoreHabits() {
  // Measured: "On" as "ON", deleting correct letters to start a word again,
  // a stop inside a word, which wrong key replaces which, and the slip kinds.
  const record = (keys) => {
    let t = 0
    return keys.map((key, i) => {
      // Each "m" of "lemon" waits three seconds: a stop inside a word.
      t += 300 + (key === 'm' ? 3000 : 0)
      return { ch: key === 'Backspace' ? 'Backspace' : key === ' ' || key === '\n' ? key : 'key', key, down: t, up: t + 80 }
    })
  }
  const text = 'xx On the hill we sat. ' + 'cold tea and lemon cake, '.repeat(4)
  const ref = [...text]
  const keys = []
  ref.forEach((ch, i) => {
    if (i === 4) keys.push('N', 'Backspace')                    // Shift carried
    if (i === 6) keys.push('t', 'h', 'Backspace', 'Backspace')  // second thoughts
    if (i === 11) keys.push('l', 'i', 'Backspace', 'Backspace')  // "hill" as "hlil"
    if (ch === 'l' && i > 23) keys.push('k', 'Backspace')       // meant l, hit k
    keys.push(ch)
  })
  const { ok, profile } = measure({ events: record(keys), outputChars: ref.length, reference: text })
  assert.equal(ok, true)
  // Shift carry counts the first opportunity at each eligible source position.
  assert.deepEqual(profile.shiftCarry, [1, 1])
  assert.equal(profile.restarts[1], 1)
  assert.equal(profile.restartLength, 2)
  assert.equal(profile.confusions.lk, 8, JSON.stringify(profile.confusions))
  assert.deepEqual(profile.slipKinds, { case: 1, transpose: 1, substitution: 8 })
  assert.ok(profile.midWordStop[1] >= 4 && profile.midWordPause >= 3000, JSON.stringify(profile.midWordStop))
  assert.deepEqual(profile.pairStats.ol, [8, 4], 'the l of "cold" is counted after its o')
  // Only the slips are corrections: the second thoughts are not.
  const outputKeys = keys.filter((k) => k !== 'Backspace').length
  assert.equal(profile.typoRate, 10 / outputKeys)

  // Planned: with the habits, the new kinds appear, replay exactly, and a
  // second thought is not counted as a correction.
  const person = { ...PERSON, ownDelay: 430, shiftCarry: [20, 6], restarts: [200, 12], restartLength: 2,
    midWordStop: [800, 120], midWordPause: 1500, confusions: { lk: 9, lo: 1 }, slipKinds: { substitution: 20, transpose: 10, insertion: 8 } }
  const chars = [...TRAINING_PASSAGES.join('\n')]
  const kinds = {}
  let ownWrong = 0, otherWrong = 0
  for (let seed = 1; seed <= 6; seed++) {
    const run = planRun(chars, { mode: 'natural', inject: 'scancode', baseDelay: 430, typo: true, seed, personal: person })
    assert.equal(replay(run.events), TRAINING_PASSAGES.join('\n'))
    for (const [i, m] of run.typos) {
      kinds[m.kind] = (kinds[m.kind] || 0) + 1
      if (m.kind === 'neighbor' && chars[i] === 'l') m.ops[0].ch === 'k' ? ownWrong++ : otherWrong++
      if (m.kind === 'shift-carry') assert.equal(m.ops[1].ch, chars[i + 1].toUpperCase())
    }
  }
  assert.ok(kinds['shift-carry'] > 0 && kinds.restart > 0, JSON.stringify(kinds))
  assert.ok(ownWrong > otherWrong, `meant l: k ${ownWrong}, other ${otherWrong}`)
  const restartOnly = new Map([[5, { kind: 'restart', skip: 0, ops: [{ ch: 'a' }, { back: true }, { ch: 'a' }] }]])
  assert.equal(correctionRate(chars, restartOnly), 0)
  const plan = planRun(chars, { mode: 'natural', inject: 'scancode', baseDelay: 430, typo: true, seed: 3, personal: person })
  assert.ok(plan.pauseKinds.some((k, i) => k === 'attention' && /[A-Za-z]/.test(chars[i]) && /[A-Za-z]/.test(chars[i - 1])),
    'stops inside a word')

  // Faster than one's own pace costs accuracy, slower buys some back.
  const habitsAt = (d) => planRun(chars, { mode: 'natural', inject: 'scancode', baseDelay: d, typo: true, seed: 3, personal: person }).typist.habits.speedErrorMul
  assert.ok(habitsAt(260) > 1.15 && habitsAt(430) === 1 && habitsAt(700) < 1, `${habitsAt(260)} ${habitsAt(430)} ${habitsAt(700)}`)
  console.log(`PASS Shift carried, second thoughts, stops inside a word, own wrong keys and slip kinds are measured and typed; faster slips more (×${habitsAt(260).toFixed(2)})`)
}

function checkPersonalSolve() {
  // A personal run refits its mistakes at every speed, so its length is not
  // monotonic in the interval. Any length an actual plan produced must be
  // found again within 1%, bounds must not invert, and the quote must be the
  // plan that runs.
  const texts = [
    [...'The quick brown fox jumps over the lazy dog, then naps. A second line follows.\nAnd one more.'],
    [...('The evening train slowed, and a woman closed her book. NASA filed a second report.\n' +
      'After a long pause, the clerk checked the numbers. ').repeat(6)],
  ]
  let solves = 0
  for (const chars of texts) {
    for (const seed of [7, 42, 2301]) {
      const opts = { mode: 'natural', inject: 'auto', typo: true, seed, personal: { ...PERSON, ownDelay: 430 } }
      // 250 is the review's case where bisection took the other crossing.
      for (const d of [95, 196, 250, 297, 398, 499, 600, 701]) {
        const target = planRun(chars, { ...opts, baseDelay: d }).runMs
        const s = solveBaseDelay(chars, opts, target, { min: 70, max: 5000 })
        assert.ok(Math.abs(s.totalMs / target - 1) <= 0.01, `${chars.length} chars, seed ${seed}: ${d}ms gives ${target}, solved ${JSON.stringify(s)}`)
        assert.equal(s.clamped, null)
        assert.ok(s.minMs <= s.maxMs)
        assert.equal(planRun(chars, { ...opts, baseDelay: s.delay }).runMs, s.totalMs)
        solves++
      }
      // Two close bounds either way round in time still come back ordered,
      // and bounds finer than the rounding are kept to.
      for (const [min, max] of [[80, 85], [430, 436], [70.004, 70.006]]) {
        const s = solveBaseDelay(chars, opts, planRun(chars, { ...opts, baseDelay: max }).runMs, { min, max })
        assert.ok(s.minMs <= s.maxMs && s.clamped === null, JSON.stringify(s))
        assert.ok(s.delay >= min && s.delay <= max, `delay ${s.delay} outside ${min}–${max}`)
      }
    }
  }
  console.log(`PASS personal duration solve finds ${solves} lengths real plans produced, within 1%, as the plan that runs`)
}

function printTable(file) {
  const personal = JSON.parse(fs.readFileSync(file, 'utf8')).profile
  const ownDelay = personal.ownDelay || fitOwnDelay(personal)
  const twin = simulateTraining({ ...personal, ownDelay }, { delay: ownDelay, seeds: 8 })
  console.log(`\nown pace ${ownDelay}ms`)
  for (const field of ['motorMean', 'localVariance', 'dwellMean', 'commaPause', 'periodPause', 'enterLead', 'enterPause',
    'thinkingRate', 'boundaryThinkingRate', 'wordStartReach', 'typoRate', 'averageMsPerChar']) {
    const you = personal[field], model = twin[field]
    const gap = Number.isFinite(you) && Number.isFinite(model) ? `${Math.round((model / you - 1) * 100)}%` : '—'
    console.log(field.padEnd(22), String(you?.toFixed?.(3) ?? '—').padStart(10), String(model?.toFixed?.(3) ?? '—').padStart(10), gap.padStart(6))
  }
}

checkPassagesMatchUi()
checkHabitMeasurement()
checkReplayIsExplained()
checkRecordClock()
checkRoundTrip()
checkHabitsInKeystrokes()
checkWearsDown()
checkMoreHabits()
checkPersonalSolve()
if (process.argv[2]) printTable(process.argv[2])
