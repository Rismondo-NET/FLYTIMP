import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp.js';
import { powershellEnv } from './powershell-env.js';
import { releaseCandidate } from '../server/platform-updates.js';

const windows = process.platform === 'win32';
const digest = createHash('sha256').update('good').digest('hex');
const release = {
  id: 1,
  tag_name: 'v1.2.3',
  draft: false,
  prerelease: false,
  assets: [
    'Get-FLYTIMP.ps1',
    'Get-FLYTIMP.ps1.sha256',
    'FLYTIMP-1.2.3.zip.sha256',
    'FLYTIMP-1.2.3.zip',
  ].map((name, i) => ({ name, id: i + 1, state: 'uploaded', size: 4, digest: 'sha256:' + digest })),
};
test('extra bootstrap assets leave the updater ZIP selection unchanged', () => {
  assert.equal(releaseCandidate(release, '1.2.2').assetId, 4);
});

async function run(body, env = {}) {
  const script = `
$ErrorActionPreference='Stop'
. ./powershell/Get-FLYTIMP.ps1
function Assert($Condition,$Message) { if(!$Condition){throw $Message} }
function ExpectFailure($Action,$Pattern) {
  try { & $Action } catch { if($_.Exception.Message -match 'fixture-secret'){throw 'secret in error'}; if($_.Exception.Message -match $Pattern){return}; throw }
  throw "Expected failure matching $Pattern"
}
$root=$env:TEST_ROOT
${body}
`;
  // As a file: with -EncodedCommand, Windows PowerShell also writes its progress to the error output.
  const file = join(tempDir('bootstrap-script-'), 'test.ps1');
  writeFileSync(file, '\uFEFF' + script);
  const result = await promisify(execFile)(
    windows ? 'powershell.exe' : 'pwsh',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
    { env: powershellEnv({ TEST_ROOT: tempDir('bootstrap-'), ...env }), timeout: 60000 },
  );
  assert.equal(result.stderr, '');
  return result.stdout;
}

test('stable release selection matches uploaded name, ids, size and digest', async () => {
  await run(
    `
$r=$env:RELEASE | ConvertFrom-Json
$a=Select-FlytimpAsset $r '1.2.3'
if($a.id -ne 4){throw 'wrong asset'}
ExpectFailure {Select-FlytimpAsset $r '1.2.4'} 'stable'
foreach($key in 'draft','prerelease'){
  $r.$key=$true
  ExpectFailure {Select-FlytimpAsset $r} 'stable'
  $r.$key=$false
}
foreach($bad in @(@{digest=''},@{size=1073741825},@{size=0},@{state='new'},@{id=1.5},@{name='flytimp-1.2.3.zip'})){
  $r=$env:RELEASE | ConvertFrom-Json
  foreach($key in $bad.Keys){$r.assets[3].$key=$bad[$key]}
  ExpectFailure {Select-FlytimpAsset $r} 'ZIP'
}
$r=$env:RELEASE | ConvertFrom-Json
$r.assets+=@($r.assets[3])
ExpectFailure {Select-FlytimpAsset $r} 'ZIP'
`,
    { RELEASE: JSON.stringify(release) },
  );
});

test('local HTTP transport exercises auth, redirects, rate limits and streamed verification', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    const path = req.url.slice(1);
    const auth = req.headers.authorization;
    requests.push([path, auth]);
    if (path === 'limited' || (path === 'rate' && !auth))
      res.writeHead(403, { 'X-RateLimit-Remaining': '0' });
    else if (path === 'proxy') res.writeHead(407);
    else if (['401', '403', '404'].includes(path) && !auth) res.writeHead(Number(path));
    else if (path === 'denied') res.writeHead(403);
    else if (path === 'foreign') res.writeHead(302, { Location: 'https://example.invalid/file' });
    else if (path === 'redirect')
      res.writeHead(302, { Location: 'https://release-assets.githubusercontent.com/file' });
    else if (['file', 'short', 'bad', 'long'].includes(path))
      return res.end({ file: 'good', short: 'go', bad: 'evil', long: 'extra' }[path]);
    else return res.end(JSON.stringify(release));
    res.end(auth);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const output = await run(
      `
$transport={param($address) [Net.WebRequest]::Create("http://127.0.0.1:$env:TEST_PORT"+$address.AbsolutePath)}
function Read-Host($Prompt,[switch]$AsSecureString){
  if(!$AsSecureString){throw 'unmasked'}
  ConvertTo-SecureString 'fixture-secret' -AsPlainText -Force
}
$api='https://api.github.com'
foreach($status in 401,403,404){
  $s=@{Interactive=$false}
  ExpectFailure {Invoke-ReleaseRequest "$api/$status" $s -Transport $transport} 'Contents read'
  $s.Interactive=$true
  $r=Invoke-ReleaseRequest "$api/$status" $s -Transport $transport
  if($r.id -ne 1 -or !$s.Authenticated){throw 'retry failed'}
  $s.Token.Dispose()
}
$s=@{Token=(Read-Host -AsSecureString)}
try {
  ExpectFailure {Invoke-ReleaseRequest "$api/rate" @{} -Transport $transport} 'rate limit'
  $r=Invoke-ReleaseRequest "$api/rate" $s -Transport $transport
  Assert ($r.id -eq 1) 'Token ignored at the anonymous limit'
  ExpectFailure {Invoke-ReleaseRequest "$api/limited" $s -Transport $transport} 'rate limit'
  ExpectFailure {Invoke-ReleaseRequest "$api/proxy" $s -Transport $transport} 'proxy'
  $broken=ConvertTo-SecureString "line\nbreak" -AsPlainText -Force
  ExpectFailure {Invoke-ReleaseRequest "$api/401" @{Token=$broken} -Transport $transport} 'line breaks'
  ExpectFailure {Invoke-ReleaseRequest "$api/denied" $s -Transport $transport} 'Contents read'
  $release=@{Name='FLYTIMP-1.2.3.zip';Size=4;Hash='${digest}'}
  $download={param($asset,$state,$target) Invoke-ReleaseRequest "$api/$route" $state $target $asset.Size $transport}
  foreach($route in 'bad','short','long','foreign'){
    $pattern='Expected 4 bytes, received [25]'
    if($route -eq 'bad'){$pattern='Expected SHA-256 .*observed'}
    if($route -eq 'foreign'){$pattern='Unsafe GitHub redirect'}
    ExpectFailure {Save-SetupArchive $release $root $s $download} $pattern
    if(Get-ChildItem -Force $root | Where-Object Name -ne '.flytimp-setup'){throw 'left partial file'}
  }
  $route='redirect'
  $file=Save-SetupArchive $release $root $s $download
  if([IO.File]::ReadAllText($file) -ne 'good'){throw 'wrong file'}
  $null=Save-SetupArchive $release $root $s {throw 'download repeated'}
  [IO.File]::WriteAllText($file,'evil')
  ExpectFailure {Save-SetupArchive $release $root $s {throw 'changed copy noticed'}} 'changed copy noticed'
} finally {$s.Token.Dispose()}
`,
      { TEST_PORT: String(server.address().port) },
    );
    assert.doesNotMatch(output, /fixture-secret/);
    for (const code of ['401', '403', '404'])
      assert.deepEqual(
        requests.filter(([p]) => p === code).map(([, auth]) => auth),
        code === '401'
          ? [undefined, undefined, 'Bearer fixture-secret', undefined]
          : [undefined, undefined, 'Bearer fixture-secret'],
      );
    assert.deepEqual(requests.slice(-2), [
      ['redirect', 'Bearer fixture-secret'],
      ['file', undefined],
    ]);
    assert.equal(requests.filter(([p]) => p === 'file').length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('offline copy, sidecar, interruption, manifest, foreign content and existing installations', async () => {
  await run(`
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$stage=New-Item -ItemType Directory -Path "$root/stage"
$work=New-Item -ItemType Directory -Path "$root/work"
$ps=New-Item -ItemType Directory -Path "$stage/powershell"
$helper="$ps/Expand-PlatformRelease.ps1"
if($env:OS -eq 'Windows_NT'){
  Copy-Item ./powershell/Expand-PlatformRelease.ps1 $helper
}else{
  Set-Content $helper 'param($Archive,$Destination) [IO.Compression.ZipFile]::ExtractToDirectory($Archive,$Destination)'
}
Set-Content "$stage/release-manifest.json" '{"version":"1.2.3"}'
$zip="$root/FLYTIMP-1.2.3.zip"
# Like a real release. CreateFromDirectory writes backslashes on Windows.
$writer=[IO.Compression.ZipFile]::Open($zip,[IO.Compression.ZipArchiveMode]::Create)
foreach($name in 'powershell/Expand-PlatformRelease.ps1','release-manifest.json'){
  $null=[IO.Compression.ZipFileExtensions]::CreateEntryFromFile($writer,(Join-Path $stage.FullName $name),$name)
}
$writer.Dispose()
$hash=(Get-FileHash $zip).Hash
ExpectFailure {Get-OfflineRelease $zip} 'Sha256'
Set-Content "$zip.sha256" "$hash  FLYTIMP-1.2.3.zip"
$r=Get-OfflineRelease $zip
if($r.Hash -ne $hash -or $r.Version -ne '1.2.3'){throw 'wrong sidecar'}
ExpectFailure {Get-OfflineRelease $zip $hash '1.2.4'} 'Expected'
Set-Content "$work/download.partial" 'foreign'
ExpectFailure {Save-SetupArchive $r $work} 'Unexpected'
Remove-Item "$work/download.partial"
$bad=Get-OfflineRelease $zip ('0'*64)
ExpectFailure {Save-SetupArchive $bad $work} 'Expected SHA-256'
Set-Content "$work/download.partial" 'interrupted'
$empty=New-Item -ItemType Directory "$root/empty"
Set-Content "$empty/.flytimp-setup" '' -NoNewline
Initialize-SetupContents $empty 'FLYTIMP-1.2.3.zip'
$file=Save-SetupArchive $r $work
$dest=Expand-SetupArchive $file $work $r.Version
Remove-Item "$dest/release-manifest.json"
ExpectFailure {Expand-SetupArchive $file $work '1.2.4'} 'Expected version'
Set-Content "$dest/foreign" 'keep'
ExpectFailure {Expand-SetupArchive $file $work $r.Version} 'Unexpected'
if(!(Test-Path "$dest/foreign")){throw 'removed foreign file'}
Set-Content "$work/foreign" 'keep'
ExpectFailure {Save-SetupArchive $r $work} 'Unexpected'
$console="$root/console"
Assert-FreshServer $console @()
New-Item -ItemType Directory "$console/data/private" | Out-Null
ExpectFailure {Assert-FreshServer $console @()} 'Platform updates'
foreach($status in 'installing','failed'){
 Set-Content "$console/data/private/install-state.json" "{""status"":""$status"",""version"":""1.2.3""}"
 Assert-FreshServer $console @(@{TaskName='FLYTIMP';Actions=@(@{WorkingDirectory=$console})})
}
$other="$root/other"
New-Item -ItemType Directory "$other/data/private" | Out-Null
$task=@{TaskName='FLYTIMP';Actions=@(@{WorkingDirectory=$other})}
Set-Content "$other/data/private/install-state.json" '{"status":"failed","version":"1.2.3"}'
Assert ((Assert-FreshServer "$root/missing" @($task)) -eq $other) 'Unfinished folder not returned'
$gone=@{TaskName='FLYTIMP';Actions=@(@{WorkingDirectory="$root/deleted"})}
Assert ((Assert-FreshServer "$root/missing" @($gone)) -eq "$root/deleted") 'Folder of the old task not returned'
New-Item -ItemType Directory "$root/deleted" | Out-Null
Assert ((Assert-FreshServer "$root/missing" @($gone)) -eq "$root/deleted") 'Emptied folder of the old task not returned'
$sha=[Security.Cryptography.SHA256]::Create()
$name='Global\\FLYTIMP-Install-'+([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($other.ToLowerInvariant())))).Replace('-','')
$gate=[Threading.ManualResetEvent]::new($false);$ready=[Threading.ManualResetEvent]::new($false)
$installer=[PowerShell]::Create().AddScript({param($name,$ready,$gate) $m=[Threading.Mutex]::new($true,$name);$null=$ready.Set();$null=$gate.WaitOne(20000);$m.ReleaseMutex();$m.Dispose()}).AddArgument($name).AddArgument($ready).AddArgument($gate)
$run=$installer.BeginInvoke()
try {
 Assert ($ready.WaitOne(10000)) 'Lock fixture did not start'
 ExpectFailure {Assert-FreshServer "$root/missing" @($task)} 'Setup is running'
} finally {$null=$gate.Set();$null=$installer.EndInvoke($run);$installer.Dispose()}
Set-Content "$other/data/private/install-state.json" '{"status":"completed","version":"1.2.3"}'
ExpectFailure {Assert-FreshServer "$root/missing" @($task)} 'Platform updates'
Set-Content "$console/data/private/install-state.json" '{"status":"completed","version":"1.2.3"}'
ExpectFailure {Assert-FreshServer $console @()} 'Platform updates'
function Access($text){$value=[pscustomobject]@{Text=$text};$value | Add-Member ScriptMethod GetSecurityDescriptorSddlForm {param($part) $this.Text};Get-AccessText $value}
Assert ((Access 'D:PAI(A;;FA;;;BA)') -ceq (Access 'D:P(A;;FA;;;BA)')) 'Protected list with the inherited flag refused'
Assert ((Access 'D:AI(A;;FA;;;BA)') -cne (Access 'D:P(A;;FA;;;BA)')) 'Inheriting list accepted'
foreach($name in 'FLYTIMP','PackageFactoryConsole'){
 ExpectFailure {Assert-FreshServer "$root/missing" @(@{TaskName=$name})} 'Platform updates'
}
ExpectFailure {Assert-PlainItem @{Attributes=[IO.FileAttributes]::ReparsePoint}} 'Links'
`);
});

test(
  'Windows work folder protects inherited files and refuses foreign ACLs',
  { skip: !windows },
  async () => {
    await run(`
ExpectFailure {Open-SetupFolder $root} 'permissions'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){
 Open-SetupFolder "$root/protected"
 Open-SetupFolder "$root/protected"
}
`);
  },
);

test('wizard and unattended handoff use the extracted folder without starting setup', async () => {
  const output = await run(`
function Start-Process($FilePath,$WorkingDirectory){
  if($FilePath -ne (Join-Path $root 'powershell/Setup.cmd') -or $WorkingDirectory -ne (Join-Path $root 'powershell')){throw 'wrong launcher'}
  Write-Host 'Wizard selected'
}
Start-SetupRelease $root $false
Start-SetupRelease $root $true 'D:\\Console'
New-Item -ItemType Directory "$root/begun/data/private" | Out-Null
Set-Content "$root/begun/data/private/install-state.json" '{"status":"failed","version":"1.2.3","port":9443,"certificateMode":"Pfx","dnsName":"console.example.test","ipAddress":"192.0.2.10"}'
Start-SetupRelease $root $true "$root/begun"
`);
  assert.match(output, /Wizard selected/);
  assert.match(output, /Install-Platform\.ps1' -Source '.*' -Root 'D:\\Console'/);
  assert.match(output, /-Port 8443 -AllowedNetworks \$AllowedNetworks -CertificateMode Store/);
  assert.match(
    output,
    /-Port 9443 .* -CertificateMode Pfx -PfxPath \$PfxPath .*-IpAddress 192\.0\.2\.10/,
  );
  assert.match(output, /host name console\.example\.test/);
});
