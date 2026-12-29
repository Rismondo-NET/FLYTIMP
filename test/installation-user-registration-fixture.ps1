param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Check($Condition,[string]$Message){if(-not $Condition){throw $Message}}

# Only two uniquely named current-user keys are created; always remove them.
$name='FactoryContextFixture-'+[guid]::NewGuid().ToString('N')
$uninstall='Software\Microsoft\Windows\CurrentVersion\Uninstall\'+$name
$dependency='Software\Classes\Installer\Dependencies\'+$name
$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
try{
    $key=$base.CreateSubKey($uninstall);try{$key.SetValue('DisplayName',$name);$key.SetValue('DisplayVersion','1.0')}finally{$key.Dispose()}
    $key=$base.CreateSubKey($dependency);try{$key.SetValue('','{11111111-1111-1111-1111-111111111111}');$child=$key.CreateSubKey('Dependents\'+$name);$child.Dispose()}finally{$key.Dispose()}
    Check (@(Get-FactoryInstalledEntries -Context user | Where-Object {$_.key -eq $name}).Count -eq 1) 'HKCU uninstall entry must be read exactly once'
    Check (@(Get-FactoryInstalledEntries -Context machine | Where-Object {$_.key -eq $name}).Count -eq 0) 'User entry leaked into machine view'
    Check (@(Get-FactoryDependencyProviders -Context user | Where-Object {$_.dependents -contains $name}).Count -eq 1) 'HKCU dependency must be read exactly once'
    Check (@(Get-FactoryDependencyProviders -Context machine | Where-Object {$_.dependents -contains $name}).Count -eq 0) 'User dependency leaked into machine view'
}finally{$base.DeleteSubKeyTree($uninstall,$false);$base.DeleteSubKeyTree($dependency,$false);$base.Dispose()}

# Read-only COM contract check on the host; no installer is executed.
$com=New-Object -ComObject WindowsInstaller.Installer
try{
    $currentSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $implicit=@($com.ProductsEx('','',3));$explicit=@($com.ProductsEx('',$currentSid,3))
    $identity={param($product) (Get-FactoryMsiProductValue $product 'ProductCode')+':'+(Get-FactoryMsiProductValue $product 'Context')}
    Check ((@($implicit | ForEach-Object {& $identity $_} | Sort-Object) -join ',') -ceq (@($explicit | ForEach-Object {& $identity $_} | Sort-Object) -join ',')) 'Empty SID must mean the current user'
    foreach($product in $implicit){
        Check ((Get-FactoryMsiProductValue $product 'UserSid') -eq $currentSid) 'ProductsEx returned another SID'
        Check ((Get-FactoryMsiProductValue $product 'Context') -in @(1,2)) 'ProductsEx returned machine context'
        Check ([string]$product.InstallProperty('State') -in @('1','5')) 'Per-context State is unavailable'
        $code=[string](Get-FactoryMsiProductValue $product 'ProductCode')
        Check (@($com.ProductsEx($code,'',3)).Count -ge 1) 'ProductCode filter is unavailable'
    }
    'PRODUCTSEX_VERIFIED: ProductsEx(ProductCode, UserSid, Context); empty SID=current user; contexts=1|2; instances='+$implicit.Count
}finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($com)}

$sid='S-1-5-21-100-200-300-1001';$other='S-1-5-21-100-200-300-1002';$code='{11111111-1111-1111-1111-111111111111}'
$cached=Join-Path $Scratch 'inert.msi';[IO.File]::WriteAllText($cached,'inert identity fixture')
function Get-FactoryMsiArchitecture([string]$Path){'x64'}
function Product([int]$Context,[string]$Sid,[string]$Version,[string]$State='5'){
    $p=[pscustomobject]@{Context=$Context;UserSid=$Sid;ProductCode=$code;values=@{State=$State;ProductName='Fixture';Publisher='Factory';VersionString=$Version;LocalPackage=$cached}}
    $p | Add-Member ScriptMethod InstallProperty {param($name) $this.values[$name]};$p
}
$installer=[pscustomobject]@{products=@((Product 1 $sid '1.0'),(Product 2 $sid '2.0'),(Product 4 '' '9.0'),(Product 2 $other '8.0'),(Product 2 $sid '3.0' '1'))}
$installer | Add-Member ScriptMethod ProductsEx {param($code,$sid,$context) if($sid -ne '' -or $context -ne 3){throw 'Wrong enumeration context'};$this.products}
$installer | Add-Member ScriptMethod RelatedProducts {param($upgrade) '{11111111-1111-1111-1111-111111111111}'}
$installer | Add-Member ScriptMethod ProductInfo {throw 'User queries must never use context-free ProductInfo'}
$versions=@(Get-FactoryInstalledMsiEvidence $code $installer -Context user -UserSid $sid)
Check (($versions.version -join ',') -eq '1.0,2.0') 'Only current-user managed and unmanaged installed copies should match'
$family=@(Get-FactoryUserMsiProducts -UpgradeCode '{22222222-2222-2222-2222-222222222222}' -Installer $installer -UserSid $sid)
Check (($family.version -join ',') -eq '1.0,2.0') 'Upgrade query crossed context or SID boundaries'
$entries=@(@{context='machine';name='Fixture';publisher='Factory';windowsInstaller=1;key=$code},@{context='user';userSid=$other;name='Fixture';publisher='Factory';windowsInstaller=1;key=$code},@{context='user';userSid=$sid;name='Fixture';publisher='Factory';windowsInstaller=1;key=$code;installLocation='C:\Windows\System32\config\systemprofile'})
$registered=@(Get-FactoryRegisteredVersions @(@{name='Fixture';publisher='Factory'}) x64 -Entries $entries -Context user -Installer $installer -UserSid $sid)
Check (($registered -join ',') -eq '1.0,2.0') 'User registration must use scoped MSI evidence without SYSTEM repair/skip behavior'
$machine=[pscustomobject]@{assignment='1'}
$machine | Add-Member ScriptMethod ProductState {param($code) 5}
$machine | Add-Member ScriptMethod ProductInfo {param($code,$property) switch($property){'AssignmentType' {$this.assignment} 'LocalPackage' {$script:cached} 'ProductName' {'Fixture'} 'Publisher' {'Factory'} 'VersionString' {'9.0'}}}
Check ((Get-FactoryInstalledMsiEvidence $code $machine -Context machine).version -eq '9.0') 'Machine evidence changed'
$machine.assignment='0'
Check (@(Get-FactoryInstalledMsiEvidence $code $machine -Context machine).Count -eq 0) 'User MSI leaked into machine evidence'
$installer | Add-Member ScriptMethod ProductsEx {throw 'Injected query failure'} -Force
try{Get-FactoryInstalledMsiEvidence $code $installer -Context user -UserSid $sid;throw 'Query failure was swallowed'}catch{Check ($_.Exception.Message -match 'Injected query failure') 'Probe failure must remain distinct from absence'}
'USER_REGISTRATION_PASSED'
