# Opt-in endpoint discovery and machine records. Windows PowerShell 5.1.
function Get-FactoryRunningNow {[DateTime]::UtcNow}
function Write-FactoryRunningWarning([string]$Reason){try{[void](Write-ADTLogEntry -Message ('FACTORY_RUNNING '+$Reason) -Severity 2)}catch{}}
function Get-FactoryRunningRegistryRoot {'SOFTWARE\FLYTIMP\RunningApp'}
function Open-FactoryRunningRecordBase {[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryView]::Registry64)}
function New-FactoryRunningRecordSecurity {
    $security=New-Object Security.AccessControl.RegistrySecurity
    $security.SetAccessRuleProtection($true,$false)
    foreach($sid in @('S-1-5-18','S-1-5-32-544')){
        $identity=New-Object Security.Principal.SecurityIdentifier($sid)
        $security.AddAccessRule((New-Object Security.AccessControl.RegistryAccessRule($identity,'FullControl','ContainerInherit','None','Allow')))
    }
    $security
}
function Set-FactoryRunningRecordAcl($Key){$Key.SetAccessControl((New-FactoryRunningRecordSecurity))}
function Get-FactoryRunningProfileRoots {
    $base=$null;$key=$null
    try{
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryView]::Registry64)
        $key=$base.OpenSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList')
        if($key){
            [string]$key.GetValue('ProfilesDirectory')
            foreach($name in @($key.GetSubKeyNames() | Select-Object -First 256)){
                $profile=$key.OpenSubKey($name);if(-not $profile){continue}
                try{[string]$profile.GetValue('ProfileImagePath')}finally{$profile.Dispose()}
            }
        }
    }catch{Write-FactoryRunningWarning 'profile-roots-unavailable'}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Get-FactoryRunningUserFolders {
    # Loaded users can redirect known folders outside their profile. Read paths
    # only, without loading hives or inspecting another user's files.
    $base=$null;$watch=[Diagnostics.Stopwatch]::StartNew();$count=0
    try{
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::Users,[Microsoft.Win32.RegistryView]::Registry64)
        foreach($sid in @($base.GetSubKeyNames() | Select-Object -First 256)){
            foreach($relative in @('Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders','Environment')){
                $key=$base.OpenSubKey($sid+'\'+$relative);if(-not $key){continue}
                try{foreach($name in @($key.GetValueNames() | Select-Object -First 64)){
                    if(++$count -gt 512 -or $watch.ElapsedMilliseconds -gt 500){return}
                    if($relative -eq 'Environment' -and $name -notin @('TEMP','TMP','OneDrive','OneDriveCommercial','OneDriveConsumer')){continue}
                    $value=$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                    if($value -is [string] -and $value -match '^[A-Za-z]:\\'){$value}
                }}finally{$key.Dispose()}
            }
        }
    }catch{Write-FactoryRunningWarning 'user-folders-unavailable'}finally{if($base){$base.Dispose()};$watch.Stop()}
}
function New-FactoryRunningRootGuard {
    $profiles=@(Get-FactoryRunningProfileRoots)+@($env:USERPROFILE,$env:PUBLIC)
    $userFolders=@(Get-FactoryRunningUserFolders)
    $folders=@($env:ProgramFiles,${env:ProgramFiles(x86)},$env:ProgramW6432,$env:ProgramData,$env:CommonProgramFiles,${env:CommonProgramFiles(x86)},$env:CommonProgramW6432,$env:OneDrive,$env:OneDriveConsumer,$env:OneDriveCommercial,$env:TEMP,$env:TMP)+$profiles+$userFolders
    $trees=@($env:windir,$env:PUBLIC,$env:CommonProgramFiles,${env:CommonProgramFiles(x86)},$env:CommonProgramW6432,$env:OneDrive,$env:OneDriveConsumer,$env:OneDriveCommercial)+$userFolders
    foreach($profile in $profiles){if($profile){foreach($child in @('Downloads','Desktop','Documents','Pictures','Videos','Music','OneDrive','AppData','AppData\Local','AppData\LocalLow','AppData\Roaming','AppData\Local\Temp')){$folders+=Join-Path $profile $child}}}
    foreach($programs in @($env:ProgramFiles,${env:ProgramFiles(x86)},$env:ProgramW6432)){if($programs){$trees+=Join-Path $programs 'WindowsApps'}}
    if($env:ProgramData){$trees+=@(Join-Path $env:ProgramData 'Microsoft';Join-Path $env:ProgramData 'Package Cache')}
    $folders=@(@($folders)+@($trees) | Where-Object {$_} | ForEach-Object {[Environment]::ExpandEnvironmentVariables([string]$_).TrimEnd('\')})
    $trees=@($trees | Where-Object {$_} | ForEach-Object {[Environment]::ExpandEnvironmentVariables([string]$_).TrimEnd('\')})
    @{profiles=$profiles;folders=$folders;trees=$trees;decisions=@{}}
}
function Get-FactoryRunningRootGuard {
    $guard=Get-Variable -Name FactoryRunningRootGuard -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if($guard){$guard}else{New-FactoryRunningRootGuard}
}
function Test-FactoryRunningBroadRoot([string]$Path,$Guard=(Get-FactoryRunningRootGuard)){
    foreach($profile in $Guard.profiles){
        if($profile -and $Path.StartsWith(([string]$profile).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){
            $relative=$Path.Substring(([string]$profile).TrimEnd('\').Length+1)
            if($relative -match '^OneDrive(?: - [^\\]+)?(?:\\|$)'){return $true}
        }
    }
    foreach($folder in $Guard.folders){if($folder -ieq $Path -or $folder.StartsWith($Path+'\',[StringComparison]::OrdinalIgnoreCase)){return $true}}
    foreach($tree in $Guard.trees){if($Path.StartsWith($tree+'\',[StringComparison]::OrdinalIgnoreCase)){return $true}}
    # A default profile might not have a surviving ProfileList entry.
    $Path -match '^[A-Za-z]:\\Users\\[^\\]+(?:$|\\(?:Downloads|Desktop|Documents|Pictures|Videos|Music|OneDrive(?: - [^\\]+)?(?:\\.*)?|AppData(?:\\(?:[^\\]+|Local\\Temp))?)$)'
}
function Test-FactoryRunningSafePath([string]$Path){
    # Do not infer identity or a broad root through a junction/symlink. This also
    # avoids version-info reads through a redirect to a remote or unrelated tree.
    $current=$Path
    for($i=0;$i -lt 64 -and $current;$i++){
        try{if(([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) -ne 0){return $false}}
        catch [IO.FileNotFoundException] {} catch [IO.DirectoryNotFoundException] {} catch{return $false}
        $current=[IO.Path]::GetDirectoryName($current)
    }
    -not [bool]$current
}
function ConvertTo-FactoryRunningRoot([string]$Path,$Guard=$null){
    if(-not $Path -or $Path.Length -gt 1024 -or $Path -match '[\p{Cc}*?]'){return}
    try{
        $path=[Environment]::ExpandEnvironmentVariables($Path).Trim().Trim('"').Replace('/','\')
        if($path -notmatch '^[A-Za-z]:\\[^:]+$'){return}
        $path=[IO.Path]::GetFullPath($path).TrimEnd('\')
        if(@($path.Substring(3).Split('\') | Where-Object {$_}).Count -lt 2){return}
        if(-not $Guard){$Guard=Get-FactoryRunningRootGuard}
        if($Guard.decisions.ContainsKey($path)){if($Guard.decisions[$path]){$path};return}
        if(Test-FactoryRunningBroadRoot $path $Guard){$Guard.decisions[$path]=$false;return}
        if(-not (Test-FactoryRunningSafePath $path)){$Guard.decisions[$path]=$false;return}
        $Guard.decisions[$path]=$true
        $path
    }catch{return}
}
function Get-FactoryRunningLearnedEntries($Record,[DateTime]$Observed){
    $items=@();$now=Get-FactoryRunningNow
    if($Record.PSObject.Properties['learnedExecutables']){$source=@($Record.learnedExecutables)}
    else{$source=@($Record.executables | ForEach-Object {@{name=$_;learnedUtc=$Observed.ToString('o')}})}
    foreach($entry in $source){
        if($items.Count -ge 32){break}
        if($entry.name -isnot [string] -or $entry.name -notmatch '^[A-Za-z0-9_][A-Za-z0-9._-]{0,123}\.exe$' -or @($items | Where-Object {$_.name -ieq $entry.name}).Count){continue}
        try{$date=[DateTime]::ParseExact([string]$entry.learnedUtc,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()}catch{continue}
        $age=$now-$date
        if($age.TotalDays -lt 0 -or $age.TotalDays -gt 180){continue}
        $items+=@(@{name=$entry.name;learnedUtc=$date.ToString('o')})
    }
    $items
}
function Get-FactoryRunningRootObservations($Record,[DateTime]$Observed){
    $items=@();$now=Get-FactoryRunningNow
    $legacy=-not $Record.PSObject.Properties['rootObservations']
    foreach($root in $Record.roots){
        if($root -isnot [string]){continue}
        if($legacy){$first=$Observed;$last=$Observed}
        else{
            if($Record.rootObservations -isnot [array] -or $Record.rootObservations.Count -gt 32){Write-FactoryRunningWarning 'record-root-ignored';continue}
            $entry=@($Record.rootObservations | Where-Object {$null -ne $_ -and $_.PSObject.Properties['root'] -and $_.root -is [string] -and $_.root -ieq $root})
            if($entry.Count -ne 1){Write-FactoryRunningWarning 'record-root-ignored';continue}
            try{
                $first=[DateTime]::ParseExact([string]$entry[0].firstLearnedUtc,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
                $last=[DateTime]::ParseExact([string]$entry[0].lastObservedUtc,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
            }catch{Write-FactoryRunningWarning 'record-root-ignored';continue}
        }
        $rootAge=$now-$last
        if($first -gt $last -or $last -gt $Observed -or $rootAge.TotalDays -lt 0){Write-FactoryRunningWarning 'record-root-ignored';continue}
        if($rootAge.TotalDays -gt 180){continue}
        $items+=@(@{root=$root;firstLearnedUtc=$first.ToString('o');lastObservedUtc=$last.ToString('o')})
    }
    $items
}
function Get-FactoryRunningRecord([string]$MarkerId){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryRunningRecordBase
        $key=$base.OpenSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id,$false);if(-not $key){return}
        if($key.GetValueKind('Record') -ne [Microsoft.Win32.RegistryValueKind]::String){return}
        $json=[string]$key.GetValue('Record');if($json.Length -gt 40000){return}
        $record=$json | ConvertFrom-Json -ErrorAction Stop
        if($record.schema -ne 1 -or $record.markerId -cne $id -or $record.roots -isnot [array] -or $record.roots.Count -gt 32){return}
        $observed=[DateTime]::ParseExact([string]$record.observedUtc,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
        $age=(Get-FactoryRunningNow)-$observed
        if($age.TotalDays -lt 0 -or $age.TotalDays -gt 180){return}
        $guard=Get-FactoryRunningRootGuard;$safe=@();$rootObservations=@(Get-FactoryRunningRootObservations $record $observed);$keptObservations=@()
        foreach($root in $record.roots){
            if($root -isnot [string] -or (ConvertTo-FactoryRunningRoot $root $guard) -cne $root){Write-FactoryRunningWarning 'record-root-ignored';continue}
            $entry=@($rootObservations | Where-Object {$_.root -ieq $root} | Select-Object -First 1)
            if(-not $entry.Count){continue}
            $safe+=@($root)
            $keptObservations+=@($entry[0])
        }
        $record.roots=$safe
        $record | Add-Member -NotePropertyName rootObservations -NotePropertyValue $keptObservations -Force
        $learned=@(Get-FactoryRunningLearnedEntries $record $observed)
        $record | Add-Member -NotePropertyName learnedExecutables -NotePropertyValue $learned -Force
        $record | Add-Member -NotePropertyName executables -NotePropertyValue @($learned | ForEach-Object {$_.name}) -Force
        $record
    }catch{Write-FactoryRunningWarning 'record-read-ignored'}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Set-FactoryRunningRecord([string]$MarkerId,$Roots,[string]$FirstConflictUtc='',$Executables=$null,$FreshExecutables=$null,$FreshRoots=@()){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant()
        $guard=Get-FactoryRunningRootGuard
        $safe=@($Roots | ForEach-Object {ConvertTo-FactoryRunningRoot ([string]$_) $guard} | Sort-Object -Unique | Select-Object -First 32)
        $old=Get-FactoryRunningRecord $id
        $now=(Get-FactoryRunningNow).ToString('o');$rootObservations=@()
        foreach($root in $safe){
            $previous=@($old.rootObservations | Where-Object {$_.root -ieq $root} | Select-Object -First 1)
            $first=if($previous.Count){$previous[0].firstLearnedUtc}else{$now}
            $last=if(@($FreshRoots) -icontains $root){$now}elseif($previous.Count){$previous[0].lastObservedUtc}else{$now}
            $rootObservations+=@(@{root=$root;firstLearnedUtc=$first;lastObservedUtc=$last})
        }
        $record=[ordered]@{schema=1;markerId=$id;observedUtc=$now;roots=$safe;rootObservations=$rootObservations;firstConflictUtc=$FirstConflictUtc}
        if($null -eq $Executables){$Executables=@($old.executables);$FreshExecutables=@()}
        elseif($null -eq $FreshExecutables){$FreshExecutables=@($Executables)}
        $names=@($Executables | Where-Object {$_ -is [string] -and $_ -match '^[A-Za-z0-9_][A-Za-z0-9._-]{0,123}\.exe$'} | Select-Object -Unique -First 32)
        $learned=@()
        foreach($name in $names){
            $previous=@($old.learnedExecutables | Where-Object {$_.name -ieq $name} | Select-Object -First 1)
            $date=if(@($FreshExecutables) -icontains $name){(Get-FactoryRunningNow).ToString('o')}elseif($previous.Count){$previous[0].learnedUtc}else{$null}
            if($date){$learned+=@(@{name=$name;learnedUtc=$date})}
        }
        if($safe.Count -and $learned.Count){$record.executables=@($learned | ForEach-Object {$_.name});$record.learnedExecutables=$learned}
        $json=$record | ConvertTo-Json -Compress -Depth 4
        if($json.Length -gt 40000){throw 'Running record exceeds bounded size'}
        $base=Open-FactoryRunningRecordBase
        # Running-app state never creates a health marker or its intermediate key.
        $key=$base.CreateSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id)
        Set-FactoryRunningRecordAcl $key
        $key.SetValue('Record',$json,[Microsoft.Win32.RegistryValueKind]::String)
    }catch{Write-FactoryRunningWarning 'record-write-failed'}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Remove-FactoryRunningRecord([string]$MarkerId){
    $base=$null
    try{$id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryRunningRecordBase;$base.DeleteSubKeyTree((Get-FactoryRunningRegistryRoot)+'\'+$id,$false)}
    catch{Write-FactoryRunningWarning 'record-remove-failed'}finally{if($base){$base.Dispose()}}
}
function Get-FactoryRunningStamp([string]$MarkerId,[string]$Name){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryRunningRecordBase
        $key=$base.OpenSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id,$false)
        if($key -and $key.GetValue($Name)){
            $date=[DateTime]::ParseExact([string]$key.GetValue($Name),'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
            if($date -le (Get-FactoryRunningNow)){$date}
        }
    }catch{Write-FactoryRunningWarning 'window-read-ignored'}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Set-FactoryRunningStamp([string]$MarkerId,[string]$Name,$Value){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryRunningRecordBase
        if($null -eq $Value){$key=$base.OpenSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id,$true);if($key){$key.DeleteValue($Name,$false)}}
        else{$key=$base.CreateSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id);Set-FactoryRunningRecordAcl $key;$key.SetValue($Name,([DateTime]$Value).ToUniversalTime().ToString('o'),[Microsoft.Win32.RegistryValueKind]::String)}
    }catch{Write-FactoryRunningWarning 'window-write-failed'}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Get-FactoryRunningWindow([string]$MarkerId,[ValidateSet('install','update','uninstall')][string]$Action){Get-FactoryRunningStamp $MarkerId ('FirstConflictUtc_'+$Action)}
function Set-FactoryRunningWindow([string]$MarkerId,[ValidateSet('install','update','uninstall')][string]$Action,$Value){Set-FactoryRunningStamp $MarkerId ('FirstConflictUtc_'+$Action) $Value}
# When a process snapshot was first unavailable for this action, for one
# continuous episode. Future and malformed values read as absent, like a window
# origin; so does an abandoned episode older than seven days.
function Get-FactoryRunningUnavailableSince([string]$MarkerId,[ValidateSet('install','update','uninstall')][string]$Action){
    $date=Get-FactoryRunningStamp $MarkerId ('UnavailableSinceUtc_'+$Action)
    if($date -and ((Get-FactoryRunningNow)-$date).TotalDays -le 7){$date}
}
function Set-FactoryRunningUnavailableSince([string]$MarkerId,[ValidateSet('install','update','uninstall')][string]$Action,$Value){Set-FactoryRunningStamp $MarkerId ('UnavailableSinceUtc_'+$Action) $Value}
function Clear-FactoryRunningUnavailableSince([string]$MarkerId){
    # Ends the episode for every action of the marker.
    foreach($action in @('install','update','uninstall')){if(Get-FactoryRunningUnavailableSince $MarkerId $action){Set-FactoryRunningUnavailableSince $MarkerId $action $null}}
}
function Get-FactoryRunningBusy([string]$MarkerId,[ValidateSet('install','update','uninstall')][string]$Action){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryRunningRecordBase
        $key=$base.OpenSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id,$false);if(-not $key){return}
        $json=[string]$key.GetValue('BusyState_'+$Action);if(-not $json -or $json.Length -gt 512){return}
        $busy=$json | ConvertFrom-Json -ErrorAction Stop
        if($busy.schema -ne 1 -or $busy.count -isnot [int] -or $busy.count -lt 1 -or $busy.count -gt 3){return}
        $first=[DateTime]::ParseExact([string]$busy.firstUtc,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
        if($first -gt (Get-FactoryRunningNow)){return}
        @{firstUtc=$first;count=[int]$busy.count}
    }catch{Write-FactoryRunningWarning 'busy-record-read-ignored'}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Set-FactoryRunningBusy([string]$MarkerId,[ValidateSet('install','update','uninstall')][string]$Action,$Value){
    $base=$null;$key=$null
    try{
        $id=([guid]$MarkerId).ToString('D').ToLowerInvariant();$base=Open-FactoryRunningRecordBase
        if($null -eq $Value){$key=$base.OpenSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id,$true);if($key){$key.DeleteValue('BusyState_'+$Action,$false)}}
        else{
            $key=$base.CreateSubKey((Get-FactoryRunningRegistryRoot)+'\'+$id);Set-FactoryRunningRecordAcl $key
            $record=@{schema=1;firstUtc=([DateTime]$Value.firstUtc).ToUniversalTime().ToString('o');count=[int]$Value.count}
            $key.SetValue('BusyState_'+$Action,($record | ConvertTo-Json -Compress),[Microsoft.Win32.RegistryValueKind]::String)
        }
    }catch{Write-FactoryRunningWarning 'busy-record-write-failed'}finally{if($key){$key.Dispose()};if($base){$base.Dispose()}}
}
function Reset-FactoryRunningWindow([string]$MarkerId){
    foreach($action in @('install','update','uninstall')){Set-FactoryRunningWindow $MarkerId $action $null;Set-FactoryRunningBusy $MarkerId $action $null}
    Clear-FactoryRunningUnavailableSince $MarkerId
}
function Get-FactoryRunningCadence($Policy,$Rule,[string]$Action){
    $now=Get-FactoryRunningNow
    $state=@{reason='';window='disabled';interval='disabled';deadlineReached=$false}
    if($Rule.deferDeadline){$state.deadlineReached=$now -ge [DateTime]::Parse($Rule.deferDeadline).ToUniversalTime()}
    if($state.deadlineReached){$state.window='deadline';$state.interval='deadline';return $state}
    if($Policy.silentDays -gt 0){
        $first=Get-FactoryRunningWindow $Policy.discovery.markerId $Action
        if(-not $first -or $first -gt $now){
            Set-FactoryRunningWindow $Policy.discovery.markerId $Action $now
            $first=Get-FactoryRunningWindow $Policy.discovery.markerId $Action
        }
        $state.window='expired'
        if($first -and ($now-$first).TotalDays -lt $Policy.silentDays){$state.window='active';$state.reason='silent-window';return $state}
    }
    if($Policy.deferIntervalHours -gt 0 -and ($Rule.deferTimes -gt 0 -or $Rule.deferDeadline)){
        $state.interval='due';$reset=$false
        try{
            $history=Get-ADTDeferHistory
            if($history.DeferRunIntervalLastTime){
                $last=([DateTime]$history.DeferRunIntervalLastTime).ToUniversalTime()
                if($last -gt $now){$reset=$true}
                elseif(($now-$last).TotalHours -lt $Policy.deferIntervalHours){$state.interval='not-due';$state.reason='defer-interval';return $state}
            }
        }catch{$reset=$true;Write-FactoryRunningWarning 'interval-history-invalid'}
        if($reset){
            try{
                Set-ADTDeferHistory -DeferRunInterval ([TimeSpan]::FromHours($Policy.deferIntervalHours)) -DeferRunIntervalLastTime $now.ToLocalTime()
                $state.interval='clock-reset';$state.reason='defer-interval';return $state
            }catch{$state.interval='repair-failed';Write-FactoryRunningWarning 'interval-history-repair-failed'}
        }
    }
    $busy=$false
    try{$busy=[bool](Test-ADTUserIsBusy)}catch{Write-FactoryRunningWarning 'busy-state-unknown'}
    if($busy){
        $previous=Get-FactoryRunningBusy $Policy.discovery.markerId $Action
        if($previous -and ($previous.count -ge 3 -or ($now-[DateTime]$previous.firstUtc).TotalHours -ge 24)){return $state}
        $next=@{firstUtc=$(if($previous){[DateTime]$previous.firstUtc}else{$now});count=$(if($previous){$previous.count+1}else{1})}
        Set-FactoryRunningBusy $Policy.discovery.markerId $Action $next
        $saved=Get-FactoryRunningBusy $Policy.discovery.markerId $Action
        if($saved -and $saved.count -eq $next.count -and [DateTime]$saved.firstUtc -eq $next.firstUtc){$state.reason='user-busy'}
    }else{Set-FactoryRunningBusy $Policy.discovery.markerId $Action $null}
    $state
}
function Complete-FactoryRunningRecord {
    try{
        $policy=$script:FactoryRunningRecordPolicy;$session=Get-ADTSession;$code=[int]$session.GetExitCode()
        if($code -in @(1602,1618)){return}
        $mapping=@($policy.returnCodes | Where-Object {$_.returnCode -eq $code} | Select-Object -First 1)
        $success=if($mapping.Count){$mapping[0].type -in @('success','softReboot','hardReboot')}else{$code -in @(0,1707,1641,3010)}
        if(-not $success){return}
        if($session.DeploymentType.ToString() -ieq 'Uninstall'){Remove-FactoryRunningRecord $policy.discovery.markerId}
        elseif($session.DeploymentType.ToString() -ieq 'Install'){
            $watch=[Diagnostics.Stopwatch]::StartNew()
            $roots=@(Get-FactoryRunningRegistrations $policy $watch | ForEach-Object {ConvertTo-FactoryRunningRoot ([string]$_.installLocation)})
            $freshRoots=@($roots)
            $record=Get-FactoryRunningRecord $policy.discovery.markerId
            $roots=@(Merge-FactoryRunningRoots (@($roots)+@($record.roots)))
            Set-FactoryRunningRecord $policy.discovery.markerId $roots '' $null $null $freshRoots
            Reset-FactoryRunningWindow $policy.discovery.markerId
        }
    }catch{Write-FactoryRunningWarning 'completion-record-failed'}
}
function Get-FactoryRunningCandidates([switch]$RequireSelf){
    $candidates=@(Get-CimInstance -ClassName Win32_Process -Property ExecutablePath,Name,ProcessId,ParentProcessId,SessionId -OperationTimeoutSec 2 -ErrorAction Stop | Select-Object -First 4097)
    # A real untruncated snapshot always contains this deployment's own process.
    if($RequireSelf -and $candidates.Count -le 4096 -and -not @($candidates | Where-Object {[int]$_.ProcessId -eq [int]$PID}).Count){throw 'Process snapshot incomplete'}
    $candidates
}
function Get-FactoryRunningSnapshot($Watch){
    # One immediate second attempt, only while the existing five-second budget
    # still leaves room for its two-second operation timeout.
    $snapshot=$null
    try{$snapshot=@(Get-FactoryRunningCandidates -RequireSelf | Select-Object -First 4097)}
    catch{
        if($Watch.ElapsedMilliseconds -gt 3000){throw}
        Write-FactoryRunningWarning 'process-snapshot-retry'
        $snapshot=@(Get-FactoryRunningCandidates -RequireSelf | Select-Object -First 4097)
    }
    $snapshot
}
function Get-FactoryRunningDetectionRoot($Policy){
    $fallback=[string]$Policy.discovery.detectionRoot
    $native=if($env:ProgramW6432){$env:ProgramW6432}else{$env:ProgramFiles}
    $x86=if(${env:ProgramFiles(x86)}){${env:ProgramFiles(x86)}}else{$env:ProgramFiles}
    $fallback=$fallback.Replace('%ProgramW6432%',$native).Replace('%ProgramFiles(x86)%',$x86).Replace('%ProgramFiles%',$(if($Policy.discovery.architecture -eq 'x86'){$x86}else{$native}))
    @(ConvertTo-FactoryRunningRoot $fallback)
}
function Get-FactoryRunningInstalledEvidence($Policy){
    # A running instance needs an installed copy. These sources need no process
    # snapshot: live identity-matched registration, a durable record with roots,
    # or the existing detection folder. Unreadable registration counts as evidence.
    try{if(@(Get-FactoryRunningRegistrations $Policy ([Diagnostics.Stopwatch]::StartNew())).Count){return $true}}
    catch{Write-FactoryRunningWarning 'installed-evidence-unavailable';return $true}
    $record=Get-FactoryRunningRecord ([string]$Policy.discovery.markerId)
    if($record -and @($record.roots).Count){return $true}
    @(Get-FactoryRunningDetectionRoot $Policy | Where-Object {[IO.Directory]::Exists([string]$_)}).Count -gt 0
}
function Get-FactoryRunningServices {
    # Read only: no service control. A truncated/failed query grants no exemption.
    $services=@(Get-CimInstance -ClassName Win32_Service -Property PathName,ProcessId -OperationTimeoutSec 2 -ErrorAction Stop | Select-Object -First 1025)
    if($services.Count -gt 1024){throw 'Service snapshot truncated'}
    $services
}
function Get-FactoryRunningServiceImages([switch]$NullOnFailure){
    $images=@{}
    try{
        foreach($service in @(Get-FactoryRunningServices)){
            if($service.ProcessId -le 0){continue}
            $command=[Environment]::ExpandEnvironmentVariables([string]$service.PathName).Trim()
            $path=''
            if($command -match '^"([A-Za-z]:\\[^"\r\n]+\.exe)"(?:\s|$)'){$path=$matches[1]}
            elseif($command -match '^([A-Za-z]:\\[^"\r\n]*?\.exe)(?:\s|$)'){$path=$matches[1]}
            if($path){$images[[int]$service.ProcessId]=[IO.Path]::GetFullPath($path)}
        }
    }catch{Write-FactoryRunningWarning 'service-images-unavailable';if($NullOnFailure){return $null};return @{}}
    $images
}
function Test-FactoryRunningServiceImage($Candidate,$Images){
    # PID AND exact image: another user's instance of the same binary still counts.
    $Images.ContainsKey([int]$Candidate.ProcessId) -and [string]$Candidate.ExecutablePath -ieq [string]$Images[[int]$Candidate.ProcessId]
}
function Merge-FactoryRunningRoots($Roots){
    $guard=Get-FactoryRunningRootGuard
    $safe=@($Roots | ForEach-Object {ConvertTo-FactoryRunningRoot ([string]$_) $guard} | Sort-Object -Unique)
    # Records preserve each precise learned root, including nested locations.
    @($safe | Select-Object -First 32)
}
function Get-FactoryRunningOwnerSid($Candidate){
    try{$owner=Invoke-CimMethod -InputObject $Candidate -MethodName GetOwnerSid -OperationTimeoutSec 1 -ErrorAction Stop;if($owner.ReturnValue -eq 0){[string]$owner.Sid}}catch{}
}
function ConvertTo-FactoryRunningName([string]$Name){$Name.Trim().Trim('"') -replace '(?i)\.exe$',''}
function Test-FactoryRunningUserCanClose($Conflicts,$User){
    if(-not $Conflicts.snapshotComplete -or -not $User.SID -or $null -eq $User.SessionId){return $false}
    $watch=[Diagnostics.Stopwatch]::StartNew();$count=0
    foreach($name in $Conflicts.names){
        $instances=@($Conflicts.instances | Where-Object {(ConvertTo-FactoryRunningName ([string]$_.Name)) -ieq $name})
        if(-not $instances.Count){return $false}
        foreach($instance in $instances){
            if(++$count -gt 128 -or $watch.ElapsedMilliseconds -gt 3000 -or $null -eq $instance.SessionId -or [int]$instance.SessionId -ne [int]$User.SessionId){return $false}
            $sid=Get-FactoryRunningOwnerSid $instance
            if(-not $sid -or $sid -cne [string]$User.SID){return $false}
        }
    }
    $true
}
function Get-FactoryRunningVersionInfo([string]$Path,[int]$Milliseconds){
    if(-not ('Factory.RunningVersionInfo' -as [type])){
        Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Threading.Tasks;
namespace Factory {
    public static class RunningVersionInfo {
        public static FileVersionInfo Read(string path, int milliseconds) {
            var task = Task.Run(() => FileVersionInfo.GetVersionInfo(path));
            if (!task.Wait(milliseconds)) throw new TimeoutException();
            return task.Result;
        }
    }
}
'@
    }
    [Factory.RunningVersionInfo]::Read($Path,[Math]::Max(1,$Milliseconds))
}
function Test-FactoryRunningIdentity($Policy,[string]$Path,$Info){
    if(-not $Info -or -not $Info.ProductName -or -not $Info.CompanyName){return $false}
    $binary=Convert-FactoryProductName ([string]$Info.ProductName)
    foreach($identity in @($Policy.discovery.identities)){
        $name=Convert-FactoryProductName ([string]$identity.name)
        $company=[string]$identity.publisher
        # Same whole-phrase relation and normalizer as detection, plus mandatory company identity.
        $related=$name -and $binary -and ($binary -eq $name -or $binary -match ('(?:^|\s)'+[regex]::Escape($name)+'(?:$|\s)') -or $name -match ('(?:^|\s)'+[regex]::Escape($binary)+'(?:$|\s)'))
        if($related -and $company -and $company.Trim() -ieq ([string]$Info.CompanyName).Trim()){return $true}
    }
    foreach($profile in @($Policy.discovery.profiles)){
        if($profile.binaryProductNames -icontains ([string]$Info.ProductName).Trim() -and $profile.binaryCompanyName -ieq ([string]$Info.CompanyName).Trim() -and $profile.binaryFileName -ieq [IO.Path]::GetFileName($Path)){return $true}
    }
    $false
}
function Get-FactoryRunningRegistrations($Policy,$Watch){
    $count=0
    foreach($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){
        if($view -eq [Microsoft.Win32.RegistryView]::Registry64 -and -not [Environment]::Is64BitOperatingSystem){continue}
        $base=$null;$root=$null
        try{
            $base=Open-FactoryRunningRegistrationBase $view
            $root=$base.OpenSubKey((Get-FactoryRunningRegistrationRoot));if(-not $root){continue}
            foreach($keyName in $root.GetSubKeyNames()){
                if(++$count -gt 2048 -or $Watch.ElapsedMilliseconds -gt 5000){throw 'Registration budget exceeded'}
                $key=$root.OpenSubKey($keyName);if(-not $key){continue}
                try{
                    if($key.GetValue('SystemComponent') -eq 1){continue}
                    $entry=@{view=$view.ToString();key=$keyName;name=[string]$key.GetValue('DisplayName');publisher=[string]$key.GetValue('Publisher');installLocation=[string]$key.GetValue('InstallLocation');bundleProviderKey=[string]$key.GetValue('BundleProviderKey');bundleUpgradeCodes=@($key.GetValue('BundleUpgradeCode'))}
                    # The detection identity predicate, including name AND exact code/publisher.
                    if(@($Policy.discovery.identities | Where-Object {
                        $sameName=$_.name -and (Convert-FactoryProductName $_.name) -eq (Convert-FactoryProductName $entry.name)
                        $exactCode=($_.productCode -and $_.productCode -ieq $entry.key) -or ($_.upgradeCode -and $entry.bundleProviderKey -and $entry.bundleUpgradeCodes -contains $_.upgradeCode)
                        $sameName -and ($exactCode -or ($_.publisher -and $_.publisher.Trim() -ieq $entry.publisher.Trim()))
                    }).Count){$entry}
                }finally{$key.Dispose()}
            }
        }finally{if($root){$root.Dispose()};if($base){$base.Dispose()}}
    }
}
function Open-FactoryRunningRegistrationBase($View){[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,$View)}
function Get-FactoryRunningRegistrationRoot {'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'}
function Get-FactoryRunningExcludedIds($Candidates){
    $excluded=@{};$excluded[[int]$PID]=$true;$parents=@{}
    foreach($candidate in $Candidates){$parents[[int]$candidate.ProcessId]=[int]$candidate.ParentProcessId}
    $ancestor=[int]$PID
    for($i=0;$i -lt 64 -and $parents.ContainsKey($ancestor);$i++){$ancestor=$parents[$ancestor];if($excluded.ContainsKey($ancestor)){break};$excluded[$ancestor]=$true}
    # Descendants of this deployment only; siblings in the caller's session remain candidates.
    $descendants=@{};$descendants[[int]$PID]=$true
    for($i=0;$i -lt 64;$i++){
        $changed=$false
        foreach($candidate in $Candidates){if($descendants.ContainsKey([int]$candidate.ParentProcessId) -and -not $descendants.ContainsKey([int]$candidate.ProcessId)){$descendants[[int]$candidate.ProcessId]=$true;$excluded[[int]$candidate.ProcessId]=$true;$changed=$true}}
        if(-not $changed){break}
    }
    $excluded
}
function Get-FactoryRunningDiscovery($Policy){
    # snapshot: complete, partial (read but truncated or ended early) or unavailable (unread).
    $empty=@{names=@();roots=@();signal='none';rootSource='none';candidates=@();eligibleIds=@{};excludedIds=@{};matchedIds=@{};processListComplete=$false;complete=$false;snapshot='unavailable'}
    if(-not $Policy.discoverFromInstallLocation){return $empty}
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $names=@();$learned=@();$identityRoots=@();$candidates=@();$eligible=@{};$excluded=@{};$matched=@{};$serviceIds=@{};$candidateLoopComplete=$false;$snapshotRead=$false;$servicesRead=$false
    $msix=$Policy.discovery.msix
    $previousGuard=Get-Variable -Name FactoryRunningRootGuard -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    try{
        $programFiles=([string]$(if($env:ProgramW6432){$env:ProgramW6432}else{$env:ProgramFiles})).TrimEnd('\')
        if(-not $msix){$script:FactoryRunningRootGuard=New-FactoryRunningRootGuard}
        $options=[Text.RegularExpressions.RegexOptions]::IgnoreCase -bor [Text.RegularExpressions.RegexOptions]::CultureInvariant
        $packagePattern=[regex]::new('\\WindowsApps\\(?<name>[A-Za-z0-9.-]{3,50})_(?<version>[0-9]{1,5})(?:\.(?<version>[0-9]{1,5})){3}_(?:neutral|x86|x64|arm|arm64|x86a64)_(?:[A-Za-z0-9.-]{0,30}|~)_(?<publisher>[0-9abcdefghjkmnpqrstvwxyz]{13})\\',$options)
        $candidates=@(Get-FactoryRunningSnapshot $watch);$snapshotRead=$true
        $snapshotComplete=$candidates.Count -le 4096
        $candidates=@($candidates | Select-Object -First 4096)
        $excluded=Get-FactoryRunningExcludedIds $candidates
        $serviceImages=Get-FactoryRunningServiceImages -NullOnFailure
        # Without the service list no process can be cleared as a non-service: the Welcome guard must not
        # read this process list as complete. Conflict detection keeps 0.53.1's behaviour. This holds for
        # MSIX too: a per-user service runs in the user's session.
        $servicesRead=$null -ne $serviceImages
        if($null -eq $serviceImages){$serviceImages=@{}}
        $roots=@();$learned=@();$names=@();$signals=@();$cache=@{};$eligible=@{}
        foreach($candidate in $candidates){
            if($watch.ElapsedMilliseconds -gt 5000){throw 'Discovery budget exceeded'}
            $path=[string]$candidate.ExecutablePath
            if(Test-FactoryRunningServiceImage $candidate $serviceImages){$serviceIds[[int]$candidate.ProcessId]=$true;continue}
            if(-not $path -or $path.Length -gt 1024 -or $path -notmatch '^[A-Za-z]:\\[^\p{Cc}:]+\.exe$' -or $excluded.ContainsKey([int]$candidate.ProcessId)){continue}
            $package=$packagePattern.Match($path)
            # A package store is the default <ProgramFiles>\WindowsApps or a package volume's <drive>:\WindowsApps.
            # A WindowsApps folder deeper inside an ordinary installation is not a store.
            $storeRoot=if($package.Success){$path.Substring(0,$package.Index)}else{''}
            $inStore=$package.Success -and (($programFiles -and [string]::Equals($storeRoot,$programFiles,[StringComparison]::OrdinalIgnoreCase)) -or $storeRoot -match '^[A-Za-z]:$') -and
                -not @($package.Groups['version'].Captures | Where-Object {[int]$_.Value -gt [uint16]::MaxValue}).Count
            if($msix){
                if(-not $inStore -or
                    -not [string]::Equals($package.Groups['name'].Value,$msix.name,[StringComparison]::OrdinalIgnoreCase) -or
                    -not [string]::Equals($package.Groups['publisher'].Value,$msix.publisherId,[StringComparison]::OrdinalIgnoreCase) -or
                    -not [string]::Equals([IO.Path]::GetFullPath($path),$path,[StringComparison]::OrdinalIgnoreCase)){continue}
            }
            if($env:windir -and $path.StartsWith($env:windir.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){continue}
            # An MSIX path has already matched this family's folder in a protected package store; a failed
            # attribute check there must not hide the package's own running program.
            if(-not $msix -and -not (Test-FactoryRunningSafePath $path)){continue}
            if($msix){
                # Windows runs every service in session 0; an MSIX package never claims a process there.
                if($null -eq $candidate.SessionId -or [int]$candidate.SessionId -eq 0){continue}
                # Every user process in the package's own folder is the application, including
                # an in-package updater or setup helper: the file-name filter below is native only.
                $names+=[IO.Path]::GetFileNameWithoutExtension($path)
                $roots+=$path.Substring(0,$package.Index+$package.Length-1)
                $eligible[[int]$candidate.ProcessId]=$true
                $matched[[int]$candidate.ProcessId]=$path
                continue
            }

            if([IO.Path]::GetFileName($path) -match '^(?i:unins|uninstall|setup|installer|updater)(?:[\d_.-]|\.exe|$)' -or $path -match '(?i)\\(?:PSAppDeployToolkit|Microsoft Intune Management Extension)\\'){continue}
            $session=Get-ADTSession -ErrorAction SilentlyContinue
            if($session -and $session.DirFiles -and $path.StartsWith(([IO.Path]::GetDirectoryName($session.DirFiles)).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){continue}
            if(-not $cache.ContainsKey($path)){
                if($cache.Count -ge 256){$cache[$path]=$null}
                else{try{$cache[$path]=Get-FactoryRunningVersionInfo $path ([Math]::Min(300,5000-$watch.ElapsedMilliseconds))}catch{$cache[$path]=$null}}
            }
            $eligible[[int]$candidate.ProcessId]=$true
            if(Test-FactoryRunningIdentity $Policy $path $cache[$path]){
                $names+=[IO.Path]::GetFileNameWithoutExtension($path);$signals+='identity'
                $matched[[int]$candidate.ProcessId]=$path
                $identityRoots+=@(ConvertTo-FactoryRunningRoot ([IO.Path]::GetDirectoryName($path)))
            }
        }
        # Every candidate was examined: the service and match sets describe the whole process list.
        $candidateLoopComplete=$true
        if($msix){
            $source=if($names.Count){'package-folder'}else{'none'}
            return @{names=@($names | Sort-Object -Unique);roots=@($roots | Sort-Object -Unique);signal=$source;rootSource=$source;candidates=$candidates;eligibleIds=$eligible;excludedIds=$excluded;matchedIds=$matched;serviceIds=$serviceIds;processListComplete=[bool]($snapshotComplete -and $servicesRead);complete=$snapshotComplete;snapshot=$(if($snapshotComplete){'complete'}else{'partial'})}
        }
        $live=@(Get-FactoryRunningRegistrations $Policy $watch | ForEach-Object {ConvertTo-FactoryRunningRoot ([string]$_.installLocation)} | Select-Object -Unique -First 32)
        # Identity outside an established install area is a conflict for this
        # run only. A portable copy must not teach a broad durable root.
        foreach($directory in $identityRoots){
            $trusted=@($env:ProgramFiles,${env:ProgramFiles(x86)},$env:ProgramW6432)+@($live)
            if(@($trusted | Where-Object {$_ -and ($directory -ieq $_ -or $directory.StartsWith(([string]$_).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase))}).Count){$learned+=$directory}
        }
        $record=Get-FactoryRunningRecord ([string]$Policy.discovery.markerId)
        $detection=@(Get-FactoryRunningDetectionRoot $Policy)
        $source='none'
        if($live.Count){$roots=$live;$source='registration'}
        elseif($record -and $record.roots.Count){$roots=@($record.roots);$source='record'}
        else{$roots=@($detection);if($roots.Count){$source='detection'}}
        # Reusing the union or matching a process by its remembered path is not
        # independent evidence. A detection hint refreshes only an existing folder.
        $roots=@(Merge-FactoryRunningRoots (@($roots)+@($learned)+@($record.roots)))
        $freshRoots=@($live)+@($learned)+@($detection | Where-Object {$roots -icontains $_ -and [IO.Directory]::Exists($_)})
        # Apply the same exclusions to the path signal, even when metadata is unreadable.
        foreach($candidate in $candidates){
            $path=[string]$candidate.ExecutablePath
            if(-not $eligible.ContainsKey([int]$candidate.ProcessId)){continue}
            foreach($root in $roots){if($path.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)){$names+=[IO.Path]::GetFileNameWithoutExtension($path);$signals+='install-root';$matched[[int]$candidate.ProcessId]=$path;break}}
        }
        if($freshRoots.Count){Set-FactoryRunningRecord ([string]$Policy.discovery.markerId) $roots '' $null $null $freshRoots}
        @{names=@($names | Sort-Object -Unique);roots=$roots;signal=$(if($signals.Count){(@($signals | Sort-Object -Unique) -join '+')}else{'none'});rootSource=$source;candidates=$candidates;eligibleIds=$eligible;excludedIds=$excluded;matchedIds=$matched;serviceIds=$serviceIds;processListComplete=[bool]($snapshotComplete -and $servicesRead);complete=$snapshotComplete;snapshot=$(if($snapshotComplete){'complete'}else{'partial'})}
    }catch{
        Write-FactoryRunningWarning 'discovery-failed'
        # Retain already-established matches if a later source exhausts its
        # budget; a positive observation must not turn into permission to install.
        # Without one, the result is incomplete, never "no conflict".
        if($names.Count){@{names=@($names | Sort-Object -Unique);roots=@($learned | Sort-Object -Unique);signal=$(if($msix){'package-folder'}else{'identity'});rootSource='partial';candidates=$candidates;eligibleIds=$eligible;excludedIds=$excluded;matchedIds=$matched;serviceIds=$serviceIds;processListComplete=[bool]($snapshotRead -and $snapshotComplete -and $candidateLoopComplete -and $servicesRead);complete=$false;snapshot='partial'}}
        elseif($snapshotRead){$empty.snapshot='partial';$empty.candidates=$candidates;$empty.serviceIds=$serviceIds;$empty.processListComplete=[bool]($snapshotComplete -and $candidateLoopComplete -and $servicesRead);$empty}
        else{$empty}
    }finally{$script:FactoryRunningRootGuard=$previousGuard;$watch.Stop()}
}
