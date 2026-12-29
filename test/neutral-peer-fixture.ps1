param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $PSScriptRoot 'neutral-pe-fixture.ps1')
$source=Get-Content (Join-Path $Workspace 'catalog/evergreen.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$profiles=Get-FactoryRegisteredProductData
$product=$source.items | Where-Object {$profiles.name -notcontains $_.name} | Select-Object -First 1
$nativeRoot=Join-Path $Scratch 'Program Files';$x86Root=Join-Path $Scratch 'Program Files (x86)'
$file=New-FixturePE (Join-Path $nativeRoot 'Application\application.exe') $product.name 'Fixture Publisher'
$entry=@{name=$product.name;publisher='Fixture Publisher';key='FixtureRegistration';view='Registry64';icon=$file;installLocation=(Split-Path $file);version='2.0'}
$prefix='$env:ProgramW6432 = '+(Quote-PS $nativeRoot)+'; ${env:ProgramFiles(x86)} = '+(Quote-PS $x86Root)+'; $env:ProgramFiles = '+(Quote-PS $nativeRoot)+"`r`n"
$code='{11111111-1111-1111-1111-111111111111}'
$cases=@()
function Case($Name,$Entries,$Context,$Architecture,$Detected,$Reason){
    $q=Get-FactoryVersionQuery @{name=$product.name;publisher=$entry.publisher;architecture=$Architecture;installContext=$Context} $null @{}
    $mock='function Get-FactoryInstalledEntries {param($Context) $items=ConvertFrom-Json '+(Quote-PS (ConvertTo-Json -InputObject @($Entries) -Depth 6 -Compress))+'; $items | ForEach-Object {$_} }'+"`r`n"
    # Only the OS MSI API is simulated; emitted MSI ordering, version and architecture checks run unchanged.
    $mock+=@'
$fixtureInstaller=[pscustomobject]@{}
$fixtureInstaller | Add-Member ScriptMethod ProductInfo {param($Code,$Property) switch($Property){'AssignmentType' {'1'} 'LocalPackage' {'inert.msi'} 'VersionString' {'2.0'}}}
function Get-FactoryMsiArchitecture($Path){'x86'}
function Get-FactoryInstalledMsiEvidence {param($ProductCode,$Installer,$Context,$UserSid) @{architecture='x86';version='2.0'}}
'@
    $q=$q.Replace('New-Object -ComObject WindowsInstaller.Installer','$fixtureInstaller').Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','[void]0')
    $q=$q.Replace('$versions = @()',$mock+"`r`n"+'$versions = @()')
    $rules=New-FactoryVersionRules ($prefix+$q) '2.0' -Context $Context
    foreach($kind in @('detection','requirement')){[IO.File]::WriteAllText((Join-Path $Scratch ($Name+'-'+$kind+'.ps1')),$rules[$kind])}
    $script:cases+=@{name=$Name;detected=$Detected;reason=$Reason}
}
foreach($context in @('machine','user')){
    $current=$entry.Clone();if($context -eq 'user'){$current.view='Default'}
    foreach($kind in @('ico','empty','msi-no-location','msi-location')){
        $peer=$current.Clone();$peer.key='FixtureOtherRegistration';$peer.view=if($context -eq 'user'){'Default'}else{'Registry32'}
        $peer.installLocation=Join-Path $x86Root 'Application';$peer.icon=if($kind -eq 'ico'){Join-Path $peer.installLocation 'application.ico'}else{''}
        if($kind -like 'msi-*'){$peer.key=$code;$peer.windowsInstaller=1}
        if($kind -eq 'msi-no-location'){$peer.installLocation=''}
        foreach($arch in @('x86','x64')){
            $ambiguous=$context -eq 'user' -and $kind -eq 'msi-no-location'
            $reason=if($ambiguous){'ambiguous=competing registrations do not establish a distinct application architecture'}else{'competing=True; effective=x64'}
            $detected=(-not $ambiguous -and ($arch -eq 'x64' -or $kind -like 'msi-*')) -or ($ambiguous -and $arch -eq 'x86')
            Case ($context+'-peer-'+$kind+'-'+$arch) @($current,$peer) $context $arch $detected $reason
            if(($kind -eq 'ico' -and $arch -eq 'x64') -or ($context -eq 'machine' -and $kind -eq 'msi-no-location' -and $arch -eq 'x86')){Case ($context+'-peer-first-'+$kind+'-'+$arch) @($peer,$current) $context $arch $detected $reason}
        }
    }
    foreach($shape in @('missing','uninstaller','unrelated')){
        $broken=$current.Clone();$broken.key='BrokenSibling';$broken.view=if($context -eq 'user'){'Default'}else{'Registry32'}
        $broken.installLocation=Join-Path $x86Root 'Broken'
        $broken.icon=switch($shape){
            'missing' {Join-Path $broken.installLocation 'absent.exe'}
            'uninstaller' {New-FixturePE (Join-Path $broken.installLocation 'uninsVendor.exe') $product.name 'Fixture Publisher'}
            'unrelated' {New-FixturePE (Join-Path $broken.installLocation 'other.exe') 'Other Application' 'Unrelated'}
        }
        foreach($arch in @('x86','x64')){
            Case ($context+'-broken-sibling-'+$shape+'-'+$arch) @($broken,$current) $context $arch ($arch -eq 'x64') 'competing=True; effective=x64'
        }
    }
    # MSI icons are often cached outside InstallLocation; the declared folder is peer evidence.
    foreach($shape in @('cached-msi','cached-msi-conflict','cached-msi-invalid')){
        $peer=$current.Clone();$peer.key=$code;$peer.windowsInstaller=1
        $peer.view=if($context -eq 'user'){'Default'}else{'Registry32'}
        $peer.icon=Join-Path $Scratch ('Installer\'+$code+'\ProductIcon.exe')
        $peer.installLocation=Join-Path $x86Root 'Application'
        if($shape -eq 'cached-msi-conflict'){$peer.view='Registry32';$peer.installLocation=$nativeRoot}
        if($shape -eq 'cached-msi-invalid'){$peer.installLocation='C:Application'}
        foreach($arch in @('x86','x64')){
            $ambiguous=$shape -ne 'cached-msi'
            $reason=if($ambiguous){'ambiguous=competing registrations do not establish a distinct application architecture'}else{'competing=True; effective=x64'}
            Case ($context+'-peer-'+$shape+'-'+$arch) @($current,$peer) $context $arch (-not $ambiguous -or $arch -eq 'x86') $reason
        }
    }
    # Containment remains mandatory for the executable whose installation is being verified.
    $outside=$current.Clone();$outside.installLocation=Join-Path $nativeRoot 'OtherApplication'
    foreach($arch in @('x86','x64')){Case ($context+'-verified-outside-location-'+$arch) @($outside) $context $arch $false 'ambiguous=executable is outside the registered install location'}
    $slash=$current.Clone();$slash.installLocation=$slash.installLocation.Replace('\','/')
    Case ($context+'-forward-slash-location') @($slash) $context x86 $true 'effective=neutral'
    # A conflicting peer retains its architecture evidence, even without an icon.
    $conflict=$current.Clone();$conflict.key+='-peer';$conflict.view='Registry32';$conflict.icon=''
    Case ($context+'-iconless-conflicting-peer') @($current,$conflict) $context x86 $false 'ambiguous=competing registrations do not establish a distinct application architecture'
    # Verify the bundle through the real generated automatic-removal path under PSADT strict mode.
    $bundle=$current.Clone();$bundle.bundleProviderKey='fixture-bundle';$bundle.quietUninstall='"'+$file+'" /fixture-bundle'
    $generated=New-FactoryAutomaticUninstall @{name=$entry.name;publisher=$entry.publisher;architecture='x86';installContext=$context} @{productCode=$entry.key;installerType='burn'}
    $mock='function Get-FactoryInstalledEntries {param($Context) ConvertFrom-Json '+(Quote-PS (ConvertTo-Json $bundle -Depth 5 -Compress))+' }'+"`r`n"
    $mock+='function Get-FactoryDependencyProviders {param($Context) @{productCode='+(Quote-PS $code)+';dependents=@(''fixture-bundle'')} }'+"`r`n"
    $mock+='function Get-FactoryInstalledMsiEvidence {param($ProductCode,$Installer,$Context,$UserSid) @{name='+(Quote-PS $entry.name)+';publisher='+(Quote-PS $entry.publisher)+';version=''2.0'';architecture=''x86''} }'+"`r`n"
    $mock+='function Test-FactoryTokenElevated {$false}'+"`r`n"
    $mock+='function Start-ADTProcess($FilePath,$ArgumentList){if($ArgumentList -ne ''/fixture-bundle''){throw ''Wrong removal candidate''};Write-Output ''STRICT_BUNDLE_PASSED''}'+"`r`n"
    $generated=$generated.Replace('$factoryUninstall =',$mock+'$factoryUninstall =')
    [IO.File]::WriteAllText((Join-Path $Scratch ($context+'-strict-bundle.ps1')),("Set-StrictMode -Version 1`r`n"+'$ErrorActionPreference = ''Stop''' +"`r`n"+$generated))
}
ConvertTo-Json -InputObject @($cases) -Depth 5 | Set-Content (Join-Path $Scratch 'peer-cases.json') -Encoding UTF8
