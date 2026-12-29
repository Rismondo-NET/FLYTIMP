$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=New-Object Text.UTF8Encoding $false
[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false
$inputData=[Console]::In.ReadToEnd() | ConvertFrom-Json
. (Join-Path $inputData.root 'powershell/Factory.Core.ps1')
$recipe=[pscustomobject]@{name='Synthetic normalization app';publisher='Synthetic publisher';architecture='x64';installContext='system';detectionMode='custom';detectionScript=[string]$inputData.script;updateResilience='off'}
$release=[pscustomobject]@{version='1.2.3';architecture='x64';type='exe'}
$rules=New-FactoryDetectionRules $recipe $release $null $null
[void](New-Item -ItemType Directory -Path $inputData.output -Force)
$rules.detection | Set-Content -LiteralPath (Join-Path $inputData.output 'Detect.ps1') -Encoding UTF8
$rules.requirement | Set-Content -LiteralPath (Join-Path $inputData.output 'Require.ps1') -Encoding UTF8
