'use strict'

const C = require('./typer/control')

// Wait for the explicit cleanup handshake or actual exit. Retain an error
// listener through termination after the parent detaches its UI listeners.
function stopAndDispose(worker, ctl, timeoutMs = 1000, releaseHeldShift = async () => true) {
  if (!worker) return Promise.resolve()
  if (ctl) Atomics.store(ctl, C.IDX_STOP, 1)
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.removeListener('message', onMessage)
      worker.removeListener('exit', finish)
      Promise.resolve(worker.terminate()).catch(() => {}).then(async () => {
        let released = true
        if (ctl && Atomics.load(ctl, C.IDX_SHIFT_HELD)) {
          try { released = await releaseHeldShift() }
          catch { released = false }
          if (released) Atomics.store(ctl, C.IDX_SHIFT_HELD, 0)
        }
        worker.removeListener('error', finish)
        resolve(released)
      })
    }
    const onMessage = (msg) => { if (msg.type === 'finished') finish() }
    const timer = setTimeout(finish, timeoutMs)
    worker.on('message', onMessage)
    worker.once('exit', finish)
    worker.on('error', finish)
  })
}

module.exports = { stopAndDispose }
