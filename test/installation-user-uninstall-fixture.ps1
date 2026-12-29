param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Check($Condition,[string]$Message){if(-not $Condition){throw $Message}}
function Refused($Action){try{& $Action;throw 'Expected ambiguity refusal'}catch{if($_.Exception.Message -notmatch 'requires one'){throw}}}
function Get-ADTConfig {@{MSI=@{LogPath=(Join-Path $Scratch 'User MSI logs')}}}
function Write-ADTLogEntry($Message,$Severity){$script:refusalMessage=$Message;$script:refusalSeverity=$Severity}
function Close-ADTSession($ExitCode){$script:refusalExit=$ExitCode}
function ElevatedRefusal($Script){
    $script:capture=$null;$script:refusalMessage=$null;$script:refusalExit=$null
    # Close-ADTSession is inert and deliberately returns, so the generated return must prevent execution.
    & ([scriptblock]::Create($Script))
    Check ($null -eq $script:capture) 'Elevated HKCU removal started a process'
    Check ($script:refusalExit -eq 69042 -and $script:refusalSeverity -eq 3) 'Refusal did not close the session with the documented failure code'
    Check ($script:refusalMessage -match 'USER_CONTEXT_ELEVATED_UNINSTALL_REFUSED' -and $script:refusalMessage -match 'packaged installer or a custom uninstall script' -and $script:refusalMessage -match 'local administrators') 'Refusal did not log the code and operator guidance'
}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$other='S-1-5-21-100-200-300-1002'
$binary=Join-Path $Scratch 'Fixture.exe';$remove=Join-Path $Scratch 'remove.exe'
Add-Type -TypeDefinition '[assembly:System.Reflection.AssemblyFileVersion("2.0.0.0")][assembly:System.Reflection.AssemblyProduct("Fixture")] public class UserUninstallFixture {public static void Main(){}}' -OutputAssembly $binary -OutputType ConsoleApplication
$bytes=[IO.File]::ReadAllBytes($binary);$offset=[BitConverter]::ToUInt32($bytes,60);[BitConverter]::GetBytes([uint16]0x8664).CopyTo($bytes,$offset+4);[IO.File]::WriteAllBytes($binary,$bytes)
[IO.File]::WriteAllText($remove,'inert executable; never launched')
$baseEntry=@{name='Fixture';publisher='Factory';icon=$binary;windowsInstaller=0;quietUninstall='"'+$remove+'" /quiet';key='Fixture'}
$user=$baseEntry.Clone();$user.context='user';$user.userSid=$sid
$machine=$baseEntry.Clone();$machine.context='machine';$machine.quietUninstall='"'+$remove+'" /machine'
$another=$baseEntry.Clone();$another.context='user';$another.userSid=$other;$another.quietUninstall='"'+$remove+'" /other-user'
$state=@($machine,$user,$another);$identity=@(@{name='Fixture';publisher='Factory'})
$command=Get-FactoryAutomaticUninstall $identity x64 inno '' -Context user -Entries $state -UserSid $sid -Elevated $false
Check ($command.arguments -eq '/quiet') 'Selected a machine or other user uninstall command'
function Start-ADTProcess($FilePath,$ArgumentList){
    $script:capture=@{file=$FilePath;arguments=$ArgumentList}
    if($ArgumentList -eq '/quiet'){$script:state=@($script:state | Where-Object {-not ($_.context -eq 'user' -and $_.userSid -eq $sid)})}
}
Start-ADTProcess -FilePath $command.file -ArgumentList $command.arguments
Check ($state.Count -eq 2 -and $state[0].context -eq 'machine' -and $state[1].userSid -eq $other) 'Removal modified another installation'
$duplicate=$user.Clone();$duplicate.key='FixtureDuplicate'
Refused {Get-FactoryAutomaticUninstall $identity x64 inno '' -Context user -Entries @($user,$duplicate) -UserSid $sid -Elevated $false}
Refused {Get-FactoryAutomaticUninstall $identity x64 inno '' -Context user -Entries @($machine,$another) -UserSid $sid -Elevated $false}

$recipe=@{installContext='user';name='Fixture';publisher='Factory';architecture='x64';uninstallMode='automatic'}
$generated=New-FactoryAutomaticUninstall $recipe @{installerType='inno'}
Check ($generated -notmatch 'RegistryHive\]::LocalMachine|HKLM:') 'User automatic uninstall embedded machine inventory'
$fixtureEntries=@($user,$machine,$another)
Invoke-Expression $generated.Replace('Get-FactoryAutomaticUninstall -Identities','Get-FactoryAutomaticUninstall -Elevated $false -Entries $fixtureEntries -UserSid $sid -Identities')
Check ($capture.arguments -eq '/quiet') 'Generated automatic removal lost user selection'
ElevatedRefusal $generated.Replace('Get-FactoryAutomaticUninstall -Identities','Get-FactoryAutomaticUninstall -Elevated $true -Entries $fixtureEntries -UserSid $sid -Identities')
$loud=$user.Clone();$loud.quietUninstall='';$loud.uninstall='"'+$remove+'" /registered'
$fixtureEntries=@($loud)
ElevatedRefusal $generated.Replace('Get-FactoryAutomaticUninstall -Identities','Get-FactoryAutomaticUninstall -Elevated $true -Entries $fixtureEntries -UserSid $sid -Identities')
Invoke-Expression $generated.Replace('Get-FactoryAutomaticUninstall -Identities','Get-FactoryAutomaticUninstall -Elevated $false -Entries $fixtureEntries -UserSid $sid -Identities')
Check ($capture.arguments -eq '/registered /VERYSILENT /SUPPRESSMSGBOXES /NORESTART') 'Unelevated UninstallString fallback changed'

# Registry mode creates only one unique HKCU fixture; removal remains an inert capture.
$keyPath='Software\Microsoft\Windows\CurrentVersion\Uninstall\FactoryContextFixture-'+[guid]::NewGuid().ToString('N')
$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
try{
    $key=$base.CreateSubKey($keyPath);try{$key.SetValue('QuietUninstallString','"'+$remove+'" /user-registry')}finally{$key.Dispose()}
    $registry=Get-FactoryUninstallCommand @{installContext='user';uninstallMode='registry';uninstallRegistryKey=$keyPath;uninstallArgs='/extra'} @{} 'setup.exe'
    Check ($registry -match 'RegistryHive\]::CurrentUser' -and $registry -notmatch 'LocalMachine|HKLM:') 'Registry removal must use HKCU'
    Invoke-Expression $registry.Replace('Get-FactoryUserRegistryUninstall -Key','Get-FactoryUserRegistryUninstall -Elevated $false -Key')
    Check ($capture.arguments -eq '/user-registry /extra') 'Registry command changed'
    ElevatedRefusal $registry.Replace('Get-FactoryUserRegistryUninstall -Key','Get-FactoryUserRegistryUninstall -Elevated $true -Key')
}finally{$base.DeleteSubKeyTree($keyPath,$false);$base.Dispose()}

$code='{11111111-1111-1111-1111-111111111111}';$cached=Join-Path $Scratch 'inert.msi';[IO.File]::WriteAllText($cached,'inert MSI')
function Product($Context,$Sid){
    $p=[pscustomobject]@{Context=$Context;UserSid=$Sid;ProductCode=$code;values=@{State='5';LocalPackage=$cached;VersionString='2.0';ProductName='Fixture';Publisher='Factory'}}
    $p | Add-Member ScriptMethod InstallProperty {param($name) $this.values[$name]};$p
}
$installer=[pscustomobject]@{products=@((Product 4 ''),(Product 2 $sid),(Product 2 $other))}
$installer | Add-Member ScriptMethod ProductsEx {param($code,$sid,$context) if($sid -ne '' -or $context -ne 3){throw 'Cross-context MSI enumeration'};$this.products}
function Get-FactoryMsiArchitecture($Path){'x64'}
foreach($context in @(1,2)){
    $installer.products[1].Context=$context
    $command=Get-FactoryUserMsiUninstall $code x64 '' $installer -UserSid $sid
    Check ($command.context -eq $context -and $command.userSid -eq $sid -and $command.arguments -match 'ALLUSERS="" MSIINSTALLPERUSER=1$') 'MSI command did not select the user instance'
    Check ($command.file -eq (Join-Path $env:WINDIR 'System32\msiexec.exe')) 'User MSI removal changed the trusted executable'
    Check ($command.arguments -match '/L\*V "([^"]+\.log)"') 'User MSI removal is missing verbose logging'
    Check ([IO.Path]::GetDirectoryName($Matches[1]) -eq (Get-ADTConfig).MSI.LogPath) 'MSI log is outside the endpoint session log folder'
}
$installer.products+=Product 1 $sid
Refused {Get-FactoryUserMsiUninstall $code x64 '' $installer -UserSid $sid}
$installer.products=@($installer.products | Where-Object {$_.Context -eq 4 -or $_.UserSid -eq $other})
Refused {Get-FactoryUserMsiUninstall $code x64 '' $installer -UserSid $sid}
$installer.products+=Product 2 $sid
$native=New-FactoryUserMsiUninstall $recipe @{ProductCode=$code}
$boundary=$native.IndexOf('$factoryUninstall =')
$mock='function Get-FactoryMsiArchitecture($Path){"x64"}'+"`r`n"
$native=$native.Substring(0,$boundary)+$mock+$native.Substring($boundary).Replace('-ProductCode ', '-Installer $installer -ProductCode ')
Invoke-Expression $native
Check ($capture.arguments -match '^/x \{11111111-1111-1111-1111-111111111111\} ' -and $capture.arguments -match 'ALLUSERS=""') 'Native generated removal bypassed scoped MSI selection'
Check ($installer.products.Count -eq 3) 'Selection mutated installed evidence'
$code='{'+[guid]::NewGuid().ToString().ToUpperInvariant()+'}'
foreach($product in $installer.products){$product.ProductCode=$code}
$keyPath='Software\Microsoft\Windows\CurrentVersion\Uninstall\'+$code
$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
try{
    $key=$base.CreateSubKey($keyPath);try{$key.SetValue('WindowsInstaller',1,[Microsoft.Win32.RegistryValueKind]::DWord);$key.SetValue('QuietUninstallString','must not trust a context-free MSI command')}finally{$key.Dispose()}
    $command=Get-FactoryUserRegistryUninstall $keyPath '' x64 $installer -UserSid $sid -Elevated $true
    Check ($command.userSid -eq $sid -and $command.arguments -match 'ALLUSERS=""') 'MSI registry removal bypassed the scoped product query'
    Check ($command.arguments -match '/L\*V "') 'Elevated MSI registry removal lost logging'
    $msiEntry=@{name='Fixture';publisher='Factory';key=$code;windowsInstaller=1;quietUninstall='must not execute this HKCU command'}
    $command=Get-FactoryAutomaticUninstallUser $identity x64 inno '' -Entries @($msiEntry) -Installer $installer -UserSid $sid -Elevated $true
    Start-ADTProcess -FilePath $command.file -ArgumentList $command.arguments
    Check ($capture.file -eq (Join-Path $env:WINDIR 'System32\msiexec.exe') -and $capture.arguments -match '/L\*V "') 'Elevated automatic MSI removal did not use the validated, logged MSI command'
}finally{$base.DeleteSubKeyTree($keyPath,$false);$base.Dispose()}
# Reviewed package commands and custom hooks do not use the HKCU command guard.
# Run the generated uninstall phase with an injected elevated state and inert process/UI boundaries.
function Test-FactoryTokenElevated {$true}
function Show-ADTInstallationProgress {}
foreach($mode in @('installer','custom')){
    $allowed=@{installContext='user';uninstallMode='installer';uninstallArgs='/remove'}
    if($mode -eq 'custom'){$allowed.uninstallScript="Start-ADTProcess -FilePath 'reviewed-script.exe' -ArgumentList '/custom'"}
    $template=Get-Content -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
    $template=Set-FactoryCustomization $template $allowed @{} $Scratch
    $template=$template.Replace('## <Perform Uninstallation tasks here>',(Get-FactoryUninstallCommand $allowed @{} 'packaged.exe'))
    $template=Set-FactoryUserExecution $template
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($template,[ref]$tokens,[ref]$errors)
    Check (-not $errors) 'Allowed uninstall template does not parse'
    $phase=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Uninstall-ADTDeployment'},$true)
    . ([scriptblock]::Create($phase.Extent.Text))
    $adtSession=@{DeploymentType='Uninstall';DirFiles=$Scratch;DirSupportFiles=(Join-Path $Scratch 'SupportFiles');UseDefaultMsi=$false;AppProcessesToClose=@()}
    $script:capture=$null;$script:refusalExit=$null
    Uninstall-ADTDeployment
    Check ($null -eq $script:refusalExit -and $null -ne $script:capture) 'Elevation blocked a reviewed package command or custom hook'
    Check ($capture.file -eq $(if($mode -eq 'custom'){'reviewed-script.exe'}else{Join-Path $Scratch 'packaged.exe'})) 'Allowed uninstall changed its executable'
}
'USER_UNINSTALL_PASSED'
