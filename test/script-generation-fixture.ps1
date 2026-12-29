param([string]$Workspace,[string]$Scratch,[string]$CoreRoot=$Workspace,[string]$EvidenceOutput)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $CoreRoot 'powershell/Factory.Core.ps1')
. (Join-Path $PSScriptRoot 'build-storage-fixture.ps1') -OutputRoot $Scratch
. (Join-Path $PSScriptRoot 'generated-script-assertions.ps1')
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
$scratchRoot=[IO.Path]::GetFullPath($Scratch).TrimEnd('\');$tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
if(-not $scratchRoot.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $scratchRoot -Leaf) -notlike 'factory-script-generation-*'){throw 'Expected a dedicated fixture scratch folder under TEMP'}
try{
    $runtime=Join-Path $Scratch 'runtime';$template=Join-Path $runtime 'PSADT'
    foreach($folder in @('Files','Assets','Config','SupportFiles','PSAppDeployToolkit')){[void](New-Item -ItemType Directory -Path (Join-Path $template $folder) -Force)}
    Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Destination $template
    Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Destination (Join-Path $template 'PSAppDeployToolkit')
    [IO.File]::WriteAllText((Join-Path $template 'Invoke-AppDeployToolkit.exe'),'inert template launcher')
    $tool=Join-Path $runtime 'IntuneWinAppUtil.exe';[IO.File]::WriteAllText($tool,'inert content tool')
    @{intuneWinSha256=(Get-FileHash $tool).Hash} | ConvertTo-Json | Set-Content (Join-Path $runtime 'runtime-lock.json') -Encoding UTF8
    function Receive-FactoryFile {param($Url,$Destination,$AllowedHosts,$MaxBytes,$Label) [IO.File]::WriteAllText($Destination,'inert installer')}
    function Get-AuthenticodeSignature {param($LiteralPath) @{Status='Valid';SignerCertificate=@{Subject='CN=Microsoft Corporation, O=Fixture Vendor'}}}
    function Get-FactoryArchitectureEvidence {param($Recipe,$Release,$Path) @{requested=$Recipe.architecture;observed=$Recipe.architecture}}
    function Start-Process {param($FilePath,$ArgumentList,[switch]$Wait,[switch]$PassThru,$WindowStyle)
        if([IO.Path]::GetFileName($FilePath) -ne 'IntuneWinAppUtil.exe'){throw 'Fixture refuses executable launches'}
        $folder=$ArgumentList[[Array]::IndexOf($ArgumentList,'-o')+1].Trim('"');[IO.File]::WriteAllText((Join-Path $folder 'fixture.intunewin'),'inert package');@{ExitCode=0}
    }
    $payload=Join-Path $Scratch 'payload';[IO.File]::WriteAllText($payload,'inert installer');$sha256=(Get-FileHash $payload).Hash
    $values=@('Ordinary Vendor');foreach($quote in @(0x2018,0x2019,0x201A,0x201B)){$values+=('Contoso'+[char]$quote+'; Write-Output INJECTED; '+[char]$quote+'$(Write-Output EXPANDED)`;tail')};$values+=('O'+[char]0x2019+'Brien IT')
    $expected=@{};$index=0
    foreach($value in $values){
        $recipe=@{name=$value;publisher=$value;architecture='x64';source='manual';requireSignature=$false;signerPattern='*';installArgs=$value;uninstallArgs=$value;uninstallMode='installer';detectionMode='automatic';iconBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='}
        $release=@{type='exe';version='1.2';uri='https://example.invalid/inert.exe';sha256=$sha256;appsAndFeaturesEntries=@(@{DisplayName=$value;Publisher=$value})}
        $settings=@{companyName=$value;logPath=('C:\Logs\'+$value);cachePath=('C:\Cache\'+$value);msiLogPath=('C:\MSI\'+$value);logMaxHistory=10;logMaxSize=10;compressLogs=$false;deployMode='Silent';codeSigning=@{enabled=$false}}
        $result=New-FactoryBuild @{recipe=$recipe;release=$release;settings=$settings;runtimeRoot=$runtime;outputRoot=(Join-Path $Scratch ('build-'+$index))}
        $files=@{deployment=(Join-Path $result.sourcePath 'Invoke-AppDeployToolkit.ps1');detection=$result.detectionPath;requirement=$result.requirementPath;config=(Join-Path $result.sourcePath 'Config/config.psd1')}
        $asts=@{};foreach($kind in $files.Keys){$text=Get-Content -LiteralPath $files[$kind] -Raw -Encoding UTF8;if($index -eq 0){$expected[$kind]=$text};$asts[$kind]=Assert-FixtureCommandShape $text $expected[$kind]}
        $session=@($asts.deployment.FindAll({param($node) $node -is [Management.Automation.Language.HashtableAst] -and @($node.KeyValuePairs | Where-Object {$_.Item1.Value -eq 'AppName'}).Count -eq 1},$true))[0]
        foreach($field in @('AppName','AppVendor')){$entry=@($session.KeyValuePairs | Where-Object {$_.Item1.Value -eq $field})[0];Assert ((& ([scriptblock]::Create($entry.Item2.Extent.Text))) -ceq $value) ('Round-trip failed: '+$field)}
        $commands=@($asts.deployment.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Start-FactoryLoggedProcess'},$true));Assert ($commands.Count -eq 2) 'Expected install and uninstall commands'
        function Start-FactoryLoggedProcess {param($Engine,$Action,$FilePath,$ArgumentList) Assert ($ArgumentList -ceq $value) ('Round-trip failed: '+$Action)}
        $adtSession=@{DirFiles='C:\Inert'};foreach($command in $commands){& ([scriptblock]::Create($command.Extent.Text))}
        foreach($kind in @('detection','requirement')){$identities=Get-FixtureAssignmentValue $asts[$kind] 'identities';Assert ($identities.Count -eq 2) 'Source identities lost';foreach($identity in $identities){Assert ($identity.name -ceq $value -and $identity.publisher -ceq $value) ('Round-trip failed: '+$kind)}}
        $config=Import-PowerShellDataFile -LiteralPath $files.config;Assert ($config.Toolkit.CompanyName -ceq $value -and $config.Toolkit.LogPath -ceq $settings.logPath -and $config.Toolkit.CachePath -ceq $settings.cachePath -and $config.MSI.LogPath -ceq $settings.msiLogPath) 'Config values changed'
        $quoted=Quote-PS $value;Assert ((& ([scriptblock]::Create($quoted))) -ceq $value) 'Scalar round-trip failed';$index++
        if($EvidenceOutput){$files.loggingHelper=Join-Path $result.sourcePath 'SupportFiles/FactoryScripts/InstallerLogging.ps1';$evidence=@{};foreach($kind in $files.Keys){$evidence[$kind]=[Convert]::ToBase64String([IO.File]::ReadAllBytes($files[$kind]))};$evidence | ConvertTo-Json | Set-Content -LiteralPath $EvidenceOutput -Encoding UTF8;return}
    }
    $templatePath=Join-Path $template 'Invoke-AppDeployToolkit.ps1';$original=Get-Content -LiteralPath $templatePath -Raw
    foreach($phase in @('Installation','Uninstallation')){
        [IO.File]::WriteAllText($templatePath,$original.Replace(('## <Perform '+$phase+' tasks here>'),''))
        $message='';try{New-FactoryBuild @{recipe=$recipe;release=$release;settings=$settings;runtimeRoot=$runtime;outputRoot=(Join-Path $Scratch ('missing-'+$phase))} | Out-Null}catch{$message=$_.Exception.Message}
        Assert ($message -like '*template placeholder missing*') ('Build accepted missing '+$phase+' marker: '+$message)
    }
    [IO.File]::WriteAllText($templatePath,$original)
    $customRecipe=[pscustomobject]$recipe;$customRecipe | Add-Member installScript "Write-Output 'custom install'";$customRecipe | Add-Member uninstallScript "Write-Output 'custom uninstall'"
    $customResult=New-FactoryBuild @{recipe=$customRecipe;release=$release;settings=$settings;runtimeRoot=$runtime;outputRoot=(Join-Path $Scratch 'custom-markers')}
    Assert (Test-Path -LiteralPath $customResult.detectionPath) 'Custom scripts could not consume install/uninstall markers'
    Write-Output 'SCRIPT_GENERATION_CHECKS_PASSED'
}finally{if(Test-Path -LiteralPath $scratchRoot){Remove-Item -LiteralPath $scratchRoot -Recurse -Force}}
