// PFX files for listener tests, made in memory by Windows for each test process. Node can load a
// PFX but not write one, and the repository never contains a private key.
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';

export const pfxPassword = 'fixture-password';
/** Name, DNS name, first and last day from now, usage, what the PFX contains besides the leaf, and
 * optionally RSA bits or an EC curve, and a key usage. */
const plan = [
  ['old', 'console.example.test', -10, 90, 'server', 'self'],
  ['next', 'console.example.test', -1, 90, 'server', 'chain'],
  ['wildcard', '*.example.test', -1, 60, 'server', 'chain'],
  ['otherName', 'other.example.test', -1, 60, 'server', 'chain'],
  ['expiring', 'console.example.test', -30, 0.5, 'server', 'chain'],
  ['future', 'console.example.test', 2, 60, 'server', 'chain'],
  ['clientOnly', 'console.example.test', -1, 60, 'client', 'chain'],
  ['noChain', 'console.example.test', -1, 60, 'server', 'leaf'],
  ['weak', 'console.example.test', -1, 60, 'server', 'self', 1024],
  ['p384', 'console.example.test', -1, 60, 'server', 'self', 'nistP384', 'DigitalSignature'],
  ['p521', 'console.example.test', -1, 60, 'server', 'self', 'nistP521'],
  ['noSignature', 'console.example.test', -1, 60, 'server', 'chain', 2048, 'KeyEncipherment'],
];
const script = `$ErrorActionPreference='Stop'
$x='Security.Cryptography.X509Certificates.'
function New-Request($Subject,$Key=2048){
 if($Key -is [string]){$script:key=[Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve]::CreateFromFriendlyName($Key));return New-Object ($x+'CertificateRequest') $Subject,$script:key,([Security.Cryptography.HashAlgorithmName]::SHA256)}
 $script:key=[Security.Cryptography.RSA]::Create([int]$Key);New-Object ($x+'CertificateRequest') $Subject,$script:key,([Security.Cryptography.HashAlgorithmName]::SHA256),([Security.Cryptography.RSASignaturePadding]::Pkcs1)
}
$now=[DateTimeOffset]::UtcNow
$r=New-Request 'CN=Fixture CA';$r.CertificateExtensions.Add((New-Object ($x+'X509BasicConstraintsExtension') $true,$false,0,$true))
$ca=$r.CreateSelfSigned($now.AddDays(-60),$now.AddDays(300));$public=New-Object ($x+'X509Certificate2') (,$ca.RawData)
$serial=1;$out=@{}
foreach($p in ('${JSON.stringify(plan)}' | ConvertFrom-Json)){
 $r=if($p[6]){New-Request ('CN='+$p[0]) $p[6]}else{New-Request ('CN='+$p[0])}
 if($p[7]){$r.CertificateExtensions.Add((New-Object ($x+'X509KeyUsageExtension') ([Security.Cryptography.X509Certificates.X509KeyUsageFlags]$p[7]),$true))}
 $san=New-Object ($x+'SubjectAlternativeNameBuilder');$san.AddDnsName($p[1]);$r.CertificateExtensions.Add($san.Build())
 $oids=New-Object Security.Cryptography.OidCollection;[void]$oids.Add((New-Object Security.Cryptography.Oid $(if($p[4] -eq 'client'){'1.3.6.1.5.5.7.3.2'}else{'1.3.6.1.5.5.7.3.1'})))
 $r.CertificateExtensions.Add((New-Object ($x+'X509EnhancedKeyUsageExtension') $oids,$false))
 $from=$now.AddDays($p[2]);$to=$now.AddDays($p[3]);$c=New-Object ($x+'X509Certificate2Collection')
 if($p[5] -eq 'self'){[void]$c.Add($r.CreateSelfSigned($from,$to))}
 else{$serial++;$leaf=$r.Create($ca,$from,$to,[byte[]](1,$serial));[void]$c.Add([Security.Cryptography.X509Certificates.RSACertificateExtensions]::CopyWithPrivateKey($leaf,$script:key));if($p[5] -eq 'chain'){[void]$c.Add($public)}}
 $public509=if($p[5] -eq 'self'){$c[0].RawData}else{$leaf.RawData}
 $out[$p[0]]=@{pfx=[Convert]::ToBase64String($c.Export('Pfx','${pfxPassword}'));cer=[Convert]::ToBase64String($public509)}
}
$out|ConvertTo-Json -Compress`;
export function pfxFixtures() {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    input: script + '\n\n',
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 ** 2,
  });
  if (result.status || !result.stdout.trim())
    throw Error('Creating the PFX fixtures failed: ' + result.stderr);
  return Object.fromEntries(
    Object.entries(JSON.parse(result.stdout)).map(([name, { pfx, cer }]) => [
      name,
      {
        pfx,
        fingerprint: new X509Certificate(Buffer.from(cer, 'base64')).fingerprint256
          .replaceAll(':', '')
          .toLowerCase(),
      },
    ]),
  );
}
