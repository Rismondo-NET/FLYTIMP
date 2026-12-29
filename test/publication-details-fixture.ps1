param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules/'+$builtin+'/'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
. (Join-Path $Workspace 'runtime/Modules/IntuneWin32App/1.5.0/Public/New-IntuneWin32AppRequirementRule.ps1')
# Keep the real cmdlet's parameter contract, then replace the cmdlet so nothing reaches Graph.
. (Join-Path $Workspace 'runtime/Modules/IntuneWin32App/1.5.0/Public/Add-IntuneWin32App.ps1')
$real=(Get-Command Add-IntuneWin32App).Parameters
function Test-FactoryPublishedScripts($Build){}
function Connect-FactoryGraph($Credentials){}
$script:byName=$null
function Get-IntuneWin32App {param($DisplayName,$ID);if($ID){return @{id=$ID;installExperience=@{runAsAccount=$(if($script:readbackContext){$script:readbackContext}else{$script:captured.InstallExperience})}}};if($script:byName){return $script:byName};@()}
. (Join-Path $Workspace 'runtime/Modules/IntuneWin32App/1.5.0/Public/New-IntuneWin32AppDetectionRuleScript.ps1')
function Add-IntuneWin32App {
    param($FilePath,$DisplayName,$Description,$Publisher,$AppVersion,$Developer,$Owner,$Notes,$InformationURL,$PrivacyURL,$CompanyPortalFeaturedApp,$InstallCommandLine,$UninstallCommandLine,$InstallExperience,$RestartBehavior,$MaximumInstallationTimeInMinutes,$DetectionRule,$RequirementRule,$AdditionalRequirementRule,$Icon,$ErrorAction)
    foreach($name in $PSBoundParameters.Keys){
        if($name -eq 'ErrorAction'){continue}
        if(-not $real.ContainsKey($name)){throw "Add-IntuneWin32App has no parameter $name"}
        # Apply the real ValidatePattern and ValidateRange rules to the values FLYTIMP passes.
        foreach($rule in $real[$name].Attributes){
            if($rule -is [System.Management.Automation.ValidatePatternAttribute] -and [string]$PSBoundParameters[$name] -notmatch $rule.RegexPattern){throw "$name fails the cmdlet pattern"}
            if($rule -is [System.Management.Automation.ValidateRangeAttribute] -and ([int]$PSBoundParameters[$name] -lt $rule.MinRange -or [int]$PSBoundParameters[$name] -gt $rule.MaxRange)){throw "$name is outside the cmdlet range"}
        }
    }
    $script:captured=@{};foreach($name in $PSBoundParameters.Keys){$script:captured[$name]=$PSBoundParameters[$name]}
    @{id='fixture-app'}
}
$file=Join-Path $Scratch 'app.intunewin';Set-Content $file 'fixture'
$build=@{packagePath=$file;packageSha256=(Get-FileHash $file).Hash;iconPath=$file;detectionPath=$file;requirementPath=$file;settings=@{minimumWindowsRelease='W10_22H2'};recipe=@{name='Contoso Notes';publisher='Contoso';architecture='x64';installerPolicy=@{restartBehavior='basedOnReturnCode';maxRunTimeMinutes=120}};release=@{version='4.2.0';architecture='x64'};architectureEvidence=@{applicationArchitecture='x64'};toolkitVersion='4.1.8';codeSigning=@{enabled=$false}}
$build.detectionPath=Join-Path $Scratch 'Detect.ps1'
Set-Content -LiteralPath $build.detectionPath -Value ("Write-Output '"+[char]0x00fc+"'") -Encoding UTF8
$expectedDetection=[Convert]::ToBase64String([IO.File]::ReadAllBytes($build.detectionPath))
$build.installCommand='Invoke-AppDeployToolkit.exe -DeploymentType Install -DeployMode Auto'
$build.uninstallCommand='Invoke-AppDeployToolkit.exe -DeploymentType Uninstall -DeployMode Silent'
$portal=@{description="Take notes.`n`n**Markdown** stays intact.";informationUrl='https://contoso.example/notes';privacyUrl='https://contoso.example/privacy';developer='Contoso Ltd';owner='Workplace team';featured=$true}
$minimums=@{minimumFreeDiskSpaceMB=2048;minimumMemoryMB=4096;minimumProcessors=2;minimumCpuSpeedMHz=0}

Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{};companyPortal=$portal;requirements=$minimums} | Out-Null
$c=$script:captured
if($c.InstallCommandLine -cne $build.installCommand -or $c.UninstallCommandLine -cne $build.uninstallCommand){throw 'Publication did not use the packaged install and uninstall commands'}
if($c.Description -ne $portal.description){throw 'Description was not taken from the profile'}
if($c.InformationURL -ne $portal.informationUrl -or $c.PrivacyURL -ne $portal.privacyUrl){throw 'Portal links were not passed'}
if($c.Developer -ne 'Contoso Ltd' -or $c.Owner -ne 'Workplace team'){throw 'Developer or owner was not passed'}
if($c.CompanyPortalFeaturedApp -ne $true){throw 'Installation app was not featured'}
if($c.MaximumInstallationTimeInMinutes -ne 120){throw 'Maximum run time was not passed'}
if($c.RequirementRule.minimumFreeDiskSpaceInMB -ne 2048 -or $c.RequirementRule.minimumMemoryInMB -ne 4096 -or $c.RequirementRule.minimumNumberOfProcessors -ne 2){throw 'Hardware minimums were not passed'}
if($c.RequirementRule.Contains('minimumCpuSpeedInMHz')){throw 'A zero minimum must stay unset'}
if($c.RequirementRule.minimumSupportedWindowsRelease -ne 'Windows10_22H2' -or $c.RequirementRule.allowedArchitectures -ne 'x64'){throw 'Existing requirement settings changed'}

Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{};companyPortal=$portal;requirements=$minimums;updatesOnly=$true} | Out-Null
if($script:captured.ContainsKey('CompanyPortalFeaturedApp')){throw 'An update-only app must never be featured'}
if(-not $script:captured.AdditionalRequirementRule){throw 'Update-only requirement is missing'}

# Profiles saved before these settings existed publish exactly as before.
$build.recipe=@{name='Contoso Notes';publisher='Contoso';architecture='x64'}
Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{}} | Out-Null
$c=$script:captured
if($c.Description -ne 'Contoso Notes packaged with PSAppDeployToolkit 4.1.8'){throw 'Generated description changed'}
foreach($name in @('InformationURL','PrivacyURL','Developer','Owner','CompanyPortalFeaturedApp','MaximumInstallationTimeInMinutes')){if($c.ContainsKey($name)){throw "$name must stay unset without a profile value"}}
foreach($name in @('minimumFreeDiskSpaceInMB','minimumMemoryInMB','minimumNumberOfProcessors','minimumCpuSpeedInMHz')){if($c.RequirementRule.Contains($name)){throw "$name must stay unset without a profile value"}}

# An empty description keeps the generated one; blank links are not passed.
Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{};companyPortal=@{description='';informationUrl='';privacyUrl='';developer='';owner='';featured=$false};requirements=@{minimumFreeDiskSpaceMB=0;minimumMemoryMB=0;minimumProcessors=0;minimumCpuSpeedMHz=0}} | Out-Null
if($script:captured.Description -ne 'Contoso Notes packaged with PSAppDeployToolkit 4.1.8' -or $script:captured.ContainsKey('InformationURL')){throw 'Empty profile values changed the publication'}
# Extend the original system assertions with plan-driven user and explicit system cases.
foreach($context in @('user','system')){
    $build.installationPlan=@{context=$context}
    foreach($update in @($false,$true)){
        [void](Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{};updatesOnly=$update})
        if($script:captured.InstallExperience -cne $context){throw 'Publish ignored the installation plan'}
        if($script:captured.DetectionRule.scriptContent -cne $expectedDetection){throw 'Publication changed the verified detection script bytes'}
        if($update -and $script:captured.AdditionalRequirementRule.runAsAccount -cne $context){throw 'Requirement context differs from the installation plan'}
    }
}
# A retry can find the receipt on disk or rediscover the app by its Intune notes.
$key=[guid]::NewGuid().ToString()
$job=@{build=$build;publicationKey=$key;credentials=@{}}
if((Publish-FactoryBuild $job).detectionTransport -cne 'file-bytes'){throw 'New upload did not record its exact transport'}
$receipt=Join-Path $Scratch ('publication-'+$key+'.json')
if((Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json).detectionTransport -cne 'file-bytes'){throw 'New receipt omitted its detection transport'}
if((Publish-FactoryBuild $job).detectionTransport -cne 'file-bytes'){throw 'Recovery discarded the receipt transport'}
@{appId='fixture-app';publicationKey=$key} | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding UTF8
if((Publish-FactoryBuild $job).detectionTransport -cne 'recover'){throw 'A historical receipt must require recovery readback'}
$job.publicationKey=[guid]::NewGuid().ToString()
$script:byName=@{id='fixture-app';notes=('FLYTIMP publication='+$job.publicationKey);publishingState='published';installExperience=@{runAsAccount='system'}}
if((Publish-FactoryBuild $job).detectionTransport -cne 'recover'){throw 'An app recovered by its notes must require recovery readback'}
$script:byName=$null
$build.installationPlan=@{context='user'};$script:readbackContext='system'
$key=[guid]::NewGuid().ToString();$failed=$false
try{Publish-FactoryBuild @{build=$build;publicationKey=$key;credentials=@{}} | Out-Null}catch{
    $failed=$true
    if($_.Exception.Data['FactoryCode'] -ne 'INSTALL_CONTEXT_MISMATCH' -or $_.Exception.Data['FactoryUploadNotStarted']){throw 'Context mismatch lost its failure code or claimed the upload never started'}
}
if(-not $failed -or (Test-Path (Join-Path $Scratch ('publication-'+$key+'.json')))){throw 'A mismatched create was recorded as successful'}
'PUBLICATION_DETAILS_PASSED'
