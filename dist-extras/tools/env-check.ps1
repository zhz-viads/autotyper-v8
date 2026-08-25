# env-check.ps1 - environment check for AutoTyper v8.
#
# This file must stay ASCII-only. Windows PowerShell 5.1 reads a BOM-less UTF-8
# script as ANSI, and a single mis-decoded Chinese character has already, once
# in this project, swallowed the assignment on the line after it. Every piece of
# Chinese text lives in env-check.messages.json and is read back as UTF-8
# explicitly; test/diagnostics-contract.js enforces both halves of that rule.
#
# It covers the half of the diagnosis that works even when the program will not
# run, then hands over to the program's own --self-check for the rest.

[CmdletBinding()]
param(
    [string]$AppDir = ""
)

$ErrorActionPreference = "Stop"

try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

if ([string]::IsNullOrWhiteSpace($AppDir)) { $AppDir = Split-Path -Parent $PSScriptRoot }
$AppDir = (Resolve-Path -LiteralPath $AppDir).Path.TrimEnd("\")

$messagesPath = Join-Path $PSScriptRoot "env-check.messages.json"
if (-not (Test-Path -LiteralPath $messagesPath -PathType Leaf)) {
    Write-Host "FATAL: env-check.messages.json not found next to this script."
    Write-Host "Press Enter to close."
    [void][Console]::ReadLine()
    exit 2
}
$MSG = [System.IO.File]::ReadAllText($messagesPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

# ---------------------------------------------------------------- helpers ----

$script:Rows = New-Object System.Collections.ArrayList

function Fmt {
    param([string]$Template)
    $rest = @($args)
    if ($rest.Count -eq 0) { return $Template }
    return [string]::Format($Template, $rest)
}

function Add-Row {
    param([string]$Level, [string]$Title, [string]$Detail, [string]$Fix = "")
    $row = [pscustomobject]@{ Level = $Level; Title = $Title; Detail = $Detail; Fix = $Fix }
    [void]$script:Rows.Add($row)
    Write-Host ("{0} {1}" -f (Get-Mark $Level), $Title)
    Write-Host ("    " + $Detail)
    if ($Fix) { Write-Host ("    -> " + $MSG.hdr_fix + ": " + $Fix) }
    Write-Host ""
}

function Get-Mark {
    param([string]$Level)
    switch ($Level) {
        "pass" { return $MSG.lvl_pass }
        "warn" { return $MSG.lvl_warn }
        "fail" { return $MSG.lvl_fail }
        "info" { return $MSG.lvl_info }
        default { return $MSG.lvl_skip }
    }
}

function Test-Writable {
    param([string]$Dir)
    try {
        $probe = Join-Path $Dir (".write-probe-" + $PID)
        [System.IO.File]::WriteAllText($probe, "x")
        Remove-Item -LiteralPath $probe -Force
        return $true
    } catch {
        return $false
    }
}

Write-Host ""
Write-Host $MSG.banner
Write-Host ("=" * 52)
Write-Host $MSG.banner_hint
Write-Host ""

# ------------------------------------------------------- 1. system & arch ----

$osVersion = [Environment]::OSVersion.Version
$build = $osVersion.Build
$is64 = [Environment]::Is64BitOperatingSystem
$caption = ""
try { $caption = (Get-CimInstance -ClassName Win32_OperatingSystem).Caption } catch { $caption = "" }
$bits = "64"
if (-not $is64) { $bits = "32" }
$sysDetail = ("{0} {1}.{2}.{3} - {4} bit" -f $caption, $osVersion.Major, $osVersion.Minor, $build, $bits)

if (-not $is64) {
    Add-Row "fail" $MSG.sys_title $sysDetail $MSG.sys_fix_arch
} elseif ($build -lt 17763) {
    Add-Row "fail" $MSG.sys_title $sysDetail $MSG.sys_fix_build
} else {
    Add-Row "pass" $MSG.sys_title $sysDetail
}

# ---------------------------------------------------------- 2. location ------

$lower = $AppDir.ToLowerInvariant()
$locNotes = New-Object System.Collections.ArrayList
$locLevel = "pass"
$locFix = ""

$inArchive = ($lower -match "\\temp\\") -and (($lower -match "temp\d*_") -or ($lower -match "\\rar\$") -or ($lower -match "\\7z[a-z0-9]+"))
if ($inArchive) {
    $locLevel = "fail"
    [void]$locNotes.Add($MSG.loc_zip)
    $locFix = $MSG.loc_zip_fix
}
if ($AppDir.StartsWith("\\")) {
    if ($locLevel -ne "fail") { $locLevel = "warn" }
    [void]$locNotes.Add($MSG.loc_unc)
    if (-not $locFix) { $locFix = $MSG.loc_unc_fix }
}
if ($lower -match "onedrive") {
    if ($locLevel -ne "fail") { $locLevel = "warn" }
    [void]$locNotes.Add($MSG.loc_onedrive)
    if (-not $locFix) { $locFix = $MSG.loc_onedrive_fix }
}
if ($AppDir.Length -gt 200) {
    if ($locLevel -ne "fail") { $locLevel = "warn" }
    [void]$locNotes.Add((Fmt $MSG.loc_long $AppDir.Length))
    if (-not $locFix) { $locFix = $MSG.loc_long_fix }
}
if (-not (Test-Writable $AppDir)) { [void]$locNotes.Add($MSG.loc_readonly) }

$locDetail = $AppDir
if ($locNotes.Count -gt 0) { $locDetail = $AppDir + " - " + ($locNotes -join "; ") }
else { $locDetail = $AppDir + " - " + $MSG.loc_ok }
Add-Row $locLevel $MSG.loc_title $locDetail $locFix

# ------------------------------------------------- 3. file integrity ---------

$manifestPath = Join-Path $PSScriptRoot "manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Add-Row "skip" $MSG.man_title $MSG.man_absent
} else {
    $manifest = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    $missing = New-Object System.Collections.ArrayList
    $changed = New-Object System.Collections.ArrayList
    $checked = 0

    foreach ($entry in $manifest.files) {
        $full = Join-Path $AppDir $entry.path
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            [void]$missing.Add($entry.path)
            continue
        }
        $checked = $checked + 1
        $info = Get-Item -LiteralPath $full
        if ($info.Length -ne $entry.size) {
            [void]$changed.Add($entry.path)
            continue
        }
        # Hashing 110MB of Electron on every run is slow and buys nothing: a
        # tampered or truncated file shows up in the length. Only the files the
        # program actually cannot start without get hashed.
        if ($entry.critical) {
            $hash = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
            if ($hash -ne $entry.sha256) { [void]$changed.Add($entry.path) }
        }
    }

    if ($missing.Count -gt 0 -or $changed.Count -gt 0) {
        $parts = New-Object System.Collections.ArrayList
        if ($missing.Count -gt 0) {
            [void]$parts.Add((Fmt $MSG.man_missing $missing.Count (($missing | Select-Object -First 6) -join ", ")))
        }
        if ($changed.Count -gt 0) {
            [void]$parts.Add((Fmt $MSG.man_changed $changed.Count (($changed | Select-Object -First 6) -join ", ")))
        }
        Add-Row "fail" $MSG.man_title ($parts -join "; ") $MSG.man_fix
    } else {
        Add-Row "pass" $MSG.man_title (Fmt $MSG.man_ok $checked)
    }
}

# --------------------------------------------------- 4. mark of the web ------

$blocked = New-Object System.Collections.ArrayList
foreach ($file in (Get-ChildItem -LiteralPath $AppDir -File -ErrorAction SilentlyContinue)) {
    $stream = $null
    try { $stream = Get-Item -LiteralPath $file.FullName -Stream "Zone.Identifier" -ErrorAction SilentlyContinue } catch { $stream = $null }
    if ($stream) { [void]$blocked.Add($file.Name) }
}
if ($blocked.Count -gt 0) {
    Add-Row "warn" $MSG.zone_title (Fmt $MSG.zone_blocked $blocked.Count) $MSG.zone_blocked_fix
} else {
    Add-Row "pass" $MSG.zone_title $MSG.zone_ok
}

# ------------------------------------------------------ 5. security software -

$avNames = New-Object System.Collections.ArrayList
$avQueried = $true
try {
    $products = @(Get-CimInstance -Namespace "root\SecurityCenter2" -ClassName AntiVirusProduct -ErrorAction Stop)
    foreach ($product in $products) { [void]$avNames.Add($product.displayName) }
} catch {
    $avQueried = $false
}
if (-not $avQueried) {
    Add-Row "info" $MSG.av_title $MSG.av_query_fail
} elseif ($avNames.Count -eq 0) {
    Add-Row "info" $MSG.av_title $MSG.av_none
} else {
    Add-Row "info" $MSG.av_title (Fmt $MSG.av_list ($avNames -join ", "))
}

try {
    $detections = @(Get-MpThreatDetection -ErrorAction Stop)
    $ours = @($detections | Where-Object {
        $paths = $_.Resources
        if (-not $paths) { return $false }
        ($paths -join " ").ToLowerInvariant().Contains("koffi") -or ($paths -join " ").ToLowerInvariant().Contains("autotyper")
    })
    if ($ours.Count -gt 0) {
        $names = @($ours | ForEach-Object { $_.ThreatID }) -join ", "
        Add-Row "fail" $MSG.av_title2 (Fmt $MSG.av_threats $names) $MSG.av_threats_fix
    } else {
        Add-Row "pass" $MSG.av_title2 $MSG.av_no_threats
    }
} catch {
    Add-Row "skip" $MSG.av_title2 $MSG.av_need_admin
}

# ------------------------------------------------- 6. already running --------

$running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $exePath = $null
    try { $exePath = $_.Path } catch { $exePath = $null }
    if (-not $exePath) { return $false }
    return $exePath.StartsWith($AppDir, [System.StringComparison]::OrdinalIgnoreCase)
})
if ($running.Count -gt 0) {
    Add-Row "warn" $MSG.run_title (Fmt $MSG.run_running $running.Count) $MSG.run_running_fix
} else {
    Add-Row "pass" $MSG.run_title $MSG.run_none
}

# ----------------------------------------------------- 7. disk & profile -----

$freeMb = -1
try {
    $root = [System.IO.Path]::GetPathRoot($AppDir)
    $drive = Get-CimInstance -ClassName Win32_LogicalDisk -Filter ("DeviceID='" + $root.TrimEnd("\") + "'")
    if ($drive) { $freeMb = [math]::Round($drive.FreeSpace / 1MB, 0) }
} catch { $freeMb = -1 }

$localAppData = $env:LOCALAPPDATA
$profileWritable = $false
if ($localAppData) { $profileWritable = Test-Writable $localAppData }

if (-not $profileWritable) {
    Add-Row "warn" $MSG.disk_title (Fmt $MSG.appdata_fail $localAppData) $MSG.appdata_fix
} elseif ($freeMb -ge 0 -and $freeMb -lt 300) {
    Add-Row "warn" $MSG.disk_title (Fmt $MSG.disk_low $freeMb) $MSG.disk_low_fix
} else {
    Add-Row "pass" $MSG.disk_title (Fmt $MSG.disk_ok $freeMb)
}

# ---------------------------------------------------- 8. program self-check --

$exe = Get-ChildItem -LiteralPath $AppDir -Filter "*.exe" -File -ErrorAction SilentlyContinue |
    Sort-Object Length -Descending | Select-Object -First 1

if (-not $exe) {
    Add-Row "fail" $MSG.self_title $MSG.self_missing_exe $MSG.self_missing_exe_fix
} else {
    $selfOut = Join-Path $env:TEMP ("autotyper-selfcheck-" + [Guid]::NewGuid().ToString("N") + ".json")
    $timedOut = $false
    $exitCode = -1
    try {
        $proc = Start-Process -FilePath $exe.FullName -ArgumentList @("--self-check", ("--out=" + $selfOut)) -PassThru -WindowStyle Hidden
        try {
            Wait-Process -Id $proc.Id -Timeout 90 -ErrorAction Stop
            $exitCode = $proc.ExitCode
        } catch {
            $timedOut = $true
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
    } catch {
        $timedOut = $false
        $exitCode = -1
    }

    if ($timedOut) {
        Add-Row "fail" $MSG.self_title (Fmt $MSG.self_timeout 90) $MSG.self_timeout_fix
    } elseif (-not (Test-Path -LiteralPath $selfOut -PathType Leaf)) {
        Add-Row "fail" $MSG.self_title (Fmt $MSG.self_no_output $exitCode) $MSG.self_no_output_fix
    } else {
        Add-Row "info" $MSG.self_title (Fmt $MSG.self_ok $exitCode)
        $inner = [System.IO.File]::ReadAllText($selfOut, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        # These three the script already reported above, and it reported them
        # more thoroughly (a per-file manifest beats "app.asar exists"). Printing
        # both copies made the report read as if it had checked twice and
        # disagreed with itself.
        $alreadyCovered = @("system", "location", "files")
        foreach ($entry in $inner.items) {
            if ($alreadyCovered -contains $entry.id) { continue }
            $fix = ""
            if ($entry.fix) { $fix = $entry.fix }
            Add-Row $entry.level $entry.title $entry.detail $fix
        }
        Remove-Item -LiteralPath $selfOut -Force -ErrorAction SilentlyContinue
    }
}

# ------------------------------------------------------------- report --------

$fail = @($script:Rows | Where-Object { $_.Level -eq "fail" }).Count
$warn = @($script:Rows | Where-Object { $_.Level -eq "warn" }).Count
$pass = @($script:Rows | Where-Object { $_.Level -eq "pass" }).Count

$verdict = "pass"
if ($fail -gt 0) { $verdict = "fail" } elseif ($warn -gt 0) { $verdict = "warn" }

$sb = New-Object System.Text.StringBuilder
function Emit {
    param([string]$Line = "")
    [void]$sb.AppendLine($Line)
}

Emit $MSG.hdr_title
Emit ("=" * 52)
Emit ($MSG.hdr_time + ": " + (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"))
Emit ($MSG.hdr_app + ": " + $AppDir)
Emit ($MSG.hdr_sys + ": " + $sysDetail)
Emit ($MSG.hdr_user + ": " + $env:USERNAME)
Emit ($MSG.hdr_verdict + ": " + (Get-Mark $verdict) + " " + (Fmt $MSG.hdr_counts $fail $warn $pass))
Emit ""

foreach ($row in $script:Rows) {
    Emit ((Get-Mark $row.Level) + " " + $row.Title)
    Emit ("    " + $row.Detail)
    if ($row.Fix) { Emit ("    -> " + $MSG.hdr_fix + ": " + $row.Fix) }
    Emit ""
}

Emit ("-" * 52)
Emit $MSG.tip_title
Emit $MSG.tip_body
Emit ""
Emit ("-" * 52)
Emit $MSG.foot_line

$reportDir = $AppDir
if (-not (Test-Writable $reportDir)) { $reportDir = [Environment]::GetFolderPath("DesktopDirectory") }
$reportPath = Join-Path $reportDir ([System.IO.Path]::GetFileName($MSG.report_file_name))

# BOM on purpose: Notepad still guesses a BOM-less UTF-8 file by codepage, and a
# report that opens as mojibake is a report nobody reads.
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
[System.IO.File]::WriteAllText($reportPath, $sb.ToString(), $utf8Bom)

Write-Host ("-" * 52)
Write-Host ($MSG.foot_saved + $reportPath)
try {
    Start-Process -FilePath "notepad.exe" -ArgumentList @($reportPath) | Out-Null
} catch {
    Write-Host $MSG.foot_open_fail
}
Write-Host ""
Write-Host $MSG.foot_close
[void][Console]::ReadLine()

if ($fail -gt 0) { exit 1 }
exit 0
