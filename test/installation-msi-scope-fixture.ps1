param([string]$Workspace)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$cases=Get-Content (Join-Path $Workspace 'test/msi-scope-cases.json') -Raw | ConvertFrom-Json
foreach($case in $cases){
    $result=Resolve-FactoryMsiScope $case.msi $case.arguments ([bool]$case.transforms) ([bool]$case.customScript)
    if($result.scope -cne $case.status -or ($case.reason -and $case.reason -cne $result.reason)){throw ($case.name+': '+($result | ConvertTo-Json -Depth 10 -Compress))}
}
'MSI_SHARED_CASES_PASSED'
