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
    return data.profile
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
  fs.renameSync(tmp, target)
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
