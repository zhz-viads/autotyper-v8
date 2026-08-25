# make-sfx-v8.ps1 - build one self-contained EXE for sharing V8.
#
# The output embeds the complete dist-share app as a ZIP resource. On first
# launch, the native launcher extracts it to LocalAppData and starts the app.
# Later launches reuse that cache. The recipient only receives one EXE.
#
# This script is intentionally ASCII-only for Windows PowerShell 5.1.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File .\make-sfx-v8.ps1

$ErrorActionPreference = "Stop"

function Join-Chars([int[]]$Codes) {
    return [string]::new([char[]]$Codes)
}

$projectName = Join-Chars @(0x81EA, 0x52A8, 0x6253, 0x5B57, 0x5668)
$guideBase = Join-Chars @(0x4F7F, 0x7528, 0x8BF4, 0x660E)
$guideName = $guideBase + ".md"
$appName = $projectName + "v8-win32-x64"
$exeName = $projectName + "v8.exe"

$appRoot = $PSScriptRoot
$projectRoot = Split-Path -Parent $appRoot
$shareDir = Join-Path $appRoot ("dist-share\" + $appName)
$appExe = Join-Path $shareDir $exeName
$guide = Join-Path $projectRoot $guideName
$source = Join-Path $appRoot "sfx-launcher.cs"
$icon = Join-Path $appRoot "icon.ico"
$outputDir = Join-Path $projectRoot "deliverables"
$output = Join-Path $outputDir "AutoTyperV8.exe"
$koffi = Join-Path $shareDir "resources\app.asar.unpacked\node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node"

foreach ($required in @($appExe, $guide, $source, $icon, $koffi)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Required file missing: $required"
    }
}

$scriptBytes = [System.IO.File]::ReadAllBytes($MyInvocation.MyCommand.Path)
if (@($scriptBytes | Where-Object { $_ -gt 127 }).Count -ne 0) {
    throw "This PowerShell script must contain ASCII bytes only"
}

$csc = Join-Path ([System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) "csc.exe"
if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) {
    throw "C# compiler not found: $csc"
}

New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
$work = Join-Path $env:TEMP ("autotyper_sfx_" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $work | Out-Null

try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = Join-Path $work "payload.zip"
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $shareDir,
        $zip,
        [System.IO.Compression.CompressionLevel]::Optimal,
        $false
    )
    $archive = [System.IO.Compression.ZipFile]::Open($zip, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive,
            $guide,
            $guideName,
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    } finally {
        $archive.Dispose()
    }

    $built = Join-Path $work "AutoTyperV8.exe"
    $references = @(
        "/reference:System.dll",
        "/reference:System.Core.dll",
        "/reference:System.IO.Compression.dll",
        "/reference:System.IO.Compression.FileSystem.dll",
        "/reference:System.Windows.Forms.dll"
    )
    $arguments = @(
        "/nologo", "/target:winexe", "/platform:x64", "/optimize+",
        ("/win32icon:" + $icon),
        ("/resource:" + $zip + ",AutoTyper.Payload.zip"),
        ("/out:" + $built)
    ) + $references + @($source)

    & $csc $arguments
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $built -PathType Leaf)) {
        throw "Single-file compiler failed"
    }

    Move-Item -LiteralPath $built -Destination $output -Force
    $test = Start-Process -FilePath $output -ArgumentList "--self-test" -Wait -PassThru -WindowStyle Hidden
    if ($test.ExitCode -ne 0) {
        throw "Single-file self-test failed with exit code $($test.ExitCode)"
    }

    $item = Get-Item -LiteralPath $output
    $hash = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash
    Write-Host ("OUTPUT : " + $item.FullName)
    Write-Host ("SIZE   : " + [math]::Round($item.Length / 1MB, 1) + " MB")
    Write-Host ("SHA256 : " + $hash)
    Write-Host "SELFTEST: PASS"
} finally {
    if (Test-Path -LiteralPath $work) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}
