param(
    [Parameter(Mandatory=$true)][string]$PolicyDirectory,
    [Parameter(Mandatory=$true)][string]$ToolkitRoot,
    [Parameter(Mandatory=$true)][string]$CorpusPath,
    [Parameter(Mandatory=$true)][string]$OutputPath
)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw 'The PSADT process model requires Windows PowerShell 5.1'
}
. (Join-Path $PSScriptRoot 'psadt-process-types.ps1') -ToolkitRoot $ToolkitRoot
. (Join-Path $PSScriptRoot '../powershell/Detection.ps1')
. (Join-Path $PolicyDirectory 'RunningAppDiscovery.ps1')
. (Join-Path $PolicyDirectory 'RunningAppPolicy.ps1')

$utf8 = [Text.UTF8Encoding]::new($false)
$corpus = [IO.File]::ReadAllText($CorpusPath, $utf8) | ConvertFrom-Json
$script:now = [DateTime]::new(2026, 10, 15, 12, 0, 0, [DateTimeKind]::Utc)
$script:activeUser = [pscustomobject]@{ IsActiveUserSession = $true; SessionId = 55; SID = 'S-1-5-21-111-222-333-1001' }
$env:ProgramFiles = $corpus.programFiles
$env:ProgramW6432 = $corpus.programFiles
${env:ProgramFiles(x86)} = 'C:\Fixture\Program Files (x86)'
$env:USERPROFILE = 'C:\Fixture\Profiles\Active'
$env:PUBLIC = 'C:\Fixture\Profiles\Public'

function Deny-FixtureHostAccess([string]$Command) {
    $script:hostAccess = $Command
    throw "Unexpected host access from synthetic policy run: $Command"
}
function Get-Process { Deny-FixtureHostAccess 'Get-Process' }
function Stop-Process { Deny-FixtureHostAccess 'Stop-Process' }
function Get-CimInstance { Deny-FixtureHostAccess 'Get-CimInstance' }
function Invoke-CimMethod { Deny-FixtureHostAccess 'Invoke-CimMethod' }
function Open-FactoryRunningRecordBase { Deny-FixtureHostAccess 'Running-app record registry' }
function Open-FactoryRunningRegistrationBase { Deny-FixtureHostAccess 'Uninstall registration registry' }

function Get-FactoryRunningNow { $script:now }
function Get-FactoryRunningStamp($MarkerId, $Name) { $script:stamps[$Name] }
function Set-FactoryRunningStamp($MarkerId, $Name, $Value) { $script:stamps[$Name] = $Value }
function Get-FactoryRunningBusy($MarkerId, $Action) { $script:busy[$Action] }
function Set-FactoryRunningBusy($MarkerId, $Action, $Value) { $script:busy[$Action] = $Value }
function Get-FactoryRunningProfileRoots { }
function Get-FactoryRunningUserFolders { }
function Get-FactoryRunningRecord($MarkerId) { $script:record }
function Set-FactoryRunningRecord($MarkerId, $Roots, $FirstConflictUtc, $Executables, $FreshExecutables, $FreshRoots) {
    $script:record = @{ roots = @($Roots); executables = @($Executables) }
}
function Get-FactoryRunningRegistrations($Policy, $Watch) {
    if ($script:scan.registrationError) {
        $script:interrupted = $true
        throw 'Synthetic registration read failed'
    }
    if ($script:run.rootSource -eq 'registration') {
        @{ installLocation = $script:run.nativeRoot; name = 'Fixture Application'; publisher = 'Fixture Publisher' }
    }
}
function Get-FactoryRunningCandidates([switch]$RequireSelf) {
    if ($script:scan.readError) {
        $script:interrupted = $true
        throw 'Synthetic process read failed'
    }
    # Production CIM supplies one row over the limit so discovery spots truncation.
    $table = $script:tables[$script:scanIndex]
    if ($table.Count -gt 4097) { $table[0..4096] } else { $table }
}
function Get-FactoryRunningServices {
    if ($script:scan.serviceError) { throw 'Synthetic service query failed' }
    if ($script:scan.serviceId) {
        foreach ($candidate in $script:tables[$script:scanIndex]) {
            if ($candidate.Id -eq $script:scan.serviceId) {
                @{ PathName = ('"' + $candidate.ExecutablePath + '" -fixture'); ProcessId = $candidate.ProcessId }
                break
            }
        }
    }
}
function Test-FactoryRunningSafePath([string]$Path) {
    -not [string]::Equals($Path, $script:scan.unsafePath, [StringComparison]::OrdinalIgnoreCase)
}
function Get-FactoryRunningVersionInfo($Path, $Milliseconds) {
    if ($script:metadata.Contains($Path)) { @{ ProductName = 'Fixture Application'; CompanyName = 'Fixture Publisher' } }
}
function Get-FactoryRunningOwnerSid($Candidate) { $Candidate.OwnerSid }

# Fault injection at the per-candidate seam leaves the real discovery catch
# and any already-recorded matches in play. No sleeping or clock drift.
$script:realServiceTest = (Get-Command Test-FactoryRunningServiceImage).ScriptBlock
function Test-FactoryRunningServiceImage($Candidate, $Images) {
    if ($script:scan.budgetAt -and (++$script:visited -eq $script:scan.budgetAt)) {
        $script:interrupted = $true
        throw 'Synthetic discovery budget exceeded'
    }
    & $script:realServiceTest $Candidate $Images
}

function Select-FixtureProcess($Table, $Names) {
    if (-not $Names) { return }
    foreach ($row in $Table) {
        foreach ($name in $Names) {
            if ([string]::Equals($row.ProcessName, $name, [StringComparison]::OrdinalIgnoreCase)) {
                $row
                break
            }
        }
    }
}
function Get-ADTRunningProcesses {
    param([Parameter(Mandatory=$true)][ValidateNotNullOrEmpty()][PSADT.ProcessManagement.ProcessDefinition[]]$ProcessObjects)
    # The policy queries PSADT before taking each CIM snapshot. Both reads
    # see the same point in the synthetic timeline, with different row limits.
    $table = $script:tables[$script:scanIndex + 1]
    foreach ($row in @(Select-FixtureProcess $table $ProcessObjects.Name)) {
        [pscustomobject]@{
            Process = [pscustomobject]@{ ProcessName = $row.ProcessName; Id = $row.ProcessId; SessionId = $row.SessionId }
            Description = 'Fixture'
            FileName = $row.ExecutablePath
            Arguments = ''
            Username = ''
        }
    }
}

$script:realDiscovery = (Get-Command Get-FactoryRunningDiscovery).ScriptBlock
function Get-FactoryRunningDiscovery($Policy) {
    $script:scanIndex++
    if ($script:scanIndex -ge $script:run.scans.Count) { Deny-FixtureHostAccess 'Unexpected fourth discovery scan' }
    $script:scan = $script:run.scans[$script:scanIndex]
    $script:visited = 0
    $script:interrupted = $script:tables[$script:scanIndex].Count -gt 4096
    $discovery = & $script:realDiscovery $Policy
    $table = $script:tables[$script:scanIndex]
    $script:observed.Add(@{
        snapshot = $discovery.snapshot
        interrupted = $script:interrupted
        pathUncertain = [bool]$discovery.pathUncertain
        matches = @(Select-FixtureProcess $table $discovery.names | ForEach-Object { $_.Id })
        explicit = @(Select-FixtureProcess $table $script:run.explicit | ForEach-Object { $_.Id })
        unsafe = @(if ($script:scan.unsafePath) {
            foreach ($row in $table) {
                if (-not (Test-FactoryRunningSafePath $row.ExecutablePath)) { $row.Id }
            }
        })
    })
    $discovery
}

function Get-ADTLoggedOnUser { $script:activeUser }
function Get-ADTEnvironmentTable { @{ RunAsActiveUser = $script:activeUser } }
function Get-ADTSession { $script:session }
function Get-ADTConfig { $script:config }
function Test-ADTCallerIsAdmin { $true }
function Test-ADTUserIsBusy { $false }
function Add-ADTModuleCallback($Hookpoint, $Callback) { $script:finish = $Callback }
function Write-ADTLogEntry($Message, $Severity) {
    if ($Message.StartsWith('FACTORY_OUTCOME ', [StringComparison]::Ordinal)) { $script:outcomes.Add($Message.Substring(16)) }
    elseif ($Message.StartsWith('FACTORY_RUNNING ', [StringComparison]::Ordinal)) { $script:warnings.Add($Message.Substring(16)) }
}
function Close-ADTSession([int]$ExitCode) {
    $script:exitCode = $ExitCode
    & $script:finish
    throw 'Synthetic ADT session closed'
}
function Select-FixtureWildcardIds($Table, $Selected, [bool]$Reachable) {
    if (-not $Reachable) { return }
    $matched = [Collections.Generic.HashSet[int]]::new()
    foreach ($process in $Selected) {
        try {
            $pattern = [Management.Automation.WildcardPattern]::new(
                $process.ProcessName, [Management.Automation.WildcardOptions]::IgnoreCase
            )
            foreach ($row in $Table) {
                if ($pattern.IsMatch($row.ProcessName)) { [void]$matched.Add($row.Id) }
            }
        } catch [Management.Automation.WildcardPatternException] {
            # An invalid Stop-Process -Name pattern selects no processes.
        }
    }
    $matched | Sort-Object
}
function Show-ADTInstallationWelcome {
    param(
        [PSADT.ProcessManagement.ProcessDefinition[]]$CloseProcesses,
        [switch]$Silent, [switch]$HideCloseButton, [switch]$BlockExecution, [switch]$AllowDeferCloseProcesses,
        [uint32]$DeferTimes, [datetime]$DeferDeadline, [timespan]$DeferRunInterval,
        [uint32]$CloseProcessesCountdown, [uint32]$ForceCloseProcessesCountdown
    )
    $table = $script:tables[$script:scanIndex]
    $names = @($CloseProcesses | ForEach-Object { $_.Name })
    $exact = @(Select-FixtureProcess $table $names)
    $countdown = $PSBoundParameters.ContainsKey('CloseProcessesCountdown')
    $forceCountdown = $PSBoundParameters.ContainsKey('ForceCloseProcessesCountdown')
    $nameStopReachable = -not $Silent -and (-not $HideCloseButton -or $countdown -or $forceCountdown)
    $wildcardIds = @(Select-FixtureWildcardIds $table $exact $nameStopReachable)
    $operatorProcesses = @(Select-FixtureProcess $table $script:run.explicit)
    $operatorIds = @($operatorProcesses | ForEach-Object { $_.Id })
    $operatorIds += @(Select-FixtureWildcardIds $table $operatorProcesses $nameStopReachable)
    $exactIds = @($exact | ForEach-Object { $_.Id })
    $script:welcome = [ordered]@{
        scanIndex = $script:scanIndex
        names = $names
        silent = [bool]$Silent
        closeButton = (-not $Silent -and -not $HideCloseButton)
        countdown = $countdown
        forceCountdown = $forceCountdown
        exact = $exactIds
        wildcard = $wildcardIds
        selected = @(($exactIds + $wildcardIds) | Sort-Object -Unique)
        operatorAuthorized = @($operatorIds | Sort-Object -Unique)
    }

    # Model successful silent close by instance, or a user manually closing
    # selected in-scope user apps. The wildcard selection above is a potential
    # effect. The third snapshot represents events after Welcome returns.
    $removed = [Collections.Generic.HashSet[int]]::new()
    foreach ($row in $exact) {
        $scope = if ($script:run.kind -eq 'msix') { 'package' } else { 'native' }
        if ($Silent -or ($script:run.welcome -eq 'user-closes' -and $row.SessionId -gt 0 -and
                ($row.Location -eq $scope -or $script:observed[$script:scanIndex].explicit -contains $row.Id))) {
            [void]$removed.Add($row.Id)
        }
    }
    if ($removed.Count) {
        $nextIndex = $script:scanIndex + 1
        $script:tables[$nextIndex] = @($script:tables[$nextIndex] | Where-Object { -not $removed.Contains($_.Id) })
    }
}

function New-FixtureCandidate($InputRow) {
    [pscustomobject]@{
        Id = $InputRow.id
        ProcessId = $InputRow.pid
        ParentProcessId = 0
        Name = $InputRow.name + '.exe'
        ProcessName = $InputRow.name
        ExecutablePath = $InputRow.path
        SessionId = $InputRow.session
        OwnerSid = $(if ($InputRow.session -eq 55) { $script:activeUser.SID } elseif ($InputRow.session -eq 0) { 'S-1-5-18' } else { $null })
        Location = $InputRow.location
    }
}

# Stable, unmatchable rows force discovery to use its real truncation path.
# They are shared across runs and are never mutated.
$filler = @(for ($number = 1; $number -le 4098; $number++) {
    New-FixtureCandidate @{ id = -$number; pid = 1100000000 + $number; name = 'fixture-unrelated-padding'; session = 55 }
})
$session = [pscustomobject]@{ DirFiles = $null }
$session | Add-Member ScriptMethod GetExitCode { $script:exitCode }
$session | Add-Member ScriptMethod IsSilent { $false }
$session | Add-Member ScriptMethod IsNonInteractive { $false }
$thread = [Threading.Thread]::CurrentThread
$originalCulture = $thread.CurrentCulture
$originalUICulture = $thread.CurrentUICulture
$writer = [IO.StreamWriter]::new($OutputPath, $false, $utf8)

try {
    foreach ($run in $corpus.runs) {
        $script:run = $run
        $thread.CurrentCulture = [Globalization.CultureInfo]::GetCultureInfo($run.culture)
        $thread.CurrentUICulture = $thread.CurrentCulture
        $script:scanIndex = -1
        $script:scan = $null
        $script:stamps = @{}
        $script:busy = @{}
        $script:exitCode = 0
        $script:finish = $null
        $script:welcome = $null
        $script:hostAccess = $null
        $script:observed = [Collections.Generic.List[object]]::new(3)
        $script:outcomes = [Collections.Generic.List[string]]::new()
        $script:warnings = [Collections.Generic.List[string]]::new()
        $script:metadata = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $script:config = @{ UI = @{ DeferExitCode = 1602; DefaultExitCode = 60012; DefaultTimeout = 3300 } }
        $script:record = if ($run.rootSource -eq 'record') { @{ roots = @($run.nativeRoot); executables = @() } }
        $script:tables = [object[]]::new(3)
        for ($index = 0; $index -lt $run.scans.Count; $index++) {
            $scanInput = $run.scans[$index]
            $rows = @(foreach ($row in $scanInput.rows) {
                if ($row.versionIdentity) { [void]$script:metadata.Add($row.path) }
                New-FixtureCandidate $row
            })
            if ($scanInput.fillerCount) {
                $padding = $filler[0..($scanInput.fillerCount - 1)]
                if ($rows.Count -gt 1) { $rows = @($rows[0]) + $padding + $rows[1..($rows.Count - 1)] }
                else { $rows += $padding }
            }
            $script:tables[$index] = $rows
        }
        $stampBefore = $null
        if ($run.stampAgeHours) { $stampBefore = $script:now.AddHours(-$run.stampAgeHours) }
        $script:stamps['UnavailableSinceUtc_update'] = $stampBefore
        $rule = @{
            behavior = $(if ($run.policy.StartsWith('prompt-')) { 'prompt' } else { $run.policy })
            timeoutAction = $(if ($run.policy.EndsWith('-close')) { 'close' } else { 'retry' })
            noUserBehavior = 'skip'
            deferTimes = 3
            timeoutSeconds = 600
            blockRelaunch = $false
        }
        $policy = @{
            enabled = $true
            processes = @(foreach ($name in $run.explicit) { @{ name = $name; description = $name } })
            discoverFromInstallLocation = $true
            closeAfterDeferrals = ($run.policy -eq 'prompt-deferred-close')
            discovery = @{
                markerId = '928f65ec-9011-5db8-b0af-b8537fafddbd'
                identities = @(@{ name = 'Fixture Application'; publisher = 'Fixture Publisher' })
                profiles = @()
                detectionRoot = ''
            }
            update = $rule
        }
        if ($run.kind -eq 'msix') { $policy.discovery.msix = @{ name = $corpus.packageName; publisherId = $corpus.publisherId } }

        $installer = $false
        $errorMessage = $null
        try {
            Invoke-FactoryRunningAppPolicy $policy update
            $installer = $true
            & $script:finish
        } catch {
            if ($_.Exception.Message -ne 'Synthetic ADT session closed') { $errorMessage = $_.ToString() + ' ' + $_.ScriptStackTrace }
        }
        $outcomes = @($script:outcomes | ForEach-Object { $_ | ConvertFrom-Json })
        $decision = $outcomes | Where-Object { $_.status -in @('proceed', 'waiting') } | Select-Object -Last 1
        $stampAfter = $script:stamps['UnavailableSinceUtc_update']
        if ($stampBefore) { $stampBefore = $stampBefore.ToString('o') }
        if ($stampAfter) { $stampAfter = $stampAfter.ToString('o') }
        $result = @{
            seed = $run.seed
            installer = $installer
            exitCode = $script:exitCode
            reason = $decision.reason
            scans = $script:observed.ToArray()
            welcome = $script:welcome
            stampBefore = $stampBefore
            stampAfter = $stampAfter
            finalIds = @($script:tables[$script:scanIndex] | Where-Object { $_.Id -gt 0 } | ForEach-Object { $_.Id })
            events = @($outcomes | ForEach-Object { $_.status + ':' + $_.reason })
            warnings = $script:warnings.ToArray()
            error = $(if ($script:hostAccess) { $script:hostAccess } else { $errorMessage })
        }
        $writer.WriteLine(($result | ConvertTo-Json -Compress -Depth 7))
    }
} finally {
    $writer.Dispose()
    $thread.CurrentCulture = $originalCulture
    $thread.CurrentUICulture = $originalUICulture
}
