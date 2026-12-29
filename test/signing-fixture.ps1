param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell\Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
function Must-Fail([scriptblock]$Code,[string]$Pattern){$failed=$false;try{& $Code}catch{$failed=$true;Assert ($_.Exception.Message -match $Pattern) ('Unexpected failure: '+$_.Exception.Message)};Assert $failed ('Expected failure: '+$Pattern)}
$profile=@{enabled=$true;certificateThumbprint=('A'*40);timestampServer='http://timestamp.example.com'}
$script:cert=[pscustomobject]@{Thumbprint=('A'*40);Subject='CN=Test fixture';HasPrivateKey=$true;NotBefore=(Get-Date).AddDays(-1);NotAfter=(Get-Date).AddYears(1);EnhancedKeyUsageList=@([pscustomobject]@{ObjectId=[pscustomobject]@{Value='1.3.6.1.5.5.7.3.3'}});Trusted=$true}
$script:cert | Add-Member ScriptMethod Verify {return $this.Trusted}
# Certificate-store access and cryptographic calls are substituted only in this isolated test process.
function Get-Item {param($LiteralPath,$ErrorAction) Assert ($LiteralPath -eq ('Cert:\LocalMachine\My\'+('A'*40))) 'Wrong certificate store';$script:cert}
Assert ((Get-FactorySigningCertificate $profile).Thumbprint -eq ('A'*40)) 'Expected eligible certificate'
$script:cert.HasPrivateKey=$false;Must-Fail {Get-FactorySigningCertificate $profile} 'no private key';$script:cert.HasPrivateKey=$true
$script:cert.NotAfter=(Get-Date).AddDays(-1);Must-Fail {Get-FactorySigningCertificate $profile} 'expired';$script:cert.NotAfter=(Get-Date).AddYears(1)
$script:cert.NotBefore=(Get-Date).AddDays(1);Must-Fail {Get-FactorySigningCertificate $profile} 'not yet valid';$script:cert.NotBefore=(Get-Date).AddDays(-1)
$script:cert.Trusted=$false;Must-Fail {Get-FactorySigningCertificate $profile} 'not trusted';$script:cert.Trusted=$true
$eku=$script:cert.EnhancedKeyUsageList;$script:cert.EnhancedKeyUsageList=@();Must-Fail {Get-FactorySigningCertificate $profile} 'Code Signing';$script:cert.EnhancedKeyUsageList=$eku
$source=Join-Path $Scratch 'Source';New-Item $source -ItemType Directory | Out-Null
foreach($path in @('Invoke-AppDeployToolkit.ps1','Config\config.psd1','Strings\en\strings.psd1','PSAppDeployToolkit.Extensions\extensions.psm1','PSAppDeployToolkit\vendor.psm1','Files\installer.ps1')){
    $full=Join-Path $source $path;New-Item (Split-Path $full) -ItemType Directory -Force | Out-Null;Set-Content $full '# Original test content'
}
$detect=Join-Path $Scratch 'Detect.ps1';$require=Join-Path $Scratch 'Require-Installed.ps1';Set-Content $detect '# Detection';Set-Content $require '# Requirement'
$script:signed=@();$script:signatureStatus='Valid';$script:timestamp=$true
function Set-AuthenticodeSignature {param($LiteralPath,$Certificate,$HashAlgorithm,$IncludeChain,$TimestampServer,$ErrorAction)
    Assert ($HashAlgorithm -eq 'SHA256' -and $IncludeChain -eq 'NotRoot' -and $TimestampServer -eq $profile.timestampServer) 'Wrong signing parameters'
    $script:signed+=,$LiteralPath;Add-Content $LiteralPath '# Signed test content'
}
function Get-AuthenticodeSignature {param($LiteralPath,$ErrorAction)
    @{Status=$script:signatureStatus;SignerCertificate=$script:cert;TimeStamperCertificate=$(if($script:timestamp){@{Subject='CN=Timestamp test fixture'}}else{$null})}
}
$off=Set-FactoryCodeSignatures @{enabled=$false} $source @($detect,$require);Assert (-not $off.enabled -and $script:signed.Count -eq 0) 'Disabled signing touched files'
$evidence=Set-FactoryCodeSignatures $profile $source @($detect,$require)
Assert ($evidence.enabled -and $evidence.files.Count -eq 6) 'Wrong set of signed customization files'
Assert (-not @($script:signed | Where-Object {$_ -match '\\Files\\|\\PSAppDeployToolkit\\'}).Count) 'Vendor toolkit or installer was modified'
foreach($file in $evidence.files){Assert ($file.sha256 -eq (Get-FileHash $file.path).Hash) 'Evidence must hash signed bytes'}
$build=@{codeSigning=$evidence;detectionPath=$detect;requirementPath=$require;detectionSha256=(Get-FileHash $detect).Hash;requirementSha256=(Get-FileHash $require).Hash}
Test-FactoryPublishedScripts $build
Add-Content $require '# Tampered after build';Must-Fail {Test-FactoryPublishedScripts $build} 'integrity check failed'
$script:timestamp=$false;Must-Fail {Set-FactoryCodeSignatures $profile $source @($detect,$require)} 'Timestamp missing';$script:timestamp=$true
$script:signatureStatus='HashMismatch';Must-Fail {Set-FactoryCodeSignatures $profile $source @($detect,$require)} 'verification failed';$script:signatureStatus='Valid'
# Exercise the publish function to verify that both Intune rule types enforce signed scripts.
$build.requirementSha256=(Get-FileHash $require).Hash;$build.detectionSha256=(Get-FileHash $detect).Hash
$build.packagePath=Join-Path $Scratch 'test.intunewin';Set-Content $build.packagePath 'Package test fixture';$build.packageSha256=(Get-FileHash $build.packagePath).Hash
$build.iconPath=Join-Path $Scratch 'icon.png';Set-Content $build.iconPath 'Icon test fixture'
$build.recipe=@{name='Test application';publisher='Fixture';architecture='x64'};$build.release=@{version='1.2';architecture='x64'};$build.settings=@{minimumWindowsRelease='W11_22H2'};$build.toolkitVersion='4.1.8';$build.installCommand='Install';$build.uninstallCommand='Uninstall'
function Connect-FactoryGraph {}
function Get-IntuneWin32App {param($DisplayName,$ID);if($ID){return @{id=$ID;installExperience=@{runAsAccount='system'}}};if($script:ExpectedProfileName){Assert ($DisplayName -eq [System.Management.Automation.WildcardPattern]::Escape($script:ExpectedProfileName)) 'Profile search must escape wildcard metacharacters'};return @()}
function New-IntuneWin32AppDetectionRuleScript {param($ScriptFile,$EnforceSignatureCheck,$RunAs32Bit) @{enforceSignatureCheck=$EnforceSignatureCheck}}
function New-IntuneWin32AppRequirementRule {param($Architecture,$MinimumSupportedWindowsRelease) @{architecture=$Architecture}}
function Add-IntuneWin32App {param($FilePath,$DisplayName,$Description,$Publisher,$AppVersion,$InstallExperience,$RestartBehavior,$InstallCommandLine,$UninstallCommandLine,$Icon,$Notes,$DetectionRule,$RequirementRule,$AdditionalRequirementRule,$ErrorAction)
    Assert ($InstallExperience -eq 'system') 'Historical publication context changed'
    Assert $DetectionRule.enforceSignatureCheck 'Detection signature enforcement missing'
    Assert $AdditionalRequirementRule.enforceSignatureCheck 'Requirement signature enforcement missing'
    Assert ($AdditionalRequirementRule.detectionValue -eq 'true' -and $AdditionalRequirementRule.runAsAccount -eq 'system') 'Wrong update requirement'
    Assert ($DisplayName -like '*(Update)') 'Update app label missing'
    if($script:ExpectedProfileName){Assert ($DisplayName.StartsWith($script:ExpectedProfileName+' ')) 'Deployment profile name missing'}
    Assert ($RequirementRule.architecture -eq $(if($build.release.architecture -eq 'x86'){'x64x86'}else{'x64'})) 'Wrong Windows device architecture for the installer'
    @{id='test-app'}
}
$published=Publish-FactoryBuild @{build=$build;updatesOnly=$true;credentials=@{};publicationKey='fixture'}
Assert ($published.appId -eq 'test-app') 'No publish result'
$build.release.architecture='x86';$build.recipe.architecture='x86'
[void](Publish-FactoryBuild @{build=$build;updatesOnly=$true;credentials=@{};publicationKey='fixture-x86'})
$script:ExpectedProfileName='Restricted [lab] ''quoted'' <name>'
[void](Publish-FactoryBuild @{build=$build;displayName=$script:ExpectedProfileName;updatesOnly=$true;credentials=@{};publicationKey='fixture-profile'})
Write-Output 'SIGNING_CHECKS_PASSED'
