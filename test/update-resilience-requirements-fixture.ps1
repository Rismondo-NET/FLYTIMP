param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell\Factory.Core.ps1')
function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
$id='3f2504e0-4f89-41d3-9a0c-0305e82c3301'
$registryRoot='SOFTWARE\FactoryRequirementsTest-'+[guid]::NewGuid().ToString('N')
$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
$key=$base.CreateSubKey($registryRoot);$key.Dispose()
$cases=@()
function Save-Case([string]$Name,[string]$Script,[string]$Marker,[bool]$Expected,[bool]$Explain=$false,[switch]$Denied){
    $read=$Script.Replace('SOFTWARE\FLYTIMP\UpdateHealth\',$registryRoot+'\').Replace('RegistryHive]::LocalMachine','RegistryHive]::CurrentUser')
    if($Denied){$read=$read.Replace('$factoryMarkerBase = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64)','$factoryMarkerBase = $(throw ''Injected marker read denial'')')}
    $prefix='$fixtureBase=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default); $fixtureRoot='+(Quote-PS $registryRoot)+'; $fixturePath=$fixtureRoot+''\'+$id+'''; $fixtureBase.DeleteSubKeyTree($fixturePath,$false);'+"`r`n"
    $read=$read.Replace('[DateTime]::UtcNow','[DateTime]::Parse(''2026-11-27T12:00:00Z'').ToUniversalTime()')
    if($Marker -ne 'none'){
        $markerId=if($Marker -eq 'other'){'11111111-1111-1111-1111-111111111111'}else{$id.ToUpperInvariant()}
        $state=if($Marker -eq 'ok'){'ok'}else{'failed'}
        $prefix+='$fixtureKey=$fixtureBase.CreateSubKey($fixturePath); try {$fixtureKey.SetValue(''State'','+(Quote-PS $state)+',[Microsoft.Win32.RegistryValueKind]::String); $fixtureKey.SetValue(''RecipeId'','+(Quote-PS $markerId)+',[Microsoft.Win32.RegistryValueKind]::String)} finally {$fixtureKey.Dispose()}'+"`r`n"
        if($Marker -like 'pending-*'){
            $kind=if($Marker -eq 'pending-string'){'String'}else{'DWord'}
            $prefix+='$fixtureKey=$fixtureBase.OpenSubKey($fixturePath,$true); try {$fixtureKey.SetValue(''PreviousRemovalPending'',1,[Microsoft.Win32.RegistryValueKind]::'+$kind+')} finally {$fixtureKey.Dispose()}' + "`r`n"
        }
        if($Marker -eq 'pending-owned'){
            $prefix+='$fixtureKey=$fixtureBase.OpenSubKey($fixturePath,$true); try {$fixtureKey.SetValue(''PreviousRemovalProfileId'',''profile-a''); $fixtureKey.SetValue(''PreviousRemovalVersion'',''2.0'')} finally {$fixtureKey.Dispose()}'+"`r`n"
        }
        if($Marker -eq 'pending-floor'){
            $prefix+='$fixtureKey=$fixtureBase.OpenSubKey($fixturePath,$true); try {$fixtureKey.SetValue(''PreviousRemovalVersion'',''2.0'')} finally {$fixtureKey.Dispose()}'+"`r`n"
        }
        if($Marker -ne 'no-time'){
            $stamp=switch -Wildcard ($Marker){
                old {'2026-11-19T12:00:00.0000000Z'}
                'pending-floor' {'2026-11-25T12:00:00.0000000Z';break}
                'pending-*' {'2026-11-19T12:00:00.0000000Z'}
                future {'2026-11-28T12:00:00.0000000Z'} invalid {'garbled'} default {'2026-11-25T12:00:00.0000000Z'}}
            $prefix+='$fixtureKey=$fixtureBase.OpenSubKey($fixturePath,$true); try {$fixtureKey.SetValue(''LastAttemptUtc'','+(Quote-PS $stamp)+',[Microsoft.Win32.RegistryValueKind]::String)} finally {$fixtureKey.Dispose()}' + "`r`n"
        }
        if($Marker -eq 'bad-kind'){$prefix+='$fixtureKey=$fixtureBase.OpenSubKey($fixturePath,$true); try {$fixtureKey.SetValue(''RecipeId'','+(Quote-PS $id)+',[Microsoft.Win32.RegistryValueKind]::ExpandString)} finally {$fixtureKey.Dispose()}'+"`r`n"}
    }
    $prefix+='try {'+"`r`n"
    # Cases run one at a time against the same marker path; remove their whole temporary root.
    $suffix="`r`n} finally {`$fixtureBase.DeleteSubKeyTree(`$fixtureRoot,`$false);`$fixtureBase.Dispose()}"
    $path=Join-Path $Scratch ($Name+'.ps1');[IO.File]::WriteAllText($path,$prefix+$read+$suffix)
    $script:cases+=@{name=$Name;path=$path;expected=$Expected;explain=$Explain}
}
try{
    foreach($context in @('machine','user')){
        foreach($version in @('absent','older','equal','newer','system-older','system-equal','system-newer')){
            $versions=switch($version){older {'1.0'} equal {'2.0'} newer {'3.0'} default {''}}
            $repairs=switch($version){system-older {'1.0'} system-equal {'2.0'} system-newer {'3.0'} default {''}}
            $query='$versions = @('+$(if($versions){Quote-PS $versions})+'); $repairVersions = @('+$(if($repairs -and $context -eq 'machine'){Quote-PS $repairs})+')'
            $baseline=New-FactoryVersionRules $query '2.0' -Context $context
            $blank=New-FactoryVersionRules $query '2.0' -Context $context -MarkerId ' '
            Assert ($blank.requirement -ceq $baseline.requirement) 'Blank-ID requirement changed'
            $enabled=New-FactoryVersionRules $query '2.0' -Context $context -MarkerId $id
            Assert ($baseline.detection -ceq $enabled.detection) 'Detection script changed with marker identity'
            Assert ($baseline.requirement -notmatch 'factoryFailedUpdate') 'No-ID requirement changed'
            Assert ($enabled.requirement -match $(if($context -eq 'user'){'RegistryHive\]::CurrentUser,\[Microsoft.Win32.RegistryView\]::Default'}else{'RegistryHive\]::LocalMachine,\[Microsoft.Win32.RegistryView\]::Registry64'})) 'Marker reads wrong context or view'
            Assert ($enabled.requirement.Contains("OpenSubKey('SOFTWARE\FLYTIMP\UpdateHealth\$id',`$false)")) 'Marker read is not read-only'
            foreach($marker in @('none','failed','ok','other','bad-kind')){
                $blocked=$version -in @('equal','newer') -or ($context -eq 'machine' -and $version -eq 'system-newer')
                $installed=$version -eq 'older' -or ($context -eq 'machine' -and $version -in @('system-older','system-equal'))
                $expected=-not $blocked -and ($installed -or $marker -eq 'failed')
                Save-Case ($context+'-'+$version+'-'+$marker) $enabled.requirement $marker $expected ($marker -eq 'failed')
            }
            if($version -in @('absent','equal')){
                Save-Case ($context+'-'+$version+'-pending-old') $enabled.requirement 'pending-old' ($version -eq 'absent') $true
            }
            if($version -eq 'absent'){
                Save-Case ($context+'-absent-pending-string') $enabled.requirement 'pending-string' $false
            }
        }
    }
    foreach($context in @('machine','user')){
        foreach($release in @('1.9','2.0','2.1')){
            # Package release, MSI detection version, and MSIX bundle identity version can differ.
            $rule=(New-FactoryVersionRules '$versions=@()' '9.0' -Context $context -MarkerId $id -RecoveryVersion $release).requirement
            Save-Case ('automatic-pending-floor-'+$context+'-'+$release) $rule 'pending-floor' ($release -ne '1.9') ($release -ne '1.9')
        }
    }
    $denied=(New-FactoryVersionRules '$versions=@()' '2.0' -MarkerId $id).requirement
    Save-Case unreadable $denied failed $false $false -Denied
    foreach($marker in @('old','future','no-time','invalid')){Save-Case ('absent-'+$marker) $denied $marker $false}
    $limited=(New-FactoryVersionRules '$versions=@()' '2.0' -MarkerId $id -FailedUpdateDays 1).requirement
    Save-Case 'profile-specific-window' $limited failed $false
    foreach($context in @('machine','user')){
        $identity=@{name='Fixture.Application';publisher='CN=Fixture';publisherId='fixture';architecture='x64';version='2.0.0.0';context=$(if($context -eq 'user'){'user'}else{'system'})}
        $baseline=Get-FactoryMsixCommands $identity 'fixture.msix'
        $enabled=Get-FactoryMsixCommands $identity 'fixture.msix' $id
        Assert ($baseline.rules.detection -ceq $enabled.rules.detection) 'MSIX detection changed'
        foreach($version in @('absent','older','equal','newer')){
            $value=switch($version){older {'1.0.0.0'} equal {'2.0.0.0'} newer {'3.0.0.0'} default {''}}
            $result=if($context -eq 'user'){'@{PackageFamilyName=''Fixture.Application_fixture'';Architecture=''x64'';Version='+(Quote-PS $value)+'}'}else{'@{DisplayName=''Fixture.Application'';PackageName=''Fixture.Application_1.0.0.0_x64__fixture'';Version='+(Quote-PS $value)+'}'}
            $mock='function '+$(if($context -eq 'user'){'Get-AppxPackage'}else{'Get-AppxProvisionedPackage'})+' {param([switch]$Online,$Name,$ErrorAction) '+$(if($value){$result})+'}'+"`r`n"
            foreach($marker in @('none','failed')){Save-Case ('msix-'+$context+'-'+$version+'-'+$marker) ($mock+$enabled.rules.requirement) $marker ($version -eq 'older' -or ($marker -eq 'failed' -and $version -eq 'absent')) ($marker -eq 'failed')}
        }
    }
    $patch=@{DetectionVersion='2.0';targets=@(@{productCode='{11111111-1111-1111-1111-111111111111}';targetVersion='1.0';updatedVersion='2.0';validate=$true;comparison='Equal';filter='MajorMinorUpdate'})}
    $patchRecipe=@{architecture='unknown'}
    $baseline=New-FactoryPatchRules $patchRecipe $patch
    $enabled=New-FactoryPatchRules $patchRecipe $patch $id
    Assert ($baseline.detection -ceq $enabled.detection) 'MSP detection changed'
    foreach($version in @('absent','older','equal','newer')){
        $value=switch($version){older {'1.0'} equal {'2.0'} newer {'3.0'} default {''}}
        $mock='$fixtureInstaller=[pscustomobject]@{}; $fixtureInstaller | Add-Member ScriptMethod ProductState {5}; $fixtureInstaller | Add-Member ScriptMethod ProductInfo {param($Code,$Name) '+$(if($value){'switch($Name){''AssignmentType'' {''1''} ''VersionString'' {'+(Quote-PS $value)+'}}'}else{'throw ''Product absent'''})+'};'+"`r`n"
        $read=$enabled.requirement.Replace('New-Object -ComObject WindowsInstaller.Installer',"`$fixtureInstaller; function Test-FactoryPatchSequence { `$true }").Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','[void]0')
        foreach($marker in @('none','failed')){Save-Case ('msp-'+$version+'-'+$marker) ($mock+$read) $marker ($version -eq 'older') $false}
        if($version -eq 'absent'){Save-Case 'msp-absent-pending-old' ($mock+$read) 'pending-old' $false}
    }
    & {
        $recipe=@{id='profile-a';name='Fixture';architecture='unknown';requirementScript="Write-Output 'False'"}
        foreach($scenario in @('absent','older','equal','newer','repair-newer','unreadable','older-package')){
            $releaseVersion=if($scenario -eq 'older-package'){'1.9'}else{'2.0'}
            function Get-FactoryVersionQuery{
                switch($scenario){
                    older {'$versions=@("1.0")'}
                    equal {'$versions=@("2.0")'}
                    newer {'$versions=@("3.0")'}
                    'repair-newer' {'$versions=@(); $repairVersions=@("3.0")'}
                    unreadable {'throw "Inventory failed"'}
                    default {'$versions=@()'}
                }
            }
            $rules=New-FactoryDetectionRules $recipe @{version=$releaseVersion} $null $null -MarkerId $id
            Save-Case ('custom-recovery-'+$scenario) $rules.requirement 'pending-owned' ($scenario -eq 'absent') ($scenario -ne 'older-package')
        }
        $recipe.detectionMode='custom';$recipe.detectionScript="Write-Output 'Detected by profile'; exit 0"
        function Get-FactoryVersionQuery{ throw 'No generated identity is available' }
        $noProbe=New-FactoryDetectionRules $recipe @{version='2.0'} $null $null -MarkerId $id
        Save-Case 'custom-recovery-no-probe' $noProbe.requirement 'pending-owned' $false
        $recipe.requirementScript="Write-Output 'True'"
        foreach($applicable in @($true,$false)){
            function Get-FactoryPatchQuery{ '$factoryPatchInstalled=$false; $factoryPatchApplicable=$'+$applicable.ToString().ToLowerInvariant() }
            $rules=New-FactoryDetectionRules $recipe @{version='2.0'} $null $null $patch $id
            Save-Case ('custom-patch-'+$applicable.ToString()) $rules.requirement 'pending-owned' $applicable
        }
    }
    & {
        $recipe=@{id='profile-a';name='Fixture';architecture='unknown';detectionMode='custom';detectionScript="Write-Output 'Detected by profile'; exit 0";requirementScript="Write-Output 'True'"}
        $target=$patch.targets[0].Clone(); $target.updatedVersion=$null
        $neutral=@{applicabilityXml='<fixture/>';targets=@($target)}
        $rules=New-FactoryDetectionRules $recipe @{version='2.0'} $null $null $neutral $id
        Assert ($rules.detection.Contains($recipe.detectionScript)) 'Version-neutral detection lost the custom check'
        foreach($scenario in @('absent','accept','refuse')){
            $productState=if($scenario -eq 'absent'){2}else{5}
            $mock="`$fixtureInstaller=[pscustomobject]@{}; `$fixtureInstaller | Add-Member ScriptMethod ProductState {$productState}; `$fixtureInstaller | Add-Member ScriptMethod ProductInfo {param(`$Code,`$Name) switch(`$Name){'AssignmentType' {'1'} 'VersionString' {'1.0'}}};`r`n"
            $native='$fixtureInstaller; function Test-FactoryPatchSequence {param($ProductCode,$Xml) '+$(if($scenario -eq 'accept'){'$ProductCode -eq ''{11111111-1111-1111-1111-111111111111}'' -and $Xml -eq ''<fixture/>'''}else{'$false'})+' }'
            $read=$rules.requirement.Replace('New-Object -ComObject WindowsInstaller.Installer',$native).Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','[void]0')
            Save-Case ('custom-neutral-patch-'+$scenario) ($mock+$read) 'pending-owned' ($scenario -eq 'accept')
        }
    }
    foreach($context in @('system','user')){
        $recipe=@{installContext=$context;architecture='unknown';detectionRegistryKey='SOFTWARE\Fixture';name='Fixture'}
        $noId=New-FactoryDetectionRules $recipe @{version='2.0'} $null $null
        $recipe.updateResilience='off'
        $off=New-FactoryDetectionRules $recipe @{version='2.0'} $null $null $null $id
        Assert ($off.requirement -ceq $noId.requirement -and $off.detection -ceq $noId.detection) 'Opt-out did not preserve scripts byte for byte'
        $recipe.updateResilience=$null;$recipe.requirementScript="Write-Output 'operator requirement'"
        $custom=New-FactoryDetectionRules $recipe @{version='2.0'} $null $null $null $id
        Assert (-not $custom.requirement.Contains('factoryFailedUpdate')) 'Custom requirement was modified'
    }
    $cases | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $Scratch 'cases.json') -Encoding UTF8
}finally{$base.DeleteSubKeyTree($registryRoot,$false);$base.Dispose()}
