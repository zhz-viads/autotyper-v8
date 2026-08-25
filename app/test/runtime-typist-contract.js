'use strict'

// Proves that the eight typist templates are part of the schedule that reaches
// the worker, rather than UI-only labels. This test stays deliberately close to
// the production seam: planEvents() is the exact function worker.js calls.

const fs = require('fs')
const path = require('path')
const { planEvents, replay } = require('../electron/typer/model/planner')
const { HUMAN_TYPIST_TEMPLATES } = require('../electron/typer/rhythm')
const { createTargetTracker, isEligibleTarget } = require('../electron/typer/target')

const checks = []
function check(name, condition, detail = '') {
  checks.push({ name, condition: !!condition, detail })
}

function scheduleFor(typistId, seed) {
  const text = Array.from(
    'The quick brown fox jumps over the lazy dog. ' +
    'People pause at sentences, speed through familiar words, and correct slips. '.repeat(18)
  )
  return {
    text,
    plan: planEvents(text, {
      mode: 'natural',
      baseDelay: 220,
      typistId,
      seed,
      typo: true,
    }),
  }
}

function signature(plan) {
  // Keep enough of the real event stream to distinguish rhythm, holds and
  // corrections without turning this into a fragile full snapshot test.
  return plan.events.slice(0, 240)
    .map((event) => `${event.t}:${event.gap}:${event.hold}:${event.ch || ''}`)
    .join('|')
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length)
}

function visibleProfile(typistId) {
  const text = Array.from(
    ('The quick brown fox jumps over the lazy dog. ' +
    'People pause, think, change hands, and correct small slips. ').repeat(12)
  )
  const gaps = []
  const holds = []
  const typoCounts = []
  const runPerChar = []
  let longPauses = 0

  for (let seed = 1; seed <= 16; seed++) {
    const plan = planEvents(text, {
      mode: 'natural',
      baseDelay: 100,
      typistId,
      seed: seed * 7919,
      typo: true,
    })
    typoCounts.push(plan.meta.typoCount)
    runPerChar.push(plan.runMs / text.length)
    for (const event of plan.events) {
      if (event.gapBasis === 'press') {
        gaps.push(event.gap)
        if (event.gap >= 300) longPauses++
      }
      holds.push(event.hold)
    }
  }

  const gapMean = mean(gaps)
  const gapVariance = mean(gaps.map((gap) => (gap - gapMean) ** 2))
  return {
    msPerChar: mean(runPerChar),
    gapCv: Math.sqrt(gapVariance) / gapMean,
    longPausesPerKey: longPauses / gaps.length,
    hold: mean(holds),
    typos: mean(typoCounts),
  }
}

const workerSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'typer', 'worker.js'), 'utf8')
const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8')
const appSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.vue'), 'utf8')
const portableScriptPath = path.join(__dirname, '..', 'make-portable-v8.ps1')
const portableSource = fs.readFileSync(portableScriptPath, 'utf8')
const packageSource = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
const startTypingSource = mainSource.slice(
  mainSource.indexOf('function startTyping'),
  mainSource.indexOf('// ── IPC')
)

check('UI sends the selected or duration-resolved typistId when a run starts',
  /startTyping\([\s\S]*?typistId:\s*durationResult\.value\?\.typistId\s*\|\|\s*typistId\.value/.test(appSource))
check('Worker forwards typistId into the production event planner',
  /planEvents\([\s\S]*?typistId:\s*opts\.typistId\s*\|\|\s*['"]auto['"]/.test(workerSource))
check('Duration planning receives the selected typist and error tendency',
  /planDuration\([\s\S]*?typistId:\s*typistId\.value[\s\S]*?typoRate:/.test(appSource))
check('Main process forwards typistId into duration solving',
  /plan-duration[\s\S]*?solveBaseDelay\([\s\S]*?typistId,[\s\S]*?typoRate:/.test(mainSource))
check('Eight human typist templates are available', HUMAN_TYPIST_TEMPLATES.length === 8)
check('Every typist has a distinct physical minimum interval',
  new Set(HUMAN_TYPIST_TEMPLATES.map((template) => template.minDelay)).size === 8)
check('UI derives the speed floor from the selected typist',
  /selectedTypist\.value\?\.minDelay\s*\|\|\s*naturalMinDelay\.value/.test(appSource))
check('Selecting a fixed typist adopts that typist base interval',
  /applyTypistTiming\([\s\S]*?delay\.value\s*=\s*selectedTypist\.value\.anchorMs/.test(appSource))

check('Main captures a target hint before hiding its own window',
  startTypingSource.indexOf('w.GetForegroundWindow()') < startTypingSource.indexOf('mainWindow.hide()') &&
  /targetHwndHint:\s*targetHint\s*&&\s*targetHint\.hwnd/.test(startTypingSource))
check('Worker waits for repeated foreground samples instead of one-shot capture',
  /TARGET_STABLE_SAMPLES\s*=\s*3/.test(workerSource) &&
  /acquireTarget\(opts\)/.test(workerSource))
check('Worker reports target acquisition failure instead of staying hidden',
  /没有检测到稳定的目标输入界面/.test(workerSource) &&
  /本次没有发送任何按键/.test(workerSource))
check('Renderer keeps the app visible by default',
  /const hideWhileTyping = ref\(false\)/.test(appSource))
check('Main process only hides after an explicit opt-in',
  /let hideWhileTyping = false/.test(mainSource) &&
  /hideWhileTyping = opts\.hideWhileTyping === true/.test(mainSource))
check('Legacy hidden-by-default settings cannot override the new default',
  /HIDE_PREFERENCE_VERSION\s*=\s*1/.test(appSource) &&
  /s\.hidePreferenceVersion === HIDE_PREFERENCE_VERSION/.test(appSource) &&
  /hidePreferenceVersion:\s*HIDE_PREFERENCE_VERSION/.test(appSource))
check('The UI explains visible default and target failure behaviour',
  /默认保持软件可见/.test(appSource) && /未识别到目标时不会发送按键/.test(appSource))
check('Native keyboard code loads after the Electron window can open',
  mainSource.indexOf('function startTyping') < mainSource.indexOf("require('./typer/win32')"))
check('A missing native keyboard module produces a visible Chinese error',
  /键盘组件未能加载/.test(mainSource) && /隔离了 koffi\.node/.test(mainSource))
check('A worker-side native module failure is translated into an actionable error',
  /cannot find module/i.test(mainSource) && /键盘组件在启动输入时被拦截或缺失/.test(mainSource))
check('Portable ZIP builder is PowerShell 5.1 safe ASCII',
  fs.readFileSync(portableScriptPath).every((byte) => byte < 128))
check('Portable package keeps the complete app under one top-level folder',
  /AutoTyperV8\//.test(portableSource) && /koffi\.node/.test(portableSource))
check('Package scripts expose the portable-folder delivery path',
  /package-portable/.test(packageSource) && /make-portable-v8\.ps1/.test(packageSource))

check('Target eligibility rejects the app itself',
  !isEligibleTarget({ hwnd: '20', title: '自动打字器 v8' }, ['20']))
check('Target eligibility rejects transient blank foreground windows',
  !isEligibleTarget({ hwnd: '30', title: '' }, []))
check('Target eligibility rejects the Windows desktop',
  !isEligibleTarget({ hwnd: '40', title: 'Program Manager' }, []))

const handoffTracker = createTargetTracker({ selfHwnds: ['10'], hint: '99', stableSamples: 3 })
const handoffSequence = [
  handoffTracker.observe({ hwnd: '10', title: '自动打字器 v8' }),
  handoffTracker.observe({ hwnd: '0', title: '' }),
  handoffTracker.observe({ hwnd: '99', title: 'target.txt - Notepad' }),
  handoffTracker.observe({ hwnd: '99', title: 'target.txt - Notepad' }),
  handoffTracker.observe({ hwnd: '99', title: 'target.txt - Notepad' }),
]
check('Target handoff tolerates transients and accepts only three stable samples',
  handoffSequence.slice(0, 4).every((value) => value === null) && handoffSequence[4]?.hwnd === '99')

const wrongWindowTracker = createTargetTracker({ hint: '77', stableSamples: 3 })
check('A remembered target cannot silently switch to another titled window',
  [1, 2, 3, 4].every(() => wrongWindowTracker.observe({ hwnd: '88', title: 'Another window' }) === null))

const seed = 0x8badf00d
const fixedRuns = HUMAN_TYPIST_TEMPLATES.map((template) => ({
  template,
  ...scheduleFor(template.id, seed),
}))

for (const run of fixedRuns) {
  check(`${run.template.name} reaches the production plan`,
    run.plan.meta.typist?.id === run.template.id && run.plan.meta.typist?.selection === 'fixed')
  check(`${run.template.name} keeps final text exact after corrections`,
    replay(run.plan.events) === run.text.join(''))
}

for (const template of HUMAN_TYPIST_TEMPLATES) {
  const belowFloor = planEvents(Array.from('minimum interval contract'), {
    mode: 'natural', baseDelay: 10, typistId: template.id, seed: 9127, typo: false,
  })
  check(`${template.name} enforces its own minimum interval`,
    belowFloor.meta.typist?.effectiveBase === template.minDelay)
}

const uniqueSignatures = new Set(fixedRuns.map((run) => signature(run.plan)))
check('Fixed templates change the emitted key schedule',
  uniqueSignatures.size === HUMAN_TYPIST_TEMPLATES.length,
  `${uniqueSignatures.size}/${HUMAN_TYPIST_TEMPLATES.length} unique`)

const uniqueTypoRates = new Set(fixedRuns.map((run) => run.plan.meta.typist.effectiveTypoRate.toFixed(6)))
check('Templates carry different error tendencies into typo planning',
  uniqueTypoRates.size >= 5, `${uniqueTypoRates.size} distinct rates`)

const sameTemplateA = scheduleFor('average-balanced', 1001).plan
const sameTemplateB = scheduleFor('average-balanced', 1002).plan
check('The same fixed model is not a repeated recording',
  signature(sameTemplateA) !== signature(sameTemplateB))
check('The same fixed model varies its per-session error tendency',
  sameTemplateA.meta.typist.effectiveTypoRate !== sameTemplateB.meta.typist.effectiveTypoRate)

const autoFast = scheduleFor('auto', 71).plan
const autoSlow = scheduleFor('auto', 72).plan
check('Auto selection is reported by the actual run plan',
  autoFast.meta.typist?.selection === 'auto' && autoSlow.meta.typist?.selection === 'auto')

// These comparisons protect what a person can actually see, not merely that
// eight different IDs reached the planner. They intentionally use ratios so
// small tuning changes do not turn this into a brittle snapshot test.
const visible = Object.fromEntries(HUMAN_TYPIST_TEMPLATES.map(
  (template) => [template.id, visibleProfile(template.id)]
))
check('Careful and fast typists have visibly different overall pace',
  visible['fast-precise'].msPerChar < visible['slow-careful'].msPerChar * 0.80)
check('Careful typists hold keys noticeably longer than fast error-prone typists',
  visible['slow-careful'].hold > visible['fast-error-prone'].hold * 1.25)
check('Error-prone rhythm is substantially more irregular than precise rhythm',
  visible['fast-error-prone'].gapCv > visible['fast-precise'].gapCv * 1.50)
check('Careful rhythm produces substantially more long pauses than precise rhythm',
  visible['slow-careful'].longPausesPerKey > visible['fast-precise'].longPausesPerKey * 1.35)
check('Error-prone and careful models have visibly different correction frequency',
  visible['slow-alternating'].typos > visible['slow-careful'].typos * 3)

const repeatedWordChars = Array.from('keyboard keyboard keyboard keyboard keyboard keyboard keyboard keyboard')
const repeatedWordPlan = planEvents(repeatedWordChars, {
  mode: 'natural', baseDelay: 176, typistId: 'fast-precise', seed: 0x1e77e2, typo: false,
})
const wordGapPatterns = []
let currentWordGaps = []
for (let i = 0; i < repeatedWordChars.length; i++) {
  if (/^[A-Za-z]$/.test(repeatedWordChars[i])) {
    currentWordGaps.push(repeatedWordPlan.events[i].gap)
  } else if (currentWordGaps.length) {
    wordGapPatterns.push(currentWordGaps)
    currentWordGaps = []
  }
}
if (currentWordGaps.length) wordGapPatterns.push(currentWordGaps)
check('Every English word contains multiple per-letter speeds',
  wordGapPatterns.every((gaps) => new Set(gaps).size >= Math.ceil(gaps.length * 0.60)))
check('Repeated words do not replay the same per-letter timing pattern',
  new Set(wordGapPatterns.map((gaps) => gaps.join(','))).size === wordGapPatterns.length)

const lengthOpts = {
  mode: 'natural', baseDelay: 212, typistId: 'average-balanced', seed: 0x7ed61, typo: false,
}
const shortPrefix = planEvents(Array.from('key '), lengthOpts).events.slice(1, 3).map((e) => e.gap)
const longPrefix = planEvents(Array.from('keyboard '), lengthOpts).events.slice(1, 3).map((e) => e.gap)
check('Word length participates in per-letter timing',
  shortPrefix.join(',') !== longPrefix.join(','))

const failures = checks.filter((item) => !item.condition)
for (const item of checks) {
  console.log(`  ${item.condition ? 'PASS' : 'FAIL'}  ${item.name}${item.detail ? ` (${item.detail})` : ''}`)
}
console.log(`\n  ${checks.length - failures.length}/${checks.length} passed`)
process.exit(failures.length ? 1 : 0)
