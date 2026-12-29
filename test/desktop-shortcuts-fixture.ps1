param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/ShortcutCleanup.ps1')
$recipe=@{source='evergreen';evergreenName='MozillaFirefox';installArgs='DESKTOP_SHORTCUT=true START_MENU_SHORTCUT=true';suppressDesktopShortcut=$false}
$off=Get-FactoryDesktopShortcutPlan $recipe 'msi'
if($off.method -ne 'default' -or $off.installArgs -ne $recipe.installArgs){throw 'Default changed installer behavior'}
$recipe.suppressDesktopShortcut=$true
$native=Get-FactoryDesktopShortcutPlan $recipe 'msi'
if($native.installArgs -ne 'START_MENU_SHORTCUT=true DESKTOP_SHORTCUT=false'){throw ('Incorrect MSI arguments: '+$native.installArgs)}
$recipe.installArgs='/S /DesktopShortcut=true /TaskbarShortcut=true'
$native=Get-FactoryDesktopShortcutPlan $recipe 'exe'
if($native.installArgs -match '/DesktopShortcut=true' -or $native.installArgs -notmatch '/DesktopShortcut=false' -or $native.installArgs -notmatch '/TaskbarShortcut=true'){throw 'Incorrect EXE arguments'}
foreach($source in @('evergreen','winget')){
    $nextcloud=Get-FactoryDesktopShortcutPlan @{source=$source;evergreenName='NextcloudDesktop';wingetId='Nextcloud.NextcloudDesktop';suppressDesktopShortcut=$true;installArgs='SKIPAUTOUPDATE=1 NO_DESKTOP_SHORTCUT="0"'} 'msi'
    if($nextcloud.method -ne 'installer' -or $nextcloud.installArgs -ne 'SKIPAUTOUPDATE=1 NO_DESKTOP_SHORTCUT=1'){throw 'Nextcloud shortcut property was not safely merged'}
}
$inno=Get-FactoryDesktopShortcutPlan @{source='winget';wingetId='Microsoft.VisualStudioCode';suppressDesktopShortcut=$true;installArgs='/VERYSILENT /MERGETASKS="!runcode,desktopicon,addtopath"'} 'exe'
if($inno.installArgs -notmatch '/MERGETASKS="!runcode,addtopath,!desktopicon"' -or [regex]::Matches($inno.installArgs,'/MERGETASKS=').Count -ne 1){throw ('Lost Inno task options: '+$inno.installArgs)}
$custom=Get-FactoryDesktopShortcutPlan @{suppressDesktopShortcut=$true;source='manual';desktopShortcutMSIArgs='NODESKTOP=1';installArgs='ALLUSERS=1'} 'msi'
if($custom.method -ne 'installer' -or $custom.installArgs -ne 'ALLUSERS=1 NODESKTOP=1'){throw 'Custom switch missing'}
foreach($bad in @(@{suppressDesktopShortcut=$true},@{suppressDesktopShortcut=$true;desktopShortcutTargets=@('C:\Apps\*\app.exe')},@{suppressDesktopShortcut=$true;desktopShortcutTargets=@('C:\Apps\..\app.exe')},@{suppressDesktopShortcut=$true;source='evergreen';evergreenName='MozillaFirefox';installScript='Write-Output test'})){
    $failed=$false;try{Get-FactoryDesktopShortcutPlan $bad 'msi' | Out-Null}catch{$failed=$true};if(-not $failed){throw 'Unconfigured/unsafe suppression was accepted'}
}
$app=Join-Path $Scratch 'app.exe';$other=Join-Path $Scratch 'other.exe'
Set-Content $app 'fixture';Set-Content $other 'other'
$recipe=@{suppressDesktopShortcut=$true;detectionPath=$Scratch;detectionFile='app.exe';postInstallScript="Write-Output 'post-hook'"}
$plan=Get-FactoryDesktopShortcutPlan $recipe 'msi'
if($plan.method -ne 'cleanup' -or $plan.targets[0] -ne $app){throw 'Executable detection target was not used'}
# All link mutations are confined to this fixture directory, never a real desktop.
$desktop=Join-Path $Scratch 'Desktop';New-Item -ItemType Directory $desktop | Out-Null
function Get-FactoryDesktopFolders { @($desktop) }
$shell=New-Object -ComObject WScript.Shell
function Make-Link([string]$Name,[string]$Target){$s=$shell.CreateShortcut((Join-Path $desktop $Name));try{$s.TargetPath=$Target;$s.Save()}finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($s)}}
Make-Link 'existing.lnk' $app
Make-Link 'replaced.lnk' $other
$snapshot=Get-FactoryDesktopSnapshot
Make-Link 'new-app.lnk' $app
Make-Link 'replaced.lnk' $app
Make-Link 'unrelated.lnk' $other
Make-Link 'folder.lnk' $Scratch
Set-Content (Join-Path $desktop 'document.txt') 'keep'
Remove-FactoryCreatedDesktopShortcuts $snapshot @($app)
foreach($name in @('new-app.lnk','replaced.lnk')){if(Test-Path (Join-Path $desktop $name)){throw ('Matching created shortcut remains: '+$name)}}
foreach($name in @('existing.lnk','unrelated.lnk','folder.lnk','document.txt')){if(-not(Test-Path (Join-Path $desktop $name))){throw ('Existing or unrelated file removed: '+$name)}}
# An empty desktop must also support the first shortcut created by an installer.
$empty=Join-Path $Scratch 'Empty';New-Item -ItemType Directory $empty | Out-Null
$desktop=$empty;$snapshot=Get-FactoryDesktopSnapshot;Make-Link 'first.lnk' $app
Remove-FactoryCreatedDesktopShortcuts $snapshot @($app)
if(Test-Path (Join-Path $desktop 'first.lnk')){throw 'First shortcut remains'}
[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
$source=Join-Path $Scratch 'Source';New-Item -ItemType Directory $source | Out-Null
$template=Get-Content (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
$script=Set-FactoryDesktopShortcutHooks $template $plan $source
$script=Set-FactoryCustomization $script $recipe @{version='1.0'} $source
$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors)
if($errors){throw 'Generated PSADT syntax invalid'}
if($script.IndexOf('FactoryScripts\postInstall.ps1') -gt $script.IndexOf('Remove-FactoryCreatedDesktopShortcuts -Snapshot')){throw 'Cleanup must follow the custom post-install hook'}
if(-not(Test-Path (Join-Path $source 'SupportFiles/FactoryScripts/Factory-ShortcutCleanup.ps1'))){throw 'Cleanup helper was not packaged'}
Write-Output 'DESKTOP_SHORTCUT_CHECKS_PASSED'
