param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$cases=@();$code='{11111111-1111-1111-1111-111111111111}'
$cached=Join-Path $Scratch 'inert.msi';[IO.File]::WriteAllText($cached,'inert identity')
$mock=@'
$fixtureSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Product($Context,$Sid,$Version){
    $p=[pscustomobject]@{Context=$Context;UserSid=$Sid;ProductCode='{11111111-1111-1111-1111-111111111111}';values=@{State='5';ProductName='Fixture';Publisher='Factory';VersionString=$Version;LocalPackage=$fixtureCache}}
    $p | Add-Member ScriptMethod InstallProperty {param($name) $this.values[$name]};$p
}
$fixtureInstaller=[pscustomobject]@{products=@((Product 2 $fixtureSid '2.0'),(Product 4 '' '9.0'),(Product 2 'another-user' '8.0'))}
$fixtureInstaller | Add-Member ScriptMethod ProductsEx {param($code,$sid,$context) if($sid -ne '' -or $context -ne 3){throw 'Unexpected MSI scope'};$this.products}
$fixtureInstaller | Add-Member ScriptMethod RelatedProducts {param($code) '{11111111-1111-1111-1111-111111111111}'}
$fixtureInstaller | Add-Member ScriptMethod ProductInfo {param($code,$property) switch($property){'AssignmentType' {'1'} 'LocalPackage' {$script:fixtureCache} 'VersionString' {'9.0'}}}
function Get-FactoryMsiArchitecture($Path){'x64'}
function Get-FactoryInstalledEntries([string]$Context='machine'){
    if($Context -eq 'user'){@{context='user';name='Fixture';publisher='Factory';windowsInstaller=1;key='{11111111-1111-1111-1111-111111111111}'}}
    else{@{context='machine';name='Fixture';publisher='Factory';windowsInstaller=1;key='{11111111-1111-1111-1111-111111111111}'}}
}
'@
$mock='$fixtureCache = '+(Quote-PS $cached)+"`r`n"+$mock+"`r`n"
function MockInventory($q,$Extra){
    $q=$q.Replace('New-Object -ComObject WindowsInstaller.Installer','$fixtureInstaller').Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Installer)','[void]0').Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','[void]0')
    $q.Replace('$versions = @()',$mock+$Extra+"`r`n"+'$versions = @()')
}
function Case($Name,$Recipe,$Msi,$Target,$Eligible,$Detected,$Extra='', $ErrorExpected=$false){
    $context=if($Recipe.installContext -eq 'user'){'user'}else{'machine'}
    if($Msi){$Msi=$Msi.Clone();$Msi.ProductVersion=$Target}
    $rules=New-FactoryDetectionRules $Recipe @{version=$Target} $Msi $null
    foreach($kind in @('detection','requirement')){
        $q=$rules[$kind]
        if($context -eq 'user' -and ($q -match 'RegistryHive\]::LocalMachine|HKLM:|factorySystemAccount|repairVersions')){throw 'Machine query leaked into user output'}
        [IO.File]::WriteAllText((Join-Path $Scratch ($Name+'-'+$kind+'.ps1')),(MockInventory $q $Extra))
    }
    $script:cases+=@{name=$Name;eligible=$Eligible;detected=$Detected;error=$ErrorExpected}
}
$user=@{installContext='user';architecture='x64'};$msi=@{ProductCode=$code;UpgradeCode='{22222222-2222-2222-2222-222222222222}'}
# Major attached patches retain the previous code only for update eligibility.
$majorMsi=@{ProductCode=$code;PatchedProductCode='{33333333-3333-3333-3333-333333333333}'}
$majorInventory=@'
$fixtureInstaller | Add-Member -Force ScriptMethod ProductsEx {param($code,$sid,$context)
    if($sid -ne '' -or $context -ne 3){throw 'Unexpected MSI scope'}
    @($this.products | Where-Object {$_.ProductCode -eq $code})
}
$fixtureInstaller | Add-Member -Force ScriptMethod ProductState {param($code) if($this.products | Where-Object {$_.ProductCode -eq $code}){5}else{-1}}
$fixtureInstaller | Add-Member -Force ScriptMethod ProductInfo {param($code,$property)
    $row=$this.products | Where-Object {$_.ProductCode -eq $code}
    if(-not $row){throw 'Unknown product'}
    switch($property){'AssignmentType' {'1'} 'LocalPackage' {$script:fixtureCache} 'VersionString' {$row.values.VersionString}}
}
$fixtureInstaller.products=@(Product 2 $fixtureSid '1.0')
'@
foreach($context in @('user','system')){
    $majorRecipe=@{architecture='x64';installContext=$context;name='Fixture';publisher='Factory'}
    Case ($context+'-major-predecessor') $majorRecipe $majorMsi '2.0' $true $false $majorInventory
    Case ($context+'-major-absent') $majorRecipe $majorMsi '2.0' $false $false ($majorInventory+"`r`n"+'$fixtureInstaller.products=@()')
    Case ($context+'-major-newer-predecessor') $majorRecipe $majorMsi '2.0' $false $false ($majorInventory+"`r`n"+'$fixtureInstaller.products[0].values.VersionString="3.0"')
    $unreadable=$majorInventory+"`r`n"+'$patched=Product 2 $fixtureSid "unreadable"; $patched.ProductCode="{33333333-3333-3333-3333-333333333333}"; $fixtureInstaller.products+=$patched'
    $failure=if($context -eq 'user'){'Installed user MSI has no readable numeric version'}else{$false}
    Case ($context+'-major-unreadable-replacement') $majorRecipe $majorMsi '2.0' $false $false $unreadable $failure
    $current=$majorInventory+"`r`n"+'$patched=Product 2 $fixtureSid "2.0"; $patched.ProductCode="{33333333-3333-3333-3333-333333333333}"; $fixtureInstaller.products+=$patched'
    Case ($context+'-major-current-and-predecessor') $majorRecipe $majorMsi '2.0' $false $true $current
}
Case older $user $msi '3.0' $true $false
Case equal $user $msi '2.0' $false $true
Case newer $user $msi '1.0' $false $true
# A damaged registration must not hide an independently verified current copy. When
# only an older copy is readable, retain the failure so an unknown version cannot be downgraded.
$damaged=@'
$broken=Product 1 $fixtureSid '9.0'
$broken.values.LocalPackage=Join-Path ([IO.Path]::GetDirectoryName($fixtureCache)) 'missing.msi'
$fixtureInstaller.products=@($broken)+@($fixtureInstaller.products)
'@
# Raw version inventory is also consumed by removal and install guards. They must still stop on incomplete evidence.
$strictQuery=MockInventory (Get-FactoryVersionQuery $user $msi @{}) $damaged
try {& ([scriptblock]::Create($strictQuery));throw 'Incomplete inventory passed the guard'}
catch {if($_.Exception.Message -notmatch 'Installed user MSI has no readable cached identity'){throw}}
Case current-with-damaged-user-msi $user $msi '2.0' $false $true $damaged
Case older-with-damaged-user-msi $user $msi '3.0' $false $false $damaged 'Installed user MSI has no readable cached identity'
Case machine-copy-only $user $msi '3.0' $false $false '$fixtureInstaller.products=@($fixtureInstaller.products | Where-Object {$_.Context -eq 4})'
Case machine @{architecture='x64'} $msi '3.0' $false $true
$registered=@{installContext='user';architecture='x64';name='Fixture';publisher='Factory'}
Case registered-user $registered $null '3.0' $true $false
Case registered-current-with-damaged-user-msi $registered $null '2.0' $false $true $damaged
Case registered-older-with-damaged-user-msi $registered $null '3.0' $false $false $damaged 'Installed user MSI has no readable cached identity'
Case bundle-user @{installContext='user';architecture='x64';name='Fixture';publisher='Factory'} $null '3.0' $true $false @'
function Get-FactoryInstalledEntries([string]$Context){if($Context -ne 'user'){throw 'Wrong registry context'};@{name='Fixture';publisher='Factory';bundleProviderKey='bundle'}}
function Get-FactoryDependencyProviders([string]$Context){if($Context -ne 'user'){throw 'Wrong dependency context'};@{productCode='{11111111-1111-1111-1111-111111111111}';dependents=@('bundle')}}
$fixtureInstaller.products+=Product 1 $fixtureSid '1.0'
'@
Case query-error $user $msi '3.0' $false $false '$fixtureInstaller | Add-Member ScriptMethod ProductsEx {throw "Injected MSI query failure"} -Force' 'Injected MSI query failure'

foreach($architecture in @('x86','x64')){
    $name='FactoryContextFixture-'+[guid]::NewGuid().ToString('N');$key='Software\'+$name
    $q=Get-FactoryVersionQuery @{installContext='user';architecture=$architecture;detectionRegistryKey=$key} $null @{}
    if([regex]::Matches($q,'RegistryHive\]::CurrentUser').Count -ne 1 -or $q -notmatch 'RegistryView\]::Default'){throw 'Custom user registry probe must use a single view'}
    $rules=New-FactoryVersionRules $q '3.0' -Context user
    foreach($kind in @('detection','requirement')){
        $prefix='$fixtureBase=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default); $fixtureKey='+ (Quote-PS $key)+'; $created=$fixtureBase.CreateSubKey($fixtureKey); try {$created.SetValue("DisplayVersion","2.0")} finally {$created.Dispose()}; try {'+"`r`n"
        [IO.File]::WriteAllText((Join-Path $Scratch ('registry-'+$architecture+'-'+$kind+'.ps1')),$prefix+$rules[$kind]+"`r`n} finally {`$fixtureBase.DeleteSubKeyTree(`$fixtureKey,`$false);`$fixtureBase.Dispose()}")
    }
    $cases+=@{name='registry-'+$architecture;eligible=$true;detected=$false}
}
foreach($sid in @('S-1-5-18','S-1-5-19','S-1-5-20','S-1-5-80-123-456','S-1-5-21-123-456-789-1001')){
    $allowed=$sid -like 'S-1-5-21-*';$name='sid-'+$sid
    $rules=New-FactoryVersionRules '$versions = @("2.0")' '2.0' -Context user
    foreach($kind in @('detection','requirement')){[IO.File]::WriteAllText((Join-Path $Scratch ($name+'-'+$kind+'.ps1')),$rules[$kind].Replace('([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)',(Quote-PS $sid)))}
    $cases+=@{name=$name;eligible=$false;detected=$allowed;service=(-not $allowed)}
}
$custom=New-FactoryDetectionRules @{installContext='user';detectionMode='custom';detectionScript="Write-Output 'must not execute'";requirementScript="Write-Output 'must not execute'"} @{version='2.0'} $null $null
foreach($kind in @('detection','requirement')){[IO.File]::WriteAllText((Join-Path $Scratch ('custom-service-'+$kind+'.ps1')),$custom[$kind].Replace('([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)',"'S-1-5-18'"))}
$cases+=@{name='custom-service';eligible=$false;detected=$false;service=$true}
$binary=Join-Path $Scratch 'app.exe'
Add-Type -TypeDefinition '[assembly:System.Reflection.AssemblyFileVersion("2.0.0.0")] public class UserDetectionFixture {public static void Main(){}}' -OutputAssembly $binary -OutputType ConsoleApplication
foreach($variable in @('LocalAppData','AppData','UserProfile')){
    $q=Get-FactoryVersionQuery @{installContext='user';detectionPath='%'+$variable+'%';detectionFile='app.exe'} $null @{}
    $q='$env:'+ $variable+' = '+(Quote-PS $Scratch)+"`r`n"+$q
    $rules=New-FactoryVersionRules $q '3.0' -Context user
    foreach($kind in @('detection','requirement')){[IO.File]::WriteAllText((Join-Path $Scratch ('file-'+$variable+'-'+$kind+'.ps1')),$rules[$kind])}
    $cases+=@{name='file-'+$variable;eligible=$true;detected=$false}
}
# Catalogue-derived neutral executable in the executing user's shared registration view.
. (Join-Path $PSScriptRoot 'neutral-pe-fixture.ps1')
$catalogueProducts=Get-Content (Join-Path $Workspace 'catalog/registered-products.json') -Raw | ConvertFrom-Json
$neutralProduct=$catalogueProducts[0]
$neutralFile=New-FixturePE (Join-Path $Scratch 'neutral-user.exe') $neutralProduct.name $neutralProduct.publisher
$neutralEntry=@{name=$neutralProduct.name;publisher=$neutralProduct.publisher;key=$neutralProduct.registryKey;view='Default';icon=$neutralFile;installLocation=$Scratch;version='2.0'}
$neutralMock='function Get-FactoryInstalledEntries {param($Context) ConvertFrom-Json '+(Quote-PS (ConvertTo-Json $neutralEntry -Compress))+' }'
Case neutral-user-registration @{installContext='user';architecture='x86';name=$neutralProduct.name;publisher=$neutralProduct.publisher} $null '3.0' $true $false $neutralMock
$cases | ConvertTo-Json | Set-Content (Join-Path $Scratch 'cases.json') -Encoding UTF8
