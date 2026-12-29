# Stage replacement content without changing the active app. Node performs the reviewed
# activation PATCH after checking the publication and current assignments again.
function New-FactoryPackageUpdatePatch($Job) {
    $build=$Job.build
    Test-FactoryPublishedScripts $build
    if($Job.updatesOnly -and $build.updatesSupported -eq $false){throw 'This build does not support update requirements'}
    $architecture=Get-FactoryPublicationArchitecture $build
    $requirement=New-IntuneWin32AppRequirementRule -Architecture (Get-FactoryPublicationRequirementArchitecture $architecture $build.architectureEvidence.targetArchitectures) -MinimumSupportedWindowsRelease $(if($build.settings.minimumWindowsRelease){$build.settings.minimumWindowsRelease}else{'W11_22H2'})
    $patch=@{
        '@odata.type'='#microsoft.graph.win32LobApp'
        installCommandLine=$build.installCommand
        uninstallCommandLine=$build.uninstallCommand
        detectionRules=@((New-FactoryPublishedDetectionRule $build))
        allowedArchitectures=$requirement.allowedArchitectures
        applicableArchitectures=$requirement.applicableArchitectures
        minimumSupportedWindowsRelease=$requirement.minimumSupportedWindowsRelease
        largeIcon=@{type='image/png';value=[Convert]::ToBase64String([IO.File]::ReadAllBytes($build.iconPath))}
    }
    if($Job.updatesOnly){
        $patch.requirementRules=@(@{'@odata.type'='#microsoft.graph.win32LobAppPowerShellScriptRequirement';operator='equal';detectionValue='true';displayName='Older application version installed';enforceSignatureCheck=[bool]$build.codeSigning.enabled;runAs32Bit=$false;runAsAccount=(Get-FactoryBuildContext $build);scriptContent=[Convert]::ToBase64String([IO.File]::ReadAllBytes($build.requirementPath));detectionType='boolean'})
        if($build.recipe.runningApp.enabled){$patch.installCommandLine+=' -FactoryDeploymentPurpose Update'}
    }
    return $patch
}

function Stage-FactoryPackageUpdate($Job){
    [void][guid]::Parse($Job.appId);[void][guid]::Parse($Job.operationId)
    $build=$Job.build
    if((Get-FileHash -LiteralPath $build.packagePath).Hash -ne $build.packageSha256){throw 'Package integrity check failed'}
    Connect-FactoryGraph $Job.credentials
    $patch=New-FactoryPackageUpdatePatch $Job
    $receipt=Join-Path (Split-Path $build.packagePath -Parent) ('content-update-'+$Job.operationId+'.json')
    $module=Get-Module IntuneWin32App
    if(-not $module){throw 'IntuneWin32App module is unavailable'}
    & $module {
        param($Job,$receipt,$patch)
        $ErrorActionPreference='Stop'
        function Save-Checkpoint($value){
            $temporary=$receipt+'.tmp'
            $value|ConvertTo-Json -Depth 20|Set-Content -LiteralPath $temporary -Encoding UTF8
            Move-Item -LiteralPath $temporary -Destination $receipt -Force
        }
        function Wait-ContentState($resource,$success){
            for($attempt=0;$attempt -lt 120;$attempt++){
                $value=Invoke-MSGraphOperation -Get -APIVersion Beta -Resource $resource
                if($value.uploadState -in $success){return $value}
                if(-not $value -or $value.uploadState -match 'Failed|TimedOut'){throw 'Intune content processing failed. Continue the package update to retry the staged file.'}
                Start-Sleep -Seconds 3
            }
            throw 'Intune content processing has not completed. Continue the package update to verify it.'
        }
        $base='deviceAppManagement/mobileApps/'+$Job.appId+'/microsoft.graph.win32LobApp/contentVersions'
        $saved=@{appId=$Job.appId;packageSha256=$Job.build.packageSha256}
        if(Test-Path -LiteralPath $receipt){
            $record=Get-Content -LiteralPath $receipt -Raw|ConvertFrom-Json
            if($record.appId -ne $Job.appId -or $record.packageSha256 -ne $Job.build.packageSha256){throw 'The content checkpoint belongs to another package'}
            foreach($property in $record.PSObject.Properties){$saved[$property.Name]=$property.Value}
        }
        $meta=Get-IntuneWin32AppMetaData -FilePath $Job.build.packagePath
        if(-not $meta.ApplicationInfo.FileName){throw 'Package metadata is unavailable'}
        $patch.fileName=$meta.ApplicationInfo.FileName
        $patch.setupFilePath=$meta.ApplicationInfo.SetupFile
        if(-not $saved.contentVersion){
            # A lost response can leave an empty, inactive content version. Never create another app.
            $version=Invoke-MSGraphOperation -Post -APIVersion Beta -Resource $base -Body '{}'
            if(-not $version.id){throw 'Intune did not return a content version'}
            $saved.contentVersion=[string]$version.id;Save-Checkpoint $saved
        }
        $files=$base+'/'+$saved.contentVersion+'/files'
        # Listed again before commit and before the result is returned for activation: a lost file
        # POST that Intune shows only after a later POST must never be committed or activated.
        function Assert-OneStagedFile(){
            $listed=@((Invoke-MSGraphOperation -Get -APIVersion Beta -Resource $files).value)
            if($listed.Count -gt 1){throw 'Multiple staged files found. Review the content version before continuing'}
        }
        if(-not $saved.fileId){
            $existing=Invoke-MSGraphOperation -Get -APIVersion Beta -Resource $files
            $found=@($existing.value)
            if($found.Count -gt 1){throw 'Multiple staged files found. Review the content version before continuing'}
            if($found.Count -eq 1 -and $found[0]){$saved.fileId=$found[0].id}
        }
        if($saved.fileId){
            $current=Invoke-MSGraphOperation -Get -APIVersion Beta -Resource ($files+'/'+$saved.fileId)
            if($current.uploadState -eq 'commitFilePending'){$current=Wait-ContentState ($files+'/'+$saved.fileId) @('commitFileSuccess')}
            if($current.uploadState -eq 'commitFileSuccess'){
                Assert-OneStagedFile
                $patch.committedContentVersion=$saved.contentVersion
                return @{contentVersion=$saved.contentVersion;patch=$patch}
            }
        }
        # A file POST whose response was lost is reused once Intune lists it. It is not sent again
        # within the settle window. If the lost file appears after a second POST, the listing before
        # commit or before the result stops with 'Multiple staged files found' for review.
        if(-not $saved.fileId -and $saved.fileRequestedAtMs -and ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()-[long]$saved.fileRequestedAtMs) -lt 300000){throw 'Intune has not shown the staged file yet. Continue the package update after five minutes; the file is not posted again before then.'}
        $folderName='FactoryUpdate_'+$Job.operationId
        $expanded=Expand-IntuneWin32AppCompressedFile -FilePath $Job.build.packagePath -FileName $meta.ApplicationInfo.FileName -FolderName $folderName
        if(-not $expanded){throw 'Could not expand the encrypted package'}
        try{
            if(-not $saved.fileId){
                $body=@{'@odata.type'='#microsoft.graph.mobileAppContentFile';name=$meta.ApplicationInfo.FileName;size=[long]$meta.ApplicationInfo.UnencryptedContentSize;sizeEncrypted=(Get-Item -LiteralPath $expanded).Length;manifest=$null;isDependency=$false}
                $saved.fileRequestedAtMs=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();Save-Checkpoint $saved
                $file=Invoke-MSGraphOperation -Post -APIVersion Beta -Resource $files -Body ($body|ConvertTo-Json)
                if(-not $file.id){throw 'Intune did not return a staged file'}
                $saved.fileId=$file.id;Save-Checkpoint $saved
            }
            $resource=$files+'/'+$saved.fileId
            $current=Invoke-MSGraphOperation -Get -APIVersion Beta -Resource $resource
            if($current.azureStorageUri -and $current.azureStorageUriExpirationDateTime -and [DateTimeOffset]::Parse([string]$current.azureStorageUriExpirationDateTime) -lt [DateTimeOffset]::UtcNow.AddMinutes(5)){
                Invoke-MSGraphOperation -Post -APIVersion Beta -Resource ($resource+'/renewUpload') -Body '{}'|Out-Null
                $current=Wait-ContentState $resource @('azureStorageUriRenewalSuccess')
            }elseif(-not $current.azureStorageUri){$current=Wait-ContentState $resource @('azureStorageUriRequestSuccess','azureStorageUriRenewalSuccess')}
            if(-not $current.azureStorageUri){throw 'Intune did not provide a storage URI'}
            Invoke-AzureStorageBlobUpload -StorageUri $current.azureStorageUri -FilePath $expanded -Resource $resource|Out-Null
            $encryption=$meta.ApplicationInfo.EncryptionInfo
            $info=@{encryptionKey=$encryption.EncryptionKey;macKey=$encryption.MacKey;initializationVector=$encryption.InitializationVector;mac=$encryption.Mac;profileIdentifier='ProfileVersion1';fileDigest=$encryption.FileDigest;fileDigestAlgorithm=$encryption.FileDigestAlgorithm}
            Assert-OneStagedFile
            Invoke-MSGraphOperation -Post -APIVersion Beta -Resource ($resource+'/commit') -Body (@{fileEncryptionInfo=$info}|ConvertTo-Json)|Out-Null
            $committed=Wait-ContentState $resource @('commitFileSuccess')
            Assert-OneStagedFile
            $patch.committedContentVersion=$saved.contentVersion
            return @{contentVersion=$saved.contentVersion;patch=$patch}
        }finally{
            $expected=[IO.Path]::GetFullPath((Join-Path (Split-Path $Job.build.packagePath -Parent) $folderName))
            $actual=[IO.Path]::GetFullPath((Split-Path $expanded -Parent))
            if($actual -eq $expected -and (Test-Path -LiteralPath $actual)){Remove-Item -LiteralPath $actual -Recurse -Force}
        }
    } $Job $receipt $patch
}
