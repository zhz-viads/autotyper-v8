# make-lnk-v8.ps1 - creates the desktop shortcut for the V8 build.
#
# No Chinese literals: the names are built from code points. PowerShell 5.1
# reads a BOM-less UTF-8 file as ANSI, and one mangled non-ASCII comment can
# swallow the line after it - that is exactly how the v6 version first shipped
# broken, with $dirName silently empty.
#
# It never touches the v5 shortcut or the v5 exe.
#
#   powershell -File v6-app\make-lnk-v8.ps1

chcp 65001 | Out-Null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# U+81EA U+52A8 U+6253 U+5B57 U+5668 -- the project directory name.
$dirName = [string]::new([char[]](0x81EA, 0x52A8, 0x6253, 0x5B57, 0x5668))
$appName = "${dirName}v8"
$lnkName = "$dirName V8"

$root    = Split-Path -Parent $PSScriptRoot
$exePath = "$root\v6-app\dist-share\$appName-win32-x64\$appName.exe"

if (-not (Test-Path $exePath)) {
    Write-Host "ERROR: V8 exe not found at $exePath"
    Write-Host "       run 'npm run package-share' in v6-app first"
    exit 1
}

# The koffi native module is what makes the app work at all; if security
# software has eaten it (the same way it ate esbuild.exe once), say so loudly
# rather than shipping a shortcut to a broken build.
$koffiNode = "$root\v6-app\dist-share\$appName-win32-x64\resources\app.asar.unpacked\node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node"
if (-not (Test-Path $koffiNode)) {
    Write-Host "ERROR: koffi.node missing from the packaged app"
    Write-Host "       expected: $koffiNode"
    exit 1
}

$lnkPath = Join-Path ([Environment]::GetFolderPath("Desktop")) "$lnkName.lnk"

$wsh = New-Object -ComObject WScript.Shell
$sc  = $wsh.CreateShortcut($lnkPath)
$sc.TargetPath       = $exePath
$sc.WorkingDirectory = [System.IO.Path]::GetDirectoryName($exePath)
$sc.IconLocation     = "$exePath,0"
$sc.Description      = "Auto Typer V8 - scancode for latin, unicode for CJK, human rhythm"
$sc.Save()

if (-not (Test-Path $lnkPath)) {
    Write-Host "ERROR: shortcut was not created at $lnkPath"
    exit 1
}

Write-Host "LNK  : $lnkPath"
Write-Host "EXE  : $exePath"
Write-Host "KOFFI: OK"
Write-Host "OK"
