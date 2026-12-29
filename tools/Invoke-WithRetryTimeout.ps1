<#
.SYNOPSIS
Runs a script in a fresh Windows PowerShell process per attempt, with a time limit.
.DESCRIPTION
ScriptArguments is a hashtable of named arguments (without leading dashes), for
example: -ScriptArguments @{ Root = $env:GITHUB_WORKSPACE }. Use serializable
values such as strings, numbers and booleans. Arguments are serialized as data,
not interpolated into PowerShell source; spaces and quotes are preserved.
Child stdout/stderr are streamed to the console without buffering their contents.
Resets the caller's global LASTEXITCODE to zero before returning on success.
Requires Windows PowerShell 5.1 and Windows taskkill for process-tree termination.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ScriptPath,
    [hashtable]$ScriptArguments = @{},
    [ValidateRange(1, 2147483)]
    [int]$TimeoutSeconds = 300,
    [ValidateRange(1, 100)]
    [int]$Attempts = 3,
    [ValidateRange(0, 86400)]
    [int]$DelaySeconds = 5
)

$ErrorActionPreference = 'Stop'
$payload = [System.Management.Automation.PSSerializer]::Serialize(@{
    ScriptPath = (Resolve-Path -LiteralPath $ScriptPath).ProviderPath
    ScriptArguments = $ScriptArguments
})
$data = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($payload))
$command = @'
$ErrorActionPreference = 'Stop'
try {
    $invocation = [System.Management.Automation.PSSerializer]::Deserialize(
        [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__DATA__')))
    $namedArguments = $invocation.ScriptArguments
    $global:LASTEXITCODE = 0
    & $invocation.ScriptPath @namedArguments
    exit $LASTEXITCODE
} catch {
    Write-Error -ErrorRecord $_ -ErrorAction Continue
    exit 1
}
'@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command.Replace('__DATA__', $data)))
$lastReason = 'No attempt started'
for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo.FileName = Join-Path $PSHOME 'powershell.exe'
    $process.StartInfo.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand $encoded"
    $process.StartInfo.UseShellExecute = $false
    $process.StartInfo.CreateNoWindow = $true
    $process.StartInfo.RedirectStandardOutput = $true
    $process.StartInfo.RedirectStandardError = $true
    $started = $false
    try {
        $started = $process.Start()
        if (-not $started) { throw 'Child process did not start' }
        $stdout = $process.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
        $stderr = $process.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            $lastReason = "Attempt $attempt timed out after $TimeoutSeconds seconds; terminating it"
            Write-Warning $lastReason
        } elseif ($process.ExitCode -eq 0) {
            $global:LASTEXITCODE = 0
            return
        } else {
            $lastReason = "Child exited with exit code $($process.ExitCode)"
        }
    } catch {
        $lastReason = $_.Exception.Message
    } finally {
        try {
            if ($started -and -not $process.HasExited) {
                & "$env:SystemRoot/System32/taskkill.exe" /PID $process.Id /T /F | Out-Null
                if (-not $process.WaitForExit(10000)) {
                    throw "Attempt $attempt process tree did not terminate; refusing to retry: $lastReason"
                }
            }
            if ($started) {
                if (-not $stdout.Wait(10000) -or -not $stderr.Wait(10000)) {
                    throw "Attempt $attempt output streams did not close; refusing to retry: $lastReason"
                }
            }
        } finally {
            $process.Dispose()
        }
    }
    if ($attempt -lt $Attempts) {
        Write-Warning "Attempt $attempt failed: $lastReason; retrying"
        Start-Sleep -Seconds ($DelaySeconds * $attempt)
    }
}
throw "Failed after $Attempts attempts. Last failure: $lastReason"
