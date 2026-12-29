import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp.js';

const wrapper = readFileSync(new URL('../powershell/Invoke-Factory.ps1', import.meta.url), 'utf8');
const between = (from, to) => {
  const start = wrapper.indexOf(from);
  const end = wrapper.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `wrapper markers not found in order: ${from} ... ${to}`);
  return wrapper.slice(start, end);
};
// The parts of the wrapper under test: the signature read and the wording added to the failure.
// The reader ends where the action dispatch starts (its own try block), never at an Action branch inside it.
const reader = between(
  '$script:FactorySignatureDiagnosis=$null',
  '$script:factoryPublishEntered=$false',
);
// Node can pass on PowerShell 7 module paths; the wrapper loads this host's own modules first.
const builtins = between('foreach($builtin in @(', '$script:FactorySignatureDiagnosis=$null');
const wording = between(
  '    $signatureDiagnosis=$script:FactorySignatureDiagnosis',
  '    $failure=@{ok=$false;error=$message}',
);

test('a signature Windows cannot verify reports the reason and the certificate chain', (t) => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell only');
  assert.ok(
    reader.includes('function Get-AuthenticodeSignature') && wording.includes('Windows reported'),
  );
  const dir = tempDir('signature-diagnosis-');
  const script = join(dir, 'check.ps1');
  writeFileSync(
    script,
    `$ErrorActionPreference='Stop'
$Action='Build'
${builtins}
${reader}
$dir=Split-Path $PSCommandPath -Parent
# A certificate that exists in memory only and chains to no trusted root.
$key=[Security.Cryptography.RSA]::Create(2048)
$request=New-Object Security.Cryptography.X509Certificates.CertificateRequest('CN=FLYTIMP test signer, O=FLYTIMP test',$key,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
$usage=New-Object Security.Cryptography.OidCollection
[void]$usage.Add((New-Object Security.Cryptography.Oid '1.3.6.1.5.5.7.3.3'))
$request.CertificateExtensions.Add((New-Object Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension($usage,$false)))
$certificate=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1),[DateTimeOffset]::UtcNow.AddDays(1))
$signed=Join-Path $dir 'signed.ps1';Set-Content -LiteralPath $signed -Value "'signed'"
[void](Set-AuthenticodeSignature -LiteralPath $signed -Certificate $certificate)
$plain=Join-Path $dir 'plain.ps1';Set-Content -LiteralPath $plain -Value "'plain'"
$out=@{}
$out.plain=[string](Get-AuthenticodeSignature -LiteralPath $plain -ErrorAction Stop).Status
$out.afterPlain=$null -eq $script:FactorySignatureDiagnosis
$out.positional=[string](Get-AuthenticodeSignature (Join-Path $PSHOME 'powershell.exe')).Status
$watch=[Diagnostics.Stopwatch]::StartNew()
$out.signed=[string](Get-AuthenticodeSignature -LiteralPath $signed).Status
$out.seconds=[int]$watch.Elapsed.TotalSeconds
$Action='InspectCustomSource';$watch.Restart()
$out.inspected=[string](Get-AuthenticodeSignature -LiteralPath $signed).Status
$out.inspectSeconds=[int]$watch.Elapsed.TotalSeconds
$message="Installer signature validation failed: $($out.signed). A valid Authenticode signature is required by this recipe."
${wording}
$out.message=$message
$tampered=Join-Path $dir 'tampered.ps1';$bytes=[IO.File]::ReadAllBytes($signed);$bytes[[Array]::IndexOf($bytes,[byte]0x73)]=0x53;[IO.File]::WriteAllBytes($tampered,$bytes)
$script:FactorySignatureDiagnosis=$null
$out.tampered=[string](Get-AuthenticodeSignature -LiteralPath $tampered).Status
$out.tamperedReason=$script:FactorySignatureDiagnosis.message
$out.dir=$dir
$message='Another failure'
${wording}
$out.other=$message
'RESULT:'+($out|ConvertTo-Json -Compress)
`,
  );
  const output = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { encoding: 'utf8', timeout: 120000 },
  );
  const out = JSON.parse(output.match(/RESULT:(\{.*\})/)[1]);
  assert.equal(out.plain, 'NotSigned');
  assert.equal(out.afterPlain, true);
  assert.equal(out.positional, 'Valid');
  assert.equal(out.signed, 'UnknownError');
  assert.ok(out.seconds >= 10, 'a build reads the unverified signature three times');
  assert.equal(out.inspected, 'UnknownError');
  assert.ok(out.inspectSeconds < 5, 'only a build waits for a second read');
  // Windows names the file in this reason; only its name is kept.
  assert.equal(out.tampered, 'HashMismatch');
  assert.ok(out.tamperedReason.includes('tampered.ps1'));
  assert.ok(!out.tamperedReason.toLowerCase().includes(out.dir.toLowerCase()));
  assert.match(
    out.message,
    /^Installer signature validation failed: UnknownError\. A valid Authenticode signature is required by this recipe\. Windows reported: \S.* Certificate chain: [A-Za-z, ]*UntrustedRoot[A-Za-z, ]*\. The check was repeated twice\./,
  );
  assert.equal(out.other, 'Another failure');
});
