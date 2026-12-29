param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules/'+$builtin+'/'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
. (Join-Path $Workspace 'powershell/PackageUpdate.ps1')
Import-Module (Join-Path $Workspace 'runtime/Modules/IntuneWin32App/1.5.0/IntuneWin32App.psd1') -Force
function Test-FactoryPublishedScripts($build){}
function Connect-FactoryGraph($credentials){}
function Assert($condition,$message){if(-not $condition){throw $message}}
$package=Join-Path $Scratch 'package.intunewin'
[IO.File]::WriteAllBytes($package,[byte[]](1,2,3))
$script=Join-Path $Scratch 'script.ps1';Set-Content -LiteralPath $script -Value 'Write-Output true' -Encoding UTF8
$icon=Join-Path $Scratch 'icon.png';[IO.File]::WriteAllBytes($icon,[byte[]](4,5,6))
$build=@{packagePath=$package;packageSha256=(Get-FileHash $package).Hash;detectionPath=$script;requirementPath=$script;iconPath=$icon;installCommand='toolkit.exe -DeploymentType Install';uninstallCommand='toolkit.exe -DeploymentType Uninstall';recipe=@{architecture='x64';runningApp=@{enabled=$true}};release=@{architecture='neutral'};settings=@{minimumWindowsRelease='W11_22H2'};codeSigning=@{enabled=$false};updatesSupported=$true;architectureEvidence=@{applicationArchitecture='x64'}}
foreach($context in @('system','user')){
$build.installationPlan=@{context=$context}
foreach($update in @($true,$false)){
    $patch=New-FactoryPackageUpdatePatch @{build=$build;updatesOnly=$update}
    Assert ($patch.allowedArchitectures -eq 'x64') 'Architecture did not use packaged target'
    Assert ($patch.detectionRules.Count -eq 1) 'Detection script missing'
    Assert ($patch.detectionRules[0].scriptContent -ceq [Convert]::ToBase64String([IO.File]::ReadAllBytes($script))) 'Content replacement changed the verified detection script bytes'
    Assert ($patch.ContainsKey('requirementRules') -eq $update) 'Installation refresh must preserve custom requirements in Intune'
    if($update){Assert ($patch.requirementRules.Count -eq 1) 'Update-only refresh must provide its applicability rule'}
    if($update){Assert ($patch.requirementRules[0].runAsAccount -ceq $context) 'Replacement requirement context differs from the plan'}
    Assert (-not $patch.ContainsKey('assignments')) 'Patch must never contain assignments'
    Assert (-not $patch.ContainsKey('displayName')) 'Patch must preserve display name'
    Assert ($patch.installCommandLine.EndsWith(' -FactoryDeploymentPurpose Update') -eq $update) 'Wrong running app purpose'
}
}
$build.Remove('installationPlan')
$module=Get-Module IntuneWin32App
# Exercise the staging implementation with a fake service inside the actual module scope.
& $module {
    $script:testWrites=New-Object 'System.Collections.Generic.List[string]'
    $script:testState='azureStorageUriRequestSuccess'
    # Files per content version; a hidden file exists in Intune but is not listed yet.
    $script:testFiles=@{};$script:testHidden=@{}
    function script:Get-IntuneWin32AppMetaData($FilePath){@{ApplicationInfo=@{FileName='payload.intunewin';SetupFile='toolkit.exe';UnencryptedContentSize='3';EncryptionInfo=@{EncryptionKey='a';MacKey='b';InitializationVector='c';Mac='d';FileDigest='e';FileDigestAlgorithm='SHA256'}}}}
    function script:Expand-IntuneWin32AppCompressedFile($FilePath,$FileName,$FolderName){$p=Join-Path (Split-Path $FilePath -Parent) $FolderName;New-Item $p -ItemType Directory -Force|Out-Null;$f=Join-Path $p $FileName;[IO.File]::WriteAllBytes($f,[byte[]](1,2,3));return $f}
    function script:Invoke-AzureStorageBlobUpload($StorageUri,$FilePath,$Resource){$script:testWrites.Add('blob')}
    function script:Invoke-MSGraphOperation([switch]$Get,[switch]$Post,[string]$APIVersion,[string]$Resource,[string]$Body){
        if($Post){
            $script:testWrites.Add($Resource)
            if($Resource.EndsWith('/contentVersions')){return @{id='2'}}
            if($Resource.EndsWith('/files')){
                if(-not $script:testFiles.ContainsKey($Resource)){$script:testFiles[$Resource]=New-Object System.Collections.ArrayList}
                $id='file'+$script:testFiles[$Resource].Count
                [void]$script:testFiles[$Resource].Add($id)
                if($script:revealOn -eq 'post'){$script:testHidden.Clear()}
                if($script:loseFilePost){$script:loseFilePost=$false;$script:testHidden[$Resource+'/'+$id]=$true;throw 'Simulated lost file response'}
                return @{id=$id}
            }
            if($Resource.EndsWith('/commit')){$script:testState='commitFileSuccess';if($script:revealOn -eq 'commit'){$script:testHidden.Clear()};return @{}}
            throw 'Unexpected Graph write'
        }
        if($Resource.EndsWith('/files')){
            $ids=@();if($script:testFiles.ContainsKey($Resource)){$ids=@($script:testFiles[$Resource]|Where-Object {-not $script:testHidden.ContainsKey($Resource+'/'+$_)})}
            return @{value=@($ids|ForEach-Object {@{id=$_}})}
        }
        if($Resource -match '/files/([^/]+)$'){return @{id=$matches[1];uploadState=$script:testState;azureStorageUri='https://example.invalid/blob';azureStorageUriExpirationDateTime=[DateTimeOffset]::UtcNow.AddHours(1).ToString('o')}}
        throw 'Unexpected Graph read'
    }
}
$job=@{build=$build;appId=[guid]::NewGuid().ToString();operationId=[guid]::NewGuid().ToString();updatesOnly=$true;credentials=@{}}
$result=Stage-FactoryPackageUpdate $job
Assert ($result.contentVersion -eq '2') 'Missing staged content version'
Assert ($result.patch.setupFilePath -eq 'toolkit.exe') 'Wrong setup file'
Assert ($result.patch.committedContentVersion -eq '2') 'Activation patch has no content'
$count=& $module {$script:testWrites.Count}
$again=Stage-FactoryPackageUpdate $job
Assert ((& $module {$script:testWrites.Count}) -eq $count) 'Retry uploaded committed content again'
Assert ($again.contentVersion -eq '2') 'Retry changed content version'
Assert ((& $module {@($script:testWrites|Where-Object {$_ -notmatch '/contentVersions|^blob$'}).Count}) -eq 0) 'Staging activated an app or changed assignments'
# A lost file POST response is reused, and the file is not posted again within the settle window.
$filePosts={param($id) @(& $module {$script:testWrites}|Where-Object {$_.EndsWith('/files') -and $_.Contains($id)}).Count}
# The lost file appears: never, after the second POST, after the commit, or before a resume.
function Invoke-LostFileScenario($lateFile){
    & $module {$script:testState='azureStorageUriRequestSuccess';$script:loseFilePost=$true;$script:revealOn=''}
    $lost=@{build=$build;appId=[guid]::NewGuid().ToString();operationId=[guid]::NewGuid().ToString();updatesOnly=$true;credentials=@{}}
    $failed=$false;try{Stage-FactoryPackageUpdate $lost|Out-Null}catch{$failed=$true}
    Assert $failed 'The lost file response was not reported'
    Assert ((& $filePosts $lost.appId) -eq 1) 'The first file POST was not sent'
    $failed=$false;try{Stage-FactoryPackageUpdate $lost|Out-Null}catch{$failed=$_.Exception.Message}
    Assert ($failed -match 'not shown the staged file') ('Continue inside the settle window did not wait: '+$failed)
    Assert ((& $filePosts $lost.appId) -eq 1) 'Continue posted the staged file again inside the settle window'
    $receipt=Join-Path $Scratch ('content-update-'+$lost.operationId+'.json')
    $record=Get-Content -LiteralPath $receipt -Raw|ConvertFrom-Json
    $record.fileRequestedAtMs=[DateTimeOffset]::UtcNow.AddMinutes(-6).ToUnixTimeMilliseconds()
    $record|ConvertTo-Json -Depth 20|Set-Content -LiteralPath $receipt -Encoding UTF8
    & $module {param($on) $script:revealOn=$on} @{afterPost='post';afterCommit='commit'}[$lateFile]
    $commits={@(& $module {$script:testWrites}|Where-Object {$_.Contains($lost.appId) -and $_.EndsWith('/commit')}).Count}
    if($lateFile -in 'afterPost','afterCommit'){
        # Nothing with two files is committed (after a POST) or returned for activation (after the commit).
        $failed=$false;try{Stage-FactoryPackageUpdate $lost|Out-Null}catch{$failed=$_.Exception.Message}
        Assert ($failed -match 'Multiple staged files found') ('A late duplicate file ('+$lateFile+') was not stopped: '+$failed)
        Assert ((& $commits) -eq [int]($lateFile -eq 'afterCommit')) ('Unexpected commit count for '+$lateFile)
    }else{
        $resumed=Stage-FactoryPackageUpdate $lost
        Assert ($resumed.contentVersion -eq '2') 'The resumed stage changed the content version'
        if($lateFile -eq 'beforeResume'){
            # A resume of committed content lists the files again before returning it.
            & $module {$script:testHidden.Clear()}
            $failed=$false;try{Stage-FactoryPackageUpdate $lost|Out-Null}catch{$failed=$_.Exception.Message}
            Assert ($failed -match 'Multiple staged files found') ('A duplicate file before a committed resume was not stopped: '+$failed)
            Assert ((& $commits) -eq 1) 'The committed resume committed again'
        }
    }
    Assert ((& $filePosts $lost.appId) -eq 2) 'The file was not posted again after the settle window'
}
foreach($lateFile in 'never','afterPost','afterCommit','beforeResume'){Invoke-LostFileScenario $lateFile}
Write-Output 'PACKAGE_UPDATE_PASSED'
