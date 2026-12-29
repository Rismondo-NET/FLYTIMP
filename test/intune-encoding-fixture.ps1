param([string]$Workspace,[string]$Endpoint)
$ErrorActionPreference='Stop'
$env:PSModulePath=(Join-Path $Workspace 'runtime/Modules')+';'+$env:PSModulePath
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
Import-FactoryModule 'IntuneWin32App' '1.5.0'
# Exercise the vendor request helper and real Windows PowerShell HTTP encoding.
# Only the destination and authentication are substituted; no Graph calls are made.
& (Get-Module IntuneWin32App) {
    param($Endpoint)
    $script:FixtureEndpoint=$Endpoint
    $Global:AuthenticationHeader=@{Authorization='Bearer fixture'}
    function script:Test-AccessToken { $true }
    function script:Invoke-RestMethod {
        [CmdletBinding()]
        param($Uri,$Headers,$Method,$Body,$ContentType)
        Microsoft.PowerShell.Utility\Invoke-RestMethod -Uri $script:FixtureEndpoint -Method $Method -Body $Body -ContentType $ContentType
    }
    $text='Windows'+[char]174+' '+[char]8482+' '+[char]252+' '+[char]20013+' '+[char]55357+[char]56832
    $body=@{description=$text;displayName=$text;publisher=$text;notes=$text}|ConvertTo-Json -Compress
    Invoke-MSGraphOperation -Post -APIVersion Beta -Resource 'fixture' -Body $body | Out-Null
    Invoke-MSGraphOperation -Patch -APIVersion Beta -Resource 'fixture' -Body $body | Out-Null
    Invoke-MSGraphOperation -Put -APIVersion Beta -Resource 'fixture' -Body $body | Out-Null
} $Endpoint
