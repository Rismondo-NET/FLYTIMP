param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')

function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
function Write-ADTLogEntry {}
function Get-ADTConfig {@{Toolkit=@{LogPath=$Scratch};MSI=@{LogPath=$Scratch}}}
function Test-ADTCallerIsAdmin {$true}
function Get-ADTSession {$adtSession}
function Start-ADTProcess {$script:ran++}
function Start-ADTMsiProcess {$script:ran++}
function Start-ADTMspProcess {$script:ran++}
function Add-AppxProvisionedPackage {$script:ran++}
function Add-AppxPackage {$script:ran++}
function Get-AppxProvisionedPackage {}
function Get-AppxPackage {}
function Get-FixtureMsiInstaller {
    $installer=[pscustomobject]@{}
    $installer | Add-Member ScriptMethod RelatedProducts {param($Code) @()}
    $installer | Add-Member ScriptMethod ProductInfo {param($Code,$Property) throw 'Fixture product absent'}
    $installer | Add-Member ScriptMethod ProductsEx {param($Code,$Sid,$Context) @()}
    $installer
}
function Install-ADTDeployment([string]$InstallPath){
    Set-StrictMode -Version 1
    $adtSession=@{DirSupportFiles=(Join-Path $Scratch 'SupportFiles');DirFiles=$Scratch;InstallName='Fixture'}
    . ([scriptblock]::Create($InstallPath))
}

$argsForEngine=@{inno='/LOG="fixture.log"';burn='-log "fixture.log"';nullsoft='/S';unknown='/quiet'}
foreach($engine in $argsForEngine.Keys){
    $script:ran=0
    $command=New-FactoryExeInstallCommand 'inert.exe' $argsForEngine[$engine]
    Install-ADTDeployment (Set-FactoryInstallerLogging $command $engine Install $Scratch)
    Assert ($script:ran -eq 1) "Native engine $engine did not reach its installer"
}
$command=New-FactoryMsiInstallCommand 'inert.msi' 'ALLUSERS=1' @() @()
$script:ran=0
Install-ADTDeployment (Set-FactoryInstallerLogging $command msi Install $Scratch)
Assert ($script:ran -eq 1) 'The MSI logger did not reach the installer'
$sourceMsi=Get-FactoryInstallArguments @{installArgsMode='source'} @{source='winget';installArgs='/passive FEATURE=1';msiCustomInstallArgs='FEATURE=1'} 'msi'
Assert ($sourceMsi -ceq 'FEATURE=1') 'MSI source mode forwarded a source UI switch'

$release=@{version='2.0';upgradeBehavior='uninstallPrevious'}
$id='3f2504e0-4f89-41d3-9a0c-0305e82c3301'
$removalModes=@(
    @{uninstallMode='automatic';name='Fixture';publisher='Fixture';architecture='x64'},
    @{uninstallMode='executable';uninstallFile='C:\Fixture\remove.exe';uninstallArgs='/quiet'},
    @{uninstallMode='registry';uninstallRegistryKey='SOFTWARE\Fixture'},
    @{uninstallMode='registry';uninstallRegistryKey='SOFTWARE\Fixture';installContext='user'}
)
foreach($recipe in $removalModes){
    $recipe.detectionRegistryKey='SOFTWARE\Fixture'
    [void](Assert-FactoryReleaseReadiness $recipe $release $id)
    $guard=New-FactorySourceUpgradeGuard $recipe $release $null -MarkerId $id
    Assert ($guard.Contains('Start-FactoryPreviousVersionRemoval')) ('Missing removal command: '+$recipe.uninstallMode)
}
foreach($blockedRecipe in @(
    @{uninstallMode='installer';uninstallArgs='/remove /quiet';reason='targets the installed copy'},
    @{uninstallMode='executable';uninstallFile='C:\Fixture\remove.exe';uninstallScript='throw "custom script ran"';reason='custom uninstall script'}
)){
    $blockedRecipe.detectionRegistryKey='SOFTWARE\Fixture'
    foreach($stage in @('readiness','guard')){
        $blocked=$false
        try{
            if($stage -eq 'readiness'){Assert-FactoryReleaseReadiness $blockedRecipe $release $id}
            else{New-FactorySourceUpgradeGuard $blockedRecipe $release $null -MarkerId $id}
        }catch{$blocked=$_.Exception.Message -match $blockedRecipe.reason}
        Assert $blocked ('Unsafe removal passed '+$stage+': '+$blockedRecipe.reason)
    }
}
$blocked=$false
try{New-FactorySourceUpgradeGuard @{uninstallMode='executable';detectionRegistryKey='SOFTWARE\Fixture'} $release $null -MarkerId $id}catch{$blocked=$_.Exception.Data['FactoryCode'] -eq 'PREVIOUS_REMOVAL_UNAVAILABLE'}
Assert $blocked 'An unresolved removal did not block readiness'
foreach($noRecovery in @(@{markerId='';recipe=@{}},@{markerId=$id;recipe=@{updateResilience='off'}})){
    Assert ((Assert-FactoryReleaseReadiness $noRecovery.recipe $release $noRecovery.markerId) -match 'manifest.+update recovery') 'Missing fallback readiness note for manifest uninstallPrevious'
    Assert (-not (New-FactorySourceUpgradeGuard $noRecovery.recipe $release $null -MarkerId $noRecovery.markerId)) 'Manifest uninstallPrevious emitted a guard without recovery'
    $noRecovery.recipe.upgradeBehaviorOverride='uninstallPrevious';$blocked=$false
    try{Assert-FactoryReleaseReadiness $noRecovery.recipe $release $noRecovery.markerId}catch{$blocked=$_.Exception.Data['FactoryCode'] -eq 'PREVIOUS_REMOVAL_REQUIRES_RECOVERY'}
    Assert $blocked 'An explicit uninstallPrevious without recovery passed readiness'
}
$productCode='{22222222-2222-2222-2222-222222222222}'
$modes=@(
    @{name='file-machine';recipe=@{architecture='x64';detectionPath=$Scratch;detectionFile='missing-tool.exe'}},
    @{name='file-user';recipe=@{architecture='x64';installContext='user';detectionPath='%LocalAppData%\' + [IO.Path]::GetFileName($Scratch);detectionFile='missing-tool.exe'}},
    @{name='registry';recipe=@{detectionRegistryKey=('SOFTWARE\'+[IO.Path]::GetFileName($Scratch))}},
    @{name='registry-user';recipe=@{installContext='user';detectionRegistryKey=('SOFTWARE\'+[IO.Path]::GetFileName($Scratch))}},
    @{name='registration';recipe=@{architecture='x64';name='Fixture';publisher='Fixture'}},
    @{name='registration-user';recipe=@{architecture='x64';installContext='user';name='Fixture';publisher='Fixture'}},
    @{name='msi-native';recipe=@{architecture='x64'};msi=@{ProductCode=$productCode}},
    @{name='msi-native-user';recipe=@{architecture='x64';installContext='user'};msi=@{ProductCode=$productCode}}
)
foreach($mode in $modes){
    $mode.recipe.uninstallMode='executable';$mode.recipe.uninstallFile='C:\Fixture\remove.exe';$mode.recipe.uninstallArgs='/remove /quiet'
    $guard=New-FactorySourceUpgradeGuard $mode.recipe $release $mode.msi -InstallerName 'inert.exe' -MarkerId $id
    $guard=$guard.Replace('New-Object -ComObject WindowsInstaller.Installer','Get-FixtureMsiInstaller')
    $guard=$guard.Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','[void]0').Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Installer)','[void]0')
    if($mode.name -like 'registration*'){
        $guard=$guard.Replace('$versions = @()',('function Get-FactoryInstalledEntries {}'+[Environment]::NewLine+'$versions = @()'))
    }
    $script:ran=0
    if($mode.msi){$command=Set-FactoryInstallerLogging (New-FactoryMsiInstallCommand 'inert.msi' 'ALLUSERS=1' @() @()) msi Install $Scratch -BeforeInstall $guard}
    else{$command=Set-FactoryInstallerLogging (New-FactoryExeInstallCommand 'inert.exe' '/quiet') unknown Install $Scratch -BeforeInstall $guard}
    Install-ADTDeployment $command
    Assert ($script:ran -eq 1) ("Upgrade guard shape "+$mode.name+" did not reach the installer")
}
Assert (-not (New-FactorySourceUpgradeGuard @{detectionMode='custom'} $release $null)) 'Custom detection received an automatic removal guard'

$script:ran=0
Install-ADTDeployment (New-FactoryMspInstallCommand 'inert.msp' 'PATCHOPTION=1')
Assert ($script:ran -eq 1) 'The MSP command did not reach the installer'
foreach($extension in @('msix','appx')){
    foreach($context in @('system','user')){
        $identity=@{name='Fixture.Package';publisher='CN=Fixture';publisherId='fixture';architecture='x64';version='2.0';context=$context;dependencyPaths=@()}
        $guard=New-FactorySourceUpgradeGuard @{installContext=$context} $release $null $identity -MarkerId $id
        $script:ran=0
        Install-ADTDeployment ($guard+(Get-FactoryMsixCommands $identity ('inert.'+$extension)).install)
        Assert ($script:ran -eq 1) ("The $context $extension path did not reach the installer")
    }
}

$script:FactoryUpdateRegistryRootForTests='SOFTWARE\FixtureRemoval-'+[IO.Path]::GetFileName($Scratch)
$script:FactoryUpdateResilience=@{markerId=$id;context='user';returnCodes=@(@{returnCode=0;type='success'},@{returnCode=1618;type='retry'},@{returnCode=3010;type='softReboot'},@{returnCode=1641;type='hardReboot'})}
$script:clock=[DateTime]::Parse('2026-11-27T12:00:00Z').ToUniversalTime()
function Get-FactoryUpdateNow {$script:clock}
function Get-ADTConfig {@{UI=@{DefaultExitCode=60000;DeferExitCode=60012}}}
function Invoke-FactoryInstallVerification {'detected'}
$session=[pscustomobject]@{DeploymentType='Install';AppName='Fixture';AppVersion='2.0';DirSupportFiles=$Scratch;Code=1618}
$session | Add-Member ScriptMethod GetExitCode { $this.Code }
function Get-ADTSession {$session}
$markers=@{MarkerId=$id;Context='user';RegistryRoot=$script:FactoryUpdateRegistryRootForTests}
function Test-FixtureRepairEligible([string]$Target='2.0'){
    $rule=(New-FactoryVersionRules '$versions = @()' $Target -MarkerId $id).requirement
    $rule=$rule.Replace('RegistryHive]::LocalMachine','RegistryHive]::CurrentUser').
        Replace('SOFTWARE\FLYTIMP\UpdateHealth\',$script:FactoryUpdateRegistryRootForTests+'\').
        Replace('[DateTime]::UtcNow',('[DateTime]::Parse('+(Quote-PS $script:clock.ToString('o'))+').ToUniversalTime()'))
    $file=Join-Path $Scratch 'repair-eligibility.ps1'
    [IO.File]::WriteAllText($file,$rule)
    (& $file) -ceq 'True'
}
function Test-FixtureDetected([string]$Target,[string]$Observed,[string]$Context='user',[string]$ProfileId='profile-a'){
    $query='$versions=@('+(Quote-PS $Observed)+')'
    $detection=& {
        function Get-FactoryVersionQuery {$query}
        $detectorRecipe=@{id=$ProfileId;installContext=$Context}
        if($ProfileId){$detectorRecipe.requirementScript="Write-Output 'False'"}
        (New-FactoryDetectionRules $detectorRecipe @{version=$Target} $null $null -MarkerId $id -VerifyPreviousRemoval).detection
    }
    $detection=$detection.Replace('SOFTWARE\FLYTIMP\UpdateHealth',$script:FactoryUpdateRegistryRootForTests).
        Replace('RegistryHive]::LocalMachine','RegistryHive]::CurrentUser').
        Replace('[DateTime]::UtcNow',('[DateTime]::Parse('+(Quote-PS $script:clock.ToString('o'))+').ToUniversalTime()'))
    Assert ($detection -notmatch 'Get-WinEvent|Get-CimInstance|Get-WmiObject') 'Generated detector still queries event logs or WMI'
    $confirm='Confirm-FactoryPreviousRemovalAfterRestart '+(Quote-PS $id)
    $detection=$detection.Replace($confirm,('function Get-FactorySystemUptimeMilliseconds { '+$script:uptimeMilliseconds+' }'+[Environment]::NewLine+$confirm))
    $file=Join-Path $Scratch 'post-restart-detection.ps1'
    [IO.File]::WriteAllText($file,$detection)
    (& $file) -ceq 'Installed'
}
function Remove-FixtureBootSentinel {
    $base=Open-FactoryUpdateMarkerBase user
    try{
        $marker=$base.OpenSubKey($markers.RegistryRoot+'\'+$id,$true)
        Assert ($null -ne $marker) 'The removal marker does not exist'
        try{
            Assert ($marker.GetSubKeyNames() -contains 'RemovalBoot') 'The removal has no volatile boot sentinel'
            $marker.DeleteSubKey('RemovalBoot')
        }finally{$marker.Dispose()}
    }finally{$base.Dispose()}
}
try{
    Set-StrictMode -Version 1
    $customRecipe=@{id='profile-a';installContext='user';uninstallMode='registry';uninstallRegistryKey='SOFTWARE\Fixture';detectionRegistryKey='SOFTWARE\Fixture'}
    $customRecipe.requirementScript='Write-Output ([IO.File]::Exists('+(Quote-PS (Join-Path $Scratch 'fixture-present'))+').ToString()); exit 0'
    [void](Assert-FactoryReleaseReadiness $customRecipe $release $id)
    $customRemoval=New-FactorySourceUpgradeGuard $customRecipe $release $null -MarkerId $id
    Assert ($customRemoval) 'The custom requirement fixture did not enable previous-version removal'
    $requirement=(New-FactoryDetectionRules $customRecipe $release $null $null -MarkerId $id -VerifyPreviousRemoval).requirement
    $requirement=$requirement.Replace('SOFTWARE\FLYTIMP\UpdateHealth',$script:FactoryUpdateRegistryRootForTests)
    $customRequirementFile=Join-Path $Scratch 'custom-repair-eligibility.ps1'
    [IO.File]::WriteAllText($customRequirementFile,$requirement)
    [IO.File]::WriteAllText((Join-Path $Scratch 'fixture-present'),'')
    Assert ((& $customRequirementFile) -ceq 'True') 'The composed requirement rejected the present installation'
    Remove-Item -LiteralPath (Join-Path $Scratch 'fixture-present')
    Assert ((& $customRequirementFile) -ceq 'False') 'The composed requirement offered a fresh install'
    [void](Set-FactoryUpdateMarker @markers -AppName 'Fixture' -TargetVersion '2.0' -State failed -Phase install -ExitCode 1603)
    Assert ((& $customRequirementFile) -ceq 'False') 'An ordinary failure bypassed a custom requirement'
    $otherProfile=$customRecipe.Clone();$otherProfile.id='profile-b'
    $otherScript=(New-FactoryDetectionRules $otherProfile $release $null $null -MarkerId $id -VerifyPreviousRemoval).requirement
    $otherFile=Join-Path $Scratch 'other-profile-requirement.ps1'
    [IO.File]::WriteAllText($otherFile,$otherScript.Replace('SOFTWARE\FLYTIMP\UpdateHealth',$script:FactoryUpdateRegistryRootForTests))
    [void](Set-FactoryUpdateMarker @markers -AppName 'Fixture' -TargetVersion '2.0' -State failed -Phase install -ExitCode 1603 -PreviousRemovalPending)
    Assert ((& $customRequirementFile) -ceq 'False') 'A marker without an originating profile bypassed a custom requirement'
    function Add-ADTModuleCallback {}
    $probeSource=Join-Path $Scratch 'profile-package'
    $adtSession=@{DirSupportFiles=(Join-Path $probeSource 'SupportFiles')}
    $upgrade=$customRemoval
    $probeEntry=Set-FactoryUpdateResilience '## MARK: Invocation' $customRecipe $id user $probeSource
    & ([scriptblock]::Create($probeEntry))
    Assert ($script:FactoryUpdateResilience.profileId -ceq $customRecipe.id) 'The generated package lost its originating profile'
    Start-FactoryPreviousVersionRemoval
    Assert ((& $otherFile) -ceq 'False') 'A different profile with the same marker ID bypassed its custom requirement'
    Assert ((& $customRequirementFile) -ceq 'True') 'A custom requirement stranded the device after the package removed the app'
    $upgrade=''
    $inPlaceSource=Join-Path $Scratch 'profile-package-in-place'
    $adtSession=@{DirSupportFiles=(Join-Path $inPlaceSource 'SupportFiles')}
    & ([scriptblock]::Create((Set-FactoryUpdateResilience '## MARK: Invocation' $customRecipe $id user $inPlaceSource)))
    $inPlaceRequirement=(New-FactoryDetectionRules $customRecipe @{version='2.1'} $null $null -MarkerId $id).requirement
    [IO.File]::WriteAllText($customRequirementFile,$inPlaceRequirement.Replace('SOFTWARE\FLYTIMP\UpdateHealth',$script:FactoryUpdateRegistryRootForTests))
    Assert ((& $customRequirementFile) -ceq 'True') 'The in-place successor stranded its own pending removal'
    $session.Code=0;$session.AppVersion='2.1'
    Complete-FactoryUpdateResilience
    $inPlaceMarker=Get-FactoryUpdateMarker @markers
    Assert ($inPlaceMarker.State -eq 'ok' -and -not $inPlaceMarker.ContainsKey('PreviousRemovalPending')) 'The verified in-place successor did not settle its marker'
    $session.AppVersion='2.0'
    [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
    $wrongOwners=@()
    foreach($context in @('user','system')){
        Start-FactoryPreviousVersionRemoval
        $session.Code=3010
        Complete-FactoryUpdateResilience
        $script:clock=$script:clock.AddMinutes(5)
        Remove-FixtureBootSentinel
        $script:uptimeMilliseconds=1000
        foreach($other in @('profile-b','')){
            Assert (Test-FixtureDetected '2.0' '2.0' $context $other) "The other package did not detect the $context installation"
            $afterOther=Get-FactoryUpdateMarker @markers
            if(-not $afterOther.ContainsKey('PreviousRemovalPending')){$wrongOwners+=@("$context/$other")}
        }
        if($afterOther.ContainsKey('PreviousRemovalPending')){
            Assert (Test-FixtureDetected '2.0' '2.0' $context 'profile-a') "Profile A did not detect the $context installation"
            Assert (-not (Get-FactoryUpdateMarker @markers).ContainsKey('PreviousRemovalPending')) "The owning profile did not settle the $context marker"
        }
        [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
    }
    Assert (-not $wrongOwners.Count) ('Detection settled another profile marker in: '+($wrongOwners -join ', '))
    $wrongWriters=@()
    # Keep both callback contexts in this fixture's isolated CurrentUser registry.
    $runtimeRegistryBase=${function:Open-FactoryUpdateMarkerBase}
    function Open-FactoryUpdateMarkerBase([string]$Context){& $runtimeRegistryBase 'user'}
    foreach($context in @('user','system')){
        $script:FactoryUpdateResilience.context=$context
        foreach($other in @('profile-b','')){
            foreach($action in @('Install','Uninstall','StartRemoval')){
                $session.AppVersion='2.0';$session.DeploymentType='Install';$session.Code=0
                $script:FactoryUpdateResilience.profileId='profile-a'
                Start-FactoryPreviousVersionRemoval
                $before=Get-FactoryUpdateMarker @markers
                $script:FactoryUpdateResilience.profileId=$other
                if($action -eq 'StartRemoval'){
                    try{Start-FactoryPreviousVersionRemoval}catch{}
                }else{
                    $session.DeploymentType=$action
                    Complete-FactoryUpdateResilience
                }
                $after=Get-FactoryUpdateMarker @markers
                if(-not $after -or $after.PreviousRemovalProfileId -cne 'profile-a' -or
                    $after.PreviousRemovalPending -ne 1 -or $after.LastAttemptUtc -cne $before.LastAttemptUtc -or
                    $after.State -cne $before.State){$wrongWriters+=@("$context/${other}/$action")}
                $script:FactoryUpdateResilience.profileId='profile-a'
                [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
            }
        }
    }
    ${function:Open-FactoryUpdateMarkerBase}=$runtimeRegistryBase
    $script:FactoryUpdateResilience.context='user'
    Assert (-not $wrongWriters.Count) ('A different package changed a profile-bound marker: '+($wrongWriters -join ', '))
    $session.DeploymentType='Install'
    $boundConfiguration=$script:FactoryUpdateResilience
    try{
        $script:FactoryUpdateResilience=[pscustomobject]@{markerId=$id;context='user';returnCodes=$boundConfiguration.returnCodes}
        foreach($context in @('user','system')){
            Start-FactoryPreviousVersionRemoval
            $session.Code=3010
            Complete-FactoryUpdateResilience
            $script:clock=$script:clock.AddMinutes(5)
            Remove-FixtureBootSentinel
            $script:uptimeMilliseconds=1000
            Assert (Test-FixtureDetected '2.0' '2.0' $context '') 'An unbound marker changed the detection outcome'
            Assert (-not (Get-FactoryUpdateMarker @markers).ContainsKey('PreviousRemovalPending')) "An unbound $context detector did not settle an unbound marker"
            [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
        }
    }finally{
        $script:FactoryUpdateResilience=$boundConfiguration
        [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
    }
    try{
        function Open-FactoryUpdateMarkerBase([string]$Context){& $runtimeRegistryBase 'user'}
        foreach($context in @('user','system')){
            $script:FactoryUpdateResilience=[pscustomobject]@{markerId=$id;context=$context;returnCodes=$boundConfiguration.returnCodes}
            foreach($action in @('Install','Uninstall')){
                $session.DeploymentType='Install';$session.Code=0
                Start-FactoryPreviousVersionRemoval
                $session.DeploymentType=$action
                Complete-FactoryUpdateResilience
                $state=Get-FactoryUpdateMarker @markers
                if($action -eq 'Install'){
                    Assert ($state.State -eq 'ok' -and -not $state.ContainsKey('PreviousRemovalPending')) "An unbound $context install did not settle the marker"
                }else{Assert (-not $state) "An unbound $context uninstall did not clear the marker"}
                [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
            }
        }
    }finally{
        ${function:Open-FactoryUpdateMarkerBase}=$runtimeRegistryBase
        $script:FactoryUpdateResilience=$boundConfiguration
        $session.DeploymentType='Install'
    }
    foreach($path in @('same-version','new-version','detector')){
        $session.AppVersion='2.0.0.0'
        Start-FactoryPreviousVersionRemoval
        $session.Code=3010
        Complete-FactoryUpdateResilience
        $script:clock=$script:clock.AddMinutes(5)
        Remove-FixtureBootSentinel
        $script:uptimeMilliseconds=1000
        if($path -eq 'detector'){
            Assert (Test-FixtureDetected '1.9' '1.9') 'The older installed version did not satisfy its own detector'
            Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'An installed version older than the removal target cleared the marker'
            Assert (Test-FixtureDetected '2.1' '2.1') 'The replacement was not detected after restart'
        }else{
            $session.AppVersion='1.9.0.0';$session.Code=0
            Complete-FactoryUpdateResilience
            Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'An older successful install cleared the removal marker'
            $session.AppVersion=if($path -eq 'new-version'){'2.1.0.0'}else{'v2.0'}
            Complete-FactoryUpdateResilience
        }
        $verified=Get-FactoryUpdateMarker @markers
        Assert ($verified.State -eq 'ok' -and -not $verified.ContainsKey('PreviousRemovalPending') -and -not $verified.ContainsKey('PendingRestartUtc')) ('A verified replacement after reboot left removal pending: '+$path)
        foreach($wait in @(1602,1618)){
            $session.Code=$wait
            Complete-FactoryUpdateResilience
            $afterWait=Get-FactoryUpdateMarker @markers
            Assert ($afterWait.State -eq 'ok' -and $afterWait.Attempts -eq 0) ('A later wait was recorded as a failure: '+$wait)
        }
        [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
    }
    $session.AppVersion='2.0';$session.Code=1618
    $script:snapshotCount=0;$script:restoreCount=0;$script:oldRemoved=$false;$script:ran=0;$script:nativeFailure=$true
    function Start-ADTProcess {
        param($FilePath,$ArgumentList)
        if($ArgumentList -eq '/remove /quiet'){
            Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'Removal began before the marker write'
            $script:oldRemoved=$true
        }else{
            $script:ran++
            if($script:nativeFailure){throw 'Fixture replacement failed'}
        }
    }
    function New-FixtureInstall([string]$Version,[switch]$InPlace){
        $guard=''
        if(-not $InPlace){
            $guard=New-FactorySourceUpgradeGuard @{detectionRegistryKey='SOFTWARE\Fixture';uninstallMode='executable';uninstallFile='C:\Fixture\remove.exe';uninstallArgs='/remove /quiet'} @{version=$Version;upgradeBehavior='uninstallPrevious'} $null -InstallerName 'inert.exe' -MarkerId $id
            $guard='function Test-Path {$true}; function Get-ItemProperty {@{DisplayVersion=''1.0''}}'+[Environment]::NewLine+$guard
        }
        $install=Set-FactoryInstallerLogging (New-FactoryExeInstallCommand 'inert.exe' '/quiet') unknown Install $Scratch -BeforeInstall $guard
        $entryLine=$install.Split([char]10)[0]
        $install.Replace($entryLine,($entryLine+[Environment]::NewLine+'function Start-FactoryRollbackSnapshot {$script:snapshotCount++; @{path=''fixture'';mutex=$null}}; function Restore-FactoryRollbackSnapshot {$script:restoreCount++; $false}'))
    }
    try{Install-ADTDeployment (New-FixtureInstall '2.0')}catch{if($_.Exception.Message -ne 'Fixture replacement failed'){throw}}
    Assert ($script:oldRemoved -and $script:ran -eq 1) 'The generated removal and replacement command did not run in order'
    Assert ($script:snapshotCount -eq 0 -and $script:restoreCount -eq 0) 'Rollback captured or restored the deliberately removed version'
    try{Install-ADTDeployment (New-FixtureInstall '2.0' -InPlace)}catch{if($_.Exception.Message -ne 'Fixture replacement failed'){throw}}
    Assert ($script:snapshotCount -eq 1 -and $script:restoreCount -eq 1) 'Normal in-place failure no longer restores the snapshot'
    Set-StrictMode -Version 1
    $initial=Get-FactoryUpdateMarker @markers
    Assert ($initial.PreviousRemovalPending -eq 1 -and $initial.Attempts -eq 0) 'Recovery marker was not written before removal'
    Assert (Test-FixtureRepairEligible) 'An absent application with a fresh removal marker was not eligible'
    $script:clock=$script:clock.AddDays(1)
    Complete-FactoryUpdateResilience
    $retry=Get-FactoryUpdateMarker @markers
    Assert ($retry.State -eq 'failed' -and $retry.PreviousRemovalPending -eq 1 -and $retry.Attempts -eq 1 -and $retry.FirstFailureUtc -eq $initial.FirstFailureUtc) '1618 lost removal evidence or reset the repair window'
    $session.Code=1602
    $script:clock=$script:clock.AddDays(8)
    Complete-FactoryUpdateResilience
    $retry=Get-FactoryUpdateMarker @markers
    Assert ($retry.Attempts -eq 2 -and $retry.FirstFailureUtc -eq $initial.FirstFailureUtc) '1602 moved the original repair deadline'
    Assert (Test-FixtureRepairEligible) 'A pending removal lost repair eligibility after seven days'
    $script:oldRemoved=$false;$script:nativeFailure=$false;$script:ran=0
    $session.AppVersion='3.0'
    Install-ADTDeployment (New-FixtureInstall '3.0')
    Assert ($script:oldRemoved -and $script:ran -eq 1) 'An older installed version could not be replaced after the window expired'
    $restarted=Get-FactoryUpdateMarker @markers
    Assert ($restarted.PreviousRemovalPending -eq 1 -and $restarted.FirstFailureUtc -eq $script:clock.ToString('o') -and $restarted.Attempts -eq 0) 'Removal did not open a fresh recovery window'
    $session.Code=0
    Complete-FactoryUpdateResilience
    $repaired=Get-FactoryUpdateMarker @markers
    Assert ($repaired.State -eq 'ok' -and -not $repaired.ContainsKey('PreviousRemovalPending') -and -not $repaired.ContainsKey('FirstFailureUtc')) 'Confirmed reinstall did not clear recovery evidence'
    foreach($code in @(3010,1641)){
        Start-FactoryPreviousVersionRemoval
        $firstRemoval=Get-FactoryUpdateMarker @markers
        $script:clock=$script:clock.AddHours(1)
        Install-ADTDeployment (New-FixtureInstall '3.0')
        $actualRemoval=Get-FactoryUpdateMarker @markers
        Assert ($actualRemoval.FirstFailureUtc -ne $firstRemoval.FirstFailureUtc -and $actualRemoval.FirstFailureUtc -eq $script:clock.ToString('o')) 'A second actual removal reused an active window'
        Remove-FixtureBootSentinel
        $session.Code=$code
        Complete-FactoryUpdateResilience
        $afterRebootCode=Get-FactoryUpdateMarker @markers
        Assert ($afterRebootCode.PreviousRemovalPending -eq 1 -and $afterRebootCode.State -eq 'failed' -and $afterRebootCode.FirstFailureUtc -eq $actualRemoval.FirstFailureUtc) ('Reboot outcome cleared or restarted the marker: '+$code)
        Assert (Test-FixtureRepairEligible '3.0') 'An absent app lost repair eligibility for its replacement while awaiting reboot'
        Assert (-not (Test-FixtureRepairEligible '2.0')) 'An older release became eligible while its replacement was awaiting reboot'
        Assert ($afterRebootCode.PendingRestartUtc -eq $script:clock.ToString('o')) 'The reboot exit did not record the pending time'
        $script:uptimeMilliseconds=1000
        Assert (Test-FixtureDetected '3.0' '3.0') 'An intact app was not detected before restart'
        Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'Detection before restart cleared the marker'
        $session.Code=0
        Complete-FactoryUpdateResilience
        Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'A repeated install in the same boot cleared the marker'
        $script:clock=$script:clock.AddMinutes(5)
        Remove-FixtureBootSentinel
        $script:uptimeMilliseconds=3600000
        Assert (Test-FixtureDetected '3.0' '3.0') 'The app was not detected after HKCU reloaded'
        Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'User hive unload cleared the marker on the same boot'
        $script:uptimeMilliseconds=1000
        Assert (-not (Test-FixtureDetected '3.0' '1.0')) 'An old version passed detection after restart'
        Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'Unverified detection after boot cleared the marker'
        Assert (Test-FixtureDetected '2.0' '2.0') 'An older installed version did not satisfy its own detector'
        Assert ((Get-FactoryUpdateMarker @markers).PreviousRemovalPending -eq 1) 'An older installed version cleared another target marker'
        Assert (Test-FixtureDetected '2.0' '3.0') 'A lower target did not detect a newer installed version'
        $confirmed=Get-FactoryUpdateMarker @markers
        Assert ($confirmed.State -eq 'ok' -and $confirmed.LastSuccessUtc -eq $script:clock.ToString('o') -and -not $confirmed.ContainsKey('PreviousRemovalPending') -and -not $confirmed.ContainsKey('FirstFailureUtc')) 'Post-restart verification did not clear the marker'
    }
    Start-FactoryPreviousVersionRemoval
    $script:clock=$script:clock.AddMinutes(5);$script:uptimeMilliseconds=1000
    Remove-FixtureBootSentinel
    Assert (Test-FixtureDetected '3.0' '3.0') 'Detection failed after an immediate restart'
    Assert ((Get-FactoryUpdateMarker @markers).State -eq 'ok') 'An immediate hard reboot prevented the detector from clearing the write-ahead marker'
    Start-FactoryPreviousVersionRemoval
    $session.DeploymentType='Uninstall'
    Complete-FactoryUpdateResilience
    Assert (-not (Get-FactoryUpdateMarker @markers)) 'A successful uninstall kept a pending removal marker'
    Assert (-not (Test-FixtureRepairEligible)) 'A successful uninstall left the absent product eligible for reinstallation'
    [void](Set-FactoryUpdateMarker @markers -AppName 'Fixture' -TargetVersion '3.0' -State failed -Phase install -ExitCode 1603)
    Assert (Test-FixtureRepairEligible) 'An ordinary failure was not eligible within its repair window'
    $script:clock=$script:clock.AddDays(8)
    Assert (-not (Test-FixtureRepairEligible)) 'An ordinary failure did not expire after seven days'
    [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')

    $session.DeploymentType='Install';$session.AppVersion='3.12.9'
    $script:upgradeLog=@()
    function Write-ADTLogEntry($Message,$Severity){$script:upgradeLog+=@($Message)}
    foreach($missingRemoval in @(
        @{uninstallMode='executable';uninstallFile=(Join-Path $Scratch 'unavailable.exe')},
        @{uninstallMode='registry';uninstallRegistryKey=('SOFTWARE\FixtureMissing-'+[IO.Path]::GetFileName($Scratch))},
        @{uninstallMode='registry';uninstallRegistryKey=('SOFTWARE\FixtureMissing-'+[IO.Path]::GetFileName($Scratch));installContext='user'}
    )){
        $missingRemoval.detectionRegistryKey='SOFTWARE\Fixture'
        $guard=& {
            function Get-FactoryVersionQuery {'$versions=@(''3.12.7'')'}
            New-FactorySourceUpgradeGuard $missingRemoval @{version='3.12.9';upgradeBehavior='uninstallPrevious'} $null -MarkerId $id
        }
        $install=Set-FactoryInstallerLogging (New-FactoryExeInstallCommand 'inert.exe' '/quiet') unknown Install $Scratch -BeforeInstall $guard
        $script:upgradeLog=@();$script:ran=0
        Install-ADTDeployment $install
        Assert ($script:ran -eq 1 -and -not (Get-FactoryUpdateMarker @markers)) 'A missing configured uninstaller blocked upgrade or created a marker'
        Assert (@($script:upgradeLog | Where-Object {$_ -match 'installing in place'}).Count) 'Missing configured removal was not logged'
    }
    $previousRecipe=@{name='Fixture';publisher='Fixture';uninstallMode='automatic';detectionRegistryKey='SOFTWARE\Fixture';uninstallArgs='/remove /quiet'}
    $previousRelease=@{version='3.12.9';upgradeBehavior='uninstallPrevious';appsAndFeaturesEntries=@(@{DisplayName='Fixture 3.12';Publisher='Fixture';ProductCode=$productCode})}
    $mockRegistrations=@'
function Test-FactoryTokenElevated {$false}
function Get-FactoryInstalledEntries { $script:previousEntries }
function Get-FactoryRegisteredVersions { param($Identities,$Architecture,$Entries) $Entries | ForEach-Object {$_.version} }
'@
    foreach($context in @('machine','user')){
        $previousRecipe.installContext=if($context -eq 'user'){'user'}else{'system'}
        $previousGuard=& {
            if($context -eq 'user'){function Get-FactoryVersionQuery {'$versions=@(''3.12.7'')'}}
            New-FactorySourceUpgradeGuard $previousRecipe $previousRelease $null -MarkerId $id
        }
        $previousGuard='function Test-Path {$true}; function Get-ItemProperty {@{DisplayVersion=''3.12.7''}}'+[Environment]::NewLine+$previousGuard
        $previousGuard=$previousGuard.Replace('$factoryPreviousIdentities = ',($mockRegistrations+[Environment]::NewLine+'$factoryPreviousIdentities = '))
        $previousInstall=Set-FactoryInstallerLogging (New-FactoryExeInstallCommand 'inert.exe' '/quiet') unknown Install $Scratch -BeforeInstall $previousGuard
        $entry=@{key=$productCode;name='Fixture 3.12.7 (64-bit)';publisher='Fixture';view='Registry64';version='3.12.7';windowsInstaller=0;quietUninstall='"C:\Fixture\remove.exe"';context=$context}
        foreach($key in @($productCode,'{33333333-3333-3333-3333-333333333333}')){
            $entry.key=$key
            $script:previousEntries=@($entry)
            $script:oldRemoved=$false;$script:ran=0
            Install-ADTDeployment $previousInstall
            Assert ($script:oldRemoved -and $script:ran -eq 1) ('An older patch on the same product line was not removed: '+$key)
            [void](Remove-FactoryUpdateMarker @markers -ProfileId 'profile-a')
        }
        $other=$entry.Clone();$other.key='Ambiguous'
        $unrelated=$entry.Clone();$unrelated.publisher='Some other publisher'
        $sideBySide=$entry.Clone();$sideBySide.name='Fixture 3.11.5 (64-bit)';$sideBySide.version='3.11.5'
        foreach($entries in @(@($entry,$other),@($unrelated),@($sideBySide),@())){
            $script:upgradeLog=@();$script:previousEntries=$entries
            $script:oldRemoved=$false;$script:ran=0
            Install-ADTDeployment $previousInstall
            Assert (-not $script:oldRemoved -and $script:ran -eq 1 -and -not (Get-FactoryUpdateMarker @markers)) 'Uncertain identity or a different product line removed an app or wrote a pending marker'
            Assert (@($script:upgradeLog | Where-Object {$_ -match 'installing in place'}).Count) 'In-place fallback was not logged'
        }
    }
}finally{
    $base=Open-FactoryUpdateMarkerBase user
    try{$base.DeleteSubKeyTree($script:FactoryUpdateRegistryRootForTests,$false)}finally{$base.Dispose()}
}
'STRICT_PACKAGE_INSTALL_PASSED'
