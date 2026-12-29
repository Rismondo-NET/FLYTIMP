param([string]$Workspace,[string]$Apps)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$env:PSModulePath=(Join-Path $Workspace 'runtime\Modules')+';'+$env:PSModulePath
$env:EVERGREEN_APPS_PATH=$Apps
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
$recipe=[pscustomobject]@{source='evergreen';architecture='x64';filters=[pscustomobject]@{}}
$results=[ordered]@{}
foreach($name in 'FixtureClean','FixtureDate','FixtureFetchPartial','FixtureFetchEmpty','FixtureNothing','FixtureFiltered','FixtureUnknown'){
    $entry=[ordered]@{}
    $recipe | Add-Member -NotePropertyName evergreenName -NotePropertyValue $name -Force
    try{$entry.release=(Get-FactoryRelease $recipe).uri}catch{$entry.release=@{message=$_.Exception.Message;type=$_.Exception.GetType().Name;code=$_.Exception.Data['FactoryCode'];count=$_.Exception.Data['FactoryCandidateCount']}}
    try{$entry.variants=@((Get-FactoryVariants $name).items).Count}catch{$entry.variants=@{message=$_.Exception.Message;type=$_.Exception.GetType().Name}}
    $results[$name]=$entry
}
$results | ConvertTo-Json -Depth 6 -Compress
