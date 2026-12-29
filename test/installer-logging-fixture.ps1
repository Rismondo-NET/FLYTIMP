param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
function Get-FactoryInstallerNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Get-FactoryInstallerNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryRollbackNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
$payload=Join-Path $Scratch 'payload.exe'
# Split a real format identifier across stream chunks; no executable is launched.
[IO.File]::WriteAllText($payload,('x'*65520)+'Inno Setup Setup Data (6.4.3)'+('x'*200))
$engine=Get-FactoryInstallerEngine $payload ''
Assert ($engine.engine -eq 'inno' -and $engine.source -eq 'payload-header') 'Chunk boundary lost the Inno header'
Assert ((Get-FactoryInstallerEngine $payload 'burn').engine -eq 'burn') 'Verified release metadata should take precedence'
Assert ((Get-FactoryInstallerEngine $payload 'INNO').engine -ceq 'inno') 'ENGINE_KEY_NOT_CANONICAL'
[IO.File]::WriteAllText($payload,'Example app /VERYSILENT /SUPPRESSMSGBOXES')
Assert ((Get-FactoryInstallerEngine $payload '').engine -eq 'unknown') 'Silent arguments are not engine evidence'
[IO.File]::WriteAllText($payload,('x'*(8MB))+'Inno Setup Setup Data (6.4.3)')
Assert ((Get-FactoryInstallerEngine $payload '').engine -eq 'unknown') 'Payload inspection exceeded its bound'
foreach($args in @('/LOG','/log="C:\my logs\custom.log"','/quiet /LOG="C:\a.log"')){Assert ((Get-FactoryNativeLogPolicy 'inno' $args) -eq 'explicit') 'Inno explicit logging lost'}
foreach($args in @('-log "C:\custom.log"','/L "C:\a.log"','-xlog "C:\a.log"')){Assert ((Get-FactoryNativeLogPolicy 'burn' $args) -eq 'explicit') 'Burn explicit logging lost'}
Assert ((Get-FactoryNativeLogPolicy 'inno' 'TEXT="message /LOG=example" /VERYSILENT') -eq 'automatic') 'Property value mistaken for log switch'
Assert ((Get-FactoryNativeLogPolicy 'unknown' '/LOG=x') -eq 'unsupported') 'Unknown engine must not claim support'
$script:logRoot=Join-Path $Scratch "logs with spaces and O'Brien"
$script:messages=@();$script:fail=$false;$script:omitLog=$false
function Get-ADTConfig {@{Toolkit=@{LogPath=$script:logRoot;CompressLogs=$true}}}
function Get-ADTSession {@{InstallName='Example_App_1.0_x64';LogPath='C:\Unrelated\CompressionTemp'}}
function Write-ADTLogEntry {param($Message,$Severity) $script:messages+=@{message=$Message;severity=$Severity}}
function Start-ADTProcess {
    [CmdletBinding()]param($FilePath,$ArgumentList,[switch]$ExitOnProcessFailure)
    $script:captured=@{file=$FilePath;arguments=$ArgumentList}
    if($ArgumentList -match '(?:/LOG=|-log )"([^"]+)"' -and -not $script:omitLog){[IO.File]::WriteAllText($Matches[1],'Synthetic installer detail')}
    if($script:fail){throw 'fixture installer exit code 1'}
}
foreach($engine in @('inno','burn')){
    Start-FactoryLoggedProcess -FilePath 'C:\Media\vendor setup.exe' -ArgumentList '/quiet PROPERTY="keep spaces"' -Engine $engine
    Assert ($script:captured.arguments.StartsWith('/quiet PROPERTY="keep spaces" ')) 'Original arguments changed'
    $first=$script:captured.arguments
    Assert (@($script:messages | Where-Object {$_.message -like '*Native installer log saved:*'}).Count -gt 0) 'Native file not reported'
    Start-FactoryLoggedProcess -FilePath 'C:\Media\vendor setup.exe' -ArgumentList '/quiet' -Engine $engine
    Assert ($first -ne $script:captured.arguments) 'Attempts reused a log filename'
}
$script:fail=$true;$caught=$false
try{Start-FactoryLoggedProcess 'C:\fixture.exe' '/quiet' 'inno'}catch{$caught=$_.Exception.Message -eq 'fixture installer exit code 1'}
Assert $caught 'Original installer failure was swallowed or replaced'
Assert ($script:messages[-1].message -like '*Native installer log saved:*') 'Failure log path missing'
$script:fail=$false;$script:omitLog=$true
Start-FactoryLoggedProcess 'C:\fixture.exe' '/quiet' 'inno'
Assert ($script:messages[-1].message -like '*did not create*') 'Missing log reported as saved'
$explicit='/VERYSILENT /LOG="C:\Custom\original.log"'
Start-FactoryLoggedProcess 'C:\fixture.exe' $explicit 'inno'
Assert ($script:captured.arguments -ceq $explicit) 'Explicit log argument changed'
Start-FactoryLoggedProcess 'C:\fixture.exe' '/S' 'nullsoft'
Assert ($script:captured.arguments -ceq '/S') 'Unsupported engine received an invented switch'
$script:logRoot=Join-Path $Scratch 'not-a-folder';[IO.File]::WriteAllText($script:logRoot,'file')
Start-FactoryLoggedProcess 'C:\fixture.exe' '/quiet' 'inno'
Assert ($script:captured.arguments -ceq '/quiet') 'Log preparation failure changed install arguments'
Assert (@($script:messages | Where-Object {$_.message -like '*could not be prepared*'}).Count -eq 1) 'Log preparation failure not reported'
$script:logRoot=Join-Path $Scratch 'generated-logs'
$source=Join-Path $Scratch 'Source'
$generated=Set-FactoryInstallerLogging "Start-ADTProcess -FilePath (Join-Path `$adtSession.DirFiles 'media\setup.exe') -ArgumentList '/quiet'" 'burn' 'Uninstall' $source
$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($generated,[ref]$tokens,[ref]$errors)
Assert ($errors.Count -eq 0) 'Generated command does not parse'
$adtSession=@{DirFiles='C:\Package\Files';DirSupportFiles=(Join-Path $source 'SupportFiles')}
& ([scriptblock]::Create($generated))
Assert ($script:captured.file -eq 'C:\Package\Files\media\setup.exe' -and $script:captured.arguments -match '_Uninstall_') 'Generated command failed to load helper or preserve path/action'
$literal=Set-FactoryInstallerLogging "Start-ADTProcess -FilePath 'C:\fixture.exe' -ArgumentList 'TEXT=Start-ADTProcess -FilePath'" 'unknown' 'Install' $source
& ([scriptblock]::Create($literal))
Assert ($script:captured.arguments -ceq 'TEXT=Start-ADTProcess -FilePath') 'Command composition rewrote literal installer arguments'
$msiCommand="Start-ADTMsiProcess -Action Install -FilePath 'fixture.msi' -Transforms @('fixture.mst') -AdditionalArgumentList 'ALLUSERS=1'"
$msiGenerated=Set-FactoryInstallerLogging $msiCommand 'msi' 'Install' $source
Assert (($msiGenerated.Contains('Start-FactoryLoggedMsiProcess -AdditionalArgumentList') -and $msiGenerated.Contains('Start-ADTMsiProcess -Action Install -FilePath')) -and $msiGenerated.Contains("-Transforms @('fixture.mst')")) 'MSI_GENERATOR_COMMAND_NOT_WRAPPED'
Assert ($msiCommand.StartsWith('Start-ADTMsiProcess -Action Install -FilePath')) 'MSI_GENERATOR_CHANGED_INPUT'
$withCleanup=Set-FactoryInstallerLogging ("Write-Output 'cleanup fixture'`r`n    "+$msiCommand) 'msi' 'Install' $source
$gateIndex=$withCleanup.IndexOf('Invoke-FactoryLearnedConflictGate')
Assert ($gateIndex -ge 0 -and $gateIndex -lt $withCleanup.IndexOf('cleanup fixture')) 'MSI_CLEANUP_PRECEDED_LEARNED_GATE'
Write-Output 'INSTALLER_LOGGING_CHECKS_PASSED'
