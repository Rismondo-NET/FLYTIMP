import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defaults } from '../server/domain.js';
import { tempDir } from './temp.js';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex').toUpperCase();
test(
  'verified WinGet staging retains ZIP extraction, publisher checks and copy integrity before packing',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = tempDir('verified-installer-build-'),
      runtime = join(dir, 'runtime'),
      staging = join(dir, 'staging');
    await mkdir(runtime);
    await mkdir(staging);
    await cp('runtime/PSADT', join(runtime, 'PSADT'), { recursive: true });
    const tool = Buffer.from('Inert content-preparation fixture');
    await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
    await writeFile(
      join(runtime, 'runtime-lock.json'),
      JSON.stringify({ intuneWinSha256: hash(tool) }),
    );
    const msi = Buffer.from('Inert installer bytes');
    await writeFile(join(staging, '0.msi'), msi);
    const zipScript = join(dir, 'zip.ps1');
    await writeFile(
      zipScript,
      `param($Root)\n$ErrorActionPreference='Stop';Add-Type -AssemblyName System.IO.Compression.FileSystem;Add-Type -AssemblyName System.IO.Compression\n$zip=[IO.Compression.ZipFile]::Open((Join-Path $Root '0.zip'),[IO.Compression.ZipArchiveMode]::Create)\ntry{[IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $Root '0.msi'),'media/setup.msi')|Out-Null}finally{$zip.Dispose()}`,
    );
    const zipRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', zipScript, staging],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(zipRun.status, 0, zipRun.stderr);
    const starter = JSON.parse(await readFile('catalog/recipes.json', 'utf8'))[0];
    for (const mode of [
      'msi',
      'zip',
      'changed-bytes',
      'wrong-publisher',
      'missing-staging',
      'missing-msi-properties',
    ]) {
      const type = mode === 'zip' ? 'zip' : 'msi',
        bytes = type === 'zip' ? await readFile(join(staging, '0.zip')) : msi,
        sha256 = hash(bytes);
      const payload = {
        recipe: {
          ...starter,
          source: 'winget',
          wingetId: 'Vendor.App',
          installArgsMode: 'source',
          requireSignature: true,
          signerPattern:
            mode === 'wrong-publisher'
              ? 'CN=Other Vendor, O=Other Vendor'
              : 'CN=Fixture Vendor, O=Fixture Vendor',
          archiveInstaller: 'media/setup.msi',
          iconSource: 'url',
          iconBase64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        },
        release: {
          source: 'winget',
          type,
          version: '1.0',
          architecture: 'x64',
          uri: 'https://example.invalid/unreachable',
          sha256,
          msiCustomInstallArgs: 'FIXTUREPROPERTY=verified',
        },
        settings: defaults,
        runtimeRoot: runtime,
        outputRoot: join(dir, mode),
        verifiedInstaller: {
          root: staging,
          mode: 'installer',
          primaryPath: 'Installer.' + type,
          fingerprint: sha256,
          files: [
            { path: 'Installer.' + type, storageName: '0.' + type, size: bytes.length, sha256 },
          ],
          transforms: [],
          patches: [],
        },
      };
      if (mode === 'changed-bytes') payload.verifiedInstaller.files[0].sha256 = 'A'.repeat(64);
      if (mode === 'missing-staging') delete payload.verifiedInstaller;
      if (mode === 'missing-msi-properties') delete payload.release.msiCustomInstallArgs;
      const file = join(dir, mode + '.json');
      await writeFile(file, JSON.stringify(payload));
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          resolve('test/custom-sources-build-fixture.ps1'),
          '-PayloadPath',
          file,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 ** 2 },
      );
      if (['msi', 'zip'].includes(mode)) {
        assert.equal(result.status, 0, result.stdout + result.stderr);
        const build = JSON.parse(result.stdout.match(/CUSTOM_BUILD_RESULT:(.*)/)[1]);
        assert.equal(build.installerSha256, sha256);
        assert.deepEqual(
          await readFile(
            join(
              build.sourcePath,
              'Files',
              type === 'zip' ? 'Archive/media/setup.msi' : 'Installer.msi',
            ),
          ),
          msi,
        );
        assert.match(
          await readFile(join(build.sourcePath, 'Invoke-AppDeployToolkit.ps1'), 'utf8'),
          /Start-ADTMsiProcess -Action Install [^\r\n]*-AdditionalArgumentList '[^'\r\n]*FIXTUREPROPERTY=verified/,
        );
      } else {
        assert.notEqual(result.status, 0);
        assert.match(
          result.stdout + result.stderr,
          mode === 'changed-bytes'
            ? /integrity changed/
            : mode === 'missing-staging'
              ? /verified by the download worker/
              : mode === 'missing-msi-properties'
                ? /STALE_SOURCE_ARGUMENTS/
                : /Publisher|publisher|signer/i,
        );
      }
    }
  },
);
