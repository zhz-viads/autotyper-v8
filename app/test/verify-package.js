'use strict'

// Smoke-check the packaged app — the artifact the user actually runs.
//
// Every other suite runs against the source tree, which is how v6.0.0 shipped
// an exe that could not load koffi at all: `npm run package` goes through
// cmd.exe, cmd.exe eats `^` as its escape character, and the anchored ignore
// `^/src` arrived at the packager as the unanchored `/src` — which matched
// node_modules/koffi/src/** and stripped the whole FFI layer out of the build.
// Nothing noticed, because nothing ever loaded the packaged files.
//
//   node test/verify-package.js
//
// Runs as the last step of `npm run package`. Touches no keys.

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const APP = path.join(ROOT, 'dist-electron', '自动打字器v8-win32-x64', 'resources', 'app')
const EXE = path.join(ROOT, 'dist-electron', '自动打字器v8-win32-x64', '自动打字器v8.exe')

const failures = []
const notes = []

function ok(label, extra) {
  console.log(`  ✅ ${label}${extra ? '  ' + extra : ''}`)
}
function bad(label, detail) {
  console.log(`  ❌ ${label}`)
  if (detail) console.log(`       ${detail}`)
  failures.push(label)
}

function mustExist(rel, label) {
  const p = path.join(APP, rel)
  if (fs.existsSync(p)) {
    ok(label || rel, `(${fs.statSync(p).size} B)`)
    return true
  }
  bad(label || rel, `缺失：${p}`)
  return false
}

function countFiles(dir) {
  if (!fs.existsSync(dir)) return 0
  let n = 0
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    n += e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1
  }
  return n
}

console.log('='.repeat(64))
console.log('打包产物验证')
console.log(`  ${APP}`)
console.log('='.repeat(64))

if (!fs.existsSync(APP)) {
  console.log(`  ❌ 打包目录不存在，先跑 npm run package`)
  process.exit(1)
}

console.log('\n应用文件')
mustExist('package.json')
mustExist('electron/main.js')
mustExist('electron/preload.js')
for (const f of ['control.js', 'win32.js', 'keyboard-map.js', 'inject.js', 'rhythm.js', 'typo.js', 'worker.js']) {
  mustExist(path.join('electron', 'typer', f))
}
mustExist(path.join('electron', 'typer', 'model', 'time-course.js'))
mustExist(path.join('electron', 'typer', 'model', 'pinyin-lengths-uni17.json'))
mustExist('UNICODE-LICENSE.txt')
mustExist('dist/index.html')
mustExist('icon.png')

console.log('\n原生依赖')
mustExist('node_modules/koffi/index.cjs')
// The file whose absence produced "Cannot find module './src/koffi/index.cjs'".
mustExist('node_modules/koffi/src/koffi/index.cjs')
mustExist('node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node')

// A truncated dependency is the failure mode here, so compare against source.
for (const mod of ['koffi', path.join('@koromix', 'koffi-win32-x64')]) {
  const dev = countFiles(path.join(ROOT, 'node_modules', mod))
  const pkg = countFiles(path.join(APP, 'node_modules', mod))
  if (dev === 0) {
    notes.push(`源码树里没有 ${mod}，无法比对文件数`)
  } else if (pkg < dev) {
    bad(`${mod} 文件不全`, `源码树 ${dev} 个 / 打包 ${pkg} 个 —— 检查 --ignore 是否被 cmd.exe 吞掉了 ^`)
  } else {
    ok(`${mod} 文件数一致`, `${pkg}/${dev}`)
  }
}

console.log('\n实际加载（在打包目录里 require koffi 并调一次 Win32）')
const probe = spawnSync(process.execPath, [
  '-e',
  "const k=require('koffi');const u=k.load('user32.dll');const f=u.func('int16 GetAsyncKeyState(int vKey)');f(0x10);console.log('koffi '+k.version+' 加载并调用成功')",
], { cwd: APP, encoding: 'utf8' })

if (probe.status === 0) {
  ok((probe.stdout || '').trim())
} else {
  bad('打包目录里 require("koffi") 失败 —— 引擎起步即崩，一个字都打不出来',
    ((probe.stderr || '') + (probe.stdout || '')).split('\n').slice(0, 6).join('\n       '))
}

console.log('\n可执行文件')
if (fs.existsSync(EXE)) ok('自动打字器v8.exe', `(${(fs.statSync(EXE).size / 1048576).toFixed(1)} MB)`)
else bad('自动打字器v8.exe 缺失')

console.log('\n' + '='.repeat(64))
for (const n of notes) console.log(`  ⚠ ${n}`)
if (failures.length) {
  console.log(`  ${failures.length} 项失败 —— 这个包不能交付`)
  console.log('='.repeat(64))
  process.exit(1)
}
console.log('  全部通过 —— 打包产物可以交付')
console.log('='.repeat(64))
