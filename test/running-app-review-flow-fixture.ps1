param([string]$Root,[string]$Output,[string]$Case,[string]$Helper='',[string]$PolicyHelper='')
. (Join-Path $Root 'test/running-app-flow-fixture.ps1') -Root $Root -Output $Output -DiscoveryHelper $Helper -PolicyHelper $PolicyHelper -DefinitionsOnly
Set-StrictMode -Version 1
function Get-ADTEnvironmentTable {@{RunAsActiveUser=$script:environmentUser}}
function Initialize {
    Reset
    $script:environmentUser=$script:users[0]
}
switch($Case){
    'explicit-paths' {
        $target=Join-Path $Output 'target';New-Item -ItemType Directory -Path $target -Force | Out-Null
        $junction=Join-Path $Output 'junction';New-Item -ItemType Junction -Path $junction -Target $target | Out-Null
        try{
            foreach($path in @((Join-Path $junction 'explicitfixture.exe'),(Join-Path $Output (('x'*280)+'\explicitfixture.exe')),(Join-Path $env:windir 'explicitfixture.exe'),(Join-Path $Output 'explicitfixture.dll'),(Join-Path $Output 'setup.exe'))){
                Initialize;$script:explicitRunning=$true
                $script:explicitName=if([IO.Path]::GetFileName($path) -eq 'setup.exe'){'setup'}else{'explicitfixture'}
                $script:policy.processes=@(@{name=$script:explicitName})
                $script:candidates=@([pscustomobject]@{Name=($script:explicitName+'.exe');ExecutablePath=$path;ProcessId=87656;ParentProcessId=0;SessionId=55;OwnerSid=$script:users[0].SID})
                function Get-FactoryRunningCandidates {$script:candidates}
                Run
                Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $script:welcome.Count -eq 1) 'REVIEW_EXPLICIT_INELIGIBLE_PATH_DROPPED'
                $script:candidates[0].OwnerSid='S-1-5-18';$script:welcome=@();Run
                Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0) 'REVIEW_EXPLICIT_INELIGIBLE_OWNER_IGNORED'
            }
            Initialize;$script:explicitRunning=$true;$script:candidates=@([pscustomobject]@{Name='explicitfixture.exe';ExecutablePath=(Join-Path $Output 'explicitfixture.exe');ProcessId=$PID;ParentProcessId=0;SessionId=55;OwnerSid=$script:users[0].SID})
            Run;Assert $script:installerInvoked 'REVIEW_OWN_EXPLICIT_PROCESS_NOT_EXCLUDED'
        }finally{[IO.Directory]::Delete($junction,$false)}
    }
    'welcome-exact' {
        function Configure-ExactNames {
            Initialize
            $script:explicitRunning=$true
            $script:policy.processes+=@(@{name='inactivefixture'},@{name='foreignfixture'})
        }
        Configure-ExactNames;$script:result='clear';Run
        $expected=@('explicitfixture',[IO.Path]::GetFileNameWithoutExtension($product.binaryFileName) | Sort-Object)
        $actual=@($script:welcome[0].CloseProcesses | ForEach-Object {$_.Name} | Sort-Object)
        Assert ($script:welcome.Count -eq 1 -and $actual.Count -eq 2 -and ($actual -join '|') -ceq ($expected -join '|')) 'VERIFY_WELCOME_NAMES_NOT_EXACT'
        foreach($kind in @('other-session','foreign-owner','both')){
            Configure-ExactNames
            if($kind -in @('other-session','both')){
                $script:candidates+=@([pscustomobject]@{Name=$product.binaryFileName;ExecutablePath=(Join-Path $folder $product.binaryFileName);ProcessId=87658;ParentProcessId=0;SessionId=0;OwnerSid='S-1-5-18'})
            }
            if($kind -in @('foreign-owner','both')){
                $script:candidates+=@([pscustomobject]@{Name='foreignfixture.exe';ExecutablePath=(Join-Path $folder 'foreignfixture.exe');ProcessId=87659;ParentProcessId=0;SessionId=55;OwnerSid='S-1-5-18'})
            }
            Run
            Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked -and $script:code -eq 1602) 'VERIFY_UNSAFE_NAMES_REACHED_WELCOME'
        }
        $script:rule.behavior='close';Run
        $expected=@('explicitfixture','foreignfixture',[IO.Path]::GetFileNameWithoutExtension($product.binaryFileName) | Sort-Object)
        $actual=@($script:welcome[0].CloseProcesses | ForEach-Object {$_.Name} | Sort-Object)
        Assert ($script:welcome.Count -eq 1 -and $actual.Count -eq 3 -and ($actual -join '|') -ceq ($expected -join '|')) 'VERIFY_EXPLICIT_CLOSE_NAMES_NOT_EXACT'
    }
    'skip-conflict' {
        Initialize;$script:rule.behavior='skip';Run
        Assert (-not $script:installerInvoked -and $script:code -eq 1602) 'REVIEW_SKIP_CONFLICT_INSTALLED'
    }
    'resnapshot' {
        Initialize;$script:appear=$true;Run
        Assert ($script:snapshots -ge 2 -and -not $script:installerInvoked -and $script:welcome.Count -eq 0) 'REVIEW_RESNAPSHOT_NEW_INSTANCE_AUTHORIZED'
    }
    'cim-missing-name' {
        Initialize;$script:explicitRunning=$true
        # The native Get-Process-shaped source sees explicitfixture, while
        # both complete CIM snapshots contain only the known owned product.
        function Get-FactoryRunningCandidates {$script:snapshots++;$script:candidates}
        Run
        Assert ($script:snapshots -ge 2 -and $script:welcome.Count -eq 0 -and -not $script:installerInvoked -and $script:code -eq 1602) 'VERIFY_CIM_MISSING_NAME_AUTHORIZED'
        Assert ((Last-Outcome).reason -eq 'conflict-outside-user-session') 'VERIFY_CIM_MISSING_NAME_REASON_WRONG'
    }
    'owner-sid' {
        Initialize;$script:candidates[0].OwnerSid='S-1-5-18';Run
        Assert (-not $script:installerInvoked -and $script:code -eq 1602 -and $script:welcome.Count -eq 0) 'REVIEW_DIFFERENT_SID_SAME_SESSION_AUTHORIZED'
    }
    'environment-user' {
        Initialize;$script:environmentUser=[pscustomobject]@{SessionId=55;SID='S-1-5-18'};Run
        Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0 -and (Last-Outcome).reason -eq 'interactive-user-changed') 'REVIEW_STORED_INTERACTIVE_USER_CHANGED'
        Initialize;$script:environmentUser=[pscustomobject]@{SessionId=99;SID=$script:users[0].SID};Run
        Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0) 'REVIEW_STORED_INTERACTIVE_SESSION_CHANGED'
        Initialize;$script:environmentUser=$null;Run
        Assert (-not $script:installerInvoked -and $script:welcome.Count -eq 0) 'REVIEW_MISSING_STORED_INTERACTIVE_USER_AUTHORIZED'
    }
    'quoted-name' {
        Initialize;$script:policy.processes=@();$script:candidates[0].Name='"'+$product.binaryFileName.ToUpperInvariant()+'"';$script:result='clear';Run
        Assert ($script:installerInvoked -and $script:welcome.Count -eq 1) 'REVIEW_QUOTED_EXE_NAME_NOT_USER_CLOSEABLE'
    }
    'window-write' {
        Initialize;$script:policy | Add-Member silentDays 2
        function Set-FactoryRunningWindow {param($MarkerId,$Action,$Value)}
        Run
        Assert ($script:welcome.Count -eq 1 -and -not $script:installerInvoked -and $script:FactoryRunningCadence.window -eq 'expired') 'REVIEW_UNWRITABLE_WINDOW_SUPPRESSED'
    }
    'busy-count' {
        Initialize;$script:busy=$true
        for($i=0;$i -lt 3;$i++){Run;Assert ($script:welcome.Count -eq 0 -and -not $script:installerInvoked) 'REVIEW_BUSY_INITIAL_LIMIT_CHANGED'}
        Run
        Assert ($script:welcome.Count -eq 1 -and -not $script:installerInvoked) 'REVIEW_BUSY_COUNT_UNBOUNDED'
        $script:welcome=@();Run
        Assert ($script:welcome.Count -eq 1 -and -not $script:installerInvoked) 'REVIEW_BUSY_COUNT_UNBOUNDED'
    }
    'busy-age' {
        Initialize;$script:busy=$true;Run;$script:now=$script:now.AddHours(24);Run
        Assert ($script:welcome.Count -eq 1 -and -not $script:installerInvoked) 'REVIEW_BUSY_AGE_UNBOUNDED'
    }
    'busy-error' {
        Initialize
        function Test-ADTUserIsBusy {throw 'Fixture busy source unavailable'}
        Run
        Assert ($script:welcome.Count -eq 1 -and -not $script:installerInvoked) 'REVIEW_BUSY_ERROR_SUPPRESSED'
    }
    'busy-reset' {
        Initialize;$script:busy=$true;Run;$script:busy=$false;Run
        Assert ($null -eq $script:busyState) 'REVIEW_BUSY_CONSECUTIVE_COUNT_NOT_RESET'
        $script:busy=$true;$script:welcome=@();Run
        Assert ($script:welcome.Count -eq 0 -and $script:busyState.count -eq 1) 'REVIEW_BUSY_NEW_EPISODE_WRONG_COUNT'
    }
    default {throw 'Unknown flow review case'}
}
@{valid=$true;case=$Case} | ConvertTo-Json -Compress
