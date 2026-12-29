param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Expect-Failure($Action,[string[]]$Fragments){
    $message=$null
    try{& $Action}catch{$message=$_.Exception.Message}
    if(-not $message){throw 'Expected validation failure'}
    foreach($fragment in $Fragments){if(-not $message.Contains($fragment)){throw "Missing error detail '$fragment': $message"}}
}
$signed=@{Status='Valid';SignerCertificate=@{Subject='CN=Thomas Braun, O=Thomas Braun, C=DE'}}
$release=@{sha256=('A'*64)}
$strict=@{requireSignature=$true;signerPattern='*Greenshot*'}
Expect-Failure {Test-FactoryInstallerTrust $signed $strict $release} @('publisher mismatch','Signature is Valid','CN=Thomas Braun','expected pattern: ''*Greenshot*''')
$strict.signerPattern='CN=Thomas Braun, O=Thomas Braun'
Test-FactoryInstallerTrust $signed $strict $release
foreach($status in @('NotSigned','HashMismatch','NotTrusted')){
    Expect-Failure {Test-FactoryInstallerTrust @{Status=$status;SignerCertificate=$null} $strict $release} @('signature validation failed',$status)
}
Expect-Failure {Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=$null} $strict $release} @('publisher mismatch','actual signer')
$unsigned=@{requireSignature=$false;signerPattern='*'}
Test-FactoryInstallerTrust @{Status='NotSigned';SignerCertificate=$null} $unsigned $release
Expect-Failure {Test-FactoryInstallerTrust @{Status='NotSigned'} $unsigned @{}} @('independently supplied SHA256')
Expect-Failure {Test-FactoryInstallerTrust @{Status='HashMismatch'} $unsigned $release} @('HashMismatch','cannot be accepted using a checksum')
$output=Join-Path $Scratch 'must-not-exist'
Expect-Failure {New-FactoryBuild @{recipe=@{};release=@{type='exe';version='2.0'};outputRoot=$output}} @('EXE recipe is incomplete','silent install arguments','uninstall executable','version detection')
if(Test-Path -LiteralPath $output){throw 'An incomplete EXE recipe created build files'}
Expect-Failure {New-FactoryBuild @{recipe=@{};release=@{type='msi';version='2.0';msiCustomInstallArgs='FEATURE=1 ##reserved'};outputRoot=$output}} @('application source','MSI custom arguments','reserved for script template markers')
if(Test-Path -LiteralPath $output){throw 'Reserved MSI arguments created build files'}
$overrides=Get-Content (Join-Path $Workspace 'catalog/overrides.json') -Raw | ConvertFrom-Json
Test-FactoryExeRecipe $overrides.'evergreen:Greenshot'.recipe
$adobe=$overrides.'evergreen:AdobeAcrobatReaderDC'.recipeVariants[0].recipe
Test-FactoryExeRecipe $adobe
$adobeUninstall=Get-FactoryUninstallCommand $adobe
if($adobeUninstall -notmatch 'msiexec.exe' -or $adobeUninstall -notmatch '/x \{AC76BA86-1033-FF00-7760-BC15014EA700\} /qn /norestart'){throw 'Adobe removal must use explicit MSI product-code uninstall'}
if($adobeUninstall -match 'QuietUninstallString'){throw 'Adobe does not require a registered quiet uninstall string'}
Test-FactoryInstallerTrust $signed $overrides.'evergreen:Greenshot'.recipe $release
$nextcloud=@{Status='Valid';SignerCertificate=@{Subject=('CN=Nextcloud GmbH, O=Nextcloud GmbH, S=Baden-W'+[char]0xFC+'rttemberg, C=DE')}}
foreach($identity in @('evergreen:NextcloudDesktop','winget:Nextcloud.NextcloudDesktop')){
    $policy=$overrides.$identity.recipe
    Test-FactoryInstallerTrust $nextcloud $policy $release
    Expect-Failure {Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=@{Subject='CN=Other Company, O=Other Company, C=DE'}} $policy $release} @('publisher mismatch')
    Expect-Failure {Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=@{Subject='CN=Nextcloud GmbH Fake, O=Nextcloud GmbH, C=DE'}} $policy $release} @('publisher mismatch')
    Expect-Failure {Test-FactoryInstallerTrust @{Status='NotSigned';SignerCertificate=$null} $policy $release} @('signature validation failed')
}
Write-Output 'INSTALLER_TRUST_CHECKS_PASSED'
