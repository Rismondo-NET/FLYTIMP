param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
foreach($pair in @(@('34.0.3.20260826','34.0.3'),@('34.0.3.0','34.0.3'),@('34.0.3.20260826','34.0.3.20260826'),@('1.2.0','1.2'))){
    if((Get-FactoryMsiDetectionVersion $pair[0] $pair[1]) -ne $pair[1]){throw 'Valid MSI version correspondence was rejected'}
}
foreach($pair in @(@('34.0.2.20260826','34.0.3'),@('35.0.3.20260826','34.0.3'),@('34.1.3.20260826','34.0.3'),@('34.0.3.20260826','34.0.3.1'),@('34.0.3','34.0.3.1'),@('34.0.0.20260826','34.0'))){
    $failed=$false;try{Get-FactoryMsiDetectionVersion $pair[0] $pair[1] | Out-Null}catch{$failed=$true};if(-not $failed){throw 'A different or ambiguous MSI release was accepted'}
}
$msi=@{ProductVersion='34.0.3.20260826';DetectionVersion=(Get-FactoryMsiDetectionVersion '34.0.3.20260826' '34.0.3')}
# Return controlled version observations; generated rule execution is checked in separate processes.
function Get-FactoryVersionQuery($Recipe,$Msi){'$versions = @('+(@($Recipe.observed | ForEach-Object {Quote-PS $_}) -join ',')+')'}
$cases=@(@(),@('34.0.2.20260801'),@('34.0.3'),@('34.0.3.20260826'),@('34.0.4'))
$i=0
foreach($observed in $cases){
    $rules=New-FactoryDetectionRules @{observed=$observed} @{version='34.0.3'} $msi
    Set-Content (Join-Path $Scratch ("detect-$i.ps1")) $rules.detection -Encoding UTF8
    Set-Content (Join-Path $Scratch ("require-$i.ps1")) $rules.requirement -Encoding UTF8
    $i++
}
Write-Output 'MSI_VERSION_CHECKS_PASSED'
