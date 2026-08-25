# make-installer-v8.ps1 - build a per-user Windows installer with IExpress.
# This file must remain ASCII-only for Windows PowerShell 5.1.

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
$source = Join-Path $appRoot "installer-host.cs"
$icon = Join-Path $appRoot "icon.ico"
$outputDir = Join-Path $projectRoot "deliverables"
$output = Join-Path $outputDir "AutoTyperV8-Setup.exe"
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
if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) { throw "C# compiler not found: $csc" }
$iexpress = (Get-Command "iexpress.exe" -ErrorAction Stop).Source

New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
$work = Join-Path $env:TEMP ("autotyper_installer_" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$builtOk = $false

try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = Join-Path $work "payload.zip"
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $shareDir, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
    $archive = [System.IO.Compression.ZipFile]::Open($zip, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive, $guide, $guideName, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
    } finally { $archive.Dispose() }

    $installerHost = Join-Path $work "installer-host.exe"
    $references = @(
        "/reference:System.dll", "/reference:System.Core.dll",
        "/reference:System.IO.Compression.dll", "/reference:System.IO.Compression.FileSystem.dll",
        "/reference:System.Windows.Forms.dll", "/reference:Microsoft.CSharp.dll"
    )
    $arguments = @(
        "/nologo", "/target:winexe", "/platform:x64", "/optimize+",
        ("/win32icon:" + $icon), ("/out:" + $installerHost)
    ) + $references + @($source)
    & $csc $arguments
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $installerHost -PathType Leaf)) {
        throw "Installer host compilation failed"
    }

    $built = Join-Path $work "AutoTyperV8-Setup.exe"
    $sed = Join-Path $work "package.sed"
    $content = @"
[Version]
Class=IEXPRESS
SEDVersion=3
[Options]
PackagePurpose=InstallApp
ShowInstallProgramWindow=0
HideExtractAnimation=0
UseLongFileName=1
InsideCompressed=0
CAB_FixedSize=0
CAB_ResvCodeSigning=0
RebootMode=N
InstallPrompt=
DisplayLicense=
FinishMessage=
TargetName=$built
FriendlyName=AutoTyper V8 Setup
AppLaunched=installer-host.exe
PostInstallCmd=<None>
AdminQuietInstCmd=installer-host.exe --silent
UserQuietInstCmd=installer-host.exe --silent
SourceFiles=SourceFiles
[SourceFiles]
SourceFiles0=$work\
[SourceFiles0]
%FILE0%=
%FILE1%=
[Strings]
FILE0=installer-host.exe
FILE1=payload.zip
"@
    [System.IO.File]::WriteAllText($sed, $content, [System.Text.Encoding]::Default)
    $iexpressRun = Start-Process -FilePath $iexpress -ArgumentList @("/N", "/Q", $sed) -Wait -PassThru -WindowStyle Hidden
    if ($iexpressRun.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $built -PathType Leaf)) {
        throw "IExpress installer build failed"
    }

    Move-Item -LiteralPath $built -Destination $output -Force
    $item = Get-Item -LiteralPath $output
    $stream = [System.IO.File]::OpenRead($output)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "") }
        finally { $sha.Dispose() }
    } finally { $stream.Dispose() }
    Write-Host ("OUTPUT : " + $item.FullName)
    Write-Host ("SIZE   : " + [math]::Round($item.Length / 1MB, 1) + " MB")
    Write-Host ("SHA256 : " + $hash)
    $builtOk = $true
} finally {
    if ($builtOk -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    } elseif (Test-Path -LiteralPath $work) {
        Write-Host ("WORKDIR: " + $work)
    }
}
