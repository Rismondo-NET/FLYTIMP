param($Workspace,$Scratch,$DraftPath)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
foreach($module in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules/'+$module)) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $PSScriptRoot 'build-storage-fixture.ps1') -OutputRoot $Scratch
$fixture=Get-Content -LiteralPath $DraftPath -Raw | ConvertFrom-Json
$runtime=Join-Path $Scratch 'runtime';$template=Join-Path $runtime 'PSADT'
foreach($folder in @('Files','Assets','Config','SupportFiles','PSAppDeployToolkit')){New-Item -ItemType Directory -Path (Join-Path $template $folder) -Force|Out-Null}
Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Destination $template
Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Destination (Join-Path $template 'PSAppDeployToolkit')
[IO.File]::WriteAllText((Join-Path $template 'Invoke-AppDeployToolkit.exe'),'inert launcher')
$tool=Join-Path $runtime 'IntuneWinAppUtil.exe';[IO.File]::WriteAllText($tool,'inert content tool')
@{intuneWinSha256=(Get-FileHash $tool).Hash}|ConvertTo-Json|Set-Content (Join-Path $runtime 'runtime-lock.json') -Encoding UTF8
function Receive-FactoryFile {param($Url,$Destination,$AllowedHosts,$MaxBytes,$Label) [IO.File]::WriteAllText($Destination,'inert installer')}
function Get-AuthenticodeSignature {param($LiteralPath) $publisher=if((Split-Path $LiteralPath -Leaf) -eq 'IntuneWinAppUtil.exe'){'Microsoft Corporation'}else{$fixture.publisher};@{Status='Valid';SignerCertificate=@{Subject=('CN='+$publisher+', O='+$publisher+', C=US');Issuer='CN=Fixture CA'}}}
function Get-FactoryArchitectureEvidence {param($Recipe,$Release,$Path) @{requested=$Recipe.architecture;observed=$Recipe.architecture}}
function Start-Process {param($FilePath,$ArgumentList,[switch]$Wait,[switch]$PassThru,$WindowStyle)
    if((Split-Path $FilePath -Leaf) -ne 'IntuneWinAppUtil.exe'){throw 'Fixture refuses installer execution'}
    $folder=$ArgumentList[[Array]::IndexOf($ArgumentList,'-o')+1].Trim('"');[IO.File]::WriteAllText((Join-Path $folder 'fixture.intunewin'),'inert package');@{ExitCode=0}
}
$release=@{type='exe';version='1.2.3';uri='https://example.invalid/inert.exe';installArgs='/quiet';appsAndFeaturesEntries=@(@{DisplayName=$fixture.draft.name;Publisher=$fixture.draft.publisher})}
$result=New-FactoryBuild @{recipe=$fixture.draft;release=$release;settings=$fixture.settings;runtimeRoot=$runtime;outputRoot=(Join-Path $Scratch 'build')}
Write-Output ('BUILD_RESULT:'+($result|ConvertTo-Json -Depth 20 -Compress))
