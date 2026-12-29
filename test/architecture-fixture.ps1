param([string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
$root=Split-Path $PSScriptRoot -Parent
. (Join-Path $root 'powershell\Factory.Core.ps1')
. (Join-Path $root 'powershell/Factory.Operations.ps1')
function Assert($value,$message){if(-not $value){throw $message}}
function ExpectFailure($action,$pattern){$caught=$false;try{& $action}catch{if($_.Exception.Message -notmatch $pattern){throw};$caught=$true};if(-not $caught){throw 'Expected failure did not occur'}}
foreach($pair in @(@('x86',0x14C),@('x64',0x8664),@('arm64',0xAA64),@('arm64ec',0xA641),@('arm64x',0xA64E))){
    $bytes=New-Object byte[] 512;$bytes[0]=77;$bytes[1]=90;[BitConverter]::GetBytes([uint32]128).CopyTo($bytes,60);[BitConverter]::GetBytes([uint32]0x4550).CopyTo($bytes,128);[BitConverter]::GetBytes([uint16]$pair[1]).CopyTo($bytes,132);[BitConverter]::GetBytes([uint16]224).CopyTo($bytes,148)
    $path=Join-Path $Scratch ($pair[0]+'.exe');[IO.File]::WriteAllBytes($path,$bytes)
    Assert ((Get-FactoryPEArchitecture $path) -eq $pair[0]) ('Wrong PE machine '+$pair[0])
}
[IO.File]::WriteAllText((Join-Path $Scratch 'bad.exe'),'MZ truncated')
ExpectFailure {Get-FactoryPEArchitecture (Join-Path $Scratch 'bad.exe')} 'valid executable'
Assert ((Get-FactoryPEArchitecture (Join-Path $root 'runtime\PSADT\Invoke-AppDeployToolkit.exe')) -eq 'neutral') 'AnyCPU launcher classified as x86'
$recipe=@{architecture='arm64'};$release=@{architecture='arm64';type='exe'}
$e=Get-FactoryArchitectureEvidence $recipe $release (Join-Path $Scratch 'arm64.exe');Assert ($e.applicationEvidence -eq 'installer-native' -and -not $e.endpointTested) 'Native evidence improperly promoted';Assert ($e.targetArchitectures -is [array] -and $e.targetArchitectures.Count -eq 1) 'Single target architecture must remain an array'
ExpectFailure {Get-FactoryArchitectureEvidence $recipe $release (Join-Path $Scratch 'x64.exe')} 'ARM64 needs'
$recipe.installerArchitecture='x64';ExpectFailure {Get-FactoryArchitectureEvidence $recipe $release (Join-Path $Scratch 'x64.exe')} 'ARM64 needs'
$recipe.detectionPath=$Scratch;$recipe.detectionFile='arm64.exe';$e=Get-FactoryArchitectureEvidence $recipe $release (Join-Path $Scratch 'x64.exe');Assert ($e.applicationEvidence -eq 'endpoint-probe-required') 'Bootstrapper declared native payload'
ExpectFailure {Get-FactoryArchitectureEvidence $recipe $release (Join-Path $Scratch 'x86.exe')} 'explicit bootstrapper'
$legacy=Get-FactoryArchitectureEvidence @{architecture='x64'} @{architecture='x64';type='exe'} (Join-Path $Scratch 'x86.exe');Assert ($legacy.applicationEvidence -eq 'endpoint-probe-required') 'Legacy bootstrapper rejected or labelled native'
ExpectFailure {Get-FactoryVersionQuery @{architecture='arm64';detectionRegistryKey='SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Example'} $null} 'registry version alone'
$x86=Get-FactoryVersionQuery @{architecture='x86';detectionRegistryKey='SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Example'} $null;Assert ($x86.Contains('Registry32') -and -not $x86.Contains('SOFTWARE\WOW6432Node\')) 'x86 probe uses wrong registry view'
foreach($observed in @('x64','arm64')){
    $query=Get-FactoryVersionQuery @{architecture='arm64';detectionPath=$Scratch;detectionFile=($observed+'.exe');detectionRegistryKey='SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Shared'} $null
    $rules=New-FactoryVersionRules $query '0.0';[IO.File]::WriteAllText((Join-Path $Scratch ('detect-'+$observed+'.ps1')),$rules.detection);[IO.File]::WriteAllText((Join-Path $Scratch ('require-'+$observed+'.ps1')),$rules.requirement)
    Assert (-not $query.Contains('Get-ItemProperty')) 'Shared registry version bypassed executable architecture'
}
# Actual Windows Installer metadata, created as databases; no install occurs.
foreach($case in @(@('older','arm64','1.0'),@('equal','arm64','2.0'),@('newer','arm64','3.0'),@('wrong-equal','x64','2.0'),@('wrong-newer','x64','3.0'),@('x86-older','x86','1.0'))){
    $path=Join-Path $Scratch ($case[0]+'-version.exe')
    Add-Type -TypeDefinition ('[assembly:System.Reflection.AssemblyFileVersion("'+$case[2]+'.0.0")] public class Fixture'+$case[0].Replace('-','')+' { public static void Main() {} }') -OutputAssembly $path -OutputType Library
    $bytes=[IO.File]::ReadAllBytes($path);$pe=[BitConverter]::ToUInt32($bytes,60);$machine=switch($case[1]){'arm64'{0xAA64}'x64'{0x8664}'x86'{0x14C}};[BitConverter]::GetBytes([uint16]$machine).CopyTo($bytes,$pe+4);[IO.File]::WriteAllBytes($path,$bytes)
    $targetArchitecture=if($case[1] -eq 'x86'){'x86'}else{'arm64'}
    $query=Get-FactoryVersionQuery @{architecture=$targetArchitecture;detectionPath=$Scratch;detectionFile=([IO.Path]::GetFileName($path))} $null
    $rules=New-FactoryVersionRules $query '2.0';[IO.File]::WriteAllText((Join-Path $Scratch ('matrix-detect-'+$case[0]+'.ps1')),$rules.detection);[IO.File]::WriteAllText((Join-Path $Scratch ('matrix-require-'+$case[0]+'.ps1')),$rules.requirement)
}
$rules=New-FactoryVersionRules (Get-FactoryVersionQuery @{architecture='arm64';detectionPath=$Scratch;detectionFile='absent.exe'} $null) '2.0'
[IO.File]::WriteAllText((Join-Path $Scratch 'matrix-detect-absent.ps1'),$rules.detection);[IO.File]::WriteAllText((Join-Path $Scratch 'matrix-require-absent.ps1'),$rules.requirement)
# Use two fixture roots so the script's host and the requested application architecture disagree.
$native=Join-Path $Scratch 'Native';$x86=Join-Path $Scratch '32-bit'
New-Item -ItemType Directory -Path $native,$x86 | Out-Null
Copy-Item (Join-Path $Scratch 'x86-older-version.exe') (Join-Path $x86 'fixture.exe')
Copy-Item (Join-Path $Scratch 'wrong-equal-version.exe') (Join-Path $native 'fixture.exe')
foreach($case in @(@('default-root','x86','%ProgramFiles%'),@('mixed-case-root','x86','%pROGRAMfILES%'),@('native-root','x64','%programfiles%'),@('dual-root-64','x86','%ProgramFiles%'),@('dual-root-32','x86','%ProgramFiles%'))){
    $name,$arch,$token=$case
    $hostRoot=if($arch -eq 'x86'){$native}else{$x86}
    $release=if($name -like 'dual-root-*'){@{applicationArchitectures=@('x86','x64')}}else{@{}}
    $query=Get-FactoryVersionQuery @{architecture=$arch;detectionPath=$token;detectionFile='fixture.exe'} $null $release
    if($name -like 'dual-root-*'){$query=$query.Replace('[Environment]::Is64BitOperatingSystem',$(if($name -eq 'dual-root-64'){'$true'}else{'$false'}))}
    $environment='$env:ProgramFiles='+(Quote-PS $hostRoot)+'; $env:ProgramW6432='+(Quote-PS $native)+'; ${env:ProgramFiles(x86)}='+(Quote-PS $x86)+"`r`n"
    $rules=New-FactoryVersionRules ($environment+$query) '2.0'
    [IO.File]::WriteAllText((Join-Path $Scratch ('matrix-detect-'+$name+'.ps1')),$rules.detection)
    [IO.File]::WriteAllText((Join-Path $Scratch ('matrix-require-'+$name+'.ps1')),$rules.requirement)
}
$installer=New-Object -ComObject WindowsInstaller.Installer
try{foreach($pair in @(@('Intel','x86'),@('x64','x64'),@('Arm64','arm64'))){
    $path=Join-Path $Scratch ($pair[1]+'.msi');$db=$installer.OpenDatabase($path,3);$summary=$db.SummaryInformation(1)
    try{$summary.Property(7)=$pair[0]+';1033';$summary.Persist();$db.Commit()}finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($summary);[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($db)}
    Assert ((Get-FactoryMsiArchitecture $path) -eq $pair[1]) 'Wrong MSI platform'
}}finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)}
. (Join-Path $root 'runtime\Modules\IntuneWin32App\1.5.0\Public\New-IntuneWin32AppRequirementRule.ps1')
. (Join-Path $root 'runtime\Modules\IntuneWin32App\1.5.0\Private\New-IntuneWin32AppBody.ps1')
foreach($architecture in @('arm64','x64','x64x86')){
    $rule=New-IntuneWin32AppRequirementRule -Architecture $architecture -MinimumSupportedWindowsRelease W11_22H2
    $body=New-IntuneWin32AppBody -EXE -DisplayName 'Fixture' -Description 'Fixture' -Publisher 'Fixture' -FileName 'fixture.intunewin' -SetupFileName 'Invoke-AppDeployToolkit.exe' -InstallExperience system -RestartBehavior basedOnReturnCode -MaximumInstallationTimeInMinutes 60 -RequirementRule $rule -InstallCommandLine 'fixture install' -UninstallCommandLine 'fixture uninstall'
    $expected=if($architecture -eq 'x64x86'){'x64,x86'}else{$architecture};Assert ($body.allowedArchitectures -eq $expected -and $body.applicableArchitectures -eq 'none') 'Installed provider emitted wrong architecture restrictions'
}
'ARCHITECTURE_FIXTURE_PASSED'
