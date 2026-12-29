param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules/'+$builtin+'/'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
. (Join-Path $Workspace 'powershell/IntuneCulture.ps1')
. (Join-Path $Workspace 'runtime/Modules/IntuneWin32App/1.5.0/Public/Test-AccessToken.ps1')
. (Join-Path $Workspace 'runtime/Modules/IntuneWin32App/1.5.0/Private/Invoke-AzureStorageBlobUpload.ps1')
function Assert($Condition,$Message){if(-not $Condition){throw $Message}}
function Test-FactoryPublishedScripts($Build){}
function Connect-FactoryGraph($Credentials){
    Assert ([Threading.Thread]::CurrentThread.CurrentCulture.Name -eq '') 'Authentication must use invariant dates'
    $Global:AccessToken=[pscustomobject]@{AccessToken='fixture';ExpiresOn=[DateTimeOffset]::new(2100,9,13,14,0,0,[TimeSpan]::FromHours(2))}
}
function Get-IntuneWin32App {param($DisplayName,$ID);Assert (Test-AccessToken) 'Token unexpectedly expired';if($ID){return @{id=$ID;installExperience=@{runAsAccount='system'}}};@()}
function New-IntuneWin32AppDetectionRuleScript {param($ScriptFile,$EnforceSignatureCheck,$RunAs32Bit);@{}}
function New-IntuneWin32AppRequirementRule {param($Architecture,$MinimumSupportedWindowsRelease);@{}}
function Start-Sleep {param($Seconds)}
function Invoke-AzureStorageBlobUploadChunk {param($StorageUri,$ChunkID,$Bytes);$script:chunks++;Assert ($Bytes.Length -gt 0) 'Chunk is empty'}
function Invoke-AzureStorageBlobUploadFinalize {param($StorageUri,$ChunkID);$script:finalized++}
function Connect-MSIntuneGraph {param($TenantID,[switch]$Refresh);Assert $Refresh 'Expired token must refresh';$script:refreshes++;$Global:AccessToken.ExpiresOn=[DateTimeOffset]::UtcNow.AddHours(1)}
function Add-IntuneWin32App {
    param($FilePath)
    if($script:failUpload){throw 'Fixture upload failure'}
    if($script:expireToken){$Global:AccessToken.ExpiresOn=[DateTimeOffset]::UtcNow.AddMinutes(-5);Assert (-not(Test-AccessToken)) 'Expired token must not be accepted'}
    Invoke-AzureStorageBlobUpload -FilePath $FilePath -StorageUri 'https://fixture.invalid/blob' -Resource 'fixture'
    @{id='fixture-app'}
}
$original=[Threading.Thread]::CurrentThread.CurrentCulture
try {
    # Reproduce the vendor failure with the exact date shape reported on the server.
    [Threading.Thread]::CurrentThread.CurrentCulture=[Globalization.CultureInfo]::GetCultureInfo('de-AT')
    $Global:AccessToken=[pscustomobject]@{ExpiresOn=[DateTimeOffset]::new(2100,9,13,14,0,0,[TimeSpan]::FromHours(2))}
    $reproduced=$false;try{Test-AccessToken | Out-Null}catch{$reproduced=$_.Exception.Message -match 'Parse'}
    Assert $reproduced 'Expected unwrapped upstream locale failure'
    $file=Join-Path $Scratch 'fixture.intunewin';[IO.File]::WriteAllBytes($file,[byte[]](1,2,3,4))
    $build=@{packagePath=$file;packageSha256=(Get-FileHash $file).Hash;iconPath=$file;detectionPath=$file;codeSigning=@{enabled=$false};recipe=@{name='Fixture';publisher='Fixture';architecture='x64'};release=@{version='1.0';architecture='x64'};settings=@{};toolkitVersion='4.1.8';installCommand='Invoke-AppDeployToolkit.exe -DeploymentType Install -DeployMode Auto';uninstallCommand='Invoke-AppDeployToolkit.exe -DeploymentType Uninstall -DeployMode Silent'}
    $script:chunks=0;$script:finalized=0;$script:refreshes=0
    foreach($culture in @('de-AT','de-DE','en-GB','en-US','ar-SA')){
        [Threading.Thread]::CurrentThread.CurrentCulture=[Globalization.CultureInfo]::GetCultureInfo($culture)
        foreach($expired in @($false,$true)){
            $script:expireToken=$expired
            $token=Invoke-FactoryIntuneOperation { Get-FactoryToken @{} };Assert ($token.access_token -eq 'fixture') 'Token result lost'
            Assert ([Threading.Thread]::CurrentThread.CurrentCulture.Name -eq $culture) 'Token operation leaked culture'
            $result=Invoke-FactoryIntuneOperation { Publish-FactoryBuild @{build=$build;credentials=@{};publicationKey=[guid]::NewGuid().ToString()} }
            Assert ($result.appId -eq 'fixture-app') 'Upload did not complete'
            Assert ([Threading.Thread]::CurrentThread.CurrentCulture.Name -eq $culture) 'Publish operation leaked culture'
        }
    }
    Assert ($script:chunks -eq 10 -and $script:finalized -eq 10 -and $script:refreshes -eq 5) 'Chunk, commit or expired token refresh was bypassed'
    $script:failUpload=$true;$failed=$false
    try{Invoke-FactoryIntuneOperation { Publish-FactoryBuild @{build=$build;credentials=@{};publicationKey=[guid]::NewGuid().ToString()} } | Out-Null}catch{$failed=$_.Exception.Message -eq 'Fixture upload failure'}
    Assert $failed 'Upload errors must propagate'
    Assert ([Threading.Thread]::CurrentThread.CurrentCulture.Name -eq 'ar-SA') 'Failed upload leaked culture'
    function Connect-FactoryGraph($Credentials){throw 'Fixture authentication failure'}
    $failed=$false;try{Invoke-FactoryIntuneOperation { Get-FactoryToken @{} } | Out-Null}catch{$failed=$_.Exception.Message -eq 'Fixture authentication failure'}
    Assert $failed 'Authentication errors must propagate'
    Assert ([Threading.Thread]::CurrentThread.CurrentCulture.Name -eq 'ar-SA') 'Failed authentication leaked culture'
    'UPLOAD_CULTURE_CHECKS_PASSED'
} finally {[Threading.Thread]::CurrentThread.CurrentCulture=$original;Remove-Variable AccessToken -Scope Global -ErrorAction SilentlyContinue}
