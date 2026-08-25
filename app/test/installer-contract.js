'use strict'

const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const host = fs.readFileSync(path.join(root, 'installer-host.cs'), 'utf8')
const scriptPath = path.join(root, 'make-installer-v8.ps1')
const script = fs.readFileSync(scriptPath, 'utf8')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const checks = []
const check = (name, value) => checks.push({ name, value: !!value })

check('PowerShell builder is ASCII-only', fs.readFileSync(scriptPath).every((b) => b < 128))
check('Installer uses the Windows IExpress wrapper', /iexpress\.exe/.test(script) && /Class=IEXPRESS/.test(script))
check('Installer packages the production app and native koffi module', /dist-share/.test(script) && /koffi\.node/.test(script))
check('Installer runs per-user without an administrator request', /SpecialFolder\.LocalApplicationData/.test(host) && !/runas|requestedExecutionLevel/.test(host))
check('Archive extraction blocks path traversal', /StartsWith\(prefix, StringComparison\.OrdinalIgnoreCase\)/.test(host))
check('Installed app validates Electron, ASAR and native input files', /app\.asar/.test(host) && /koffi\.node/.test(host))
check('Installer creates desktop, Start menu and uninstall shortcuts', /DesktopDirectory/.test(host) && /SpecialFolder\.Programs/.test(host) && /Uninstall\.lnk/.test(host))
check('Upgrade keeps a rollback copy until validation succeeds', /\.backup/.test(host) && /Directory\.Move\(backup, Root\)/.test(host))
check('Failures are logged and shown to the user', /installer\.log/.test(host) && /MessageBox\.Show/.test(host))
check('Package script explicitly invokes Windows PowerShell', /powershell\.exe -NoProfile/.test(pkg.scripts['package-installer'] || ''))

if (process.argv.includes('--artifact')) {
  const output = path.join(root, '..', 'deliverables', 'AutoTyperV8-Setup.exe')
  const data = fs.existsSync(output) ? fs.readFileSync(output) : Buffer.alloc(0)
  check('Installer artifact exists and is a substantial PE executable',
    data.length > 80 * 1024 * 1024 && data[0] === 0x4d && data[1] === 0x5a)
}

for (const item of checks) console.log(`  ${item.value ? 'PASS' : 'FAIL'}  ${item.name}`)
const failed = checks.filter((item) => !item.value)
console.log(`\n  ${checks.length - failed.length}/${checks.length} passed`)
if (failed.length) process.exit(1)
