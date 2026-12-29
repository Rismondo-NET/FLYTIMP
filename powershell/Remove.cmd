@echo off
setlocal
rem PowerShell 7 hands on its own module folders. Windows PowerShell would miss its commands there.
set "PSModulePath="
cd /d "%SystemRoot%" || exit /b 1
rem Parse the whole block before removal deletes this launcher.
(
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Remove-Platform.ps1" %*
  rem An empty goto ends this file without reading it again. Exit /b would look for the deleted file.
  if errorlevel 1 ((goto) 2>nul & "%SystemRoot%\System32\cmd.exe" /d /c exit 1) else if errorlevel 0 ((goto) 2>nul & "%SystemRoot%\System32\cmd.exe" /d /c exit 0) else ((goto) 2>nul & "%SystemRoot%\System32\cmd.exe" /d /c exit 1)
)
