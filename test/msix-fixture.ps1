param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell\Factory.Core.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$publisher='CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US'
if((Get-FactoryMsixPublisherId $publisher) -ne '8wekyb3d8bbwe'){throw 'Publisher family ID differs from Windows'}
$folder=Join-Path $Scratch 'source';New-Item -ItemType Directory -Path $folder | Out-Null
$manifest='<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="Fixture.Application" Publisher="'+$publisher+'" Version="1.2.3.4" ProcessorArchitecture="x64"/><Properties><DisplayName>Fixture</DisplayName><Logo>logo.png</Logo></Properties><Dependencies><PackageDependency Name="Fixture.Framework" Publisher="'+$publisher+'" MinVersion="1.0.0.0"/></Dependencies></Package>'
Set-Content -LiteralPath (Join-Path $folder 'AppxManifest.xml') -Value $manifest -Encoding UTF8
[IO.File]::WriteAllBytes((Join-Path $folder 'logo.png'),[Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Ue8AAAAASUVORK5CYII='))
$path=Join-Path $Scratch 'fixture.msix';[IO.Compression.ZipFile]::CreateFromDirectory($folder,$path)
$identity=Read-FactoryMsix $path
if($identity.name -ne 'Fixture.Application' -or $identity.architecture -ne 'x64' -or $identity.version -ne '1.2.3.4' -or $identity.dependencies.Count -ne 1){throw 'Manifest identity was not preserved'}
Export-FactoryMsixIcon $path $identity (Join-Path $Scratch 'exported.png')
$evidence=Get-FactoryArchitectureEvidence @{architecture='x64'} @{type='msix';architecture='x64'} $path
if($evidence.installerKind -ne 'msix' -or $evidence.installerArchitecture -ne 'x64'){throw 'MSIX architecture evidence failed'}
$plan=Get-FactoryMsixCommands $identity 'Installer.msix'
foreach($script in @($plan.install,$plan.uninstall,$plan.rules.detection,$plan.rules.requirement)){$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors);if($errors){throw ($errors.Message -join '; ')}}
# Execute generated install/uninstall against harmless command doubles.
$script:writes=@();$adtSession=@{DirFiles=$Scratch}
function Add-AppxProvisionedPackage { param([switch]$Online,$PackagePath,[switch]$SkipLicense,$ErrorAction) $script:writes+=@{action='install';path=$PackagePath} }
function Get-AppxPackage { param([switch]$AllUsers,$Name,$PackageTypeFilter,$ErrorAction) @([pscustomobject]@{Name='Fixture.Application';Publisher=$publisher;Architecture='X64';Version='1.2.3.4';PackageFullName='Fixture.Application_1.2.3.4_x64__8wekyb3d8bbwe'},[pscustomobject]@{Name='Fixture.Application';Publisher=$publisher;Architecture='X64';Version='2.0.0.0';PackageFullName='Fixture.Application_2.0.0.0_x64__8wekyb3d8bbwe'},[pscustomobject]@{Name='Fixture.Application';Publisher='CN=Other';Architecture='X64';Version='1.2.3.4';PackageFullName='Fixture.Application_1.2.3.4_x64__otherpublisher'}) }
function Get-AppxProvisionedPackage { param([switch]$Online,$ErrorAction) @([pscustomobject]@{DisplayName='Fixture.Application';PackageName='Fixture.Application_1.2.3.4_x64__8wekyb3d8bbwe';Version='1.2.3.4'},[pscustomobject]@{DisplayName='Fixture.Application';PackageName='Fixture.Application_1.2.3.4_x86__8wekyb3d8bbwe';Version='1.2.3.4'}) }
function Remove-AppxPackage { param([switch]$AllUsers,$Package,$ErrorAction) $script:writes+=@{action='remove';name=$Package} }
function Remove-AppxProvisionedPackage { param([switch]$Online,[switch]$AllUsers,$PackageName,$ErrorAction) $script:writes+=@{action='deprovision';name=$PackageName} }
& ([scriptblock]::Create($plan.install));& ([scriptblock]::Create($plan.uninstall))
if($writes.Count -ne 3 -or $writes[1].name -ne 'Fixture.Application_1.2.3.4_x64__8wekyb3d8bbwe' -or $writes[2].name -notmatch '_x64_'){throw 'Uninstall touched a newer version, another architecture or publisher'}
$observed=& ([scriptblock]::Create((Get-FactoryMsixQuery $identity)+"`n`$versions"))
if(@($observed).Count -ne 1 -or $observed -ne '1.2.3.4'){throw 'Detection accepted another package architecture'}
Write-Output 'MSIX_CHECKS_PASSED'
