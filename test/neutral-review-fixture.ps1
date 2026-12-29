param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $PSScriptRoot 'neutral-pe-fixture.ps1')
$profiles=Get-Content (Join-Path $Workspace 'catalog/registered-products.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$source=Get-Content (Join-Path $Workspace 'catalog/evergreen.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$unlisted=$source.items | Where-Object {$profiles.name -notcontains $_.name} | Select-Object -First 1
# Generic identity avoids confounding duplicate keys with reviewed vendor version exceptions.
$product=@{name=$unlisted.name;publisher='Fixture Publisher';registryKey='FixtureRegistration';binaryFileName='application.exe';binaryProductNames=@($unlisted.name);binaryCompanyName='Fixture Publisher'}
$nativeRoot=Join-Path $Scratch 'Program Files';$x86Root=Join-Path $Scratch 'Program Files (x86)'
$file=New-FixturePE (Join-Path $nativeRoot ('Application\'+$product.binaryFileName)) $product.binaryProductNames[0] $product.binaryCompanyName
$otherFile=New-FixturePE (Join-Path $nativeRoot ('Other\'+$product.binaryFileName)) $product.binaryProductNames[0] $product.binaryCompanyName
$entry=@{name=$product.name;publisher=$product.publisher;key=$product.registryKey;view='Registry64';icon=$file;installLocation=(Split-Path $file);version='2.0'}
$prefix='$env:ProgramW6432 = '+(Quote-PS $nativeRoot)+'; ${env:ProgramFiles(x86)} = '+(Quote-PS $x86Root)+'; $env:ProgramFiles = '+(Quote-PS $nativeRoot)+"`r`n"
$cases=@()
function Case($Name,$Entries,$Detected=$true,$Architecture='x86',$Context='machine',$Reason='effective=neutral',$Target='2.0',$Eligible=$false,$Recipe=$null){
    if($null -eq $Recipe){$Recipe=@{name=$product.name;publisher=$product.publisher;architecture=$Architecture;installContext=$Context}}
    $q=Get-FactoryVersionQuery $Recipe $null @{}
    $mock='function Get-FactoryInstalledEntries {param($Context) $items=ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject @($Entries) -Depth 6 -Compress))+'; $items | ForEach-Object {$_} }'+"`r`n"
    $rules=New-FactoryVersionRules ($prefix+$q.Replace('$versions = @()',$mock+'$versions = @()')) $Target -Context $Context
    foreach($kind in @('detection','requirement')){[IO.File]::WriteAllText((Join-Path $Scratch ($Name+'-'+$kind+'.ps1')),$rules[$kind])}
    $script:cases+=@{name=$Name;detected=$Detected;eligible=$Eligible;reason=$Reason}
}
foreach($context in @('machine','user')){
    # A catalogue-derived second name is a different product even under the same publisher.
    $different=$entry.Clone();$different.key+='-different';$different.name=$profiles[1].name;$different.icon=$otherFile;$different.installLocation=Split-Path $otherFile
    Case ($context+'-same-publisher-different-product') @($entry,$different) $true x86 $context
    $duplicate=$entry.Clone();$duplicate.key+='-stale';$duplicate.icon=$file.ToUpperInvariant()
    foreach($arch in @('x86','x64')){Case ($context+'-same-view-same-file-'+$arch) @($entry,$duplicate) $true $arch $context}
    $peer=$duplicate.Clone();$peer.icon=$otherFile;$peer.installLocation=Split-Path $otherFile
    foreach($arch in @('x86','x64')){Case ($context+'-same-view-different-file-'+$arch) @($entry,$peer) $false $arch $context 'ambiguous=competing registrations do not establish a distinct application architecture'}
    # The registry key establishes peer identity even when a stale DisplayName changed.
    $changed=$entry.Clone();$changed.view='Registry32';$changed.name=$profiles[1].name
    $changed.icon=New-FixturePE (Join-Path $x86Root $product.binaryFileName) $product.binaryProductNames[0] $product.binaryCompanyName x86
    $changed.installLocation=$x86Root
    Case ($context+'-same-key-changed-display-name') @($entry,$changed) $false x86 $context 'competing=True; effective=x64'
    # Shared user view: opposite Program Files roots, rather than view, separate the builds.
    $shared=$entry.Clone();$shared.view='Default';$rootPeer=$changed.Clone();$rootPeer.view='Default';$rootPeer.key+='-other';$rootPeer.name=$entry.name
    $rootPeer.icon=New-FixturePE (Join-Path $x86Root 'Older\application.exe') $product.name $product.publisher x86 1 '1.0.0.0';$rootPeer.installLocation=Split-Path $rootPeer.icon
    Case ($context+'-opposite-root-peer') @($shared,$rootPeer) $false x86 $context 'competing=True; effective=x64' '2.0' $true
    $quoted=$entry.Clone();$quoted.installLocation='  "'+$quoted.installLocation+'"  '
    Case ($context+'-quoted-location') @($quoted) $true x86 $context
    $reviewed=$entry.Clone();$reviewed.name=$profiles[0].name;$reviewed.publisher=$profiles[0].publisher;$reviewed.key=$profiles[0].registryKey
    $reviewed.icon=New-FixturePE (Join-Path $nativeRoot ('Reviewed\'+$profiles[0].binaryFileName)) $profiles[0].binaryProductNames[0] $profiles[0].binaryCompanyName
    $reviewed.installLocation='  "'+(Split-Path $reviewed.icon)+'"  '
    $recipe=@{name=$reviewed.name;publisher=$reviewed.publisher;architecture='x86';installContext=$context}
    Case ($context+'-quoted-reviewed-location') @($reviewed) $true x86 $context 'effective=neutral' '2.0' $false $recipe
    foreach($invalid in @('relative','drive-relative','unc','malformed')){
        $bad=$entry.Clone();$bad.installLocation=switch($invalid){'relative'{'Application'};'drive-relative'{'C:Application'};'unc'{'\\fixture.invalid\Application'};'malformed'{'"C:\App"tail'}}
        Case ($context+'-invalid-location-'+$invalid) @($bad) $false x86 $context 'ambiguous=registered install location is not a valid absolute local path'
    }
    foreach($spelling in @('declared','empty')){
        $conflict=$entry.Clone();$conflict.icon=New-FixturePE (Join-Path $x86Root 'Neutral\application.exe') $product.name $product.publisher
        $conflict.installLocation=if($spelling -eq 'declared'){$x86Root}else{''}
        $origin=if($spelling -eq 'declared'){'registration'}else{'executable'}
        Case ($context+'-root-conflict-'+$spelling) @($conflict) $false x64 $context ('rootSource='+$origin+';.*ambiguous=registry view and install root or OS bitness conflict')
    }
    if($context -eq 'user'){
        # Real user inventory uses the shared Default view; exercise it explicitly.
        $shared=$entry.Clone();$shared.view='Default'
        $sharedOther=$different.Clone();$sharedOther.view='Default'
        Case 'user-default-same-publisher-different-product' @($shared,$sharedOther) $true x86 user
        $sharedDuplicate=$duplicate.Clone();$sharedDuplicate.view='Default'
        foreach($arch in @('x86','x64')){Case ('user-default-same-view-same-file-'+$arch) @($shared,$sharedDuplicate) $true $arch user}
        $sharedPeer=$peer.Clone();$sharedPeer.view='Default'
        Case 'user-default-same-view-different-file' @($shared,$sharedPeer) $false x86 user 'ambiguous=competing registrations do not establish a distinct application architecture'
    }
}
$recipe=@{name=$unlisted.name;publisher='Fixture Publisher';architecture='x86'}
$generic=$entry.Clone();$generic.name=$recipe.name;$generic.publisher=$recipe.publisher;$generic.key='FixtureUnlistedRegistration';$generic.version='99.0'
$generic.icon=New-FixturePE (Join-Path $nativeRoot 'Generic\application.exe') $recipe.name $recipe.publisher neutral 1 '2.0.0.0';$generic.installLocation=Split-Path $generic.icon
foreach($variant in @(@('older','3.0',$false,$true),@('equal','2.0',$true,$false),@('newer','1.0',$true,$false))){
    Case ('machine-unlisted-'+$variant[0]) @($generic) $variant[2] x86 machine 'Executable version:.*2.0.0.0' $variant[1] $variant[3] $recipe
}
# Generated automatic removal uses strict mode in PSADT and has no Explain parameter.
$entry.quietUninstall='"'+$file+'" /fixture-neutral'
$system=$entry.Clone();$system.installLocation=Join-Path $env:windir 'System32\config\systemprofile\AppData\Local\Programs'
$generated=New-FactoryAutomaticUninstall @{name=$product.name;publisher=$product.publisher;architecture='x86'} @{productCode=$product.registryKey;installerType='inno'}
$inventory=ConvertTo-Json -InputObject @($system,$entry) -Depth 5 -Compress
$mock='function Get-FactoryInstalledEntries {param($Context) $items=ConvertFrom-Json '+(Quote-PS $inventory)+'; $items | ForEach-Object {$_} }'+"`r`n"
$generated=$generated.Replace('$factoryUninstall =',$mock+'$factoryUninstall =')
$strict="Set-StrictMode -Version 1`r`n"+'$ErrorActionPreference = ''Stop''' +"`r`n"+$prefix+'function Start-ADTProcess($FilePath,$ArgumentList){if($ArgumentList -ne ''/fixture-neutral''){throw ''Wrong removal candidate''};Write-Output ''STRICT_NEUTRAL_PASSED''}'+"`r`n"+$generated
[IO.File]::WriteAllText((Join-Path $Scratch 'strict-uninstall.ps1'),$strict)
ConvertTo-Json -InputObject @($cases) -Depth 5 | Set-Content (Join-Path $Scratch 'review-cases.json') -Encoding UTF8
