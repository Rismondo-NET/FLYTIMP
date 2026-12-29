param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
$fixtureClock=[Diagnostics.Stopwatch]::StartNew();$fixtureCpu=[Diagnostics.Process]::GetCurrentProcess().TotalProcessorTime.TotalSeconds
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $PSScriptRoot 'neutral-pe-fixture.ps1')
$profiles=Get-Content (Join-Path $Workspace 'catalog/registered-products.json') -Raw -Encoding UTF8 | ConvertFrom-Json
# Other registry keys cannot apply to this synthetic registration.
$probeProfiles=@($profiles | Where-Object {$_.registryKey -ieq 'FixtureRegistration'})
# Probe precisely the body selected for the generated machine script.
if((Get-FactoryDetectionFunction 'Get-FactoryRegisteredVersions') -cne ${function:Get-FactoryRegisteredVersionsMachine}.ToString()){throw 'Generated machine registration helper differs from the probed body'}
# Only the encoded identities are evaluated from each generated query. Other tests
# execute complete emitted helpers and reviewed metadata, including SYSTEM goldens.
function Get-FactoryDetectionFunction {param($Name,$Context='machine');''}
function Get-FactoryRegisteredProductData {param($Identities)}
# Only empty metadata serialization is constant; every identity still uses the
# production JSON encoder with its original catalogue strings and publisher.
$emptyJson=ConvertTo-FactoryJsonExpression @();$originalJson=${function:ConvertTo-FactoryJsonExpression}
function ConvertTo-FactoryJsonExpression($Value){
    if($Value -is [array] -and $Value.Count -eq 0){return $emptyJson}
    & $originalJson -Value $Value
}
$nameCache=[Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal);$originalName=${function:Convert-FactoryProductName}
function Convert-FactoryProductName {param([string]$Value);if(-not $nameCache.ContainsKey($Value)){$nameCache[$Value]=& $originalName $Value};$nameCache[$Value]}
$file=Join-Path $Scratch 'application.exe';$nativeFile=Join-Path $Scratch 'native.exe';$count=0
$identityPrefix='$identities = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('''
$identitySuffix="')) | ConvertFrom-Json"
function Get-FactoryInstalledEntries {$script:fixtureEntry}
$originalArchitecture=${function:Get-FactoryPEArchitecture};$architectureCache=@{}
function Get-FactoryPEArchitecture {param([string]$Path)
    if(-not $architectureCache.ContainsKey($Path)){$architectureCache[$Path]=& $originalArchitecture $Path}
    $architectureCache[$Path]
}
function Test-CatalogueGroup($Group){
    # A bounded synthetic suite resource contains each complete product-name phrase.
    # This is valid generic binary identity evidence for every member, so the SAME
    # immutable images can serve the whole group. A trailing marker prevents another
    # locale-suffix normalization pass from removing the last member's suffix.
    $binaryName=(@($Group | ForEach-Object {Convert-FactoryProductName $_.name}) -join ' ')+' #'
    [void](New-FixturePE $file $binaryName 'Fixture Publisher' neutral)
    [void](New-FixturePE $nativeFile $binaryName 'Fixture Publisher' x64)
    $neutralInfo=[Diagnostics.FileVersionInfo]::GetVersionInfo($file);$nativeInfo=[Diagnostics.FileVersionInfo]::GetVersionInfo($nativeFile)
    if($nativeInfo.ProductName -cne $neutralInfo.ProductName -or $nativeInfo.CompanyName -cne $neutralInfo.CompanyName -or $nativeInfo.FileVersion -cne $neutralInfo.FileVersion){throw 'Native counterpart must have identical usable identity and version metadata'}
    # No image changes during the group; every new image uses the production parser.
    $architectureCache.Clear()
    foreach($item in $Group){
        $publisher=if($item.publisher){$item.publisher}else{'Fixture Publisher'}
        $recipe=@{name=$item.name;publisher=$publisher;architecture='x86'}
        $q=Get-FactoryVersionQuery $recipe $null @{type='exe';installerType='inno'}
        $start=$q.LastIndexOf('$identities = ')
        if($start -lt 0){throw ('No registration query generated for '+$item.id)}
        $line=$q.Substring($start).Split([char]10)[0].TrimEnd([char]13)
        # Assert every generated wrapper byte, then run its invariant decoder without
        # compiling a new scriptblock for each base64 literal. Compare actual emitted
        # execution as a control in every image group, including duplicate controls.
        if(-not $line.StartsWith($identityPrefix,[StringComparison]::Ordinal) -or -not $line.EndsWith($identitySuffix,[StringComparison]::Ordinal)){throw 'Generated identity decoder changed'}
        $encoded=$line.Substring($identityPrefix.Length,$line.Length-$identityPrefix.Length-$identitySuffix.Length)
        if($encoded -cnotmatch '\A[A-Za-z0-9+/]*={0,2}\z'){throw 'Generated identity payload is not a base64 literal'}
        $identities=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
        if($item -eq $Group[0] -or $controls.Contains($item)){
            $emitted=Invoke-Expression ($line.Substring('$identities = '.Length))
            if((ConvertTo-Json -InputObject @($emitted) -Depth 5 -Compress) -cne (ConvertTo-Json -InputObject @($identities) -Depth 5 -Compress)){throw 'Decoded identities differ from emitted script execution'}
        }
        $registered=@{name=$item.name;publisher=$publisher;key='FixtureRegistration';view='Registry64';installLocation=$Scratch;icon=$file;version='2.0'}
        $script:fixtureEntry=$registered
        foreach($target in @('2.0','3.0')){
            $release=@{version=$target;installArgs=('/silent /release='+$target)}
            $argsForCommand=Get-FactoryInstallArguments $recipe $release 'exe'
            if(-not (New-FactoryExeInstallCommand 'Installer.exe' $argsForCommand).Contains($release.installArgs)){throw ('Wrong release arguments for '+$item.id)}
        }
        $versions=@(Get-FactoryRegisteredVersionsMachine -Identities $identities -Architecture x86 -Profiles $probeProfiles)
        if($versions.Count -ne 1 -or [version]$versions[0] -ne [version]'2.0.0.0'){throw ('Neutral installation not detected: '+$item.id)}
        $registered.icon=$nativeFile
        $versions=@(Get-FactoryRegisteredVersionsMachine -Identities $identities -Architecture x86 -Profiles $probeProfiles)
        if($versions.Count){throw ('Contradicting native installation accepted: '+$item.id)}
        $script:count++
    }
    if($architectureCache.Count -ne 2){throw 'Both immutable PE images must be inspected in each group'}
}
# Every raw catalogue entry maps to its production-normalized decision identity.
# Provider/ID/version/locale do not enter this EXE/Inno registration query. Key,
# scope, view/root, image flags and target version are identical synthetic inputs.
$identitiesSeen=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
$representatives=New-Object 'Collections.Generic.List[object]'
$controls=New-Object 'Collections.Generic.List[object]';$controlled=@{};$covered=0
foreach($sourceFile in @((Join-Path $Workspace 'catalog/evergreen.json'),(Join-Path $Scratch 'fixture.json'))){
    $source=Get-Content $sourceFile -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach($item in $source.items){
        $name=Convert-FactoryProductName $item.name
        $publisher=if($item.publisher){$item.publisher.Trim().ToLowerInvariant()}else{'fixture publisher'}
        $identity=$name.Length.ToString()+':'+$name+$publisher+'|exe/inno'
        if(-not $identitiesSeen.ContainsKey($identity)){
            $identitiesSeen[$identity]=$item;$representatives.Add($item)
        }elseif($controls.Count -lt 8 -and -not $controlled.ContainsKey($identity)){
            # Deterministic duplicate controls execute the original raw strings too.
            $controls.Add($item);$controlled[$identity]=$true
        }
        $covered++
    }
}
if($controls.Count -ne 8){throw 'Expected eight distinct duplicate-identity controls'}
$group=New-Object 'Collections.Generic.List[object]';$size=0
foreach($item in @($representatives.ToArray())+@($controls.ToArray())){
    # Keep version-resource nodes well below their 16-bit byte-length bound.
    $length=(Convert-FactoryProductName $item.name).Length+1
    if($group.Count -and ($size+$length -gt 12000 -or $group.Count -ge 512)){Test-CatalogueGroup $group;$group.Clear();$size=0}
    $group.Add($item);$size+=$length
}
if($group.Count){Test-CatalogueGroup $group}
if($count -ne $representatives.Count+$controls.Count){throw 'Deduplicated endpoint evaluation count differs'}
Write-Output ('CATALOGUE_NEUTRAL_PASSED '+$covered+'; distinct='+$representatives.Count+'; controls='+$controls.Count+'; evaluated='+$count)
Write-Output ('CATALOGUE_NEUTRAL_METRICS '+(ConvertTo-Json -Compress @{wallSeconds=$fixtureClock.Elapsed.TotalSeconds;cpuSeconds=([Diagnostics.Process]::GetCurrentProcess().TotalProcessorTime.TotalSeconds-$fixtureCpu)}))
