param([string]$Workspace, [string]$Scratch, [string]$Mode = 'cases')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$detect = Join-Path $Workspace 'powershell/HealthScripts/Detect-FlytimpUpdateHealth.ps1'
$remediate = Join-Path $Workspace 'powershell/HealthScripts/Remediate-FlytimpUpdateHealth.ps1'
. $detect
. $remediate
$script:prefix = 'SOFTWARE\FLYTIMP-HealthTests-' + [Guid]::NewGuid().ToString('N')
$script:markerRoot = $script:prefix + '\UpdateHealth'
$script:cooldownRoot = $script:prefix + '\Remediation'
$script:base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$script:now = [DateTime]::Parse('2026-10-01T12:00:00Z').ToUniversalTime()
$script:id = '00000000-0000-0000-0000-000000000001'
$script:cases = [Collections.Generic.List[object]]::new()
$script:outputs = @{}

function Assert($Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Reset-Fixture {
    $script:base.DeleteSubKeyTree($script:prefix, $false)
    $script:ime = 'running'
    $script:processes = @()
    $script:pending = $false
    $script:taskState = 'absent'
    $script:registrations = 0
    $script:registrationFailure = $false
    $script:enableFailure = $false
    $script:removeFailure = $false
    $script:finalLogFailure = $false
    $script:heldLog = $null
    $script:foreignOwnerPaths = @()
    $script:ownerReads = @()
    $script:ownerProbe = { param($Path) $script:ownerReads += $Path; if ($Path -in $script:foreignOwnerPaths) { 'S-1-5-21-1-2-3-1001' } else { 'S-1-5-18' } }
    $script:lastSpec = $null
    $script:events = @()
    $script:folder = Join-Path $Scratch ([Guid]::NewGuid().ToString('N'))
    $script:parameters = @{ Hive = [Microsoft.Win32.RegistryHive]::CurrentUser
        MarkerRoot = $script:markerRoot; CooldownRoot = $script:cooldownRoot; Now = $script:now
        EnvironmentProbe = { @{ ime = $script:ime; gb = 42 } } }
}
function New-Marker([hashtable]$Changes = @{}, [string]$Id = $script:id) {
    $values = @{ SchemaVersion = 1; RecipeId = $Id; AppName = 'Fixture'; State = 'failed'; Phase = 'install'
        TargetVersion = '2.0'; Attempts = 2; LastExitCode = 1603
        LastAttemptUtc = '2026-10-01T11:00:00Z'; LastSuccessUtc = '2026-09-30T12:00:00Z'; Resilience = 1 }
    foreach ($name in $Changes.Keys) { $values[$name] = $Changes[$name] }
    $key = $script:base.CreateSubKey($script:markerRoot + '\' + $Id)
    try {
        foreach ($name in $values.Keys) {
            if ($null -eq $values[$name]) { continue }
            $kind = if ($values[$name] -is [string]) { [Microsoft.Win32.RegistryValueKind]::String } else { [Microsoft.Win32.RegistryValueKind]::DWord }
            $value = $values[$name]
            if ($value -is [long] -and $value -gt [int]::MaxValue) { $value = [int]($value - 4294967296L) }
            $key.SetValue($name, $value, $kind)
        }
    } finally { $key.Dispose() }
}
function Set-Cooldown([int]$Count = 1, [string]$Last = '2026-10-01T00:00:00Z', [int]$Attempts = 2,
    [string]$Id = $script:id) {
    $key = $script:base.CreateSubKey($script:cooldownRoot + '\' + $Id)
    try {
        $key.SetValue('ReevalCount', $Count, [Microsoft.Win32.RegistryValueKind]::DWord)
        $key.SetValue('LastReevalUtc', $Last, [Microsoft.Win32.RegistryValueKind]::String)
        $key.SetValue('AttemptsAtLastReeval', $Attempts, [Microsoft.Win32.RegistryValueKind]::DWord)
    } finally { $key.Dispose() }
}
function Detect {
    $result = Invoke-HealthDetection @script:parameters
    Assert ($result.Json.Length -le 1900 -and $result.Json -notmatch '[\r\n]') 'Detection output is not a bounded single line'
    $wire = $result.Json | ConvertFrom-Json
    Assert ($wire.v -eq 1 -and $result.ExitCode -in @(0, 1)) 'Detection output or exit code is invalid'
    return @{ Result = $result; Wire = $wire }
}
function Remediate {
    $before = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
    try { $script:countBeforeRegistration = if ($null -ne $before) { $before.GetValue('ReevalCount') } else { $null } }
    finally { if ($null -ne $before) { $before.Dispose() } }
    $result = Invoke-HealthRemediation @script:parameters -LogFolder $script:folder -LogOwnerProbe $script:ownerProbe -ProcessProbe {
        $script:events += 'process'; $script:processes
    } -SchedulerProbe {
        param($Operation, $Spec)
        $script:events += $Operation
        if ($Operation -eq 'inspect') { return $script:taskState }
        if ($Operation -eq 'remove') {
            if ($script:removeFailure) { throw 'fixture-remove-failure' }
            $script:pending = $false; $script:taskState = 'absent'; return
        }
        if ($Operation -eq 'enable') {
            if ($script:enableFailure) { throw 'fixture-enable-failure' }
            $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
            try { Assert ($null -ne $key -and $key.GetValue('LastReevalUtc') -eq '2026-10-01T12:00:00Z') 'Task enabled before counters' }
            finally { if ($null -ne $key) { $key.Dispose() } }
            $script:taskState = 'pending'
            if ($script:finalLogFailure) {
                $script:heldLog = [IO.File]::Open((Join-Path $script:folder 'remediation.log'), [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            }
            return
        }
        Assert ($Operation -eq 'register') 'Unexpected scheduler mutation'
        if ($script:registrationFailure) { throw 'fixture-registration-failure' }
        # Registration must happen before the first cooldown write.
        $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
        try { if ($null -ne $key) { Assert ($key.GetValue('ReevalCount') -eq $script:countBeforeRegistration) 'Counters changed before registration' } }
        finally { if ($null -ne $key) { $key.Dispose() } }
        $script:registrations++
        $script:pending = $true
        $script:taskState = 'inert'
        $script:lastSpec = $Spec
    }
    Assert ($result.ExitCode -eq 0 -and $result.Json.Length -lt 500 -and $result.Json -notmatch '[\r\n]') 'Remediation output or exit code is invalid'
    $wire = $result.Json | ConvertFrom-Json
    Assert ($wire.v -eq 1 -and $wire.a -eq 'reeval') 'Remediation output is invalid'
    return $wire
}
function Case([string]$Name, [scriptblock]$Body) {
    Reset-Fixture
    try { & $Body; $script:cases.Add(@{ name = $Name; passed = $true; error = '' }) }
    catch { $script:cases.Add(@{ name = $Name; passed = $false; error = $_.Exception.Message + ' at ' + $_.InvocationInfo.ScriptLineNumber }) }
    finally { if ($null -ne $script:heldLog) { $script:heldLog.Dispose(); $script:heldLog = $null } }
}
function Test-DelayedAction([string]$Scenario) {
    $script:delayedScenario = $Scenario
    $script:restarts = 0
    $script:unregisters = 0
    function Get-Process {
        [CmdletBinding()]param()
        if ($script:delayedScenario -eq 'error') { throw 'fixture-delayed-probe-failure' }
        if ($script:delayedScenario -eq 'busy') { [pscustomobject]@{ ProcessName = 'Invoke-AppDeployToolkit' } }
    }
    function Restart-Service {
        [CmdletBinding()]param([string]$Name)
        Assert ($Name -eq 'IntuneManagementExtension') 'Delayed action restarted another service'
        $script:restarts++
    }
    function Unregister-ScheduledTask {
        [CmdletBinding(SupportsShouldProcess = $true)]param([string]$TaskName)
        Assert ($TaskName -eq 'FLYTIMP-ImeReevaluate') 'Delayed action removed another task'
        $script:unregisters++
    }
    $spec = Get-HealthTaskSpec $script:now
    $prefix = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "'
    $command = $spec.Arguments.Substring($prefix.Length, $spec.Arguments.Length - $prefix.Length - 1)
    $failed = $false
    try { & ([scriptblock]::Create($command)) } catch { $failed = $true }
    Assert ($failed -eq ($Scenario -eq 'error')) 'Delayed probe failure did not fail closed'
    Assert ($script:unregisters -eq 1) 'Delayed task was not unregistered'
    Assert ($script:restarts -eq $(if ($Scenario -eq 'idle') { 1 } else { 0 })) 'Delayed busy check did not guard restart'
}
try {
    Reset-Fixture
    if ($Mode -eq 'owner') {
        [void][IO.Directory]::CreateDirectory($script:folder)
        $owner = Get-HealthLogOwner $script:folder
        $file = Join-Path $script:folder 'native-owner.log'
        [IO.File]::WriteAllText($file, 'fixture')
        $fileOwner = Get-HealthLogOwner $file
        [ordered]@{ v = 1; ownerIsSid = ($owner -match '^S-1-[0-9-]+$' -and $fileOwner -match '^S-1-[0-9-]+$') } | ConvertTo-Json -Compress
        exit 0
    }
    if ($Mode -like 'main-*') {
        # Standard advanced-function defaults exercise the unchanged no-argument entry points.
        # They are public function parameters, never environment switches or hidden production modes.
        if ($Mode -eq 'main-detect-failed') { New-Marker }
        $function = if ($Mode -eq 'main-remediate') { 'Invoke-HealthRemediation' } else { 'Invoke-HealthDetection' }
        $PSDefaultParameterValues = @{}
        foreach ($name in $script:parameters.Keys) { $PSDefaultParameterValues[$function + ':' + $name] = $script:parameters[$name] }
        $PSDefaultParameterValues[$function + ':EnvironmentProbe'] = { { @{ ime = 'running'; gb = 42 } } }
        if ($Mode -eq 'main-remediate') {
            $PSDefaultParameterValues[$function + ':LogFolder'] = $script:folder
            $PSDefaultParameterValues[$function + ':LogOwnerProbe'] = { { param($Path) 'S-1-5-18' } }
            $PSDefaultParameterValues[$function + ':SchedulerProbe'] = { { throw 'Real scheduler must not be reached' } }
            $PSDefaultParameterValues[$function + ':ProcessProbe'] = { { throw 'Real processes must not be reached' } }
            & $remediate
        } else { & $detect }
        exit $LASTEXITCODE
    }

    Case 'detection: empty markers' {
        $d = Detect
        Assert ($d.Result.ExitCode -eq 0 -and $d.Wire.n -eq 0 -and $d.Wire.m.Count -eq 0 -and $d.Result.Json.Length -lt 150) 'Empty report differs'
        Assert ($d.Wire.PSObject.Properties.Name -notcontains 're') 'Absent cooldown data was emitted'
        $script:outputs.empty = $d.Result.Json
    }
    Case 'detection: marker without cooldown omits reevaluation facts' {
        New-Marker; $d = Detect
        Assert ($d.Wire.PSObject.Properties.Name -notcontains 're' -and $d.Result.ExitCode -eq 1) 'Absent cooldown changed the report or eligibility'
    }
    Case 'detection: one recorded reevaluation' {
        New-Marker; Set-Cooldown; $d = Detect
        Assert ($d.Wire.re.n -eq 1 -and $d.Wire.re.l -ceq '2026-10-01T00:00:00Z') 'Reevaluation count or timestamp differs'
        Assert ($d.Wire.re.PSObject.Properties.Name -notcontains 'rb' -and $d.Result.ExitCode -eq 1) 'Valid cooldown changed eligibility or was flagged'
        Assert ($d.Result.Json -match '"env":\{"ime":"running","gb":42\},"re":') 'Reevaluation facts do not follow environment facts'
        $script:outputs.reevaluation = $d.Result.Json
    }
    Case 'detection: several cooldowns include orphan and reset cycles' {
        New-Marker @{ State = 'ok'; Attempts = 0 }; Set-Cooldown 3
        Set-Cooldown 2 '2026-10-01T01:02:03.987654+00:00' 4 '00000000-0000-0000-0000-000000000099'
        Set-Cooldown 0 '2026-09-30T23:59:00Z' 0 '00000000-0000-0000-0000-000000000098'
        $d = Detect
        Assert ($d.Wire.re.n -eq 5 -and $d.Wire.re.l -ceq '2026-10-01T01:02:03Z') 'Persisted counts or latest normalized UTC differs'
        Assert ($d.Result.ExitCode -eq 0 -and $d.Wire.re.PSObject.Properties.Name -notcontains 'rb') 'Successful marker or valid cooldown was misreported'
    }
    Case 'detection: zero-count cooldown remains valid evidence' {
        Set-Cooldown 0; $d = Detect
        Assert ($d.Wire.n -eq 0 -and $d.Wire.re.n -eq 0 -and $d.Wire.re.l -ceq '2026-10-01T00:00:00Z') 'Zero count or orphan timestamp was omitted'
    }
    Case 'detection: reevaluation sum exceeds the DWORD range' {
        Set-Cooldown -1
        Set-Cooldown -1 '2026-09-30T23:00:00Z' 2 '00000000-0000-0000-0000-000000000099'
        $d = Detect
        Assert ($d.Wire.re.n -eq 8589934590L -and $d.Wire.re.l -ceq '2026-10-01T00:00:00Z') 'Reevaluation sum overflowed or timestamp differs'
    }
    Case 'detection: invalid cooldown flags only the valid facts' {
        New-Marker; Set-Cooldown 2
        Set-Cooldown 100 'bad-time' 2 '00000000-0000-0000-0000-000000000099'
        Set-Cooldown 100 '2026-10-02T00:00:00Z' 2 'not-a-guid'
        $d = Detect
        Assert ($d.Wire.re.n -eq 2 -and $d.Wire.re.l -ceq '2026-10-01T00:00:00Z' -and $d.Wire.re.rb -eq 1) 'Invalid cooldown contaminated or did not flag valid facts'
        Assert ($d.Result.ExitCode -eq 0) 'Partial cooldown data enabled repair'
    }
    Case 'detection: older failed marker' { New-Marker; Assert ((Detect).Result.ExitCode -eq 1) 'Old failure is not repairable' }
    Case 'detection: younger failed marker' { New-Marker @{ LastAttemptUtc = '2026-10-01T11:31:00Z' }; Assert ((Detect).Result.ExitCode -eq 0) 'Young failure is repairable' }
    Case 'detection: exact 30 minutes is too recent' { New-Marker @{ LastAttemptUtc = '2026-10-01T11:30:00Z' }; Assert ((Detect).Result.ExitCode -eq 0) 'Age boundary differs' }
    Case 'detection: ok marker' { New-Marker @{ State = 'ok'; Attempts = 0 }; Assert ((Detect).Result.ExitCode -eq 0) 'Success is repairable' }
    Case 'detection: three reevaluations' { New-Marker; Set-Cooldown 3; Assert ((Detect).Result.ExitCode -eq 0) 'Exhausted cycle is repairable' }
    Case 'detection: exactly twelve hours' { New-Marker; Set-Cooldown; Assert ((Detect).Result.ExitCode -eq 1) 'Cooldown boundary differs' }
    Case 'detection: less than twelve hours' { New-Marker; Set-Cooldown 1 '2026-10-01T00:00:01Z'; Assert ((Detect).Result.ExitCode -eq 0) 'Recent action is repairable' }
    Case 'detection: attempts drop resets cycle' { New-Marker @{ Attempts = 1 }; Set-Cooldown 3; Assert ((Detect).Result.ExitCode -eq 1) 'Cycle did not reset' }
    Case 'detection: ok resets counters in memory without writes' {
        New-Marker @{ State = 'ok'; Attempts = 0 }; Set-Cooldown 3
        $state = Read-HealthState -Hive CurrentUser -MarkerRoot $script:markerRoot -CooldownRoot $script:cooldownRoot
        Assert ((Get-HealthCycle $state.Markers[0] $state).Count -eq 0) 'Success did not reset counters'
        $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
        try { Assert ($key.GetValue('ReevalCount') -eq 3) 'Detection wrote a reset' } finally { $key.Dispose() }
    }
    foreach ($status in @('stopped', 'absent')) {
        Case ('detection: IME ' + $status) { New-Marker; $script:ime = $status; Assert ((Detect).Result.ExitCode -eq 0) 'Unavailable IME is repairable' }
    }
    Case 'detection: signed HRESULT from unsigned DWORD' { New-Marker @{ LastExitCode = 2147944003L }; Assert ((Detect).Wire.m[0].c -eq -2147023293) 'Unsigned HRESULT changed' }
    Case 'detection: signed HRESULT from negative DWORD' { New-Marker @{ LastExitCode = -2147024891 }; Assert ((Detect).Wire.m[0].c -eq -2147024891) 'Signed HRESULT changed' }
    Case 'detection: optional absent values' {
        New-Marker @{ RecipeId = $null; AppName = $null; Attempts = $null; LastExitCode = $null; LastAttemptUtc = $null; LastSuccessUtc = $null }
        $d = Detect
        Assert ($d.Wire.n -eq 1 -and $d.Wire.m[0].v -eq '2.0' -and $d.Wire.m[0].c -eq 0 -and $d.Result.ExitCode -eq 0) 'Missing facts failed safe defaults'
    }
    Case 'detection: unsupported or absent helper does not enable repair' {
        New-Marker @{ SchemaVersion = $null; Resilience = $null }
        Assert ((Detect).Result.ExitCode -eq 0) 'Missing contract versions enabled repair'
    }
    foreach ($item in @(
        @{ Name = 'AppName'; Value = ('a' * 65) }, @{ Name = 'TargetVersion'; Value = ('v' * 33) },
        @{ Name = 'LastAttemptUtc'; Value = ('a' * 33) }, @{ Name = 'LastSuccessUtc'; Value = 'not-a-date' },
        @{ Name = 'LastAttemptUtc'; Value = '2026-02-30T11:00:00Z' },
        @{ Name = 'LastAttemptUtc'; Value = '2026-10-01T11:00:00+01:00' },
        @{ Name = 'Attempts'; Value = '2' }, @{ Name = 'SchemaVersion'; Value = 2 },
        @{ Name = 'Resilience'; Value = 2 }, @{ Name = 'State'; Value = 'unknown' },
        @{ Name = 'Phase'; Value = 'remove' }, @{ Name = 'RecipeId'; Value = 'different' }
    )) {
        Case ('detection: malformed ' + $item.Name + ' ' + [string]$item.Value) {
            $change = @{}; $change[$item.Name] = $item.Value; New-Marker $change
            $d = Detect
            Assert ($d.Wire.n -eq 0 -and $d.Wire.bad -eq 1 -and $d.Result.ExitCode -eq 0) 'Malformed record was not skipped and counted'
        }
    }
    Case 'detection: trimmed strings' {
        New-Marker @{ AppName = ' Fixture '; State = ' failed '; Phase = ' install ' }
        Assert ((Detect).Wire.m[0].v -eq '2.0') 'Whitespace was not trimmed'
    }
    foreach ($versionCase in @(
        @{ Name = 'non-ASCII'; Value = ('1.' + [char]0x00e9) },
        @{ Name = 'spaces'; Value = '1.2 beta' }, @{ Name = 'surrounding spaces'; Value = ' 1.2 ' },
        @{ Name = 'quotes'; Value = '1.2"3' }, @{ Name = 'empty'; Value = '' },
        @{ Name = '33 characters'; Value = ('a' * 33) }, @{ Name = 'missing'; Value = $null }
    )) {
        Case ('detection: invalid target version ' + $versionCase.Name) {
            New-Marker @{ TargetVersion = $versionCase.Value }
            $d = Detect
            Assert ($d.Wire.n -eq 0 -and $d.Wire.bad -eq 1 -and $d.Result.ExitCode -eq 0) 'Invalid console version was emitted'
        }
    }
    Case 'detection: version punctuation and 32-character boundary allowed' {
        New-Marker @{ TargetVersion = ('A' * 25) + '0._+-Z9' }
        Assert ((Detect).Wire.m[0].v.Length -eq 32) 'Valid boundary version was excluded'
    }
    Case 'detection: unreadable marker key' {
        New-Marker
        $script:parameters.OpenKeyProbe = { param($Base, $Path) if ($Path.EndsWith($script:id)) { throw 'access-denied' }; $Base.OpenSubKey($Path) }
        Assert ((Detect).Wire.bad -eq 1) 'Unreadable key was not counted'
    }
    Case 'detection: unreadable root emits error JSON' {
        $script:parameters.OpenKeyProbe = { throw 'access-denied' }
        $d = Detect; Assert ($d.Wire.e -eq 'health-read-failed' -and $d.Result.ExitCode -eq 0) 'Root failure escaped'
    }
    Case 'detection: environment exception emits error JSON' {
        $script:parameters.EnvironmentProbe = { throw 'fixture-probe-failed' }
        Assert ((Detect).Wire.e -eq 'health-read-failed') 'Environment failure escaped'
    }
    Case 'detection: corrupt cooldown fails closed' {
        New-Marker; Set-Cooldown 1 'bad-time'
        $d = Detect
        Assert ($d.Result.ExitCode -eq 0) 'Corrupt cooldown enabled repair'
        Assert ($d.Wire.PSObject.Properties.Name -notcontains 're') 'Invalid-only cooldown data was emitted'
    }
    Case 'detection: device cooldown includes orphaned recipe' {
        New-Marker; Set-Cooldown 1 '2026-10-01T11:59:00Z' 2 '00000000-0000-0000-0000-000000000099'
        Assert ((Detect).Result.ExitCode -eq 0) 'Different recipe bypassed device cooldown'
    }
    Case 'detection: intervening success resets a repeated attempt count' {
        New-Marker @{ Attempts = 2; LastSuccessUtc = '2026-10-01T01:00:00Z' }; Set-Cooldown 3
        Assert ((Detect).Result.ExitCode -eq 1) 'Intervening success did not reset cycle'
    }
    Case 'detection: unsigned counter range is preserved' {
        New-Marker @{ Attempts = 4294967295L }
        Assert ((Detect).Wire.m[0].a -eq 4294967295L) 'DWORD counter was treated as a signed exit code'
    }
    Case 'detection: future success timestamp cannot keep resetting a failed cycle' {
        New-Marker @{ LastSuccessUtc = '2026-10-02T00:00:00Z' }; Set-Cooldown 3
        Assert ((Detect).Result.ExitCode -eq 0) 'Future success bypassed the cycle limit'
    }
    Case 'detection: unknown subkey counted as malformed' {
        New-Marker @{} 'not-a-guid'
        Assert ((Detect).Wire.bad -eq 1) 'Invalid key identity was not counted'
    }
    Case 'detection: read deadline emits bounded error' {
        $previous = $script:Health.ReadBudgetMilliseconds
        try {
            New-Marker; $script:Health.ReadBudgetMilliseconds = -1
            Assert ((Detect).Wire.e -eq 'health-read-failed') 'Read deadline did not fail closed'
        } finally { $script:Health.ReadBudgetMilliseconds = $previous }
    }
    Case 'detection: 200 markers bounded sorted and complete omission count' {
        for ($i = 1; $i -le 200; $i++) {
            $guid = '00000000-0000-0000-0000-' + $i.ToString('000000000000')
            New-Marker @{ Attempts = $i; State = $(if ($i -le 100) { 'ok' } else { 'failed' }) } $guid
        }
        $timer = [Diagnostics.Stopwatch]::StartNew(); $d = Detect
        Assert ($timer.Elapsed.TotalSeconds -lt 10) 'Detection exceeded ten seconds'
        Assert ($d.Wire.n -eq 200 -and $d.Wire.x -eq (200 - $d.Wire.m.Count) -and $d.Wire.m[0].a -eq 200) 'Count or failure priority differs'
        Assert ($d.Wire.m[-1].s -eq 'f' -and $d.Wire.m[-1].a -lt 200) 'Failure order differs'
        $script:outputs.large = $d.Result.Json
    }
    Case 'detection: 200 markers reserve room for reevaluation facts' {
        for ($i = 1; $i -le 200; $i++) {
            $guid = '00000000-0000-0000-0000-' + $i.ToString('000000000000')
            New-Marker @{ Attempts = $i; TargetVersion = '12345678' } $guid
        }
        $before = Detect
        Set-Cooldown -1
        Set-Cooldown -1 '2026-09-30T23:00:00Z' 2 '00000000-0000-0000-0000-000000000099'
        Set-Cooldown 100 'bad-time' 2 'not-a-guid'
        $timer = [Diagnostics.Stopwatch]::StartNew(); $d = Detect
        Assert ($timer.Elapsed.TotalSeconds -lt 10) 'Detection with reevaluation facts exceeded ten seconds'
        Assert ($d.Wire.n -eq 200 -and $d.Wire.x -eq (200 - $d.Wire.m.Count) -and $d.Wire.m[0].a -eq 200) 'Count or marker priority differs with reevaluation facts'
        Assert ($d.Wire.re.n -eq 8589934590L -and $d.Wire.re.l -ceq '2026-10-01T00:00:00Z' -and $d.Wire.re.rb -eq 1) 'Bounded report lost reevaluation facts'
        Assert ($d.Wire.m.Count -lt $before.Wire.m.Count) 'Reevaluation facts were not reserved before selecting markers'
    }
    Case 'remediation: schedules once and persists counters after registration' {
        New-Marker; Set-Cooldown
        $r = Remediate
        Assert ($r.r -eq 'scheduled' -and $script:registrations -eq 1 -and ($script:events -join ',') -eq 'inspect,process,register,enable') 'Scheduling differs'
        $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
        try {
            Assert ($key.GetValue('ReevalCount') -eq 2 -and $key.GetValue('LastReevalUtc') -eq '2026-10-01T12:00:00Z' -and $key.GetValue('AttemptsAtLastReeval') -eq 2) 'Counters differ'
        } finally { $key.Dispose() }
        Assert ((Remediate).r -eq 'skipped' -and $script:registrations -eq 1) 'A second task was scheduled'
        $spec = $script:lastSpec
        Assert ($spec.At -eq $script:now.AddMinutes(2) -and $spec.Principal -eq 'SYSTEM' -and $spec.TimeLimit -eq 'PT5M') 'Task limits differ'
        $expected = 'try { if (-not @(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -eq ''Invoke-AppDeployToolkit'' }).Count) { Restart-Service -Name ''IntuneManagementExtension'' -ErrorAction Stop } } finally { Unregister-ScheduledTask -TaskName ''FLYTIMP-ImeReevaluate'' -Confirm:$false -ErrorAction Stop }'
        Assert ($spec.Arguments -ceq ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + $expected + '"')) 'Task action contains unexpected content'
        $errors = $null; [void][Management.Automation.Language.Parser]::ParseInput($expected, [ref]$null, [ref]$errors)
        Assert (@($errors).Count -eq 0) 'Task action does not parse'
        $text = [IO.File]::ReadAllText((Join-Path $script:folder 'remediation.log'))
        Assert ($text -match 'action=reeval result=scheduled reason=FLYTIMP-ImeReevaluate') 'Scheduled decision was not logged'
    }
    Case 'remediation: pending task' { New-Marker; $script:pending = $true; $script:taskState = 'pending'; Assert ((Remediate).why -eq 'pending' -and $script:registrations -eq 0) 'Pending task was overwritten' }
    foreach ($leftover in @('inert', 'stale')) {
        Case ('remediation: replaces ' + $leftover + ' task') {
            New-Marker; $script:pending = $true; $script:taskState = $leftover
            $r = Remediate
            Assert ($r.r -eq 'scheduled' -and $script:registrations -eq 1 -and $script:taskState -eq 'pending') 'Leftover task blocked repair'
            Assert (($script:events -join ',') -eq 'inspect,remove,process,register,enable') 'Leftover task was not removed first'
        }
    }
    Case 'remediation: failed leftover removal is swallowed and reported' {
        New-Marker; $script:pending = $true; $script:taskState = 'stale'; $script:removeFailure = $true
        $r = Remediate
        Assert ($r.r -eq 'error' -and $r.why -eq 'task-remove-failed' -and $script:registrations -eq 0) 'Failed removal allowed replacement'
        Assert ($script:taskState -eq 'stale') 'Removal failure changed task state'
    }
    Case 'remediation: no markers' { Assert ((Remediate).why -eq 'no-markers' -and $script:events.Count -eq 0) 'Empty device reached scheduler' }
    foreach ($status in @('stopped', 'absent')) {
        Case ('remediation: IME ' + $status) { New-Marker; $script:ime = $status; Assert ((Remediate).why -eq 'ime-not-running') 'Unavailable IME reason differs' }
    }
    Case 'remediation: recent marker' { New-Marker @{ LastAttemptUtc = '2026-10-01T11:50:00Z' }; Assert ((Remediate).why -eq 'no-eligible-marker') 'Recent marker scheduled' }
    Case 'remediation: ok marker' { New-Marker @{ State = 'ok' }; Assert ((Remediate).why -eq 'no-eligible-marker') 'Success scheduled' }
    Case 'remediation: cooldown count' { New-Marker; Set-Cooldown 3; Assert ((Remediate).why -eq 'cooldown') 'Count limit scheduled' }
    Case 'remediation: cooldown time' { New-Marker; Set-Cooldown 1 '2026-10-01T01:00:00Z'; Assert ((Remediate).why -eq 'cooldown') 'Time limit scheduled' }
    Case 'remediation: reset count persists as one' {
        New-Marker @{ Attempts = 1 }; Set-Cooldown 3
        Assert ((Remediate).r -eq 'scheduled') 'Reset cycle not scheduled'
        $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
        try { Assert ($key.GetValue('ReevalCount') -eq 1) 'Reset cycle incremented stale count' } finally { $key.Dispose() }
    }
    foreach ($busyName in $script:HealthBusyNames) {
        Case ('remediation: busy ' + $busyName) {
            New-Marker; $script:processes = @(@{ Name = $busyName; Id = 10; IsService = $false; IsOwnHost = $false })
            $r = Remediate
            Assert ($r.why -eq 'busy' -and $script:registrations -eq 0) ('Busy process allowed restart: ' + ($r | ConvertTo-Json -Compress))
            Assert ($null -eq $script:base.OpenSubKey($script:cooldownRoot)) 'Busy skip wrote cooldown'
        }
    }
    Case 'remediation: proven service and own host are exempt' {
        New-Marker; $script:processes = @(@{ Name = 'msiexec'; Id = 10; IsService = $true; IsOwnHost = $false },
            @{ Name = 'AgentExecutor'; Id = 11; IsService = $false; IsOwnHost = $true })
        Assert ((Remediate).r -eq 'scheduled') 'Proven exemptions blocked restart'
    }
    Case 'remediation: registration failure preserves existing counters' {
        New-Marker; Set-Cooldown; $script:registrationFailure = $true
        $r = Remediate
        Assert ($r.r -eq 'error' -and $r.why -eq 'registration-failed') 'Registration failure escaped'
        $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
        try { Assert ($key.GetValue('ReevalCount') -eq 1 -and $key.GetValue('LastReevalUtc') -eq '2026-10-01T00:00:00Z') 'Failed registration changed counters' } finally { $key.Dispose() }
    }
    Case 'remediation: registration failure creates no cooldown' {
        New-Marker; $script:registrationFailure = $true
        Assert ((Remediate).r -eq 'error' -and $null -eq $script:base.OpenSubKey($script:cooldownRoot)) 'Failed registration created cooldown'
    }
    Case 'remediation: task enabling failure keeps counters and removes inert task' {
        New-Marker; $script:enableFailure = $true
        $r = Remediate
        Assert ($r.r -eq 'error' -and $r.why -eq 'task-enable-failed' -and -not $script:pending) 'Failed enabling did not fail closed'
        $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $script:id)
        try { Assert ($key.GetValue('ReevalCount') -eq 1) 'Registered task was not counted' } finally { $key.Dispose() }
    }
    Case 'remediation: cleanup failure after registration is swallowed and reported' {
        New-Marker; $script:enableFailure = $true; $script:removeFailure = $true
        $r = Remediate
        Assert ($r.r -eq 'error' -and $r.why -eq 'task-enable-failed-cleanup-failed' -and $script:taskState -eq 'inert') 'Failed cleanup was not reported'
        Assert ($script:events[-1] -eq 'remove') 'Failed registration follow-up omitted cleanup'
    }
    Case 'remediation: cooldown write failure never enables registered task' {
        New-Marker
        $script:parameters.CooldownRoot = $script:cooldownRoot + '\' + ('x' * 256)
        $script:parameters.OpenKeyProbe = { param($Base, $Path) if ($Path.StartsWith($script:cooldownRoot)) { return $null }; $Base.OpenSubKey($Path) }
        $r = Remediate
        Assert ($r.r -eq 'error' -and $r.why -eq 'cooldown-write-failed' -and $script:registrations -eq 1 -and -not $script:pending) ('Counter write failure was not recorded: ' + ($r | ConvertTo-Json -Compress))
        Assert ($script:events -notcontains 'enable') 'An uncounted task was enabled'
    }
    Case 'remediation: scheduler exception reports error without writes' {
        New-Marker
        $r = Invoke-HealthRemediation @script:parameters -LogFolder $script:folder -LogOwnerProbe $script:ownerProbe -SchedulerProbe { throw 'fixture-scheduler-failure' }
        $wire = $r.Json | ConvertFrom-Json
        Assert ($r.ExitCode -eq 0 -and $wire.r -eq 'error' -and $wire.why -eq 'scheduler-failed') 'Scheduler error escaped'
        Assert ($null -eq $script:base.OpenSubKey($script:cooldownRoot)) 'Scheduler error wrote counters'
    }
    Case 'remediation: process probe exception reports error without registration' {
        New-Marker
        $r = Invoke-HealthRemediation @script:parameters -LogFolder $script:folder -LogOwnerProbe $script:ownerProbe -SchedulerProbe { 'absent' } -ProcessProbe { throw 'fixture-process-failure' }
        $wire = $r.Json | ConvertFrom-Json
        Assert ($r.ExitCode -eq 0 -and $wire.r -eq 'error' -and $wire.why -eq 'process-probe-failed') 'Process error escaped'
    }
    Case 'remediation: audit preflight failure prevents registration' {
        New-Marker; [IO.File]::WriteAllText($script:folder, 'not-a-folder')
        Assert ((Remediate).why -eq 'log-untrusted' -and $script:registrations -eq 0) 'Unlogged action was registered'
    }
    Case 'remediation: multi-marker action counts every eligible cycle' {
        New-Marker
        $second = '00000000-0000-0000-0000-000000000002'
        New-Marker @{} $second
        Assert ((Remediate).r -eq 'scheduled' -and $script:registrations -eq 1) 'Device action registered multiple tasks'
        foreach ($id in @($script:id, $second)) {
            $key = $script:base.OpenSubKey($script:cooldownRoot + '\' + $id)
            try { Assert ($key.GetValue('ReevalCount') -eq 1) 'Eligible cycle was not counted' } finally { $key.Dispose() }
        }
    }
    Case 'remediation: file in place of log folder is untrusted and exits zero' {
        [IO.File]::WriteAllText($script:folder, 'not-a-folder')
        $r = Remediate
        Assert ($r.r -eq 'skipped' -and $r.why -eq 'log-untrusted') 'Log failure escaped'
    }
    Case 'remediation: final log failure preserves scheduled outcome' {
        New-Marker; $script:finalLogFailure = $true
        $r = Remediate
        Assert ($r.r -eq 'scheduled' -and $r.why -eq 'scheduled-log-failed' -and $script:taskState -eq 'pending') 'Successful scheduling was reported as an error'
        Assert ($script:events -notcontains 'remove') 'Final log failure cancelled a scheduled action'
    }
    Case 'log: default folder is protected Windows Logs rather than ProgramData profile or Temp' {
        $parameter = (Get-Command Invoke-HealthRemediation).ScriptBlock.Ast.Find({ param($Node) $Node -is [Management.Automation.Language.ParamBlockAst] }, $true).Parameters |
            Where-Object { $_.Name.VariablePath.UserPath -eq 'LogFolder' }
        $default = & ([scriptblock]::Create($parameter.DefaultValue.Extent.Text))
        $expected = Join-Path ([Environment]::GetFolderPath('Windows')) 'Logs\FLYTIMP'
        Assert ($default -eq $expected) 'Default log path is not Windows Logs'
        foreach ($other in @([Environment]::GetFolderPath('CommonApplicationData'), [Environment]::GetFolderPath('UserProfile'), [IO.Path]::GetTempPath())) {
            Assert (-not $default.StartsWith($other.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) 'Default folder is user-creatable'
        }
    }
    Case 'log: trusted folder is created and owners are checked before appending' {
        New-Marker
        Assert (-not [IO.Directory]::Exists($script:folder)) 'Fixture folder already exists'
        Assert ((Remediate).r -eq 'scheduled' -and [IO.File]::Exists((Join-Path $script:folder 'remediation.log'))) 'Normal logging failed'
        Assert ($script:ownerReads -contains $script:folder -and $script:ownerReads -contains (Join-Path $script:folder 'remediation.log')) 'Owner preconditions were omitted'
    }
    Case 'log: native ACL owner probe enforces trusted SIDs for folders and files' {
        [void][IO.Directory]::CreateDirectory($script:folder)
        $file = Join-Path $script:folder 'native-owner.log'
        [IO.File]::WriteAllText($file, 'fixture')
        foreach ($entry in @(@{ Path = $script:folder; Directory = $true }, @{ Path = $file; Directory = $false })) {
            $owner = Get-HealthLogOwner $entry.Path
            Assert ($owner -match '^S-1-[0-9-]+$') 'Native ACL owner was not a SID'
            $accepted = $true
            try { Assert-HealthLogEntry $entry.Path $entry.Directory { param($Path) Get-HealthLogOwner $Path } }
            catch { Assert ($_.Exception.Message -eq 'log-untrusted') 'Native owner check exposed an unexpected error'; $accepted = $false }
            Assert ($accepted -eq ($owner -in @('S-1-5-18', 'S-1-5-32-544'))) 'Native owner check did not enforce the trusted list'
        }
    }
    Case 'log: administrators owner is accepted' {
        New-Marker; $script:ownerProbe = { param($Path) 'S-1-5-32-544' }
        Assert ((Remediate).r -eq 'scheduled') 'Administrators owner was refused'
    }
    Case 'log: foreign folder owner skips without registration or writes' {
        New-Marker; [void][IO.Directory]::CreateDirectory($script:folder)
        $script:foreignOwnerPaths = @($script:folder)
        $r = Remediate
        Assert ($r.r -eq 'skipped' -and $r.why -eq 'log-untrusted' -and $script:registrations -eq 0) 'Foreign folder owner was accepted'
        Assert ([IO.Directory]::GetFiles($script:folder).Count -eq 0) 'Untrusted folder was written'
    }
    Case 'log: owner probe error fails closed' {
        New-Marker; [void][IO.Directory]::CreateDirectory($script:folder)
        $script:ownerProbe = { throw 'fixture-owner-failure' }
        Assert ((Remediate).why -eq 'log-untrusted' -and $script:registrations -eq 0) 'Unknown owner enabled a task'
    }
    Case 'log: junction at folder skips without touching target' {
        New-Marker
        $target = Join-Path $Scratch ([Guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($target)
        [void](New-Item -ItemType Junction -Path $script:folder -Target $target)
        try {
            Assert ([bool]([IO.File]::GetAttributes($script:folder) -band [IO.FileAttributes]::ReparsePoint)) 'Fixture did not create a junction'
            $r = Remediate
            Assert ($r.r -eq 'skipped' -and $r.why -eq 'log-untrusted' -and $script:registrations -eq 0) 'Junction folder was followed'
            Assert ([IO.Directory]::GetFiles($target).Count -eq 0) 'Junction target was written'
        } finally { [IO.Directory]::Delete($script:folder) }
    }
    Case 'log: reparse-point log file skips without touching target' {
        # Node creates this file symlink using Windows' unprivileged developer-mode flag.
        # Windows PowerShell 5.1's New-Item does not use that flag and would require elevation.
        New-Marker; $script:folder = Join-Path $Scratch 'reparse-log-folder'
        $target = Join-Path $Scratch 'reparse-log-target.txt'
        $link = Join-Path $script:folder 'remediation.log'
        try {
            Assert ([bool]([IO.File]::GetAttributes($link) -band [IO.FileAttributes]::ReparsePoint)) 'Fixture did not create a reparse-point file'
            $r = Remediate
            Assert ($r.r -eq 'skipped' -and $r.why -eq 'log-untrusted' -and $script:registrations -eq 0) 'Reparse-point file was followed'
            Assert ([IO.File]::ReadAllText($target) -eq 'preserve-target') 'Reparse-point target was changed'
        } finally { [IO.File]::Delete($link) }
    }
    foreach ($archive in @('remediation.log', 'remediation.log.1', 'remediation.log.2')) {
        Case ('log: rejects foreign owner on ' + $archive + ' before rotation') {
            New-Marker; [void][IO.Directory]::CreateDirectory($script:folder)
            $entry = Join-Path $script:folder $archive
            [IO.File]::WriteAllText($entry, 'preserve-file')
            $script:foreignOwnerPaths = @($entry)
            $r = Remediate
            Assert ($r.r -eq 'skipped' -and $r.why -eq 'log-untrusted' -and $script:registrations -eq 0) 'Foreign file owner was accepted'
            Assert ([IO.File]::ReadAllText($entry) -eq 'preserve-file') 'Untrusted file was changed'
        }
    }
    Case 'log: directory in place of a log file is refused' {
        New-Marker; [void][IO.Directory]::CreateDirectory((Join-Path $script:folder 'remediation.log'))
        Assert ((Remediate).why -eq 'log-untrusted' -and $script:registrations -eq 0) 'Directory was accepted as a regular file'
    }
    foreach ($scenario in @('idle', 'busy', 'error')) {
        Case ('delayed action: ' + $scenario + ' still unregisters task') { Test-DelayedAction $scenario }
    }
    Case 'remediation: log rotates at 256 KB retaining three files' {
        [void][IO.Directory]::CreateDirectory($script:folder)
        for ($i = 0; $i -lt 5; $i++) {
            [IO.File]::WriteAllText((Join-Path $script:folder 'remediation.log'), ('a' * 262144), [Text.Encoding]::ASCII)
            Write-HealthLog $script:folder $script:now 'skipped' 'busy' $script:ownerProbe
        }
        $files = @([IO.Directory]::GetFiles($script:folder))
        Assert ($files.Count -eq 3) 'Log archive count differs'
        foreach ($file in $files) { Assert ([IO.FileInfo]::new($file).Length -le 262144) 'Log exceeds cap' }
        Assert ([IO.File]::ReadAllText((Join-Path $script:folder 'remediation.log')) -eq "2026-10-01T12:00:00Z action=reeval result=skipped reason=busy`r`n") 'Log contains extra information'
    }
    Case 'scheduler: COM definition is create-only SYSTEM delayed limited and initially disabled' {
        # These are plain objects. Even the production scheduler adapter cannot reach a real task.
        $script:fakeTask = [pscustomobject]@{ Enabled = $false; Definition = $null }
        $script:fakeTrigger = [pscustomobject]@{ StartBoundary = ''; EndBoundary = '' }
        $script:fakeAction = [pscustomobject]@{ Path = ''; Arguments = '' }
        $triggers = [pscustomobject]@{ Count = 1 }
        $triggers | Add-Member ScriptMethod Item { param($Index) Assert ($Index -eq 1) 'Unexpected trigger'; return $script:fakeTrigger }
        $triggers | Add-Member ScriptMethod Create { param($Type) Assert ($Type -eq 1) 'Trigger is not one-time'; return $script:fakeTrigger }
        $actions = [pscustomobject]@{}
        $actions | Add-Member ScriptMethod Create { param($Type) Assert ($Type -eq 0) 'Action is not executable'; return $script:fakeAction }
        $script:fakeDefinition = [pscustomobject]@{
            Principal = [pscustomobject]@{ UserId = ''; LogonType = 0; RunLevel = 0 }
            Settings = [pscustomobject]@{ ExecutionTimeLimit = ''; MultipleInstances = 0; DisallowStartIfOnBatteries = $true
                StopIfGoingOnBatteries = $true; StartWhenAvailable = $true; DeleteExpiredTaskAfter = ''; Enabled = $true }
            Triggers = $triggers; Actions = $actions }
        $script:fakeTask.Definition = $script:fakeDefinition
        $script:fakeFolder = [pscustomobject]@{}
        $script:fakeFolder | Add-Member ScriptMethod GetTask {
            param($Name)
            Assert ($Name -eq 'FLYTIMP-ImeReevaluate') 'Wrong task inspected'
            if (-not $script:pending) { throw [Runtime.InteropServices.COMException]::new('missing', -2147024894) }
            return $script:fakeTask
        }
        $script:fakeFolder | Add-Member ScriptMethod RegisterTaskDefinition {
            param($Name, $Definition, $Flags, $User, $Password, $LogonType, $Security)
            Assert ($Name -eq 'FLYTIMP-ImeReevaluate' -and $Flags -eq 2 -and $User -eq 'SYSTEM' -and $LogonType -eq 5 -and $null -eq $Password) 'Task registration weakened'
            Assert (-not $Definition.Settings.Enabled) 'Task registered armed before counters'
            $script:pending = $true
            return $script:fakeTask
        }
        $script:fakeFolder | Add-Member ScriptMethod DeleteTask { param($Name, $Flags) Assert ($Name -eq 'FLYTIMP-ImeReevaluate' -and $Flags -eq 0) 'Unexpected task removal'; $script:pending = $false }
        $script:fakeScheduler = [pscustomobject]@{}
        $script:fakeScheduler | Add-Member ScriptMethod Connect {}
        $script:fakeScheduler | Add-Member ScriptMethod GetFolder { param($Path) Assert ($Path -eq '\') 'Unexpected task folder'; return $script:fakeFolder }
        $script:fakeScheduler | Add-Member ScriptMethod NewTask { param($Flags) Assert ($Flags -eq 0) 'Unexpected definition flags'; return $script:fakeDefinition }
        function New-Object { param([string]$ComObject) Assert ($ComObject -eq 'Schedule.Service') 'Unexpected COM request'; return $script:fakeScheduler }
        Assert ((Invoke-HealthScheduler 'inspect' $script:now) -eq 'absent') 'Missing task was not recognized'
        $spec = Get-HealthTaskSpec $script:now
        Invoke-HealthScheduler 'register' $spec
        Assert ((Invoke-HealthScheduler 'inspect' $script:now) -eq 'inert') 'Inert task was not recognized'
        Assert ($script:fakeDefinition.Principal.UserId -eq 'SYSTEM' -and $script:fakeDefinition.Principal.RunLevel -eq 1 -and $script:fakeDefinition.Settings.ExecutionTimeLimit -eq 'PT5M') 'Task privileges or limit differ'
        Assert ($script:fakeTrigger.StartBoundary -eq '2026-10-01T12:02:00Z' -and $script:fakeTrigger.EndBoundary -eq '2026-10-01T12:07:00Z') 'Task timing differs'
        Assert ($script:fakeAction.Arguments -ceq $spec.Arguments -and $script:fakeAction.Path -ceq $spec.Executable) 'Action differs from template'
        Invoke-HealthScheduler 'enable' $spec
        Assert ($script:fakeTask.Enabled) 'Task was not enabled'
        Assert ((Invoke-HealthScheduler 'inspect' $script:now) -eq 'pending') 'Enabled task was not pending'
        Assert ((Invoke-HealthScheduler 'inspect' $script:now.AddMinutes(16)) -eq 'pending') 'Grace period was cut short'
        Assert ((Invoke-HealthScheduler 'inspect' $script:now.AddMinutes(17)) -eq 'stale') 'Expiry boundary was not stale'
        Assert ((Invoke-HealthScheduler 'inspect' $script:now.AddMinutes(18)) -eq 'stale') 'Old task was not stale'
        $script:fakeTrigger.EndBoundary = 'not-a-boundary'
        $failed = $false
        try { Invoke-HealthScheduler 'inspect' $script:now } catch { $failed = $true }
        Assert ($failed) 'Malformed task metadata was guessed as stale'
        Invoke-HealthScheduler 'remove' $null
        Assert ((Invoke-HealthScheduler 'inspect' $script:now) -eq 'absent') 'Fixed task was not removed'
        Invoke-HealthScheduler 'remove' $null
        $script:fakeFolder | Add-Member ScriptMethod GetTask { param($Name) throw [Runtime.InteropServices.COMException]::new('access-denied', -2147024891) } -Force
        $failed = $false
        try { Invoke-HealthScheduler 'inspect' $script:now } catch { $failed = $true }
        Assert ($failed) 'Scheduler access denial was guessed as absence'
    }
    [ordered]@{ cases = @($script:cases.ToArray()); outputs = $script:outputs } | ConvertTo-Json -Depth 8 -Compress
} finally {
    $script:base.DeleteSubKeyTree($script:prefix, $false)
    $script:base.Dispose()
}
