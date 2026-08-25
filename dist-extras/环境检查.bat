@echo off
rem AutoTyper v8 - environment check launcher.
rem
rem ASCII-only on purpose. cmd.exe reads a batch file using the console codepage
rem as it executes, so Chinese text inside a .bat is a coin flip even after
rem chcp 65001. All Chinese lives in tools\env-check.messages.json and is
rem printed by PowerShell, which handles UTF-8 properly.

chcp 65001 >nul 2>&1
title AutoTyper v8 - Environment Check

if not exist "%~dp0tools\env-check.ps1" (
  echo.
  echo  env-check.ps1 is missing.
  echo  Please extract the whole ZIP again - the tools folder must sit next to this file.
  echo.
  pause
  exit /b 2
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\env-check.ps1" -AppDir "%~dp0."

rem env-check.ps1 waits for Enter itself, so there is nothing to pause for on a
rem normal run. This only catches the case where PowerShell refused to start.
if errorlevel 2 pause
exit /b %errorlevel%
