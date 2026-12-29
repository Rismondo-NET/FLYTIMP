param([Parameter(Mandatory=$true)][string]$PayloadPath)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
$root=Split-Path $PSScriptRoot -Parent
. (Join-Path $root 'powershell\Factory.Core.ps1')
$payload=Get-Content -LiteralPath $PayloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
if($payload.testLocalArchive){
    # Stage a ZIP from the inert upload, exercising production ZIP extraction without network I/O.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Add-Type -AssemblyName System.IO.Compression
    $entry=$payload.customSource.files | Where-Object {$_.path -ceq $payload.customSource.primaryPath} | Select-Object -First 1
    $archivePath=$PayloadPath+'.zip'
    $archive=[IO.Compression.ZipFile]::Open($archivePath,[IO.Compression.ZipArchiveMode]::Create)
    try{[void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,(Join-Path $payload.customSource.root $entry.storageName),$payload.recipe.archiveInstaller)}finally{$archive.Dispose()}
    $payload.customSource=$null
    $payload.release.sha256=(Get-FileHash -LiteralPath $archivePath).Hash
    function Receive-FactoryFile {param([string]$Url,[string]$Destination,[string[]]$AllowedHosts,[long]$MaxBytes,[string]$Label='Installer')
        if($Label -ne 'Installer' -or $Url -cne $payload.release.uri){throw 'Fixture only serves its local installer archive'}
        Copy-Item -LiteralPath $archivePath -Destination $Destination
    }
}
if($payload.testUiHelper){. ([string]$payload.testUiHelper);[Console]::Out.WriteLine('FIXTURE_UI_HELPER_LOADED')}
. (Join-Path $PSScriptRoot 'build-storage-fixture.ps1') -OutputRoot $payload.outputRoot -FreeBytes $(if($null -ne $payload.testFreeBytes){[long]$payload.testFreeBytes}else{64GB})
$originalSigning=${function:Set-FactoryCodeSignatures}
function Set-FactoryCodeSignatures {param($Profile,[string]$Source,[string[]]$AdditionalFiles)
    foreach($file in $payload.customSource.files | Where-Object {$_.path -match '\.(ps1|psm1|psd1)$'}){
        $expected=Join-Path (Join-Path $Source 'Files') $file.path.Replace('/','\')
        if($expected -notin $AdditionalFiles){throw 'Uploaded custom scripts were omitted from code signing inputs'}
    }
    if($payload.recipe.updateResilience -ne 'off' -and $payload.markerId){
        foreach($name in @('UpdateResilience.ps1','FactoryDetect.ps1')){
            if(-not (Test-Path -LiteralPath (Join-Path $Source ('SupportFiles\FactoryScripts\'+$name)))){throw ('Resilience support file missing before signing: '+$name)}
        }
        if((Get-FileHash -LiteralPath (Join-Path $Source 'SupportFiles\FactoryScripts\FactoryDetect.ps1')).Hash -ne (Get-FileHash -LiteralPath (Join-Path (Split-Path $Source -Parent) 'Detect.ps1')).Hash){throw 'Verification logic differs from generated detection before signing'}
    }
    & $originalSigning $Profile $Source $AdditionalFiles
}
# Only fixture capacity, content-preparation process and external trust/metadata inspection are replaced.
# Real source validation/copy, template customization, config, detection and evidence run.
function Get-AuthenticodeSignature {param([string]$LiteralPath)
    @{Status='Valid';SignerCertificate=@{Subject=$(if([IO.Path]::GetFileName($LiteralPath) -eq 'IntuneWinAppUtil.exe'){'CN=Microsoft Corporation, O=Microsoft Corporation'}else{'CN=Fixture Vendor, O=Fixture Vendor'});Issuer='CN=Fixture Issuer'}}
}
function Read-FactoryMsi {param([string]$Path)
    $msi=@{ProductCode='{CA711C9E-1FCA-4EF4-964A-989C9080E309}';ProductVersion='1.0';ProductName='Fixture MSI';IsWrapper=$false}
    if($payload.testMsi){foreach($property in $payload.testMsi.PSObject.Properties){$msi[$property.Name]=$property.Value}}
    $msi
}
# The default uses the real static reader (text fixtures return unknown). Tests can also
# simulate the structural outcome independently of the generator's metadata seam.
if($payload.testMsiEligibility){function Get-FactoryMsiPerUserEligibility {param([string]$Path,[string[]]$Transforms=@()) $payload.testMsiEligibility}}
function Get-FactoryMsiArchitecture {param([string]$Path) $payload.recipe.architecture}
# Patch metadata comes from the payload by file name; reading real patches is covered by the patch fixture.
if($payload.testPatches){function Read-FactoryPatch {param([string]$Path) ConvertFrom-FactoryPatchXml ([string]$payload.testPatches.([IO.Path]::GetFileName($Path)))}}
function Start-Process {param([string]$FilePath,[string[]]$ArgumentList,[switch]$Wait,[switch]$PassThru,[string]$WindowStyle)
    if([IO.Path]::GetFileName($FilePath) -ne 'IntuneWinAppUtil.exe'){throw 'Fixture refuses all real executable launches'}
    $index=[Array]::IndexOf($ArgumentList,'-o')
    if($index -lt 0){throw 'Content preparation output argument missing'}
    $directory=$ArgumentList[$index+1].Trim('"')
    [IO.File]::WriteAllText((Join-Path $directory 'Invoke-AppDeployToolkit.intunewin'),'Isolated simulated package bytes; no installer executed')
    if($payload.testSourceMutation){
        $source=$ArgumentList[[Array]::IndexOf($ArgumentList,'-c')+1].Trim('"')
        if($payload.testSourceMutation -eq 'add'){[IO.File]::WriteAllText((Join-Path $source 'changed.txt'),'Added while packing')}
        else{[IO.File]::AppendAllText((Join-Path $source 'Invoke-AppDeployToolkit.ps1'),'# Changed while packing')}
    }
    [pscustomobject]@{ExitCode=0}
}
# An icon host that keeps refusing the download. The installer's own icon is the fallback; the MSI
# reader is replaced like the other external inspections, and can report that there is no icon.
if($payload.testIconRefused){
    function Receive-FactoryFile {param([string]$Url,[string]$Destination,[string[]]$AllowedHosts,[long]$MaxBytes,[string]$Label='Installer')
        if($Label -ne 'Icon'){throw 'Only the icon is downloaded in this fixture'}
        throw (Get-FactoryDownloadFailure 'Icon' 429 ([uri]$Url).DnsSafeHost 3)
    }
    function Export-FactoryInstallerIcon {param([string]$Installer,[string]$Type,[string]$Destination)
        if($payload.testIconRefused -eq 'no-installer-icon'){throw 'MSI contains no embedded icon. Upload a PNG in the recipe.'}
        [IO.File]::WriteAllBytes($Destination,[Convert]::FromBase64String($payload.testInstallerIcon))
    }
}
try{$result=New-FactoryBuild $payload}catch{
    [Console]::Out.WriteLine('CUSTOM_BUILD_FAILURE:'+(@{error=$_.Exception.Message;code=$_.Exception.Data['FactoryCode']} | ConvertTo-Json -Compress));throw
}
# Parse every generated script and support helper with Windows PowerShell 5.1.
$generated=@($result.detectionPath,$result.requirementPath,(Join-Path $result.sourcePath 'Invoke-AppDeployToolkit.ps1'),(Join-Path $result.sourcePath 'Config\config.psd1'))+@(Get-ChildItem -LiteralPath (Join-Path $result.sourcePath 'SupportFiles') -Recurse -Filter '*.ps1' | ForEach-Object {$_.FullName})
foreach($path in $generated){$tokens=$null;$parseErrors=$null;[void][Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$parseErrors);if($parseErrors.Count){throw ($path+': '+($parseErrors.Message -join '; '))}}
$config=Import-PowerShellDataFile -LiteralPath (Join-Path $result.sourcePath 'Config\config.psd1')
[Console]::Out.WriteLine('CUSTOM_BUILD_CONFIG:'+($config | ConvertTo-Json -Depth 15 -Compress))
if($payload.recipe.runningApp.enabled -and ($config.UI.LanguageOverride -ne 'de' -or $config.UI.DeferExitCode -ne 1602 -or $config.UI.DefaultExitCode -ne 1602)){throw 'Running application UI settings are missing or nested in the wrong config section'}
if($result.msi -and -not $result.msi.IsWrapper){
    $adtSession=@{DirFiles=(Join-Path $result.sourcePath 'Files')}
    # Model PSADT's separate file/product parameter sets so GUIDs cannot masquerade as paths.
    function Start-ADTMsiProcess {
        [CmdletBinding(DefaultParameterSetName='FilePath')]
        param(
            [ValidateSet('Install','Uninstall')][string]$Action,
            [Parameter(Mandatory=$true,ParameterSetName='FilePath')][ValidatePattern('\.(msi|msp)$')][string]$FilePath,
            [Parameter(Mandatory=$true,ParameterSetName='ProductCode')][guid]$ProductCode,
            [string[]]$Transforms,[string[]]$Patches,$AdditionalArgumentList
        )
        if($Action -eq 'Uninstall'){
            $installedCode=if($result.msi.PatchedProductCode){$result.msi.PatchedProductCode}else{$result.msi.ProductCode}
            if($PSCmdlet.ParameterSetName -ne 'ProductCode' -or $ProductCode -ne [guid]$installedCode){throw 'MSI uninstall must target the installed product code'}
            $script:uninstallCaptured=$true
        }
        foreach($transform in $Transforms){if(-not [IO.Path]::IsPathRooted($transform) -or -not (Test-Path -LiteralPath $transform -PathType Leaf)){throw 'MSI transform command does not resolve an existing absolute endpoint path'}}
        foreach($patch in $Patches){if(-not [IO.Path]::IsPathRooted($patch) -or -not (Test-Path -LiteralPath $patch -PathType Leaf) -or $patch -notmatch '\.msp$'){throw 'MSI patch command does not resolve an existing absolute endpoint path'}}
        if($Action -eq 'Install'){
            $reviewed=Resolve-FactoryMsiTransformPaths $adtSession.DirFiles @($payload.customSource.transforms) ([string]$result.msiArguments)
            $expectedTransforms=if($reviewed.status -eq 'accepted'){@($reviewed.paths | ForEach-Object {$_.Substring($adtSession.DirFiles.Length+1)})}else{@($payload.customSource.transforms)}
            foreach($item in @(@{actual=@($Transforms);expected=@($expectedTransforms)},@{actual=@($Patches);expected=@($payload.customSource.patches)})){
                $expected=@($item.expected | Where-Object {$_} | ForEach-Object {Join-Path $adtSession.DirFiles $_.Replace('/','\')})
                if(($item.actual -join '|') -cne ($expected -join '|')){throw 'Generated MSI command changed the reviewed transform or patch paths'}
            }
        }
    }
    $script:uninstallCaptured=$false
    foreach($action in @('Install','Uninstall')){
        if($payload.recipe.($action.ToLowerInvariant()+'Script')){continue}
        # User MSI removal is exercised by the scoped-uninstall fixture, not the machine MSI capture.
        if($action -eq 'Uninstall' -and $payload.recipe.installContext -eq 'user'){continue}
        $lines=@(Get-Content -LiteralPath (Join-Path $result.sourcePath 'Invoke-AppDeployToolkit.ps1') | Where-Object {$_ -match ('^\s+Start-ADTMsiProcess -Action '+$action+' ')})
        if($lines.Count -ne 1){throw ('Expected one generated MSI '+$action+' command')}
        # Invoke only generated commands under the inert capture function, never an installer.
        & ([scriptblock]::Create($lines[0]))
    }
    if($payload.recipe.installContext -ne 'user' -and -not $payload.recipe.uninstallScript -and -not $script:uninstallCaptured){throw 'Generated MSI uninstall was not exercised'}
}
if($result.patchOnly){
    $adtSession=@{DirFiles=(Join-Path $result.sourcePath 'Files')}
    function Start-ADTMspProcess {param([ValidatePattern('\.msp$')][string]$FilePath,$AdditionalArgumentList)
        if(-not [IO.Path]::IsPathRooted($FilePath) -or -not (Test-Path -LiteralPath $FilePath -PathType Leaf)){throw 'Patch command does not resolve the packaged patch'}
        $script:patchApplied=$true
    }
    function Start-ADTMsiProcess {[CmdletBinding()]param([ValidateSet('Uninstall')][string]$Action,[Parameter(Mandatory=$true)][guid]$ProductCode)
        if($ProductCode.ToString('B').ToUpperInvariant() -notin @($result.patch.targets | ForEach-Object {$_.updatedProductCode})){throw 'Removal does not target the resulting patched product'}
        $script:removed++
    }
    $script:patchApplied=$false;$script:removed=0
    $generated=Get-Content -LiteralPath (Join-Path $result.sourcePath 'Invoke-AppDeployToolkit.ps1')
    $install=@($generated | Where-Object {$_ -match '^\s+Start-ADTMspProcess '});$removal=@($generated | Where-Object {$_ -match '-Action Uninstall -ProductCode \$factoryProduct'})
    if($install.Count -ne 1 -or $removal.Count -ne 1){throw 'Expected one generated patch command and one removal command'}
    # Invoke only generated commands under the inert capture functions, never an installer.
    & ([scriptblock]::Create($install[0]));& ([scriptblock]::Create($removal[0].Trim()))
    if(-not $script:patchApplied -or $script:removed -lt 1){throw 'Generated patch commands were not exercised'}
}
[Console]::Out.WriteLine('CUSTOM_BUILD_RESULT:'+($result|ConvertTo-Json -Depth 20 -Compress))
