import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  linkSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
import { powershellEnv } from './powershell-env.js';

test(
  'Windows installer validates network scopes and PFX names, expiry and credentials',
  { skip: process.platform !== 'win32' },
  () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/platform-installer-validation.ps1'),
      ],
      { encoding: 'utf8', timeout: 60000, windowsHide: true },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  },
);

test(
  'the runtime snapshot of an update copies and restores hidden folders and still refuses links',
  { skip: process.platform !== 'win32' },
  () => {
    const root = tempDir('hidden runtime '),
      harness = join(root, 'harness.ps1');
    writeFileSync(
      harness,
      `param($Support,$Root)
$ErrorActionPreference='Stop'
. $Support
$runtime=Join-Path $Root 'runtime';$backup=Join-Path $Root 'data\\backups\\one'
New-Item -ItemType Directory -Path (Join-Path $runtime 'module'),(Join-Path $runtime 'node-v24.14.0-win-x64'),$backup -Force|Out-Null
[IO.File]::WriteAllText((Join-Path $runtime 'module\\file.txt'),'original')
[IO.File]::WriteAllText((Join-Path $runtime 'node-v24.14.0-win-x64\\node.exe'),'node')
function Hide($path){[IO.File]::SetAttributes($path,[IO.File]::GetAttributes($path) -bor [IO.FileAttributes]::Hidden)}
Hide $runtime;Hide (Join-Path $runtime 'module')
Copy-FlytimpRuntime -Root $Root -Backup $backup
if([IO.File]::ReadAllText((Join-Path $backup 'runtime\\module\\file.txt')) -ne 'original'){throw 'Not copied'}
if(Test-Path -LiteralPath (Join-Path $backup 'runtime\\node-v24.14.0-win-x64')){throw 'Node copied'}
[IO.File]::WriteAllText((Join-Path $runtime 'module\\file.txt'),'changed')
Hide (Join-Path $backup 'runtime')
Copy-FlytimpRuntime -Root $Root -Backup $backup -Restore
if([IO.File]::ReadAllText((Join-Path $runtime 'module\\file.txt')) -ne 'original'){throw 'Not restored'}
if([IO.File]::ReadAllText((Join-Path $runtime 'node-v24.14.0-win-x64\\node.exe')) -ne 'node'){throw 'Node changed'}
$link=Join-Path $runtime 'link';New-Item -ItemType Junction -Path $link -Target $backup|Out-Null;Hide $link
try{Copy-FlytimpRuntime -Root $Root -Backup $backup;throw 'Link accepted'}catch{if($_.Exception.Message -notmatch 'reparse points'){throw}}
[IO.Directory]::Delete($link)
Write-Output 'HIDDEN_RUNTIME_PASSED'
`,
    );
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        harness,
        resolve('powershell/Platform-UpdateSupport.ps1'),
        root,
      ],
      { encoding: 'utf8', timeout: 60000, windowsHide: true },
    );
    assert.match(result.stdout, /HIDDEN_RUNTIME_PASSED/, result.stdout + result.stderr);
  },
);

test(
  'installation engine copies a verified release, preserves PFX settings and requires HTTPS health before completion',
  { skip: process.platform !== 'win32' },
  () => {
    const fixture = tempDir('flytimp installer '),
      source = join(fixture, 'source'),
      root = join(fixture, 'installed'),
      runner = join(fixture, 'runner');
    const put = (file, value) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, value);
    };
    const verifier = readFileSync('tools/verify-installation.mjs', 'utf8');
    const blockersImport =
      /const\s*\{\s*DatabaseSync\s*\}\s*=\s*await\s+import\('node:sqlite'\)\s*,\s*\{\s*updateBlockers\s*\}\s*=\s*await\s+import\('\.\.\/server\/platform-updates\.js'\)\s*;/;
    const healthBranch = /else\s+if\s*\(\s*mode\s*===\s*'health'\s*\)\s*\{/;
    assert.match(verifier, blockersImport, 'The fixture must replace the real platform blockers');
    assert.match(verifier, healthBranch, 'The fixture must inject its failing health response');
    const contents = {
      'package.json': JSON.stringify({ version: '0.32.0', type: 'module' }),
      'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {} }),
      'server/index.js': `import https from 'node:https';import fs from 'node:fs';const c=JSON.parse(fs.readFileSync('data/private/server.json'));https.createServer({pfx:fs.readFileSync(c.pfx),passphrase:c.passphrase},(req,res)=>res.end(JSON.stringify({status:'ok',version:'0.32.0'}))).listen(c.port,'127.0.0.1');`,
      'server/image-storage.js': readFileSync('server/image-storage.js', 'utf8'),
      'server/clock.js': readFileSync('server/clock.js', 'utf8'),
      'powershell/Initialize-Runtime.ps1':
        'param($Root)\n[IO.File]::WriteAllText((Join-Path $Root "runtime/runtime-lock.json"),"{}")',
      'tools/verify-installation.mjs': verifier
        .replace(
          blockersImport,
          "const {DatabaseSync}=await import('node:sqlite');const updateBlockers=()=>[];",
        )
        .replace(
          healthBranch,
          "else if(mode==='health'){const fs=await import('node:fs');const marker=join(root,'fail-next-health');if(fs.existsSync(marker)){fs.unlinkSync(marker);process.exit(1);}",
        ),
      'tools/release-dependencies.mjs': readFileSync('tools/release-dependencies.mjs', 'utf8'),
    };
    for (const [file, value] of Object.entries(contents)) put(join(source, file), value);
    put(
      join(source, 'release-manifest.json'),
      JSON.stringify({
        version: '0.32.0',
        dirty: false,
        files: Object.entries(contents).map(([path, value]) => ({
          path,
          sha256: createHash('sha256').update(value).digest('hex'),
        })),
      }),
    );
    // The retry marker permits an isolated pre-populated runtime. No real startup task is touched.
    put(
      join(root, 'data/private/install-state.json'),
      JSON.stringify({
        status: 'failed',
        version: '0.32.0',
        dnsName: 'console.example.com',
        port: 58443,
        certificateMode: 'Pfx',
      }),
    );
    const node = join(root, 'runtime/node-v24.14.0-win-x64/node.exe');
    mkdirSync(dirname(node), { recursive: true });
    try {
      linkSync(process.execPath, node);
    } catch {
      copyFileSync(process.execPath, node);
    }
    for (const file of [
      'Platform-Identity.ps1',
      'Platform-InstallSupport.ps1',
      'Platform-UpdateSupport.ps1',
    ]) {
      mkdirSync(runner, { recursive: true });
      copyFileSync(join('powershell', file), join(runner, file));
    }
    const engine = readFileSync('powershell/Install-Platform.ps1', 'utf8').replace(
      'Get-FlytimpServerFacts $Root $Source $Port $DnsName $SkipRuntime',
      'Get-FixtureFacts $Root $Source $Port',
    );
    put(join(runner, 'engine.ps1'), engine);
    put(
      join(runner, 'renew.ps1'),
      readFileSync('powershell/Update-HttpsCertificate.ps1', 'utf8').replace(
        /^#requires -RunAsAdministrator\r?\n/m,
        '',
      ),
    );
    put(
      join(runner, 'database.cjs'),
      'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[2]);db.exec("CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT \'\',body TEXT NOT NULL,PRIMARY KEY(kind,id))");db.close();',
    );
    const harness = join(runner, 'run.ps1');
    put(
      harness,
      `param($Root,$Source,$Engine)
$ErrorActionPreference='Stop'
$global:installerFixture=@{}
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') -Force
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security') -Force
function Get-FixtureFacts($Root,$Source,$Port){
 $facts=Get-FlytimpLocalFacts $Root $Source $Port
 $facts.Admin=$facts.Desktop64=$facts.Server=$true
 $facts.Build=20348;$facts.Free=20GB;$facts.Downloads=@()
 return $facts
}
function Get-ScheduledTask {param($TaskName,$ErrorAction)}
function Get-NetTCPConnection {param($LocalPort,$State,$ErrorAction) return $null}
function Set-Acl {param($LiteralPath,$AclObject) foreach($rule in $AclObject.Access){if($rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin @('S-1-5-18','S-1-5-32-544')){throw 'Unsafe certificate ACL'}}}
function icacls.exe { $global:LASTEXITCODE=0 }
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory) $global:installerFixture.action=@{Execute=$Execute;Argument=$Argument;WorkingDirectory=$WorkingDirectory};return $global:installerFixture.action}
function New-ScheduledTaskTrigger {param([switch]$AtStartup) @{}}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel) if($UserId -ne 'SYSTEM'){throw 'Unexpected account'};@{}}
function New-ScheduledTaskSettingsSet {param([switch]$StartWhenAvailable,$RestartCount,$RestartInterval,$ExecutionTimeLimit,$MultipleInstances) @{}}
function Register-ScheduledTask {param($TaskName,$Action,$Trigger,$Principal,$Settings,$Description,[switch]$Force) $global:installerFixture.registered=$TaskName;if($Settings.Priority -ne 4){throw 'The interactive server task requires normal priority'}}
function Get-NetFirewallRule {param($Name,$ErrorAction) return $null}
function New-NetFirewallRule {param($Name,$DisplayName,$Direction,$Action,$Protocol,$LocalPort,$RemoteAddress,$Program) if($RemoteAddress -ne '192.0.2.0/24'){throw 'Unexpected firewall scope'};$global:installerFixture.firewall=$LocalPort}
function Start-ScheduledTask {param($TaskName) $global:installerFixture.process=Start-Process -FilePath $global:installerFixture.action.Execute -ArgumentList $global:installerFixture.action.Argument -WorkingDirectory $global:installerFixture.action.WorkingDirectory -WindowStyle Hidden -PassThru}
$rsa=[Security.Cryptography.RSA]::Create(2048)
$request=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=console.example.com',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
$caKey=[Security.Cryptography.RSA]::Create(2048)
$caRequest=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Fixture CA',$caKey,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
$caRequest.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true,$false,0,$true))
$ca=$caRequest.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-2),[DateTimeOffset]::UtcNow.AddDays(30))
$issued=$request.Create($ca,[DateTimeOffset]::UtcNow.AddMinutes(-1),[DateTimeOffset]::UtcNow.AddDays(10),[Guid]::NewGuid().ToByteArray())
$cert=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::CopyWithPrivateKey($issued,$rsa)
$chain=[Security.Cryptography.X509Certificates.X509Certificate2Collection]::new();$null=$chain.Add($cert);$caPublic=[Security.Cryptography.X509Certificates.X509Certificate2]::new($ca.RawData);$null=$chain.Add($caPublic)
$pfx=Join-Path $Source 'fixture.pfx';[IO.File]::WriteAllBytes($pfx,$chain.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'fixture-password'))
$password=ConvertTo-SecureString 'fixture-password' -AsPlainText -Force
try{
 & $Engine -Root $Root -Source $Source -DnsName console.example.com -Port 58443 -AllowedNetworks '192.0.2.0/24' -CertificateMode Pfx -PfxPath $pfx -PfxPassword $password
 if($global:installerFixture.registered -ne 'FLYTIMP' -or $global:installerFixture.firewall -ne 58443){throw 'Missing task or firewall registration'}
 function Get-ScheduledTask {param($TaskName,$ErrorAction) if($TaskName -eq 'FLYTIMP'){[pscustomobject]@{Actions=[pscustomobject]$global:installerFixture.action}}}
 function Stop-ScheduledTask {param($TaskName) if($global:installerFixture.process){Stop-Process -Id $global:installerFixture.process.Id -ErrorAction SilentlyContinue}}
 function Disable-ScheduledTask {param($TaskName)}
 function Enable-ScheduledTask {param($TaskName)}
 & $global:installerFixture.action.Execute --no-warnings (Join-Path $PSScriptRoot 'database.cjs') (Join-Path $Root 'data/factory.sqlite')
 if($LASTEXITCODE -ne 0){throw 'Fixture database creation failed'}
 & (Join-Path $PSScriptRoot 'renew.ps1') -Root $Root -DnsName console.example.com -PfxPath $pfx -PfxPassword $password
 if(@(Get-ChildItem -LiteralPath (Join-Path $Root 'data/private') -Filter 'https-renewal-*').Count){throw 'Renewal secrets retained'}
 if(Test-Path (Join-Path $Root 'data/private/https.pfx')){throw 'Superseded PFX retained'}
 $before=[IO.File]::ReadAllText((Join-Path $Root 'data/private/server.json'))
 [IO.File]::WriteAllText((Join-Path $Root 'fail-next-health'),'fail')
 $failed=$false
 try{& (Join-Path $PSScriptRoot 'renew.ps1') -Root $Root -DnsName console.example.com -PfxPath $pfx -PfxPassword $password}catch{$failed=$true}
 if(-not $failed -or [IO.File]::ReadAllText((Join-Path $Root 'data/private/server.json')) -ne $before){throw 'Certificate rollback did not restore the previous configuration'}
 & $global:installerFixture.action.Execute (Join-Path $Root 'tools/verify-installation.mjs') health $Root console.example.com
 if($LASTEXITCODE -ne 0){throw 'Restored certificate health failed'}
}finally{if($global:installerFixture.process){Stop-Process -Id $global:installerFixture.process.Id -ErrorAction SilentlyContinue};$cert.Dispose();$rsa.Dispose();$password.Dispose()}
`,
    );
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        harness,
        root,
        source,
        join(runner, 'engine.ps1'),
      ],
      { encoding: 'utf8', timeout: 90000, windowsHide: true },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const state = JSON.parse(
      readFileSync(join(root, 'data/private/install-state.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    assert.equal(state.status, 'completed');
    assert.deepEqual(state.allowedNetworks, ['192.0.2.0/24']);
    assert.equal(state.ipAddress, '');
    assert.doesNotMatch(JSON.stringify(state), /fixture-password|fixture\.pfx/i);
    const config = JSON.parse(readFileSync(join(root, 'data/private/server.json'), 'utf8'));
    assert.equal(config.publicUrl, 'https://console.example.com:58443');
    assert.equal(config.passphrase, 'fixture-password');
    const log = readFileSync(join(root, 'data/private/installation.log'), 'utf8');
    assert.match(log, /Health/);
    assert.match(log, /Complete/);
    assert.ok(!log.includes('fixture-password'));
  },
);

const shell = ['powershell.exe', 'pwsh'].find(
  (name) => spawnSync(name, ['-NoProfile', '-Command', 'exit 0']).status === 0,
);
test('server checks and interrupted setup decisions', { skip: !shell }, () => {
  const result = spawnSync(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/platform-preflight.ps1'),
    ],
    { encoding: 'utf8', timeout: 90000, env: powershellEnv() },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test(
  'unattended checks emit records, report all blockers and never create the destination',
  { skip: !shell },
  () => {
    const fixture = tempDir('check only ');
    const root = join(fixture, 'destination');
    for (const file of ['Install-Platform.ps1', 'Platform-Identity.ps1']) {
      copyFileSync(join('powershell', file), join(fixture, file));
    }
    writeFileSync(join(fixture, 'package.json'), '{"version":"1.0"}');
    writeFileSync(
      join(fixture, 'Platform-InstallSupport.ps1'),
      readFileSync('powershell/Platform-InstallSupport.ps1', 'utf8') +
        `
function Test-FlytimpInstallInput($Root){return $Root}
function Get-FlytimpServerFacts {
  $ok=$env:FIXTURE_OK -eq 'yes'
  return @{Admin=$ok;Desktop64=$ok;Server=$true;Build=26100;Free=10GB;Folder='new';Task='none';Listeners=@();Downloads=@()}
}
`,
    );
    writeFileSync(
      join(fixture, 'run.ps1'),
      `param($Root)
$rows=& (Join-Path $PSScriptRoot 'Install-Platform.ps1') -Source $PSScriptRoot -Root $Root -AllowedNetworks '192.0.2.0/24' -CheckOnly
$code=$LASTEXITCODE
if($rows.Count -lt 8 -or $rows[0].id -ne 'admin'){throw 'Expected check records'}
exit $code
`,
    );
    for (const ok of ['yes', 'no']) {
      const run = (check) =>
        spawnSync(
          shell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            join(fixture, check ? 'run.ps1' : 'Install-Platform.ps1'),
            root,
            ...(check ? [] : ['-Source', fixture]),
          ],
          { encoding: 'utf8', timeout: 60000, env: { ...process.env, FIXTURE_OK: ok } },
        );
      const result = run(true);
      assert.equal(result.status, ok === 'yes' ? 0 : 1, result.stdout + result.stderr);
      assert.match(result.stdout, /\[warning\] DNS/);
      if (ok === 'no') {
        const install = run(false);
        assert.equal(install.status, 1);
        assert.match(install.stderr, /No elevation/);
        assert.match(install.stderr, /-AllowedNetworks/);
        assert.match(install.stderr, /x64 Windows PowerShell/);
      }
      assert.equal(existsSync(root), false);
    }
  },
);

test('an idle answer counts although the program also writes a warning', { skip: !shell }, () => {
  const root = tempDir('idle setup '),
    probe = (code) => {
      mkdirSync(join(root, 'tools'), { recursive: true });
      writeFileSync(
        join(root, 'tools', 'verify-installation.mjs'),
        `console.error('ExperimentalWarning');process.exit(${code});`,
      );
      writeFileSync(
        join(root, 'run.ps1'),
        `param($Support,$Node,$Root)
$ErrorActionPreference='Stop'
. $Support
$answer=Test-FlytimpIdle $Node $Root
if($answer -isnot [bool]){throw 'Expected one answer'}
"idle=$answer"
`,
      );
      return spawnSync(
        shell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(root, 'run.ps1'),
          resolve('powershell/Platform-InstallSupport.ps1'),
          process.execPath,
          root,
        ],
        { encoding: 'utf8', timeout: 60000 },
      );
    };
  for (const [code, answer] of [
    [0, 'True'],
    [1, 'False'],
  ]) {
    const result = probe(code);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp('idle=' + answer));
  }
});
