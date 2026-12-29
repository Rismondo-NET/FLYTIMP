# Native installer diagnostics. No application names or silent-switch guesses select an engine.
if(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'RunningAppRollback.ps1')){. (Join-Path $PSScriptRoot 'RunningAppRollback.ps1')}
function Get-FactoryInstallerNow {[DateTime]::UtcNow}
function Get-FactoryInstallerFailureSignatures([string]$Root){
    $data=Get-Content -LiteralPath (Join-Path $Root 'catalog/installer-failure-signatures.json') -Raw | ConvertFrom-Json -ErrorAction Stop
    if($data.schemaVersion -ne 1 -or @($data.engines).Count -ne 4){throw 'Invalid installer signature catalogue schema'}
    $seen=@{}
    foreach($entry in $data.engines){
        if($entry.engine -cnotin @('inno','msi','burn','nullsoft') -or $seen.ContainsKey($entry.engine)){throw 'Invalid or duplicate signature engine'}
        $seen[$entry.engine]=$true
        if($entry.rollbackClass -cnotin @('non-transactional-exe','transactional-msi')){throw 'Invalid rollback engine class'}
        if(-not @($entry.provenance).Count -or -not $entry.notes -or @($entry.rules).Count -gt 16){throw 'Invalid signature provenance/rules'}
        foreach($url in $entry.provenance){if($url -notmatch '^https://[^\s]+$'){throw 'Invalid signature source'}}
        foreach($rule in $entry.rules){
            if($rule.id -notmatch '^[a-z0-9-]{1,64}$' -or @($rule.allOf).Count -lt 1 -or @($rule.allOf).Count -gt 8){throw 'Invalid signature rule'}
            if(@($rule.exitCodes).Count -lt 1 -or @($rule.exitCodes).Count -gt 8){throw 'Invalid signature exit class'}
            foreach($code in $rule.exitCodes){if($code -isnot [int] -or $code -in @(0,1602,1618,1641,1707,3010)){throw 'Invalid signature exit code'}}
            $literals=@($rule.allOf)+@($rule.noneOf)+@($rule.terminal.start,$rule.terminal.end,$rule.terminal.after)+@($rule.terminal.rejectBetween)
            foreach($literal in @($literals | Where-Object {$null -ne $_})){if($literal -isnot [string] -or $literal.Length -lt 8 -or $literal.Length -gt 256 -or $literal -match '[\p{Cc}]'){throw 'Invalid bounded signature'}}
            foreach($field in @('noneOf','failureActions','wrapperActions')){if(@($rule.$field).Count -gt 8){throw 'Invalid signature context bound'}}
            foreach($action in @($rule.failureActions)+@($rule.wrapperActions)){if($action -and $action -notmatch '^[A-Za-z0-9_.-]{1,64}$'){throw 'Invalid failure action'}}
            if($rule.PSObject.Properties['requireGuardedExecutable'] -and $rule.requireGuardedExecutable -isnot [bool]){throw 'Invalid guarded evidence rule'}
        }
    }
    $data
}
function Get-FactoryInstallerFailurePolicy {
    Get-Variable -Name FactoryInstallerFailurePolicy -Scope Script -ValueOnly -ErrorAction SilentlyContinue
}
function Test-FactoryInstallerFailureContext([string]$Body,$Rule){
    foreach($literal in $Rule.noneOf){if($Body.IndexOf($literal,[StringComparison]::OrdinalIgnoreCase) -ge 0){return $false}}
    if($Rule.terminal){
        $end=$Body.LastIndexOf([string]$Rule.terminal.end,[StringComparison]::OrdinalIgnoreCase);if($end -lt 0){return $false}
        $start=$Body.LastIndexOf([string]$Rule.terminal.start,$end,[StringComparison]::OrdinalIgnoreCase)
        if($start -lt 0 -or $end-$start -gt 32768 -or $Body.IndexOf([string]$Rule.terminal.after,$end,[StringComparison]::OrdinalIgnoreCase) -lt 0){return $false}
        foreach($literal in $Rule.terminal.rejectBetween){if($Body.IndexOf($literal,$start,$end-$start,[StringComparison]::OrdinalIgnoreCase) -ge 0){return $false}}
    }
    if($Rule.failureActions){
        $failed=$false
        $actions=[regex]::Matches($Body,'Action ended [^\r\n]{0,128}?: (?<action>[A-Za-z0-9_. -]{1,128})\. Return value 3\.',[Text.RegularExpressions.RegexOptions]::IgnoreCase,[TimeSpan]::FromMilliseconds(50))
        foreach($match in $actions){$name=$match.Groups['action'].Value;if($Rule.failureActions -icontains $name){$failed=$true}elseif($Rule.wrapperActions -inotcontains $name){return $false}}
        if(-not $failed){return $false}
    }
    $true
}
function Find-FactoryInstallerFailure([string]$Path,[string]$Engine,$Signatures,[Nullable[int]]$ExitCode=$null){
    if(-not $Path -or -not $Signatures -or $null -eq $ExitCode){return}
    $stream=$null;$reader=$null;$watch=[Diagnostics.Stopwatch]::StartNew()
    try{
        # Only the caller's freshly requested local log is accepted. Do not follow redirects.
        if($Path -notmatch '^[A-Za-z]:\\' -or -not (Test-FactoryRunningSafePath $Path)){return}
        $stream=New-Object IO.FileStream($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        if($stream.Length -gt 4MB){return}
        $reader=New-Object IO.StreamReader($stream,[Text.Encoding]::UTF8,$true,4096)
        $buffer=New-Object char[] 4096;$text=New-Object Text.StringBuilder
        while(($count=$reader.Read($buffer,0,$buffer.Length)) -gt 0){
            if($watch.ElapsedMilliseconds -gt 2000 -or $text.Length+$count -gt 4MB){return}
            [void]$text.Append($buffer,0,$count)
        }
        $body=$text.ToString();$matched=$null
        foreach($entry in @($Signatures.engines | Where-Object {$_.engine -ceq $Engine})){
            foreach($rule in $entry.rules){
                if($rule.exitCodes -notcontains $ExitCode){continue}
                $all=$true
                foreach($literal in $rule.allOf){if($body.IndexOf($literal,[StringComparison]::OrdinalIgnoreCase) -lt 0){$all=$false;break}}
                if($all -and (Test-FactoryInstallerFailureContext $body $rule)){$matched=$rule.id;$matchedRule=$rule;break}
            }
        }
        if(-not $matched -or $watch.ElapsedMilliseconds -gt 2000){return}
        $executables=@();$destination='';$terminalExecutable=$null
        foreach($line in $body.Split([char]10)){
            if($watch.ElapsedMilliseconds -gt 2000){return}
            if($line.Length -gt 4096){continue}
            # Do not mine arbitrary command lines, friendly labels or DLL paths for image names.
            if($Engine -eq 'inno'){
                $index=$line.IndexOf('Dest filename: ',[StringComparison]::Ordinal)
                if($index -ge 0){$destination=$line.Substring($index+15).Trim().Trim('"')}
                if($line.Contains('DeleteFile: The existing file appears to be in use (5). Retrying.')){
                    $item=ConvertTo-FactoryLogExecutable $destination;$terminalExecutable=$item
                    if(-not $matchedRule.terminal -and $item){$executables+=@($item)}
                }
                if($matchedRule.terminal -and $line.IndexOf([string]$matchedRule.terminal.end,[StringComparison]::OrdinalIgnoreCase) -ge 0){$executables=@($terminalExecutable | Where-Object {$_})}
            }elseif($Engine -eq 'burn' -and $line.IndexOf('Error 0x80070020:',[StringComparison]::OrdinalIgnoreCase) -ge 0){
                $pattern='[''"](?<path>[A-Za-z]:\\[^''"\r\n]{1,1024}\.exe)[''"]'
                foreach($match in [regex]::Matches($line,$pattern,[Text.RegularExpressions.RegexOptions]::IgnoreCase,[TimeSpan]::FromMilliseconds(50))){$item=ConvertTo-FactoryLogExecutable $match.Groups['path'].Value;if($item){$executables+=@($item)}}
            }elseif($Engine -eq 'msi'){
                $pattern="(?:Error 1306\. The file '?|The file '?)(?<path>[A-Za-z]:\\[^'\r\n]{1,1024}\.exe)'? is (?:in use|being held in use)"
                $match=[regex]::Match($line,$pattern,[Text.RegularExpressions.RegexOptions]::IgnoreCase,[TimeSpan]::FromMilliseconds(50))
                if($match.Success){$item=ConvertTo-FactoryLogExecutable $match.Groups['path'].Value;if($item){$executables+=@($item)}}
            }
        }
        if($matchedRule.requireGuardedExecutable){
            $guard=Get-FactoryRunningRootGuard
            $executables=@($executables | Where-Object {$item=$_;$item.root -and -not @($guard.profiles | Where-Object {$_ -and ($item.root -ieq $_ -or $item.root.StartsWith(([string]$_).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase))}).Count})
            if(-not $executables.Count){return}
        }
        @{class='application-in-use';signature=$matched;executables=@($executables | Sort-Object @{Expression={$_.name}},@{Expression={$_.root}} -Unique | Select-Object -First 32)}
    }catch{return}finally{if($reader){$reader.Dispose()};if($stream){$stream.Dispose()};$watch.Stop()}
}
function ConvertTo-FactoryLogExecutable([string]$Path){
    if($Path -notmatch '^[A-Za-z]:\\[^\p{Cc}:]{1,1024}\.exe$'){return}
    $name=[IO.Path]::GetFileName($Path)
    if($name -notmatch '^[A-Za-z0-9_][A-Za-z0-9._-]{0,123}\.exe$' -or $name -match '^(?i:unins|uninstall|setup|installer|updater)(?:[\d_.-]|\.exe|$)'){return}
    $root=ConvertTo-FactoryRunningRoot ([IO.Path]::GetDirectoryName($Path))
    # Names can be logged even when their root is unsafe; persistence requires the root.
    @{name=$name;root=$root}
}
function Save-FactoryInstallerConflict($Policy,$Match){
    if(-not $Policy.markerId -or $Policy.context -ne 'system'){return}
    $guard=New-FactoryRunningRootGuard
    $safe=@($Match.executables | Where-Object {
        $candidate=$_
        $candidate.root -and (ConvertTo-FactoryRunningRoot $candidate.root $guard) -ceq $candidate.root -and
        -not @($guard.profiles | Where-Object {$_ -and ($candidate.root -ieq $_ -or $candidate.root.StartsWith(([string]$_).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase))}).Count
    })
    if(-not $safe.Count){return}
    $record=Get-FactoryRunningRecord $Policy.markerId
    $roots=@(@($record.roots)+@($safe | ForEach-Object {$_.root}) | Where-Object {$_} | Sort-Object -Unique)
    $names=@(@($record.executables)+@($safe | ForEach-Object {$_.name}) | Where-Object {$_} | Sort-Object -Unique)
    Set-FactoryRunningRecord $Policy.markerId $roots '' $names @($safe | ForEach-Object {$_.name}) @($safe | ForEach-Object {$_.root})
}
function Write-FactoryInstallerWait($Names,[string]$Reason='application-in-use',[string]$Damage='none'){
    $script:FactoryInstallerDamageFailure=$null
    $script:FactoryRunningWaiting=$true;$script:FactoryRunningReason=$Reason
    $action=Get-Variable -Name FactoryRunningAction -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if($action -notin @('install','update')){$action='install'}
    $record=[ordered]@{schema='factory.running-app.v1';time=(Get-FactoryInstallerNow).ToString('o');action=$action;status='waiting';reason=$Reason;exitCode=1602;installationConfirmed=$false;discoveredExecutables=@($Names);damage=$Damage}
    [void](Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress -Depth 4)))
}
function Invoke-FactoryLearnedConflictGate {
    $policy=Get-FactoryInstallerFailurePolicy
    if(-not $policy -or $policy.learnedGateEnabled -eq $false -or -not $policy.markerId -or $policy.context -ne 'system'){return}
    $record=Get-FactoryRunningRecord $policy.markerId
    if(-not $record -or -not @($record.roots | Where-Object {$_}).Count -or -not @($record.executables | Where-Object {$_}).Count){return}
    $names=@();$uncertain=$false;$watch=[Diagnostics.Stopwatch]::StartNew()
    try{
        $candidates=@(Get-FactoryRunningCandidates | Select-Object -First 4097)
        if($candidates.Count -gt 4096){throw 'Learned discovery truncated'}
        $excluded=Get-FactoryRunningExcludedIds $candidates
        $serviceImages=Get-FactoryRunningServiceImages
        foreach($candidate in $candidates){
            if($watch.ElapsedMilliseconds -gt 5000){throw 'Learned discovery budget exceeded'}
            if($excluded.ContainsKey([int]$candidate.ProcessId) -or (Test-FactoryRunningServiceImage $candidate $serviceImages)){continue}
            $path=[string]$candidate.ExecutablePath
            if(-not $path -or -not (Test-FactoryRunningSafePath $path)){
                if(@($record.executables) -icontains [string]$candidate.Name){$uncertain=$true}
                continue
            }
            if(@($record.executables) -inotcontains [IO.Path]::GetFileName($path)){continue}
            foreach($root in $record.roots){
                if($path.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)){
                    $item=ConvertTo-FactoryLogExecutable $path
                    if($item){$names+=@($item.name)}
                    break
                }
            }
        }
    }catch{$uncertain=$true}finally{$watch.Stop()}
    if($names.Count -or $uncertain){
        Write-FactoryInstallerWait @($names | Sort-Object -Unique) $(if($uncertain){'learned-discovery-unavailable'}else{'learned-remaining-conflict'})
        Close-ADTSession -ExitCode 1602
        throw 'A learned application conflict remains'
    }
}
function Get-FactorySourceReturnCodes($Recipe,$Release){
    $codes=@{}
    $reserved=@(0,1602,1618,1641,1707,3010,60001,69050)+@($Recipe.installerPolicy.returnCodes | ForEach-Object {[int]$_.returnCode})
    foreach($row in @($Release.expectedReturnCodes)){
        if($null -eq $row -or $null -eq $row.InstallerReturnCode){continue}
        $value=[long]$row.InstallerReturnCode
        if($value -lt [int]::MinValue -or $value -gt [uint32]::MaxValue){continue}
        $code=[int]$(if($value -gt [int]::MaxValue){$value-4294967296L}else{$value})
        if($code -in $reserved){continue}
        $mapping=switch($row.ReturnResponse){
            'rebootRequiredToFinish' {@{type='softReboot';exitCode=3010}}
            'rebootInitiated' {@{type='hardReboot';exitCode=1641}}
            'installInProgress' {@{type='retry';exitCode=1618}}
            'packageInUse' {@{type='retry';exitCode=1602}}
            'packageInUseByApplication' {@{type='retry';exitCode=1602}}
            'fileInUse' {@{type='retry';exitCode=1602}}
            'cancelledByUser' {@{type='retry';exitCode=1602}}
        }
        if($mapping){$codes[$code]=$mapping}
    }
    foreach($value in @($Release.installerSuccessCodes)){
        if($null -eq $value -or $value -lt [int]::MinValue -or $value -gt [uint32]::MaxValue){continue}
        $code=[int]$(if($value -gt [int]::MaxValue){[long]$value-4294967296L}else{$value})
        if($code -notin $reserved -and -not $codes.ContainsKey($code)){$codes[$code]=@{type='success';exitCode=0}}
    }
    $codes
}
function Get-FactorySourceProcessParameters {
    $parameters=@{}
    $sourceCodes=Get-Variable -Name FactorySourceCodes -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if($sourceCodes){
        $session=Get-ADTSession
        $entries=$sourceCodes.PSObject.Properties
        $success=@($entries | Where-Object {$_.Value.type -eq 'success'} | ForEach-Object {[int]$_.Name})
        $reboot=@($entries | Where-Object {$_.Value.type -in @('softReboot','hardReboot')} | ForEach-Object {[int]$_.Name})
        if($success.Count){$parameters.SuccessExitCodes=@($session.AppSuccessExitCodes)+$success}
        if($reboot.Count){$parameters.RebootExitCodes=@($session.AppRebootExitCodes)+$reboot}
        $parameters.PassThru=$true
    }
    $parameters
}
function Set-FactorySourceInstallerOutcome($Result){
    if($null -eq $Result.ExitCode){return}
    $sourceCodes=Get-Variable -Name FactorySourceCodes -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    $mapping=if($sourceCodes){$sourceCodes.([string]$Result.ExitCode)}
    if($mapping -and $mapping.type -ne 'retry'){[void](Get-ADTSession).SetExitCode([int]$mapping.exitCode)}
}
function Set-FactoryMspReturnCodes([string]$Command,$Codes){
    $config=ConvertTo-FactoryJsonExpression ([ordered]@{codes=ConvertTo-FactorySourceCodeObject $Codes})
    'function Get-FactorySourceProcessParameters {'+${function:Get-FactorySourceProcessParameters}.ToString()+"}`r`n"+
        'function Set-FactorySourceInstallerOutcome {'+${function:Set-FactorySourceInstallerOutcome}.ToString()+"}`r`n"+
        "`$script:FactorySourceCodes = ($config).codes`r`n`$sourceParameters = Get-FactorySourceProcessParameters`r`n"+
        "try { `$result = $Command @sourceParameters -ExitOnProcessFailure:`$false -ErrorAction Stop; Set-FactorySourceInstallerOutcome `$result } catch {"+
        " if (`$_.FullyQualifiedErrorId -like 'ProcessExitCodeError*' -and `$null -ne `$_.TargetObject.ExitCode) {"+
        " `$mapping = `$script:FactorySourceCodes.([string]`$_.TargetObject.ExitCode); if (`$mapping.exitCode -eq 1618) { Close-ADTSession -ExitCode 1618 } }; throw }"
}
function Set-FactoryAppxReturnCodes([string]$Command,$Codes){
    $config=ConvertTo-FactoryJsonExpression (ConvertTo-FactorySourceCodeObject $Codes)
    @"
try {
$Command
} catch {
    `$sourceCodes = $config
    `$exception = `$_.Exception
    `$mapping = `$null
    while (`$exception -and -not `$mapping) {
        `$mapping = `$sourceCodes.([string]`$exception.HResult)
        `$exception = `$exception.InnerException
    }
    if (-not `$mapping) { throw }
    if (`$mapping.type -eq 'retry') { Close-ADTSession -ExitCode ([int]`$mapping.exitCode); throw }
    [void](Get-ADTSession).SetExitCode([int]`$mapping.exitCode)
}
"@
}
function ConvertTo-FactorySourceCodeObject($Codes){
    $result=[ordered]@{}
    foreach($code in @($Codes.Keys | Sort-Object)){$result[[string]$code]=$Codes[$code]}
    $result
}
function Complete-FactoryNativeInstallerFailure($Failure,[string]$Log,[string]$Engine,[string]$Action,$Damage=$null,$Rollback=$null){
    # Only PSADT's typed process result proves an installer exit. Launch/host errors are rethrown unchanged.
    if($Failure.FullyQualifiedErrorId -notlike 'ProcessExitCodeError*' -or $null -eq $Failure.TargetObject.ExitCode){return}
    $code=[int]$Failure.TargetObject.ExitCode;$policy=Get-FactoryInstallerFailurePolicy
    $sourceCodes=Get-Variable -Name FactorySourceCodes -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    $mapped=if($Action -eq 'Install' -and $sourceCodes){$sourceCodes.([string]$code)}
    if($mapped.exitCode -eq 1618){Close-ADTSession -ExitCode 1618;return}
    if($Action -eq 'Install' -and $code -ne 1618 -and $policy){
        $match=Find-FactoryInstallerFailure $Log $Engine $policy.signatures $code
        if($match){
            try{Save-FactoryInstallerConflict $policy $match}catch{Write-FactoryRunningWarning 'log-evidence-write-failed'}
            $repairIncomplete=$Rollback -and $Rollback.damageDetected -and -not $Rollback.restoreVerified
            if(-not $Damage -or $Damage.damaged -or -not $Damage.complete -or $repairIncomplete){
                $script:FactoryRunningWaiting=$false;$script:FactoryRunningReason='application-in-use'
                $state=if($repairIncomplete -or ($Damage -and $Damage.damaged)){'damage-unrepaired'}else{'damage-unverified'}
                $script:FactoryInstallerDamageFailure=@{exitCode=$code;damage=$state}
                $purpose=Get-Variable -Name FactoryRunningAction -Scope Script -ValueOnly -ErrorAction SilentlyContinue;if($purpose -notin @('install','update')){$purpose='install'}
                $record=[ordered]@{schema='factory.running-app.v1';time=(Get-FactoryInstallerNow).ToString('o');action=$purpose;status='failed';reason='application-in-use';damage=$state;exitCode=$code;installationConfirmed=$false;discoveredExecutables=@($match.executables | ForEach-Object {$_.name})}
                [void](Write-ADTLogEntry -Message ('FACTORY_OUTCOME '+($record | ConvertTo-Json -Compress -Depth 4)))
                Close-ADTSession -ExitCode $code;return
            }
            $script:FactoryRunningWaiting=$true;$script:FactoryRunningReason='application-in-use'
            Write-FactoryInstallerWait @($match.executables | ForEach-Object {$_.name}) 'application-in-use' $(if($Rollback.damageDetected -and $Rollback.restoreVerified){'repaired'}else{'none'})
            Close-ADTSession -ExitCode 1602
            return
        }
    }
    if($mapped.exitCode -eq 1602 -and $Damage.complete -and -not $Damage.damaged -and
        -not ($Rollback.damageDetected -and -not $Rollback.restoreVerified)){
        Write-FactoryInstallerWait @() 'application-in-use'
        Close-ADTSession -ExitCode 1602;return
    }
    Close-ADTSession -ExitCode $code
}
function Start-FactoryLoggedMsiProcess {
    [CmdletBinding()]
    param([string]$Action='Install',[string]$FilePath,[string[]]$Transforms,[string[]]$Patches,[string]$AdditionalArgumentList,[scriptblock]$Operation,[scriptblock]$BeforeInstall)
    $script:FactoryInstallerDamageFailure=$null;Invoke-FactoryLearnedConflictGate
    $script:FactoryPreviousRemovalStarted=$false
    if($BeforeInstall){& $BeforeInstall}
    $preFacts=$null;if($Action -eq 'Install' -and -not $script:FactoryPreviousRemovalStarted){$preFacts=Get-FactoryRollbackPreFacts}
    $parameters=@{};foreach($entry in $PSBoundParameters.GetEnumerator()){if($entry.Key -notin @('Operation','BeforeInstall')){$parameters[$entry.Key]=$entry.Value}}
    # 4.1.8 appends _Install.log and honors an explicit MSI.LogPath override.
    $config=Get-ADTConfig;$session=Get-ADTSession;$nativeLog=$null
    if($AdditionalArgumentList -notmatch '(?i)(?:^|\s)[-/]l' -and $Action -eq 'Install'){
        $name='Factory_'+[guid]::NewGuid().ToString('N');$parameters.LogFileName=$name
        $root=if($config.MSI.LogPath){$config.MSI.LogPath}elseif($session.LogPath){$session.LogPath}else{$config.Toolkit.LogPath}
        $leaf=$name+'_Install'
        if(-not (Test-ADTCallerIsAdmin)){$leaf+='_'+(Remove-ADTInvalidFileNameChars -Name ([Environment]::UserName))}
        $nativeLog=Join-Path $root ($leaf+'.log')
    }
    # Local defaults apply to the unchanged native command in the operation block.
    # Preserve unrelated author defaults and never change the caller's dictionary.
    $inherited=Get-Variable -Name PSDefaultParameterValues -ValueOnly -ErrorAction SilentlyContinue
    $PSDefaultParameterValues=@{}
    if($inherited -and -not $inherited['Disabled']){
        foreach($key in $inherited.Keys){
            if($key -ieq 'Disabled'){continue}
            $parts=[string]$key -split ':',2
            if($parts.Count -eq 2 -and 'Start-ADTMsiProcess' -like $parts[0] -and @(@('LogFileName','ExitOnProcessFailure','ErrorAction') | Where-Object {$_ -like $parts[1]}).Count){continue}
            $PSDefaultParameterValues[$key]=$inherited[$key]
        }
    }
    $PSDefaultParameterValues['Start-ADTMsiProcess:ExitOnProcessFailure']=$false
    $PSDefaultParameterValues['Start-ADTMsiProcess:ErrorAction']='Stop'
    if($nativeLog){$PSDefaultParameterValues['Start-ADTMsiProcess:LogFileName']=$parameters.LogFileName}
    $sourceParameters=Get-FactorySourceProcessParameters
    foreach($entry in $sourceParameters.GetEnumerator()){$PSDefaultParameterValues['Start-ADTMsiProcess:'+$entry.Key]=$entry.Value}
    try{
        if($sourceParameters.Count){
            $nativeResult=if($Operation){& $Operation}else{Start-ADTMsiProcess @parameters -ExitOnProcessFailure:$false -ErrorAction Stop}
            Set-FactorySourceInstallerOutcome $nativeResult
        }elseif($Operation){& $Operation}
        else{Start-ADTMsiProcess @parameters -ExitOnProcessFailure:$false -ErrorAction Stop}
    }
    catch{$failure=$_;Complete-FactoryNativeInstallerFailure $failure $nativeLog 'msi' 'Install' (Test-FactoryRollbackDamage $preFacts);throw $failure}
}
# Inno: https://jrsoftware.org/ishelp/topic_setupcmdline.htm
# Burn: https://github.com/wixtoolset/wix/blob/main/src/burn/engine/core.cpp
function Get-FactoryInstallerEngine([string]$Path,[string]$DeclaredEngine){
    if($DeclaredEngine -in @('inno','burn','nullsoft')){return @{engine=$DeclaredEngine.ToLowerInvariant();source='release-metadata'}}
    # Evergreen, manual and uploaded EXEs may not include engine metadata. Read the
    # Inno format identifier from the payload without loading or executing it.
    # Bound memory and inspection to 8 MiB; an unrecognized payload stays unknown.
    $stream=[IO.File]::OpenRead($Path)
    try{
        $buffer=New-Object byte[] 65536;$tail='';$remaining=8MB
        while($remaining -gt 0 -and ($read=$stream.Read($buffer,0,[Math]::Min($buffer.Length,$remaining))) -gt 0){
            $text=$tail+[Text.Encoding]::ASCII.GetString($buffer,0,$read)
            if($text -cmatch 'Inno Setup Setup Data \([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?\)'){return @{engine='inno';source='payload-header'}}
            $tail=$text.Substring([Math]::Max(0,$text.Length-128));$remaining-=$read
        }
    }finally{$stream.Dispose()}
    @{engine='unknown';source='unrecognized-payload'}
}
function Get-FactoryNativeLogPolicy([string]$Engine,[string]$Arguments){
    if($Engine -notin @('inno','burn')){return 'unsupported'}
    # Keep quoted property values together: TEXT="message /LOG=example" isn't a log switch.
    $tokens=[regex]::Matches($Arguments,'(?:"[^"]*"|[^\s"]+)+')
    foreach($token in $tokens){
        $value=$token.Value.Trim('"')
        if(($Engine -eq 'inno' -and $value -match '^/LOG(?:=|$)') -or
           ($Engine -eq 'burn' -and $value -match '^[-/](?:xlog|log|l)(?:[+]*)(?:=|$)')){return 'explicit'}
    }
    'automatic'
}
function Start-FactoryLoggedProcess {
    [CmdletBinding()]
    param([Parameter(Mandatory=$true)][string]$FilePath,[string]$ArgumentList,
        [ValidateSet('inno','burn','unknown','nullsoft')][string]$Engine='unknown',
        [ValidateSet('Install','Uninstall')][string]$Action='Install',[scriptblock]$BeforeInstall)
    if($Action -eq 'Install'){$script:FactoryInstallerDamageFailure=$null;$script:FactoryPreviousRemovalStarted=$false;Invoke-FactoryLearnedConflictGate}
    $policy=Get-FactoryNativeLogPolicy $Engine $ArgumentList;$nativeLog=$null
    if($policy -eq 'automatic'){
        try{
            # Use the configured persistent folder, not a session's compressed-log staging directory.
            $config=Get-ADTConfig;$session=Get-ADTSession
            $root=Join-Path ([string]$config.Toolkit.LogPath) 'Installer'
            if($root -match '["\r\n]'){throw 'Installer log folder contains invalid characters'}
            [void][IO.Directory]::CreateDirectory($root)
            $name=[regex]::Replace([string]$session.InstallName,'[^A-Za-z0-9._-]','_')
            if($name.Length -gt 100){$name=$name.Substring(0,100)}
            $nativeLog=Join-Path $root ($name+'_'+$Action+'_'+(Get-FactoryInstallerNow).ToString('yyyyMMddTHHmmssfff')+'_'+[guid]::NewGuid().ToString('N')+'.log')
            $option=if($Engine -eq 'inno'){'/LOG="'+$nativeLog+'"'}else{'-log "'+$nativeLog+'"'}
            $ArgumentList=($ArgumentList+' '+$option).Trim()
            Write-ADTLogEntry -Message "Native installer log requested ($Engine): [$nativeLog]."
        }catch{
            $nativeLog=$null
            Write-ADTLogEntry -Message ('Native installer log could not be prepared: '+$_.Exception.Message) -Severity 2
        }
    }elseif($policy -eq 'explicit'){
        Write-ADTLogEntry -Message "Native installer logging ($Engine) uses the existing command's logging option; no option was added."
    }else{
        Write-ADTLogEntry -Message "Native installer logging is not configured: engine [$Engine] has no verified logging switch. The toolkit log records process execution only." -Severity 2
    }
    # Deliberate removal has its own recovery marker and must never trigger restoration of the outgoing app.
    if($BeforeInstall){& $BeforeInstall}
    $rollback=$null;$preFacts=$null
    if($Action -eq 'Install' -and -not $script:FactoryPreviousRemovalStarted){
        if(Get-Command Start-FactoryRollbackSnapshot -ErrorAction SilentlyContinue){$rollback=Start-FactoryRollbackSnapshot $Engine}
        $preFacts=Get-FactoryRollbackPreFacts
    }
    $sourceParameters=if($Action -eq 'Install'){Get-FactorySourceProcessParameters}else{@{}}
    try{
        if($sourceParameters.Count){
            $nativeResult=Start-ADTProcess -FilePath $FilePath -ArgumentList $ArgumentList -ExitOnProcessFailure:$false -ErrorAction Stop @sourceParameters
            Set-FactorySourceInstallerOutcome $nativeResult
        }else{Start-ADTProcess -FilePath $FilePath -ArgumentList $ArgumentList -ExitOnProcessFailure:$false -ErrorAction Stop}
        Complete-FactoryRollbackSnapshot $rollback 0 -Succeeded
    }
    catch{
        $failure=$_
        $nativeCode=$null;if($failure.FullyQualifiedErrorId -like 'ProcessExitCodeError*' -and $null -ne $failure.TargetObject.ExitCode){$nativeCode=[int]$failure.TargetObject.ExitCode}
        Complete-FactoryRollbackSnapshot $rollback $nativeCode
        Complete-FactoryNativeInstallerFailure $failure $nativeLog $Engine $Action (Test-FactoryRollbackDamage $preFacts) $rollback
        throw $failure
    }
    finally{
        if($nativeLog){
            if(Test-Path -LiteralPath $nativeLog -PathType Leaf){Write-ADTLogEntry -Message "Native installer log saved: [$nativeLog]."}
            else{Write-ADTLogEntry -Message "Installer did not create the requested native log: [$nativeLog]." -Severity 2}
        }
    }
}
function Set-FactoryInstallerLogging([string]$Command,[string]$Engine,[string]$Action,[string]$Source,$Recipe=$null,$BuildContext=$null,$MsiMetadata=$null,$SourceCodes=$null,[string]$BeforeInstall=''){
    $folder=Join-Path $Source 'SupportFiles\FactoryScripts'
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $folder 'InstallerLogging.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'RunningAppRollback.ps1') -Destination (Join-Path $folder 'RunningAppRollback.ps1') -Force
    # Only factory-generated commands pass here. Custom scripts are left to their author.
    $originalCommand=$Command
    if($Engine -eq 'msi'){
        $prefix='Start-ADTMsiProcess -Action Install -FilePath '
        $index=$originalCommand.IndexOf($prefix,[StringComparison]::Ordinal)
        if($index -lt 0 -or $originalCommand.IndexOf($prefix,$index+1,[StringComparison]::Ordinal) -ge 0){throw 'Expected a factory-generated MSI install command'}
        $main=$originalCommand.Substring($index);$arguments=''
        $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($main,[ref]$tokens,[ref]$errors)
        if($errors){throw 'Generated MSI command does not parse'}
        $native=$ast.Find({param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -ceq 'Start-ADTMsiProcess'},$true)
        for($i=0;$i -lt $native.CommandElements.Count-1;$i++){
            if($native.CommandElements[$i] -is [Management.Automation.Language.CommandParameterAst] -and $native.CommandElements[$i].ParameterName -eq 'AdditionalArgumentList'){$arguments=[string]$native.CommandElements[$i+1].SafeGetValue();break}
        }
        # Keep the exact native line and arguments for existing transform/patch capture seams.
        $command="Invoke-FactoryLearnedConflictGate`r`n    "+$originalCommand.Substring(0,$index)+"Start-FactoryLoggedMsiProcess -AdditionalArgumentList "+(Quote-PS $arguments)+" -Operation {`r`n    "+$main+"`r`n    }"
    }elseif(-not $Command.StartsWith('Start-ADTProcess -FilePath ')){throw 'Expected a factory-generated installer command'}
    if($Engine -ne 'msi'){$command=('Start-FactoryLoggedProcess -Engine '+(Quote-PS $Engine)+' -Action '+(Quote-PS $Action)+' -FilePath ')+$Command.Substring('Start-ADTProcess -FilePath '.Length)}
    $load=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\InstallerLogging.ps1')`r`n"
    if($Recipe -and $Action -eq 'Install'){
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'RunningAppDiscovery.ps1') -Destination (Join-Path $folder 'RunningAppDiscovery.ps1') -Force
        $id=[string]$BuildContext.markerId
        if($id){$id=([guid]$id).ToString('D').ToLowerInvariant()}
        $identities=@(Get-FactoryRunningAppIdentities $Recipe $MsiMetadata $BuildContext.release)
        $signatures=Get-FactoryInstallerFailureSignatures ([IO.Path]::GetDirectoryName($PSScriptRoot))
        $signatures=(Invoke-FactoryBuildCatalogue 'installer-failure-signatures.json' $signatures @{engine=$Engine}).result
        if($FactoryBuildSelections){$FactoryBuildSelections.failureEngine=$Engine}
        $config=@{learnedGateEnabled=[bool]$Recipe.runningApp.enabled;markerId=$id;context=$(if($Recipe.installContext -eq 'user'){'user'}else{'system'});signatures=$signatures;discovery=@{enabled=$true;discoverFromInstallLocation=$true;discovery=@{markerId=$id;identities=$identities;profiles=@(Get-FactoryRegisteredProductData $identities);detectionRoot=''}}}
        $load+=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\RunningAppDiscovery.ps1')`r`nfunction Convert-FactoryProductName {"+(Get-FactoryDetectionFunction 'Convert-FactoryProductName')+"}`r`n`$script:FactoryInstallerFailurePolicy = "+(ConvertTo-FactoryJsonExpression $config)+"`r`n"
    }
    if($SourceCodes.Count){$load+='$script:FactorySourceCodes = '+(ConvertTo-FactoryJsonExpression (ConvertTo-FactorySourceCodeObject $SourceCodes))+"`r`n"}
    if($BeforeInstall){$command+=' -BeforeInstall {'+"`r`n"+$BeforeInstall+"`r`n}"}
    $load+"    "+$command
}
