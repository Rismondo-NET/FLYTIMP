# Fixed device-side template. Keep the shared reader identical in both standalone files.
$script:Health = @{
    MarkerRoot = 'SOFTWARE\FLYTIMP\UpdateHealth'
    CooldownRoot = 'SOFTWARE\FLYTIMP\Remediation'
    MinimumAgeMinutes = 30
    CooldownHours = 12
    MaximumReevaluations = 3
    DetectionLimit = 1900
    RemediationLimit = 499
    ReadBudgetMilliseconds = 4000
    RunBudgetMilliseconds = 8000
    ProcessProbeMilliseconds = 1500
    OwnHostDepth = 8
    TaskName = 'FLYTIMP-ImeReevaluate'
    ServiceName = 'IntuneManagementExtension'
    TaskDelayMinutes = 2
    TaskTimeLimit = 'PT5M'
    TaskStaleGraceMinutes = 10
    LogMaximumBytes = 262144
    LogFiles = 3
    AppNameLimit = 64
    VersionLimit = 32
    TimestampLimit = 32
    TrustedLogOwners = @('S-1-5-18', 'S-1-5-32-544')
}
$script:HealthMarkerValues = @('SchemaVersion', 'RecipeId', 'AppName', 'State', 'Phase',
    'TargetVersion', 'Attempts', 'LastExitCode', 'LastAttemptUtc', 'LastSuccessUtc', 'Resilience')
$script:HealthCooldownValues = @('ReevalCount', 'LastReevalUtc', 'AttemptsAtLastReeval')

function Convert-HealthDword($Value) {
    if ($null -eq $Value) { return 0L }
    if ($Value -isnot [int] -and $Value -isnot [uint32]) { throw 'invalid-number' }
    $number = [long]$Value
    if ($number -lt 0) { $number += 4294967296L }
    return $number
}

function Convert-HealthString($Value, [int]$Limit) {
    if ($null -eq $Value) { return '' }
    if ($Value -isnot [string]) { throw 'invalid-string' }
    $value = $Value.Trim()
    # Reject rather than cut facts (especially dates); a cut value could change eligibility.
    if ($value.Length -gt $Limit -or $value -match '[\x00-\x1f]') { throw 'invalid-string' }
    return $value
}

function Convert-HealthUtc([string]$Value) {
    if (-not $Value) { return $null }
    # Require a UTC ISO timestamp, never infer a timezone from endpoint locale.
    if ($Value -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|\+00:00)$') { throw 'invalid-time' }
    $date = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse($Value, [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::None, [ref]$date)) { throw 'invalid-time' }
    return $date.UtcDateTime
}

function Read-HealthValues($Key, [string[]]$Names) {
    $values = @{}
    foreach ($name in $Names) {
        $value = $Key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -ne $value) {
            $expected = if ($name -in @('SchemaVersion', 'Attempts', 'LastExitCode', 'Resilience',
                'ReevalCount', 'AttemptsAtLastReeval')) { 'DWord' } else { 'String' }
            if ([string]$Key.GetValueKind($name) -ne $expected) { throw 'invalid-kind' }
        }
        $values[$name] = $value
    }
    return $values
}

function Read-HealthState {
    param([Microsoft.Win32.RegistryHive]$Hive = [Microsoft.Win32.RegistryHive]::LocalMachine,
        [string]$MarkerRoot = $script:Health.MarkerRoot,
        [string]$CooldownRoot = $script:Health.CooldownRoot,
        [scriptblock]$OpenKeyProbe = { param($Base, $Path) $Base.OpenSubKey($Path) })
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, [Microsoft.Win32.RegistryView]::Registry64)
    $markers = [Collections.Generic.List[object]]::new()
    $bad = 0
    $cooldowns = @{}
    $latest = $null
    $blocked = $false
    try {
        $root = & $OpenKeyProbe $base $MarkerRoot
        if ($null -ne $root) {
            try {
                foreach ($name in $root.GetSubKeyNames()) {
                    # No partial evidence if enumeration runs beyond the local read budget.
                    if ($clock.ElapsedMilliseconds -gt $script:Health.ReadBudgetMilliseconds) { throw 'read-budget' }
                    $key = $null
                    try {
                        $id = [Guid]::Empty
                        if (-not [Guid]::TryParseExact($name, 'D', [ref]$id)) { throw 'invalid-id' }
                        $key = & $OpenKeyProbe $base ($MarkerRoot + '\' + $name)
                        if ($null -eq $key) { throw 'unreadable-key' }
                        $raw = Read-HealthValues $key $script:HealthMarkerValues
                        $recipe = Convert-HealthString $raw.RecipeId 36
                        if ($recipe -and $recipe -ine $id.ToString('D')) { throw 'invalid-id' }
                        $schema = Convert-HealthDword $raw.SchemaVersion
                        $resilience = Convert-HealthDword $raw.Resilience
                        if (($null -ne $raw.SchemaVersion -and $schema -ne 1) -or
                            ($null -ne $raw.Resilience -and $resilience -ne 1)) { throw 'invalid-schema' }
                        [void](Convert-HealthString $raw.AppName $script:Health.AppNameLimit)
                        $state = Convert-HealthString $raw.State 6
                        $phase = Convert-HealthString $raw.Phase 7
                        if ($state -cnotin @('failed', 'ok') -or $phase -cnotin @('install', 'verify')) { throw 'invalid-state' }
                        $version = Convert-HealthString $raw.TargetVersion $script:Health.VersionLimit
                        # Console-bound version facts must be nonempty ASCII tokens, never display text.
                        if ($version -cnotmatch '^[0-9A-Za-z._+-]{1,32}$' -or $raw.TargetVersion -cne $version) { throw 'invalid-version' }
                        $attempts = Convert-HealthDword $raw.Attempts
                        $code = Convert-HealthDword $raw.LastExitCode
                        if ($code -gt [int]::MaxValue) { $code -= 4294967296L }
                        $attempt = Convert-HealthString $raw.LastAttemptUtc $script:Health.TimestampLimit
                        $success = Convert-HealthString $raw.LastSuccessUtc $script:Health.TimestampLimit
                        $attemptDate = Convert-HealthUtc $attempt
                        $successDate = Convert-HealthUtc $success
                        $markers.Add([pscustomobject]@{
                            Id = $id.ToString('D'); State = $state; Attempts = $attempts; AttemptDate = $attemptDate; SuccessDate = $successDate
                            Supported = ($schema -eq 1 -and $resilience -eq 1)
                            Wire = [ordered]@{ r = $id.ToString('D'); s = $(if ($state -eq 'failed') { 'f' } else { 'o' })
                                p = $(if ($phase -eq 'install') { 'i' } else { 'v' }); v = $version
                                a = $attempts; c = $code; u = $attempt; k = $success }
                        })
                    } catch { $bad++ } finally { if ($null -ne $key) { $key.Dispose() } }
                }
            } finally { $root.Dispose() }
        }
        $root = & $OpenKeyProbe $base $CooldownRoot
        if ($null -ne $root) {
            try {
                foreach ($name in $root.GetSubKeyNames()) {
                    if ($clock.ElapsedMilliseconds -gt $script:Health.ReadBudgetMilliseconds) { throw 'read-budget' }
                    $key = $null
                    try {
                        $id = [Guid]::Empty
                        if (-not [Guid]::TryParseExact($name, 'D', [ref]$id)) { throw 'invalid-id' }
                        $key = & $OpenKeyProbe $base ($CooldownRoot + '\' + $name)
                        if ($null -eq $key) { throw 'unreadable-key' }
                        $raw = Read-HealthValues $key $script:HealthCooldownValues
                        $last = Convert-HealthUtc (Convert-HealthString $raw.LastReevalUtc $script:Health.TimestampLimit)
                        $count = Convert-HealthDword $raw.ReevalCount
                        $previous = Convert-HealthDword $raw.AttemptsAtLastReeval
                        # Incomplete persisted cooldown data must never enable an extra restart.
                        if ($null -eq $raw.ReevalCount -or $null -eq $last -or $null -eq $raw.AttemptsAtLastReeval) { throw 'invalid-cooldown' }
                        $cooldowns[$id.ToString('D')] = @{ Count = $count; Last = $last; Attempts = $previous }
                        if ($null -eq $latest -or $last -gt $latest) { $latest = $last }
                    } catch { $blocked = $true } finally { if ($null -ne $key) { $key.Dispose() } }
                }
            } finally { $root.Dispose() }
        }
        return @{ Markers = @($markers.ToArray()); Bad = $bad; Cooldowns = $cooldowns
            LatestReevaluation = $latest; CooldownBlocked = $blocked }
    } finally { $base.Dispose() }
}

function Get-HealthCycle($Marker, $State) {
    $cycle = @{ Count = 0L; Last = $null; Attempts = 0L }
    if ($State.Cooldowns.ContainsKey($Marker.Id)) {
        $cycle = $State.Cooldowns[$Marker.Id].Clone()
        if ($Marker.State -eq 'ok' -or $Marker.Attempts -lt $cycle.Attempts -or
            ($null -ne $Marker.SuccessDate -and $Marker.SuccessDate -gt $cycle.Last)) {
            $cycle.Count = 0L
            $cycle.Attempts = 0L
        }
    }
    return $cycle
}

function Get-HealthEligible($State, [string]$Ime, [DateTime]$Now) {
    if ($Ime -ne 'running' -or $State.CooldownBlocked) { return }
    # A service restart affects all apps: even an orphaned marker's timestamp gates the device.
    if ($null -ne $State.LatestReevaluation -and
        ($Now - $State.LatestReevaluation).TotalHours -lt $script:Health.CooldownHours) { return }
    foreach ($marker in $State.Markers) {
        if ($null -ne $marker.SuccessDate -and $marker.SuccessDate -gt $Now) { continue }
        $cycle = Get-HealthCycle $marker $State
        if ($marker.Supported -and $marker.State -eq 'failed' -and $null -ne $marker.AttemptDate -and
            ($Now - $marker.AttemptDate).TotalMinutes -gt $script:Health.MinimumAgeMinutes -and
            $cycle.Count -lt $script:Health.MaximumReevaluations) { $marker }
    }
}

function Get-HealthEnvironment {
    # Local SCM and DriveInfo avoid WMI and all network queries.
    # Get-Service also loads the SCM assembly in a fresh Windows PowerShell 5.1 process.
    $services = @(Get-Service -ErrorAction Stop)
    $ime = 'absent'
    try {
        foreach ($service in $services) {
            if ($service.ServiceName -eq $script:Health.ServiceName) {
                $ime = if ([string]$service.Status -eq 'Running') { 'running' } else { 'stopped' }
            }
        }
    } finally { foreach ($service in $services) { $service.Dispose() } }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot([Environment]::SystemDirectory))
    return @{ ime = $ime; gb = [long][Math]::Floor($drive.AvailableFreeSpace / 1GB) }
}

function Assert-HealthBudget($Clock) {
    # Cooperative deadline around local APIs; no sleeping, polling or retries.
    if ($Clock.ElapsedMilliseconds -gt $script:Health.RunBudgetMilliseconds) { throw 'run-budget' }
}

# END SHARED READER
$script:HealthBusyNames = @(
    'msiexec', # Windows Installer; only a positively identified msiserver service PID is exempt.
    'Invoke-AppDeployToolkit', # PSADT deployment host, including non-MSI deployments.
    'setup', # Common bootstrapper; false positives safely defer a restart.
    'AgentExecutor' # IME execution host; exempt only the proven ancestor hosting this script.
)

function Get-HealthOwnHostId($Processes) {
    if (-not @($Processes | Where-Object { $_.ProcessName -eq 'AgentExecutor' }).Count) { return $null }
    # Local performance data exposes parent PIDs without WMI. If unavailable, keep all hosts busy.
    try {
        $category = [Diagnostics.PerformanceCounterCategory]::new('Process')
        $snapshot = $category.ReadCategory()
        $parents = @{}
        foreach ($instance in $snapshot['ID Process'].Keys) {
            $id = [int]$snapshot['ID Process'][$instance].RawValue
            $parents[$id] = [int]$snapshot['Creating Process ID'][$instance].RawValue
        }
        $ancestor = $PID
        for ($depth = 0; $depth -lt $script:Health.OwnHostDepth; $depth++) {
            if (-not $parents.ContainsKey($ancestor)) { return $null }
            $ancestor = $parents[$ancestor]
            foreach ($process in $Processes) {
                if ($process.ProcessName -eq 'AgentExecutor' -and $process.Id -eq $ancestor) { return $ancestor }
            }
        }
    } catch { return $null }
    return $null
}

function Get-HealthBusyProcesses {
    $processes = @(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -in $script:HealthBusyNames })
    try {
        $ownHostId = Get-HealthOwnHostId $processes
        $serviceIds = @()
        if (@($processes | Where-Object { $_.ProcessName -eq 'msiexec' }).Count) {
            # tasklist's local service map proves the exemption without a potentially hung WMI query.
            $info = [Diagnostics.ProcessStartInfo]::new()
            $info.FileName = Join-Path ([Environment]::SystemDirectory) 'tasklist.exe'
            $info.Arguments = '/svc /fi "IMAGENAME eq msiexec.exe" /fo csv /nh'
            $info.UseShellExecute = $false
            $info.CreateNoWindow = $true
            $info.RedirectStandardOutput = $true
            $info.RedirectStandardError = $true
            $probe = [Diagnostics.Process]::new()
            $probe.StartInfo = $info
            try {
                [void]$probe.Start()
                $output = $probe.StandardOutput.ReadToEndAsync()
                $errors = $probe.StandardError.ReadToEndAsync()
                # Do not terminate any process, even a timed-out read-only probe: defer instead.
                if (-not $probe.WaitForExit($script:Health.ProcessProbeMilliseconds)) { throw 'process-probe-timeout' }
                if ($probe.ExitCode -ne 0) { throw 'process-probe-failed' }
                $rows = @($output.GetAwaiter().GetResult() | ConvertFrom-Csv -Header 'Name', 'Id', 'Services')
                foreach ($row in $rows) {
                    if ($row.Name -ieq 'msiexec.exe' -and $row.Services.Trim() -ieq 'msiserver') {
                        $id = 0
                        if ([int]::TryParse($row.Id, [ref]$id)) { $serviceIds += $id }
                    }
                }
                [void]$errors.GetAwaiter().GetResult()
            } finally { $probe.Dispose() }
        }
        foreach ($process in $processes) {
            [pscustomobject]@{ Name = $process.ProcessName; Id = $process.Id
                IsService = ($process.ProcessName -eq 'msiexec' -and $process.Id -in $serviceIds)
                IsOwnHost = ($process.ProcessName -eq 'AgentExecutor' -and $process.Id -eq $ownHostId) }
        }
    } finally { foreach ($process in $processes) { $process.Dispose() } }
}

function Test-HealthBusy($Processes) {
    foreach ($process in $Processes) {
        if ($process.Name -notin $script:HealthBusyNames) { continue }
        if ($process.Name -eq 'msiexec' -and $process.IsService) { continue }
        if ($process.Name -eq 'AgentExecutor' -and $process.IsOwnHost) { continue }
        return $true
    }
    return $false
}

function Get-HealthTaskSpec([DateTime]$Now) {
    # Entire action is fixed template text; registry values never enter an executable command.
    $command = 'try { if (-not @(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -eq ''Invoke-AppDeployToolkit'' }).Count) { Restart-Service -Name ''IntuneManagementExtension'' -ErrorAction Stop } } finally { Unregister-ScheduledTask -TaskName ''FLYTIMP-ImeReevaluate'' -Confirm:$false -ErrorAction Stop }'
    return @{ Name = $script:Health.TaskName; At = $Now.AddMinutes($script:Health.TaskDelayMinutes)
        Principal = 'SYSTEM'; TimeLimit = $script:Health.TaskTimeLimit
        Executable = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
        Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + $command + '"' }
}

function Invoke-HealthScheduler([string]$Operation, $Spec) {
    # Local Task Scheduler COM avoids CIM/WMI; CREATE (2) refuses to overwrite a racing registration.
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $folder = $null
    $task = $null
    $definition = $null
    $trigger = $null
    $action = $null
    try {
        $scheduler.Connect()
        $folder = $scheduler.GetFolder('\')
        if ($Operation -in @('inspect', 'remove')) {
            try { $task = $folder.GetTask($script:Health.TaskName) }
            catch {
                # Only the documented file-not-found HRESULT proves absence. Other errors fail closed.
                $exception = $_.Exception
                while ($null -ne $exception.InnerException) { $exception = $exception.InnerException }
                if ($exception.HResult -eq -2147024894) {
                    if ($Operation -eq 'inspect') { return 'absent' }
                    return
                }
                throw
            }
            if ($Operation -eq 'remove') {
                try { $folder.DeleteTask($script:Health.TaskName, 0) }
                catch {
                    $exception = $_.Exception
                    while ($null -ne $exception.InnerException) { $exception = $exception.InnerException }
                    if ($exception.HResult -ne -2147024894) { throw }
                }
                return
            }
            if (-not $task.Enabled) { return 'inert' }
            $definition = $task.Definition
            if ($definition.Triggers.Count -ne 1) { throw 'invalid-task-trigger' }
            $trigger = $definition.Triggers.Item(1)
            $end = [DateTimeOffset]::MinValue
            if ($Spec -isnot [DateTime] -or [string]$trigger.EndBoundary -eq '' -or
                -not [DateTimeOffset]::TryParse($trigger.EndBoundary, [Globalization.CultureInfo]::InvariantCulture,
                    [Globalization.DateTimeStyles]::None, [ref]$end)) { throw 'invalid-task-boundary' }
            # A missed or inert task is not a permanent lock. Never infer absence from a scheduler error.
            if ($end.AddMinutes($script:Health.TaskStaleGraceMinutes).UtcDateTime -gt $Spec.ToUniversalTime()) { return 'pending' }
            return 'stale'
        }
        if ($Operation -eq 'enable') {
            $task = $folder.GetTask($script:Health.TaskName)
            $task.Enabled = $true
            return
        }
        if ($Operation -ne 'register') { throw 'invalid-scheduler-operation' }
        $definition = $scheduler.NewTask(0)
        $definition.Principal.UserId = $Spec.Principal
        $definition.Principal.LogonType = 5
        $definition.Principal.RunLevel = 1
        $definition.Settings.ExecutionTimeLimit = $Spec.TimeLimit
        $definition.Settings.MultipleInstances = 2
        $definition.Settings.DisallowStartIfOnBatteries = $false
        $definition.Settings.StopIfGoingOnBatteries = $false
        $definition.Settings.StartWhenAvailable = $false
        # Register inertly so a registry failure cannot cause an uncounted restart.
        $definition.Settings.Enabled = $false
        # Expiry also removes a missed task, keeping a powered-off device from retaining it forever.
        $definition.Settings.DeleteExpiredTaskAfter = 'PT5M'
        $trigger = $definition.Triggers.Create(1)
        $trigger.StartBoundary = $Spec.At.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        $trigger.EndBoundary = $Spec.At.AddMinutes(5).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        $action = $definition.Actions.Create(0)
        $action.Path = $Spec.Executable
        $action.Arguments = $Spec.Arguments
        $task = $folder.RegisterTaskDefinition($Spec.Name, $definition, 2, 'SYSTEM', $null, 5, $null)
        if ($null -eq $task) { throw 'registration-failed' }
    } finally {
        foreach ($item in @($task, $action, $trigger, $definition, $folder, $scheduler)) {
            if ($null -ne $item -and [Runtime.InteropServices.Marshal]::IsComObject($item)) {
                [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($item)
            }
        }
    }
}

function Remove-HealthTaskSafely([scriptblock]$SchedulerProbe) {
    try {
        $ErrorActionPreference = 'Stop'
        [void](& $SchedulerProbe 'remove' $null)
        return $true
    } catch { return $false }
}

function Write-HealthCooldown($State, $Markers, [DateTime]$Now,
    [Microsoft.Win32.RegistryHive]$Hive, [string]$Root, $Clock) {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, [Microsoft.Win32.RegistryView]::Registry64)
    try {
        foreach ($marker in $Markers) {
            Assert-HealthBudget $Clock
            $cycle = Get-HealthCycle $marker $State
            $key = $base.CreateSubKey($Root + '\' + $marker.Id)
            try {
                $key.SetValue('ReevalCount', [int]($cycle.Count + 1), [Microsoft.Win32.RegistryValueKind]::DWord)
                $key.SetValue('LastReevalUtc', $Now.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), [Microsoft.Win32.RegistryValueKind]::String)
                $attempts = $marker.Attempts
                if ($attempts -gt [int]::MaxValue) { $attempts -= 4294967296L }
                $key.SetValue('AttemptsAtLastReeval', [int]$attempts, [Microsoft.Win32.RegistryValueKind]::DWord)
            } finally { $key.Dispose() }
        }
    } finally { $base.Dispose() }
}

function Get-HealthLogOwner([string]$Path) {
    $entry = if ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::Directory) {
        [IO.DirectoryInfo]::new($Path)
    } else { [IO.FileInfo]::new($Path) }
    # Use native ACL APIs without depending on security-module autoload in an IME host.
    $access = if ($PSVersionTable.PSVersion.Major -le 5) { $entry.GetAccessControl() }
        else { [IO.FileSystemAclExtensions]::GetAccessControl($entry) }
    return $access.GetOwner([Security.Principal.SecurityIdentifier]).Value
}

function Assert-HealthLogEntry([string]$Path, [bool]$Directory, [scriptblock]$OwnerProbe) {
    try {
        try { $attributes = [IO.File]::GetAttributes($Path) }
        catch [IO.FileNotFoundException] { return }
        catch [IO.DirectoryNotFoundException] { return }
        # Never follow links, nor accept a directory where a regular log file belongs.
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
            ($attributes -band [IO.FileAttributes]::Device) -or
            ([bool]($attributes -band [IO.FileAttributes]::Directory) -ne $Directory)) { throw 'log-untrusted' }
        $owner = & $OwnerProbe $Path
        if ($owner -notin $script:Health.TrustedLogOwners) { throw 'log-untrusted' }
    } catch { throw 'log-untrusted' }
}

function Write-HealthLog([string]$Folder, [DateTime]$Now, [string]$Result, [string]$Reason,
    [scriptblock]$OwnerProbe = { param($Path) Get-HealthLogOwner $Path }) {
    Assert-HealthLogEntry $Folder $true $OwnerProbe
    # The protected Windows Logs parent prevents a standard user racing initial folder creation.
    [void][IO.Directory]::CreateDirectory($Folder)
    Assert-HealthLogEntry $Folder $true $OwnerProbe
    $path = Join-Path $Folder 'remediation.log'
    # Check all existing files before any append/rotation, including the archive deletion target.
    foreach ($name in @('remediation.log', 'remediation.log.1', 'remediation.log.2')) {
        Assert-HealthLogEntry (Join-Path $Folder $name) $false $OwnerProbe
    }
    $line = $Now.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') + ' action=reeval result=' + $Result + ' reason=' + $Reason + "`r`n"
    # ASCII decisions only, bounded before appending; current log plus two archives is three files.
    if ([IO.File]::Exists($path) -and ([IO.FileInfo]::new($path).Length + $line.Length) -gt $script:Health.LogMaximumBytes) {
        $oldestLog = Join-Path $Folder 'remediation.log.2'
        if ([IO.File]::Exists($oldestLog)) { Remove-Item -LiteralPath $oldestLog -Force }
        for ($index = $script:Health.LogFiles - 2; $index -ge 0; $index--) {
            $source = if ($index -eq 0) { $path } else { Join-Path $Folder ('remediation.log.' + $index) }
            $target = Join-Path $Folder ('remediation.log.' + ($index + 1))
            if ([IO.File]::Exists($source)) { [IO.File]::Move($source, $target) }
        }
    }
    [IO.File]::AppendAllText($path, $line, [Text.Encoding]::ASCII)
}

function Invoke-HealthRemediation {
    [CmdletBinding()]
    param([Microsoft.Win32.RegistryHive]$Hive = [Microsoft.Win32.RegistryHive]::LocalMachine,
        [string]$MarkerRoot = $script:Health.MarkerRoot, [string]$CooldownRoot = $script:Health.CooldownRoot,
        [string]$LogFolder = (Join-Path ([Environment]::GetFolderPath('Windows')) 'Logs\FLYTIMP'),
        [scriptblock]$LogOwnerProbe = { param($Path) Get-HealthLogOwner $Path },
        [scriptblock]$EnvironmentProbe = { Get-HealthEnvironment },
        [scriptblock]$ProcessProbe = { Get-HealthBusyProcesses },
        [scriptblock]$SchedulerProbe = { param($Operation, $Spec) Invoke-HealthScheduler $Operation $Spec },
        [scriptblock]$OpenKeyProbe = { param($Base, $Path) $Base.OpenSubKey($Path) },
        [DateTime]$Now = [DateTime]::UtcNow)
    $result = 'error'
    $reason = 'health-read-failed'
    $registered = $false
    $enabled = $false
    try {
        Set-StrictMode -Version Latest
        $ErrorActionPreference = 'Stop'
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $now = $Now.ToUniversalTime()
        $state = Read-HealthState -Hive $Hive -MarkerRoot $MarkerRoot -CooldownRoot $CooldownRoot -OpenKeyProbe $OpenKeyProbe
        $facts = & $EnvironmentProbe
        Assert-HealthBudget $clock
        $eligible = @(Get-HealthEligible $state $facts.ime $now)
        $result = 'skipped'
        if (-not $state.Markers.Count) { $reason = 'no-markers' }
        elseif ($facts.ime -ne 'running') { $reason = 'ime-not-running' }
        elseif (-not $eligible.Count) {
            $oldFailures = @($state.Markers | Where-Object { $_.Supported -and $_.State -eq 'failed' -and
                $null -ne $_.AttemptDate -and ($now - $_.AttemptDate).TotalMinutes -gt $script:Health.MinimumAgeMinutes })
            $reason = if ($oldFailures.Count) { 'cooldown' } else { 'no-eligible-marker' }
        } else {
            $reason = 'scheduler-failed'
            $taskState = & $SchedulerProbe 'inspect' $now
            if ($taskState -notin @('absent', 'inert', 'pending', 'stale')) { throw 'invalid-task-state' }
            if ($taskState -eq 'pending') { $reason = 'pending' }
            else {
                if ($taskState -in @('inert', 'stale')) {
                    $reason = 'task-remove-failed'
                    if (-not (Remove-HealthTaskSafely $SchedulerProbe)) { throw 'task-remove-failed' }
                }
                Assert-HealthBudget $clock
                $reason = 'process-probe-failed'
                if (Test-HealthBusy @(& $ProcessProbe)) { $reason = 'busy' }
                else {
                    Assert-HealthBudget $clock
                    # A writable audit log is required before arranging a restart.
                    $reason = 'log-write-failed'
                    Write-HealthLog $LogFolder $now 'requested' 'registration' $LogOwnerProbe
                    $reason = 'registration-failed'
                    $spec = Get-HealthTaskSpec $now
                    [void](& $SchedulerProbe 'register' $spec)
                    $registered = $true
                    # Account every eligible failed cycle: this single restart serves the whole device.
                    $reason = 'cooldown-write-failed'
                    Write-HealthCooldown $state $eligible $now $Hive $CooldownRoot $clock
                    $reason = 'task-enable-failed'
                    Assert-HealthBudget $clock
                    [void](& $SchedulerProbe 'enable' $spec)
                    $enabled = $true
                    $result = 'scheduled'
                    $reason = $script:Health.TaskName
                }
            }
        }
    } catch {
        $result = 'error'
        if ($_.Exception.Message -eq 'log-untrusted') { $result = 'skipped'; $reason = 'log-untrusted' }
        if ($registered -and -not $enabled -and -not (Remove-HealthTaskSafely $SchedulerProbe)) {
            $reason += '-cleanup-failed'
        }
    }
    try {
        $ErrorActionPreference = 'Stop'
        Write-HealthLog $LogFolder $Now $result $reason $LogOwnerProbe
    } catch {
        if ($enabled) { $result = 'scheduled'; $reason = 'scheduled-log-failed' }
        elseif ($_.Exception.Message -eq 'log-untrusted') { $result = 'skipped'; $reason = 'log-untrusted' }
        else { $result = 'error'; $reason = 'log-write-failed' }
    }
    $json = [ordered]@{ v = 1; a = 'reeval'; r = $result; why = $reason } | ConvertTo-Json -Compress
    return @{ Json = $json; ExitCode = 0 }
}

if ($MyInvocation.InvocationName -ne '.') {
    $result = Invoke-HealthRemediation
    Write-Output $result.Json
    exit 0
}
