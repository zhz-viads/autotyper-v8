'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { finalizeRelease } = require('../tools/finalize-release')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotyper-manifest-'))
const exe = path.join(dir, 'app.exe')
const manifestPath = path.join(dir, 'tools', 'manifest.json')
const native = path.join('resources', 'native.node')
const read = () => JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

try {
  fs.writeFileSync(exe, 'abc')
  fs.writeFileSync(path.join(dir, 'data'), 'payload')
  fs.mkdirSync(path.join(dir, 'resources'))
  fs.writeFileSync(path.join(dir, native), 'abc')
  assert.throws(() => finalizeRelease(dir, 'app', ['missing.exe']), /missing\.exe/)
  assert.equal(fs.existsSync(manifestPath), false)

  finalizeRelease(dir, 'app', ['app.exe', native])
  assert.deepEqual(read().files, [
    { path: 'app.exe', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', critical: true },
    { path: 'data', size: 7, sha256: '', critical: false },
    { path: native, size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', critical: true },
  ])

  fs.writeFileSync(exe, 'hello')
  finalizeRelease(dir, 'app', ['app.exe', native])
  const { files } = read()
  assert.equal(files.length, 3)
  assert.equal(files[0].size, 5)
  assert.equal(files[0].sha256, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  console.log('Release manifest: missing-file gate, sizes, final executable hashes and regeneration passed')
} finally {
  for (const file of [exe, manifestPath, path.join(dir, 'data'), path.join(dir, native)]) fs.rmSync(file, { force: true })
  for (const folder of ['tools', 'resources']) {
    const fullPath = path.join(dir, folder)
    if (fs.existsSync(fullPath)) fs.rmdirSync(fullPath)
  }
  fs.rmdirSync(dir)
}
