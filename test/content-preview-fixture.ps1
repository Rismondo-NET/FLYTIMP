param([string]$Workspace,[string]$Scratch,[string]$MarkerId='',[ValidateSet('exe','zip')][string]$InstallerType='exe',[switch]$FullToolkit,[switch]$GitHubSource)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
$root=Join-Path $Scratch 'root';[void](New-Item -ItemType Directory -Path $root)
foreach($directory in @('powershell','catalog','tools')){Copy-Item -LiteralPath (Join-Path $Workspace $directory) -Destination $root -Recurse}
$public=Join-Path $root 'public';[void](New-Item -ItemType Directory -Path $public)
Copy-Item -LiteralPath (Join-Path $Workspace 'public/build-updater-policy.js') -Destination $public
. (Join-Path $root 'powershell/Factory.Core.ps1')
$runtime=Join-Path $root 'runtime';$template=Join-Path $runtime 'PSADT'
if($FullToolkit){Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT') -Destination $template -Recurse}
foreach($folder in @('Files','Assets','Config','SupportFiles','PSAppDeployToolkit')){[void](New-Item -ItemType Directory -Path (Join-Path $template $folder) -Force)}
Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Destination $template
Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Destination (Join-Path $template 'PSAppDeployToolkit')
[IO.File]::WriteAllText((Join-Path $template 'Invoke-AppDeployToolkit.exe'),'inert launcher')
$tool=Join-Path $runtime 'IntuneWinAppUtil.exe';[IO.File]::WriteAllText($tool,'inert tool')
@{intuneWinSha256=(Get-FileHash $tool).Hash} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runtime 'runtime-lock.json') -Encoding UTF8
$entry=(Get-Content -LiteralPath (Join-Path $Workspace 'catalog/registered-products.json') -Raw | ConvertFrom-Json)[0]
$script:fixtureInstaller=Join-Path $Scratch 'inert.exe'
Add-Type -TypeDefinition ('[assembly:System.Reflection.AssemblyProduct("'+$entry.binaryProductNames[0].Replace('"','\"')+'")] [assembly:System.Reflection.AssemblyCompany("'+$entry.binaryCompanyName.Replace('"','\"')+'")] [assembly:System.Reflection.AssemblyFileVersion("5.7.0.0")] public class InertContentFixture { public static void Main() {} }') -OutputAssembly $script:fixtureInstaller -OutputType ConsoleApplication
$bytes=[IO.File]::ReadAllBytes($script:fixtureInstaller);$offset=[BitConverter]::ToUInt32($bytes,60);[BitConverter]::GetBytes([uint16]0x8664).CopyTo($bytes,$offset+4);[IO.File]::WriteAllBytes($script:fixtureInstaller,$bytes)
function Receive-FactoryFile {param($Url,$Destination,$AllowedHosts,$MaxBytes,$Label) Copy-Item -LiteralPath $script:fixtureInstaller -Destination $Destination}
function Get-AuthenticodeSignature {param($LiteralPath) @{Status='Valid';SignerCertificate=@{Subject='CN=Microsoft Corporation'}}}
function Start-Process {param($FilePath,$ArgumentList,[switch]$Wait,[switch]$PassThru,$WindowStyle)
    if([IO.Path]::GetFileName($FilePath) -ne 'IntuneWinAppUtil.exe'){throw 'Fixture refuses executable launches'}
    $folder=$ArgumentList[[Array]::IndexOf($ArgumentList,'-o')+1].Trim('"');[IO.File]::WriteAllText((Join-Path $folder 'fixture.intunewin'),'encrypted package fixture');@{ExitCode=0}
}
$recipe=@{name=$entry.name;publisher=$entry.publisher;architecture='x64';source='manual';requireSignature=$false;signerPattern='*';installArgs='/S';uninstallArgs='/S';uninstallMode='installer';detectionMode='automatic';iconBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';allowedHosts=@('example.invalid')}
if($InstallerType -eq 'zip'){
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Add-Type -AssemblyName System.IO.Compression
    $archive=Join-Path $Scratch 'inert.zip'
    $zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
    try{[IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$script:fixtureInstaller,'media/inert.exe') | Out-Null}finally{$zip.Dispose()}
    $script:fixtureInstaller=$archive;$recipe.archiveInstaller='media/inert.exe'
}
$release=@{type=$InstallerType;version='5.7';architecture='x64';uri=('https://example.invalid/inert.'+$InstallerType);sha256=(Get-FileHash $script:fixtureInstaller).Hash}
$settings=@{companyName=$entry.publisher;logPath='C:\Logs';cachePath='C:\Cache';msiLogPath='C:\MSI';logMaxHistory=10;logMaxSize=10;compressLogs=$false;deployMode='Silent';codeSigning=@{enabled=$false}}
$buildJob=@{recipe=$recipe;release=$release;settings=$settings;markerId=$MarkerId;runtimeRoot=$runtime;outputRoot=(Join-Path $Scratch 'old')}
if($GitHubSource){
    $recipe.source='github'
    $staging=Join-Path $Scratch 'github-staging';New-Item -ItemType Directory -Path $staging | Out-Null
    $storageName='0.'+$InstallerType;Copy-Item -LiteralPath $script:fixtureInstaller -Destination (Join-Path $staging $storageName)
    $buildJob.customSource=@{root=$staging;mode='installer';primaryPath=('Installer.'+$InstallerType);files=@(@{path=('Installer.'+$InstallerType);storageName=$storageName;size=(Get-Item -LiteralPath $script:fixtureInstaller).Length;sha256=$release.sha256});transforms=@();fingerprint=$release.sha256}
}
$build=New-FactoryBuild $buildJob
$build.recipe=$recipe;$build.release=$release;$build.settings=$settings
@{root=$root;build=$build} | ConvertTo-Json -Depth 40 | Set-Content -LiteralPath (Join-Path $Scratch 'preview.json') -Encoding UTF8
