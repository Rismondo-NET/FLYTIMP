param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules/'+$builtin+'/'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
. (Join-Path $Workspace 'runtime/Modules/IntuneWin32App/1.5.0/Public/New-IntuneWin32AppRequirementRule.ps1')
function Test-FactoryPublishedScripts($Build){}
function Connect-FactoryGraph($Credentials){}
function Get-IntuneWin32App {param($DisplayName,$ID);if($ID){return @{id=$ID;installExperience=@{runAsAccount='system'}}};@($script:existingApps)}
function New-IntuneWin32AppDetectionRuleScript {param($ScriptFile,$EnforceSignatureCheck,$RunAs32Bit);@{}}
function Add-IntuneWin32App {
    param($RequirementRule,$DisplayName,$Notes)
    $script:writes++
    if($script:failWrite){throw 'Response lost after app creation'}
    if($RequirementRule.allowedArchitectures -ne $script:expected){throw ('Wrong target '+$RequirementRule.allowedArchitectures)}
    if(-not $DisplayName.Contains('['+$script:target+']')){throw 'Display architecture is wrong'}
    if($Notes -notmatch '^FLYTIMP publication=[0-9a-f-]+$'){throw 'New publications must use FLYTIMP notes'}
    @{id='fixture-app'}
}
$file=Join-Path $Scratch 'app.intunewin';Set-Content $file 'fixture'
$build=@{packagePath=$file;packageSha256=(Get-FileHash $file).Hash;iconPath=$file;detectionPath=$file;settings=@{};recipe=@{name='Remote Desktop Manager';publisher='Devolutions'};release=@{version='2026.2.18.0'};architectureEvidence=@{};toolkitVersion='4.1.8';installCommand='install';uninstallCommand='uninstall'}
$script:writes=0
foreach($target in @('x64','x86','arm64')){
    $script:target=$target;$script:expected=if($target -eq 'x86'){'x64,x86'}else{$target}
    $build.recipe.architecture=$target;$build.architectureEvidence.applicationArchitecture=$target
    foreach($source in @('neutral',$target)){
        $build.release.architecture=$source
        $result=Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{}}
        if($result.appId -ne 'fixture-app'){throw 'Publication did not complete'}
    }
}
if($script:writes -ne 6){throw 'Wrong number of fixture uploads'}
# Both generations must be reused before attempting another upload.
foreach($brand in @('FLYTIMP','PackageFactoryConsole')){
    $key=[guid]::NewGuid().ToString()
    $script:existingApps=@(@{id='existing-app';notes=$brand+' publication='+$key;publishingState='published';installExperience=@{runAsAccount='system'}})
    $result=Publish-FactoryBuild @{build=$build;publicationKey=$key;credentials=@{}}
    if($result.appId -ne 'existing-app' -or $script:writes -ne 6){throw 'Existing publication was not reused'}
}
$script:existingApps=@()
foreach($bad in @('missing','mismatch','evidence','windows')){
    $build.recipe.architecture='x64';$build.release.architecture='neutral';$build.architectureEvidence.applicationArchitecture='x64';$build.settings.minimumWindowsRelease='W11_22H2'
    switch($bad){'missing'{$build.recipe.architecture='neutral'} 'mismatch'{$build.release.architecture='x86'} 'evidence'{$build.architectureEvidence.applicationArchitecture='arm64'} 'windows'{$build.settings.minimumWindowsRelease='invalid'}}
    $caught=$false
    try{Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{}} | Out-Null}catch{$caught=$true;if($_.Exception.Data['FactoryUploadNotStarted'] -ne $true){throw 'Preparation failure was reported as uncertain'}}
    if(-not $caught -or $script:writes -ne 6){throw 'Invalid preparation created an app'}
}
$build.settings.minimumWindowsRelease='W11_22H2';$script:failWrite=$true
$caught=$false
try{Publish-FactoryBuild @{build=$build;publicationKey=[guid]::NewGuid().ToString();credentials=@{}} | Out-Null}catch{$caught=$true;if($_.Exception.Data['FactoryUploadNotStarted']){throw 'An upload failure must remain uncertain'}}
if(-not $caught -or $script:writes -ne 7){throw 'Write boundary was not exercised'}
'PUBLICATION_ARCHITECTURE_PASSED'
