'use strict'

// A file log, for the one situation the UI cannot cover: the program is on
// somebody else's machine, something went wrong, and nobody can see it.
//
// Every failure in the start-typing path already produces a Chinese message in
// the window, but a message that appears once and is then dismissed is not
// evidence. This writes the same facts to disk so a diagnostic report — or the
// user, over chat — can read back what actually happened.
//
// Two rules, both load-bearing:
//   * Nothing here may ever throw. A logger that can crash the app it is
//     supposed to explain is worse than no logger at all, so every call is
//     wrapped and every failure is swallowed.
//   * Writes are synchronous. The interesting events are the ones just before
//     a crash or a terminate(), and a queued async write would be exactly the
//     line that never lands.

const fs = require('fs')
const path = require('path')
const os = require('os')

const MAX_BYTES = 512 * 1024
const KEEP = 3 // app.log + app.1.log + app.2.log

let logDir = null
let logFile = null
let disabled = false

/**
 * `%LOCALAPPDATA%\AutoTyperV8\logs`, outside the program folder on purpose:
 * the portable build often sits in a read-only or ZIP-temporary directory, and
 * a log that fails to write there would drop the very run worth reading.
 */
function resolveDir() {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir()
  return path.join(base, 'AutoTyperV8', 'logs')
}

function ensureFile() {
  if (disabled) return null
  if (logFile) return logFile
  try {
    logDir = resolveDir()
    fs.mkdirSync(logDir, { recursive: true })
    logFile = path.join(logDir, 'app.log')
    return logFile
  } catch {
    disabled = true
    return null
  }
}

/** Roll app.log → app.1.log → app.2.log once the live file gets big. */
function rotate(file) {
  try {
    const stat = fs.statSync(file)
    if (stat.size < MAX_BYTES) return
  } catch {
    return // no file yet: nothing to roll
  }

  try {
    for (let i = KEEP - 1; i >= 1; i--) {
      const from = i === 1 ? file : path.join(logDir, `app.${i - 1}.log`)
      const to = path.join(logDir, `app.${i}.log`)
      if (fs.existsSync(from)) fs.renameSync(from, to)
    }
  } catch {
    // A locked file just means this run keeps appending to a large log.
  }
}

function stamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

/**
 * Values go through this on the way into a `key=value` line. Newlines would
 * break the one-event-per-line contract the reader depends on, and an object
 * printed as [object Object] is a line nobody can act on.
 */
function render(value) {
  if (value === null || value === undefined) return ''
  let text
  if (typeof value === 'string') text = value
  else if (value instanceof Error) text = value.stack || value.message
  else if (typeof value === 'object') {
    try { text = JSON.stringify(value) } catch { text = String(value) }
  } else text = String(value)

  text = text.replace(/\r?\n/g, ' ⏎ ')
  if (text.length > 600) text = `${text.slice(0, 600)}…`
  return /[\s=]/.test(text) ? `"${text.replace(/"/g, "'")}"` : text
}

/**
 * One event, one line: `2026-08-21 14:03:11.482 TYPING_START target="记事本" wait=310`.
 * @param {string} tag   short uppercase event name
 * @param {object} [fields]
 */
function log(tag, fields = {}) {
  const file = ensureFile()
  if (!file) return

  try {
    rotate(file)
    const parts = [stamp(), String(tag)]
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue
      parts.push(`${key}=${render(value)}`)
    }
    fs.appendFileSync(file, `${parts.join(' ')}${os.EOL}`, 'utf8')
  } catch {
    // Disk full, folder removed mid-run, antivirus holding the handle — none of
    // it is worth interrupting the program the user is actually trying to use.
  }
}

/**
 * The last `count` lines, newest last — what the diagnostic report embeds so a
 * failed run can be read without asking anyone to find a folder.
 * @returns {string[]}
 */
function tail(count = 200) {
  const file = ensureFile()
  if (!file) return []
  try {
    if (!fs.existsSync(file)) return []
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    return lines.slice(-count)
  } catch {
    return []
  }
}

/** Where the log lives, for the report to print even when it is empty. */
function logPath() {
  return ensureFile() || path.join(resolveDir(), 'app.log')
}

module.exports = { log, tail, logPath }
