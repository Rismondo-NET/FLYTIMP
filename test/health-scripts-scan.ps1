param([string]$Workspace)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$results = @()
foreach ($name in @('Detect', 'Remediate')) {
    $file = Join-Path $Workspace ('powershell/HealthScripts/' + $name + '-FlytimpUpdateHealth.ps1')
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
    if (@($errors).Count) { throw $errors[0].Message }
    # The parser strips comments and strings structurally; commands cannot hide in a renamed variable.
    $commands = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true))
    $names = @($commands | ForEach-Object { $_.GetCommandName() })
    $forbidden = @('Invoke-WebRequest', 'Invoke-RestMethod', 'Start-BitsTransfer', 'Invoke-Expression', 'iex',
        'Start-Process', 'Stop-Process', 'taskkill', 'Set-ExecutionPolicy', 'reg.exe', 'msiexec', 'Add-Type')
    foreach ($command in $names) {
        if ($command -in $forbidden) { throw ('Forbidden command: ' + $command) }
    }
    # A complete command allow-list rejects aliases, module-qualified escapes and renamed wrappers too.
    $allowed = @('Assert-HealthBudget', 'Assert-HealthLogEntry', 'Convert-HealthDword', 'Convert-HealthString', 'Convert-HealthUtc',
        'ConvertFrom-Csv', 'ConvertTo-Json', 'ForEach-Object', 'Get-HealthBusyProcesses', 'Get-HealthCycle',
        'Get-HealthEligible', 'Get-HealthEnvironment', 'Get-HealthLogOwner', 'Get-HealthOwnHostId', 'Get-HealthTaskSpec', 'Get-Process', 'Get-Service',
        'Invoke-HealthDetection', 'Invoke-HealthRemediation', 'Invoke-HealthScheduler', 'Join-Path', 'New-Object',
        'Read-HealthState', 'Read-HealthValues', 'Read-HealthWaits', 'Remove-HealthTaskSafely', 'Remove-Item', 'Select-Object', 'Set-StrictMode', 'Sort-Object',
        'Test-HealthBusy', 'Where-Object', 'Write-HealthCooldown', 'Write-HealthLog', 'Write-Output')
    foreach ($command in $names) {
        if ($null -ne $command -and $command -notin $allowed) { throw ('Unreviewed command: ' + $command) }
    }
    # Disallow dynamic invocation except the explicitly injected probes and the known library entry points.
    foreach ($command in $commands) {
        if ($null -eq $command.GetCommandName() -and $command.CommandElements[0].Extent.Text -notin
            @('$OpenKeyProbe', '$EnvironmentProbe', '$ProcessProbe', '$SchedulerProbe', '$OwnerProbe')) { throw 'Unreviewed dynamic command' }
    }
    $semantic = ($tokens | Where-Object { $_.Kind -notin @('Comment', 'StringLiteral', 'StringExpandable', 'HereStringLiteral', 'HereStringExpandable') } | ForEach-Object { $_.Text }) -join ' '
    if ($semantic -match '(?i)DownloadString|DownloadFile|WebClient|FromBase64String') { throw 'Forbidden download or decoding API' }
    $members = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.InvokeMemberExpressionAst] }, $true))
    foreach ($member in $members) {
        if ($member.Member -isnot [Management.Automation.Language.StringConstantExpressionAst]) { throw 'Dynamic API invocation' }
        if ($member.Member.Value -match '(?i)DownloadString|DownloadFile|FromBase64String') { throw 'Forbidden quoted API' }
    }
    $reads = @($members | Where-Object { $_.Member.Value -eq 'GetValue' })
    if ($reads.Count -ne 1 -or $reads[0].Arguments[0].Extent.Text -ne '$name') { throw 'Registry reader escaped the declared value contract' }
    $removals = @($commands | Where-Object { $_.GetCommandName() -eq 'Remove-Item' })
    if ($name -eq 'Detect' -and $removals.Count) { throw 'Detection deletes files' }
    if ($name -eq 'Remediate') {
        if ($removals.Count -ne 1 -or $removals[0].Extent.Text -cne 'Remove-Item -LiteralPath $oldestLog -Force') { throw 'Unreviewed delete' }
        $assignments = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$oldestLog' }, $true))
        if ($assignments.Count -ne 1 -or $assignments[0].Right.Extent.Text -cne "Join-Path `$Folder 'remediation.log.2'") { throw 'Delete target escaped log folder' }
        $function = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Write-HealthLog' }, $true)
        if ($removals[0].Extent.StartOffset -lt $function.Extent.StartOffset -or $removals[0].Extent.EndOffset -gt $function.Extent.EndOffset) { throw 'Delete outside log function' }
    }
    . $file
    $results += @{ script = $name; values = $script:HealthMarkerValues; cooldownValues = $script:HealthCooldownValues
        commandNames = $names; tokenCount = $tokens.Count; parseErrors = @($errors).Count }
}
$results | ConvertTo-Json -Depth 5 -Compress
