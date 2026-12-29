function Get-FactoryMsixPublisherId([string]$Publisher){
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$bytes=$sha.ComputeHash([Text.Encoding]::Unicode.GetBytes($Publisher))}finally{$sha.Dispose()}
    $alphabet='0123456789abcdefghjkmnpqrstvwxyz';$result=''
    for($i=0;$i -lt 13;$i++){$value=0;for($j=0;$j -lt 5;$j++){$bit=$i*5+$j;$value=$value -shl 1;if($bit -lt 64){$value=$value -bor (($bytes[[int][Math]::Floor($bit/8)] -shr (7-($bit%8))) -band 1)}};$result+=$alphabet[$value]}
    $result
}
function Get-FactoryMsixBundleManifest($Archive){
    @($Archive.Entries | Where-Object {$_.FullName -ieq 'AppxMetadata/AppxBundleManifest.xml'})
}
function Get-FactoryMsixInstallerExtension([string]$Path,[ValidateSet('msix','appx')][string]$Type){
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=[IO.Compression.ZipFile]::OpenRead($Path)
    try{
        if(@(Get-FactoryMsixBundleManifest $archive).Count){return '.'+$Type+'bundle'}
        '.'+$Type
    }finally{$archive.Dispose()}
}
function Set-FactoryMsixInstallerExtension([string]$Path,[string]$Type){
    $target=[IO.Path]::ChangeExtension($Path,(Get-FactoryMsixInstallerExtension $Path $Type))
    if($Path -ine $target){[IO.File]::Move($Path,$target)}
    $target
}
function Read-FactoryMsixManifest($Entries,[string]$Name){
    if($Entries.Count -ne 1 -or $Entries[0].Length -gt 2097152){throw "MSIX requires one bounded $Name."}
    $settings=New-Object Xml.XmlReaderSettings
    $settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit
    $settings.XmlResolver=$null
    $settings.MaxCharactersInDocument=2097152
    $stream=$Entries[0].Open()
    try{
        $reader=[Xml.XmlReader]::Create($stream,$settings)
        try{
            $manifest=New-Object Xml.XmlDocument
            $manifest.XmlResolver=$null
            $manifest.Load($reader)
            return ,$manifest
        }finally{$reader.Dispose()}
    }finally{$stream.Dispose()}
}
function Get-FactoryMsixIdentity($Manifest,[string]$Root){
    $identity=$Manifest.SelectSingleNode('/*[local-name()="'+$Root+'"]/*[local-name()="Identity"]')
    if(-not $identity -or $identity.GetAttribute('Name') -notmatch '^[A-Za-z0-9.-]{3,50}$' -or -not $identity.GetAttribute('Publisher')){throw 'MSIX package identity is incomplete'}
    $publisher=$identity.GetAttribute('Publisher')
    @{
        name=$identity.GetAttribute('Name')
        publisher=$publisher
        publisherId=(Get-FactoryMsixPublisherId $publisher)
        version=(Convert-FactoryVersion ($identity.GetAttribute('Version'))).ToString()
    }
}
function Read-FactoryStandaloneMsix($Archive,[switch]$Dependency,[switch]$BundleMember){
    $manifest=Read-FactoryMsixManifest @($Archive.Entries | Where-Object {$_.FullName -ieq 'AppxManifest.xml'}) 'AppxManifest.xml'
    $result=Get-FactoryMsixIdentity $manifest Package
    $identity=$manifest.SelectSingleNode('/*[local-name()="Package"]/*[local-name()="Identity"]')
    $result.architecture=Convert-FactoryArchitecture ($identity.GetAttribute('ProcessorArchitecture'))
    if($BundleMember -and -not $identity.HasAttribute('ProcessorArchitecture')){$result.architecture='neutral'}
    if($result.architecture -notin @('x86','x64','arm64','neutral')){throw 'MSIX processor architecture is unsupported'}
    $properties=$manifest.SelectSingleNode('/*[local-name()="Package"]/*[local-name()="Properties"]')
    $logo=$null
    if($properties){
        if(-not $Dependency -and $properties.SelectSingleNode('*[(local-name()="Framework" or local-name()="ResourcePackage") and (normalize-space(.)="true" or normalize-space(.)="1")]')){
            throw 'Framework and resource MSIX packages must be managed as dependencies, not application profiles'
        }
        $logo=$properties.SelectSingleNode('*[local-name()="Logo"]')
    }
    $result.logo=if($logo){$logo.InnerText}else{''}
    $result.dependencies=@($manifest.SelectNodes('//*[local-name()="PackageDependency"]') | ForEach-Object {
        @{name=$_.GetAttribute('Name');publisher=$_.GetAttribute('Publisher');minVersion=$_.GetAttribute('MinVersion')}
    })
    $result.isBundle=$false
    $result
}
function Assert-FactoryMsixEntryName([string]$Name){
    if(-not $Name -or $Name -match '^[\\/]|:|\.\.|\p{Cc}'){throw 'MSIX bundle contains an unsafe package entry name'}
}
function Use-FactoryMsixBundlePackage($Archive,[string]$Name,[string]$Directory,[scriptblock]$Read){
    Assert-FactoryMsixEntryName $Name
    $entries=@($Archive.Entries | Where-Object {$_.FullName -ieq $Name})
    if($entries.Count -ne 1 -or $entries[0].Length -le 0 -or $entries[0].Length -gt 4GB){
        throw 'MSIX bundle requires one embedded package entry no larger than 4 GiB'
    }
    $path=Join-Path $Directory ('.msix-inner-'+[guid]::NewGuid().ToString('N')+'.tmp')
    $stream=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try{
        try{
            $inputStream=$entries[0].Open()
            try{
                $buffer=New-Object byte[] 65536
                $remaining=$entries[0].Length
                while(($readBytes=$inputStream.Read($buffer,0,$buffer.Length)) -gt 0){
                    $remaining-=$readBytes
                    if($remaining -lt 0){throw 'MSIX bundle package exceeds its declared size'}
                    $stream.Write($buffer,0,$readBytes)
                }
                if($remaining -ne 0){throw 'MSIX bundle package is truncated'}
            }finally{$inputStream.Dispose()}
        }finally{$stream.Dispose()}
        $inner=[IO.Compression.ZipFile]::OpenRead($path)
        try{& $Read $inner}finally{$inner.Dispose()}
    }finally{[IO.File]::Delete($path)}
}
function Read-FactoryMsixBundle($Archive,$Entries,[string]$Directory,[string]$Architecture){
    $manifest=Read-FactoryMsixManifest $Entries 'AppxBundleManifest.xml'
    $bundle=Get-FactoryMsixIdentity $manifest Bundle
    $packages=@($manifest.SelectNodes('/*[local-name()="Bundle"]/*[local-name()="Packages"]/*[local-name()="Package"]') | ForEach-Object {
        $file=$_.GetAttribute('FileName')
        Assert-FactoryMsixEntryName $file
        @{
            type=if($_.HasAttribute('Type')){$_.GetAttribute('Type')}else{'resource'}
            architecture=if($_.HasAttribute('Architecture')){$_.GetAttribute('Architecture').ToLowerInvariant()}else{'neutral'}
            file=$file
        }
    })
    $applications=@($packages | Where-Object {$_.type -eq 'application'})
    $architectures=@($applications | ForEach-Object {$_.architecture} | Select-Object -Unique)
    if(-not $architectures.Count){throw 'MSIX bundle contains no application packages'}
    $selected=$applications | Where-Object {$_.architecture -eq $Architecture} | Select-Object -First 1
    if(-not $selected){$selected=$applications | Where-Object {$_.architecture -eq 'neutral'} | Select-Object -First 1}
    # A private upload has no profile until it is built. Verify an application at upload time.
    if(-not $selected -and -not $Architecture){$selected=$applications[0]}
    if(-not $selected){throw "MSIX bundle has no application package for $Architecture. It contains: $($architectures -join ', ')."}
    $inner=Use-FactoryMsixBundlePackage $Archive $selected.file $Directory {param($Package) Read-FactoryStandaloneMsix $Package -BundleMember}
    if($inner.name -cne $bundle.name -or $inner.publisher -cne $bundle.publisher){throw 'MSIX bundle name or publisher differs from the inner package identity'}
    if($inner.architecture -ne $selected.architecture){throw 'MSIX bundle architecture differs from the inner package manifest'}
    $inner.isBundle=$true
    $inner.innerVersion=$inner.version
    $inner.version=$bundle.version
    $inner.bundleArchitectures=$architectures
    $inner.bundlePackage=$selected.file
    $inner.bundleResources=@($packages | Where-Object {$_.type -eq 'resource'} | ForEach-Object {$_.file})
    $inner
}
function Read-FactoryMsix([string]$Path,[switch]$Dependency,[string]$Architecture='',[string]$TemporaryDirectory=''){
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=[IO.Compression.ZipFile]::OpenRead($Path)
    try{
        $entries=@(Get-FactoryMsixBundleManifest $archive)
        if($entries.Count){
            if($Dependency){throw 'MSIX dependencies must be standalone MSIX or APPX packages'}
            if(-not $TemporaryDirectory){$TemporaryDirectory=[IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))}
            return Read-FactoryMsixBundle $archive $entries $TemporaryDirectory $Architecture
        }
        Read-FactoryStandaloneMsix $archive -Dependency:$Dependency
    }finally{$archive.Dispose()}
}
function Assert-FactoryMsixPublisher($Identity,$Signature){
    $expected=New-Object Security.Cryptography.X509Certificates.X500DistinguishedName([string]$Identity.publisher)
    $actual=New-Object Security.Cryptography.X509Certificates.X500DistinguishedName([string]$Signature.SignerCertificate.Subject)
    if([Convert]::ToBase64String($expected.RawData) -cne [Convert]::ToBase64String($actual.RawData)){throw 'MSIX signer differs from its manifest publisher'}
}
function Test-FactoryMsixBundle32BitOnly($Identity,[string]$ProfileArchitecture){
    $ProfileArchitecture -eq 'x86' -and $Identity -and $Identity.isBundle -and
        $Identity.bundleArchitectures -contains 'x64'
}
function Export-FactoryMsixArchiveIcon($Archive,[string]$Logo,[string]$Destination){
    $stem=$Logo.Substring(0,$Logo.Length-4)
    $pattern='^'+[regex]::Escape($stem)+'(?:\.(?:scale|targetsize)-[0-9]+(?:_[a-z0-9-]+)*)?\.png$'
    $entry=$Archive.Entries | Where-Object {$_.FullName -imatch $pattern} | Sort-Object @{Expression={if($_.FullName -ieq $Logo){0}else{1}}},Length | Select-Object -First 1
    if(-not $entry){return $false}
    if($entry.Length -gt 1048576){throw 'MSIX logo exceeds 1 MB. Supply a PNG icon in the recipe.'}
    $output=[IO.File]::Open($Destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    $finished=$false
    try{
        $inputStream=$entry.Open()
        try{
            $buffer=New-Object byte[] 65536
            $total=0
            while(($count=$inputStream.Read($buffer,0,$buffer.Length)) -gt 0){
                $total+=$count
                if($total -gt 1MB){throw 'MSIX logo exceeds 1 MB. Supply a PNG icon in the recipe.'}
                $output.Write($buffer,0,$count)
            }
        }finally{$inputStream.Dispose()}
        $output.Flush()
        $finished=$true
    }finally{
        try{$output.Dispose()}finally{if(-not $finished){[IO.File]::Delete($Destination)}}
    }
    $true
}
function Export-FactoryMsixIcon([string]$Path,$Identity,[string]$Destination){
    $logo=$Identity.logo.Replace('\','/')
    if($logo -notmatch '^[^:\p{Cc}]+\.png$' -or $logo.StartsWith('/') -or $logo.Split('/') -contains '..'){throw 'MSIX has no embedded PNG logo. Supply a PNG icon in the recipe.'}
    $archive=[IO.Compression.ZipFile]::OpenRead($Path)
    try{
        if($Identity.isBundle){
            $directory=[IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))
            foreach($file in @($Identity.bundlePackage)+$Identity.bundleResources){
                if(Use-FactoryMsixBundlePackage $archive $file $directory {param($Package) Export-FactoryMsixArchiveIcon $Package $logo $Destination}){return}
            }
        }elseif(Export-FactoryMsixArchiveIcon $archive $logo $Destination){return}
        throw 'MSIX logo is missing. Supply a PNG icon in the recipe.'
    }finally{$archive.Dispose()}
}
function ConvertFrom-FactoryBundleRecord($Record,[string]$Name,[string]$PublisherId,[switch]$Provisioned,[switch]$BundleQuery){
    $nameProperty=if($Provisioned){'DisplayName'}else{'Name'}
    $identityProperty=if($Provisioned){'PackageName'}else{'PackageFullName'}
    $fullName=$Record.PSObject.Properties[$identityProperty]
    $observed=if($fullName){[string]$fullName.Value}else{''}
    $nameEvidence=$Record.PSObject.Properties[$nameProperty]
    $family=$Record.PSObject.Properties['PackageFamilyName']
    if((-not $family -or $family.Value -ne ($Name+'_'+$PublisherId)) -and
        (-not $nameEvidence -or $nameEvidence.Value -ne $Name -or -not $observed.EndsWith('_'+$PublisherId,[StringComparison]::OrdinalIgnoreCase))){return}

    # Confirm the provisioned bundle name layout on a Windows lab device when one is available.
    $pattern='^'+[regex]::Escape($Name)+'_(?<version>[0-9]+(?:\.[0-9]+){3})_(?:neutral|x86|x64|arm|arm64|x86a64)_(?<resource>[^_]*)_'+[regex]::Escape($PublisherId)+'$'
    $parts=[regex]::Match($observed,$pattern,[Text.RegularExpressions.RegexOptions]::IgnoreCase)
    $version=$null
    $parsedBundle=$parts.Groups['resource'].Value -eq '~'
    $bundleEvidence=$Record.PSObject.Properties['IsBundle']
    $filterEvidence=$Record.PSObject.Properties['PackageTypeFilter']
    $types=@(if($filterEvidence){$filterEvidence.Value | ForEach-Object {([string]$_) -split ',\s*'}})
    $filterContradicts=if($parsedBundle){
        ($types -contains 'Main' -or $types -contains 'Resource' -or $types -contains 'Framework') -and $types -notcontains 'Bundle'
    }else{
        $BundleQuery -or ($types -contains 'Bundle' -and -not @($types | Where-Object {$_ -ne 'Bundle'}).Count)
    }
    if(-not $parts.Success -or -not [version]::TryParse($parts.Groups['version'].Value,[ref]$version) -or
        ($bundleEvidence -and $bundleEvidence.Value -is [bool] -and $bundleEvidence.Value -ne $parsedBundle) -or $filterContradicts){
        $identity=if($observed){$observed}else{$family.Value}
        $exception=[InvalidOperationException]::new("Unrecognised MSIX/APPX package identity: $identity")
        $exception.Data['FactoryCode']='UNKNOWN_APPX_BUNDLE_IDENTITY'
        throw $exception
    }
    if($parsedBundle){@{fullName=$observed;version=$version}}
}
function Get-FactoryBundleRecordReader {
    'function ConvertFrom-FactoryBundleRecord {'+${function:ConvertFrom-FactoryBundleRecord}.ToString()+"}`r`n"
}
function Get-FactoryBundleRecordsExpression($Identity,[ValidateSet('provisioned','allUsers','user')][string]$Scope){
    $name=Quote-PS $Identity.name
    $publisherId=Quote-PS $Identity.publisherId
    $command=switch($Scope){
        'provisioned'{'Get-AppxProvisionedPackage -Online -ErrorAction Stop'}
        'allUsers'{"Get-AppxPackage -AllUsers -Name $name -PackageTypeFilter Bundle -ErrorAction Stop"}
        'user'{"Get-AppxPackage -Name $name -PackageTypeFilter Bundle -ErrorAction Stop"}
    }
    $evidence=if($Scope -eq 'provisioned'){' -Provisioned'}else{' -BundleQuery'}
    '@('+ $command +' | ForEach-Object { ConvertFrom-FactoryBundleRecord $_ '+$name+' '+$publisherId+$evidence+' })'
}
function Get-FactoryBundleQuery($Identity){
    $scope=if($Identity['context'] -eq 'user'){'user'}else{'provisioned'}
    (Get-FactoryBundleRecordReader)+'$versions = @('+(Get-FactoryBundleRecordsExpression $Identity $scope)+' | ForEach-Object { [string]$_.version })'
}
function New-FactoryBundleRules($Identity,[string]$MarkerId='',[int]$FailedUpdateDays=7,[string]$VerifyRemovalVersion='',[string]$RecoveryVersion=$Identity.version){
    $scope=if($Identity['context'] -eq 'user'){'user'}else{'machine'}
    New-FactoryVersionRules (Get-FactoryBundleQuery $Identity) $Identity.version -Context $scope -MarkerId $MarkerId -FailedUpdateDays $FailedUpdateDays -VerifyRemovalVersion $VerifyRemovalVersion -BundleQuery -RecoveryVersion $RecoveryVersion
}
function Get-FactoryBundleCommands($Identity,[string]$InstallerName,[string]$MarkerId,[ValidateSet('le','lt')][string]$Comparison){
    $beforeRemoval=if($Comparison -eq 'lt'){'Start-FactoryPreviousVersionRemoval; '}else{''}
    $library=Get-FactoryBundleRecordReader
    $version=Quote-PS $Identity.version
    if($Identity['context'] -eq 'user'){
        $current=Get-FactoryBundleRecordsExpression $Identity user
        $install=New-FactoryUserMsixInstallScript $Identity $InstallerName
        $uninstall=$library+@"
`$registered = $current
`$registered | Where-Object { `$_.version -$Comparison [version]$version } | ForEach-Object { ${beforeRemoval}Remove-AppxPackage -Package `$_.fullName -ErrorAction Stop }
"@
    }else{
        $current=Get-FactoryBundleRecordsExpression $Identity provisioned
        $registered=Get-FactoryBundleRecordsExpression $Identity allUsers
        $install=@"
Add-AppxProvisionedPackage -Online -PackagePath (Join-Path `$adtSession.DirFiles $(Quote-PS $InstallerName)) -SkipLicense -ErrorAction Stop | Out-Null
"@
        $uninstall=$library+@"
`$provisioned = $current
`$registered = $registered
`$registered | Where-Object { `$_.version -$Comparison [version]$version } | ForEach-Object { ${beforeRemoval}Remove-AppxPackage -AllUsers -Package `$_.fullName -ErrorAction Stop }
`$provisioned | Where-Object { `$_.version -$Comparison [version]$version } | ForEach-Object { ${beforeRemoval}Remove-AppxProvisionedPackage -Online -AllUsers -PackageName `$_.fullName -ErrorAction Stop | Out-Null }
"@
    }
    $rules=New-FactoryBundleRules $Identity $MarkerId
    @{
        install=$library+'[void]'+$current+"`r`n"+$install
        uninstall=$uninstall
        rules=@{detection=$rules.detection;requirement=$rules.requirement;updatesSupported=$true}
    }
}
function New-FactoryBundleUpgradeGuard($Identity){
    $query=Get-FactoryBundleQuery $Identity
    $uninstall=(Get-FactoryBundleCommands $Identity '' '' lt).uninstall
    $target=Quote-PS $Identity.version
    $query+@"

if (@(`$versions | Where-Object { [version]`$_ -gt [version]$target }).Count) { throw 'The installed application is newer than this installer.' }
$uninstall
"@
}
function Get-FactoryMsixQuery($Identity){
    if($Identity['isBundle']){return Get-FactoryBundleQuery $Identity}
    if($Identity.context -eq 'user'){return Get-FactoryUserMsixQuery $Identity}
    # Provisioning is the machine-wide contract. Per-user registrations follow at sign-in.
    @"
`$versions = @(Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object {
    `$_.DisplayName -eq $(Quote-PS $Identity.name) -and
    `$_.PackageName -match $(Quote-PS ('_'+$Identity.architecture+'_.*_'+$Identity.publisherId+'$'))
} | ForEach-Object { [string]`$_.Version })
"@
}
function Get-FactoryMsixCommands($Identity,[string]$InstallerName,[string]$MarkerId='',[ValidateSet('le','lt')][string]$UninstallComparison='le'){
    if($Identity['isBundle']){return Get-FactoryBundleCommands $Identity $InstallerName $MarkerId $UninstallComparison}
    if($Identity.context -eq 'user'){return Get-FactoryUserMsixCommands $Identity $InstallerName $MarkerId $UninstallComparison}
    $query=Get-FactoryMsixQuery $Identity
    $beforeRemoval=if($UninstallComparison -eq 'lt'){'Start-FactoryPreviousVersionRemoval; '}else{''}
    $install=@"
Add-AppxProvisionedPackage -Online -PackagePath (Join-Path `$adtSession.DirFiles $(Quote-PS $InstallerName)) -SkipLicense -ErrorAction Stop | Out-Null
"@
    $uninstall=@"
Get-AppxPackage -AllUsers -Name $(Quote-PS $Identity.name) -ErrorAction Stop | Where-Object {
    `$_.Name -eq $(Quote-PS $Identity.name) -and `$_.Publisher -eq $(Quote-PS $Identity.publisher) -and
    `$_.Architecture.ToString() -eq $(Quote-PS $Identity.architecture) -and [version]`$_.Version -$UninstallComparison [version]$(Quote-PS $Identity.version)
} | ForEach-Object { ${beforeRemoval}Remove-AppxPackage -AllUsers -Package `$_.PackageFullName -ErrorAction Stop }
Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object {
    `$_.DisplayName -eq $(Quote-PS $Identity.name) -and `$_.PackageName -match $(Quote-PS ('_'+$Identity.architecture+'_.*_'+$Identity.publisherId+'$')) -and [version]`$_.Version -$UninstallComparison [version]$(Quote-PS $Identity.version)
} | ForEach-Object { ${beforeRemoval}Remove-AppxProvisionedPackage -Online -AllUsers -PackageName `$_.PackageName -ErrorAction Stop | Out-Null }
"@
    $rules=New-FactoryVersionRules $query $Identity.version -MarkerId $MarkerId
    @{install=$install;uninstall=$uninstall;rules=@{detection=$rules.detection;requirement=$rules.requirement;updatesSupported=$true}}
}
function Prepare-FactoryUserMsixDependencies($Recipe,$Identity,[string]$Files){
    $index=0
    foreach($dependency in @($Recipe.msixDependencies | Where-Object {$_})){
        if($dependency.uri){
            $extension=[IO.Path]::GetExtension(([uri]$dependency.uri).AbsolutePath).ToLowerInvariant()
            if($extension -notin @('.msix','.appx')){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message 'MSIX dependency downloads must be standalone MSIX/APPX packages; bundle-only dependencies are unsupported.'}
            $relative='MsixDependencies/dependency-'+$index+$extension
            $path=Join-Path $Files $relative
            New-Item -ItemType Directory -Path (Split-Path $path -Parent) -Force | Out-Null
            Receive-FactoryFile ([string]$dependency.uri) $path $Recipe.allowedHosts
        }else{
            $relative=[string]$dependency.path
            if(-not $relative -or $relative -match '^[\\/]|:|\.\.|[\r\n]' -or [IO.Path]::GetExtension($relative) -notin @('.msix','.appx')){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message 'MSIX dependencies need safe relative standalone MSIX/APPX paths.'}
            $path=[IO.Path]::GetFullPath((Join-Path $Files $relative))
            if(-not $path.StartsWith([IO.Path]::GetFullPath($Files)+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'MSIX dependency path escapes the package'}
        }
        $index++
        if(-not (Test-Path -LiteralPath $path -PathType Leaf)){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message ('Declared MSIX dependency is missing: '+$relative)}
        if($dependency.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $dependency.sha256){throw 'MSIX dependency SHA256 differs from its declaration'}
        $signature=Get-AuthenticodeSignature -LiteralPath $path
        if($signature.Status -ne 'Valid'){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message ('MSIX dependencies require valid publisher signatures: '+$relative)}
        try{$dependencyIdentity=Read-FactoryMsix $path -Dependency}catch{New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message ('MSIX dependencies require standalone packages: '+$_.Exception.Message)}
        Assert-FactoryMsixPublisher $dependencyIdentity $signature
        if($dependencyIdentity.architecture -notin @('neutral',$Recipe.architecture)){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message 'MSIX dependency architecture differs from the profile'}
        if(-not @($Identity.dependencies | Where-Object {$_.name -eq $dependencyIdentity.name -and $_.publisher -eq $dependencyIdentity.publisher -and [version]$dependencyIdentity.version -ge [version]$_.minVersion}).Count){throw 'MSIX dependency does not match a declared package dependency and minimum version'}
        $relative
    }
}
function New-FactoryUserMsixInstallScript($Identity,[string]$InstallerName){
    $dependencies=@($Identity.dependencyPaths | ForEach-Object {'(Join-Path $adtSession.DirFiles '+(Quote-PS $_)+')'})
    $dependencyArgument=if($dependencies.Count){' -DependencyPath @('+($dependencies -join ', ')+')'}else{''}
    @"
try {
    Add-AppxPackage -Path (Join-Path `$adtSession.DirFiles $(Quote-PS $InstallerName))$dependencyArgument -ErrorAction Stop
} catch {
    throw [InvalidOperationException]::new(('Current-user MSIX/APPX registration failed. Enable app sideloading and ensure Windows trusts the package publisher and dependency publishers. Windows reported: ' + `$_.Exception.Message), `$_.Exception)
}
"@
}
function Get-FactoryUserMsixQuery($Identity){
    $family=$Identity.name+'_'+$Identity.publisherId
    @"
`$versions = @(Get-AppxPackage -Name $(Quote-PS $Identity.name) -ErrorAction Stop | Where-Object {
    `$_.PackageFamilyName -eq $(Quote-PS $family) -and
    `$_.Architecture.ToString() -eq $(Quote-PS $Identity.architecture)
} | ForEach-Object { [string]`$_.Version })
"@
}
function Get-FactoryUserMsixCommands($Identity,[string]$InstallerName,[string]$MarkerId='',[ValidateSet('le','lt')][string]$UninstallComparison='le'){
    $query=Get-FactoryUserMsixQuery $Identity
    $beforeRemoval=if($UninstallComparison -eq 'lt'){'Start-FactoryPreviousVersionRemoval; '}else{''}
    $install=New-FactoryUserMsixInstallScript $Identity $InstallerName
    $family=$Identity.name+'_'+$Identity.publisherId
    $uninstall=@"
Get-AppxPackage -Name $(Quote-PS $Identity.name) -ErrorAction Stop | Where-Object {
    `$_.PackageFamilyName -eq $(Quote-PS $family) -and
    `$_.Architecture.ToString() -eq $(Quote-PS $Identity.architecture) -and [version]`$_.Version -$UninstallComparison [version]$(Quote-PS $Identity.version)
} | ForEach-Object { ${beforeRemoval}Remove-AppxPackage -Package `$_.PackageFullName -ErrorAction Stop }
"@
    $rules=New-FactoryVersionRules $query $Identity.version -Context user -MarkerId $MarkerId
    @{install=$install;uninstall=$uninstall;rules=@{detection=$rules.detection;requirement=$rules.requirement;updatesSupported=$true}}
}
