'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

function signExecutable(exe, thumbprint) {
  if (!/^[0-9a-f]{40}$/i.test(thumbprint)) throw new Error('Invalid signing certificate thumbprint')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security')",
    "$cert = Get-ChildItem -LiteralPath 'Cert:\\CurrentUser\\My' | Where-Object Thumbprint -eq $env:AUTOTYPER_SIGN_THUMBPRINT | Select-Object -First 1",
    "if (-not $cert) { Write-Warning 'Requested signing certificate is unavailable. Packaging without signing.'; exit 0 }",
    "if (-not $cert.HasPrivateKey) { throw 'Signing certificate has no private key' }",
    "$result = Set-AuthenticodeSignature -LiteralPath $env:AUTOTYPER_RELEASE_EXE -Certificate $cert -HashAlgorithm SHA256",
    "if ($result.Status -ne 'Valid' -or $result.SignerCertificate.Thumbprint -ne $cert.Thumbprint) { throw ('Signature verification failed: ' + $result.StatusMessage) }",
    "Write-Host ('Verified Authenticode signature: ' + $cert.Thumbprint)",
  ].join('; ')
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, AUTOTYPER_RELEASE_EXE: exe, AUTOTYPER_SIGN_THUMBPRINT: thumbprint },
    stdio: 'inherit',
    windowsHide: true,
  })
}

function finalizeRelease(appDir, appName, criticalFiles, thumbprint) {
  if (thumbprint) signExecutable(path.join(appDir, criticalFiles[0]), thumbprint)

  const manifestPath = path.join('tools', 'manifest.json')
  const critical = new Set(criticalFiles)
  const files = []
  for (const relative of fs.readdirSync(appDir, { recursive: true }).sort()) {
    if (relative === manifestPath) continue
    const fullPath = path.join(appDir, relative)
    const stat = fs.statSync(fullPath)
    if (!stat.isFile()) continue
    const required = critical.delete(relative)
    files.push({
      path: relative,
      size: stat.size,
      sha256: required ? createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex') : '',
      critical: required,
    })
  }
  if (critical.size) throw new Error(`Release is missing manifest files: ${[...critical].join(', ')}`)
  const manifest = { generatedAt: new Date().toISOString(), app: appName, files }
  fs.mkdirSync(path.join(appDir, 'tools'), { recursive: true })
  fs.writeFileSync(path.join(appDir, manifestPath), JSON.stringify(manifest, null, 2) + '\n')
}

module.exports = { finalizeRelease }
