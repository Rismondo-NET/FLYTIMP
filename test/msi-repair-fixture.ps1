param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$product='{11111111-1111-1111-1111-111111111111}'
$family='{99999999-9999-9999-9999-999999999999}'
$cases=@()
function Product($Scope,$Version,$Architecture='x64') {
    @{id=$product;scope=$Scope;version=$Version;architecture=$Architecture}
}
function Case($Name,$Products,$Eligible,$Detected,$SystemAccount=$true,$UpgradeCode=$family) {
    $msi=@{UpgradeCode=$UpgradeCode;ProductCode=$product;IsWrapper=$false}
    $query=Get-FactoryVersionQuery @{architecture='x64'} $msi
    $json=ConvertTo-Json -InputObject @($Products) -Compress -Depth 5
    # Mock only Windows identity, MSI inventory and cached-package architecture. The generated
    # scope/architecture/version decisions and both Intune scripts run in fresh processes.
    $mock='$script:products = ConvertFrom-Json '+(Quote-PS $json)+@'

function New-Object {param([string]$ComObject)
    if($ComObject -ne 'WindowsInstaller.Installer'){throw 'Unexpected COM class'}
    $installer=[pscustomobject]@{}
    $installer | Add-Member ScriptMethod RelatedProducts {param($UpgradeCode)
        if($UpgradeCode -ne '{99999999-9999-9999-9999-999999999999}'){throw 'Wrong product family'}
        @($script:products | ForEach-Object {$_.id})
    }
    $installer | Add-Member ScriptMethod ProductInfo {param($Product,$Property)
        $row=$script:products | Where-Object {$_.id -eq $Product} | Select-Object -First 1
        if(-not $row){throw 'Unknown product'}
        switch($Property) {
            'AssignmentType' {$row.scope}
            'LocalPackage' {$row.id}
            'VersionString' {$row.version}
            default {throw 'Unexpected MSI property'}
        }
    }
    $installer
}
function Get-FactoryMsiArchitecture([string]$Path) {
    ($script:products | Where-Object {$_.id -eq $Path} | Select-Object -First 1).architecture
}

'@
    $query=$query.Replace('$versions = @()',$mock+'$versions = @()')
    $query=$query.Replace('[Security.Principal.WindowsIdentity]::GetCurrent().IsSystem',('$'+$SystemAccount.ToString().ToLowerInvariant()))
    $query=$query.Replace('[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)','')
    $rules=New-FactoryVersionRules $query '2.0'
    foreach($kind in @('detection','requirement')){Set-Content -LiteralPath (Join-Path $Scratch ($Name+'-'+$kind+'.ps1')) -Value $rules[$kind] -Encoding UTF8}
    $script:cases+=@{name=$Name;eligible=$Eligible;detected=$Detected}
}
Case 'absent' @() $false $false
Case 'machine-older' @((Product '1' '1.0')) $true $false
Case 'machine-equal' @((Product '1' '2.0')) $false $true
Case 'machine-newer' @((Product '1' '3.0')) $false $true
Case 'system-older' @((Product '0' '1.0')) $true $false
Case 'system-equal' @((Product '0' '2.0')) $true $false
Case 'system-newer' @((Product '0' '3.0')) $false $false
Case 'system-wrong-architecture' @((Product '0' '1.0' 'arm64')) $false $false
Case 'interactive-user' @((Product '0' '1.0')) $false $false $false
Case 'no-upgrade-code' @((Product '0' '2.0')) $true $false $true ''
Case 'invalid-version' @((Product '0' 'unknown')) $false $false
$other=Product '1' '2.0';$other.id='{22222222-2222-2222-2222-222222222222}'
Case 'machine-current-with-broken-copy' @((Product '0' '1.0'),$other) $false $true
$other.version='1.0'
Case 'no-downgrade-of-newer-broken-copy' @((Product '0' '3.0'),$other) $false $false
$cases | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Scratch 'cases.json') -Encoding UTF8
