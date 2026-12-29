param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
function Test-DeviceRules($Rules,[string]$Mock,[string]$Detected,[string]$Eligible){
    foreach($kind in @('detection','requirement')){
        $path=Join-Path $Scratch ($kind+'.ps1')
        [IO.File]::WriteAllText($path,$Mock+$Rules[$kind])
        $output=(& $path) -join ''
        $expected=if($kind -eq 'detection'){$Detected}else{$Eligible}
        $status=if($kind -eq 'detection' -and -not $Detected){1}else{0}
        Assert ($LASTEXITCODE -eq $status -and $output -ceq $expected) ("$kind expected '$expected', got '$output'")
    }
}
foreach($pair in @(@('128.0.1esr','128.0.1.0'),@('v1.2.3','1.2.3.0'),@('24.09 (x64)','24.9.0.0'),@('2.45.2.windows.1','2.45.2.0'),@('1.0.0-rc.5','1.0.0.0'))){
    Assert ((Convert-FactoryNumericVersion $pair[0]).ToString() -eq $pair[1]) ('Build version '+$pair[0])
}
$user=New-FactoryVersionRules 'throw "registry error"' '2.0' -Context user
$userPath=Join-Path $Scratch 'user-error.ps1'
[IO.File]::WriteAllText($userPath,$user.requirement.Replace('function Test-FactoryUserIdentity {','function Test-FactoryIntendedUser {').Replace('if (-not (Test-FactoryUserIdentity -Sid ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))) {','if ($false) {'))
$userResult=& $userPath
Assert ($LASTEXITCODE -eq 0 -and $userResult -ceq 'False') 'User requirement query failure must return False with exit code zero'

$recipe=@{name='Fixture';publisher='Fixture';uninstallMode='automatic';installArgs='/saved';installArgsMode='source';detectionRegistryKey='SOFTWARE\Fixture'}
foreach($engine in @('exe','inno','nullsoft','burn','msi','wix','zip/exe','zip/msi')){
    $type=if($engine -in @('msi','wix','zip/msi')){'msi'}else{'exe'}
    foreach($major in @(1,2)){
        $argsFromSource=if($type -eq 'msi'){'FEATURE='+$major}else{'/silent /revision='+$major}
        $release=@{installerType=$engine;version=("$major.0");installArgs=$argsFromSource}
        $argsForCommand=Get-FactoryInstallArguments $recipe $release $type
        $command=if($type -eq 'msi'){New-FactoryMsiInstallCommand 'Installer.msi' ('ALLUSERS=1 '+$argsForCommand) @() @()}
            else{New-FactoryExeInstallCommand 'Installer.exe' $argsForCommand}
        Assert ($command.Contains($argsFromSource) -and -not $command.Contains('/saved')) "Generated $engine command did not use release $major arguments"
        $rules=New-FactoryDetectionRules $recipe $release $null $null
        Test-DeviceRules $rules ('function Test-Path {$true}; function Get-ItemProperty {@{DisplayVersion='+(Quote-PS ("v$major.0.windows.1"))+'}};'+[Environment]::NewLine) 'Installed' 'False'
        Test-DeviceRules $rules ('function Test-Path {$true}; function Get-ItemProperty {@{DisplayVersion='+(Quote-PS ("$($major-1).0 vendor"))+'}};'+[Environment]::NewLine) '' 'True'
        Test-DeviceRules $rules ('function Test-Path {$true}; function Get-ItemProperty {@{DisplayVersion=''unparseable''}};'+[Environment]::NewLine) '' 'False'
    }
}
foreach($type in @('msix','appx')){
    foreach($major in @(1,2)){
        $identity=@{name='Fixture.App';publisher='CN=Fixture';publisherId='fixture';architecture='x64';version="$major.0.0.0";context='system'}
        $plan=Get-FactoryMsixCommands $identity ('Installer.'+$type)
        Assert ($plan.install.Contains('Installer.'+$type)) "Generated $type command omitted its media"
        $mock='function Get-AppxProvisionedPackage {@{DisplayName=''Fixture.App'';PackageName=''Fixture.App_'+$identity.version+'_x64__fixture'';Version='+(Quote-PS $identity.version)+'}};'+[Environment]::NewLine
        Test-DeviceRules $plan.rules $mock 'Installed' 'False'
    }
}
$codes=Get-FactorySourceReturnCodes @{} @{
    installerSuccessCodes=@(42,4294967295L)
    expectedReturnCodes=@(
        @{InstallerReturnCode=51;ReturnResponse='installInProgress'},
        @{InstallerReturnCode=52;ReturnResponse='rebootRequiredToFinish'},
        @{InstallerReturnCode=53;ReturnResponse='rebootInitiated'}
    )
}
Assert ($codes[42].exitCode -eq 0 -and $codes[-1].exitCode -eq 0 -and $codes[51].exitCode -eq 1618 -and $codes[52].exitCode -eq 3010 -and $codes[53].exitCode -eq 1641) 'WinGet exit code mapping'
$script:FactorySourceCodes=ConvertTo-FactorySourceCodeObject $codes
$script:FactorySourceCodes=ConvertFrom-Json (ConvertTo-Json $script:FactorySourceCodes -Depth 5 -Compress)
$script:fixtureCode=52
function Get-ADTSession {
    $session=[pscustomobject]@{AppSuccessExitCodes=@(0);AppRebootExitCodes=@(3010,1641)}
    $session | Add-Member ScriptMethod GetExitCode { $script:fixtureCode }
    $session | Add-Member ScriptMethod SetExitCode { param($Code) $script:fixtureCode=$Code }
    $session
}
$parameters=Get-FactorySourceProcessParameters
Assert ($parameters.SuccessExitCodes -contains 42 -and $parameters.RebootExitCodes -contains 52 -and $parameters.PassThru) 'PSADT install command parameters omitted source codes'
Set-FactorySourceInstallerOutcome @{ExitCode=52}
Assert ($script:fixtureCode -eq 3010) 'Source reboot code did not reach the PSADT session as 3010'
$appxCommand=Set-FactoryAppxReturnCodes "throw [Runtime.InteropServices.ExternalException]::new('restart',53)" $codes
& ([scriptblock]::Create($appxCommand))
Assert ($script:fixtureCode -eq 1641) 'APPX source code was not mapped from its native exception'
$denied=$false
try{Assert-FactoryReleaseReadiness $recipe @{version='2.0';upgradeBehavior='deny'} 'fixture'}catch{$denied=$_.Exception.Data['FactoryCode'] -eq 'SOURCE_UPGRADE_DENIED'}
Assert $denied 'Denied upgrades are blocked at build readiness'
Assert (-not (New-FactorySourceUpgradeGuard $recipe @{version='2.0';upgradeBehavior='deny'} $null -MarkerId 'fixture')) 'Denied upgrade generated a device-side guard'
$replace=New-FactorySourceUpgradeGuard $recipe @{version='2.0';upgradeBehavior='uninstallPrevious'} $null -MarkerId 'fixture'
Assert ($replace.Contains('Get-FactoryAutomaticUninstall')) 'Source uninstallPrevious did not generate a removal'
$replaceMsix=New-FactorySourceUpgradeGuard $recipe @{version='2.0';upgradeBehavior='uninstallPrevious'} $null $identity -MarkerId 'fixture'
$appxFixture=@{
    provisioned=@(
        @{DisplayName='Fixture.App';PackageName='Fixture.App_1.0.0.0_x64__fixture';Version='1.0.0.0'},
        @{DisplayName='Fixture.App';PackageName='Fixture.App_2.0.0.0_x64__fixture';Version='2.0.0.0'}
    )
    writes=@()
}
function Get-AppxPackage {}
function Get-AppxProvisionedPackage {$appxFixture.provisioned}
function Remove-AppxPackage {throw 'Expected only a provisioned package removal'}
function Remove-AppxProvisionedPackage {
    param([switch]$Online,[switch]$AllUsers,$PackageName,$ErrorAction)
    Assert ($Online -and $AllUsers) 'MSIX source removal lost its SYSTEM scope'
    $appxFixture.writes+=$PackageName
}
function Start-FactoryPreviousVersionRemoval {$appxFixture.writes+='marker'}
& ([scriptblock]::Create($replaceMsix))
Assert (($appxFixture.writes -join ',') -ceq 'marker,Fixture.App_1.0.0.0_x64__fixture') 'Source uninstallPrevious must remove only older APPX/MSIX packages'
function Test-Path {$true}
function Get-ItemProperty {@{DisplayVersion='1.0'}}

Remove-Item Function:\Test-Path,Function:\Get-ItemProperty

foreach($version in @('1.2.3-20241101','1.2.3-20241201','v2.0.0-rc.5')){
    $rejected=$false
    try{Assert-FactoryReleaseReadiness @{} @{version=$version} 'fixture'}catch{$rejected=$_.Exception.Message -match 'needs custom detection'}
    Assert $rejected "Lossy release version $version was accepted"
    Assert-FactoryReleaseReadiness @{detectionMode='custom'} @{version=$version} 'fixture'
}
$cert=@{Subject='CN=Fixture, CN=Fixture, O=Vendor, O=Vendor'}
Assert (Test-FactorySignerIdentity $cert 'CN=fixture, O=vendor') 'Duplicate RDNs should collapse to exact sets'
$cert.Subject='CN=Fixture, CN=Other, O=Vendor'
Assert (-not (Test-FactorySignerIdentity $cert 'CN=Fixture, O=Vendor')) 'An unmatched CN must not be accepted'
Assert (Test-FactorySignerIdentity $cert 'CN=Other, O=Vendor, CN=Fixture') 'All distinct reviewed CNs should match in any order'

$registryRoot='SOFTWARE\FixtureUpdater-'+[guid]::NewGuid().ToString('N')
$registry=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64)
$testUpdaterBody=${function:Invoke-FactoryUpdaterRegistry}.ToString().
    Replace('RegistryHive]::LocalMachine','RegistryHive]::CurrentUser').
    Replace('SOFTWARE\FLYTIMP\UpdaterPolicy\',$registryRoot+'\Records\')
$runUpdater=[scriptblock]::Create('param($Configuration,[switch]$Remove) & {'+$testUpdaterBody+'} $Configuration -Remove:$Remove')
$configuration=@{id='fixture';version='1';actions=@(
    @{key='HKLM\'+$registryRoot+'\Target';kind='DWord';value=1;name='Created'},
    @{key='HKLM\'+$registryRoot+'\Target';kind='DWord';value=1;name='Existing'},
    @{key='HKLM\'+$registryRoot+'\Target';kind='DWord';value=1;name='Changed'},
    @{key='HKLM\'+$registryRoot+'\Target';kind='DWord';value=1;name='External'}
)}
$target=$registry.CreateSubKey($registryRoot+'\Target')
try{
    $target.SetValue('Existing',1);$target.SetValue('Changed',0)
    & $runUpdater $configuration
    Assert ($target.GetValue('Created') -eq 1 -and $target.GetValue('Changed') -eq 1) 'Updater registry writes were not applied'
    $next=$configuration.Clone();$next.version='2'
    & $runUpdater $next
    $target.SetValue('External',3)
    & $runUpdater $configuration -Remove
    Assert ($target.GetValue('Created') -eq 1) 'An earlier package removed policy owned by a newer package'
    $otherPolicy=$next.Clone();$otherPolicy.actions=@($configuration.actions[0].Clone());$otherPolicy.actions[0].value=2
    & $runUpdater $otherPolicy -Remove
    Assert ($target.GetValue('Created') -eq 1) 'A different policy in a package of the same release removed the recorded value'
    & $runUpdater $next -Remove
    Assert ($null -eq $target.GetValue('Created')) 'Package-created value remains after removal'
    Assert ($target.GetValue('Existing') -eq 1) 'A value already present at install was removed'
    Assert ($target.GetValue('Changed') -eq 0) 'A pre-existing value written by the package was not restored'
    Assert ($target.GetValue('External') -eq 3) 'An outside change was erased'
}finally{$target.Dispose();$registry.DeleteSubKeyTree($registryRoot,$false);$registry.Dispose()}

. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
. (Join-Path $Workspace 'powershell/RunningAppRollback.ps1')
$script:FactoryInstallerFailurePolicy=@{markerId='11111111-1111-1111-1111-111111111111';context='system';discovery=@{discovery=@{identities=@(@{name='Fixture'})}}}
function Get-FactoryRunningRootGuard {@{}}
function Get-FactoryRunningRecord {}
function Get-FactoryRunningRegistrations {}
$script:runtimeDiscovery=@{complete=$true;signal='none';names=@();roots=@()}
function Get-FactoryRunningDiscovery {$script:runtimeDiscovery}
Assert (Get-FactoryRollbackPreFacts).complete 'A confirmed fresh install has complete pre-install facts'
$script:runtimeDiscovery.complete=$false
Assert (-not (Get-FactoryRollbackPreFacts).complete) 'Incomplete discovery must remain uncertain'
$script:runtimeDiscovery=@{complete=$true;signal='identity';names=@('fixture');roots=@($Scratch)}
function ConvertTo-FactoryRunningRoot([string]$Path){$Path}
function Test-FactoryRollbackRoot {$true}
function Get-FactoryRollbackFileFacts {@{executables=@();count=1;complete=$true}}
$facts=Get-FactoryRollbackPreFacts
Assert ($facts.complete -and $facts.roots -contains $Scratch) 'A verified running identity did not establish facts without a learned root'
function Find-FactoryInstallerFailure {@{executables=@()}}
function Save-FactoryInstallerConflict {}
function Write-FactoryInstallerWait {}
function Close-ADTSession($ExitCode){$script:fixtureCode=$ExitCode}
function Write-ADTLogEntry {}
$failure=@{FullyQualifiedErrorId='ProcessExitCodeError';TargetObject=@{ExitCode=5}}
Complete-FactoryNativeInstallerFailure $failure '' 'inno' 'Install' (Test-FactoryRollbackDamage $facts) $null
Assert ($script:fixtureCode -eq 1602) 'Intact installation should wait after a recognized in-use exit'
$facts.complete=$false
Complete-FactoryNativeInstallerFailure $failure '' 'inno' 'Install' (Test-FactoryRollbackDamage $facts) $null
$first='{11111111-1111-1111-1111-111111111111}'
$second='{22222222-2222-2222-2222-222222222222}'
foreach($offset in @(0,1)){
    $patch=@{targets=@(
        @{productCode=$first;targetVersion="$($offset+1).0";updatedVersion="$($offset+2).0";validate=$true;comparison='Equal';filter='MajorMinorUpdate'},
        @{productCode=$second;targetVersion="$($offset+3).0";updatedVersion="$($offset+4).0";validate=$true;comparison='Equal';filter='MajorMinorUpdate'}
    )}
    $recipe=@{architecture='unknown';installArgsMode='source'}
    $release=@{installArgs=('PATCHOPTION='+$offset)}
    $command=New-FactoryMspInstallCommand 'Installer.msp' (Get-FactoryInstallArguments $recipe $release 'msp')
    Assert ($command.Contains($release.installArgs)) 'MSP command ignored the selected patch arguments'
    $rules=New-FactoryPatchRules $recipe $patch
    foreach($kind in @('detection','requirement')){
        $rules[$kind]=$rules[$kind].Replace('New-Object -ComObject WindowsInstaller.Installer','$fixtureInstaller; function Test-FactoryPatchSequence { $true }').Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','[void]0')
    }
    function Test-InstalledPatch($Products,[string]$Detection,[string]$Requirement){
        $mock='
$fixtureProducts=(ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject $Products -Compress))+')
$fixtureInstaller=[pscustomobject]@{}
$fixtureInstaller | Add-Member ScriptMethod ProductState { param($Code) if($fixtureProducts.$Code){5}else{-1} }
$fixtureInstaller | Add-Member ScriptMethod ProductInfo {
    param($Code,$Name)
    $version=$fixtureProducts.$Code
    if(-not $version){throw ''Product absent''}
    switch($Name){''AssignmentType'' {''1''} ''VersionString'' {$version}}
}
'
        Test-DeviceRules $rules $mock $Detection $Requirement
    }
    Test-InstalledPatch @{$first=$patch.targets[0].targetVersion} '' 'True'
    Test-InstalledPatch @{$first=$patch.targets[0].updatedVersion} 'Installed' 'False'
    Test-InstalledPatch @{$first="$($offset+1).2"} '' 'False'
    Test-InstalledPatch @{$second=$patch.targets[1].targetVersion} '' 'True'
    Test-InstalledPatch @{$second=$patch.targets[1].updatedVersion} 'Installed' 'False'
    Test-InstalledPatch @{$first=$patch.targets[0].updatedVersion;$second=$patch.targets[1].targetVersion} '' 'True'
}
'SOURCE_AWARE_PACKAGES_PASSED'
