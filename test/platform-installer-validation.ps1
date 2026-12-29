$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\powershell\Platform-InstallSupport.ps1')
$fixture=Join-Path ([IO.Path]::GetTempPath()) ('flytimp-install-validation-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture | Out-Null
# Remove the fixture even when a validation step fails.
try{
$valid=Test-FlytimpInstallInput -Root (Join-Path $fixture 'app') -DnsName 'console.example.com' -Port 8443 -AllowedNetworks @('192.0.2.0/24','2001:db8::/64')
$hidden=Join-Path $fixture 'hidden'
New-Item -ItemType Directory -Path (Join-Path $hidden 'visible') -Force | Out-Null
[IO.File]::SetAttributes($hidden, [IO.File]::GetAttributes($hidden) -bor [IO.FileAttributes]::Hidden)
$null=Test-FlytimpInstallInput -Root (Join-Path $hidden 'visible\app') -DnsName 'console.example.com' -Port 8443 -AllowedNetworks @('192.0.2.0/24')
foreach($bad in @('0.0.0.0/0','*','192.0.2.0/33','not-a-network')){try{$null=Test-FlytimpInstallInput -Root (Join-Path $fixture 'app') -DnsName 'console.example.com' -Port 8443 -AllowedNetworks @($bad);throw 'Expected failure'}catch{if($_.Exception.Message -eq 'Expected failure'){throw}}}
$rsa=[Security.Cryptography.RSA]::Create(2048)
$request=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=console.example.com',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
$builder=[Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new();$builder.AddDnsName('console.example.com');$builder.AddDnsName('second.example.com');$request.CertificateExtensions.Add($builder.Build())
$cert=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-1),[DateTimeOffset]::UtcNow.AddDays(10))
$pfx=Join-Path $fixture 'test.pfx';[IO.File]::WriteAllBytes($pfx,$cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'fixture-password'))
$password=ConvertTo-SecureString 'fixture-password' -AsPlainText -Force
foreach($dns in @('console.example.com','second.example.com')){$loaded=Read-FlytimpPfx -Path $pfx -Password $password -DnsName $dns;$loaded.Dispose()}
$expired=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-10),[DateTimeOffset]::UtcNow.AddDays(-1))
$expiredFile=Join-Path $fixture 'expired.pfx';[IO.File]::WriteAllBytes($expiredFile,$expired.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'fixture-password'));$expired.Dispose()
try{$null=Read-FlytimpPfx -Path $expiredFile -Password $password -DnsName 'console.example.com';throw 'Expected expiry rejection'}catch{if($_.Exception.Message -eq 'Expected expiry rejection'){throw}}
try{$null=Read-FlytimpPfx -Path $pfx -Password $password -DnsName 'wrong.example.com';throw 'Expected wrong-host rejection'}catch{if($_.Exception.Message -eq 'Expected wrong-host rejection'){throw}}
try{$wrong=ConvertTo-SecureString 'wrong' -AsPlainText -Force;$null=Read-FlytimpPfx -Path $pfx -Password $wrong -DnsName 'console.example.com';throw 'Expected password rejection'}catch{if($_.Exception.Message -eq 'Expected password rejection'){throw}}
$cert.Dispose();$rsa.Dispose();$password.Dispose();$wrong.Dispose()
Write-Output 'Network, multi-SAN certificate, hostname, expiry and password validation passed.'

$source=Join-Path $fixture 'source';$entries=@()
foreach($name in @('package.json','package-lock.json','server/index.js','powershell/Initialize-Runtime.ps1','tools/verify-installation.mjs')){
    $file=Join-Path $source $name;New-Item -ItemType Directory -Path (Split-Path $file -Parent) -Force | Out-Null
    [IO.File]::WriteAllText($file,'{"version":"0.32.0"}')
    $entries+=@(@{path=$name;sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash})
}
$manifestFile=Join-Path $source 'release-manifest.json'
function Write-FixtureManifest($Files){@{version='0.32.0';dirty=$false;files=@($Files)} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestFile -Encoding UTF8}
Write-FixtureManifest $entries;$null=Test-FlytimpInstallSource -Source $source
foreach($files in @(@($entries+$entries[0]),@($entries[0..3]),@($entries+@{path='../escape';sha256=('a'*64)}))){
    Write-FixtureManifest $files
    try{$null=Test-FlytimpInstallSource -Source $source;throw 'Expected manifest rejection'}catch{if($_.Exception.Message -eq 'Expected manifest rejection'){throw}}
}
Write-FixtureManifest $entries;[IO.File]::AppendAllText((Join-Path $source 'server/index.js'),'tampered')
try{$null=Test-FlytimpInstallSource -Source $source;throw 'Expected integrity rejection'}catch{if($_.Exception.Message -eq 'Expected integrity rejection'){throw}}
Write-Output 'Duplicate, incomplete, unsafe and tampered release manifests rejected.'
}finally{Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue}
