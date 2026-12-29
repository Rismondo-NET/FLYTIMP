function Split-FactoryUninstallCommand([string]$Command){
    $command=[Environment]::ExpandEnvironmentVariables($Command.Trim())
    if($command -match '[\r\n\x00]'){throw 'The registered uninstall command cannot contain control characters.'}
    $file='';$arguments=''
    if($command -match '^"([^"\r\n]+\.exe)"\s*(.*)$'){$file=$Matches[1];$arguments=$Matches[2]}
    else{
        if($command -notmatch '^[A-Za-z]:\\'){throw 'The registered uninstall executable must use an absolute local path.'}
        $ends=@([regex]::Matches($command,'(?i)\.exe(?=\s|$)'))
        for($i=$ends.Count-1;$i -ge 0;$i--){$end=$ends[$i].Index+4;$candidate=$command.Substring(0,$end)
            if($candidate -notmatch '["<>|]' -and (Test-Path -LiteralPath $candidate -PathType Leaf)){$file=$candidate;$arguments=$command.Substring($end).TrimStart();break}
        }
    }
    if($file -notmatch '^[A-Za-z]:\\' -or $file.Substring(2) -match ':'){throw 'The registered uninstall executable must use an absolute local path to an existing file.'}
    if(-not (Test-Path -LiteralPath $file -PathType Leaf)){throw 'The registered uninstall executable does not exist.'}
    @{file=$file;arguments=$arguments}
}
function Get-FactoryAutomaticUninstallMachine($Identities,[string]$Architecture,[string]$InstallerType,[string]$AdditionalArguments){
    # Removal deliberately uses exact names/product codes. Detection's relaxed name
    # normalization must never select another edition or release for removal.
    $entries=@(Get-FactoryInstalledEntries | Where-Object {
        $entry=$_
        @($Identities | Where-Object {
            if($_.productCode){$_.productCode -ieq $entry.key -and (-not $_.publisher -or $_.publisher.Trim() -ieq $entry.publisher.Trim())}
            else{$_.name -and $_.publisher -and $_.name.Trim() -ieq $entry.name.Trim() -and $_.publisher.Trim() -ieq $entry.publisher.Trim()}
        }).Count -gt 0
    })
    $entries=@(foreach($entry in $entries){
        $verified=@(Get-FactoryRegisteredVersions -Identities @(@{name=$entry.name;publisher=$entry.publisher}) -Architecture $Architecture -Entries @($entry))
        if($verified.Count){$entry}
    })
    if($entries.Count -ne 1){throw ('Automatic uninstall requires one exact installed application and architecture match; found '+$entries.Count+'. Configure an uninstall override for this application.')}
    $entry=$entries[0]
    if($entry.windowsInstaller -eq 1 -and $entry.key -match '^\{[a-fA-F0-9-]{36}\}$'){
        return @{file=(Join-Path $env:WINDIR 'System32\msiexec.exe');arguments=('/x '+$entry.key+' /qn /norestart '+$AdditionalArguments).Trim()}
    }
    $command=[string]$entry.quietUninstall
    $extra=$AdditionalArguments
    if(-not $command){
        # Only use engine defaults supplied by this installer variant's manifest.
        $silent=switch($InstallerType){'inno' {'/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'} 'nullsoft' {'/S'} 'burn' {'/quiet /norestart'} default {''}}
        if(-not $silent){throw 'This application has no registered quiet uninstall command. Select Use packaged installer or configure a documented uninstall command.'}
        $command=[string]$entry.uninstall
        $extra=($silent+' '+$extra).Trim()
    }
    $parsed=Split-FactoryUninstallCommand $command
    @{file=$parsed.file;arguments=($parsed.arguments+' '+$extra).Trim()}
}

function Add-FactoryPreviousRemovalResolution([string]$Resolution){
    @"
try {
$Resolution
} catch {
    Write-ADTLogEntry -Message ('Previous version removal skipped; installing in place. ' + `$_.Exception.Message) -Severity 2
    return
}
Start-FactoryPreviousVersionRemoval
"@+"`r`n"
}
function Get-FactoryProductVersionLines([string]$Name){
    # Use the same version tokens and trailing locale/architecture suffix as product-name detection.
    $name=$Name.Trim() -replace '(?i)\s*\((?:(?:x86|x64|arm64|32-bit|64-bit)(?:\s+[a-z]{2}(?:-[a-z]{2})?)?|[a-z]{2}-[a-z]{2})\)\s*$',''
    foreach($token in [regex]::Matches($name,'(?i)(?<!\S)v?(\d+)\.(\d+)(?:\.\d+){0,2}(?!\S)')){
        ($token.Groups[1].Value -replace '^0+(?=\d)','')+'.'+($token.Groups[2].Value -replace '^0+(?=\d)','')
    }
}
function Find-FactoryPreviousUninstallIdentity($Identities,[string]$Architecture,[version]$Target,[string]$Context){
    $scope=@{};if($Context -eq 'user'){$scope.Context='user'}
    $entries=@(foreach($entry in @(Get-FactoryInstalledEntries @scope)){
        $name=Convert-FactoryProductName $entry.name
        if(-not $name -or -not $entry.publisher -or -not $entry.key){continue}
        $publisher=$entry.publisher.Trim()
        $matchesByName=@($Identities | Where-Object {$_.name -eq $name -and $_.publisher -ieq $publisher})
        if(-not $matchesByName.Count){continue}
        $incomingLines=@($matchesByName | ForEach-Object {$_.lines} | Where-Object {$_} | Sort-Object -Unique)
        $installedLines=@(Get-FactoryProductVersionLines $entry.name | Sort-Object -Unique)
        if($incomingLines.Count -and $installedLines.Count -and (Compare-Object $incomingLines $installedLines)){continue}
        $exact=@{name=$entry.name;publisher=$publisher;productCode=$entry.key}
        $versions=@(Get-FactoryRegisteredVersions -Identities @($exact) -Architecture $Architecture -Entries @($entry) @scope)
        if($versions.Count){@{identity=$exact;versions=$versions}}
    })
    if($entries.Count -ne 1){throw 'No unique installed registration matches the previous product and architecture.'}
    foreach($version in $entries[0].versions){
        $installed=Convert-InstalledVersion $version
        if(-not $installed -or $installed -ge $Target){throw 'The matching registration is not a verified older version.'}
    }
    $entries[0].identity
}
function New-FactoryAutomaticUninstall($Recipe,$Release,[switch]$PreviousVersion){
    $identities=@()
    if($PreviousVersion){
        $identities=@(Get-FactoryDetectionIdentities $Recipe $null $Release | Where-Object {$_.name -and $_.publisher} | ForEach-Object {
            @{name=(Convert-FactoryProductName $_.name);publisher=$_.publisher.Trim();lines=@(Get-FactoryProductVersionLines $_.name)}
        })
    }else{
        foreach($entry in @($Release.appsAndFeaturesEntries)){
            if($entry.ProductCode -or ($entry.DisplayName -and $entry.Publisher)){
                $identities+=@{productCode=[string]$entry.ProductCode;name=[string]$entry.DisplayName;publisher=[string]$entry.Publisher}
            }
        }
        if(-not $identities.Count){$identities+=@{productCode=[string]$Release.productCode;name=[string]$Recipe.name;publisher=[string]$Recipe.publisher}}
    }
    $context=if($Recipe.installContext -eq 'user'){'user'}else{'machine'}
    $script=''
    if($context -eq 'user'){foreach($name in @('Test-FactoryTokenElevated','Assert-FactoryUserUninstallCommandAllowed','Get-FactoryMsiProductValue','Get-FactoryUserMsiProducts','Get-FactoryUserMsiUninstall')){$script+='function '+$name+' {'+(Get-FactoryDetectionFunction $name -Context user)+"}`r`n"}}
    foreach($name in @('Convert-FactoryArchitecture','Get-FactoryPEArchitecture','Get-FactoryMsiArchitecture','Test-FactoryArchitectureMatch','Convert-FactoryProductName','Get-FactoryInstalledEntries','Get-FactoryDependencyProviders','Get-FactoryInstalledMsiEvidence','Get-FactoryBundleVersions','Get-FactoryRegisteredVersions','Split-FactoryUninstallCommand','Get-FactoryAutomaticUninstall')){$script+='function '+$name+' {'+(Get-FactoryDetectionFunction $name -Context $context)+"}`r`n"}
    $script+="`$FactoryRegisteredProducts = "+(ConvertTo-FactoryJsonExpression @(Get-FactoryRegisteredProductData $identities))+"`r`n"
    $architecture=Get-FactoryInstalledArchitectureExpression $Recipe $Release
    $scope=if($context -eq 'user'){' -Context user'}else{''}
    $arguments=' -Architecture '+$architecture+' -InstallerType '+(Quote-PS $Release.installerType)+' -AdditionalArguments '+(Quote-PS $Recipe.uninstallArgs)+$scope
    if($PreviousVersion){
        foreach($name in @('Get-FactoryProductVersionLines','Find-FactoryPreviousUninstallIdentity')){$script+='function '+$name+' {'+(Get-FactoryDetectionFunction $name)+"`r`n}`r`n"}
        $script+="`$factoryPreviousIdentities = "+(ConvertTo-FactoryJsonExpression @($identities))+"`r`n"
        $script+=Add-FactoryPreviousRemovalResolution @"
`$factoryPreviousIdentity = Find-FactoryPreviousUninstallIdentity `$factoryPreviousIdentities $architecture `$factoryUpgradeTarget $(Quote-PS $context)
`$factoryUninstall = Get-FactoryAutomaticUninstall -Identities @(`$factoryPreviousIdentity)$arguments
"@
    }else{
        $script+="`$factoryUninstall = Get-FactoryAutomaticUninstall -Identities ("+(ConvertTo-FactoryJsonExpression @($identities))+')'+$arguments+"`r`n"
    }
    if($context -eq 'user'){return (Add-FactoryUserUninstallGuard ($script+'Start-ADTProcess -FilePath $factoryUninstall.file -ArgumentList $factoryUninstall.arguments'))}
    $script+'Start-ADTProcess -FilePath $factoryUninstall.file -ArgumentList $factoryUninstall.arguments'
}

function Get-FactoryAutomaticUninstallUser($Identities,[string]$Architecture,[string]$InstallerType,[string]$AdditionalArguments,[string]$Context='user',$Entries=$null,$Installer=$null,[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[bool]$Elevated=(Test-FactoryTokenElevated)){
    # Removal deliberately uses exact names/product codes. Detection's relaxed name
    # normalization must never select another edition or release for removal.
    if($null -eq $Entries){$Entries=@(Get-FactoryInstalledEntries -Context user)}
    $entries=@($Entries | Where-Object {
        $entry=$_
        if(($entry.context -and $entry.context -ne 'user') -or ($entry.userSid -and $entry.userSid -ne $UserSid)){return $false}
        @($Identities | Where-Object {
            if($_.productCode){$_.productCode -ieq $entry.key -and (-not $_.publisher -or $_.publisher.Trim() -ieq $entry.publisher.Trim())}
            else{$_.name -and $_.publisher -and $_.name.Trim() -ieq $entry.name.Trim() -and $_.publisher.Trim() -ieq $entry.publisher.Trim()}
        }).Count -gt 0
    })
    $entries=@(foreach($entry in $entries){
        $verified=@(Get-FactoryRegisteredVersions -Identities @(@{name=$entry.name;publisher=$entry.publisher}) -Architecture $Architecture -Entries @($entry) -Context user -Installer $Installer -UserSid $UserSid)
        if($verified.Count){$entry}
    })
    if($entries.Count -ne 1){throw ('Automatic uninstall requires one exact installed application and architecture match; found '+$entries.Count+'. Configure an uninstall override for this application.')}
    $entry=$entries[0]
    if($entry.windowsInstaller -eq 1 -and $entry.key -match '^\{[a-fA-F0-9-]{36}\}$'){
        return Get-FactoryUserMsiUninstall -ProductCode $entry.key -Architecture $Architecture -AdditionalArguments $AdditionalArguments -Installer $Installer -UserSid $UserSid
    }
    Assert-FactoryUserUninstallCommandAllowed -Elevated $Elevated
    $command=[string]$entry.quietUninstall
    $extra=$AdditionalArguments
    if(-not $command){
        # Only use engine defaults supplied by this installer variant's manifest.
        $silent=switch($InstallerType){'inno' {'/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'} 'nullsoft' {'/S'} 'burn' {'/quiet /norestart'} default {''}}
        if(-not $silent){throw 'This application has no registered quiet uninstall command. Select Use packaged installer or configure a documented uninstall command.'}
        $command=[string]$entry.uninstall
        $extra=($silent+' '+$extra).Trim()
    }
    $parsed=Split-FactoryUninstallCommand $command
    @{file=$parsed.file;arguments=($parsed.arguments+' '+$extra).Trim()}
}
function Get-FactoryAutomaticUninstall($Identities,[string]$Architecture,[string]$InstallerType,[string]$AdditionalArguments,[ValidateSet('machine','user')][string]$Context='machine',$Entries=$null,$Installer=$null,[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[bool]$Elevated=(Test-FactoryTokenElevated)){
    if($Context -eq 'user'){Get-FactoryAutomaticUninstallUser $Identities $Architecture $InstallerType $AdditionalArguments -Entries $Entries -Installer $Installer -UserSid $UserSid -Elevated $Elevated}
    else{Get-FactoryAutomaticUninstallMachine $Identities $Architecture $InstallerType $AdditionalArguments}
}
function Get-FactoryUserMsiUninstall([string]$ProductCode,[string]$Architecture,[string]$AdditionalArguments,$Installer=$null,[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)){
    $products=@(Get-FactoryUserMsiProducts -ProductCode $ProductCode -Installer $Installer -UserSid $UserSid | Where-Object {Test-FactoryArchitectureMatch (Get-FactoryMsiArchitecture $_.localPackage) $Architecture})
    if($products.Count -ne 1){throw ('User MSI uninstall requires one installed product in the executing user context; found '+$products.Count)}
    # Keep maintenance in the selected user's installation context, including for an elevated caller.
    # Do not let PSADT's machine application inventory decide whether this product is installed.
    $code=([guid]$products[0].productCode).ToString('B').ToUpperInvariant()
    # Get-ADTConfig returns the session's expanded endpoint paths, including the user MSI log folder.
    $logPath=[string](Get-ADTConfig).MSI.LogPath
    if(-not [IO.Path]::IsPathRooted($logPath) -or $logPath -match '["\r\n]'){throw 'The session MSI log folder must be an absolute endpoint path'}
    [void][IO.Directory]::CreateDirectory($logPath)
    $logFile=Join-Path $logPath ('Uninstall-'+$code.Trim('{}')+'-'+[guid]::NewGuid().ToString('N')+'.log')
    @{file=(Join-Path $env:WINDIR 'System32\msiexec.exe');arguments=('/x '+$code+' /qn /norestart '+$AdditionalArguments+' /L*V "'+$logFile+'" ALLUSERS="" MSIINSTALLPERUSER=1').Trim();context=$products[0].context;userSid=$products[0].userSid}
}
function New-FactoryUserMsiUninstall($Recipe,$Msi){
    $script=''
    foreach($name in @('Convert-FactoryArchitecture','Get-FactoryMsiArchitecture','Test-FactoryArchitectureMatch','Get-FactoryMsiProductValue','Get-FactoryUserMsiProducts','Get-FactoryUserMsiUninstall')){$script+='function '+$name+' {'+(Get-FactoryDetectionFunction $name -Context user)+"}`r`n"}
    $script+'$factoryUninstall = Get-FactoryUserMsiUninstall -ProductCode '+(Quote-PS $Msi.ProductCode)+' -Architecture '+(Quote-PS $Recipe.architecture)+' -AdditionalArguments '+(Quote-PS $Recipe.uninstallArgs)+"`r`n"+'Start-ADTProcess -FilePath $factoryUninstall.file -ArgumentList $factoryUninstall.arguments'
}
function Get-FactoryUserRegistryUninstall([string]$Key,[string]$AdditionalArguments,[string]$Architecture,$Installer=$null,[string]$UserSid=([Security.Principal.WindowsIdentity]::GetCurrent().User.Value),[bool]$Elevated=(Test-FactoryTokenElevated)){
    $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Default)
    try{
        $entry=$base.OpenSubKey(($Key -replace '^SOFTWARE\\WOW6432Node\\','SOFTWARE\'))
        if(-not $entry){throw 'No uninstall registration for the executing user'}
        try{$command=[string]$entry.GetValue('QuietUninstallString');$msi=$entry.GetValue('WindowsInstaller') -eq 1}finally{$entry.Dispose()}
    }finally{$base.Dispose()}
    if($msi){
        $productCode=($Key -split '\\')[-1]
        if($productCode -notmatch '^\{[a-fA-F0-9-]{36}\}$'){throw 'User MSI registry key has no product identity'}
        return Get-FactoryUserMsiUninstall $productCode $Architecture $AdditionalArguments -Installer $Installer -UserSid $UserSid
    }
    Assert-FactoryUserUninstallCommandAllowed -Elevated $Elevated
    if(-not $command){throw 'No quiet uninstall command registered; configure an explicit uninstall executable in the recipe.'}
    $parsed=Split-FactoryUninstallCommand $command
    @{file=$parsed.file;arguments=($parsed.arguments+' '+$AdditionalArguments).Trim()}
}
function New-FactoryUserRegistryUninstall($Recipe,[switch]$PreviousVersion){
    $script=''
    foreach($name in @('Test-FactoryTokenElevated','Assert-FactoryUserUninstallCommandAllowed','Split-FactoryUninstallCommand','Convert-FactoryArchitecture','Get-FactoryMsiArchitecture','Test-FactoryArchitectureMatch','Get-FactoryMsiProductValue','Get-FactoryUserMsiProducts','Get-FactoryUserMsiUninstall','Get-FactoryUserRegistryUninstall')){$script+='function '+$name+' {'+(Get-FactoryDetectionFunction $name -Context user)+"}`r`n"}
    $resolution='$factoryUninstall = Get-FactoryUserRegistryUninstall -Key '+(Quote-PS $Recipe.uninstallRegistryKey)+' -Architecture '+(Quote-PS $Recipe.architecture)+' -AdditionalArguments '+(Quote-PS $Recipe.uninstallArgs)
    if($PreviousVersion){$resolution=Add-FactoryPreviousRemovalResolution $resolution}else{$resolution+="`r`n"}
    Add-FactoryUserUninstallGuard ($script+$resolution+'Start-ADTProcess -FilePath $factoryUninstall.file -ArgumentList $factoryUninstall.arguments')
}

function Test-FactoryTokenElevated {
    # Verified on the implementation host with UAC enabled: this role check matched
    # TokenElevation for both the filtered current token (false) and linked full token (true).
    # IsInRole checks enabled token membership, not the account's unelevated group list.
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    try{
        $principal=New-Object Security.Principal.WindowsPrincipal $identity
        $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    }finally{$identity.Dispose()}
}
function Assert-FactoryUserUninstallCommandAllowed([bool]$Elevated=(Test-FactoryTokenElevated)){
    if($Elevated){
        $exception=New-Object System.InvalidOperationException 'An elevated user-context deployment cannot run an uninstall command from HKCU. Use the packaged installer or a custom uninstall script for users who are local administrators.'
        $exception.Data['FactoryCode']='USER_CONTEXT_ELEVATED_UNINSTALL_REFUSED'
        throw $exception
    }
}
function Add-FactoryUserUninstallGuard([string]$Script){
    "try {`r`n"+$Script+@"

} catch {
    if (`$_.Exception.Data['FactoryCode'] -ne 'USER_CONTEXT_ELEVATED_UNINSTALL_REFUSED') { throw }
    Write-ADTLogEntry -Message ('USER_CONTEXT_ELEVATED_UNINSTALL_REFUSED: ' + `$_.Exception.Message) -Severity 3
    Close-ADTSession -ExitCode 69042
    return
}
"@
}
