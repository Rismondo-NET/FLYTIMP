param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
New-Item -ItemType Directory -Path $Scratch -Force | Out-Null
$script:messages=New-Object 'Collections.Generic.List[string]'
function Write-ADTLogEntry {param($Message,$Severity) $script:messages.Add([string]$Message)}
function Check($Condition,[string]$Message){if(-not $Condition){throw $Message}}
$unicode=([string][char]0x00C5)+([string][char]0x65E5)+([string][char]0x672C)+([string][char]0x8A9E)
$path=Join-Path $Scratch ("Detection with spaces "+$unicode+" O'Brien.ps1")
$attempts=Join-Path $Scratch 'attempts.txt'
[IO.File]::WriteAllText($path,'Write-Output (''x''*100000); if (-not [Environment]::Is64BitProcess) { exit 1 }; exit 0',[Text.Encoding]::UTF8)
Initialize-FactoryVerificationProcess
Check ((Invoke-FactoryInstallVerification $path -RetrySeconds @(0,0,0,0)) -eq 'detected') 'Readable detector must run in a 64-bit child even from a 32-bit parent'
Check ((Get-FactoryVerificationPowerShell) -like $(if([Environment]::Is64BitProcess){'*\System32\*'}else{'*\Sysnative\*'})) 'Wrong host path'
Check ([Text.Encoding]::UTF8.GetByteCount($script:messages[0].Substring(15)) -le 4096) 'Verification output exceeds 4KB'
$lock=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
try{Check ((Invoke-FactoryInstallVerification $path -RetrySeconds @(0,0,0,0)) -eq 'skipped') 'Locked detector did not run and must be skipped'}finally{$lock.Dispose()}
Check ((Invoke-FactoryInstallVerification $path -RetrySeconds @(0,0,0,0)) -eq 'detected') 'Detector must work after unlocking'
[IO.File]::WriteAllText($path,'if (',[Text.Encoding]::UTF8)
Check ((Invoke-FactoryInstallVerification $path -RetrySeconds @(0,0,0,0)) -eq 'skipped') 'Unparseable detector did not complete and must be skipped'
Check ((Invoke-FactoryInstallVerification $path -PowerShellPath (Join-Path $Scratch 'missing.exe')) -eq 'skipped') 'Unstartable host must be skipped'
Check ((Invoke-FactoryInstallVerification (Join-Path $Scratch 'missing.ps1')) -eq 'skipped') 'Missing detector must be skipped'
[IO.File]::WriteAllText($path,('Write-Output (''x''*100000); Add-Content -LiteralPath '+(Quote-PS $attempts)+" -Value attempt; exit 1"),[Text.Encoding]::UTF8)
Check ((Invoke-FactoryInstallVerification $path -RetrySeconds @(0,0,0,0)) -eq 'negative') 'Completed negative detection must remain negative'
Check (@(Get-Content -LiteralPath $attempts).Count -eq 4) 'Completed negatives must use all four retries'
$script:session=[pscustomobject]@{DeploymentType='Install';AppName='Verifier fixture';AppVersion='1.0';DirSupportFiles=$Scratch;Code=0}
$script:session | Add-Member ScriptMethod GetExitCode {$this.Code}
$script:session | Add-Member ScriptMethod SetExitCode {param([int]$Code) $this.Code=$Code}
function Get-ADTSession {$script:session}
function Get-ADTConfig {@{UI=@{DefaultExitCode=1618;DeferExitCode=1602}}}
$script:FactoryUpdateResilience=@{markerId='3f2504e0-4f89-41d3-9a0c-0305e82c3301';context='system';returnCodes=@(@{returnCode=0;type='success'},@{returnCode=1707;type='success'},@{returnCode=3010;type='softReboot'},@{returnCode=1641;type='hardReboot'})}
# Capture marker writes in memory; do not read or change either registry hive.
function Set-FactoryUpdateMarker {param($MarkerId,$Context,$RegistryRoot,$AppName,$TargetVersion,$State,$Phase,$ExitCode) $script:marker=@{state=$State;phase=$Phase;exitCode=$ExitCode;attempts=0};$script:marker}
$script:realVerifier=${function:Invoke-FactoryInstallVerification}
$script:detector=$path
function Invoke-FactoryInstallVerification {param($Path) & $script:realVerifier $script:detector -RetrySeconds @(0,0,0,0)}
Check (@(Complete-FactoryUpdateResilience).Count -eq 0) 'Callback leaked output'
Check ($script:session.Code -eq 69050 -and $script:marker.state -eq 'failed' -and $script:marker.phase -eq 'verify') 'Completed negative detection must yield 69050'
$lock=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
try{
    foreach($code in @(0,1707)){
        $script:session.Code=$code;$script:messages.Clear()
        Check (@(Complete-FactoryUpdateResilience).Count -eq 0) 'Skipped callback leaked output'
        Check ($script:session.Code -eq $code -and $script:marker.exitCode -eq $code -and $script:marker.state -eq 'ok' -and $script:marker.phase -eq 'verify') 'Unavailable verification must preserve installer success'
        Check (@($script:messages | Where-Object {$_ -like 'FACTORY_VERIFY verification-skipped*'}).Count -eq 1) 'Skipped verification must be logged without claiming detection'
    }
}finally{$lock.Dispose()}
foreach($code in @(3010,1641)){
    $script:session.Code=$code;Complete-FactoryUpdateResilience
    Check ($script:session.Code -eq $code -and $script:marker.state -eq 'ok') 'Reboot outcome changed'
}
$pidFile=Join-Path $Scratch 'child.pid'
[IO.File]::WriteAllText($path,('$p=Start-Process -FilePath powershell.exe -ArgumentList @(''-NoProfile'',''-NonInteractive'',''-Command'',''Start-Sleep 60'') -PassThru -WindowStyle Hidden; Set-Content -LiteralPath '+(Quote-PS $pidFile)+' -Value $p.Id; Start-Sleep 60'),[Text.Encoding]::UTF8)
Check ((& $script:realVerifier $path -BudgetSeconds 5 -RetrySeconds @(0)) -eq 'skipped') 'Timed out detector must be skipped'
Check (Test-Path -LiteralPath $pidFile) 'Timeout detector did not start its descendant'
$childPid=[int](Get-Content -LiteralPath $pidFile);Start-Sleep -Milliseconds 100
Check (-not (Get-Process -Id $childPid -ErrorAction SilentlyContinue)) 'Timed out descendant survived job closure'
[Console]::Out.WriteLine('UNAVAILABLE_VERIFIER_CHECKS_PASSED')
