param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell\Factory.Core.ps1')
function Get-FactoryUpdateNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
$script:checks=0
function Check($Condition,[string]$Message){Assert $Condition $Message;$script:checks++}
$id='3f2504e0-4f89-41d3-9a0c-0305e82c3301'
$script:FactoryUpdateRegistryRootForTests='SOFTWARE\FactoryResilienceTest-'+[guid]::NewGuid().ToString('N')
$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
$script:messages=New-Object 'Collections.Generic.List[string]'
$script:noisy=$true
function Write-ADTLogEntry {param($Message,$Severity) $script:messages.Add([string]$Message);if($script:noisy){'Unexpected log result'}}
$script:session=[pscustomobject]@{DeploymentType='Install';AppName=('Long'+[char]10+('A'*90));AppVersion=('1.2 bad/'+('x'*50));DirSupportFiles=$Scratch;Code=0}
$script:session | Add-Member ScriptMethod GetExitCode {$this.Code}
$script:session | Add-Member ScriptMethod SetExitCode {param([int]$Code) $this.Code=$Code;if($script:noisy){'Unexpected exit-code result'}}
function Get-ADTSession {$script:session}
$script:ui=@{UI=@{DefaultExitCode=1618;DeferExitCode=1602}}
function Get-ADTConfig {$script:ui}
$script:FactoryUpdateResilience=@{markerId=$id.ToUpperInvariant();context='user';returnCodes=@(@{returnCode=0;type='success'},@{returnCode=1707;type='success'},@{returnCode=3010;type='softReboot'},@{returnCode=1641;type='hardReboot'},@{returnCode=1618;type='retry'},@{returnCode=42;type='success'},@{returnCode=1234;type='retry'},@{returnCode=7020;type='softReboot'})}
$invokeVerification=${function:Invoke-FactoryInstallVerification};$script:verification='detected';$script:verifications=0
function Invoke-FactoryInstallVerification {param($Path) $script:verifications++;$script:verification}
$parameters=@{MarkerId=$id;Context='user';RegistryRoot=$script:FactoryUpdateRegistryRootForTests}
function Marker {Get-FactoryUpdateMarker @parameters}
function Complete-Silently {
    $output=@();$threw=$false
    try{$output=@(& Complete-FactoryUpdateResilience)}catch{$threw=$true}
    Check (-not $threw) 'PreClose callback threw'
    Check ($output.Count -eq 0) 'PreClose callback emitted success-stream output'
}
function Run([int]$Code){$script:session.Code=$Code;Complete-Silently;Check ($script:session.Code -eq $Code) ('Installer code changed: '+$Code)}
try{
    Run 1602
    Check ($null -eq (Marker)) 'WAIT_CREATED_FAILED_STATE'
    Check ($script:verifications -eq 0) 'WAIT_RAN_VERIFICATION'
    Check ($script:messages[$script:messages.Count-1] -match '"state":"unchanged"') 'WAIT_SIGNALED_FAILURE'
    Run -2147023293
    $marker=Marker
    Check ($marker.State -eq 'failed' -and $marker.Attempts -eq 1 -and $marker.Phase -eq 'install') 'Failure marker missing'
    Check (-not $marker.ContainsKey('LastSuccessUtc')) 'LastSuccessUtc must remain unset before first success'
    Check ($marker.LastExitCode -eq -2147023293) 'Signed exit code was masked'
    $key=$base.OpenSubKey($script:FactoryUpdateRegistryRootForTests+'\'+$id)
    try{
        Check ($key.Name.Split('\')[-1] -cmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') 'Key is not lowercase GUID D format'
        Check ($marker.RecipeId -ieq $id) 'RecipeId differs from key'
        foreach($name in $key.GetValueNames()){
            $expected=if($name -in @('SchemaVersion','Attempts','LastExitCode','Resilience')){'DWord'}else{'String'}
            Check ($key.GetValueKind($name).ToString() -eq $expected) ('Wrong registry kind: '+$name)
            if($expected -eq 'String'){Check ([string]$key.GetValue($name) -notmatch '[\p{Cc}]') ('Control character in '+$name)}
        }
        Check ($marker.AppName.Length -eq 64) 'AppName is not bounded at 64'
        Check ($marker.TargetVersion -cmatch '^[A-Za-z0-9._+-]{1,32}$') 'TargetVersion violates reader contract'
        Check ($marker.SchemaVersion -eq 1 -and $marker.Resilience -eq 1) 'Schema contract version differs'
        Check ($marker.LastAttemptUtc -match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|\+00:00)$') 'Invalid UTC timestamp'
        Check (([BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$marker.LastExitCode),0)) -eq 2147944003) 'Negative DWORD is not two complement'
        Check ($marker.FirstFailureUtc -and @($key.GetValueNames()).Count -eq 11) 'Unexpected marker values'
    }finally{$key.Dispose()}
    Run 0;$marker=Marker
    Check ($marker.State -eq 'ok' -and $marker.Attempts -eq 0 -and $marker.Phase -eq 'verify') 'Success did not clear attempts'
    Check ($marker.LastSuccessUtc -match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|\+00:00)$') 'Invalid success UTC'
    $key=$base.OpenSubKey($script:FactoryUpdateRegistryRootForTests+'\'+$id)
    try{
        Check ($key.GetValueKind('LastSuccessUtc') -eq [Microsoft.Win32.RegistryValueKind]::String) 'Success UTC is not String'
        Check (-not $marker.ContainsKey('FirstFailureUtc') -and @($key.GetValueNames()).Count -eq 11) 'Success marker has unexpected values'
    }finally{$key.Dispose()}
    $success=$marker.LastSuccessUtc
    Run 1603;Run 60001;$marker=Marker
    Check ($marker.State -eq 'failed' -and $marker.Attempts -eq 2 -and $marker.LastSuccessUtc -eq $success) 'Failures did not increment or retain success'
    $before=Marker | ConvertTo-Json -Compress
    foreach($code in @(1618,1602,1234)){Run $code;Check ((Marker | ConvertTo-Json -Compress) -ceq $before) 'Retry or deferral modified marker'}
    $script:ui.UI.DefaultExitCode=1620;$script:ui.UI.DeferExitCode=1621
    foreach($code in @(1620,1621)){Run $code;Check ((Marker | ConvertTo-Json -Compress) -ceq $before) 'Configured UI exit modified marker'}
    $script:ui.UI.DefaultExitCode=1618;$script:ui.UI.DeferExitCode=1602
    foreach($code in @(3010,1641,7020)){$count=$script:verifications;Run $code;$marker=Marker;Check ($marker.State -eq 'ok' -and $marker.Attempts -eq 0 -and $script:verifications -eq $count) 'Reboot verified or failed'}
    foreach($code in @(1707,42)){Run $code;Check ((Marker).State -eq 'ok') 'Policy success lost'}
    $script:verification='negative';$script:session.Code=0;Complete-Silently
    Check ($script:session.Code -eq 69050 -and (Marker).State -eq 'failed' -and (Marker).Phase -eq 'verify' -and (Marker).LastExitCode -eq 69050) 'Negative verification not reported as 69050'
    $script:verification='skipped';Run 0;Check ((Marker).State -eq 'ok') 'Skipped verification became failure'
    $open=${function:Open-FactoryUpdateMarkerBase}
    function Open-FactoryUpdateMarkerBase {param($Context) throw 'Injected registry denial'}
    foreach($code in @(0,1603)){Run $code}
    Check (@($script:messages | Where-Object {$_ -match 'marker-write-failed'}).Count -eq 2) 'Registry failures were not warnings'
    Check ($null -eq (Marker)) 'Registry read failure did not fail closed'
    $script:session.DeploymentType='Uninstall';Run 0
    Check (@($script:messages | Where-Object {$_ -match 'marker-remove-failed'}).Count -eq 1) 'Registry removal failure not logged'
    $script:session.DeploymentType='Install'
    ${function:Open-FactoryUpdateMarkerBase}=$open
    $script:session.DeploymentType='Repair';$before=Marker | ConvertTo-Json -Compress;$count=$script:verifications;Run 0
    Check ((Marker | ConvertTo-Json -Compress) -ceq $before -and $script:verifications -eq $count) 'Repair wrote marker or verified'
    $script:session.DeploymentType='Uninstall';Run 1603;Check ($null -ne (Marker)) 'Failed uninstall deleted marker'
    Run 0;Check ($null -eq (Marker) -and $script:verifications -eq $count) 'Successful uninstall did not delete or ran verification'
    Check (@($script:messages | Where-Object {$_ -match '^FACTORY_OUTCOME .*"schema":"factory.update-resilience.v1"'}).Count -gt 10) 'Outcome JSON missing'
    # Unexpected failures before and after the 69050 decision remain silent.
    $getConfig=${function:Get-ADTConfig}
    function Get-ADTConfig {throw 'Injected configuration failure'}
    foreach($action in @('Install','Uninstall')){
        $script:session.DeploymentType=$action
        foreach($code in @(0,1603)){
            $script:messages.Clear();Run $code
            Check (@($script:messages | Where-Object {$_ -like 'FACTORY_UPDATE callback-failed:*'}).Count -eq 1) 'Unexpected configuration failure did not yield one warning'
        }
    }
    ${function:Get-ADTConfig}=$getConfig
    $script:session.DeploymentType='Install';$script:verification='negative'
    $setMarker=${function:Set-FactoryUpdateMarker}
    function Set-FactoryUpdateMarker {throw 'Injected marker failure after verification'}
    $script:messages.Clear();$script:session.Code=0;Complete-Silently
    Check ($script:session.Code -eq 69050) 'Failure after negative verification lost 69050'
    Check (@($script:messages | Where-Object {$_ -like 'FACTORY_UPDATE callback-failed:*'}).Count -eq 1) 'Unexpected marker failure did not yield one warning'
    ${function:Set-FactoryUpdateMarker}=$setMarker
    $stubVerification=${function:Invoke-FactoryInstallVerification}
    function Invoke-FactoryInstallVerification {throw 'Injected verification failure before decision'}
    $script:messages.Clear();Run 0
    Check (@($script:messages | Where-Object {$_ -like 'FACTORY_UPDATE callback-failed:*'}).Count -eq 1) 'Unexpected verification failure did not yield one warning'
    ${function:Invoke-FactoryInstallVerification}=$stubVerification
    # Suppress an unexpected helper return even for a successful Uninstall.
    $removeMarker=${function:Remove-FactoryUpdateMarker}
    function Remove-FactoryUpdateMarker {'Unexpected remove result'}
    $script:session.DeploymentType='Uninstall';Run 0
    ${function:Remove-FactoryUpdateMarker}=$removeMarker
    $script:session.DeploymentType='Install'
    # Even a broken logger and a missing session cannot make PreClose throw.
    $logger=${function:Write-ADTLogEntry}
    function Write-ADTLogEntry {throw 'Injected logger failure'}
    $script:verification='skipped';Run 0;Run 1603
    $script:verification='negative';$script:session.Code=0;Complete-Silently
    Check ($script:session.Code -eq 69050) 'Broken logger lost the verification failure code'
    ${function:Write-ADTLogEntry}=$logger
    $getSession=${function:Get-ADTSession}
    function Get-ADTSession {throw 'Injected session failure'}
    $script:messages.Clear();Run 1603
    Check (@($script:messages | Where-Object {$_ -like 'FACTORY_UPDATE callback-failed:*'}).Count -eq 1) 'Unexpected session failure did not yield one warning'
    ${function:Get-ADTSession}=$getSession
    # Exercise actual bounded process runner without installing anything.
    $script:noisy=$false
    ${function:Invoke-FactoryInstallVerification}=$invokeVerification
    Check ((Get-FactoryVerificationPowerShell -OperatingSystem64 $true -Process64 $false -WindowsDirectory $Scratch) -like '*\Sysnative\WindowsPowerShell\v1.0\powershell.exe') '32-bit parent must launch Sysnative'
    Check ((Get-FactoryVerificationPowerShell -OperatingSystem64 $true -Process64 $true -WindowsDirectory $Scratch) -like '*\System32\WindowsPowerShell\v1.0\powershell.exe') '64-bit parent must launch System32'
    $refused32=$false;try{Get-FactoryVerificationPowerShell -OperatingSystem64 $false | Out-Null}catch{$refused32=$true}
    Check $refused32 '32-bit OS must not run a 32-bit verifier'
    Initialize-FactoryVerificationProcess
    $detect=Join-Path $Scratch 'detect.ps1';[IO.File]::WriteAllText($detect,"Write-Output ('x'*100000); exit 0")
    $resolveShell=${function:Get-FactoryVerificationPowerShell}
    function Get-FactoryVerificationPowerShell {throw '64-bit Windows PowerShell is unavailable'}
    Check ((Invoke-FactoryInstallVerification $detect) -eq 'skipped') 'Unavailable 64-bit host became a negative result'
    ${function:Get-FactoryVerificationPowerShell}=$resolveShell
    $script:messages.Clear()
    Check ((Invoke-FactoryInstallVerification $detect) -eq 'detected') 'Actual verification did not detect'
    $logs=@($script:messages | Where-Object {$_ -like 'FACTORY_VERIFY x*'})
    Check ($logs.Count -eq 1 -and [Text.Encoding]::UTF8.GetByteCount($logs[0].Substring(15)) -le 4096) 'Output exceeds 4KB'
    [IO.File]::WriteAllText($detect,'$b=[byte[]](@(255)*5000); [Console]::OpenStandardOutput().Write($b,0,$b.Length); exit 0')
    $script:messages.Clear()
    Check ((Invoke-FactoryInstallVerification $detect) -eq 'detected') 'Invalid UTF-8 output changed verification result'
    Check ([Text.Encoding]::UTF8.GetByteCount($script:messages[0].Substring(15)) -le 4096) 'Decoded output exceeds 4KB'
    $attemptFile=Join-Path $Scratch 'attempts.txt'
    [IO.File]::WriteAllText($detect,('Add-Content -LiteralPath '+(Quote-PS $attemptFile)+" -Value attempt; exit 1"))
    Check ((Invoke-FactoryInstallVerification $detect -RetrySeconds @(0,1,2,3)) -eq 'negative') 'Actual negative was skipped'
    Check (@(Get-Content $attemptFile).Count -eq 4) 'Verification did not retry four times'
    Check ((Invoke-FactoryInstallVerification $detect -PowerShellPath (Join-Path $Scratch 'missing.exe')) -eq 'skipped') 'Unstartable child was negative'
    Check ((Invoke-FactoryInstallVerification (Join-Path $Scratch 'missing.ps1')) -eq 'skipped') 'Missing detection was negative'
    # A descendant holding inherited pipes must also die when the job times out.
    $pidFile=Join-Path $Scratch 'child.pid'
    [IO.File]::WriteAllText($detect,('$p=Start-Process -FilePath powershell.exe -ArgumentList @(''-NoProfile'',''-NonInteractive'',''-Command'',''Start-Sleep 60'') -PassThru -WindowStyle Hidden; Set-Content -LiteralPath '+(Quote-PS $pidFile)+' -Value $p.Id; Start-Sleep 60'))
    Check ((Invoke-FactoryInstallVerification $detect -BudgetSeconds 20) -eq 'skipped') 'Timeout became negative'
    Check (Test-Path $pidFile) 'Timeout fixture did not start its descendant'
    $childPid=[int](Get-Content $pidFile)
    # Windows ends the processes of a closed job a moment later. A survivor would sleep for 60 seconds.
    $until=[DateTime]::UtcNow.AddSeconds(10)
    while((Get-Process -Id $childPid -ErrorAction SilentlyContinue) -and [DateTime]::UtcNow -lt $until){Start-Sleep -Milliseconds 100}
    Check (-not (Get-Process -Id $childPid -ErrorAction SilentlyContinue)) 'Timed out descendant survived job closure'
    Check (@($script:messages | Where-Object {$_ -match 'verification-skipped'}).Count -ge 3) 'Skipped reason missing'
    @{checks=$checks;valid=$true} | ConvertTo-Json -Compress
}finally{$base.DeleteSubKeyTree($script:FactoryUpdateRegistryRootForTests,$false);$base.Dispose()}
