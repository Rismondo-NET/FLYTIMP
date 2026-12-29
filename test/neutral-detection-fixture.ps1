param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $PSScriptRoot 'neutral-pe-fixture.ps1')
$products=Get-Content (Join-Path $Workspace 'catalog/registered-products.json') -Raw | ConvertFrom-Json
$product=$products[0]
$identity=@(@{name=$product.name;publisher=$product.publisher})
$nativeRoot=Join-Path $Scratch 'Program Files';$x86Root=Join-Path $Scratch 'Program Files (x86)'
$env:ProgramW6432=$nativeRoot;${env:ProgramFiles(x86)}=$x86Root;$env:ProgramFiles=$nativeRoot
$file=New-FixturePE (Join-Path $nativeRoot ('Application\'+$product.binaryFileName)) $product.binaryProductNames[0] $product.binaryCompanyName
$entry=@{name=$product.name;publisher=$product.publisher;key=$product.registryKey;icon=$file;installLocation=(Split-Path $file);view='Registry64';version='2.0'}
function Check($Value,$Message){if(-not $Value){throw $Message}}
# Literal policy table, independent of the implementation. Every row is crossed with all recipe targets.
$rows=@(
    @($true,'Registry64','native','both'),@($true,'Registry64','x86','error'),@($true,'Registry64','custom','both'),
    @($true,'Registry32','native','error'),@($true,'Registry32','x86','x86'),@($true,'Registry32','custom','x86'),
    @($true,'Default','native','both'),@($true,'Default','x86','x86'),@($true,'Default','custom','both'),
    @($true,'','native','both'),@($true,'','x86','x86'),@($true,'','custom','error'),
    @($false,'Registry64','native','error'),@($false,'Registry64','x86','error'),@($false,'Registry64','custom','error'),
    @($false,'Registry32','native','x86'),@($false,'Registry32','x86','x86'),@($false,'Registry32','custom','x86'),
    @($false,'Default','native','x86'),@($false,'Default','x86','x86'),@($false,'Default','custom','x86'),
    @($false,'','native','x86'),@($false,'','x86','x86'),@($false,'','custom','x86')
)
$originalMatcher=${function:Test-FactoryArchitectureMatch};$matcher=$originalMatcher.ToString().Replace('[Environment]::Is64BitOperatingSystem','$FixtureHost64')
Set-Item function:Test-FactoryArchitectureMatch ([scriptblock]::Create($matcher))
$count=0
foreach($row in $rows){foreach($target in @('x86','x64','arm64')){
    $FixtureHost64=$row[0];${env:ProgramFiles(x86)}=if($FixtureHost64){$x86Root}else{$nativeRoot};$probe=$entry.Clone();$probe.view=$row[1]
    $probe.installLocation=switch($row[2]){'native'{$nativeRoot};'x86'{if($FixtureHost64){$x86Root}else{$nativeRoot}};'custom'{Join-Path $Scratch 'custom'}}
    $path=Join-Path $probe.installLocation $product.binaryFileName
    $threw=$false;$actual=$false
    try{$actual=Test-FactoryArchitectureMatch neutral $target -Registration $probe -Path $path}catch{Check ($_.Exception.Message -match 'configure an explicit detection probe') $_.Exception.Message;$threw=$true}
    $wantError=$row[3] -eq 'error' -or $target -eq 'arm64'
    $wantMatch=-not $wantError -and ($target -eq 'x86' -or $row[3] -eq 'both')
    Check ($threw -eq $wantError -and [bool]$actual -eq $wantMatch) ('Matrix '+($row -join '/')+'/'+$target+' returned '+$actual+' error='+$threw)
    $count++
}}
$FixtureHost64=$true;${env:ProgramFiles(x86)}=$x86Root
foreach($flags in @(@(0,'x86'),@(1,'neutral'),@(3,'x86'),@(0x20001,'x86'),@(0x20003,'x86'),@(0x20000,'x86'))){
    $path=New-FixturePE (Join-Path $Scratch ('flags-'+$flags[0]+'.exe')) $product.name $product.publisher neutral $flags[0]
    Check ((Get-FactoryPEArchitecture $path) -eq $flags[1]) ('CLR flags '+$flags[0])
    $info=[Diagnostics.FileVersionInfo]::GetVersionInfo($path)
    Check ($info.ProductName -eq $product.name -and $info.FileMajorPart -eq 2) 'Synthetic version resource is unreadable'
}
foreach($arch in @('x86','x64','arm64','arm64ec','arm64x')){
    $path=New-FixturePE (Join-Path $Scratch ($arch+'.exe')) $product.name $product.publisher $arch
    Check ((Get-FactoryPEArchitecture $path) -eq $arch) ('Native PE '+$arch)
    foreach($target in @('x86','x64','arm64')){
        $want=($target -eq $arch) -or ($target -eq 'arm64' -and $arch -in @('arm64ec','arm64x'))
        Check ((Test-FactoryArchitectureMatch $arch $target -Registration $entry -Path $file) -eq $want) ('Native mismatch '+$arch+'/'+$target)
    }
}
foreach($target in @('x86','x64','arm64')){Check (-not (Test-FactoryArchitectureMatch neutral $target)) 'Strict neutral matching was weakened'}
Set-Item function:Test-FactoryArchitectureMatch $originalMatcher
$boundary=$entry.Clone();$boundary.view='Default';$boundary.installLocation=$x86Root+'-other'
Check (Test-FactoryArchitectureMatch neutral x64 -Registration $boundary -Path (Join-Path $boundary.installLocation $product.binaryFileName)) 'Program Files prefix matched a sibling directory'
$outside=$false
try{[void](Test-FactoryArchitectureMatch neutral x86 -Registration $entry -Path (Join-Path ($entry.installLocation+'-other') $product.binaryFileName))}catch{$outside=$_.Exception.Message -match 'outside the registered install location'}
Check $outside 'Neutral executable escaped the registered install folder'
$cases=@()
function Case($Name,$Entries,$Target='2.0',$Detected=$true,$Eligible=$false,$Architecture='x86',$Context='machine',$ExplainPattern='Registered neutral architecture:.*view=Registry64; installRoot=native64;.*effective=neutral; expected=x86'){
    $recipe=@{name=$product.name;publisher=$product.publisher;architecture=$Architecture;installContext=$Context}
    $q=Get-FactoryVersionQuery $recipe $null @{}
    $mock='function Get-FactoryInstalledEntries {param($Context) $items=ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject @($Entries) -Depth 6 -Compress))+'; $items | ForEach-Object {$_} }'+"`r`n"
    $q=$q.Replace('$versions = @()',$mock+'$versions = @()')
    $prefix='$env:ProgramW6432 = '+(Quote-PS $nativeRoot)+'; ${env:ProgramFiles(x86)} = '+(Quote-PS $x86Root)+'; $env:ProgramFiles = '+(Quote-PS $nativeRoot)+"`r`n"
    $rules=New-FactoryVersionRules ($prefix+$q) $Target -Context $Context
    foreach($kind in @('detection','requirement')){[IO.File]::WriteAllText((Join-Path $Scratch ($Name+'-'+$kind+'.ps1')),$rules[$kind])}
    $script:cases+=@{name=$Name;detected=$Detected;eligible=$Eligible;explain=$ExplainPattern}
}
foreach($context in @('machine','user')){
    Case ($context+'-incident-equal') @($entry) '2.0' $true $false x86 $context
    Case ($context+'-incident-older') @($entry) '3.0' $false $true x86 $context
    Case ($context+'-incident-newer') @($entry) '1.0' $true $false x86 $context
    Case ($context+'-neutral-x64') @($entry) '2.0' $true $false x64 $context 'effective=neutral; expected=x64'
    Case ($context+'-arm64-neutral') @($entry) '2.0' $false $false arm64 $context 'ambiguous=neutral managed metadata does not establish the requested native architecture'
    foreach($flag in @(3,0x20001,0x20003)){
        $flagEntry=$entry.Clone();$flagEntry.icon=Join-Path $Scratch ('flags-'+$flag+'.exe');$flagEntry.installLocation=$Scratch
        Case ($context+'-flag-'+$flag+'-x86') @($flagEntry) '2.0' $true $false x86 $context 'Executable version:'
        Case ($context+'-flag-'+$flag+'-x64') @($flagEntry) '2.0' $false $false x64 $context 'Skipping .*architecture x86 differs from x64'
    }
    $wrong=$entry.Clone();$wrong.icon=Join-Path $Scratch 'x64.exe';$wrong.installLocation=$Scratch
    Case ($context+'-native-x64-rejected') @($wrong) '2.0' $false $false x86 $context 'Skipping .*architecture x64 differs from x86'
    $wrong=$entry.Clone();$wrong.view='Registry32';$wrong.installLocation=$Scratch;$wrong.icon=$file
    Case ($context+'-view32-x64-rejected') @($wrong) '2.0' $false $false x64 $context 'Registered neutral architecture:.*view=Registry32;.*effective=x86; expected=x64'
    $wrong=$entry.Clone();$wrong.view='Registry32'
    Case ($context+'-conflicting-evidence') @($wrong) '2.0' $false $false x86 $context 'ambiguous=registry view and install root or OS bitness conflict'
    $wrong=$entry.Clone();$wrong.view='';$wrong.installLocation=$Scratch
    Case ($context+'-insufficient-evidence') @($wrong) '2.0' $false $false x86 $context 'ambiguous=registry view and Program Files evidence are unavailable'
    $wrong=$entry.Clone();$wrong.view='Default';$wrong.installLocation=$x86Root;$wrong.icon=New-FixturePE (Join-Path $x86Root $product.binaryFileName) $product.binaryProductNames[0] $product.binaryCompanyName
    Case ($context+'-root32-x64-rejected') @($wrong) '2.0' $false $false x64 $context 'installRoot=x86;.*effective=x86; expected=x64'
    $native32=$entry.Clone();$native32.view='Registry32';$native32.version='1.0';$native32.icon=New-FixturePE (Join-Path $x86Root ('older\'+$product.binaryFileName)) $product.binaryProductNames[0] $product.binaryCompanyName x86;$native32.installLocation=Split-Path $native32.icon
    Case ($context+'-side-by-side-x86') @($entry,$native32) '2.0' $false $true x86 $context 'competing=True; effective=x64; expected=x86'
    Case ($context+'-side-by-side-x64') @($entry,$native32) '2.0' $true $false x64 $context 'competing=True; effective=x64; expected=x64'
}
$systemPeer=$native32.Clone();$systemPeer.installLocation=Join-Path $env:windir 'System32\config\systemprofile\AppData\Local\Programs'
Case 'machine-system-profile-is-not-a-peer' @($entry,$systemPeer) '2.0' $true $false x86 machine 'competing=False; effective=neutral; expected=x86'
# An automatic-uninstall candidate subset must still see the other registered build.
$peerDifferentKey=$native32.Clone();$peerDifferentKey.key+='-other';$peerDifferentKey.publisher=' '+$peerDifferentKey.publisher+' '
$fixtureInventory=@($entry,$peerDifferentKey)
function Get-FactoryInstalledEntries {param($Context) $fixtureInventory}
$versions=@(Get-FactoryRegisteredVersions -Identities $identity -Profiles $products -Architecture x86 -Entries @($entry))
Check ($versions.Count -eq 0) 'Single-candidate verification lost competing registration evidence'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mine=$entry.Clone();$mine.view='Default';$mine.installLocation=$Scratch;$mine.context='user';$mine.userSid=$sid
$other=$native32.Clone();$other.context='user';$other.userSid='another-user'
$machine=$native32.Clone();$machine.context='machine'
Case 'user-other-scope-is-not-a-peer' @($mine,$other,$machine) '2.0' $true $false x86 user 'competing=False; effective=neutral; expected=x86'
$userPeer=$mine.Clone();$userPeer.key+='-other'
$userPeer.icon=New-FixturePE (Join-Path $Scratch ('another\'+$product.binaryFileName)) $product.binaryProductNames[0] $product.binaryCompanyName
Case 'user-ambiguous-peers' @($mine,$userPeer) '2.0' $false $false x86 user 'ambiguous=competing registrations do not establish a distinct application architecture'
$fixtureInventory=@($mine,$other,$machine)
$versions=@(Get-FactoryRegisteredVersions -Identities $identity -Profiles $products -Architecture x86 -Entries @($mine) -Context user)
Check ($versions.Count -eq 1) 'User candidate peer inventory crossed a scope boundary'
# Execute generated selection with an inert process boundary; no fixture executable is started.
$entry.quietUninstall='"'+$entry.icon+'" /fixture-neutral'
$native32.quietUninstall='"'+$native32.icon+'" /fixture-x86'
$fixtureInventory=@($entry,$native32)
$generated=New-FactoryAutomaticUninstall @{name=$product.name;publisher=$product.publisher;architecture='x86'} @{productCode=$product.registryKey;installerType='inno'}
$generated=$generated.Replace('$factoryUninstall =', 'function Get-FactoryInstalledEntries {param($Context) $fixtureInventory}'+"`r`n"+'$factoryUninstall =')
$script:removalArguments=''
function Start-ADTProcess($FilePath,$ArgumentList){$script:removalArguments=$ArgumentList}
& ([scriptblock]::Create($generated))
Check ($script:removalArguments -eq '/fixture-x86') 'Generated automatic removal selected the neutral 64-bit peer'
ConvertTo-Json -InputObject @($cases) -Depth 5 | Set-Content (Join-Path $Scratch 'neutral-cases.json') -Encoding UTF8
Write-Output ('NEUTRAL_MATRIX_PASSED '+$count)
