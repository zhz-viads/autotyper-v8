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

function fileFor(dir) { return path.join(dir, FILE) }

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
    if (!Number.isFinite(data.profile.keys) || data.profile.keys <= 0) return null
    const profile = {}
    for (const [name, value] of Object.entries(data.profile)) {
      if (name === 'styleId' && typeof value === 'string') profile[name] = value
      else if (name === 'errorMix' || name === 'chunk') {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          profile[name] = Object.fromEntries(Object.entries(value).filter(([, number]) => Number.isFinite(number) && number >= 0))
        }
      } else if (Number.isFinite(value) && value >= 0) profile[name] = value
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

/** Forget the personal model. Returns true if there was one. */
function clear(dir) {
  try {
    fs.unlinkSync(fileFor(dir))
    return true
  } catch {
    return false
  }
}

module.exports = { load, save, clear, fileFor, FILE, VERSION }
