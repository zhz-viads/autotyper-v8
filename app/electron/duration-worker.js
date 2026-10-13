'use strict'
const { parentPort } = require('node:worker_threads')
const { solveBaseDelay } = require('./typer/rhythm')
parentPort.on('message', ({ id, chars, opts, targetMs, delayRange }) => {
  try { parentPort.postMessage({ id, result: solveBaseDelay(chars, opts, targetMs, delayRange) }) }
  catch (error) { parentPort.postMessage({ id, error: String(error.stack || error) }) }
})
