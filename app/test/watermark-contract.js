'use strict'
// The author mark must stay installed, stay encoded, and stay in the EXE metadata.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')
const main = read('src/main.js')
const mark = read('src/watermark.js')
const build = read('tools/build-protected-release.js')
let passed = 0
const check = (cond, msg) => { assert.ok(cond, msg); passed++ }

check(/import \{ installWatermark \} from '\.\/watermark\.js'/.test(main), 'main.js imports the watermark')
check(main.indexOf("mount('#app')") < main.indexOf('installWatermark()'), 'watermark installs after the app mounts')

const encoded = (mark.match(/const ENCODED = '([A-Za-z0-9+/=]+)'/) || [])[1]
check(Boolean(encoded), 'watermark text is stored base64-encoded')
const text = Buffer.from(encoded, 'base64').toString('utf8')
check(text.includes('z-fdg'), 'decoded mark carries the author signature')
check(!mark.includes('z-fdg') && !mark.includes('自动打字器'), 'plain signature text is not searchable in the module')

check(mark.includes('MutationObserver') && /setInterval\(guard, CHECK_MS\)/.test(mark), 'mark is guarded by an observer and an interval')
check(/pointer-events:none!important/.test(mark), 'mark never takes clicks from the UI')
check(/catch \{/.test(mark), 'guard failures cannot break the app')

check(/appCopyright: '© z-fdg'/.test(build), 'release EXE carries the copyright')
check(/CompanyName: 'z-fdg'/.test(build), 'release EXE carries the company name')

console.log(`Watermark contract: ${passed} passed, 0 failed`)
