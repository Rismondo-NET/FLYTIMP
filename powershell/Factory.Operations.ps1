# Discovery, verification and Intune operations are separate from package generation.
. (Join-Path $PSScriptRoot 'Catalogue.ps1')
. (Join-Path $PSScriptRoot 'RuntimeIntegrity.ps1')

function Import-FactoryModule([string]$Name,[string]$Version){
    $module=Import-Module $Name -RequiredVersion $Version -Force -PassThru -ErrorAction Stop
    if($Name -eq 'IntuneWin32App'){
        # The pinned 1.5.0 helper only accepts application/json (no charset).
        # Adapt its transport in memory: Windows PowerShell must send UTF-8 bytes.
        # Fail closed if an upstream change removes the reviewed request boundary.
        & $module {
            $source=(Get-Command Invoke-MSGraphOperation).Definition
            $boundary='$GraphResponse = Invoke-RestMethod @RequestParams'
            if(([regex]::Matches($source,[regex]::Escape($boundary))).Count -ne 1){throw 'Intune request encoding adapter needs review for this module version'}
            $replacement=@'
if ($RequestParams.Body -is [string] -and $RequestParams.ContentType -eq 'application/json') {
    $RequestParams.Body = [Text.Encoding]::UTF8.GetBytes($RequestParams.Body)
    $RequestParams.ContentType = 'application/json; charset=utf-8'
}
$GraphResponse = Invoke-RestMethod @RequestParams
'@
            Set-Item -LiteralPath function:script:Invoke-MSGraphOperation -Value ([scriptblock]::Create($source.Replace($boundary,$replacement)))
        }
    }
}
function Get-FactoryRelease($Recipe){
    if($Recipe.source -eq 'manual'){
        return @{version=$Recipe.manualVersion;uri=$Recipe.manualUrl;type=$Recipe.manualType;architecture=$Recipe.architecture;sha256=$Recipe.manualSha256;source='manual'}
    }
    Import-FactoryModule Evergreen '2608.2847.0'
    # Evergreen reports failed requests and unparsable dates as non-terminating errors on the error stream; only errors raised by a ConvertTo-* helper are tolerated.
    $evergreenStream=@(Get-EvergreenApp -Name $Recipe.evergreenName -ErrorAction Continue 2>&1)
    $evergreenFailure=@($evergreenStream | Where-Object {$_ -is [Management.Automation.ErrorRecord] -and -not ($_.InvocationInfo -and $_.InvocationInfo.MyCommand -and $_.InvocationInfo.MyCommand.Name -like 'ConvertTo-*')});if($evergreenFailure.Count){throw $evergreenFailure[0].Exception}
    $evergreenReturned=@($evergreenStream | Where-Object {$null -ne $_ -and $_ -isnot [Management.Automation.ErrorRecord]})
    # The flag must not be named $matches: that is PowerShell's automatic variable, and the -match test on
    # an MSIX/APPX Type filter overwrote a rejection with its (truthy) capture table, so a profile could take
    # an installer for another architecture.
    $candidates=@($evergreenReturned | Where-Object {
        $candidate=$_
        $keep=$true
        $candidateArchitecture=Convert-FactoryArchitecture ([string]$candidate.Architecture)
        if($candidate.Architecture -and $candidateArchitecture -ne 'neutral' -and $candidateArchitecture -ne (Convert-FactoryArchitecture $Recipe.architecture)){$keep=$false}
        if($Recipe.architecture -eq 'arm64' -and $candidateArchitecture -ne 'arm64'){$keep=$false}

        foreach($filter in $Recipe.filters.PSObject.Properties){
            if($filter.Name -eq 'packageFormat'){continue}
            if($filter.Name -eq 'Type' -and [string]$filter.Value -match '^(msix|appx)(bundle)?$'){
                $type=[string]$filter.Value -replace 'bundle$',''
                if((Get-FactoryEvergreenInstallerFormat $candidate).type -ne $type){$keep=$false}
            }else{
                $property=$candidate.PSObject.Properties[$filter.Name]
                $value=if($property){[string]$property.Value}else{''}
                if($value -ne [string]$filter.Value){$keep=$false}
            }
        }
        $keep
    })
    # A patch profile only takes update patches, and an installer profile never does: a patch cannot install
    # an application, so it is never picked because a filter no longer matches an installer.
    $accepted=if($Recipe.patch){@('msp')}else{@('msi','exe','zip','msix','appx')}
    $normalized=@(foreach($candidate in $candidates){
        try{$format=Get-FactoryEvergreenInstallerFormat $candidate}catch{continue}
        $type=$format.type
        if($type -notin $accepted){continue}
        if($type -eq 'zip' -and -not $Recipe.archiveInstaller){continue}
        $version=[version]'0.0'
        if(-not [version]::TryParse([string]$candidate.Version,[ref]$version)){continue}
        [pscustomobject]@{item=$candidate;type=$type;packageFormat=$format.packageFormat;parsedVersion=$version;rank=if($type -eq 'msi'){0}elseif($type -eq 'exe'){1}else{2}}
    })
    # MSI preference is applied within the requested architecture/channel/language, before EXE fallback.
    $ordered=@($normalized | Sort-Object rank,@{Expression='parsedVersion';Descending=$true})
    if(-not $ordered.Count){New-FactoryError 'NO_COMPATIBLE_VARIANT' $(if($Recipe.patch){'Evergreen returned no update patch (MSP) for these filters. Review architecture, filters and application name.'}else{'Evergreen returned no compatible MSI/EXE. Review architecture, filters and application name.'}) $evergreenReturned.Count}
    $releases=@(foreach($selected in $ordered){
        $hash=$null
        foreach($property in @('SHA256','Hash')){if([string]$selected.item.$property -match '^[a-fA-F0-9]{64}$'){$hash=[string]$selected.item.$property;break}}
        @{version=[string]$selected.item.Version;uri=[string]$selected.item.URI;type=$selected.type;packageFormat=$selected.packageFormat;architecture=$Recipe.architecture;sourceArchitecture=(Convert-FactoryArchitecture ([string]$selected.item.Architecture));sha256=$hash;source='evergreen';metadata=$selected.item}
    })
    # Older callers still receive the same first release; Node evaluates context against the ordered list.
    $result=$releases[0].Clone();$result.candidates=$releases;$result
}
function Connect-FactoryGraph($Credentials){
    Import-FactoryModule IntuneWin32App '1.5.0'
    $params=@{TenantID=$Credentials.directoryId;ClientID=$Credentials.clientId;ErrorAction='Stop'}
    if($Credentials.authType -eq 'certificate'){
        $cert=Get-Item -LiteralPath ('Cert:\LocalMachine\My\'+$Credentials.certificateThumbprint)
        if(-not $cert.HasPrivateKey -or $cert.NotAfter -lt (Get-Date)){throw 'Tenant certificate has no private key or has expired'}
        $params.ClientCert=$cert
    }else{$params.ClientSecret=$Credentials.clientSecret}
    Connect-MSIntuneGraph @params | Out-Null
}
function Get-FactoryToken($Credentials){
    Connect-FactoryGraph $Credentials
    # Use module scope without exposing tokens to logs or the browser.
    $token=$Global:AccessToken
    if($token -is [string]){return @{access_token=$token.Replace('Bearer ','');expires_in=300}}
    # Native certificate authentication returns ExpiresOn; older string-only module paths do not.
    if($token.AccessToken){
        $expiresIn=300
        if($token.ExpiresOn){$expiresIn=[Math]::Max([double]0,[Math]::Floor(([DateTimeOffset]$token.ExpiresOn-[DateTimeOffset]::UtcNow).TotalSeconds))}
        return @{access_token=$token.AccessToken;expires_in=$expiresIn}
    }
    New-FactoryError -Code 'GRAPH_TOKEN_ACQUISITION' -Message 'Unable to retrieve certificate access token from IntuneWin32App'
}
function New-FactoryPublishedDetectionRule($Build){
    # Keep the exact verified file, including its encoding preamble and any Authenticode signature.
    [ordered]@{
        '@odata.type'='#microsoft.graph.win32LobAppPowerShellScriptDetection'
        enforceSignatureCheck=[bool]$Build.codeSigning.enabled
        runAs32Bit=$false
        scriptContent=[Convert]::ToBase64String([IO.File]::ReadAllBytes($Build.detectionPath))
    }
}
function Publish-FactoryBuild($Job){
    $mayHaveWritten=$false
    try {
    $build=$Job.build
    if(-not $build.packagePath){New-FactoryError -Code 'PUBLISH_LOCAL_FILES_REMOVED' -Message 'Local files were removed. Build this application again before publishing.'}
    $receipt=Join-Path (Split-Path $build.packagePath -Parent) ('publication-'+$Job.publicationKey+'.json')
    $mayHaveWritten=Test-Path -LiteralPath $receipt
    if(-not $build.recipe.name -or -not $build.recipe.publisher -or -not $build.release.version -or -not $build.installCommand -or -not $build.uninstallCommand){
        New-FactoryError -Code 'PUBLISH_RECIPE_INCOMPLETE' -Message 'The package recipe is incomplete. Rebuild the package before publishing.'
    }
    $context=Get-FactoryBuildContext $build
    if($Job.updatesOnly -and $build.updatesSupported -eq $false){New-FactoryError -Code 'PUBLISH_UPDATE_PROBE_REQUIRED' -Message 'This custom detection package needs a version probe or custom update requirement script before Update publishing'}
    $requiredFiles=@($build.packagePath,$build.detectionPath)
    if($Job.updatesOnly -or $build.codeSigning.enabled -or $build.requirementSha256){$requiredFiles+=@($build.requirementPath)}
    foreach($file in $requiredFiles){
        if(-not $file -or -not (Test-Path -LiteralPath $file -PathType Leaf)){
            New-FactoryError -Code 'PUBLISH_LOCAL_FILES_REMOVED' -Message 'Local files were removed. Build this application again before publishing.'
        }
    }
    if((Get-FileHash -LiteralPath $build.packagePath).Hash -ne $build.packageSha256){New-FactoryError -Code 'PUBLISH_PACKAGE_INTEGRITY' -Message 'Package integrity check failed'}
    if(-not $build.iconPath -or -not (Test-Path -LiteralPath $build.iconPath -PathType Leaf)){New-FactoryError -Code 'PUBLISH_ICON_REQUIRED' -Message 'Package icon is required'}
    Test-FactoryPublishedScripts $build
    Connect-FactoryGraph $Job.credentials
    $marker='FLYTIMP publication='+$Job.publicationKey
    $legacyMarker='PackageFactoryConsole publication='+$Job.publicationKey
    if($mayHaveWritten){
        $saved=Get-Content $receipt -Raw | ConvertFrom-Json
        Assert-FactoryPublishedContext (Get-IntuneWin32App -ID $saved.appId) $context
        $transport=if($saved.PSObject.Properties['detectionTransport'] -and $saved.detectionTransport -ceq 'file-bytes'){'file-bytes'}else{'recover'}
        return @{appId=$saved.appId;detectionTransport=$transport}
    }
    $deploymentName=if($Job.displayName){$Job.displayName}else{$build.recipe.name}
    $existing=@(Get-IntuneWin32App -DisplayName ([System.Management.Automation.WildcardPattern]::Escape($deploymentName)) | Where-Object {$_.notes -eq $marker -or $_.notes -eq $legacyMarker})
    $mayHaveWritten=$existing.Count -gt 0
    if($existing.Count -gt 1){New-FactoryError -Code 'PUBLISH_DUPLICATE' -Message 'Multiple matching publications found; reconcile in Intune'}
    if($existing.Count -eq 1){
        if($existing[0].publishingState -ne 'published'){throw "Existing upload $($existing[0].id) is incomplete. Reconcile it in Intune before publishing again."}
        Assert-FactoryPublishedContext $existing[0] $context
        return @{appId=$existing[0].id;detectionTransport='recover'}
    }
    $applicationArchitecture=Get-FactoryPublicationArchitecture $build
    $portal=$Job.companyPortal;$minimums=$Job.requirements
    $requirement=@{Architecture=(Get-FactoryPublicationRequirementArchitecture $applicationArchitecture $build.architectureEvidence.targetArchitectures);MinimumSupportedWindowsRelease=$(if($build.settings.minimumWindowsRelease){$build.settings.minimumWindowsRelease}else{'W11_22H2'})}
    foreach($pair in @(@('minimumFreeDiskSpaceMB','MinimumFreeDiskSpaceInMB'),@('minimumMemoryMB','MinimumMemoryInMB'),@('minimumProcessors','MinimumNumberOfProcessors'),@('minimumCpuSpeedMHz','MinimumCPUSpeedInMHz'))){if($minimums -and [int]$minimums.($pair[0]) -gt 0){$requirement[$pair[1]]=[int]$minimums.($pair[0])}}
    $params=@{
        FilePath=$build.packagePath;DisplayName=($deploymentName+' '+$build.release.version+' ['+$applicationArchitecture+']'+$(if($Job.updatesOnly){' (Update)'}else{''}))
        Description=$(if($portal -and $portal.description){[string]$portal.description}else{$build.recipe.name+' packaged with PSAppDeployToolkit '+$build.toolkitVersion});Publisher=$build.recipe.publisher;AppVersion=$build.release.version
        InstallExperience=$context;RestartBehavior='basedOnReturnCode';InstallCommandLine=$build.installCommand;UninstallCommandLine=$build.uninstallCommand
        Icon=[Convert]::ToBase64String([IO.File]::ReadAllBytes($build.iconPath));Notes=$marker
        DetectionRule=(New-FactoryPublishedDetectionRule $build)
        RequirementRule=(New-IntuneWin32AppRequirementRule @requirement)
        ErrorAction='Stop'
    }
    if($portal){
        foreach($pair in @(@('informationUrl','InformationURL'),@('privacyUrl','PrivacyURL'),@('developer','Developer'),@('owner','Owner'))){if([string]$portal.($pair[0])){$params[$pair[1]]=[string]$portal.($pair[0])}}
        # Update-only apps are never offered in Company Portal, so only installation apps are featured.
        if($portal.featured -and -not $Job.updatesOnly){$params.CompanyPortalFeaturedApp=$true}
    }
    if($build.recipe.installerPolicy -and $build.recipe.installerPolicy.maxRunTimeMinutes){$params.MaximumInstallationTimeInMinutes=[int]$build.recipe.installerPolicy.maxRunTimeMinutes}
    if($Job.updatesOnly){$params.AdditionalRequirementRule=[ordered]@{'@odata.type'='#microsoft.graph.win32LobAppPowerShellScriptRequirement';operator='equal';detectionValue='true';displayName='Older application version installed';enforceSignatureCheck=[bool]$build.codeSigning.enabled;runAs32Bit=$false;runAsAccount=$context;scriptContent=[Convert]::ToBase64String([IO.File]::ReadAllBytes($build.requirementPath));detectionType='boolean'}}
    if($build.recipe.installerPolicy){$params.RestartBehavior=$build.recipe.installerPolicy.restartBehavior}
    if($Job.updatesOnly -and $build.recipe.runningApp.enabled){$params.InstallCommandLine+=' -FactoryDeploymentPurpose Update'}
    $mayHaveWritten=$true
    $app=Add-IntuneWin32App @params
    if(-not $app.id){throw 'IntuneWin32App did not return an app ID; inspect Intune before retrying'}
    Assert-FactoryPublishedContext (Get-IntuneWin32App -ID $app.id) $context
    @{appId=$app.id;publicationKey=$Job.publicationKey;detectionTransport='file-bytes'} | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding UTF8
    @{appId=$app.id;detectionTransport='file-bytes'}
    } catch {
        if(-not $mayHaveWritten){$_.Exception.Data['FactoryUploadNotStarted']=$true}
        throw
    }
}
function Get-FactoryPublicationArchitecture($Build){
    $target=Convert-FactoryArchitecture ([string]$Build.recipe.architecture)
    if($target -notin @('x86','x64','arm64')){New-FactoryError -Code 'PUBLISH_RECIPE_INCOMPLETE' -Message 'The package has no supported application architecture. Rebuild with an explicit x86, x64 or ARM64 profile.'}
    $source=Convert-FactoryArchitecture ([string]$Build.release.architecture)
    if($source -in @('x86','x64','arm64') -and $source -ne $target){New-FactoryError -Code 'PUBLISH_RECIPE_INCOMPLETE' -Message 'Release architecture differs from the packaged application profile. Rebuild before publishing.'}
    if($Build.architectureEvidence.applicationArchitecture -and (Convert-FactoryArchitecture ([string]$Build.architectureEvidence.applicationArchitecture)) -ne $target){New-FactoryError -Code 'PUBLISH_RECIPE_INCOMPLETE' -Message 'Architecture evidence differs from the packaged application profile. Rebuild before publishing.'}
    # A neutral feed describes the installer, not permission to target every platform.
    $target
}
. (Join-Path $PSScriptRoot 'PublicationRequirements.ps1')
function Get-FactorySigningCertificates {
    foreach($cert in @(Get-ChildItem -LiteralPath 'Cert:\LocalMachine\My' -CodeSigningCert)){
        @{thumbprint=$cert.Thumbprint;subject=$cert.Subject;notBefore=$cert.NotBefore.ToUniversalTime().ToString('o');notAfter=$cert.NotAfter.ToUniversalTime().ToString('o');hasPrivateKey=$cert.HasPrivateKey;validNow=($cert.NotBefore -le (Get-Date) -and $cert.NotAfter -gt (Get-Date))}
    }
}
function Test-FactoryPublishedScripts($Build){
    foreach($pair in @(@($Build.detectionPath,$Build.detectionSha256),@($Build.requirementPath,$Build.requirementSha256))){
        if($pair[1] -and (Get-FileHash -LiteralPath $pair[0] -Algorithm SHA256).Hash -ne $pair[1]){New-FactoryError -Code 'PUBLISH_PACKAGE_INTEGRITY' -Message 'Intune script integrity check failed; rebuild the package'}
        if($Build.codeSigning.enabled){
            if(-not $pair[1]){New-FactoryError -Code 'PUBLISH_SCRIPT_SIGNATURE' -Message 'Signed build is missing its script integrity evidence'}
            try{$sig=Get-AuthenticodeSignature -LiteralPath $pair[0] -ErrorAction Stop}catch{
                New-FactoryError -Code 'PUBLISH_SCRIPT_SIGNATURE' -Message ('Intune script signature verification failed; rebuild the package. '+$_.Exception.Message)
            }
            if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $Build.codeSigning.certificateThumbprint -or -not $sig.TimeStamperCertificate){New-FactoryError -Code 'PUBLISH_SCRIPT_SIGNATURE' -Message 'Intune script signature verification failed; rebuild the package'}
        }
    }
}
function Get-FactoryBuildContext($Build){
    if($Build.installationPlan.context -and $Build.installationPlan.context -notin @('user','system')){
        New-FactoryError -Code 'INSTALL_CONTEXT_MISMATCH' -Message 'The package has an invalid installation context. Rebuild before publishing.'
    }
    if($Build.installationPlan.context -eq 'user'){'user'}else{'system'}
}
function Assert-FactoryPublishedContext($App,[string]$Expected){
    if($App.installExperience.runAsAccount -cne $Expected){New-FactoryError -Code 'INSTALL_CONTEXT_MISMATCH' -Message 'Intune did not confirm the planned installation context. Reconcile the created app; its context was not changed.'}
}
function Get-FactoryMsixUploadEvidence($InputObject,[string]$Path){
    $type=[string]$InputObject.type -replace '^(msix|appx)bundle$','$1'
    $extension=Get-FactoryMsixInstallerExtension $Path $type
    $temporary=$null
    try{
        if([IO.Path]::GetExtension($Path) -ine $extension){
            $temporary=Join-Path ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))) ('.msix-signature-'+[guid]::NewGuid().ToString('N')+$extension)
            [IO.File]::Copy($Path,$temporary)
            $Path=$temporary
        }
        $signature=Get-AuthenticodeSignature -LiteralPath $Path
        if($signature.Status -ne 'Valid'){throw 'MSIX/APPX uploads require a valid publisher signature'}
        $identity=Read-FactoryMsix $Path -Architecture ([string]$InputObject.architecture)
        if($identity.isBundle){Assert-FactoryMsixPublisher $identity $signature}
        @{signature=$signature;identity=$identity;sha256=(Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash}
    }finally{if($temporary){[IO.File]::Delete($temporary)}}
}
function Get-FactoryCustomBinaryEvidence($InputObject) {
    $path=$InputObject.path
    if(-not (Test-Path -LiteralPath $path -PathType Leaf)){throw 'Uploaded installer is missing'}
    $msix=$null
    $hash=$null
    $version='';$patches=@()
    if($InputObject.type -in @('msix','appx','msixbundle','appxbundle')){
        $inspection=Get-FactoryMsixUploadEvidence $InputObject $path
        $signature=$inspection.signature
        $msix=$inspection.identity
        $hash=$inspection.sha256
        $version=$msix.version
        if($msix.isBundle){
            $expected=Convert-FactoryVersion $InputObject.expectedVersion
            if($expected -in @([version]$msix.version,[version]$msix.innerVersion)){$version=$InputObject.expectedVersion}
        }
    }else{$signature=Get-AuthenticodeSignature -LiteralPath $path}
    if($InputObject.type -eq 'msi'){
        $msi=Read-FactoryMsi $path
        $version=$msi.ProductVersion
        # Patches uploaded with the MSI are applied during installation, so the source version is the one they produce.
        foreach($entry in @($InputObject.patches)){
            if(-not $entry){continue}
            $patch=Read-FactoryPatch $entry.path
            $result=Get-FactoryAttachedPatchResult $patch $msi.ProductCode @($InputObject.patches).Count
            $patched=$result.version
            $entryEvidence=[ordered]@{path=$entry.name;patchCode=$patch.patchCode;updatedVersion=$patched}
            if($result.productCode -ne $msi.ProductCode){$entryEvidence.updatedProductCode=$result.productCode}
            $patches+=$entryEvidence
            if((Convert-FactoryVersion $patched) -gt (Convert-FactoryVersion $version)){$version=$patched}
        }
    }elseif($InputObject.type -eq 'msp'){
        $patch=Read-FactoryPatch $path
        $version=Get-FactoryPatchVersion $patch -ForSourceInspection
        $patches=@([ordered]@{patchCode=$patch.patchCode;targets=@($patch.targets)})
    }elseif($InputObject.type -eq 'exe'){
        $stream=[IO.File]::OpenRead($path)
        try{if($stream.ReadByte() -ne 77 -or $stream.ReadByte() -ne 90){throw 'EXE upload does not have a Windows executable header'}}finally{$stream.Dispose()}
        $info=[Diagnostics.FileVersionInfo]::GetVersionInfo($path)
        $version=$info.ProductVersion
        if(-not $version){$version=$info.FileVersion}
        if($version -match '^\s*(\d+(?:\.\d+){1,3})(?:\s|$)'){$version=$Matches[1]}
    }elseif(-not $msix){throw 'Only MSI, MSP, EXE and MSIX/APPX binary inspection is supported'}
    if($version -ne $InputObject.expectedVersion){throw $(if($patches.Count){"The patched version is $version, which differs from the declared release version"}else{'Uploaded installer version differs from the declared release version'})}
    $publisherMatches=Test-FactorySignerIdentity $signature.SignerCertificate $InputObject.signerPattern $InputObject.signerIssuer
    if($InputObject.requireSignature -and ($signature.Status -ne 'Valid' -or -not $publisherMatches)){throw 'Licensed installer signature is invalid or its publisher does not match the maintained recipe'}
    if(-not $hash){$hash=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash}
    $evidence=@{sha256=$hash;version=$version;signature=$signature.Status.ToString();signer=if($signature.SignerCertificate){$signature.SignerCertificate.Subject}else{''};publisherMatches=$publisherMatches;installerArchitecture=if($InputObject.type -eq 'msi'){Get-FactoryMsiArchitecture $path}elseif($InputObject.type -eq 'msp'){'neutral'}elseif($msix){$msix.architecture}else{Get-FactoryPEArchitecture $path};patches=$patches}
    # Confirm the same PNG that packaging would use. Bundles can require a second
    # extraction of large inner packages, so leave their automatic choice unconfirmed.
    if($InputObject.type -ne 'msp' -and (-not $msix -or -not $msix.isBundle)){
        $iconPath=Join-Path ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($path))) ('.icon-'+[guid]::NewGuid().ToString('N')+'.png')
        try{
            if($msix){Export-FactoryMsixIcon $path $msix $iconPath}else{Export-FactoryInstallerIcon $path $InputObject.type $iconPath}
            Assert-FactoryPngIcon $iconPath
            $evidence.installerIconVerified=$true
        }catch{
            # Extraction is optional at source verification. The operator can supply a PNG.
            $evidence.installerIconVerified=$false
        }finally{if([IO.File]::Exists($iconPath)){[IO.File]::Delete($iconPath)}}
    }
    if($msix){$evidence.packageFormat=if($msix.isBundle){'bundle'}else{'standalone'}}
    if($msix -and $msix.isBundle){$evidence.bundleVersion=$msix.version;$evidence.innerVersion=$msix.innerVersion}
    $evidence
}
