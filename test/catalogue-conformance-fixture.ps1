param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $PSScriptRoot 'generated-script-assertions.ps1')
$products=Get-Content -LiteralPath (Join-Path $Workspace 'catalog/registered-products.json') -Raw | ConvertFrom-Json
$cases=@();$index=0
function Binary($Folder,$Entry,$Product,$Architecture){
    [void](New-Item -ItemType Directory -Path $Folder -Force)
    $path=Join-Path $Folder $Entry.binaryFileName
    $class='Fixture'+[guid]::NewGuid().ToString('N')
    Add-Type -TypeDefinition ('[assembly:System.Reflection.AssemblyProduct("'+$Product.Replace('"','\"')+'")] [assembly:System.Reflection.AssemblyCompany("'+$Entry.binaryCompanyName.Replace('"','\"')+'")] [assembly:System.Reflection.AssemblyFileVersion("2.3.4.5")] public class '+$class+' { public static void Main() {} }') -OutputAssembly $path -OutputType ConsoleApplication
    $bytes=[IO.File]::ReadAllBytes($path);$offset=[BitConverter]::ToUInt32($bytes,60)
    $machine=switch($Architecture){'x86'{0x14c};'x64'{0x8664};'arm64'{0xAA64};default{0x14c}}
    [BitConverter]::GetBytes([uint16]$machine).CopyTo($bytes,$offset+4)
    if($Architecture -ne 'neutral'){[BitConverter]::GetBytes([uint32]0).CopyTo($bytes,$offset+24+208)}
    [IO.File]::WriteAllBytes($path,$bytes);$path
}
function Case($Entry,$Recipe,$Release,$Installed,$Name,$Detected,$Eligible,$Host64=$true){
    $selected=@(Get-FactoryRegisteredProductData @(@{name=$Recipe.name;publisher=$Recipe.publisher},@{productCode=$Release.productCode}))
    if($selected.Count -ne 1 -or $selected[0].registryKey -cne $Entry.registryKey){throw ('Generator did not select '+$Entry.registryKey)}
    $q=Get-FactoryVersionQuery $Recipe $null $Release
    $embedded=Get-FixtureAssignmentValue (Get-FixtureScriptAst $q) 'FactoryRegisteredProducts'
    if($embedded.Count -ne 1 -or $embedded[0].registryKey -cne $Entry.registryKey){throw 'Generated script lost the reviewed identity'}
    $mock='function Get-FactoryInstalledEntries { $rows = ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject @($Installed) -Compress -Depth 5))+'; foreach($row in $rows){$row} }'+"`r`n"
    $q=$q.Replace('$versions = @()',$mock+'$versions = @()').Replace('[Environment]::Is64BitOperatingSystem','$FixtureHost64')
    $q='$FixtureHost64 = $'+$Host64.ToString().ToLowerInvariant()+"`r`n"+$q
    $rules=New-FactoryVersionRules $q $Release.version
    $id='case-'+$script:index;$script:index++
    foreach($kind in @('detection','requirement')){Set-Content -LiteralPath (Join-Path $Scratch ($id+'-'+$kind+'.ps1')) $rules[$kind] -Encoding UTF8}
    $script:cases+=@{id=$id;name=$Entry.name+' / '+$Name;detected=$Detected;eligible=$Eligible}
}
foreach($entry in $products){
    foreach($identity in @(@{name=$entry.name;publisher=$entry.publisher},@{productCode=$entry.registryKey})){
        $selected=@(Get-FactoryRegisteredProductData @($identity))
        if($selected.Count -ne 1 -or $selected[0].registryKey -cne $entry.registryKey){throw 'Catalogue identity cannot select itself'}
    }
    $architectures=if($entry.installer.applicationArchitectures){@($entry.installer.applicationArchitectures)}else{@('x86','x64','arm64')}
    foreach($architecture in $architectures){foreach($product in $entry.binaryProductNames){
        $folder=Join-Path $Scratch ('binary-'+$index)
        $file=Binary $folder $entry $product $architecture
        $recipe=@{name=$entry.name;publisher=$entry.publisher;architecture=$architecture}
        $release=@{productCode=$entry.registryKey;version='5.7';appsAndFeaturesEntries=@(@{DisplayName=$entry.name;Publisher=$entry.publisher;ProductCode=$entry.registryKey})}
        $installed=@{name=$entry.name+' 5.7';publisher=$entry.publisher;key=$entry.registryKey;view=$(if($architecture -eq 'x86'){'Registry32'}else{'Registry64'});version='5.7';icon=$file;installLocation=$folder}
        if($entry.versionSource -ne 'registration'){throw 'Add version-source fixture semantics for the new schema enum'}
        Case $entry $recipe $release $installed ($architecture+' target') $true $false
        $older=$installed.Clone();$older.version='5.6';Case $entry $recipe $release $older ($architecture+' older') $false $true
        $next=$release.Clone();$next.version='v5.8'
        $sibling=$installed.Clone();$sibling.key='StaleSibling';$sibling.icon=Join-Path $folder 'missing.exe'
        $installed.version='v5.7 vendor suffix';Case $entry $recipe $next @($sibling,$installed) ($architecture+' predecessor with broken sibling') $false $true
        $installed.version='5.8.windows.1';Case $entry $recipe $next @($sibling,$installed) ($architecture+' target with broken sibling') $true $false
        $installed.version='vendor version';Case $entry $recipe $next @($sibling,$installed) ($architecture+' unparseable version') $false $false
        $installed.version='5.7'
        $different=$installed.Clone();$different.name='Unrelated product 5.7';$different.publisher='Unrelated publisher';$different.key='Unrelated_key'
        Case $entry $recipe $release $different ($architecture+' different product') $false $false
        $differentMetadata=$installed.Clone();$differentFolder=Join-Path $folder 'different-product';$differentMetadata.icon=Binary $differentFolder $entry ($entry.binaryProductNames[0]+' unrelated') $architecture;$differentMetadata.installLocation=$differentFolder
        Case $entry $recipe $release $differentMetadata ($architecture+' different binary product') $false $false
        $wrong=$installed.Clone();$wrongFolder=Join-Path $folder 'wrong';$wrong.icon=Binary $wrongFolder $entry $product $(if($architecture -eq 'x86'){'x64'}else{'x86'});$wrong.installLocation=$wrongFolder
        Case $entry $recipe $release $wrong ($architecture+' undeclared architecture') $false $false
        $neutral=$installed.Clone();$neutralFolder=Join-Path $folder 'neutral';$neutral.icon=Binary $neutralFolder $entry $product 'neutral';$neutral.installLocation=$neutralFolder;$neutral.view='Registry64'
        Case $entry $recipe $release $neutral ($architecture+' neutral managed payload') ($architecture -ne 'arm64') $false
        if($entry.installer.applicationArchitectures){
            $bundleRecipe=@{name=$entry.name;publisher=$entry.publisher;architecture='x86'}
            $bundleRelease=$release.Clone();$bundleRelease.applicationArchitectures=@($entry.installer.applicationArchitectures)
            Case $entry $bundleRecipe $bundleRelease $installed ('installer payload '+$architecture) $true $false ($architecture -eq 'x64')
            Case $entry $bundleRecipe $bundleRelease $older ('installer older '+$architecture) $false $true ($architecture -eq 'x64')
            Case $entry $bundleRecipe $bundleRelease $different ('installer different '+$architecture) $false $false ($architecture -eq 'x64')
            Case $entry $bundleRecipe $bundleRelease $differentMetadata ('installer different binary '+$architecture) $false $false ($architecture -eq 'x64')
            Case $entry $bundleRecipe $bundleRelease $wrong ('installer undeclared '+$architecture) $false $false ($architecture -eq 'x64')
        }
    }}
}
ConvertTo-Json -InputObject @($cases) -Depth 5 | Set-Content -LiteralPath (Join-Path $Scratch 'cases.json') -Encoding UTF8
