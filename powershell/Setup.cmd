@echo off
setlocal
rem PowerShell 7 hands on its own module folders. Windows PowerShell would miss its commands there.
set "PSModulePath="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0Start-PlatformInstaller.ps1"
set "result=%errorlevel%"
rem Windows PowerShell returns this when the script file is missing.
if "%result%"=="-196608" set "result=1"
if "%result%"=="0" exit /b 0
if "%result%"=="3" echo Setup stopped. Review the installation log before retrying.
if not "%result%"=="1223" if not "%result%"=="3" (
    echo Setup could not finish. Check the extracted release and Windows PowerShell policy.
    echo In elevated Windows PowerShell, replace the example values and run:
    echo ^& "%~dp0Install-Platform.ps1" -Root C:\FLYTIMP -DnsName packages.example.com -AllowedNetworks 192.0.2.0/24 -CertificateMode Store -CertificateThumbprint YOUR_THUMBPRINT
)
rem A missing or policy-blocked script cannot display its own startup error.
if "%result%"=="1" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -Command "try { if ([Environment]::UserInteractive -and (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').InstallationType -ne 'Server Core') { Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop; [void][Windows.Forms.MessageBox]::Show('The setup script could not run. Check the extracted release and Windows PowerShell policy. See the console for the unattended command.', 'FLYTIMP Setup') } } catch {}"
setlocal EnableDelayedExpansion
set "launch=!cmdcmdline!"
if /i not "!launch: /c =!"=="!launch!" pause
exit /b %result%
