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

function Read-HealthWaits($Hive, $MarkerRoot, $OpenKeyProbe, $State, [DateTime]$Now, $Clock) {
    if ($Clock.ElapsedMilliseconds -ge $script:Health.ReadBudgetMilliseconds) { return }
    $base = $null; $root = $null
    try {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, [Microsoft.Win32.RegistryView]::Registry64)
        $root = & $OpenKeyProbe $base $MarkerRoot
        if ($null -eq $root) { return }
        $markers = @{}
        foreach ($marker in $State.Markers) { $markers[$marker.Id] = $marker }
        foreach ($name in $root.GetValueNames()) {
            if ($Clock.ElapsedMilliseconds -ge $script:Health.ReadBudgetMilliseconds) { break }
            if ($name -cnotmatch '^Wait-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$') { continue }
            $id = $Matches[1]
            try {
                $value = Convert-HealthString (Read-HealthValues $root @($name))[$name] 130
                if ($value -cnotmatch '^([0-9A-Za-z._+-]{1,32})\|([^|]{1,32})\|([a-z0-9-]{1,64})$') { continue }
                $version = $Matches[1]; $time = $Matches[2]; $reason = $Matches[3]
                $at = Convert-HealthUtc $time
                if ($null -eq $at -or $at -gt $Now -or ($Now - $at).TotalDays -gt 1) { continue }
                if ($markers.ContainsKey($id) -and $markers[$id].AttemptDate -gt $at) { continue }
                @{ i = $id; v = $version; t = $time; r = $reason }
            } catch { continue }
        }
    } catch {
        # Optional wait evidence never changes the legacy outcome or restart decision.
    } finally {
        if ($null -ne $root) { $root.Dispose() }
        if ($null -ne $base) { $base.Dispose() }
    }
}

function Invoke-HealthDetection {
    [CmdletBinding()]
    param([Microsoft.Win32.RegistryHive]$Hive = [Microsoft.Win32.RegistryHive]::LocalMachine,
        [string]$MarkerRoot = $script:Health.MarkerRoot, [string]$CooldownRoot = $script:Health.CooldownRoot,
        [scriptblock]$EnvironmentProbe = { Get-HealthEnvironment },
        [scriptblock]$OpenKeyProbe = { param($Base, $Path) $Base.OpenSubKey($Path) },
        [DateTime]$Now = [DateTime]::UtcNow)
    try {
        Set-StrictMode -Version Latest
        $ErrorActionPreference = 'Stop'
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $state = Read-HealthState -Hive $Hive -MarkerRoot $MarkerRoot -CooldownRoot $CooldownRoot -OpenKeyProbe $OpenKeyProbe
        $facts = & $EnvironmentProbe
        Assert-HealthBudget $clock
        if ($facts.ime -notin @('running', 'stopped', 'absent') -or $facts.gb -lt 0) { throw 'invalid-environment' }
        $ordered = @($state.Markers | Sort-Object @{ Expression = { $_.State -eq 'failed' }; Descending = $true },
            @{ Expression = { $_.Attempts }; Descending = $true }, Id)
        $report = [ordered]@{ v = 1; t = $Now.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
            n = $ordered.Count; x = 0; m = @(); env = [ordered]@{ ime = $facts.ime; gb = [long]$facts.gb } }
        if ($state.Cooldowns.Count) {
            # Sum persisted DWORDs in 64 bits; cycle resets affect eligibility, not these facts.
            $total = 0L
            foreach ($cooldown in $state.Cooldowns.Values) { $total += $cooldown.Count }
            $report.re = [ordered]@{ n = $total; l = $state.LatestReevaluation.ToString('yyyy-MM-ddTHH:mm:ssZ') }
            if ($state.CooldownBlocked) { $report.re.rb = 1 }
        }
        if ($state.Bad) { $report.bad = $state.Bad }
        # Reserve all device facts before fitting markers under Intune's output limit.
        # Serialize only a prefix that can fit; work never scales with omitted output volume.
        $report.x = $ordered.Count
        $json = $report | ConvertTo-Json -Depth 5 -Compress
        for ($take = 1; $take -le $ordered.Count; $take++) {
            $report.m = @($ordered | Select-Object -First $take | ForEach-Object { $_.Wire })
            $report.x = $ordered.Count - $take
            $candidate = $report | ConvertTo-Json -Depth 5 -Compress
            if ($candidate.Length -gt $script:Health.DetectionLimit) {
                $report.m = @($ordered | Select-Object -First ($take - 1) | ForEach-Object { $_.Wire })
                $report.x = $ordered.Count - ($take - 1)
                break
            }
            $json = $candidate
        }
        $eligible = @(Get-HealthEligible $state $facts.ime $Now.ToUniversalTime())
        Assert-HealthBudget $clock
        $waits = @(Read-HealthWaits $Hive $MarkerRoot $OpenKeyProbe $state $Now.ToUniversalTime() $clock |
            Sort-Object @{ Expression = { Convert-HealthUtc $_.t }; Descending = $true }, i | Select-Object -First 8)
        if ($waits.Count) {
            $report.w = @()
            foreach ($wait in $waits) {
                $report.w += $wait
                $candidate = $report | ConvertTo-Json -Depth 5 -Compress
                if ($candidate.Length -gt $script:Health.DetectionLimit) { break }
                $json = $candidate
            }
        }
        return @{ Json = $json; ExitCode = $(if ($eligible.Count) { 1 } else { 0 }) }
    } catch { return @{ Json = '{"v":1,"e":"health-read-failed"}'; ExitCode = 0 } }
}

if ($MyInvocation.InvocationName -ne '.') {
    $result = Invoke-HealthDetection
    Write-Output $result.Json
    exit $result.ExitCode
}
