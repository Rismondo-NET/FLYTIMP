param([string]$Workspace,[string]$Scratch,[string]$Engine,[string]$Helper='')
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/RunningAppDiscovery.ps1')
if($Helper){. $Helper}
function Get-FactoryInstallerNow {[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()}
function Get-FactoryRunningNow {Get-FactoryInstallerNow}
function Get-FactoryRollbackNow {Get-FactoryInstallerNow}
function Get-FactoryRunningProfileRoots {@()}
function Get-FactoryRunningUserFolders {@()}
function Assert($Value,[string]$Name){if(-not $Value){throw $Name}}
$env:ProgramFiles=Join-Path $Scratch 'programs';$env:ProgramW6432=$env:ProgramFiles;$env:USERPROFILE=Join-Path $Scratch 'profile';$env:TEMP=Join-Path $env:USERPROFILE 'temp';$env:TMP=$env:TEMP
[void][IO.Directory]::CreateDirectory($env:TEMP)
$root=Join-Path $env:ProgramFiles 'fixture';[void][IO.Directory]::CreateDirectory($root)
$path=Join-Path $root 'fixture.exe';$log=Join-Path $Scratch 'native.log';$signatures=Get-FactoryInstallerFailureSignatures $Workspace
function Match([string]$Text,[int]$Code){[IO.File]::WriteAllText($log,$Text);Find-FactoryInstallerFailure $log $Engine $signatures $Code}
switch($Engine){
    'inno'{
        $good="Dest filename: $path`r`nDeleteFile: The existing file appears to be in use (5). Retrying.`r`nDefaulting to Abort for suppressed message box`r`nRolling back changes."
        Assert ((Match $good 5).class -eq 'application-in-use') 'CAUSE_INNO_POSITIVE_LOST'
        Assert (-not (Match $good 1603)) 'CAUSE_INNO_WRONG_EXIT_MATCHED'
        Assert (-not (Match ($good.Replace('Defaulting to Abort',"Successfully installed the file.`r`nDefaulting to Abort")) 5)) 'CAUSE_INNO_SUCCESSFUL_RETRY_MATCHED'
        Assert (-not (Match ($good.Replace('Defaulting to Abort',("Dest filename: "+(Join-Path $root 'other.exe')+"`r`nDefaulting to Abort"))) 5)) 'CAUSE_INNO_DIFFERENT_DELETE_MATCHED'
        Assert (-not (Match ($good.Replace('Defaulting to Abort for suppressed message box','Replacement was retried successfully')) 5)) 'CAUSE_INNO_ABORT_NOT_REQUIRED'
        $earlier=$good.Replace($path,(Join-Path $root 'earlier.exe')).Replace('Defaulting to Abort for suppressed message box','Successfully installed the file.')
        $last=Match ($earlier+"`r`n"+$good) 5
        Assert ($last.executables.Count -eq 1 -and $last.executables[0].name -ceq 'fixture.exe') 'CAUSE_INNO_LEARNED_NONCAUSAL_DELETE'
    }
    'msi'{
        $held="The file '$path' is being held in use by the following process: Name: fixture, Id: 87654"
        $fatal="`r`nAction ended 00:00:00: InstallFiles. Return value 3.`r`nMainEngineThread is returning 1603"
        Assert ((Match ("Error 1306. The file '$path' is in use."+$fatal) 1603).class -eq 'application-in-use') 'CAUSE_MSI_1306_POSITIVE_LOST'
        Assert ((Match ($held+$fatal) 1603).class -eq 'application-in-use') 'CAUSE_MSI_HELD_POSITIVE_LOST'
        Assert (-not (Match $held 1603)) 'CAUSE_MSI_HELD_WITHOUT_FAILURE_MATCHED'
        Assert (-not (Match ($held+"`r`nInfo 1903. Scheduling reboot operation: Renaming file"+$fatal) 1603)) 'CAUSE_MSI_REBOOT_SCHEDULE_MATCHED'
        Assert (-not (Match ($held+"`r`nCustomAction Fixture returned actual error code 1603"+$fatal) 1603)) 'CAUSE_MSI_UNRELATED_ACTION_MATCHED'
        Assert (-not (Match ($held+$fatal) 3010)) 'CAUSE_MSI_REBOOT_EXIT_MATCHED'
        Assert (-not (Match ("Die Datei wird von einem Prozess verwendet."+$fatal) 1603)) 'CAUSE_MSI_LOCALISED_LOG_GUESSED'
    }
    'burn'{
        $good="Error 0x80070020: Failed to execute package path: '$path'`r`nApply complete, result: 0x80070020"
        $match=Match $good -2147024864
        Assert ($match.class -eq 'application-in-use' -and $match.executables.Count -eq 1 -and $match.executables[0].root -ceq $root) 'CAUSE_BURN_GUARDED_EXECUTABLE_REQUIRED'
        Assert (-not (Match ($good.Replace($path,(Join-Path $env:ProgramData 'Package Cache\fixture\setup.exe'))) -2147024864)) 'CAUSE_BURN_CACHE_CLASSIFIED'
        Assert (-not (Match "Error 0x80070020: cache sharing violation`r`nApply complete, result: 0x80070020" -2147024864)) 'CAUSE_BURN_NO_PATH_CLASSIFIED'
        Assert (-not (Match $good 1603)) 'CAUSE_BURN_WRONG_EXIT_MATCHED'
        Assert (-not (Match ($good.Split([char]13)[0]) -2147024864)) 'CAUSE_BURN_FINAL_FAILURE_NOT_REQUIRED'
    }
    'nullsoft'{Assert (-not (Match 'Error opening file for writing: fixture.exe' 2)) 'CAUSE_NSIS_EXIT_GUESSED'}
    default{throw 'Unknown fixture engine'}
}
'INSTALLER_CAUSALITY_PASSED'
