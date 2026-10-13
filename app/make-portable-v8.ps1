# make-portable-v8.ps1 - package the complete x64 app folder as a ZIP.
# This file must remain ASCII-only for Windows PowerShell 5.1.

param([switch]$SkipDesktopCopy)

$ErrorActionPreference = "Stop"

function Join-Chars([int[]]$Codes) {
    return [string]::new([char[]]$Codes)
}

function Get-Sha256Hex([string]$Path) {
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "") }
        finally { $sha.Dispose() }
    } finally { $stream.Dispose() }
}

$projectName = Join-Chars @(0x81EA, 0x52A8, 0x6253, 0x5B57, 0x5668)
$guideBase = Join-Chars @(0x4F7F, 0x7528, 0x8BF4, 0x660E)
$guideName = $guideBase + ".md"
$checkBase = Join-Chars @(0x73AF, 0x5883, 0x68C0, 0x67E5)
$checkName = $checkBase + ".bat"
$appName = $projectName + "v8-win32-x64"
$exeName = $projectName + "v8.exe"

$appRoot = $PSScriptRoot
$projectRoot = Split-Path -Parent $appRoot
$shareDir = Join-Path $appRoot ("dist-share\" + $appName)
$guide = Join-Path $projectRoot $guideName
$extrasDir = Join-Path $projectRoot "dist-extras"
$checkBat = Join-Path $extrasDir $checkName
$checkPs1 = Join-Path $extrasDir "tools\env-check.ps1"
$checkMsg = Join-Path $extrasDir "tools\env-check.messages.json"
$outputDir = Join-Path $projectRoot "deliverables"
$output = Join-Path $outputDir "AutoTyperV8-Portable-Win10-Win11-x64.zip"
$desktop = Join-Path ([Environment]::GetFolderPath("DesktopDirectory")) "AutoTyperV8-Portable-Win10-Win11-x64.zip"
$top = "AutoTyperV8/"

$required = @(
    (Join-Path $shareDir $exeName),
    (Join-Path $shareDir "resources\app.asar"),
    (Join-Path $shareDir "resources\app.asar.unpacked\node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node"),
    $guide,
    $checkBat,
    $checkPs1,
    $checkMsg
)
foreach ($file in $required) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required file missing: $file" }
}

# The environment check is useless if its own script has been mangled, and PS
# 5.1 mangles a BOM-less UTF-8 script on any non-UTF-8 codepage. Refuse to ship
# one rather than find out on the receiver's machine.
$checkBytes = [System.IO.File]::ReadAllBytes($checkPs1)
if (@($checkBytes | Where-Object { $_ -gt 127 }).Count -ne 0) { throw "env-check.ps1 must be ASCII-only" }

$bytes = [System.IO.File]::ReadAllBytes($MyInvocation.MyCommand.Path)
if (@($bytes | Where-Object { $_ -gt 127 }).Count -ne 0) { throw "Builder must be ASCII-only" }

New-Item -ItemType Directory -Force -Path $outputDir | Out-Null

# File manifest, so the receiver's environment check can name the exact file
# security software removed instead of saying "something is wrong". Only the
# three files the program cannot start without are hashed: the other 71 are
# covered by their length, and SHA-256 over 110MB of Electron on every run is
# time the person in front of the machine does not need to spend.
$criticalRelatives = @(
    $exeName,
    "resources\app.asar",
    "resources\app.asar.unpacked\node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node"
)
$entries = New-Object System.Collections.ArrayList
foreach ($file in Get-ChildItem -LiteralPath $shareDir -File -Recurse) {
    $relative = $file.FullName.Substring($shareDir.Length).TrimStart([char[]]@("\", "/"))
    $isCritical = $criticalRelatives -contains $relative
    $hash = ""
    if ($isCritical) { $hash = Get-Sha256Hex $file.FullName }
    [void]$entries.Add([pscustomobject]@{
        path = $relative
        size = $file.Length
        sha256 = $hash
        critical = $isCritical
    })
}
if (@($entries | Where-Object { $_.critical }).Count -ne $criticalRelatives.Count) {
    throw "Manifest is missing one of the critical files"
}
$manifestObject = [pscustomobject]@{
    generatedAt = (Get-Date).ToString("o")
    app = $appName
    files = $entries
}
$manifestTemp = Join-Path $env:TEMP ("AutoTyperV8-manifest-" + [Guid]::NewGuid().ToString("N") + ".json")
[System.IO.File]::WriteAllText(
    $manifestTemp,
    ($manifestObject | ConvertTo-Json -Depth 5),
    (New-Object System.Text.UTF8Encoding($false)))

$temp = Join-Path $env:TEMP ("AutoTyperV8-portable-" + [Guid]::NewGuid().ToString("N") + ".zip")
try {
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::Open($temp, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in Get-ChildItem -LiteralPath $shareDir -File -Recurse) {
            $relative = $file.FullName.Substring($shareDir.Length).TrimStart([char[]]@("\", "/"))
            $entry = $top + $relative.Replace("\", "/")
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $archive, $file.FullName, $entry, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
        $loose = @(
            @($guide, ($top + $guideName)),
            @($checkBat, ($top + $checkName)),
            @($checkPs1, ($top + "tools/env-check.ps1")),
            @($checkMsg, ($top + "tools/env-check.messages.json")),
            @($manifestTemp, ($top + "tools/manifest.json"))
        )
        foreach ($pair in $loose) {
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $archive, $pair[0], $pair[1], [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally { $archive.Dispose() }

    $check = [System.IO.Compression.ZipFile]::OpenRead($temp)
    try {
        $names = @($check.Entries | ForEach-Object { $_.FullName })
        $expected = @(
            ($top + $exeName),
            ($top + "resources/app.asar"),
            ($top + "resources/app.asar.unpacked/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node"),
            ($top + $guideName),
            ($top + $checkName),
            ($top + "tools/env-check.ps1"),
            ($top + "tools/env-check.messages.json"),
            ($top + "tools/manifest.json")
        )
        foreach ($entry in $expected) {
            if ($names -notcontains $entry) { throw "Portable ZIP entry missing: $entry" }
        }
        $forbidden = @("CHANGELOG", "TASK_BRIEF", "CLAUDE", "MEMORY", "AUTHOR", ".log", "debug", "development", "developer", "build-report", "release-report")
        foreach ($entry in $names) {
            foreach ($marker in $forbidden) {
                if ($entry.IndexOf($marker, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    throw "Portable ZIP contains a development artifact: $entry"
                }
            }
        }
    } finally { $check.Dispose() }

    Move-Item -LiteralPath $temp -Destination $output -Force
    if (-not $SkipDesktopCopy) { Copy-Item -LiteralPath $output -Destination $desktop -Force }
    $stream = [System.IO.File]::OpenRead($output)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "") }
        finally { $sha.Dispose() }
    } finally { $stream.Dispose() }
    $item = Get-Item -LiteralPath $output
    Write-Host ("OUTPUT : " + $item.FullName)
    if (-not $SkipDesktopCopy) { Write-Host ("DESKTOP: " + $desktop) }
    Write-Host ("SIZE   : " + [math]::Round($item.Length / 1MB, 1) + " MB")
    Write-Host ("SHA256 : " + $hash)
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $manifestTemp) { Remove-Item -LiteralPath $manifestTemp -Force -ErrorAction SilentlyContinue }
}
