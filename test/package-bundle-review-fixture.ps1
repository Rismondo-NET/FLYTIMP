param([string]$Workspace,[string]$Scratch,[string]$Case)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){
    Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force
}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
. (Join-Path $Workspace 'powershell/PackageUpdate.ps1')
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression

$name='Fixture.Bundle'
$publisher='CN=Bundle Fixture'
$publisherId=Get-FactoryMsixPublisherId $publisher
$family=$name+'_'+$publisherId
$sid1='S-1-5-21-1-2-3-1001'
$sid2='S-1-5-21-1-2-3-1002'
$state=@{registrations=@();provisioned=@();actions=@();auth=@()}
$adtSession=@{DirFiles=$Scratch;AppName=$name;AppVersion='3.2.0.0'}
function Assert-Review($Condition,[string]$Message){if(-not $Condition){throw $Message}}
function Assert-ReviewError([scriptblock]$Command,[string]$Message){
    try{& $Command | Out-Null}catch{if($_.Exception.Message -match $Message){return};throw}
    throw "Expected error matching $Message"
}
function New-FixtureRegistration([string]$Version,[string]$Architecture,[string]$ResourceId='',[string[]]$Users=@(),[string]$FullName=''){
    if(-not $FullName){$FullName=$name,$Version,$Architecture,$ResourceId,$publisherId -join '_'}
    [pscustomobject]@{
        Name=$name;PackageFullName=$FullName;Publisher=$publisher;PackageFamilyName=$family
        IsBundle=$ResourceId -eq '~';IsResourcePackage=$ResourceId -notin @('','~')
        Version=$Version;Architecture=$Architecture;ResourceId=$ResourceId
        PackageUserInformation=@($Users | ForEach-Object {[pscustomobject]@{UserSecurityId=$_;InstallState='Installed'}})
    }
}
function New-FixtureProvisioned($Registration){
    [pscustomobject]@{DisplayName=$name;PackageName=$Registration.PackageFullName;Version=$Registration.Version}
}
function Get-AppxPackage {
    param([switch]$AllUsers,$Name,[string[]]$PackageTypeFilter=@('Main','Framework'),$ErrorAction)
    $state.registrations | Where-Object {
        if($_.IsBundle){$PackageTypeFilter -contains 'Bundle'}
        elseif($_.IsResourcePackage){$PackageTypeFilter -contains 'Resource'}
        else{$PackageTypeFilter -contains 'Main'}
    }
}
function Get-AppxProvisionedPackage {param([switch]$Online,$ErrorAction) $state.provisioned}
function Add-AppxPackage {param($Path,$ErrorAction) $state.actions+='install'}
function Add-AppxProvisionedPackage {param([switch]$Online,$PackagePath,[switch]$SkipLicense,$ErrorAction) $state.actions+='install'}
function Remove-AppxPackage {param([switch]$AllUsers,$User,$Package,$ErrorAction)
    $state.actions+=if($AllUsers){"all:$Package"}elseif($User){'user:'+ $User+':'+$Package}else{"self:$Package"}
}
function Remove-AppxProvisionedPackage {param([switch]$Online,[switch]$AllUsers,$PackageName,$ErrorAction)
    $state.actions+="provisioned:$PackageName"
}
function Start-FactoryPreviousVersionRemoval {$state.actions+='mark'}
function Invoke-FixtureRule([string]$Generated,[string]$Kind){
    $path=Join-Path $Scratch ($Kind+'.ps1')
    [IO.File]::WriteAllText($path,$Generated)
    & $path
}
function New-FixtureIdentity([string]$Context,[bool]$Bundle){
    @{
        name=$name;publisher=$publisher;publisherId=$publisherId;context=$Context
        architecture='x86';version=if($Bundle){'5.0.0.0'}else{'3.2.0.0'}
        isBundle=$Bundle;innerVersion='3.2.0.0';bundleArchitectures=@('x86','x64');dependencyPaths=@()
    }
}
function New-FixtureZip([string]$File,$Entries){
    $path=Join-Path $Scratch $File
    $zip=[IO.Compression.ZipFile]::Open($path,[IO.Compression.ZipArchiveMode]::Create)
    try{
        foreach($key in $Entries.Keys){
            $entry=$zip.CreateEntry($key)
            [byte[]]$bytes=if($Entries[$key] -is [string]){[Text.Encoding]::UTF8.GetBytes($Entries[$key])}else{$Entries[$key]}
            $stream=$entry.Open()
            try{$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}
        }
    }finally{$zip.Dispose()}
    $path
}
function New-FixtureBundle([string]$File,[string]$Architecture,[switch]$Defaults,[switch]$InnerDefault){
    $innerArch=if($InnerDefault){''}else{" ProcessorArchitecture='$Architecture'"}
    $inner=New-FixtureZip 'inner.msix' @{'AppxManifest.xml'="<Package><Identity Name='$name' Publisher='$publisher' Version='3.2.0.0' $innerArch/><Properties><Logo>logo.png</Logo></Properties></Package>"}
    $resource=New-FixtureZip 'resource.msix' @{'logo.scale-200.png'=[byte[]](9,8,7)}
    $arch=if($Defaults){''}else{" Architecture='$Architecture'"}
    $resourceType=if($Defaults){''}else{" Type='resource'"}
    New-FixtureZip $File @{
        'AppxMetadata/AppxBundleManifest.xml'="<Bundle><Identity Name='$name' Publisher='$publisher' Version='5.0.0.0'/><Packages><Package Type='application'$arch FileName='inner.msix'/><Package$resourceType FileName='resource.msix'/></Packages></Bundle>"
        'inner.msix'=[IO.File]::ReadAllBytes($inner)
        'resource.msix'=[IO.File]::ReadAllBytes($resource)
    }
}
$recipe=@{name=$name;publisher=$publisher;architecture='x86';detectionMode='automatic';uninstallMode='automatic';uninstallScript='';updateResilience='on';upgradeBehaviorOverride=''}
$release=@{version='3.2.0.0';upgradeBehavior='uninstallPrevious'}
switch($Case){
    'publication' {
        function Test-FactoryPublishedScripts($Build){}
        function Connect-FactoryGraph($Credentials){}
        function New-IntuneWin32AppDetectionRuleScript {param($ScriptFile,$EnforceSignatureCheck,$RunAs32Bit) @{}}
        function New-IntuneWin32AppRequirementRule {param($Architecture,$MinimumSupportedWindowsRelease) @{allowedArchitectures=$Architecture;applicableArchitectures=$Architecture;minimumSupportedWindowsRelease=$MinimumSupportedWindowsRelease}}
        function Get-IntuneWin32App {param($ID,$DisplayName) if($ID){@{id=$ID;installExperience=@{runAsAccount='system'}}}}
        function Add-IntuneWin32App {
            param($RequirementRule,$AdditionalRequirementRule,$ErrorAction)
            $state.auth+=@{rule=$RequirementRule.allowedArchitectures;hasScript=[bool]$AdditionalRequirementRule}
            @{id='fixture-intune'}
        }
        $file=Join-Path $Scratch 'app.intunewin'
        [IO.File]::WriteAllText($file,'fixture')
        $build=@{
            packagePath=$file;packageSha256=(Get-FileHash $file).Hash;iconPath=$file;detectionPath=$file
            requirementPath=$file;requirementSha256='';codeSigning=@{enabled=$false};updatesSupported=$true
            settings=@{minimumWindowsRelease='W10_22H2'};release=@{version='3.2.0.0';architecture='x86'}
            architectureEvidence=@{applicationArchitecture='x86';targetArchitectures=@('x86')}
            recipe=@{name=$name;publisher=$publisher;architecture='x86';runningApp=@{enabled=$false};installerPolicy=$null}
            installationPlan=@{context='system'};toolkitVersion='4.1.8';installCommand='install';uninstallCommand='uninstall'
        }
        foreach($updatesOnly in @($false,$true)){
            $job=@{build=$build;updatesOnly=$updatesOnly;displayName='';requirements=$null;companyPortal=$null;publicationKey=[guid]::NewGuid().ToString();credentials=@{}}
            $null=Publish-FactoryBuild $job
            Assert-Review ($state.auth[-1].rule -eq 'x86' -and $state.auth[-1].hasScript -eq $updatesOnly) 'New publication used the wrong x86 architecture or update-only rule'
            $patch=New-FactoryPackageUpdatePatch $job
            Assert-Review ($patch.allowedArchitectures -eq 'x86' -and $patch.ContainsKey('requirementRules') -eq $updatesOnly) 'Content update lost the x86-only architecture requirement'
        }
    }

    'lifecycle' {
        foreach($context in @('system','user')){
            $fixtureRecipe=$recipe.Clone()
            $fixtureRecipe.installContext=$context
            $bundle=New-FixtureIdentity $context $true
            $main=New-FixtureRegistration '3.1.0.0' x86
            $old=New-FixtureRegistration '4.0.0.0' neutral '~'
            $equal=New-FixtureRegistration '5.0.0.0' neutral '~'
            $newer=New-FixtureRegistration '6.0.0.0' neutral '~'
            $plan=Get-FactoryMsixCommands $bundle 'Installer.msixbundle'
            $guard=New-FactorySourceUpgradeGuard $fixtureRecipe $release $null $bundle -InstallerName 'Installer.msixbundle' -MarkerId '0ed0041f-cde9-4c26-8874-ae7479f74c6c'
            $state.registrations=@($main,$newer)
            $state.provisioned=@(New-FixtureProvisioned $main)
            if($context -eq 'system'){
                Assert-Review (-not (Invoke-FixtureRule $plan.rules.detection detect)) 'A registration decided machine detection'
                Assert-Review ((Invoke-FixtureRule $plan.rules.requirement require) -eq 'False') 'A standalone package decided machine eligibility'
                $state.provisioned+=@(New-FixtureProvisioned $old)
            }else{
                Assert-Review ((Invoke-FixtureRule $plan.rules.detection detect) -eq 'Installed') 'The current-user bundle was not detected'
                $state.registrations=@($main,$old)
            }
            Assert-Review ((Invoke-FixtureRule $plan.rules.requirement require) -eq 'True') "An older bundle was ineligible in $context"
            $state.actions=@()
            & ([scriptblock]::Create($guard))
            Assert-Review ($state.actions -contains 'mark') "Older bundle removal was skipped in $context"
            Assert-Review (-not ($state.actions -like ('*'+$main.PackageFullName))) "Standalone removal was attempted in $context"
            if($context -eq 'system'){Assert-Review ($state.actions -contains ('provisioned:'+$old.PackageFullName)) 'The older bundle was not deprovisioned'}
            $state.registrations=@($main,$old,$equal,$newer)
            $state.provisioned=@($main,$old,$equal,$newer | ForEach-Object {New-FixtureProvisioned $_})
            $state.actions=@()
            Assert-ReviewError {& ([scriptblock]::Create($guard))} 'newer than this installer'
            Assert-Review (-not $state.actions.Count) "A downgrade attempted removal in $context"
            & ([scriptblock]::Create($plan.uninstall))
            $prefix=if($context -eq 'system'){'all'}else{'self'}
            Assert-Review ($state.actions -contains ($prefix+':'+$old.PackageFullName)) "The older bundle was not unregistered in $context"
            Assert-Review ($state.actions -contains ($prefix+':'+$equal.PackageFullName)) "The target bundle was not unregistered in $context"
            foreach($ignored in @($main,$newer)){Assert-Review (-not ($state.actions -like ('*'+$ignored.PackageFullName))) "Unexpected removal in $context"}
        }
    }
    'unknown' {
        foreach($context in @('system','user')){
            $target=New-FixtureIdentity $context $true
            $known=New-FixtureRegistration '5.0.0.0' x86 '~' @($sid1)
            $unparsed=New-FixtureRegistration '3.1.0.0' x86 '~' @($sid1) ($name+'_unrecognized_'+$publisherId)
            $state.registrations=@($known,$unparsed)
            $state.provisioned=@(@($known,$unparsed)|ForEach-Object {New-FixtureProvisioned $_})
            $plan=Get-FactoryMsixCommands $target 'Installer.msixbundle' -UninstallComparison lt
            $state.actions=@()
            Assert-ReviewError {& ([scriptblock]::Create($plan.install))} ([regex]::Escape($unparsed.PackageFullName))
            Assert-ReviewError {& ([scriptblock]::Create($plan.uninstall))} ([regex]::Escape($unparsed.PackageFullName))
            Assert-Review (-not $state.actions.Count) "An unknown identity allowed writes in $context"
Assert-Review ((Invoke-FixtureRule $plan.rules.requirement require) -eq 'True') "An unknown identity made the update inapplicable in $context"
            $stderr=[IO.StringWriter]::new()
            $originalError=[Console]::Error
            try{
                [Console]::SetError($stderr)
                $detected=Invoke-FixtureRule $plan.rules.detection detect
                $detectionExit=$LASTEXITCODE
            }finally{[Console]::SetError($originalError)}
            Assert-Review (-not $detected -and $detectionExit -eq 1) "An unknown identity was detected in $context"
            Assert-Review ($stderr.ToString().Contains($unparsed.PackageFullName)) "The detector did not report the unknown identity in $context"
            $resource=New-FixtureRegistration '99.0.0.0' x86 'scale-200' @($sid1)
            $state.registrations=@($known,$resource)
            $state.provisioned=@(@($known,$resource)|ForEach-Object {New-FixtureProvisioned $_})
            Assert-Review ((Invoke-FixtureRule $plan.rules.detection detect) -eq 'Installed') "Bundle detection depended on a provisioned architecture suffix in $context"
        }
        $target=New-FixtureIdentity system $true
        $state.registrations=@($known)
        $state.provisioned=@((New-FixtureProvisioned $known),[pscustomobject]@{
            DisplayName=$name;PackageName='unparseable';PackageFamilyName=$family
        })
        $state.actions=@()
        $plan=Get-FactoryMsixCommands $target 'Installer.msixbundle'
        Assert-ReviewError {& ([scriptblock]::Create($plan.install))} 'unparseable'
        Assert-ReviewError {& ([scriptblock]::Create($plan.uninstall))} 'unparseable'
        Assert-Review (-not $state.actions.Count) 'A malformed known family allowed writes'
        Assert-Review (-not (Invoke-FixtureRule $plan.rules.detection detect)) 'A malformed known family was detected'
    }
'record-evidence' {
        function Get-AppxPackage {param($Name,[switch]$AllUsers,$PackageTypeFilter,$ErrorAction) $state.registrations}
        $bundleName=$name+'_5.0.0.0_neutral_~_'+$publisherId
        $mainName=$name+'_5.0.0.0_x64__'+$publisherId
        foreach($context in @('system','user')){
            $target=New-FixtureIdentity $context $true
            $plan=Get-FactoryMsixCommands $target 'Installer.msixbundle'
            $field=if($context -eq 'system'){'PackageName'}else{'PackageFullName'}
            $cases=@(
                [pscustomobject]@{PackageFamilyName=$family},
                [pscustomobject]@{PackageFamilyName=$family;$field=$bundleName;IsBundle=$false},
                [pscustomobject]@{PackageFamilyName=$family;$field=$bundleName;PackageTypeFilter='Main'}
            )
            if($context -eq 'user'){$cases+=@([pscustomobject]@{PackageFamilyName=$family;$field=$mainName})}
            foreach($record in $cases){
                $state.provisioned=@($record);$state.registrations=@($record);$state.actions=@()
                $observed=if($record.PSObject.Properties[$field]){$record.$field}else{$family}
                Assert-Review ((Invoke-FixtureRule $plan.rules.requirement require) -eq 'True') "Inconsistent Appx evidence made the update inapplicable for $observed"
                $stderr=[IO.StringWriter]::new();$originalError=[Console]::Error
                try{
                    [Console]::SetError($stderr)
                    $detected=Invoke-FixtureRule $plan.rules.detection detect
                    $detectionExit=$LASTEXITCODE
                }finally{[Console]::SetError($originalError)}
                Assert-Review (-not $detected -and $detectionExit -eq 1 -and $stderr.ToString().Contains($observed)) "Detection hid the inconsistent identity $observed"
                Assert-ReviewError {& ([scriptblock]::Create($plan.install))} ([regex]::Escape($observed))
                Assert-Review (-not $state.actions.Count) "Inconsistent evidence allowed a write for $observed"
            }
        }
    }
    'marker' {
        $msix=New-FixtureIdentity user $true
        $parsed=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Workspace 'powershell/Factory.Core.ps1'),[ref]$null,[ref]$null)
        $assignment=$parsed.Find({param($node) $node -is [Management.Automation.Language.ForEachStatementAst] -and $node.Condition.Extent.Text -like '*AppVendor=*AppVersion=*'},$true)
        Assert-Review ([bool]$assignment) 'Could not locate the PSADT metadata template assignment'
        $recipe.architecture='x86'
        $script=@("    AppVendor = ''","    AppName = ''","    AppVersion = ''","    AppArch = ''") -join [Environment]::NewLine
        . ([scriptblock]::Create($assignment.Extent.Text))
        $adtSession.AppVersion=([regex]::Match($script,"(?m)AppVersion = '([^']+)'")).Groups[1].Value
        . (Join-Path $Workspace 'powershell/UpdateResilience.ps1')
        $script:FactoryUpdateResilience=@{markerId='0ed0041f-cde9-4c26-8874-ae7479f74c6c';context='user'}
        function Get-ADTSession {$adtSession}
        function Set-FactoryUpdateMarker {
            param($MarkerId,$Context,$RegistryRoot,$AppName,$TargetVersion,$State,$Phase,$ExitCode,[switch]$PreviousRemovalPending)
            if($PreviousRemovalPending){$script:reviewMarkerVersion=$TargetVersion}
            @{attempts=0}
        }
        Start-FactoryPreviousVersionRemoval
        Assert-Review ($script:reviewMarkerVersion -eq '3.2.0.0') 'PSADT recovery did not retain the release marker version'
        function Confirm-FactoryPreviousRemovalAfterRestart {param($MarkerId,$Context,[version[]]$InstalledVersions) $state.auth+=@($InstalledVersions)}
        $recipe.installContext='user'
        $recipe.requirementScript=''
        $recipe.failedUpdateDays=7
        $drop=New-FactoryDetectionRules $recipe $release $null $msix -MarkerId '0ed0041f-cde9-4c26-8874-ae7479f74c6c' -VerifyPreviousRemoval
        foreach($version in @('4.0.0.0','5.0.0.0')){
            $state.registrations=@(New-FixtureRegistration $version neutral '~')
            $state.auth=@()
            $null=Invoke-FixtureRule $drop.detection detect
            if($version -eq '4.0.0.0'){Assert-Review (-not $state.auth.Count) 'A bundle below the detection target confirmed removal'}
            else{Assert-Review ($state.auth -contains [version]'3.2.0.0') 'The target bundle did not confirm the release marker'}
        }
    }
    'defaults' {
        $bundle=New-FixtureBundle 'fixture.msixbundle' neutral -Defaults -InnerDefault
        $identity=Read-FactoryMsix $bundle -Architecture x64
        Assert-Review ($identity.architecture -eq 'neutral') 'Missing Architecture did not default to neutral'
        $output=Join-Path $Scratch 'output.png'
        Export-FactoryMsixIcon $bundle $identity $output
        Assert-Review (([IO.File]::ReadAllBytes($output) -join ',') -eq '9,8,7') 'Missing Type did not default to resource'
    }
    'icon' {
        $zipPath=New-FixtureZip 'understated.msix' @{'logo.png'=(New-Object byte[] (1MB+1))}
        $bytes=[IO.File]::ReadAllBytes($zipPath)
        for($i=0;$i -lt $bytes.Length-24;$i++){
            if([BitConverter]::ToUInt32($bytes,$i) -eq 0x02014b50){
                [Array]::Copy([BitConverter]::GetBytes([int]512),0,$bytes,$i+24,4)
                break
            }
        }
        [IO.File]::WriteAllBytes($zipPath,$bytes)
        $zip=[IO.Compression.ZipFile]::OpenRead($zipPath)
        $output=Join-Path $Scratch 'output.png'
        try{
            Assert-Review ($zip.Entries[0].Length -eq 512) 'The ZIP understated-size fixture was not changed'
            Assert-ReviewError {Export-FactoryMsixArchiveIcon $zip 'logo.png' $output} 'exceeds 1 MB'
            Assert-Review (-not [IO.File]::Exists($output)) 'Failed extraction left a partial PNG'
        }finally{$zip.Dispose()}
    }
    'arm64' {
        $target=New-FixtureIdentity system $true
        $target.bundleArchitectures=@('x86','arm64')
        Assert-Review (-not (Test-FactoryMsixBundle32BitOnly $target x86)) 'An arm64 application incorrectly narrowed the x86 rule'
        $target.bundleArchitectures+=@('x64')
        Assert-Review (Test-FactoryMsixBundle32BitOnly $target x86) 'An x64 application did not narrow the x86 rule'
    }
'evergreen' {
        function Import-FactoryModule {param($Name,$Version)}
        function Get-EvergreenApp {param($Name,$ErrorAction)
            @(
                [pscustomobject]@{Version='2.0';Architecture='x64';URI='https://example.test/opaque';Type='msixbundle';Hash='';SHA256=''},
                [pscustomobject]@{Version='1.0';Architecture='x64';URI='https://example.test/app.appxbundle';Hash='';SHA256=''}
            )
        }
        $profile=@{source='evergreen';evergreenName='Fixture';architecture='x64';filters=[pscustomobject]@{packageFormat='bundle'};patch=$false;archiveInstaller=''}
        foreach($variants in @(@((Get-FactoryVariants 'Fixture').items),@((Get-FactoryRelease $profile).candidates))){
            Assert-Review ($variants.Count -eq 2) 'The provider lost a bundle candidate'
            Assert-Review (($variants.type -join ',') -eq 'msix,appx') 'The provider did not normalize Evergreen bundle types'
            Assert-Review (($variants.packageFormat -join ',') -eq 'bundle,bundle') 'The provider lost the format of a bundle with no meaningful URI extension or Type'
        }
    }


    'build-format' {
        $path=New-FixtureBundle 'fixture.msixbundle' x86
        $msix=Read-FactoryMsix $path -Architecture x86
        $scriptAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Workspace 'powershell/Factory.Core.ps1'),[ref]$null,[ref]$null)
        $block=$scriptAst.Find({param($node)
            $node -is [Management.Automation.Language.IfStatementAst] -and
            $node.Clauses[0].Item1.Extent.Text -eq '$installerType -in @(''msix'',''appx'')' -and
            $node.Extent.Text.Contains('$expectedVersion=try{Convert-FactoryVersion')
        },$true)
        Assert-Review ([bool]$block) 'Could not locate build-time MSIX/APPX checks'
        $check=@($block.Clauses[0].Item2.Statements | Where-Object {
            $_.Extent.Text.StartsWith('$format=') -or $_.Extent.Text.StartsWith('$expectedFormat=') -or
            $_.Extent.Text.StartsWith('if($expectedFormat -and')
        } | ForEach-Object {$_.Extent.Text}) -join [Environment]::NewLine
        $check=[scriptblock]::Create($check)
        $recipe.filters=@{packageFormat=$null}
        $release.packageFormat='unknown'
        $release.expectedPackageFormat='standalone'
        try{& $check;throw 'The bound standalone build accepted a bundle'}catch{
            Assert-Review ($_.Exception.Data['FactoryCode'] -eq 'PACKAGE_FORMAT_CHANGED') $_.Exception.Message
        }
        $release.expectedPackageFormat=$null
        . $check
        Assert-Review ($format -eq 'bundle') 'An unbound unknown address did not establish the inspected format'
    }
    'empty-filter' {
        function Import-FactoryModule {param($Name,$Version)}
        function Get-EvergreenApp {param($Name,$ErrorAction)
            @(
                [pscustomobject]@{Version='2.0';Architecture='x64';URI='https://example.test/empty.msi';Type='msi';Hash='';SHA256=''},
                [pscustomobject]@{Version='1.0';Architecture='x64';URI='https://example.test/nonempty.msi';Type='msi';Channel='Stable';Hash='';SHA256=''}
            )
        }
        $profile=@{source='evergreen';evergreenName='Fixture';architecture='x64';filters=[pscustomobject]@{Channel=''};patch=$false;archiveInstaller=''}
        $observed=@((Get-FactoryRelease $profile).candidates)
        Assert-Review ($observed.Count -eq 1 -and $observed[0].version -eq '2.0') 'An omitted property did not match the empty filter'
    }
    'cleanup' {
        $env:TEMP=$Scratch
        $env:TMP=$Scratch
        $stale=Join-Path $Scratch ('flytimp-version-'+[guid]::NewGuid().ToString('N'))
        $fresh=Join-Path $Scratch ('flytimp-version-'+[guid]::NewGuid().ToString('N'))
        $other=Join-Path $Scratch 'other-version-directory'
        foreach($directory in @($stale,$fresh,$other)){
            [void][IO.Directory]::CreateDirectory($directory)
            [IO.File]::WriteAllText((Join-Path $directory 'temporary.tmp'),'fixture')
        }
        foreach($directory in @($stale,$other)){[IO.Directory]::SetLastWriteTimeUtc($directory,[DateTime]::UtcNow.AddHours(-2))}
        $null=& (Join-Path $Workspace 'powershell/Read-InstallerVersion.ps1') -Path (Join-Path $Scratch 'missing.msix')
        Assert-Review (-not [IO.Directory]::Exists($stale)) 'Stale installer-version scratch was not removed'
        Assert-Review ([IO.Directory]::Exists($fresh) -and [IO.Directory]::Exists($other)) 'Scratch cleanup removed a fresh or unrelated folder'
    }
    'audit' {$null=New-FixtureBundle 'fixture.msixbundle' x86}
    default {throw "Unknown fixture case $Case"}
}
'REVIEW_CASE_PASSED'
