param([string]$Workspace,[string]$CoreRoot,[string]$Scratch,[string]$Output)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $CoreRoot 'powershell/Factory.Core.ps1')
$scratchRoot=[IO.Path]::GetFullPath($Scratch).TrimEnd('\');$tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
if(-not $scratchRoot.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $scratchRoot -Leaf) -notlike 'factory-script-output-*'){throw 'Expected a dedicated fixture scratch folder under TEMP'}
try{
    # Benign inputs from the existing MSI, MSIX, detection-profile, shortcut, updater and customization fixtures.
    $template=Get-Content -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
    $recipe=[pscustomobject]@{source='winget';wingetId='Unfamiliar.Product';name='Fabrikam Editor ESR';publisher='Example Corporation';architecture='x64';uninstallMode='automatic';uninstallArgs='/S'}
    $release=@{type='exe';installerType='inno';version='2.0';appsAndFeaturesEntries=@(@{DisplayName='Fabrikam Editor ESR';Publisher='Example Corporation'})}
    $msi=@{ProductCode='{11111111-1111-1111-1111-111111111111}';UpgradeCode='{22222222-2222-2222-2222-222222222222}';ProductVersion='2.0.0'}
    $scripts=[ordered]@{}
    foreach($kind in @('automatic','msi','file','registered')){
        $r=[pscustomobject]@{name=$recipe.name;publisher=$recipe.publisher;architecture='x64';uninstallMode='automatic'}
        if($kind -eq 'file'){$r | Add-Member detectionPath '%ProgramFiles%\Fabrikam';$r | Add-Member detectionFile 'editor.exe'}
        if($kind -eq 'registered'){$r.name='CPUID CPU-Z';$r.publisher='CPUID, Inc.';$r | Add-Member source 'winget';$r | Add-Member wingetId 'CPUID.CPU-Z'}
        $rules=New-FactoryDetectionRules $r $release $(if($kind -eq 'msi'){$msi}else{$null})
        foreach($phase in @('detection','requirement')){$scripts[$kind+'-'+$phase]=$rules[$phase]}
    }
    $scripts['automatic-uninstall']=New-FactoryAutomaticUninstall $recipe $release
    $scripts['registry-uninstall']=Get-FactoryUninstallCommand @{uninstallMode='registry';uninstallRegistryKey='SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Fixture';uninstallArgs='/S'} $release 'Installer.exe'
    $scripts['msi-system-cleanup']=Get-FactorySystemProfileMsiCleanup $msi
    $identity=@{name='Fixture.Application';publisher='CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US';publisherId='8wekyb3d8bbwe';architecture='x64';version='1.2.3.4'}
    $plan=Get-FactoryMsixCommands $identity 'Installer.msix'
    $scripts['msix-install']=$plan.install;$scripts['msix-uninstall']=$plan.uninstall;$scripts['msix-detection']=$plan.rules.detection;$scripts['msix-requirement']=$plan.rules.requirement
    $patch=@{targets=@(@{productCode=$msi.ProductCode;targetVersion='1.0';updatedVersion='2.0';comparison='equal';validate=$true})}
    $scripts['patch-query']=Get-FactoryPatchQuery $recipe $patch
    $scripts['shortcut']=Set-FactoryDesktopShortcutHooks $template @{method='cleanup';targets=@('%ProgramFiles%\Fabrikam\editor.exe')} $Scratch
    $scripts['updater']=Set-FactoryUpdaterControl $template $recipe $release @{registry=@(@{key='HKLM\SOFTWARE\Policies\Google\Update';name='UpdateDefault';kind='DWord';value=0})}
    $running=[pscustomobject]@{name='Fabrikam';architecture='x64';runningApp=@{enabled=$true;language='en';processes=@(@{name='editor.exe';description='Editor'})}}
    $scripts['running-app']=Set-FactoryRunningAppPolicy $template $running $Scratch
    $custom=[pscustomobject]@{name='Fabrikam';architecture='x64';installScript="Write-Output 'install'";uninstallScript="Write-Output 'uninstall'"}
    $scripts['customization']=Set-FactoryCustomization $template $custom $release $Scratch
    $scripts['custom-context']=Get-FactoryScriptContext $custom $release
    $scripts['logging']=Set-FactoryInstallerLogging 'Start-ADTProcess -FilePath ''Installer.exe'' -ArgumentList ''/S''' 'inno' 'Install' $Scratch
    $branding=Set-FactoryPsadtBranding @{psadtBranding=@{dialogStyle='Fluent';accentColor='#123ABC'}} $running $Scratch
    $scripts['branding-assets']=$branding.assetsConfig;$scripts['branding-ui']=$branding.uiConfig
    $scripts | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Output -Encoding UTF8
}finally{if(Test-Path -LiteralPath $scratchRoot){Remove-Item -LiteralPath $scratchRoot -Recurse -Force}}
