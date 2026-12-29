param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){
    Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force
}
. (Join-Path $Workspace 'powershell\Factory.Core.ps1')
. (Join-Path $Workspace 'powershell\Factory.Operations.ps1')
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$publisher='CN=Fixture'
$name='Fixture.Application'
$png=[Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Ue8AAAAASUVORK5CYII=')

function New-FixtureZip([string]$File,$Entries){
    $path=Join-Path $Scratch $File
    $zip=[IO.Compression.ZipFile]::Open($path,[IO.Compression.ZipArchiveMode]::Create)
    try{
        foreach($key in $Entries.Keys){
            $entry=$zip.CreateEntry($key)
            [byte[]]$bytes=if($Entries[$key] -is [string]){[Text.Encoding]::UTF8.GetBytes($Entries[$key])}else{$Entries[$key]}
            $stream=$entry.Open()
            try{$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}
        }
    }finally{$zip.Dispose()}
    $path
}
function New-FixtureInner([string]$Architecture,[string]$Version,[string]$IdentityName=$name,[string]$PublisherName=$publisher,[string]$Extra=''){
    $manifest="<Package><Identity Name='$IdentityName' Publisher='$PublisherName' Version='$Version' ProcessorArchitecture='$Architecture'/><Properties><Logo>images\logo.png</Logo>$Extra</Properties></Package>"
    $file=New-FixtureZip ([guid]::NewGuid().ToString()+'.msix') @{'AppxManifest.xml'=$manifest}
    return ,([IO.File]::ReadAllBytes($file))
}
function New-FixtureBundle($Entries,[string]$Packages,[string]$Header=''){
    $Entries['AppxMetadata/AppxBundleManifest.xml']="$Header<Bundle><Identity Name='$name' Publisher='$publisher' Version='2.0.0.0'/><Packages>$Packages</Packages></Bundle>"
    New-FixtureZip ([guid]::NewGuid().ToString()+'.msix') $Entries
}
function Assert-FixtureRejected([scriptblock]$Attempt,[string]$Message){
    try{& $Attempt | Out-Null}catch{if($_.Exception.Message -match $Message){return};throw}
    throw "Expected rejection matching $Message"
}

$x64='<Package Type="application" Architecture="x64" FileName="x64.msix"/>'
$x86='<Package Type="application" Architecture="x86" FileName="x86.msix"/>'
$neutral='<Package Type="application" Architecture="neutral" FileName="neutral.msix"/>'
$resource='<Package Type="resource" Architecture="neutral" FileName="scale.msix"/>'
$inner64=New-FixtureInner x64 '2.1.0.0'
$bundle=New-FixtureBundle @{
    'x64.msix'=$inner64
    'x86.msix'=(New-FixtureInner x86 '1.8.0.0')
    'neutral.msix'=(New-FixtureInner neutral '1.9.0.0')
    'scale.msix'=[IO.File]::ReadAllBytes((New-FixtureZip 'scale.msix' @{'images/logo.scale-200.png'=$png}))
} ($x64+$x86+$neutral+$resource)
$before=@(Get-ChildItem -LiteralPath $Scratch).Count
$identity=Read-FactoryMsix $bundle -Architecture x64
if(-not $identity.isBundle -or $identity.version -ne '2.0.0.0' -or $identity.innerVersion -ne '2.1.0.0' -or $identity.architecture -ne 'x64'){throw 'Wrong x64 bundle identity'}
if(($identity.bundleArchitectures -join ',') -ne 'x64,x86,neutral'){throw 'Wrong application architectures'}
if((Read-FactoryMsix $bundle -Architecture arm64).architecture -ne 'neutral' -or (Read-FactoryMsix $bundle -Architecture x86).innerVersion -ne '1.8.0.0'){throw 'Architecture selection failed'}
if(@(Get-ChildItem -LiteralPath $Scratch).Count -ne $before){throw 'Inspection leaked its temporary copy'}
$logo=Join-Path $Scratch 'logo.png'
Export-FactoryMsixIcon $bundle $identity $logo
if([Convert]::ToBase64String([IO.File]::ReadAllBytes($logo)) -cne [Convert]::ToBase64String($png)){throw 'Resource-only icon was lost'}
$evidence=Get-FactoryArchitectureEvidence @{architecture='x86';installerArchitecture='';detectionPath='';detectionFile=''} @{type='msix';architecture='x86'} $bundle
if($evidence.installerArchitecture -ne 'x86' -or ($evidence.targetArchitectures -join ',') -ne 'x86'){throw 'Wrong installer architecture or Windows requirement'}
if((Get-FactoryPublicationRequirementArchitecture x86 $evidence.targetArchitectures) -ne 'x86'){throw 'Publication did not preserve the 32-bit requirement'}
if((Get-FactoryPublicationRequirementArchitecture x86) -ne 'x64x86'){throw 'Publication changed the legacy x86 requirement'}

$singleArch=New-FixtureBundle @{'x64.msix'=$inner64} $x64
Assert-FixtureRejected { Read-FactoryMsix $singleArch -Architecture arm64 } 'arm64.*x64'
Assert-FixtureRejected { Read-FactoryMsix $singleArch -Dependency } 'standalone'
$doctype=New-FixtureBundle @{'x64.msix'=$inner64} $x64 '<!DOCTYPE Bundle [<!ENTITY external SYSTEM "file:///does-not-exist">]>'
Assert-FixtureRejected { Read-FactoryMsix $doctype -Architecture x64 } 'DTD'
$traversal=New-FixtureBundle @{'../x64.msix'=$inner64} ($x64.Replace('x64.msix','../x64.msix'))
Assert-FixtureRejected { Read-FactoryMsix $traversal -Architecture x64 } 'unsafe'
$frameworkOnly=New-FixtureBundle @{'x64.msix'=$inner64} ($x64.Replace('application','framework'))
Assert-FixtureRejected { Read-FactoryMsix $frameworkOnly -Architecture x64 } 'no application'
foreach($invalid in @(
    @{bytes=(New-FixtureInner x64 '2.1.0.0' 'Other.Application');pattern='identity|name'},
    @{bytes=(New-FixtureInner x64 '2.1.0.0' $name 'CN=Other');pattern='identity|publisher'},
    @{bytes=(New-FixtureInner x64 '2.1.0.0' $name $publisher '<Framework>true</Framework>');pattern='framework'},
    @{bytes=(New-FixtureInner x64 '2.1.0.0' $name $publisher '<ResourcePackage>true</ResourcePackage>');pattern='resource'}
)){
    $invalidBundle=New-FixtureBundle @{'x64.msix'=$invalid.bytes} $x64
    Assert-FixtureRejected { Read-FactoryMsix $invalidBundle -Architecture x64 } $invalid.pattern
}

function Get-AuthenticodeSignature { param($LiteralPath)
    if([IO.Path]::GetExtension($LiteralPath) -ne '.msixbundle'){throw 'The signature reader requires the bundle extension'}
    @{Status='Valid';SignerCertificate=[pscustomobject]@{Subject=$publisher;Issuer=$publisher}}
}
$upload=Get-FactoryCustomBinaryEvidence @{path=$bundle;type='msix';architecture='x64';expectedVersion='2.1.0.0';requireSignature=$false;signerPattern='';signerIssuer=''}
if($upload.version -ne '2.1.0.0' -or $upload.installerArchitecture -ne 'x64'){throw 'Licensed upload returned the wrong package metadata'}
Assert-FixtureRejected {
    Get-FactoryCustomBinaryEvidence @{path=$bundle;type='msix';architecture='x64';expectedVersion='3.0.0.0';requireSignature=$false;signerPattern='';signerIssuer=''}
} 'version differs'
Assert-FixtureRejected { Assert-FactoryMsixPublisher $identity @{SignerCertificate=@{Subject='CN=Other'}} } 'signer differs'
$staged=Join-Path $Scratch '0.msix'
Copy-Item -LiteralPath $bundle -Destination $staged
$originalHash=(Get-FileHash -LiteralPath $staged).Hash
$source=Join-Path $Scratch 'source'
$verified=@{
    root=$Scratch;mode='installer';primaryPath='Installer.msix';fingerprint=$originalHash;patches=@();transforms=@()
    files=@(@{storageName='0.msix';path='Installer.msix';size=(Get-Item -LiteralPath $staged).Length;sha256=$originalHash})
}
$locks=@{hashes=@{};streams=(New-Object 'System.Collections.Generic.List[System.IO.FileStream]')}
try{
    $copy=Copy-FactoryCustomSource $verified $source $locks
    if($copy.installerName -ne 'Installer.msixbundle' -or $copy.type -ne 'msix' -or $locks.hashes[$copy.installer] -ne $originalHash){throw 'Verified source copy lost the filename, type, or verified bytes'}
    if(Test-Path -LiteralPath (Join-Path $source 'Files\Installer.msix')){throw 'Source shipped a second copy of the bundle'}
}finally{foreach($stream in $locks.streams){$stream.Dispose()}}

$script:operations=@()
$fixture=@{registrations=@();provisioned=@()}
$publisherId=$identity.publisherId
$family=$name+'_'+$publisherId
$adtSession=@{DirFiles=$Scratch}
$currentBundle=$name+'_2.0.0.0_neutral_~_'+$publisherId
$olderBundle=$name+'_1.9.0.0_neutral_~_'+$publisherId
$olderSingle=$name+'_1.5.0.0_x64__'+$publisherId
$newerSingle=$name+'_2.2.0.0_x64__'+$publisherId
$otherPublisher=$name+'_1.0.0.0_x64__otherpublisher'
$allRegistrations=@(
    [pscustomobject]@{PackageFullName=$currentBundle;PackageFamilyName=$family;Version='2.0.0.0';IsBundle=$true;Name=$name;Publisher=$publisher},
    [pscustomobject]@{PackageFullName=$olderBundle;PackageFamilyName=$family;Version='1.9.0.0';IsBundle=$true;Name=$name;Publisher=$publisher},
    [pscustomobject]@{PackageFullName=$olderSingle;PackageFamilyName=$family;Version='1.5.0.0';IsBundle=$false;Name=$name;Publisher=$publisher},
    [pscustomobject]@{PackageFullName=$newerSingle;PackageFamilyName=$family;Version='2.2.0.0';IsBundle=$false;Name=$name;Publisher=$publisher},
    [pscustomobject]@{PackageFullName=$otherPublisher;PackageFamilyName=($name+'_other');Version='1.0.0.0';IsBundle=$false;Name=$name;Publisher='CN=Other'}
)
function Add-AppxProvisionedPackage {param([switch]$Online,$PackagePath,[switch]$SkipLicense,$ErrorAction)
    if(-not $Online -or -not $SkipLicense -or $PackagePath -ne (Join-Path $Scratch 'Installer.msixbundle')){throw 'Wrong SYSTEM install arguments'}
}
function Add-AppxPackage {param($Path,$ErrorAction)
    if($Path -ne (Join-Path $Scratch 'Installer.msixbundle')){throw 'Wrong user install arguments'}
}
function Get-AppxPackage {param([switch]$AllUsers,$Name,[string[]]$PackageTypeFilter=@('Main'),$ErrorAction)
    $fixture.registrations | Where-Object {if($_.IsBundle){$PackageTypeFilter -contains 'Bundle'}else{$PackageTypeFilter -contains 'Main'}}
}
$allProvisioned=@(@('2.0.0.0','neutral_~'),@('1.9.0.0','neutral_~'),@('1.5.0.0','arm64_'),@('2.1.0.0','x64_'))
function Get-AppxProvisionedPackage {param([switch]$Online,$ErrorAction)
    foreach($pair in $fixture.provisioned){
        [pscustomobject]@{DisplayName=$name;PackageName=($name+'_'+$pair[0]+'_'+$pair[1]+'_'+$publisherId);Version=$pair[0]}
    }
    [pscustomobject]@{DisplayName=$name;PackageName=($name+'_1.0.0.0_x64__other');Version='1.0.0.0'}
}
function Remove-AppxPackage {param([switch]$AllUsers,$Package,$ErrorAction)
    if($AllUsers -ne ($identity.context -ne 'user')){throw 'Wrong scope for AppX removal'}
    $script:operations+=$Package
    $fixture.registrations=@($fixture.registrations | Where-Object {$_.PackageFullName -ne $Package})
}
function Remove-AppxProvisionedPackage {param([switch]$Online,[switch]$AllUsers,$PackageName,$ErrorAction)
    if(-not $Online -or -not $AllUsers -or $identity.context -eq 'user'){throw 'Wrong scope for deprovisioning'}
    $script:operations+=$PackageName
}
function Start-FactoryPreviousVersionRemoval {$script:operations+='mark'}
foreach($context in @('system','user')){
    $identity.context=$context
    $identity.dependencyPaths=@()
    $fixture.registrations=$allRegistrations
    $fixture.provisioned=$allProvisioned
    $observed=@(& ([scriptblock]::Create((Get-FactoryMsixQuery $identity)+"`n`$versions")))
    if(($observed -join ',') -ne '2.0.0.0,1.9.0.0'){throw "Detection returned non-bundle versions for $context"}
    foreach($comparison in @('le','lt')){
        $script:operations=@()
        $fixture.registrations=@($allRegistrations | Where-Object {$_.IsBundle -and ($comparison -eq 'le' -or $_.PackageFullName -ne $currentBundle)})
        $plan=Get-FactoryMsixCommands $identity 'Installer.msixbundle' -UninstallComparison $comparison
        & ([scriptblock]::Create($plan.install))
        & ([scriptblock]::Create($plan.uninstall))
        if($operations -notcontains $olderBundle -or $operations -contains $newerSingle -or $operations -contains $otherPublisher){throw "Wrong removal targets in $context/$comparison"}
        if(($operations -contains $currentBundle) -ne ($comparison -eq 'le') -or ($operations -contains 'mark') -ne ($comparison -eq 'lt')){throw 'Wrong removal comparison or recovery marker'}
        if(@($operations -match '_arm64__').Count){throw 'Bundle uninstall targeted standalone provisioning'}
    }

    $recipe=@{name=$name;detectionMode='automatic';requirementScript='';architecture='x64';installContext=$context;updateResilience='off';failedUpdateDays=7}
    $release=@{version='2.1.0.0';upgradeBehavior='uninstallPrevious'}
    $rules=New-FactoryDetectionRules $recipe $release $null $identity
    $detectFile=Join-Path $Scratch 'detect.ps1'
    $requireFile=Join-Path $Scratch 'require.ps1'
    [IO.File]::WriteAllText($detectFile,$rules.detection)
    [IO.File]::WriteAllText($requireFile,$rules.requirement)
    $fixture.registrations=$allRegistrations
    $detected=& $detectFile -Explain
    if($detected -ne 'Installed' -or $LASTEXITCODE -ne 0){throw "Detection did not compare the bundle version in $context (output '$detected', exit $LASTEXITCODE)"}
    $fixture.registrations=@($allRegistrations | Where-Object {$_.PackageFullName -eq $olderSingle})
    $fixture.provisioned=,@('1.5.0.0','arm64_')
    if((& $requireFile) -ne 'False'){throw "A standalone app was eligible for a bundle update in $context"}
    if((& $detectFile) -or $LASTEXITCODE -ne 1){throw "An older standalone app satisfied bundle detection in $context"}
    $script:operations=@()
    $recipe.updateResilience='on'
    $recipe.upgradeBehaviorOverride=''
    $recipe.uninstallScript=''
    $recipe.uninstallMode='automatic'
    $guard=New-FactorySourceUpgradeGuard $recipe $release $null $identity -InstallerName 'Installer.msixbundle' -MarkerId 'fixture'
    & ([scriptblock]::Create($guard))
    if($operations.Count){throw "Bundle uninstall-previous ran for a standalone app in $context"}
}
Write-Output 'MSIX_BUNDLE_CHECKS_PASSED'
