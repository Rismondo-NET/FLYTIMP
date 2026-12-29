#requires -Version 5.1
[CmdletBinding()]
param([string]$Root,[switch]$RefreshEvergreenApps,[string]$EvergreenBackupPath)
if(-not $Root){$Root=Split-Path $MyInvocation.MyCommand.Path -Parent | Split-Path -Parent}
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
$runtime=Join-Path $Root 'runtime';$modules=Join-Path $runtime 'Modules'
. (Join-Path $PSScriptRoot 'RuntimeIntegrity.ps1')
. (Join-Path $PSScriptRoot 'SignerTrust.ps1')
$reviewed=Get-FactoryRuntimeLock
$env:EVERGREEN_APPS_PATH=Join-Path $runtime 'EvergreenApps'
New-Item -ItemType Directory -Path $runtime,$modules -Force | Out-Null
if(-not(Get-PackageProvider -Name NuGet -ListAvailable -ErrorAction SilentlyContinue | Where-Object {$_.Version -ge [version]'2.8.5.201'})){
    Write-Output 'Preparing the NuGet provider for PowerShell Gallery downloads.'
    Install-PackageProvider -Name NuGet -MinimumVersion '2.8.5.201' -Scope CurrentUser -Force -ForceBootstrap | Out-Null
}
foreach($module in $reviewed.modules){
    $package=Join-Path $runtime ($module.name+'.'+$module.version+'.nupkg');$modulePath=Join-Path $modules ($module.name+'\'+$module.version)
    Get-FactoryPinnedArchive $package ('https://www.powershellgallery.com/api/v2/package/'+$module.name+'/'+$module.version) $module.sha256
    if(-not(Test-Path -LiteralPath $modulePath)){Save-Module -Name $module.name -RequiredVersion $module.version -Repository PSGallery -Path $modules -Force}
    Assert-FactoryModulePackage $modulePath $package $module.sha256
}
$env:PSModulePath=$modules+';'+$env:PSModulePath
# Evergreen definitions follow the latest upstream release; Update-Evergreen verifies the release's own hash list.
# -RefreshEvergreenApps and -EvergreenBackupPath remain accepted for updaters from 0.37.0 and have no further effect.
Import-Module Evergreen -RequiredVersion $reviewed.evergreen -Force
try{Update-FactoryEvergreenApps $env:EVERGREEN_APPS_PATH}catch{
    if(-not(Test-FactoryEvergreenApps $env:EVERGREEN_APPS_PATH)){throw ('No verified Evergreen definitions are installed and the update failed. '+$_.Exception.Message)}
    Write-Warning ('Evergreen definitions were not updated; the installed definitions remain in use. '+$_.Exception.Message)
}
# 0.37.0 left a verification marker and pinned archives beside the definitions; an interrupted update can leave a staged copy.
foreach($leftover in @(Get-ChildItem -LiteralPath $runtime -Force | Where-Object {$_.Name -eq 'EvergreenApps.verification.json' -or $_.Name -like 'EvergreenApps-v*.zip' -or $_.Name -like 'EvergreenApps-stage-*' -or $_.Name -like 'EvergreenApps-previous-*'})){Remove-Item -LiteralPath $leftover.FullName -Recurse -Force -ErrorAction SilentlyContinue}
$appsVersion=if(Test-Path -LiteralPath (Join-Path $env:EVERGREEN_APPS_PATH '.evergreen_version')){(Get-Content -LiteralPath (Join-Path $env:EVERGREEN_APPS_PATH '.evergreen_version') -Raw).Trim()}else{''}
$archive=Join-Path $runtime 'PSADT-4.1.8.zip'
Get-FactoryPinnedArchive $archive 'https://github.com/PSAppDeployToolkit/PSAppDeployToolkit/releases/download/4.1.8/PSAppDeployToolkit_Template_v4.zip' '50CB8D32973FC7648060A48CAD63912ECB5CACA5A70754F37E83AA06BD380283'
if(-not(Test-Path (Join-Path $runtime 'PSADT\Invoke-AppDeployToolkit.exe'))){Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $runtime 'PSADT') -Force}
$tool=Join-Path $runtime 'IntuneWinAppUtil.exe'
Get-FactoryPinnedArchive $tool $reviewed.contentPrep.url $reviewed.contentPrep.sha256
$signature=Get-AuthenticodeSignature -LiteralPath $tool
if($signature.Status -ne 'Valid' -or -not (Test-FactorySignerIdentity $signature.SignerCertificate 'CN=Microsoft Corporation')){throw 'Content Prep Tool signature is invalid'}
@{psadt='4.1.8';evergreen=$reviewed.evergreen;evergreenApps=$appsVersion;intuneWin32App='1.5.0';intuneWinSha256=(Get-FileHash $tool).Hash;initializedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $runtime 'runtime-lock.json') -Encoding UTF8
Write-Output 'Packaging runtime is ready.'
