function Quote-PS([string]$Value) { "'"+[Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($Value)+"'" }
function New-FactoryError([string]$Code,[string]$Message,$CandidateCount=$null){
    $exception=New-Object System.Exception $Message
    $exception.Data['FactoryCode']=$Code
    if($null -ne $CandidateCount){$exception.Data['FactoryCandidateCount']=[int]$CandidateCount}
    throw $exception
}
function ConvertTo-FactoryJsonExpression($Value){
    $json=ConvertTo-Json -InputObject $Value -Depth 32 -Compress
    $encoded=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$encoded')) | ConvertFrom-Json"
}
function Get-FactoryScriptEvidence([string]$Source){
    @(Get-ChildItem -LiteralPath $Source -Recurse -File | Where-Object {$_.Extension -in @('.ps1','.psm1','.psd1')} | Sort-Object FullName | ForEach-Object {
        @{path=$_.FullName.Substring($Source.Length+1).Replace('\','/');sha256=(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash}
    })
}
function Convert-FactoryNumericVersion([string]$Value){
    if($Value -notmatch '^\s*v?([0-9]+(?:\.[0-9]+)+)'){return}
    $parts=$Matches[1].Split('.')
    if($parts.Count -gt 4){return}
    while($parts.Count -lt 4){$parts+=0}
    $version=$null
    if([version]::TryParse(($parts -join '.'),[ref]$version)){$version}
}
function Convert-FactoryVersion([string]$Value){
    $version=if($Value -match '^\s*v?[0-9]+(?:\.[0-9]+){1,3}\s*$'){Convert-FactoryNumericVersion $Value}
    if(-not $version){throw 'This release version needs custom detection or a different installer source.'}
    $version
}
. (Join-Path $PSScriptRoot 'InstallerIcon.ps1')
. (Join-Path $PSScriptRoot 'SignerTrust.ps1')
. (Join-Path $PSScriptRoot 'BuildCatalogue.ps1')
. (Join-Path $PSScriptRoot 'Detection.ps1')
. (Join-Path $PSScriptRoot 'AutomaticUninstall.ps1')
. (Join-Path $PSScriptRoot 'Architecture.ps1')
. (Join-Path $PSScriptRoot 'Msix.ps1')
. (Join-Path $PSScriptRoot 'Customization.ps1')
. (Join-Path $PSScriptRoot 'DesktopShortcuts.ps1')
. (Join-Path $PSScriptRoot 'CodeSigning.ps1')
. (Join-Path $PSScriptRoot 'InstallerControls.ps1')
. (Join-Path $PSScriptRoot 'InstallerLogging.ps1')
. (Join-Path $PSScriptRoot 'InstallationContext.ps1')
. (Join-Path $PSScriptRoot 'StaticInstallerChecks.ps1')
. (Join-Path $PSScriptRoot 'RunningAppPolicy.ps1')
. (Join-Path $PSScriptRoot 'UpdateResilience.ps1')
. (Join-Path $PSScriptRoot 'CustomSources.ps1')
. (Join-Path $PSScriptRoot 'Patch.ps1')
. (Join-Path $PSScriptRoot 'Branding.ps1')
function Resolve-FactoryDownloadUri([string]$Url,[string[]]$AllowedHosts,[bool]$AllowHttpUpgrade=$true){
    $uri=$null
    if(-not [uri]::TryCreate($Url,[UriKind]::Absolute,[ref]$uri)){throw 'Download URL must be an absolute HTTPS URL'}
    if($uri.UserInfo){throw 'Download URL must not contain credentials'}
    if($uri.Scheme -eq 'http' -and $AllowHttpUpgrade){
        if($uri.Port -ne 80){throw 'HTTP source URLs can only be upgraded from the default port 80 to HTTPS port 443'}
        # Old provider metadata may advertise HTTP. Never send that HTTP request or fall back to it.
        $secure=[UriBuilder]::new($uri);$secure.Scheme='https';$secure.Port=443;$uri=$secure.Uri
    }
    if($uri.Scheme -ne 'https'){throw 'Download requires HTTPS; redirects to HTTP or other protocols are not allowed'}
    if($uri.Port -ne 443){throw 'Download requires HTTPS on port 443'}
    if($uri.DnsSafeHost -notin $AllowedHosts){
        # SourceForge's download service chooses/falls back between mirrors. A profile that
        # approves the service or one mirror approves that network, not project subdomains.
        # https://sourceforge.net/p/forge/documentation/Downloading%20files%20via%20the%20command%20line/
        $sourceForge='\A(?:sourceforge\.net|downloads\.sourceforge\.net|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.dl\.sourceforge\.net)\z'
        $sourceForgeApproved=$uri.DnsSafeHost -match $sourceForge -and @($AllowedHosts | Where-Object {$_ -match $sourceForge}).Count -gt 0
        if(-not $sourceForgeApproved){throw "Download host is not approved: $($uri.DnsSafeHost)"}
    }
    return $uri
}
# The icon is fetched from the host the reviewed recipe names, exactly as the installer is fetched from
# the recipe's approved hosts. The catalogue's GitHub hosts stay approved because its icons redirect
# between them. Transport, private-address, redirect, size and PNG checks are unchanged.
function Get-FactoryIconHosts([string]$Url){
    $approved=@('raw.githubusercontent.com','github.com','objects.githubusercontent.com')
    $uri=$null
    if([uri]::TryCreate($Url,[UriKind]::Absolute,[ref]$uri) -and $uri.Scheme -eq 'https' -and -not $uri.UserInfo -and $uri.DnsSafeHost -notin $approved){$approved+=$uri.DnsSafeHost}
    return $approved
}
# A host that is limiting requests (429) or briefly unavailable (502-504) is asked again after the delay
# it names in Retry-After, or 5 and then 10 seconds, at most three attempts and a minute per wait.
# Returns the seconds to wait, or nothing when the download fails now.
function Get-FactoryDownloadRetryDelay([int]$Status,[string]$RetryAfter,[int]$Attempt){
    if($Status -notin @(429,502,503,504) -or $Attempt -ge 3){return}
    $seconds=0;$date=[DateTimeOffset]::MinValue
    if(-not [int]::TryParse($RetryAfter,[ref]$seconds) -and $RetryAfter -and [DateTimeOffset]::TryParse($RetryAfter,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal,[ref]$date)){$seconds=[int][Math]::Ceiling(($date-[DateTimeOffset]::UtcNow).TotalSeconds)}
    if($seconds -le 0){$seconds=5*$Attempt}
    [Math]::Min(60,$seconds)
}
# Names what failed to download, so an icon host limiting requests is not reported as a missing installer.
function Get-FactoryDownloadFailure([string]$Label,[int]$Status,[string]$HostName,[int]$Attempts){
    $hint=if($Status -in @(404,410)){if($Label -eq 'Icon'){'The icon is missing at the URL in the recipe. Correct the icon URL or upload a PNG.'}else{'The installer is missing at the URL supplied by the source. Refresh catalogue sources, then check the source and retry. If it still fails, the provider must correct its download metadata.'}}
        elseif($Status -in @(429,502,503,504)){"The host was still refusing requests after $Attempts attempts. Retry later."}
        else{'Check source availability and retry.'}
    "$Label download returned HTTP $Status from $HostName. $hint"
}
function Test-FactoryPublicAddress([Net.IPAddress]$Address){
    if([Net.IPAddress]::IsLoopback($Address)){return $false}
    $bytes=$Address.GetAddressBytes()
    if($Address.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork){
        if($bytes[0] -in @(0,10,127) -or $bytes[0] -ge 224 -or ($bytes[0] -eq 100 -and $bytes[1] -ge 64 -and $bytes[1] -le 127) -or
            ($bytes[0] -eq 169 -and $bytes[1] -eq 254) -or ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or
            ($bytes[0] -eq 192 -and ($bytes[1] -eq 168 -or ($bytes[1] -eq 0 -and $bytes[2] -in @(0,2)) -or ($bytes[1] -eq 88 -and $bytes[2] -eq 99))) -or
            ($bytes[0] -eq 198 -and ($bytes[1] -in @(18,19) -or ($bytes[1] -eq 51 -and $bytes[2] -eq 100))) -or ($bytes[0] -eq 203 -and $bytes[1] -eq 0 -and $bytes[2] -eq 113)){return $false}
        return $true
    }
    if($Address.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetworkV6 -or $Address.IsIPv4MappedToIPv6 -or ($bytes[0] -band 0xE0) -ne 0x20){return $false}
    # Reject documentation, special-use 2001::/23 and 6to4 as well as non-global/link-local ranges.
    -not (($bytes[0] -eq 0x20 -and $bytes[1] -eq 1 -and (($bytes[2] -eq 0x0D -and $bytes[3] -eq 0xB8) -or $bytes[2] -lt 2)) -or ($bytes[0] -eq 0x20 -and $bytes[1] -eq 2))
}
function Assert-FactoryPublicHost([string]$HostName){
    $addresses=@([Net.Dns]::GetHostAddresses($HostName));if(-not $addresses.Count){throw 'Download host has no addresses'}
    foreach($address in $addresses){if(-not (Test-FactoryPublicAddress $address)){throw 'Private network downloads are not allowed'}}
}
# Returns the response for any HTTP status; only a failure without a response (timeout, TLS, DNS) throws.
function Send-FactoryDownloadRequest([uri]$Uri){
    # .NET Framework HttpWebRequest has no destination ConnectCallback. Replacing the URI host with
    # an IP would change TLS SNI/certificate validation; BindIPEndPointDelegate only selects the source.
    # DNS can change after our check. Approved hosts and supported mirrors on every hop remain the primary control;
    # keep normal TLS validation, and use outbound network policy for protection against DNS rebinding.
    $request=[Net.HttpWebRequest]::Create($Uri);$request.AllowAutoRedirect=$false;$request.Timeout=60000;$request.ReadWriteTimeout=60000;$request.UserAgent='FLYTIMP'
    try { return $request.GetResponse() }
    catch {
        $failure=$_.Exception
        while($failure.InnerException -and -not ($failure -is [Net.WebException])) { $failure=$failure.InnerException }
        if($failure -is [Net.WebException] -and $failure.Response) { return $failure.Response }
        throw
    }
}
function Receive-FactoryFile([string]$Url,[string]$Destination,[string[]]$AllowedHosts,[long]$MaxBytes=2147483648,[string]$Label='Installer'){
    $uri=[uri]$Url
    for($hop=0;$hop -le 8;$hop++){
        $uri=Resolve-FactoryDownloadUri $uri.AbsoluteUri $AllowedHosts ($hop -eq 0)
        for($attempt=1;;$attempt++){
            Assert-FactoryPublicHost $uri.DnsSafeHost
            $response=Send-FactoryDownloadRequest $uri
            $status=[int]$response.StatusCode
            if($status -in @(200,301,302,303,307,308)){break}
            $retryAfter=$response.Headers['Retry-After'];$response.Close()
            $delay=Get-FactoryDownloadRetryDelay $status $retryAfter $attempt
            if($null -eq $delay){throw (Get-FactoryDownloadFailure $Label $status $uri.DnsSafeHost $attempt)}
            Start-Sleep -Seconds $delay
        }
        try{
            if($status -in @(301,302,303,307,308)){$uri=[uri]::new($uri,$response.Headers['Location']);continue}
            if($response.ContentLength -gt $MaxBytes){throw 'Download is larger than the configured limit'}
            $source=$response.GetResponseStream();$dest=[IO.File]::Open($Destination,[IO.FileMode]::CreateNew);$count=0L;$clock=[Diagnostics.Stopwatch]::StartNew()
            try{$buffer=New-Object byte[] 1048576;while(($read=$source.Read($buffer,0,$buffer.Length)) -gt 0){$count+=$read;if($count -gt $MaxBytes -or $clock.Elapsed.TotalMinutes -gt 15){throw 'Download size/time limit exceeded'};$dest.Write($buffer,0,$read)}}finally{$source.Dispose();$dest.Dispose()}
            if($count -eq 0 -or ($response.ContentLength -gt 0 -and $count -ne $response.ContentLength)){throw 'Download was empty or incomplete'}
            return
        }finally{$response.Close()}
    }
    throw 'Too many download redirects'
}
function Assert-FactoryPngIcon([string]$Path){
    Add-Type -AssemblyName System.Drawing
    try{$bitmap=[Drawing.Image]::FromFile($Path)}catch{throw 'Use a PNG icon up to 2048 pixels'}
    try{if($bitmap.RawFormat.Guid -ne [Drawing.Imaging.ImageFormat]::Png.Guid -or $bitmap.Width -gt 2048 -or $bitmap.Height -gt 2048){throw 'Use a PNG icon up to 2048 pixels'}}finally{$bitmap.Dispose()}
}
# A per-user MSI installation made by the SYSTEM account lives in its profile, where no user can run it,
# yet Windows Installer counts the product as installed. The generated install step removes such a copy
# of the product family first, so a device an earlier package left that way is repaired.
function Get-FactorySystemProfileMsiCleanup($Msi){
    $products=if($Msi.PatchedProductCode){Get-FactoryPatchedMsiCandidates $Msi '(New-Object -ComObject WindowsInstaller.Installer)'}elseif($Msi.UpgradeCode){"@((New-Object -ComObject WindowsInstaller.Installer).RelatedProducts($(Quote-PS $Msi.UpgradeCode))) + $(Quote-PS $Msi.ProductCode)"}else{"@($(Quote-PS $Msi.ProductCode))"}
    "foreach (`$factoryProduct in @($products | Select-Object -Unique)) { try { `$factoryScope = [string](New-Object -ComObject WindowsInstaller.Installer).ProductInfo(`$factoryProduct, 'AssignmentType') } catch { continue }; if (`$factoryScope -eq '0') { Write-ADTLogEntry -Message ""Removing [`$factoryProduct], installed for the SYSTEM account only, before installing it for all users.""; Start-ADTMsiProcess -Action Uninstall -ProductCode `$factoryProduct } }"
}
# The MSI's product and upgrade codes are placed into generated script text. Only the registry GUID form is accepted.
function Assert-FactoryMsiGuids($Values){
    foreach($name in @('ProductCode','UpgradeCode')){
        $value=[string]$Values[$name]
        if($value -and $value -cnotmatch '^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}\z'){New-FactoryError -Code 'MSI_PROPERTY_INVALID' -Message ('The MSI property '+$name+' is not a GUID in the form {XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}. No package was generated.')}
    }
}
function Read-FactoryMsi([string]$Path){
    $installer=New-Object -ComObject WindowsInstaller.Installer
    $database=$null;$values=@{InspectedProperties=@('ProductCode','ProductVersion','ProductName','Manufacturer','UpgradeCode','ALLUSERS','MSIINSTALLPERUSER')}
    try{
        $database=$installer.GetType().InvokeMember('OpenDatabase','InvokeMethod',$null,$installer,@($Path,0))
        foreach($name in $values.InspectedProperties){
            $view=$database.OpenView("SELECT Value FROM Property WHERE Property = '$name'")
            try{[void]$view.Execute();$record=$view.Fetch();if($record){$values[$name]=$record.StringData(1);[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($record)}}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
        }
        # An MSI with no components can launch another installer without registering a product.
        $view=$database.OpenView("SELECT Name FROM _Tables WHERE Name = 'Component'")
        try{[void]$view.Execute();$record=$view.Fetch();$hasComponentTable=[bool]$record;if($record){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($record)}}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
        $values.IsWrapper=$true
        if($hasComponentTable){
            $view=$database.OpenView('SELECT Component FROM Component')
            try{[void]$view.Execute();$record=$view.Fetch();$values.IsWrapper=-not [bool]$record;if($record){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($record)}}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
        }
        # Mozilla includes a dummy EmptyComponent, but its EXE performs installation and removes MSI registration.
        if($values.Manufacturer -eq 'Mozilla'){
            $view=$database.OpenView("SELECT Name FROM _Tables WHERE Name = 'CustomAction'")
            try{[void]$view.Execute();$record=$view.Fetch();$hasActions=[bool]$record;if($record){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($record)}}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
            if($hasActions){
                $view=$database.OpenView("SELECT Source, Target FROM CustomAction WHERE Source = 'WrappedExe'")
                try{[void]$view.Execute();while($record=$view.Fetch()){if($record.StringData(2) -match '/LaunchedFromMSI'){$values.IsWrapper=$true};[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($record)}}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
            }
        }
    }finally{if($database){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($database)};[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)}
    Assert-FactoryMsiGuids $values
    $values
}
function Get-FactoryMsiDetectionVersion([string]$ProductVersion,[string]$ReleaseVersion,[bool]$AllowCustomDetection=$false){
    $actual=Convert-FactoryVersion $ProductVersion
    try{$expected=Convert-FactoryVersion $ReleaseVersion}catch{if(-not $AllowCustomDetection){throw};return $ProductVersion}
    if($actual -eq $expected){return $ReleaseVersion}
    # Windows Installer uses three fields; some vendors append a build date to ProductVersion.
    # Only accept that suffix when discovery explicitly identifies the same three-field release.
    if($ReleaseVersion -match '^\d+\.\d+\.\d+$' -and $ProductVersion -match '^\d+\.\d+\.\d+\.\d+$' -and $actual.Major -eq $expected.Major -and $actual.Minor -eq $expected.Minor -and $actual.Build -eq $expected.Build){return $ReleaseVersion}
    throw "Downloaded MSI version $ProductVersion differs from discovered version $ReleaseVersion. Discover again before building."
}
function Test-FactoryInstallerTrust($Signature,$Recipe,$Release){
    $status=[string]$Signature.Status
    $subject=[string]$Signature.SignerCertificate.Subject
    if($Recipe.requireSignature){
        if($Recipe.signerPattern -eq '*'){throw ("A wildcard signer is only allowed with signature verification disabled and an independently supplied SHA256. Actual signer: '"+$subject+"'; actual issuer: '"+[string]$Signature.SignerCertificate.Issuer+"'. Review the exact CN/O certificate identity.")}
        if($status -ne 'Valid'){throw "Installer signature validation failed: $status. A valid Authenticode signature is required by this recipe."}
        if(-not (Test-FactorySignerIdentity $Signature.SignerCertificate $Recipe.signerPattern $Recipe.signerIssuer)){throw ("Installer publisher mismatch. Signature is Valid; actual signer: '"+$subject+"'; actual issuer: '"+[string]$Signature.SignerCertificate.Issuer+"'; expected pattern: '"+$Recipe.signerPattern+"'. Review the exact CN/O and issuer certificate identity.")}
    }elseif($Release.sha256 -notmatch '^[A-Fa-f0-9]{64}$'){throw 'Unsigned installers require an independently supplied SHA256'}
    elseif($status -notin @('Valid','NotSigned')){throw "Installer signature validation failed: $status. An invalid signature cannot be accepted using a checksum."}
}
function Get-FactoryInstallArguments($Recipe,$Release,[string]$InstallerType){
    $saved=[string]$Recipe.installArgs
    $mode=[string]$Recipe.installArgsMode
    if(-not $mode){
        $mode=if([string]::IsNullOrWhiteSpace($saved) -or $Release.installArgsProfile.installArgsMode -eq 'source'){'source'}else{'override'}
    }
    $effective=$saved
    if($mode -eq 'source' -and $InstallerType -in @('exe','msi','msp')){
        if($InstallerType -eq 'msi' -and $null -ne $Release.msiCustomInstallArgs){$effective=[string]$Release.msiCustomInstallArgs}
        elseif($InstallerType -eq 'msi' -and $Release.source -eq 'winget'){
            New-FactoryError 'STALE_SOURCE_ARGUMENTS' 'The stored WinGet release is missing verified MSI custom properties. The server must resolve its exact installer manifest before building.'
        }else{$effective=[string]$Release.installArgs}
    }
    if($InstallerType -eq 'exe' -and -not $Recipe.installScript -and [string]::IsNullOrWhiteSpace($effective)){
        throw 'No verified silent install arguments were found for this EXE. Select a WinGet catalogue entry or enter the vendor-documented silent arguments under Advanced installation settings.'
    }
    $effective
}
function Test-FactoryExeRecipe($Recipe){
    $missing=@()
    if(-not $Recipe.uninstallScript){
        if($Recipe.uninstallMode -eq 'automatic' -and (-not $Recipe.name -or -not $Recipe.publisher)){$missing+='application name and publisher for automatic removal'}
        if($Recipe.uninstallMode -eq 'executable' -and -not $Recipe.uninstallFile){$missing+='an installed uninstall executable'}
        if($Recipe.uninstallMode -eq 'registry' -and -not $Recipe.uninstallRegistryKey){$missing+='a quiet uninstall registry key'}
    }
    if($Recipe.installMode -ne 'automatic' -and [string]::IsNullOrWhiteSpace($Recipe.installArgs) -and [string]::IsNullOrWhiteSpace($Recipe.installScript)){$missing+='silent install arguments'}
    if($Recipe.uninstallMode -notin @('automatic','installer') -and [string]::IsNullOrWhiteSpace($Recipe.uninstallFile) -and [string]::IsNullOrWhiteSpace($Recipe.uninstallRegistryKey) -and [string]::IsNullOrWhiteSpace($Recipe.uninstallScript)){$missing+='an uninstall executable or registry key'}
    if($Recipe.uninstallMode -eq 'installer' -and [string]::IsNullOrWhiteSpace($Recipe.uninstallArgs) -and -not $Recipe.uninstallScript){$missing+='silent removal arguments for the packaged installer'}
    if(($Recipe.detectionMode -eq 'custom' -and [string]::IsNullOrWhiteSpace($Recipe.detectionScript)) -or ($Recipe.detectionMode -ne 'custom' -and -not ($Recipe.uninstallMode -and $Recipe.name -and $Recipe.publisher) -and [string]::IsNullOrWhiteSpace($Recipe.detectionRegistryKey) -and ([string]::IsNullOrWhiteSpace($Recipe.detectionFile) -or [string]::IsNullOrWhiteSpace($Recipe.detectionPath)))){$missing+='file or registry version detection, or a custom detection script'}
    if($missing.Count){throw ('EXE recipe is incomplete: configure '+($missing -join ', ')+'.')}
}
function Test-FactoryMsiRecipe($Recipe,$Msi){
    if(-not $Msi.IsWrapper){return}
    if($Recipe.detectionMode -ne 'custom' -and -not $Recipe.detectionRegistryKey -and (-not $Recipe.detectionFile -or -not $Recipe.detectionPath)){throw 'MSI wrapper needs file/registry version detection or a custom detection script; its MSI product code cannot establish installation.'}
    if(-not $Recipe.uninstallFile -and -not $Recipe.uninstallRegistryKey -and -not $Recipe.uninstallScript -and -not ($Recipe.installContext -eq 'user' -and $Recipe.uninstallMode -eq 'automatic' -and $Recipe.name -and $Recipe.publisher)){throw 'MSI wrapper needs the application uninstall executable, registry key or custom uninstall script; MSI uninstall cannot remove the wrapped application.'}
}
function Get-FactoryUninstallCommand($Recipe,$Release,[string]$InstallerName,[switch]$PreviousVersion){
    if($Recipe.uninstallScript){return '# Uninstall is provided by the custom recipe script.'}
    if($Recipe.uninstallMode -eq 'automatic'){return New-FactoryAutomaticUninstall $Recipe $Release -PreviousVersion:$PreviousVersion}
    if($Recipe.uninstallMode -eq 'installer'){
        if(-not $InstallerName -or [string]::IsNullOrWhiteSpace($Recipe.uninstallArgs)){throw 'Packaged installer uninstall requires the packaged EXE and documented silent removal arguments.'}
        return "Start-ADTProcess -FilePath (Join-Path `$adtSession.DirFiles $(Quote-PS $InstallerName)) -ArgumentList $(Quote-PS $Recipe.uninstallArgs)"
    }
    if($Recipe.uninstallMode -eq 'registry' -and [string]::IsNullOrWhiteSpace($Recipe.uninstallRegistryKey)){throw 'Registry uninstall requires a quiet uninstall registry key.'}
    if($Recipe.installContext -eq 'user' -and $Recipe.uninstallRegistryKey -and $Recipe.uninstallMode -ne 'executable'){return New-FactoryUserRegistryUninstall $Recipe -PreviousVersion:$PreviousVersion}
    if($Recipe.uninstallRegistryKey -and $Recipe.uninstallMode -ne 'executable'){
        $resolution=@"
`$entry = Get-ItemProperty -LiteralPath $(Quote-PS ('HKLM:\'+$Recipe.uninstallRegistryKey)) -ErrorAction Stop
`$command = `$entry.QuietUninstallString
if (-not `$command) { throw 'No quiet uninstall command registered; configure an explicit uninstall executable in the recipe.' }
`$parsed = Split-FactoryUninstallCommand `$command
"@
        if($PreviousVersion){$resolution=Add-FactoryPreviousRemovalResolution $resolution}else{$resolution+="`r`n"}
        return ('function Split-FactoryUninstallCommand {'+${function:Split-FactoryUninstallCommand}.ToString()+"}`r`n"+$resolution+
            "Start-ADTProcess -FilePath `$parsed.file -ArgumentList (`$parsed.arguments + ' ' + $(Quote-PS $Recipe.uninstallArgs)).Trim()")
    }
    if([string]::IsNullOrWhiteSpace($Recipe.uninstallFile)){throw 'Executable uninstall requires a configured uninstall executable.'}
    $uninstallPath="([Environment]::ExpandEnvironmentVariables($(Quote-PS $Recipe.uninstallFile)))"
    if($PreviousVersion){
        $resolution=Add-FactoryPreviousRemovalResolution @"
`$factoryUninstallFile = $uninstallPath
if (-not (Test-Path -LiteralPath `$factoryUninstallFile -PathType Leaf)) { throw 'The configured uninstaller for the installed copy was not found.' }
"@
        return ($resolution+"Start-ADTProcess -FilePath `$factoryUninstallFile -ArgumentList $(Quote-PS $Recipe.uninstallArgs)")
    }
    "Start-ADTProcess -FilePath $uninstallPath -ArgumentList $(Quote-PS $Recipe.uninstallArgs)"
}
function New-FactoryExeInstallCommand([string]$InstallerName,[string]$Arguments){
    "Start-ADTProcess -FilePath (Join-Path `$adtSession.DirFiles $(Quote-PS $InstallerName)) -ArgumentList $(Quote-PS $Arguments)"
}
function New-FactoryMsiInstallCommand([string]$InstallerName,[string]$Arguments,$Transforms,$Patches){
    $command="Start-ADTMsiProcess -Action Install -FilePath $(Quote-PS $InstallerName)"
    foreach($part in @(@{name='Transforms';files=@($Transforms)},@{name='Patches';files=@($Patches)})){
        if(@($part.files | Where-Object {$_}).Count){$command+=' -'+$part.name+' @(('+ (ConvertTo-FactoryJsonExpression $part.files) +') | ForEach-Object { Join-Path $adtSession.DirFiles $_ })'}
    }
    $command+' -AdditionalArgumentList '+(Quote-PS $Arguments)
}
function New-FactoryMspInstallCommand([string]$InstallerName,[string]$Arguments){
    "Start-ADTMspProcess -FilePath (Join-Path `$adtSession.DirFiles $(Quote-PS $InstallerName))"+$(if($Arguments){' -AdditionalArgumentList '+(Quote-PS $Arguments)}else{''})
}
function Get-FactoryUpgradeBehavior($Recipe,$Release){
    if($Recipe.upgradeBehaviorOverride -eq 'uninstallPrevious'){return 'uninstallPrevious'}
    $Release.upgradeBehavior
}
function Assert-FactoryPreviousRemovalMode($Recipe){
    if($Recipe.uninstallScript){
        New-FactoryError 'PREVIOUS_REMOVAL_UNAVAILABLE' 'Uninstall previous cannot run a custom uninstall script. Select a removal mode that targets the installed copy.'
    }
    if($Recipe.uninstallMode -eq 'installer'){
        New-FactoryError 'PREVIOUS_REMOVAL_UNAVAILABLE' 'Uninstall previous needs a removal mode that targets the installed copy. Choose Automatic, Registry, or Executable.'
    }
}
function Assert-FactoryReleaseReadiness($Recipe,$Release,[string]$MarkerId){
    if([string]$Release.msiCustomInstallArgs -like '*##*'){
        New-FactoryError 'RELEASE_TEMPLATE_TEXT' 'The application source supplied MSI custom arguments containing ##, which is reserved for script template markers.'
    }
    if($Recipe.detectionMode -ne 'custom'){[void](Convert-FactoryVersion $Release.version)}
    $behavior=Get-FactoryUpgradeBehavior $Recipe $Release
    if($behavior -eq 'deny' -or ($Release.upgradeBehavior -eq 'deny' -and ($Recipe.detectionMode -eq 'custom' -or $Recipe.installScript))){
        New-FactoryError 'SOURCE_UPGRADE_DENIED' 'The selected installer forbids in-place upgrades. Choose Uninstall previous with automatic detection, or select a different installer.'
    }
    if($behavior -eq 'uninstallPrevious' -and ($Recipe.updateResilience -eq 'off' -or [string]::IsNullOrWhiteSpace($MarkerId))){
        if($Recipe.upgradeBehaviorOverride -eq 'uninstallPrevious'){
            New-FactoryError 'PREVIOUS_REMOVAL_REQUIRES_RECOVERY' 'The Uninstall previous override requires device update recovery. Enable recovery and rebuild, or remove the override.'
        }
        return 'The source manifest requests uninstall-previous and requires update recovery to use it. This package installs in place.'
    }
    if($behavior -eq 'uninstallPrevious'){Assert-FactoryPreviousRemovalMode $Recipe}
}
function New-FactorySourceUpgradeGuard($Recipe,$Release,$Msi,$Msix=$null,[string]$InstallerName='',[string]$MarkerId=''){
    if($Recipe.detectionMode -eq 'custom' -or $Recipe.updateResilience -eq 'off' -or [string]::IsNullOrWhiteSpace($MarkerId) -or
        (Get-FactoryUpgradeBehavior $Recipe $Release) -ne 'uninstallPrevious'){return}
    Assert-FactoryPreviousRemovalMode $Recipe
    if($Msix -and $Msix.isBundle){return New-FactoryBundleUpgradeGuard $Msix}
    $query=if($Msix){Get-FactoryMsixQuery $Msix}else{Get-FactoryVersionQuery $Recipe $Msi $Release}
    $target=Convert-FactoryVersion $Release.version
    $guard='$Explain = $false'+"`r`n"+(Get-FactoryInstalledVersionParser)+$query+@"

`$factoryUpgradeTarget = [version]$(Quote-PS $target.ToString())
`$factoryPrevious = @(`$versions | ForEach-Object { Convert-InstalledVersion `$_ })
if (@(`$factoryPrevious | Where-Object { `$_ -gt `$factoryUpgradeTarget }).Count) { throw 'The installed application is newer than this installer.' }
if (@(`$factoryPrevious | Where-Object { `$_ -lt `$factoryUpgradeTarget }).Count) {
"@

    if($Msix){$remove=(Get-FactoryMsixCommands $Msix 'Installer.msix' -UninstallComparison lt).uninstall}
    elseif($Msi -and -not $Msi.IsWrapper){
        $architecture=Quote-PS $Recipe.architecture
        if($Recipe.installContext -eq 'user'){
            $guard+="`r`nfunction Get-FactoryUserMsiUninstall {"+(Get-FactoryDetectionFunction 'Get-FactoryUserMsiUninstall' -Context user)+"}`r`n"
            $remove=@"
foreach (`$factoryProduct in @(Get-FactoryUserMsiProducts -ProductCode $(Quote-PS $Msi.ProductCode) -UpgradeCode $(Quote-PS $Msi.UpgradeCode)$(if($Msi.PatchedProductCode){' -PatchedProductCode '+(Quote-PS $Msi.PatchedProductCode)}))) {
    `$factoryVersion = Convert-InstalledVersion `$factoryProduct.version
    if (`$factoryVersion -and `$factoryVersion -lt `$factoryUpgradeTarget -and (Test-FactoryArchitectureMatch (Get-FactoryMsiArchitecture `$factoryProduct.localPackage) $architecture)) {
        `$factoryRemoval = Get-FactoryUserMsiUninstall -ProductCode `$factoryProduct.productCode -Architecture $architecture -AdditionalArguments $(Quote-PS $Recipe.uninstallArgs)
        Start-FactoryPreviousVersionRemoval
        Start-ADTProcess -FilePath `$factoryRemoval.file -ArgumentList `$factoryRemoval.arguments -ErrorAction Stop
    }
}
"@
        }else{
            $codes=if($Msi.PatchedProductCode){Get-FactoryPatchedMsiCandidates $Msi '$factoryMsi'}elseif($Msi.UpgradeCode){"`$factoryMsi.RelatedProducts("+(Quote-PS $Msi.UpgradeCode)+")"}else{'@('+(Quote-PS $Msi.ProductCode)+')'}
            $remove=@"
`$factoryMsi = New-Object -ComObject WindowsInstaller.Installer
try {
    foreach (`$factoryProduct in $codes) {
        try { `$factoryScope = [string]`$factoryMsi.ProductInfo(`$factoryProduct, 'AssignmentType') } catch { continue }
        if (`$factoryScope -ne '1') { continue }
        `$factoryVersion = Convert-InstalledVersion ([string]`$factoryMsi.ProductInfo(`$factoryProduct, 'VersionString'))
        `$factoryMsiPath = [string]`$factoryMsi.ProductInfo(`$factoryProduct, 'LocalPackage')
        if (`$factoryVersion -and `$factoryVersion -lt `$factoryUpgradeTarget -and `$factoryMsiPath -and (Test-FactoryArchitectureMatch (Get-FactoryMsiArchitecture `$factoryMsiPath) $architecture)) {
            Start-FactoryPreviousVersionRemoval
            Start-ADTMsiProcess -Action Uninstall -ProductCode `$factoryProduct -ErrorAction Stop
        }
    }
} finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject(`$factoryMsi) }
"@
        }
    }else{
        try{$remove=Get-FactoryUninstallCommand $Recipe $Release $InstallerName -PreviousVersion}
        catch{New-FactoryError 'PREVIOUS_REMOVAL_UNAVAILABLE' ('Configure how the previous version should be uninstalled. '+$_.Exception.Message)}
    }
    $guard+"`r`n& {`r`n`$ErrorActionPreference = 'Stop'`r`n"+$remove+"`r`n}`r`n}`r`n"
}
function Get-FactoryLockedInstallerHash([string]$Path,$InstallerFiles){
    if($InstallerFiles.hashes.ContainsKey($Path)){return $InstallerFiles.hashes[$Path]}
    # Deny writes and replacement while the verified bytes are consumed by the build.
    $stream=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $InstallerFiles.streams.Add($stream)
    $InstallerFiles.hashes[$Path]=(Microsoft.PowerShell.Utility\Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
    $InstallerFiles.hashes[$Path]
}
function Get-FactorySourceManifest([string]$Source,$LockedHashes=@{}){
    $queue=New-Object 'System.Collections.Generic.Queue[string]';$queue.Enqueue($Source);$files=@()
    while($queue.Count){
        $directory=$queue.Dequeue()
        if((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Package source contains a reparse point'}
        foreach($entry in Get-ChildItem -LiteralPath $directory -Force){
            if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Package source contains a reparse point'}
            if($entry.PSIsContainer){$queue.Enqueue($entry.FullName)}else{$files+=$entry}
        }
    }
    @($files | Sort-Object FullName | ForEach-Object {@{path=$_.FullName.Substring($Source.Length+1).Replace('\','/');sha256=$(if($LockedHashes.ContainsKey($_.FullName)){$LockedHashes[$_.FullName]}else{(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash});bytes=$_.Length}})
}
function New-FactoryBuild($Job){
    $installerFiles=@{hashes=@{};streams=(New-Object 'System.Collections.Generic.List[System.IO.FileStream]')}
    try{Invoke-FactoryBuild $Job $installerFiles}finally{foreach($stream in $installerFiles.streams){$stream.Dispose()}}
}
function Invoke-FactoryBuild($Job,$InstallerFiles){
    # Catalogue calls record the actual selector inputs for this build.
    $FactoryBuildSelections=@{registeredIdentities=(New-Object 'System.Collections.Generic.List[object]')}
    $recipe=$Job.recipe;$release=$Job.release;$settings=$Job.settings
    $buildNotes=@(Assert-FactoryReleaseReadiness $recipe $release ([string]$Job.markerId))
    $installationPlan=Copy-FactoryInstallationPlan $Job
    $userContext=$recipe.installContext -eq 'user'
    $previewType=if($Job.customSource.mode -eq 'script'){'script'}elseif($release.type -eq 'zip'){[IO.Path]::GetExtension($recipe.archiveInstaller).TrimStart('.').ToLowerInvariant()}else{[string]$release.type}
    Test-FactoryUserOptions $recipe $release $Job.customSource $previewType
    [void](Test-FactoryCustomScripts $recipe)
    if($release.type -eq 'exe' -or ($release.type -eq 'zip' -and [IO.Path]::GetExtension($recipe.archiveInstaller) -eq '.exe')){Test-FactoryExeRecipe $recipe}
    if($settings.codeSigning.enabled){[void](Test-FactorySigningProfile $settings.codeSigning)}
    $output=[IO.Path]::GetFullPath($Job.outputRoot)
    if(Test-Path -LiteralPath $output){throw 'Build directory already exists. Create a new build job.'}
    $drive=Get-PSDrive ([IO.Path]::GetPathRoot($output).TrimEnd('\').TrimEnd(':'))
    if($drive.Free -lt 10GB){throw 'At least 10 GiB free space is required to build a package'}
    New-Item -ItemType Directory -Path $output -Force | Out-Null
    $source=Join-Path $output 'Source';$template=Join-Path $Job.runtimeRoot 'PSADT'
    if(-not(Test-Path (Join-Path $template 'Invoke-AppDeployToolkit.exe'))){throw 'PSADT 4.1.8 template is missing. Run Initialize-Runtime.ps1.'}
    Copy-Item -LiteralPath $template -Destination $source -Recurse
    $customPlan=$null
    if($Job.customSource){
        $customPlan=Copy-FactoryCustomSource $Job.customSource $source $InstallerFiles
        $installer=$customPlan.installer;$installerName=$customPlan.installerName;$installerType=$customPlan.type;$hash=$customPlan.sha256
    }else{
    $installerName='Installer.'+$release.type
    $installer=Join-Path $source ('Files\'+$installerName)
    if($Job.verifiedInstaller){
        $verified=$Job.verifiedInstaller
        if($recipe.source -ne 'winget' -or $release.source -ne 'winget' -or $verified.mode -ne 'installer' -or @($verified.files).Count -ne 1 -or $verified.primaryPath -ne $installerName -or -not $release.sha256 -or $verified.fingerprint -ne $release.sha256){throw 'Verified installer does not match the selected WinGet manifest'}
        $verifiedPlan=Copy-FactoryCustomSource $verified $source $InstallerFiles
        $installer=$verifiedPlan.installer
        $installerName=$verifiedPlan.installerName
    }else{
        if($recipe.source -eq 'winget'){throw 'WinGet installer must be verified by the download worker before packaging'}
        Receive-FactoryFile $release.uri $installer $recipe.allowedHosts
        if($release.type -in @('msix','appx')){
            $installer=Set-FactoryMsixInstallerExtension $installer $release.type
            $installerName=[IO.Path]::GetFileName($installer)
        }
    }
    $hash=Get-FactoryLockedInstallerHash $installer $InstallerFiles
    if($release.sha256 -and $hash -ne $release.sha256){throw ("Installer SHA256 does not match the discovery record. Expected "+$release.sha256+"; received "+$hash+". Retry checks current source metadata before rebuilding.")}
    $installerType=$release.type
    $downloadBytes=(Get-Item -LiteralPath $installer).Length
    if($installerType -eq 'zip'){
        if(-not $recipe.archiveInstaller -or -not $release.sha256){throw 'ZIP fallback requires an explicit inner MSI/EXE path and a known archive SHA256'}
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $destination=Join-Path $source 'Files\Archive';New-Item -ItemType Directory -Path $destination | Out-Null
        $zip=[IO.Compression.ZipFile]::OpenRead($installer);$total=0L
        try{
            foreach($entry in $zip.Entries){
                $target=[IO.Path]::GetFullPath((Join-Path $destination $entry.FullName))
                if(-not $target.StartsWith($destination+'\',[StringComparison]::OrdinalIgnoreCase) -or $entry.FullName -match ':'){throw 'Archive contains an unsafe path'}
                $total+=$entry.Length;if($total -gt 4GB){throw 'Archive expands beyond 4 GiB'}
            }
        }finally{$zip.Dispose()}
        [IO.Compression.ZipFile]::ExtractToDirectory($installer,$destination)
        $installerName='Archive\'+$recipe.archiveInstaller
        $installer=[IO.Path]::GetFullPath((Join-Path (Join-Path $source 'Files') $installerName))
        if(-not $installer.StartsWith($destination+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid inner installer path'}
        $installerType=[IO.Path]::GetExtension($installer).TrimStart('.').ToLowerInvariant()
        if($installerType -notin @('msi','exe')){throw 'Archive installer must be MSI or EXE'}
    }
    }
    $payloadHash=if($installerType -eq 'script'){$hash}else{Get-FactoryLockedInstallerHash $installer $InstallerFiles}
    if($customPlan -and $installer){$downloadBytes=(Get-Item -LiteralPath $installer).Length}
    if($installerType -eq 'exe'){
        $peManifest=Get-FactoryPeExecutionLevel ([string]$installer)
        $installationPlan.evidence=@($installationPlan.evidence)+@{kind='peManifest';level=$peManifest.level;uiAccess=$peManifest.uiAccess;source=$peManifest.source}
        if($userContext -and $peManifest.level -eq 'requireAdministrator'){New-FactoryError -Code 'USER_CONTEXT_EXE_REQUIRES_ADMIN' -Message "The installer's manifest requires administrator rights. Intune runs user-context installs elevated only for local administrators; a standard user cannot elevate. Use All users (SYSTEM) or a different installer."}
    }
    Test-FactoryUserOptions $recipe $release $Job.customSource $installerType
    if($installerType -eq 'script'){$signature=@{Status='NotApplicable';SignerCertificate=$null}}else{
        $signature=Get-AuthenticodeSignature -LiteralPath $installer
        if($userContext -and $installerType -in @('msix','appx') -and $signature.Status -ne 'Valid'){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message ('Current-user MSIX/APPX requires a valid publisher signature; package status: '+$signature.Status)}
        if($customPlan){$trustRelease=@{sha256=$payloadHash};Test-FactoryInstallerTrust $signature $recipe $trustRelease}else{Test-FactoryInstallerTrust $signature $recipe $release}
    }
    $msix=$null;$msixPlan=$null
    if($installerType -in @('msix','appx')){
        if($signature.Status -ne 'Valid'){throw 'MSIX packages require a valid publisher signature'}
        if($userContext){try{$msix=Read-FactoryMsix $installer -Architecture $recipe.architecture}catch{New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message ('Current-user MSIX/APPX preflight: '+$_.Exception.Message)}}else{$msix=Read-FactoryMsix $installer -Architecture $recipe.architecture}
        $format=if($msix.isBundle){'bundle'}else{'standalone'}
        $expectedFormat=if($release.expectedPackageFormat){$release.expectedPackageFormat}else{$recipe.filters.packageFormat}
        if($expectedFormat -and $expectedFormat -ne $format){
            $offered=if($msix.isBundle){'a bundle'}else{'a standalone package'}
            New-FactoryError 'PACKAGE_FORMAT_CHANGED' "This application now only offers $offered. Create a new application profile from that installer, then remove this one."
        }
        $expectedVersion=try{Convert-FactoryVersion $release.version}catch{if($recipe.detectionMode -ne 'custom'){throw}}
        if($expectedVersion -and $expectedVersion -ne (Convert-FactoryVersion $msix.version) -and
            (-not $msix.isBundle -or $expectedVersion -ne (Convert-FactoryVersion $msix.innerVersion))){
            throw 'MSIX manifest version differs from the discovered release'
        }
        if($msix.isBundle){
            Assert-FactoryMsixPublisher $msix $signature
            $buildNotes+="MSIX/APPX bundle version $($msix.version); selected $($msix.architecture) package version $($msix.innerVersion)."
        }
        if($msix.architecture -ne 'neutral' -and $msix.architecture -ne $recipe.architecture){throw 'MSIX manifest architecture differs from the recipe'}
        if($userContext){
            $msix.context='user'
            $msix.dependencyPaths=@(Prepare-FactoryUserMsixDependencies $recipe $msix (Join-Path $source 'Files'))
        }
        $msixPlan=Get-FactoryMsixCommands $msix $installerName $(if($recipe.updateResilience -ne 'off'){[string]$Job.markerId}else{''})
    }
    $architectureEvidence=Get-FactoryArchitectureEvidence $recipe $release $installer $payloadHash -Msix $msix
    if($msix -and $msix.isBundle -and $recipe.architecture -eq 'x86' -and $architectureEvidence.targetArchitectures -notcontains 'x64'){
        $buildNotes+='This x86 profile requires 32-bit Windows because the bundle contains an x64 application package.'
    }
    $effectiveInstallArgs=Get-FactoryInstallArguments $recipe $release $installerType
    $buildNotes+=@($release.readinessWarnings | Where-Object {$_})
    if($release.installArgsProfile.installArgsNeedsReview){$buildNotes+='Saved install arguments need review. The package keeps the saved arguments.'}
    $recipe.installArgs=$effectiveInstallArgs
    $shortcuts=Get-FactoryDesktopShortcutPlan $recipe $installerType
    $updater=Get-FactoryUpdaterPlan $recipe $release $installerType
    $shortcuts.installArgs=Add-FactoryUpdaterArguments ([string]$shortcuts.installArgs) $updater
    if($userContext -and $installerType -eq 'exe'){
        if($release.scope -cne 'user'){New-FactoryError -Code 'INSTALL_CONTEXT_CONTRADICTION' -Message 'A user EXE build requires a release declaring user scope.'}
        $userEngine=Get-FactoryInstallerEngine $installer $(if($release.type -eq 'exe'){[string]$release.installerType}else{''})
        if($userEngine.engine -eq 'inno'){
            foreach($arguments in @([string]$shortcuts.installArgs,[string]$recipe.uninstallArgs)){
                foreach($token in [regex]::Matches($arguments,'(?:"[^"]*"|[^\s"]+)+')){if($token.Value.Trim('"') -match '^/ALLUSERS(?:=|$)'){New-FactoryError -Code 'INSTALL_CONTEXT_CONTRADICTION' -Message 'Inno /ALLUSERS contradicts user installation context.'}}
            }
        }else{$installationPlan.evidence=@($installationPlan.evidence)+@{kind='engine-switches-unverified';engine=$userEngine.engine}}
    }
    $hooks=@('preInstall','postInstall','preUninstall','postUninstall','preRepair','postRepair','install','uninstall','repair') | Where-Object {$recipe.($_+'Script')}
    if($hooks){$installationPlan.evidence=@($installationPlan.evidence)+@{kind='custom-hooks-unverified';hooks=@($hooks)}}
    $icon=Join-Path $output 'Icon.png';$iconFallback=$null
    $canExtractInstallerIcon=-not $msix -and $installerType -ne 'msp'
    if($recipe.iconBase64){[IO.File]::WriteAllBytes($icon,[Convert]::FromBase64String($recipe.iconBase64))}
    elseif($recipe.iconSource -eq 'installer'){
        if($installerType -eq 'msp'){throw 'A patch has no icon of its own. Choose a PNG URL or upload a PNG in the recipe.'}
        if($msix){Export-FactoryMsixIcon $installer $msix $icon}
        else{Export-FactoryInstallerIcon $installer $installerType $icon}
    }
    else{
        # An icon host that is unavailable must not hold back an update: this version uses the installer's
        # own icon and the build says so. A script or a patch has no icon of its own, so its build still stops.
        try{Receive-FactoryFile $recipe.iconUrl $icon (Get-FactoryIconHosts $recipe.iconUrl) 1048576 'Icon';Assert-FactoryPngIcon $icon}
        catch{
            $reason=$_.Exception.Message
            if($installerType -in @('script','msp')){throw}
            Remove-Item -LiteralPath $icon -Force -ErrorAction SilentlyContinue
            try{if($msix){Export-FactoryMsixIcon $installer $msix $icon}else{Export-FactoryInstallerIcon $installer $installerType $icon}}
            catch{throw "$reason The installer has no icon to use instead: $($_.Exception.Message)"}
            $iconFallback="$reason This version uses the installer's own icon."
        }
    }
    Assert-FactoryPngIcon $icon
    Copy-Item -LiteralPath $icon -Destination (Join-Path $source 'Assets\AppIcon.png') -Force
    $msi=$null;$msiArgs=$null;$patch=$null;$patchNote=$null
    if($installerType -eq 'script'){
        $install=(Get-FactoryScriptContext $recipe $release)+$customPlan.commands.install;$uninstall=(Get-FactoryScriptContext $recipe $release)+$customPlan.commands.uninstall
    }elseif($msix){
        $install=$msixPlan.install;$uninstall=$msixPlan.uninstall
    }elseif($installerType -eq 'msp'){
        # A patch updates installed products only: the package applies it where one of its target products
        # is installed, and removal removes that product. Publishing is limited to update-only apps.
        $patch=Read-FactoryPatch $installer
        try{$patchVersion=Get-FactoryPatchVersion $patch}catch{if($recipe.detectionMode -ne 'custom' -or -not $recipe.requirementScript){throw};$patchVersion=$null}
        if($patchVersion){
            $reportedVersions=@($patch.targets.updatedVersion | Select-Object -Unique)
            $reportedTarget=@(foreach($version in $reportedVersions){try{Get-FactoryMsiDetectionVersion $version $release.version ($recipe.detectionMode -eq 'custom')}catch{}})
            if(-not $reportedTarget.Count){throw "The patch updates to version $($reportedVersions -join ', '), but discovery found $($release.version). Discover again before building."}
        }
        $exactTargets=@($patch.targets | Where-Object {$_.validate -and $_.targetVersion -match '^\d+(\.\d+){1,3}$' -and $_.comparison -eq 'Equal' -and $_.filter -eq 'MajorMinorUpdate'})
        if($exactTargets.Count -and $exactTargets.Count -eq $patch.targets.Count){
            $accepted=@($exactTargets | ForEach-Object {(Convert-FactoryVersion $_.targetVersion).ToString(3)} | Select-Object -Unique)
            $patchNote="This patch only updates version $($accepted -join ', '). Devices with another version are not offered it."
        }
        $install=New-FactoryMspInstallCommand $installerName $shortcuts.installArgs
        $uninstall="foreach (`$factoryProduct in ($(ConvertTo-FactoryJsonExpression @($patch.targets.updatedProductCode | Select-Object -Unique)))) { Start-ADTMsiProcess -Action Uninstall -ProductCode `$factoryProduct }"
    }elseif($installerType -eq 'msi'){
        $msi=Read-FactoryMsi $installer
        if(-not $msi.ProductCode -or -not $msi.ProductVersion){throw 'MSI metadata is incomplete'}
        Test-FactoryMsiRecipe $recipe $msi
        if($msi.IsWrapper){$architectureEvidence.applicationEvidence='endpoint-probe-required';if($recipe.architecture -eq 'arm64' -and (-not $recipe.detectionPath -or -not $recipe.detectionFile)){throw 'ARM64 MSI wrappers require an installed executable architecture probe'}}
        # Patches applied during installation raise the installed version to the one the source declares.
        $patchedVersion=$null
        if($customPlan.patches.Count){
            $attached=@(foreach($name in $customPlan.patches){
                $patchData=Read-FactoryPatch (Join-Path (Join-Path $source 'Files') $name)
                Get-FactoryAttachedPatchResult $patchData $msi.ProductCode $customPlan.patches.Count
            })
            $patchedVersion=$attached.version | Sort-Object {Convert-FactoryVersion $_} -Descending | Select-Object -First 1
            if($attached[0].productCode -ne $msi.ProductCode){$msi.PatchedProductCode=$attached[0].productCode}
        }
        $msi.DetectionVersion=Get-FactoryMsiDetectionVersion $(if($patchedVersion){$patchedVersion}else{$msi.ProductVersion}) $release.version ($recipe.detectionMode -eq 'custom')
        # Intune installs as SYSTEM. An MSI that defaults to a per-user installation (ALLUSERS=2 with
        # MSIINSTALLPERUSER=1, or no ALLUSERS) would otherwise install into the SYSTEM profile while
        # counting as installed. Every MSI is installed per machine unless the recipe sets ALLUSERS.
        $transformPlan=Resolve-FactoryMsiTransformPaths ([string](Join-Path $source 'Files')) @($customPlan.transforms) ([string]$shortcuts.installArgs)
        $effectiveScopeProperties=$null
        $transformsInvolved=$transformPlan.status -eq 'unresolved' -or $transformPlan.paths.Count -gt 0
        if($transformPlan.status -eq 'unresolved'){$buildNotes+='MSI transforms unresolved: '+$transformPlan.reason}
        elseif($transformPlan.paths.Count){
            $effectiveScopeProperties=Get-FactoryMsiEffectiveScopeProperties ([string]$installer) @($transformPlan.paths)
            if($effectiveScopeProperties.status -eq 'unresolved'){$buildNotes+='MSI transforms unresolved: '+$effectiveScopeProperties.reason}
        }
        if($userContext){
            $msiArgs=[string]$shortcuts.installArgs
            try{$assignments=Get-FactoryMsiAssignments $msiArgs}catch{New-FactoryError -Code 'MSI_SCOPE_MISMATCH' -Message 'User MSI arguments require validation: unterminated quoted argument.'}
            if(-not $assignments.ContainsKey('ALLUSERS')){
                if($msi.ALLUSERS -ceq '1' -and -not $transformsInvolved){New-FactoryError -Code 'MSI_SCOPE_MISMATCH' -Message 'A per-machine MSI cannot install per user (authored ALLUSERS=1; no command-line ALLUSERS override).'}
                if($msi.ALLUSERS -ceq '2'){$msiArgs=($msiArgs+' ALLUSERS=2 MSIINSTALLPERUSER=1').Trim()}
            }
        }else{
            $msiArgs=[string]$shortcuts.installArgs;$assignments=@{}
            try{$assignments=Get-FactoryMsiAssignments $msiArgs}catch{}
            if(-not $assignments.ContainsKey('ALLUSERS')){$msiArgs=('ALLUSERS=1 '+$msiArgs).Trim()}
        }
        $perUserEligibility=if($transformPlan.status -eq 'accepted'){Get-FactoryMsiPerUserEligibility ([string]$installer) @($transformPlan.paths)}else{@{eligible='unknown';blockers=@();rulesChecked=@()}}
        $propertyAssignments=@{};try{$propertyAssignments=Get-FactoryMsiAssignments $msiArgs $true}catch{}
        $propertyUsage=Get-FactoryMsiPropertyUsage ([string]$installer) $propertyAssignments @($transformPlan.paths) -TransformsResolved ($transformPlan.status -eq 'accepted')
        $installationPlan.evidence=@($installationPlan.evidence)+@{kind='msiStaticChecks';perUser=@{eligible=$perUserEligibility.eligible;blockers=@($perUserEligibility.blockers)};properties=@($propertyUsage.properties);scanTruncated=$propertyUsage.scanTruncated}
        $propertyNotes=0
        foreach($property in $propertyUsage.properties){
            if($propertyNotes -ge 10){break}
            if($property.kind -eq 'private'){$buildNotes+='MSI property '+$property.name+' is private and cannot be set from the command line.';$propertyNotes++}
            elseif($property.kind -eq 'unrecognized' -and -not $propertyUsage.scanTruncated){$buildNotes+='MSI property '+$property.name+" is not found in the MSI's tables; it has no effect unless a custom action reads it.";$propertyNotes++}
        }
        $scopeEvidence=Resolve-FactoryMsiScope $msi $msiArgs $transformsInvolved $false $effectiveScopeProperties
        $installationPlan.evidence=@($installationPlan.evidence)+$scopeEvidence
        if(($userContext -and $scopeEvidence.scope -ne 'user') -or (-not $userContext -and $scopeEvidence.scope -eq 'user')){
            $values='Authored: '+($scopeEvidence.authored | ConvertTo-Json -Compress -Depth 6)+'; command-line: '+((Get-FactoryMsiAssignments $msiArgs) | ConvertTo-Json -Compress)
            $fix=if($userContext){'Use an MSI and arguments that resolve to per-user installation.'}else{'Remove the ALLUSERS override, or set MSIINSTALLPERUSER="".'}
            New-FactoryError -Code 'MSI_SCOPE_MISMATCH' -Message ("MSI scope $($scopeEvidence.scope) contradicts $($installationPlan.context) context. $values. $fix")
        }
        if($userContext -and $scopeEvidence.scope -eq 'user' -and $perUserEligibility.eligible -eq 'blocked'){
            $rules=@($perUserEligibility.blockers | ForEach-Object {$_.rule+' ('+$_.count+')'}) -join '; '
            New-FactoryError -Code 'USER_CONTEXT_MSI_NOT_PER_USER' -Message ("MSI static checks found per-user blockers: $rules. A standard user cannot complete the install. Use All users (SYSTEM) or a different MSI.")
        }
        if($scopeEvidence.scope -eq 'unresolved'){$buildNotes+='MSI installation scope unresolved: '+$scopeEvidence.reason}
        $deploymentMsiArgs=$msiArgs
        $transforms=$customPlan.transforms
        if($transformPlan.status -eq 'accepted'){
            $transforms=$transformPlan.names
            $deploymentMsiArgs=Remove-FactoryMsiAssignment $msiArgs 'TRANSFORMS'
        }
        $install=New-FactoryMsiInstallCommand $installerName $deploymentMsiArgs $transforms $customPlan.patches
        if(-not $msi.IsWrapper -and -not $userContext){$install=(Get-FactorySystemProfileMsiCleanup $msi)+"`r`n    "+$install}
        $installedMsi=if($msi.PatchedProductCode){@{ProductCode=$msi.PatchedProductCode}}else{$msi}
        $uninstall=if($msi.IsWrapper){Get-FactoryUninstallCommand $recipe $release $installerName}elseif($userContext){New-FactoryUserMsiUninstall $recipe $installedMsi}else{"Start-ADTMsiProcess -Action Uninstall -ProductCode $(Quote-PS $installedMsi.ProductCode)"}
    }else{
        Test-FactoryExeRecipe $recipe
        $install=New-FactoryExeInstallCommand $installerName $shortcuts.installArgs
        $uninstall=Get-FactoryUninstallCommand $recipe $release $installerName
    }
    $installerLogging=@{engine=$installerType;status='unsupported';source='payload-type'}
    $usesSourceCodes=-not $recipe.installScript -and $installerType -in @('msi','exe','msp','msix','appx')
    $sourceCodes=if($usesSourceCodes){Get-FactorySourceReturnCodes $recipe $release}else{@{}}
    $upgrade=if(-not $recipe.installScript -and $installerType -in @('msi','exe','msix','appx')){New-FactorySourceUpgradeGuard $recipe $release $msi $msix -InstallerName $installerName -MarkerId ([string]$Job.markerId)}
    if($recipe.installScript -or $installerType -eq 'script'){$installerLogging.status='custom-script'}
    elseif($installerType -in @('msi','msp')){$installerLogging.status='psadt-verbose';if($installerType -eq 'msi'){$install=Set-FactoryInstallerLogging $install 'msi' 'Install' $source $recipe $Job $msi -SourceCodes $sourceCodes -BeforeInstall $upgrade}}
    elseif($installerType -eq 'exe'){
        # An outer ZIP's engine metadata does not describe its inner executable.
        $declaredEngine=if($release.type -eq 'exe'){[string]$release.installerType}else{''}
        $engine=Get-FactoryInstallerEngine $installer $declaredEngine
        $installerLogging=@{engine=$engine.engine;source=$engine.source;status=(Get-FactoryNativeLogPolicy $engine.engine ([string]$shortcuts.installArgs))}
        $install=Set-FactoryInstallerLogging $install $engine.engine 'Install' $source $recipe $Job $msi -SourceCodes $sourceCodes -BeforeInstall $upgrade
        # A packaged removal uses the same verified executable. An arbitrary registered
        # or external uninstaller may use a different engine; never borrow its switches.
        if($recipe.uninstallMode -eq 'installer' -and -not $recipe.uninstallScript){$uninstall=Set-FactoryInstallerLogging $uninstall $engine.engine 'Uninstall' $source}
    }
    if($sourceCodes.Count -and $installerType -eq 'msp'){$install=Set-FactoryMspReturnCodes $install $sourceCodes}
    if($msix){
        if($sourceCodes.Count){$install=Set-FactoryAppxReturnCodes $install $sourceCodes}
        if($upgrade){$install=$upgrade+$install}
    }
    $scriptPath=Join-Path $source 'Invoke-AppDeployToolkit.ps1'
    $script=Get-Content -LiteralPath $scriptPath -Raw
    $requireAdminPattern='(?m)^    RequireAdmin = \$true\r?$'
    try{$toolkitVersion=[string](Import-PowerShellDataFile -LiteralPath (Join-Path $source 'PSAppDeployToolkit\PSAppDeployToolkit.psd1')).ModuleVersion}catch{New-FactoryError -Code 'PSADT_TEMPLATE_INCOMPATIBLE' -Message 'The copied PSADT module manifest could not be read.'}
    if($toolkitVersion -cne '4.1.8' -or [regex]::Matches($script,$requireAdminPattern).Count -ne 1){New-FactoryError -Code 'PSADT_TEMPLATE_INCOMPATIBLE' -Message 'Expected PSADT ModuleVersion 4.1.8 and exactly one RequireAdmin = $true placeholder.'}
    if($userContext){$script=[regex]::Replace($script,$requireAdminPattern,'    RequireAdmin = $$false')}
    if($recipe.installerPolicy){
        foreach($entry in @(@{name='AppSuccessExitCodes';types=@('success')},@{name='AppRebootExitCodes';types=@('softReboot','hardReboot')})){
            $codes=@($recipe.installerPolicy.returnCodes | Where-Object {$_.type -in $entry.types} | ForEach-Object {[int]$_.returnCode})
            $pattern='(?m)^    '+$entry.name+' = @\([^\r\n]*\)\r?$'
            if([regex]::Matches($script,$pattern).Count -ne 1){throw ('PSADT return code placeholder missing: '+$entry.name)}
            $script=[regex]::Replace($script,$pattern,('    '+$entry.name+' = @('+($codes -join ', ')+')'))
        }
    }
    foreach($pair in @{AppVendor=$recipe.publisher;AppName=$recipe.name;AppVersion=$release.version;AppArch=$recipe.architecture}.GetEnumerator()){
        $pattern='(?m)^    '+$pair.Key+" = ''\r?$"
        if([regex]::Matches($script,$pattern).Count -ne 1){throw ('PSADT template placeholder not found: '+$pair.Key)}
        $replacement='    '+$pair.Key+' = '+(Quote-PS $pair.Value)
        $script=[regex]::Replace($script,$pattern,[Text.RegularExpressions.MatchEvaluator]{param($match) $replacement})
    }
    $script=Set-FactoryDesktopShortcutHooks $script $shortcuts $source
    $script=Set-FactoryRunningAppPolicy $script $recipe $source -BuildContext $Job -MsiMetadata $msi -MsixMetadata $msix
    $script=Set-FactoryRunningAppUi $script $settings $recipe
    $updateResilience=@{version=1;enabled=$false;reason=$(if($recipe.updateResilience -eq 'off'){'opted-out'}else{'missing-marker-id'})}
    if($recipe.updateResilience -ne 'off' -and -not [string]::IsNullOrWhiteSpace([string]$Job.markerId)){
        $updateResilience=@{version=1;enabled=$true;markerId=([guid]$Job.markerId).ToString('D').ToLowerInvariant();verification=$true}
    }elseif($recipe.updateResilience -ne 'off'){$buildNotes+='Update resilience disabled: the build payload has no markerId.'}
    $script=Set-FactoryUpdateResilience $script $recipe ([string]$Job.markerId) $(if($userContext){'user'}else{'system'}) $source
    $script=Set-FactoryUpdaterControl $script $recipe $release $updater ([string]$Job.markerId)
    $script=Set-FactoryCustomization $script $recipe $release $source
    if($customPlan.commands.repair -and -not $recipe.repairScript){if(-not $script.Contains('## <Perform Repair tasks here>')){throw 'PSADT repair placeholder missing'};$script=$script.Replace('## <Perform Repair tasks here>',(Get-FactoryScriptContext $recipe $release)+$customPlan.commands.repair)}
    foreach($phase in @(@{name='Installation';custom=$recipe.installScript;command=$install},@{name='Uninstallation';custom=$recipe.uninstallScript;command=$uninstall})){
        $marker='## <Perform '+$phase.name+' tasks here>'
        if(-not $script.Contains($marker)){if($phase.custom){continue};throw ('PSADT template placeholder missing: '+$marker)}
        $script=$script.Replace($marker,$phase.command)
    }
    $script=$script.Replace("        Show-ADTInstallationPrompt -Message 'You can customize text to appear at the end of an install or remove it completely for unattended installations.' -ButtonRightText 'OK' -NoWait",'        # Completion is reported through the deployment exit code.')
    if($userContext){$script=Set-FactoryUserExecution $script}
    Set-Content -LiteralPath $scriptPath -Value $script -Encoding UTF8
    $psadtBranding=Set-FactoryPsadtBranding $settings $recipe $source
    $config=@"
@{
  $($psadtBranding.assetsConfig)
  Toolkit = @{
    CompanyName = $(Quote-PS $settings.companyName)
    LogPath = $(Quote-PS $settings.logPath)
    CachePath = $(Quote-PS $settings.cachePath)
    LogMaxHistory = $($settings.logMaxHistory)
    LogMaxSize = $($settings.logMaxSize)
    CompressLogs = `$$($settings.compressLogs.ToString().ToLowerInvariant())
  }
  MSI = @{ LogPath = $(Quote-PS $settings.msiLogPath); LoggingOptions = '/L*V' }
  $($psadtBranding.uiConfig)
}
"@
    if($userContext){$config=@"
@{
  $($psadtBranding.assetsConfig)
  Toolkit = @{
    CompanyName = $(Quote-PS $settings.companyName)
    LogPath = $(Quote-PS '$envLocalAppData\FLYTIMP\Logs')
    LogPathNoAdminRights = $(Quote-PS '$envLocalAppData\FLYTIMP\Logs')
    CachePath = $(Quote-PS '$envLocalAppData\FLYTIMP\Cache')
    TempPath = $(Quote-PS '$envTemp')
    TempPathNoAdminRights = $(Quote-PS '$envTemp')
    RegPath = 'HKCU:\SOFTWARE'
    RegPathNoAdminRights = 'HKCU:\SOFTWARE'
    LogMaxHistory = $($settings.logMaxHistory)
    LogMaxSize = $($settings.logMaxSize)
    CompressLogs = `$$($settings.compressLogs.ToString().ToLowerInvariant())
  }
  MSI = @{ LogPath = $(Quote-PS '$envLocalAppData\FLYTIMP\Logs\MSI'); LogPathNoAdminRights = $(Quote-PS '$envLocalAppData\FLYTIMP\Logs\MSI'); LoggingOptions = '/L*V' }
  $($psadtBranding.uiConfig)
}
"@}
    Set-Content -LiteralPath (Join-Path $source 'Config\config.psd1') -Value $config -Encoding UTF8
    $rules=New-FactoryDetectionRules $recipe $release $msi $msix $patch ([string]$Job.markerId) -VerifyPreviousRemoval:([bool]$upgrade)
    if($recipe.architecture -eq 'arm64' -and $release.type -notin @('script','msix','appx','msp') -and $recipe.detectionMode -eq 'custom'){
        $architectureQuery=Get-FactoryVersionQuery $recipe $msi $release
        $guard="`$Explain = `$args -contains '-Explain'; `$FactoryArchitectureVerified = `$false; try {`r`n"+$architectureQuery+"`r`n`$FactoryArchitectureVerified = `$versions.Count -gt 0 } catch {}`r`n"
        $rules.detection=$guard+"if (-not `$FactoryArchitectureVerified) { exit 1 }`r`n"+$rules.detection
        $requirementGuard=$guard.Replace('$versions.Count -gt 0','($versions.Count -gt 0 -or $repairVersions.Count -gt 0)')
        $rules.requirement=$requirementGuard+"if (-not `$FactoryArchitectureVerified) { Write-Output 'False'; exit 0 }`r`n"+$rules.requirement
    }
    $detection=$rules.detection;$requirement=$rules.requirement
    $detectPath=Join-Path $output 'Detect.ps1';$requirePath=Join-Path $output 'Require-Installed.ps1'
    Set-Content -LiteralPath $detectPath -Value $detection -Encoding UTF8
    Set-Content -LiteralPath $requirePath -Value $requirement -Encoding UTF8
    if($updateResilience.enabled){Copy-Item -LiteralPath $detectPath -Destination (Join-Path $source 'SupportFiles\FactoryScripts\FactoryDetect.ps1') -Force}
    foreach($file in @($scriptPath,$detectPath,$requirePath,(Join-Path $source 'Config\config.psd1'))){
        $parseErrors=$null;$parseTokens=$null;[void][Management.Automation.Language.Parser]::ParseFile($file,[ref]$parseTokens,[ref]$parseErrors)
        if($parseErrors){throw "Generated PowerShell has syntax errors: $($parseErrors.Message -join '; ')"}
    }
    $signFiles=@($detectPath,$requirePath)
    if($Job.customSource){$signFiles+=@($Job.customSource.files | Where-Object {$_.path -match '\.(ps1|psm1|psd1)$'} | ForEach-Object {Join-Path (Join-Path $source 'Files') $_.path.Replace('/','\')})}
    $codeSigning=Set-FactoryCodeSignatures $settings.codeSigning $source $signFiles
    $tool=Join-Path $Job.runtimeRoot 'IntuneWinAppUtil.exe'
    $lock=Get-Content (Join-Path $Job.runtimeRoot 'runtime-lock.json') -Raw | ConvertFrom-Json
    if((Get-FileHash $tool).Hash -ne $lock.intuneWinSha256){throw 'Content Prep Tool checksum mismatch'}
    $toolSig=Get-AuthenticodeSignature $tool
    if($toolSig.Status -ne 'Valid' -or -not (Test-FactorySignerIdentity $toolSig.SignerCertificate 'CN=Microsoft Corporation')){throw 'Content Prep Tool signature validation failed'}
    $packageDir=Join-Path $output 'Package';New-Item -ItemType Directory -Path $packageDir | Out-Null
    $sourceManifest=@(Get-FactorySourceManifest $source $InstallerFiles.hashes)
    $process=Start-Process -FilePath $tool -ArgumentList @('-c',('"'+$source+'"'),'-s','Invoke-AppDeployToolkit.exe','-o',('"'+$packageDir+'"'),'-q') -Wait -PassThru -WindowStyle Hidden
    if($process.ExitCode -ne 0){throw "Content Prep Tool failed: $($process.ExitCode)"}
    $package=Get-ChildItem -LiteralPath $packageDir -Filter '*.intunewin' | Select-Object -First 1
    if(-not $package){throw 'Content Prep Tool produced no .intunewin file'}
    $preparedManifest=@(Get-FactorySourceManifest $source $InstallerFiles.hashes)
    if($sourceManifest.Count -ne $preparedManifest.Count){throw 'Package source changed during content preparation'}
    for($i=0;$i -lt $sourceManifest.Count;$i++){foreach($field in @('path','sha256','bytes')){if($sourceManifest[$i][$field] -ne $preparedManifest[$i][$field]){throw 'Package source changed during content preparation'}}}
    $result=@{detectionTransport='file-bytes';msix=$msix;desktopShortcuts=$shortcuts;updatesSupported=$rules.updatesSupported;packagePath=$package.FullName;packageSha256=(Get-FileHash $package.FullName).Hash;packageBytes=$package.Length;installerSha256=$hash;signature=$signature.Status.ToString();signer=if($signature.SignerCertificate){$signature.SignerCertificate.Subject}else{''};iconPath=$icon;detectionPath=$detectPath;requirementPath=$requirePath;detectionSha256=(Get-FileHash $detectPath).Hash;requirementSha256=(Get-FileHash $requirePath).Hash;codeSigning=$codeSigning;msi=$msi;toolkitVersion=$toolkitVersion;sourcePath=$source;installCommand="Invoke-AppDeployToolkit.exe -DeploymentType Install -DeployMode $($settings.deployMode)";uninstallCommand='Invoke-AppDeployToolkit.exe -DeploymentType Uninstall -DeployMode Silent'}
    # Hash final signed script/config bytes. Packaging alone never asserts endpoint success.
    $result.runtime=@{lock=$lock;powershellVersion=$PSVersionTable.PSVersion.ToString();toolkitVersion=$toolkitVersion}
    if($signature.SignerCertificate){$attributes=Get-FactorySignerAttributes $signature.SignerCertificate.Subject;$result.signerIdentity=@{commonName=(@($attributes.CN) -join ' / ');organization=(@($attributes.O) -join ' / ');issuer=[string]$signature.SignerCertificate.Issuer}}
    $result.architectureEvidence=$architectureEvidence;$result.sourceManifest=$sourceManifest
    $result.installationPlan=$installationPlan
    $result.updateResilience=$updateResilience
    if($buildNotes.Count){$result.buildNotes=$buildNotes}
    if($installerType -eq 'msi' -and -not $recipe.installScript){$result.msiArguments=$msiArgs}
    $result.installerLogging=$installerLogging
    # installerSha256 retains the source/archive hash; identify the executable inside ZIPs separately.
    if($downloadBytes){$result.installerBytes=$downloadBytes}
    $result.payloadInstallerSha256=$payloadHash
    if($msix){$result.packageFormat=$format}
    if($msix -and $msix.isBundle){
        $result.installerPrimaryPath=$installerName.Replace('\','/')
        # The download plan may still carry the unnormalised name for a customer source.
        $msix.installerPrimaryPath=$result.installerPrimaryPath
    }
    # These modules have build entry points even when their device features are disabled.
    $modules=@('Factory.Core','BuildCatalogue','Architecture','Branding','CodeSigning','Customization','DesktopShortcuts','Detection','InstallationContext','InstallerControls','RunningAppPolicy','SignerTrust','UpdateResilience')
    if($Job.customSource -or $Job.verifiedInstaller){$modules+='CustomSources'}
    if($installerType -in @('msix','appx')){$modules+='Msix'}
    if($installerType -eq 'msp' -or $customPlan.patches.Count){$modules+='Patch'}
    if($installerType -in @('msi','exe')){$modules+='StaticInstallerChecks'}
    if($usesSourceCodes -or ($userContext -and $installerType -eq 'exe')){$modules+='InstallerLogging'}
    if($canExtractInstallerIcon -and -not $recipe.iconBase64 -and ($recipe.iconSource -eq 'installer' -or $iconFallback)){$modules+='InstallerIcon'}
    # Native user MSI removal is generated before the custom-script override is applied.
    $nativeUserMsi=$installerType -eq 'msi' -and -not $msi.IsWrapper -and $userContext
    $exeRemoval=$installerType -eq 'exe' -or ($installerType -eq 'msi' -and $msi.IsWrapper)
    $registryRemoval=$recipe.uninstallRegistryKey -and $recipe.uninstallMode -notin @('installer','executable')
    if($nativeUserMsi -or ($upgrade -and $exeRemoval) -or ($exeRemoval -and -not $recipe.uninstallScript -and ($recipe.uninstallMode -eq 'automatic' -or $registryRemoval))){$modules+='AutomaticUninstall'}
    foreach($name in @('RunningAppDiscovery','RunningAppRollback','ShortcutCleanup')){
        $file=if($name -eq 'ShortcutCleanup'){'Factory-ShortcutCleanup'}else{$name}
        if(Test-Path -LiteralPath (Join-Path $source ('SupportFiles/FactoryScripts/'+$file+'.ps1'))){$modules+=$name}
    }
    $FactoryBuildSelections.modules=@($modules | ForEach-Object {'powershell/'+$_+'.ps1'})
    $FactoryBuildSelections.type=$installerType
    $FactoryBuildSelections.msi=$msi
    $FactoryBuildSelections.engine=$installerLogging.engine
    $FactoryBuildSelections.registeredIdentities=$FactoryBuildSelections.registeredIdentities.ToArray()
    $result.installerFacts=$FactoryBuildSelections
    $result.generatedScripts=@(Get-FactoryScriptEvidence $source)
    $result.uninstallCommand='Invoke-AppDeployToolkit.exe -DeploymentType Uninstall -DeployMode '+(Get-FactoryUninstallDeployMode $settings $recipe)
    if($iconFallback){$result.iconFallback=$iconFallback}
    if($updater){$result.updaterControl=[ordered]@{mode=$updater.mode;policy=$updater.id;name=$updater.name;registryValues=$updater.registry.Count;installArguments=@($updater.arguments | ForEach-Object {[string]$_.value})}}
    if($patch){$result.patchOnly=$true;$result.patch=[ordered]@{patchCode=$patch.patchCode;targets=@($patch.targets);obsoletes=@($patch.obsoletes);note=$patchNote};if($patchNote){$result.patchNote=$patchNote}}
    @{release=$release;recipe=$recipe;settings=$settings;result=$result} | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath (Join-Path $output 'manifest.json') -Encoding UTF8
    $result
}
