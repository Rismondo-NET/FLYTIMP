param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
New-Item -ItemType Directory -Path $Scratch -Force | Out-Null
$script:messages=New-Object 'Collections.Generic.List[string]'
function Write-ADTLogEntry {param($Message,$Severity) $script:messages.Add([string]$Message)}
function Check($Condition,[string]$Message){if(-not $Condition){throw $Message}}
$path=Join-Path $Scratch 'Detection output.ps1'
function VerifyOutput([string]$Body,[string]$Expected='detected',[int[]]$Retries=@(0)){
    Set-StrictMode -Version 1
    $script:messages.Clear();[IO.File]::WriteAllText($path,$Body,[Text.Encoding]::UTF8)
    $actual=Invoke-FactoryInstallVerification $path -RetrySeconds $Retries
    Check ($actual -eq $Expected) ("Expected $Expected, got $actual from the detector: $Body")
    Check (@($script:messages | Where-Object {$_ -match 'FACTORY_DETECTION_COMPLETED_|#< CLIXML'}).Count -eq 0) 'Private completion token or host serialization leaked into the log'
    $logs=@($script:messages | Select-Object -SkipLast 1)
    Check ($logs.Count -le 1) 'Captured output must produce at most one log entry'
    if($logs.Count){
        Check ($logs[0].StartsWith('FACTORY_VERIFY ')) 'Missing output log prefix'
        $text=$logs[0].Substring(15)
        Check ([Text.Encoding]::UTF8.GetByteCount($text) -le 4096) 'Captured output exceeds 4096 bytes'
        return $text
    }
    return ''
}
$large=VerifyOutput "Write-Output ('x'*100000); exit 0"
Check ($large -ceq ('x'*4096)) 'Large output must yield one bounded entry beginning with x'
$short=VerifyOutput "Write-Output 'short'; exit 0"
Check ($short -ceq ("short`r`n")) 'Short output must contain only the detector text'
$newline=VerifyOutput "[Console]::Out.NewLine=[string][char]10; [Console]::Out.WriteLine('short'); exit 0"
Check ($newline -ceq ("short`n")) 'Detector console line endings must not change the private completion protocol'
$native=VerifyOutput "& cmd.exe /d /c 'exit 9'; Write-Output 'Installed'"
Check ($native.Contains('Installed')) 'A completed detector inherits only explicit script exit codes, not a native inventory command status'
$null=VerifyOutput "Write-Output 'Installed'; exit 9" 'negative'
$null=VerifyOutput "Write-Output 'Installed'; Write-Error 'Cannot read inventory'; exit 0" 'negative'
$throws=VerifyOutput "throw 'Inventory unavailable'" 'negative'
Check ($throws.Contains('Inventory unavailable')) 'An executing detector that fails must report its runtime error'
$empty=VerifyOutput 'exit 0' 'negative'
Check ($empty -eq '' -and $script:messages.Count -eq 1) 'Completion-only output must not produce a captured-output entry'
$stderr=VerifyOutput "[Console]::Error.WriteLine('stderr only'); exit 0" 'negative'
Check ($stderr.Contains('stderr only')) 'Stderr diagnostics must still be logged'
$mixed=VerifyOutput "Write-Output 'Installed'; [Console]::Error.WriteLine('inventory failed'); exit 0" 'negative'
Check ($mixed.Contains('Installed') -and $mixed.Contains('inventory failed')) 'Mixed streams must retain both diagnostics'
$null=VerifyOutput "[Console]::Out.Write(('x'*8000)); [Console]::Error.Write(' '); exit 0" 'negative'
$explain=VerifyOutput "param([switch]`$Explain); if(`$Explain){Write-Host 'diagnostic only'}; exit 0" 'negative'
Check ($explain.Contains('diagnostic only')) 'Explanation should still be collected after a negative authoritative check'
$boundary=VerifyOutput "[Console]::Out.Write(('x'*4090)); exit 0"
Check ($boundary -ceq ('x'*4090)) 'A completion token crossing the capture limit must leave no partial token in the log'
$streams=VerifyOutput "Write-Host 'host'; Write-Warning 'warning'; Write-Output 'short'; exit 0"
Check ($streams.Contains('host') -and $streams.Contains('WARNING: warning') -and $streams.Contains('short')) 'Host and warning diagnostics must retain their plain text'
$retries=VerifyOutput "[Console]::Out.Write(('x'*1000)); exit 1" 'negative' @(0,0,0,0)
Check ($retries -cmatch '^x+$' -and $retries.Length -lt 4000) 'The shared capture budget must include completion bytes from earlier retries'
[Console]::Out.WriteLine('VERIFIER_OUTPUT_CHECKS_PASSED')
