param([string]$Workspace)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Assert($value,$message){if(-not $value){throw $message}}
function MustFail($action){$failed=$false;try{& $action}catch{$failed=$true};Assert $failed 'Expected refusal'}
# This fixture models a known installed registration; filesystem edge cases use real scratch files in script-hardening-fixture.ps1.
function Test-Path {param($LiteralPath,$PathType) $LiteralPath -eq 'C:\Program Files\Example\uninstall.exe'}
$identity=@(@{name='Example App';publisher='Example Vendor'})
$script:entries=@(@{key='Example';view='Registry64';name='Example App';publisher='Example Vendor';quietUninstall='"C:\Program Files\Example\uninstall.exe" /quiet';uninstall='"C:\Program Files\Example\uninstall.exe"';windowsInstaller=0})
function Get-FactoryInstalledEntries {$script:entries}
function Get-FactoryRegisteredVersions($Identities,$Architecture,$Entries){if($script:wrongArchitecture -or $Architecture -eq 'x86'){return};Assert ($Entries.Count -eq 1) 'Architecture probe must only inspect the selected registration';'1.0'}
$command=Get-FactoryAutomaticUninstall $identity x64 exe ''
Assert ($command.file -eq 'C:\Program Files\Example\uninstall.exe' -and $command.arguments -eq '/quiet') 'Quiet registration not used'
$script:wrongArchitecture=$true;MustFail {Get-FactoryAutomaticUninstall $identity x64 exe ''};$script:wrongArchitecture=$false
MustFail {Get-FactoryAutomaticUninstall @(@{name='Example';publisher='Example Vendor'}) x64 exe ''}
MustFail {Get-FactoryAutomaticUninstall @(@{name='Example App';publisher='Other Vendor'}) x64 exe ''}
MustFail {Get-FactoryAutomaticUninstall $identity x86 exe ''}
$script:entries+=@{key='Other';view='Registry64';name='Example App';publisher='Example Vendor'}
MustFail {Get-FactoryAutomaticUninstall $identity x64 exe ''}
$script:entries=@($script:entries[0]);$script:entries[0].quietUninstall=''
MustFail {Get-FactoryAutomaticUninstall $identity x64 exe ''}
$command=Get-FactoryAutomaticUninstall $identity x64 nullsoft ''
Assert ($command.arguments -eq '/S') 'Known engine silent uninstall not used'
$script:entries[0].quietUninstall='uninstall.exe /quiet'
MustFail {Get-FactoryAutomaticUninstall $identity x64 exe ''}
$script:entries[0].windowsInstaller=1;$script:entries[0].key='{12345678-1234-1234-1234-123456789012}'
$command=Get-FactoryAutomaticUninstall $identity x64 exe ''
Assert ($command.arguments -match '^/x \{12345678-1234-1234-1234-123456789012\} /qn /norestart$') 'Wrapped MSI removal not silent'
$recipe=@{name='Example App';publisher='Example Vendor';architecture='x64';uninstallMode='automatic';installMode='automatic'}
Test-FactoryExeRecipe $recipe
$generated=Get-FactoryUninstallCommand $recipe @{} 'Installer.exe'
Assert ($generated -match 'Get-FactoryAutomaticUninstall' -and $generated -match 'Start-ADTProcess') 'Automatic command was not embedded'
$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($generated,[ref]$tokens,[ref]$errors)
Assert ($errors.Count -eq 0) 'Generated automatic uninstall script has syntax errors'
$recipe.uninstallMode='installer';$recipe.uninstallArgs='/uninstall /quiet'
$generated=Get-FactoryUninstallCommand $recipe @{} 'Archive\vendor setup.exe'
$adtSession=@{DirFiles='C:\Package\Files'}
function Start-ADTProcess($FilePath,$ArgumentList){$script:process=@{path=$FilePath;args=$ArgumentList}}
Invoke-Expression $generated
Assert ($script:process.path -eq 'C:\Package\Files\Archive\vendor setup.exe' -and $script:process.args -eq '/uninstall /quiet') 'Packaged path/arguments wrong'
$recipe.uninstallArgs='';MustFail {Test-FactoryExeRecipe $recipe}
$recipe.uninstallMode='executable';$recipe.uninstallFile='C:\App\remove.exe';$recipe.uninstallRegistryKey='stale';$recipe.uninstallArgs='/S'
Assert ((Get-FactoryUninstallCommand $recipe) -notmatch 'Get-ItemProperty') 'An old registry override took precedence over the selected executable'
Write-Output 'AUTOMATIC_INSTALLER_CHECKS_PASSED'
