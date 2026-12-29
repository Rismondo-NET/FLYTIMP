import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runPlatformPowerShell } from '../server/platform-powershell.js';
import { releaseCandidate } from '../server/platform-updates.js';
import { tempDir } from './temp.js';
import { fixtureDiskSource, fixtureDiskPreload } from './storage-fixture.js';

test('preparation worker rejects explicit low capacity before networking or creating a stage', () => {
  const root = tempDir('flytimp-worker-capacity-'),
    operationId = randomUUID(),
    directory = join(root, 'data/private/platform-updates', operationId),
    request = join(directory, 'request.json');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    request,
    JSON.stringify({ root, directory, operationId, release: { version: '1.0.0' } }),
  );
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      fixtureDiskPreload(root, 1),
      resolve('tools/platform-update-worker.mjs'),
      'prepare',
      request,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
  assert.equal(state.phase, 'failed');
  const failure = JSON.parse(readFileSync(join(directory, 'failure.json'), 'utf8'));
  assert.match(failure.message, /At least 10 GiB free disk space/);
  assert.equal(existsSync(join(directory, 'stage')), false);
});

test(
  'real preparation worker downloads, hashes and extracts a release under inherited AllSigned',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = tempDir('flytimp worker '),
      operationId = randomUUID(),
      directory = join(root, 'data/private/platform-updates', operationId),
      input = join(root, 'input');
    const put = (path, value) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, value);
    };
    mkdirSync(directory, { recursive: true });
    const version = '0.31.5',
      commit = 'a'.repeat(40),
      contents = {
        'server/index.js': '// fixture',
        'public/index.html': 'fixture',
        'package.json': JSON.stringify({ version, engines: { node: '>=24.0.0' } }),
        'package-lock.json': '{}',
        'tools/Deploy-Release.ps1': '# fixture',
        'node_modules/express/package.json': '{}',
      };
    for (const [path, value] of Object.entries(contents)) put(join(input, path), value);
    put(
      join(input, 'release-manifest.json'),
      JSON.stringify({
        version,
        commit,
        dirty: false,
        files: Object.entries(contents).map(([path, value]) => ({
          path,
          sha256: createHash('sha256').update(value).digest('hex'),
        })),
      }),
    );
    const zipScript = join(root, 'zip.ps1'),
      zip = join(root, 'fixture.zip');
    // CreateFromDirectory uses backslashes on Windows; the fixture normalizes entry names.
    put(
      zipScript,
      'param($Source,$Zip)\n$ErrorActionPreference="Stop";Add-Type -AssemblyName System.IO.Compression.FileSystem;Add-Type -AssemblyName System.IO.Compression;$archive=[IO.Compression.ZipFile]::Open($Zip,[IO.Compression.ZipArchiveMode]::Create);try{foreach($file in Get-ChildItem -LiteralPath $Source -Recurse -File){$name=$file.FullName.Substring($Source.Length+1).Replace("\\","/");[IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$file.FullName,$name) | Out-Null}}finally{$archive.Dispose()}',
    );
    await runPlatformPowerShell(zipScript, [input, zip]);
    const bytes = readFileSync(zip);
    mkdirSync(join(root, 'powershell'), { recursive: true });
    copyFileSync(
      resolve('powershell/Expand-PlatformRelease.ps1'),
      join(root, 'powershell/Expand-PlatformRelease.ps1'),
    );
    writeFileSync(
      join(root, 'powershell/Expand-PlatformRelease.ps1:Zone.Identifier'),
      '[ZoneTransfer]\r\nZoneId=3\r\n',
    );
    for (const file of [
      'tools/Deploy-Release.ps1',
      'tools/verify-release-assets.mjs',
      'tools/platform-update-monitor.mjs',
      'powershell/Platform-Identity.ps1',
      'powershell/Get-PlatformTaskStatus.ps1',
      'powershell/Platform-UpdateSupport.ps1',
      'powershell/Recover-PlatformUpdate.ps1',
    ])
      put(join(root, file), 'fixture');
    put(
      join(root, 'powershell/Protect-PlatformStage.ps1'),
      'param($Path)\nif(-not(Test-Path -LiteralPath $Path)){throw \"Missing stage\"}',
    );
    const remote = {
      id: 1,
      tag_name: 'v' + version,
      assets: [
        {
          id: 2,
          name: `FLYTIMP-${version}.zip`,
          state: 'uploaded',
          size: bytes.length,
          digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    };
    const release = releaseCandidate(remote, '0.31.1');
    put(
      join(directory, 'request.json'),
      JSON.stringify({
        root,
        directory,
        operationId,
        release,
        version: '0.31.1',
        createdAt: '2026-09-20T10:00:00Z',
        startedAt: '2026-09-20T10:00:01Z',
      }),
    );
    const preload = join(root, 'fixture.mjs');
    put(
      preload,
      fixtureDiskSource(root) +
        `const zip=fs.readFileSync(new URL('./fixture.zip',import.meta.url));globalThis.fetch=async(url)=>{const base='https://api.github.com/repos/Rismondo-NET/FLYTIMP';if(url===base+'/releases/1')return Response.json(${JSON.stringify(remote)});if(url===base+'/commits/v${version}')return Response.json({sha:'${commit}'});if(url===base+'/releases/assets/2')return new Response(zip);throw Error('Unexpected fixture network request');};`,
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(preload).href,
        resolve('tools/platform-update-worker.mjs'),
        'prepare',
        join(directory, 'request.json'),
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60000,
        env: {
          ...process.env,
          PSExecutionPolicyPreference: 'AllSigned',
          FLYTIMP_GITHUB_TOKEN: 'fixture-only',
        },
      },
    );
    const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
    assert.equal(result.status, 0, result.stdout + result.stderr + JSON.stringify(state));
    assert.equal(state.phase, 'prepared');
    assert.equal(state.step, 'verify');
    assert.equal(state.commit, commit);
    assert.equal(state.createdAt, '2026-09-20T10:00:00Z');
    assert.equal(state.startedAt, '2026-09-20T10:00:01Z');
    assert.ok(state.preparedAt);
    assert.equal(state.finishedAt, undefined);
    assert.equal(
      readFileSync(join(directory, 'stage/server/index.js'), 'utf8'),
      contents['server/index.js'],
    );
    assert.equal(
      readFileSync(join(directory, 'runner/tools/Deploy-Release.ps1'), 'utf8'),
      'fixture',
    );
    for (const file of [
      'tools/platform-update-monitor.mjs',
      'powershell/Get-PlatformTaskStatus.ps1',
    ])
      assert.equal(readFileSync(join(directory, 'runner', file), 'utf8'), 'fixture');
  },
);
