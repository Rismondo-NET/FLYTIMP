param([string]$Root,[string]$Output,[string]$DiscoveryHelper='',[string]$PolicyHelper='',[string]$LoggingHelper='')
. (Join-Path $Root 'test/running-app-flow-fixture.ps1') -Root $Root -Output $Output -DiscoveryHelper $DiscoveryHelper -PolicyHelper $PolicyHelper -DefinitionsOnly
if(-not $LoggingHelper){$LoggingHelper=Join-Path $Root 'powershell/InstallerLogging.ps1'}
. $LoggingHelper
Set-StrictMode -Version 1
function Get-FactoryInstallerNow {$script:now}
function Get-FactoryRunningServices {$script:services}
function Get-FactoryRunningCandidates {$script:snapshots++;$script:candidates}
function Initialize {
    Reset
    $script:services=@()
}
Initialize
$image=$script:candidates[0].ExecutablePath
$script:services=@([pscustomobject]@{PathName=('"'+$image+'" --service');ProcessId=$script:candidates[0].ProcessId})
$script:candidates[0].SessionId=0;$script:candidates[0].OwnerSid='S-1-5-18'
Run
Assert ($script:installerInvoked -and $script:welcome.Count -eq 0) 'REVIEW_SERVICE_BLOCKED_DEFAULT_GATE'
$script:candidates+=@([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=$image;ProcessId=87655;ParentProcessId=0;SessionId=55;OwnerSid=$script:users[0].SID})
Run
Assert (-not $script:installerInvoked -and $script:code -eq 1602) 'REVIEW_SAME_IMAGE_USER_IGNORED'
Assert ($script:FactoryRunningDiscovery.eligibleIds.ContainsKey(87655)) 'REVIEW_SAME_IMAGE_USER_IGNORED'
$script:policy.processes=@(@{name=[IO.Path]::GetFileNameWithoutExtension($image)})
$script:explicitName=$script:policy.processes[0].name;$script:explicitRunning=$true
$script:candidates=@($script:candidates[0])
Run
Assert (-not $script:installerInvoked -and $script:code -eq 1602) 'REVIEW_EXPLICIT_SERVICE_IGNORED'

# Learning does not consult the service exemption. An exact log path can still
# establish guarded evidence, but a registered service alone never pre-gates it.
Initialize
$image=$script:candidates[0].ExecutablePath
$script:services=@([pscustomobject]@{PathName=$image;ProcessId=$script:candidates[0].ProcessId})
$script:FactoryInstallerFailurePolicy=@{markerId=$script:policy.discovery.markerId;context='system';learnedGateEnabled=$true;signatures=(Get-FactoryInstallerFailureSignatures $Root)}
$log=Join-Path $Output 'service.log'
[IO.File]::WriteAllText($log,('The file '+$image+' is being held in use by the following process: Name: Fixture, Id: 87654'+"`r`nAction ended 00:00:00: InstallFiles. Return value 3.`r`nMainEngineThread is returning 1603"))
$match=Find-FactoryInstallerFailure $log msi $script:FactoryInstallerFailurePolicy.signatures 1603
Assert ($match.executables.Count -eq 1 -and $match.executables[0].name -ceq $product.binaryFileName) 'REVIEW_SERVICE_NATIVE_LEARNING_MISSED'
$script:saved=$null
function Set-FactoryRunningRecord {param($MarkerId,$Roots,$FirstConflictUtc,$Executables,$FreshExecutables) $script:saved=@{roots=@($Roots);executables=@($Executables)}}
Save-FactoryInstallerConflict $script:FactoryInstallerFailurePolicy $match
Assert ($script:saved.executables -contains $product.binaryFileName) 'REVIEW_SERVICE_NATIVE_LEARNING_MISSED'
$script:record=[pscustomobject]$script:saved
Invoke-FactoryLearnedConflictGate
$script:services=@();$script:FactoryInstallerFailurePolicy.learnedGateEnabled=$false
try{Invoke-FactoryLearnedConflictGate}catch{throw 'REVIEW_OFF_LEARNED_GATE_BLOCKED'}
Assert ($script:code -eq 0) 'REVIEW_OFF_LEARNED_GATE_BLOCKED'
$script:FactoryInstallerFailurePolicy.learnedGateEnabled=$true
try{Invoke-FactoryLearnedConflictGate;throw 'REVIEW_ENABLED_LEARNED_GATE_IGNORED'}catch{Assert ($_.Exception.Message -eq 'FIXTURE_EXIT_1602') 'REVIEW_ENABLED_LEARNED_GATE_IGNORED'}

Initialize
$outside=Join-Path $Output 'outside\application'
$nested=Join-Path $outside 'bin'
$script:record=[pscustomobject]@{roots=@($outside,$nested);executables=@($product.binaryFileName)}
function Get-FactoryRunningRegistrations {param($Policy,$Watch) [pscustomobject]@{installLocation=$folder}}
$discovered=Get-FactoryRunningDiscovery $script:policy
Assert ($discovered.roots -contains $outside -and $discovered.roots -contains $nested -and $discovered.roots -contains $folder) 'REVIEW_LEARNED_ROOT_OVERWRITTEN'
Assert ($script:saved.roots -contains $outside -and $script:saved.roots -contains $nested) 'REVIEW_LEARNED_ROOT_OVERWRITTEN'
$script:FactoryRunningRecordPolicy=$script:policy
$script:session | Add-Member DeploymentType 'Install'
Complete-FactoryRunningRecord
Assert ($script:saved.roots -contains $outside -and $script:saved.roots -contains $nested -and $script:saved.roots -contains $folder) 'REVIEW_COMPLETION_LEARNED_ROOT_OVERWRITTEN'

foreach($kind in @('owned','other-session','service','unattended')){
    Initialize
    $script:policy | Add-Member closeAfterDeferrals $true
    $script:rule.timeoutAction='close'
    if($kind -eq 'other-session'){$script:candidates[0].SessionId=99}
    if($kind -eq 'service'){
        $script:explicitName=[IO.Path]::GetFileNameWithoutExtension($script:candidates[0].ExecutablePath)
        $script:policy.processes=@(@{name=$script:explicitName});$script:explicitRunning=$true
        $script:candidates[0].SessionId=0;$script:candidates[0].OwnerSid='S-1-5-18'
    }
    if($kind -eq 'unattended'){$script:silent=$true}
    Run
    if($kind -eq 'owned'){
        Assert ($script:welcome.Count -eq 1 -and $script:welcome[0].CloseProcessesCountdown -eq 600 -and -not $script:welcome[0].ForceCloseProcessesCountdown) 'REVIEW_PLATFORM_CLOSE_BEFORE_DEFERRALS'
    }else{Assert ($script:welcome.Count -eq 0 -and $script:code -eq 1602) 'REVIEW_PLATFORM_CLOSED_FOREIGN_INSTANCE'}
}
@{valid=$true;scenarios=12} | ConvertTo-Json -Compress
