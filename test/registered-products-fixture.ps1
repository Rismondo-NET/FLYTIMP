param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$cases=@()
function Binary($File,$Product,$Version,$Company='CPUID',$Architecture='x64'){
    $path=Join-Path $Scratch $File
    $class='Fixture'+[guid]::NewGuid().ToString('N')
    Add-Type -TypeDefinition ('[assembly:System.Reflection.AssemblyProduct("'+$Product+'")] [assembly:System.Reflection.AssemblyCompany("'+$Company+'")] [assembly:System.Reflection.AssemblyFileVersion("'+$Version+'")] public class '+$class+' { public static void Main() {} }') -OutputAssembly $path -OutputType ConsoleApplication
    $bytes=[IO.File]::ReadAllBytes($path);$offset=[BitConverter]::ToUInt32($bytes,60)
    [BitConverter]::GetBytes([uint16]$(if($Architecture -eq 'x64'){0x8664}else{0x14c})).CopyTo($bytes,$offset+4)
    if($Architecture -eq 'x86'){[BitConverter]::GetBytes([uint32]0).CopyTo($bytes,$offset+24+208)}
    [IO.File]::WriteAllBytes($path,$bytes)
    $path
}
$cpuz=Binary 'cpuz.exe' 'CPU-Z Application' '2.1.1.0'
$hwmonitor=Binary 'HWMonitor.exe' 'CPUID Hardware Monitor' '1.6.0.0'
$cpuEntry=@{name='CPUID CPU-Z 2.11';publisher='CPUID, Inc.';key='CPUID CPU-Z_is1';view='Registry64';version='2.11';icon=$cpuz;installLocation=$Scratch}
$hwEntry=@{name='CPUID HWMonitor 1.60';publisher='CPUID, Inc.';key='CPUID HWMonitor_is1';view='Registry64';version='1.60';icon=$hwmonitor;installLocation=$Scratch}
function Case($Name,$Product,$Entries,$Target,$Eligible,$Detected,$Architecture='x64',$Release=@{}){
    $recipe=@{name=$Product;publisher='CPUID, Inc.';architecture=$Architecture}
    $q=Get-FactoryVersionQuery $recipe $null $Release
    $other=if($Product -eq 'CPUID CPU-Z'){'CPUID HWMonitor_is1'}else{'CPUID CPU-Z_is1'}
    if($q.Contains($other)){throw 'Detection embedded an unrelated registered product'}
    $mock='function Get-FactoryInstalledEntries { ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject @($Entries) -Compress -Depth 5))+' }'+"`r`n"
    $q=$q.Replace('$versions = @()',$mock+'$versions = @()')
    $rules=New-FactoryVersionRules $q $Target
    foreach($kind in @('detection','requirement')){Set-Content (Join-Path $Scratch ($Name+'-'+$kind+'.ps1')) $rules[$kind] -Encoding UTF8}
    $script:cases+=@{name=$Name;eligible=$Eligible;detected=$Detected}
}
Case 'cpu-older' 'CPUID CPU-Z' @($cpuEntry) '3.01' $true $false
Case 'cpu-equal' 'CPUID CPU-Z' @($cpuEntry) '2.11' $false $true
Case 'cpu-newer' 'CPUID CPU-Z' @($cpuEntry) '2.10' $false $true
Case 'hw-older' 'CPUID HWMonitor' @($hwEntry) '1.68' $true $false
Case 'hw-equal' 'CPUID HWMonitor' @($hwEntry) '1.60' $false $true
Case 'hw-newer' 'CPUID HWMonitor' @($hwEntry) '1.59' $false $true
Case 'absent' 'CPUID CPU-Z' @() '3.01' $false $false
Case 'wrong-architecture' 'CPUID HWMonitor' @($hwEntry) '1.68' $false $false 'x86'
Case 'native-bundle-existing-x86-profile' 'CPUID HWMonitor' @($hwEntry) '1.68' $true $false 'x86' @{applicationArchitectures=@('x64','x86')}
foreach($change in @(@{name='CPUID CPU-Z Pro 2.11'},@{publisher='Unrelated'},@{key='Other_is1'},@{version='invalid'},@{installLocation=(Join-Path $Scratch 'other')},@{icon=$hwmonitor},@{icon=(Join-Path $Scratch 'missing.exe')})){
    $entry=$cpuEntry.Clone();foreach($key in $change.Keys){$entry[$key]=$change[$key]}
    Case ('reject-'+($change.Keys -join '-')) 'CPUID CPU-Z' @($entry) '3.01' $false $false
}
# A matching filename without the reviewed binary publisher/product is insufficient.
$folder=Join-Path $Scratch 'unrelated';New-Item -ItemType Directory $folder | Out-Null
$entry=$cpuEntry.Clone();$entry.icon=Binary 'unrelated/cpuz.exe' 'CPU-Z Application' '2.1.1.0' 'Unrelated'
Case 'wrong-binary-publisher' 'CPUID CPU-Z' @($entry) '3.01' $false $false
$entry=$hwEntry.Clone();$entry.icon=Binary 'unrelated/HWMonitor.exe' 'Unrelated application' '1.6.0.0'
Case 'wrong-binary-product' 'CPUID HWMonitor' @($entry) '1.68' $false $false
# Generated removal code must carry the same metadata and choose the native payload.
$uninstall=New-FactoryAutomaticUninstall @{name='CPUID HWMonitor';publisher='CPUID, Inc.';architecture='x86'} @{productCode='CPUID HWMonitor_is1';installerType='inno';applicationArchitectures=@('x86','x64')}
if(-not $uninstall.Contains('$FactoryRegisteredProducts =') -or -not $uninstall.Contains('[Environment]::Is64BitOperatingSystem')){throw 'Removal lost registered product metadata'}
if($uninstall.Contains('CPUID CPU-Z_is1')){throw 'Removal embedded an unrelated registered product'}
$generic=Get-FactoryVersionQuery @{name='Unrelated';publisher='Other';architecture='x64'} $null @{}
. (Join-Path $PSScriptRoot 'generated-script-assertions.ps1')
$genericProducts=Get-FixtureAssignmentValue (Get-FixtureScriptAst $generic) 'FactoryRegisteredProducts'
if($genericProducts.Count){throw 'Generic detection embedded product exceptions'}
$keyOnly=@(Get-FactoryRegisteredProductData @(@{productCode='CPUID HWMonitor_is1'}))
if($keyOnly.Count -ne 1 -or $keyOnly[0].registryKey -ne 'CPUID HWMonitor_is1'){throw 'Product-code-only uninstall identity lost its profile'}
[void](New-Item -ItemType Directory (Join-Path $Scratch 'neutral'))
$neutral=$cpuEntry.Clone();$neutral.icon=Binary 'neutral/cpuz.exe' 'CPU-Z Application' '2.1.1.0' 'CPUID' 'neutral'
Case 'neutral-x86-native-registration' 'CPUID CPU-Z' @($neutral) '2.11' $false $true 'x86'
$cases | ConvertTo-Json | Set-Content (Join-Path $Scratch 'cases.json') -Encoding UTF8
