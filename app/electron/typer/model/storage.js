'use strict'

// Where the personal model lives.
//
// Deliberately ignorant of Electron: the caller passes a directory, so the
// store can be exercised from a plain test without an app instance. It is one
// small JSON file — the model is a few dozen numbers, not a database.

const fs = require('fs')
const path = require('path')

const FILE = 'typing-profile.json'
const VERSION = 1
const MAX_COUNT = 1e9
const SLIP_KINDS = new Set(['substitution', 'insertion', 'transpose', 'double', 'omission', 'case'])
const LIMITS = {
  habitVersion: [2, 2, true],
  keys: [1, MAX_COUNT, true], sessions: [1, MAX_COUNT, true], updated: [0, 8640000000000000, true],
  motorMean: [1, 60000], localVariance: [0, 16], paceAutocorrelation: [0, 1],
  dwellMean: [0, 600], dwellSigma: [0, 2], commaPause: [0, 30000], periodPause: [0, 30000],
  thinkingRate: [0, 1], pauseMedian: [0, 60000], boundaryThinkingRate: [0, 1],
  wordStartReach: [0, 100], typoRate: [0, 0.25], averageMsPerChar: [0, 600000],
  warmupSlowdown: [0, 0.7], enterLead: [0, 30000], enterPause: [0, 30000],
  detectionLag: [0, 6], correctionLatency: [0, 8], restartLength: [1, 6],
  midWordPause: [0, 30000], otherRetypes: [0, MAX_COUNT, true],
  ownDelay: [70, 5000], preferredDelay: [70, 5000],
  warmupLength: [0, 10000], fatigue: [0, 1], longThinkRate: [0, 1],
  detectRate: [0, 1], burstRate: [0, 1],
}
function validNumber(name, n) {
  const r = LIMITS[name]
  return !!r && Number.isFinite(n) && n >= r[0] && n <= r[1] && (!r[2] || Number.isSafeInteger(n))
}

function fileFor(dir) { return path.join(dir, FILE) }

// [tries, hits]: whole, non-negative, and never more hits than tries.
function isCountPair(value) {
  return Array.isArray(value) && value.length === 2 && value.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_COUNT) &&
    value[0] > 0 && value[1] <= value[0]
}

const COUNT_PAIRS = new Set(['punctSpace', 'shiftCarry', 'restarts', 'midWordStop'])
// Count maps and the keys each may hold: a letter, or two letters.
const PAIR_MAPS = { keyStats: /^[a-z]$/, pairStats: /^[a-z]{2}$/ }
const NUMBER_MAPS = { confusions: /^[a-z]{2}$/, slipKinds: /^[a-z]+$/ }

/**
 * Read the stored profile.
 *
 * A missing file is the normal state, not an error — it means "no calibration
 * yet", which the model already knows how to handle. A corrupt one is treated
 * the same way rather than thrown: losing a typing model is a nuisance, and
 * refusing to start the app over it would be worse.
 */
function load(dir) {
  try {
    const raw = fs.readFileSync(fileFor(dir), 'utf8')
    const data = JSON.parse(raw)
    if (!data || data.version !== VERSION || !data.profile) return null
    if (!validNumber('keys', data.profile.keys)) return null
    const profile = {}
    for (const [name, value] of Object.entries(data.profile)) {
      if (name === 'styleId' && ['skilled-steady', 'thoughtful-rhythmic', 'fast-bursty'].includes(value)) profile[name] = value
      else if (name === 'errorMix' || name === 'chunk') {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          profile[name] = Object.fromEntries(Object.entries(value).filter(([key, number]) => (name === 'chunk' ? ['bigram', 'trigram', 'word'] : ['adjacent', 'transpose', 'omission', 'duplicate', 'premature']).includes(key) && Number.isFinite(number) && number >= 0 && number <= 1))
        }
      } else if (COUNT_PAIRS.has(name)) {
        if (isCountPair(value)) profile[name] = value
      } else if (PAIR_MAPS[name]) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          profile[name] = Object.fromEntries(Object.entries(value)
            .filter(([key, pair]) => PAIR_MAPS[name].test(key) && isCountPair(pair)))
        }
      } else if (NUMBER_MAPS[name]) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          profile[name] = Object.fromEntries(Object.entries(value)
            .filter(([key, n]) => NUMBER_MAPS[name].test(key) && (name === 'slipKinds' ? SLIP_KINDS.has(key) : key[0] !== key[1]) && Number.isSafeInteger(n) && n > 0 && n <= MAX_COUNT))
        }
      } else if (validNumber(name, value)) profile[name] = value
    }
    // Old opportunities counted retries and arbitrary correct deletions.
    // Preserve timing and unrelated habits, but never mix those denominators.
    if (profile.habitVersion !== 2) {
      for (const field of ['shiftCarry', 'restarts', 'restartLength', 'otherRetypes']) delete profile[field]
    }
    return profile
  } catch {
    return null
  }
}

/**
 * Write the profile.
 *
 * Via a temporary file and a rename, so an interrupted write leaves the
 * previous model intact instead of a half-written one that `load` would then
 * throw away.
 */
function save(dir, profile) {
  fs.mkdirSync(dir, { recursive: true })
  const target = fileFor(dir)
  const tmp = `${target}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, profile }, null, 2), 'utf8')
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, target); break }
    catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 3) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** attempt)
    }
  }
  return profile
}

// Raw training sittings, kept so a habit measured later can be counted from
// sittings already typed. Only the training box's own keystrokes: the passage
// is fixed; actual keys and their timings remain private local data.
const SAMPLE_DIR = 'training-samples'
const MAX_SAMPLES = 60

function sampleDirFor(dir) { return path.join(dir, SAMPLE_DIR) }

/** Validate the archive boundary before either the model or archive changes. */
function validateSample(sample) {
  if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw Error('训练记录无效')
  const current = sample.reference !== undefined
  const fields = current ? ['reference', 'outputChars', 'events'] : ['outputChars', 'events']
  if (Object.keys(sample).some((k) => !fields.includes(k))) throw Error('训练记录包含未知字段')
  if (!Array.isArray(sample.events) || sample.events.length > 10000) throw Error('训练记录长度无效')
  if (!current) return null // Legacy timing-only samples are never archived.
  const { TRAINING_PASSAGES } = require('./fit')
  if (!TRAINING_PASSAGES.includes(sample.reference) || sample.outputChars !== [...sample.reference].length) {
    throw Error('请使用程序提供的固定训练原文')
  }
  let previous = -1
  const events = sample.events.map((e) => {
    if (!e || typeof e !== 'object' || Array.isArray(e) ||
        Object.keys(e).some((k) => !['ch', 'key', 'down', 'up'].includes(k))) throw Error('击键记录包含未知字段')
    const key = e.key === 'Enter' ? '\n' : e.key
    const ch = e.ch === 'Enter' ? '\n' : e.ch
    const expected = key === 'Backspace' ? 'Backspace' : key === '\n' || key === ' ' ? key :
      [',', ';'].includes(key) ? ',' : ['.', '!', '?'].includes(key) ? '.' : 'key'
    if (typeof key !== 'string' || (key !== 'Backspace' && !/^[ -~\n]$/.test(key)) ||
        ch !== expected || !Number.isFinite(e.down) || e.down < 0 || e.down < previous || e.down > 86400000 ||
        (e.up !== undefined && (!Number.isFinite(e.up) || e.up < e.down || e.up > 86400000))) {
      throw Error('击键记录字段无效')
    }
    previous = e.down
    return { ch, key, down: e.down, ...(e.up === undefined ? {} : { up: e.up }) }
  })
  return { reference: sample.reference, outputChars: sample.outputChars, events }
}

/** Keep one accepted sitting; the oldest go once there are too many. */
function saveSample(dir, sample) {
  sample = validateSample(sample)
  if (!sample) return null
  const folder = sampleDirFor(dir)
  fs.mkdirSync(folder, { recursive: true })
  let stamp = Date.now()
  while (fs.existsSync(path.join(folder, `${stamp}.json`))) stamp++
  const name = `${stamp}.json`
  fs.writeFileSync(path.join(folder, name), JSON.stringify({
    version: VERSION,
    reference: sample.reference,
    outputChars: sample.outputChars,
    events: sample.events,
  }), 'utf8')
  const files = fs.readdirSync(folder).filter((f) => /^\d+\.json$/.test(f)).sort()
  for (const old of files.slice(0, Math.max(0, files.length - MAX_SAMPLES))) {
    fs.rmSync(path.join(folder, old), { force: true })
  }
  return name
}

/** Forget the personal model. Returns true if there was one. */
function clear(dir) {
  const target = fileFor(dir)
  fs.rmSync(`${target}.tmp`, { force: true })
  fs.rmSync(sampleDirFor(dir), { recursive: true, force: true })
  try {
    fs.unlinkSync(target)
    return true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

module.exports = { validateSample, MAX_COUNT, load, save, saveSample, clear, fileFor, sampleDirFor, FILE, VERSION, MAX_SAMPLES }
