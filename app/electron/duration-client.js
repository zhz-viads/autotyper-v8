'use strict'
const { Worker } = require('node:worker_threads')
const path = require('node:path')

class DurationClient {
  constructor() { this.worker = null; this.active = null; this.queue = new Map(); this.serial = 0; this.latest = new Map() }
  request(lane, payload) {
    const id = ++this.serial
    this.latest.set(lane, id)
    const old = this.queue.get(lane)
    if (old) old.resolve(null)
    // A newer request in the same lane makes the CPU-bound active job obsolete.
    // Detach before terminating so its late exit cannot reject the replacement.
    if (this.active?.lane === lane) {
      const worker = this.worker
      this.worker = null
      this.active.resolve(null)
      this.active = null
      worker.terminate().catch(() => {})
    }
    return new Promise((resolve, reject) => {
      this.queue.set(lane, { id, lane, payload, resolve, reject })
      this.pump()
    })
  }
  pump() {
    if (this.active || !this.queue.size) return
    if (!this.worker) {
      const worker = this.worker = new Worker(path.join(__dirname, 'duration-worker.js'))
      worker.on('message', (msg) => {
        if (worker !== this.worker || !this.active || msg.id !== this.active.id) return
        const task = this.active
        this.active = null
        if (this.latest.get(task.lane) !== task.id) task.resolve(null)
        else if (msg.error) task.reject(new Error(msg.error))
        else task.resolve(msg.result)
        this.pump()
      })
      worker.on('error', (error) => this.fail(worker, error))
      worker.on('exit', (code) => this.fail(worker, new Error(`Duration worker exited (${code})`)))
    }
    this.active = this.queue.values().next().value
    this.queue.delete(this.active.lane)
    this.worker.postMessage({ id: this.active.id, ...this.active.payload })
  }
  fail(worker, error) {
    if (worker !== this.worker) return
    this.worker = null
    if (this.active) this.active.reject(error)
    this.active = null
    for (const task of this.queue.values()) task.reject(error)
    this.queue.clear()
    worker.terminate().catch(() => {})
  }
  async close() {
    const worker = this.worker
    this.worker = null
    if (this.active) this.active.resolve(null)
    this.active = null
    for (const task of this.queue.values()) task.resolve(null)
    this.queue.clear()
    this.latest.clear()
    if (worker) await worker.terminate()
  }
}
module.exports = { DurationClient }
