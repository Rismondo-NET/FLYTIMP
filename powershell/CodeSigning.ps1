function Get-FactorySigningCertificate($Profile){
    if($Profile.certificateThumbprint -notmatch '^[A-Fa-f0-9]{40}$'){throw 'A code signing certificate thumbprint is required'}
    $timestamp=[uri]$Profile.timestampServer
    if(-not $timestamp.IsAbsoluteUri -or $timestamp.Scheme -ne 'http' -or $timestamp.UserInfo -or $timestamp.Fragment){throw 'Authenticode requires an HTTP timestamp server URL without credentials'}
    $cert=Get-Item -LiteralPath ('Cert:\LocalMachine\My\'+$Profile.certificateThumbprint) -ErrorAction Stop
    if(-not $cert.HasPrivateKey){throw 'Code signing certificate has no private key'}
    if($cert.NotBefore -gt (Get-Date) -or $cert.NotAfter -le (Get-Date)){throw 'Code signing certificate is expired or not yet valid'}
    if('1.3.6.1.5.5.7.3.3' -notin @($cert.EnhancedKeyUsageList | ForEach-Object {$_.ObjectId.Value})){throw 'Certificate must have the Code Signing enhanced key usage'}
    if(-not $cert.Verify()){throw 'Code signing certificate chain is not trusted or failed validation on the packaging host'}
    $cert
}
function Test-FactorySigningProfile($Profile){
    $cert=Get-FactorySigningCertificate $Profile
    # Opening the key catches service-account ACL problems without exporting it or signing a test program.
    $key=$null
    try {
        $key=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
        if(-not $key){throw 'This worker requires an RSA code signing key accessible without interactive prompts'}
    } finally {if($key){$key.Dispose()}}
    @{valid=$true;thumbprint=$cert.Thumbprint;subject=$cert.Subject;notAfter=$cert.NotAfter.ToUniversalTime().ToString('o');timestampServer=$Profile.timestampServer;message='Certificate and private key are accessible. Timestamping and every signature are verified during the build.'}
}
function Set-FactoryCodeSignatures($Profile,[string]$Source,[string[]]$AdditionalFiles){
    if(-not $Profile -or -not $Profile.enabled){return @{enabled=$false;files=@()}}
    $cert=Get-FactorySigningCertificate $Profile
    $files=@(Get-ChildItem -LiteralPath $Source -File | Where-Object {$_.Extension -in @('.ps1','.psm1','.psd1')} | ForEach-Object {$_.FullName})
    # Keep the upstream toolkit and installers intact. Sign the deployment's customization directories.
    foreach($folder in @('Config','Strings','PSAppDeployToolkit.Extensions','SupportFiles\FactoryScripts')){
        $path=Join-Path $Source $folder
        if(Test-Path -LiteralPath $path){$files+=@(Get-ChildItem -LiteralPath $path -File -Recurse | Where-Object {$_.Extension -in @('.ps1','.psm1','.psd1')} | ForEach-Object {$_.FullName})}
    }
    $files+=@($AdditionalFiles);$evidence=@()
    foreach($file in @($files | Sort-Object -Unique)){
        $signature=Set-AuthenticodeSignature -LiteralPath $file -Certificate $cert -HashAlgorithm SHA256 -IncludeChain NotRoot -TimestampServer $Profile.timestampServer -ErrorAction Stop
        $signature=Get-AuthenticodeSignature -LiteralPath $file -ErrorAction Stop
        if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $cert.Thumbprint){throw ('Code signing verification failed for '+[IO.Path]::GetFileName($file)+': '+$signature.Status)}
        if(-not $signature.TimeStamperCertificate){throw ('Timestamp missing for '+[IO.Path]::GetFileName($file)+'. The build is stopped; no unsigned fallback is allowed.')}
        $evidence+=@{path=$file;sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash;timestampSigner=$signature.TimeStamperCertificate.Subject}
    }
    @{enabled=$true;certificateThumbprint=$cert.Thumbprint;subject=$cert.Subject;certificateExpiresAt=$cert.NotAfter.ToUniversalTime().ToString('o');timestampServer=$Profile.timestampServer;algorithm='SHA256';files=$evidence}
}
