param([string]$Workspace,[string]$Scratch,[string]$Scenario)
$ErrorActionPreference='Stop'
function Assert($Condition,$Message){if(-not $Condition){throw $Message}}
$id='3f2504e0-4f89-41d3-9a0c-0305e82c3301'
$recipe=@{id='fixture';name='Fixture';architecture='x64';updateResilience=$(if($Scenario -eq 'success without verifier'){'off'})}
$source=Join-Path $Scratch 'Source'
$support=Join-Path $source 'SupportFiles'
$script:fixtureSnapshot=Join-Path $Scratch 'snapshot'
[void][IO.Directory]::CreateDirectory($script:fixtureSnapshot)
$script:fixtureLock=[IO.MemoryStream]::new()
$script:fixtureCallback=$null
$script:FactoryUpdateRegistryRootForTests='SOFTWARE\FixtureEntry-'+[IO.Path]::GetFileName($Scratch)
$script:fixtureSession=[pscustomobject]@{
    DeploymentType='Install'
    InstallName='Fixture'
    AppName='Fixture'
    AppVersion='2.0'
    DirSupportFiles=$support
    DirFiles=$Scratch
    Code=$(if($Scenario -eq 'preclose reboot'){3010}else{0})
}
$script:fixtureSession | Add-Member ScriptMethod GetExitCode {$this.Code}
$script:fixtureSession | Add-Member ScriptMethod SetExitCode {param($Code) $this.Code=$Code}
function Get-ADTSession {$script:fixtureSession}
function Get-ADTConfig {@{Toolkit=@{LogPath=$Scratch};UI=@{DefaultExitCode=60000;DeferExitCode=60012}}}
function Write-ADTLogEntry {}
function Start-Sleep {param($Milliseconds)}
function Add-ADTModuleCallback {param($Hookpoint,$Callback) $script:fixtureCallback=$Callback}
function Close-ADTSession {
    Assert (-not [IO.Directory]::Exists($script:fixtureSnapshot)) 'Native success left a snapshot for PreClose verification'
    Assert (-not $script:fixtureLock.CanRead) 'Native success did not close the snapshot lock'
    if($script:fixtureCallback){& $script:fixtureCallback}
}
function Start-ADTProcess {}

function New-FixturePackage {
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$command=Set-FactoryInstallerLogging (New-FactoryExeInstallCommand 'inert.exe' '/quiet') inno Install $source
# Substitute the snapshot I/O seam. Leave the logger and the completion helper at their generated scopes.
$anchor="    Start-FactoryLoggedProcess"
$testSeam=@'
function Start-FactoryRollbackSnapshot($Engine){
    @{id='fixture';path=$script:fixtureSnapshot;mutex=$script:fixtureLock;areaPins=$null}
}
function Remove-FactoryRollbackTree($Path){[IO.Directory]::Delete($Path,$false)}
'@
$command=$command.Replace($anchor,($testSeam+[Environment]::NewLine+$anchor))
$template=@'
$ErrorActionPreference='Stop'
Set-StrictMode -Version 1
function Install-ADTDeployment {
    ## <Perform Installation tasks here>
}
$adtSession=Get-ADTSession
## MARK: Invocation
Install-ADTDeployment
Close-ADTSession
'@
$generated=Set-FactoryUpdateResilience $template $recipe $id user $source
$generated=$generated.Replace('## <Perform Installation tasks here>',$command)
$entry=Join-Path $source 'Invoke-AppDeployToolkit.ps1'
[IO.File]::WriteAllText($entry,$generated)
$detector=if($Scenario -eq 'snapshot discarded before failed verification'){
    'param([switch]$Explain); if($Explain){Write-Host ''diagnostic''}; exit 0'
}else{"Write-Output 'Installed'"}
if($Scenario -ne 'success with an unavailable detector'){
    [IO.File]::WriteAllText((Join-Path $support 'FactoryScripts\FactoryDetect.ps1'),$detector)
}
$entry
}
$entry=New-FixturePackage
try{
    . $entry
    $expected=if($Scenario -eq 'preclose reboot'){3010}elseif($Scenario -eq 'snapshot discarded before failed verification'){69050}else{0}
    Assert ($script:fixtureSession.Code -eq $expected) 'The callback changed the expected endpoint exit code'
}finally{
    $script:fixtureLock.Dispose()
    $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
    try{$base.DeleteSubKeyTree($script:FactoryUpdateRegistryRootForTests,$false)}finally{$base.Dispose()}
}
'GENERATED_RECOVERY_ENTRY_PASSED'
