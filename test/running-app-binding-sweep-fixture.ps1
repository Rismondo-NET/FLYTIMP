param([string]$Root)
$ErrorActionPreference='Stop'
$module=Import-Module (Join-Path $Root 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Force -PassThru
$results=@()
function Test-NativeBinding([string]$Name,[hashtable]$Arguments){
    $command=Get-Command $Name
    # Reuse the vendor's complete, unchanged parameter block and its attributes;
    # replace only the executable body. No session/installer/registry/UI executes.
    $parameterBlock=$command.ScriptBlock.Ast.Find({param($n) $n -is [Management.Automation.Language.ParamBlockAst]},$true)
    $metadata=New-Object Management.Automation.CommandMetadata $command
    $attributes='[CmdletBinding(DefaultParameterSetName='''+$metadata.DefaultParameterSetName+''')]'
    $binding=[scriptblock]::Create($attributes+$parameterBlock.Extent.Text+' process { $PSBoundParameters }')
    try{$bound=& $binding @Arguments}catch{throw ($Name+': '+$_.Exception.Message)}
    foreach($key in $Arguments.Keys){
        $parameter=$command.Parameters.Values | Where-Object {$_.Name -eq $key -or $_.Aliases -contains $key}
        if(-not $parameter){throw ('NATIVE_PARAMETER_MISSING '+$Name+' -'+$key)}
    }
    $script:results+=@($Name+':'+(@($Arguments.Keys | Sort-Object) -join ','))
}
function Fixture-Callback {}
Test-NativeBinding Add-ADTModuleCallback @{Hookpoint='OnFinish';Callback=(Get-Command Fixture-Callback)}
Test-NativeBinding Add-ADTModuleCallback @{Hookpoint='PreClose';Callback=(Get-Command Fixture-Callback)}
foreach($code in @(0,1602,1618,3010,69041,69042)){Test-NativeBinding Close-ADTSession @{ExitCode=$code}}
Test-NativeBinding Write-ADTLogEntry @{Message=('FACTORY_OUTCOME '+(@{status='waiting'} | ConvertTo-Json -Compress));Severity=2}
Test-NativeBinding Write-ADTLogEntry @{Message='Fixture';Severity=3}
Test-NativeBinding Set-ADTDeferHistory @{DeferRunInterval=[TimeSpan]::FromHours(24);DeferRunIntervalLastTime=([datetime]'2030-06-01T12:00:00Z').ToLocalTime()}
Test-NativeBinding Set-ADTRegistryKey @{Key='HKEY_LOCAL_MACHINE\SOFTWARE\Fixture';Name='Fixture';Type='DWord';Value=[int64]1}
Test-NativeBinding Set-ADTRegistryKey @{Key='HKEY_LOCAL_MACHINE\SOFTWARE\Fixture';Name='Fixture';Type='String';Value=[string]'Fixture'}
Test-NativeBinding Start-ADTProcess @{FilePath='fixture.exe';ArgumentList='/silent';ExitOnProcessFailure=$false;ErrorAction='Stop'}
Test-NativeBinding Start-ADTMsiProcess @{Action='Install';FilePath='fixture.msi';AdditionalArgumentList='ALLUSERS=1';Transforms=@('fixture.mst');LogFileName='Factory_fixture';ExitOnProcessFailure=$false;ErrorAction='Stop'}
Test-NativeBinding Start-ADTMsiProcess @{Action='Uninstall';ProductCode=[guid]'928f65ec-9011-5db8-b0af-b8537fafddbd'}
Test-NativeBinding Start-ADTMspProcess @{FilePath='fixture.msp';AdditionalArgumentList='/quiet'}
Test-NativeBinding Show-ADTInstallationPrompt @{Message='Fixture';ButtonRightText='OK';NoWait=$true}
$welcome=Get-Command Show-ADTInstallationWelcome
$welcomeValues=@{CloseProcesses=@(@{Name='fixtureapp';Description='Fixture'});BlockExecution=$true;Silent=$true;CustomText=$true;AllowDeferCloseProcesses=$true;DeferTimes=[uint32]3;DeferDeadline=[datetime]'2030-06-01T12:00:00Z';DeferRunInterval=[TimeSpan]::FromHours(24);CloseProcessesCountdown=[uint32]600;ForceCloseProcessesCountdown=[uint32]600;HideCloseButton=$true}
foreach($entry in $welcomeValues.GetEnumerator()){
    $null=[Management.Automation.LanguagePrimitives]::ConvertTo($entry.Value,$welcome.Parameters[$entry.Key].ParameterType)
    $results+=@('Show-ADTInstallationWelcome conversion:'+ $entry.Key)
}
# Session/environment/user/config functions take no product arguments. Returned
# members are read, or set as int/string config values; no nested hashtable cast.
$clean=Remove-ADTInvalidFileNameChars -Name 'fixture:name'
if($clean -ne 'fixturename'){throw 'NATIVE_FILENAME_BINDING_FAILED'}
$open=Get-Command Open-ADTSession
$sessionValues=@{AppVendor='Fixture Vendor';AppName='Fixture';AppVersion='1.0';AppArch='x64';AppLang='EN';AppRevision='01';AppScriptVersion='1.0.0';AppScriptDate='2030-06-01';DeployAppScriptVersion='4.1.8';AppSuccessExitCodes=@(0);AppRebootExitCodes=@(1641,3010);DeployMode='Auto';DeploymentType='Install';RequireAdmin=$true;PassThru=$true}
foreach($entry in $sessionValues.GetEnumerator()){$null=[Management.Automation.LanguagePrimitives]::ConvertTo($entry.Value,$open.Parameters[$entry.Key].ParameterType)}
@{moduleVersion=$module.Version.ToString();bindings=$results;sessionConversions=$sessionValues.Count;nativeFilename=$clean} | ConvertTo-Json -Compress -Depth 4
