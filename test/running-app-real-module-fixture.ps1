param([string]$Root,[string]$Output,[string]$PolicyHelper='')
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$module=Import-Module (Join-Path $Root 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Prefix Native -Force -PassThru
foreach($command in @('Get-ADTRunningProcesses','Block-ADTAppExecution','Show-ADTInstallationWelcome')){Set-Alias -Name $command -Value ($command.Replace('-','-Native'))}
if(-not $PolicyHelper){$PolicyHelper=Join-Path $Root 'powershell/RunningAppPolicy.ps1'}
. $PolicyHelper
. (Join-Path $Root 'powershell/RunningAppDiscovery.ps1')
. (Join-Path $Root 'powershell/Detection.ps1')
function Assert($Value,$Message){if(-not $Value){throw $Message}}
Add-Type 'public static class FactoryRawMember { public static string Type(System.Collections.Hashtable h, string k) { return h[k].GetType().FullName; } }'
# Isolate discovery's external sources. The discovery algorithm, CIM image data,
# name collection, merge and toolkit process binding remain production code.
function Get-FactoryRunningServices {@()}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
function Get-FactoryRunningRegistrations {param($Policy,$Watch)}
function Get-FactoryRunningRecord {param($MarkerId)}
function Set-FactoryRunningRecord {param($MarkerId,$Roots,$FirstConflictUtc,$LearnedNames,$EvidenceTime,$FreshRoots)}
function Get-ADTSession {}
function Write-FactoryRunningWarning {param($Reason) throw ($Reason+': '+$global:Error[0])}
$env:ProgramFiles=Join-Path $Output 'installed';$env:ProgramW6432=$env:ProgramFiles
${env:ProgramFiles(x86)}=Join-Path $Output 'installed32'
$env:USERPROFILE=Join-Path $Output 'profiles/fixture'
$env:TEMP=Join-Path $env:USERPROFILE 'AppData/Local/Temp';$env:TMP=$env:TEMP
$folder=Join-Path $env:ProgramFiles 'application'
New-Item -ItemType Directory -Path $folder,$env:TEMP -Force | Out-Null
$name='fixtureapp-'+$PID
$binary=Join-Path $folder ($name+'.exe')
Copy-Item -LiteralPath (Join-Path $PSHOME 'powershell.exe') -Destination $binary
$child=$null
try{
    # An exited launcher keeps the fixture outside the deployment process tree.
    $launch="`$p=Start-Process -FilePath '"+$binary.Replace("'","''")+"' -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru;`$p.Id"
    $childId=& (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($launch)))
    $child=[Diagnostics.Process]::GetProcessById([int]$childId)
    function Get-FactoryRunningCandidates {Get-CimInstance Win32_Process -Filter ('ProcessId = '+$child.Id) -Property ExecutablePath,Name,ProcessId,ParentProcessId,SessionId -OperationTimeoutSec 2}
    $policy=[pscustomobject]@{discoverFromInstallLocation=$true;processes=@();discovery=@{markerId='928f65ec-9011-5db8-b0af-b8537fafddbd';identities=@();profiles=@();detectionRoot=$folder;architecture='x64'}}
    $discovery=Get-FactoryRunningDiscovery $policy
    Assert ($discovery.complete -and $discovery.names.Count -eq 1 -and $discovery.names[0] -ceq $name) 'REAL_DISCOVERY_FIXTURE_MISSED'
    $raw=@{Name=$discovery.names[0];Description=$discovery.names[0]}
    Assert ([FactoryRawMember]::Type($raw,'Name') -eq 'System.Management.Automation.PSObject') 'EXPECTED_PIPELINE_WRAPPER'
    $first=Get-FactoryRunningConflicts $policy @()
    # This assertion fails against the unfixed product, through the real ctor.
    $definitions=[PSADT.ProcessManagement.ProcessDefinition[]]$first.processes
    Assert ($definitions.Count -eq 1 -and $definitions[0].Name -ceq $name) 'REAL_CONSTRUCTOR_CHANGED_NAME'
    $second=Get-FactoryRunningConflicts $policy $first.processes
    Assert $second.conflict 'REAL_SECOND_CHECK_LOST_CONFLICT'
    $nativeCount=@(Get-ADTRunningProcesses -ProcessObjects $first.processes).Count
    Assert ($nativeCount -eq 1) 'REAL_TOOLKIT_MISSED_FIXTURE_PROCESS'
    $bindings=@()
    foreach($command in @('Get-ADTRunningProcesses','Block-ADTAppExecution','Show-ADTInstallationWelcome')){
        $parameter=switch($command){'Get-ADTRunningProcesses'{'ProcessObjects'} 'Block-ADTAppExecution'{'Processes'} default{'CloseProcesses'}}
        $type=(Get-Command $command).Parameters[$parameter].ParameterType
        $converted=[Management.Automation.LanguagePrimitives]::ConvertTo($first.processes,$type)
        Assert ($converted[0].Name -ceq $name) ('NATIVE_PARAMETER_CONVERSION_'+$command)
        $bindings+=@($command+':'+$type.FullName)
    }
    # JSON explicit list is characterized separately; a pipeline-wrapped explicit
    # list must also survive the shared boundary, in every policy mode.
    $explicit='{"processes":[{"name":"fixtureapp","description":"Fixture"}]}' | ConvertFrom-Json
    $literal=@($explicit.processes | ForEach-Object {@{Name=$_.name;Description=$_.description}})
    $null=[PSADT.ProcessManagement.ProcessDefinition[]]$literal
    $builder=(Get-Command Invoke-FactoryRunningAppPolicy).ScriptBlock.Ast.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$processes' -and $n.Right.Extent.Text -match '\$Policy.processes'},$true)
    foreach($discoverFlag in @($false,$true)){
        $Policy=[pscustomobject]@{processes=$explicit.processes;discoverFromInstallLocation=$discoverFlag}
        $built=& ([scriptblock]::Create($builder.Right.Extent.Text))
        $null=[PSADT.ProcessManagement.ProcessDefinition[]]@($built)
    }
    $wrapped=@('fixtureapp' | Sort-Object -Unique)
    $explicitPolicy=[pscustomobject]@{discoverFromInstallLocation=$false}
    $null=Get-FactoryRunningConflicts $explicitPolicy @(@{Name=$wrapped[0];Description=$wrapped[0]})
    foreach($entry in $first.processes){
        foreach($key in @('Name','Description')){Assert ([FactoryRawMember]::Type($entry,$key) -eq 'System.String') ('RAW_MEMBER_NOT_STRING_'+$key)}
    }
    $selected=@(@{Name='FixtureApp.EXE';Description='First'},@{Name='fixtureapp.exe';Description='Second'},@{Name='FixtureApp.EXE';Description='Third'})
    $normalized=@(ConvertTo-FactoryProcessDefinition $selected)
    Assert ($normalized.Count -eq $selected.Count -and @(ConvertTo-FactoryProcessDefinition @()).Count -eq 0) 'NORMALIZATION_CHANGED_SELECTION'
    for($i=0;$i -lt $selected.Count;$i++){
        Assert ($normalized[$i].Name -ceq $selected[$i].Name -and $normalized[$i].Description -ceq $selected[$i].Description) 'NORMALIZATION_CHANGED_CASE_ORDER_OR_DESCRIPTION'
    }
    @{moduleVersion=$module.Version.ToString();powershell=$PSVersionTable.PSVersion.ToString();discoveryCount=$discovery.names.Count;rawDiscoveryType=[FactoryRawMember]::Type($raw,'Name');bindings=$bindings;secondCheck=$second.conflict;nativeRunningCount=$nativeCount;explicitJson=$true;explicitWrapped=$true} | ConvertTo-Json -Compress -Depth 5
}finally{
    if($child){if(-not $child.HasExited){$child.Kill();$child.WaitForExit()};$child.Dispose()}
}
