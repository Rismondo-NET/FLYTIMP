import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildKeyInputs } from '../server/reuse.js';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { recipeSchema, defaults } from '../server/domain.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';
import { tempDir } from './temp.js';

test(
  'native installer logging preserves commands, failures, explicit logs and unsupported engines',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('factory-installer-logging-');
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/installer-logging-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(r.status, 0, r.stdout + '\n' + r.stderr);
    assert.match(r.stdout, /INSTALLER_LOGGING_CHECKS_PASSED/);
  },
);

test('changes to the packaged logger invalidate reuse', () => {
  const root = tempDir('factory-logging-reuse-');
  mkdirSync(join(root, 'powershell'));
  const before = buildKeyInputs(root);
  writeFileSync(join(root, 'powershell', 'InstallerLogging.ps1'), 'changed logger');
  assert.notDeepEqual(buildKeyInputs(root), before);
});

test(
  'complete EXE builds capture engine evidence and sign/package the logger without rewriting overrides',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = customSourcesFixture();
    t.after(f.close);
    const runtime = join(f.dataDir, 'runtime');
    await mkdir(runtime);
    await cp(resolve('runtime/PSADT'), join(runtime, 'PSADT'), { recursive: true });
    const tool = Buffer.from('Inert content prep fixture');
    await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
    await writeFile(
      join(runtime, 'runtime-lock.json'),
      JSON.stringify({ intuneWinSha256: customHash(tool) }),
    );
    const pe = Buffer.alloc(512);
    pe.write('MZ');
    pe.writeUInt32LE(128, 60);
    pe.writeUInt32LE(0x4550, 128);
    pe.writeUInt16LE(0x8664, 132);
    const cases = [
      { name: 'header', marker: true, status: 'automatic', engine: 'inno' },
      { name: 'burn', declared: 'burn', status: 'automatic', engine: 'burn' },
      {
        name: 'explicit',
        marker: true,
        args: '/VERYSILENT /LOG="C:\\Customer logs\\setup.log"',
        status: 'explicit',
        engine: 'inno',
      },
      { name: 'unknown', status: 'unsupported', engine: 'unknown' },
      {
        name: 'custom',
        marker: true,
        script: "Write-Output 'Customer install override'",
        status: 'custom-script',
        engine: 'exe',
      },
    ];
    for (const c of cases) {
      const s = f.sources.save('lab', { name: c.name, mode: 'installer' }, 'tester');
      const files = {
        'media/setup.exe': Buffer.concat([
          pe,
          Buffer.from(c.marker ? 'Inno Setup Setup Data (6.4.3)' : 'Unrecognized vendor payload'),
        ]),
      };
      const u = await f.sources.begin(
        'lab',
        s.id,
        customManifest(files, { primaryPath: 'media/setup.exe' }),
        'tester',
      );
      const v = await fillCustomUpload(f.sources, u, files);
      const recipe = recipeSchema.parse({
        name: 'Synthetic ' + c.name,
        publisher: 'Fixture Vendor',
        source: 'custom',
        architecture: 'x64',
        customSourceId: s.id,
        customSourceVersionId: v.id,
        requireSignature: false,
        allowedHosts: ['example.com'],
        signerPattern: '*Fixture Vendor*',
        installMode: 'custom',
        installArgs: c.args || '/quiet',
        installScript: c.script || '',
        uninstallMode: 'installer',
        uninstallArgs: '/uninstall /quiet',
        detectionMode: 'custom',
        detectionScript: "Write-Output 'fixture'",
        iconBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      });
      const release = f.sources.discover('lab', recipe);
      if (c.declared) release.installerType = c.declared;
      const customSource = await f.sources.resolveBuild('lab', recipe, release),
        outputRoot = join(f.dataDir, 'build-' + c.name),
        payloadPath = join(f.dataDir, c.name + '.json');
      await writeFile(
        payloadPath,
        JSON.stringify({
          recipe,
          release,
          customSource,
          outputRoot,
          runtimeRoot: runtime,
          settings: defaults,
        }),
      );
      const r = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          resolve('test/custom-sources-build-fixture.ps1'),
          '-PayloadPath',
          payloadPath,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024 },
      );
      assert.equal(r.status, 0, c.name + ': ' + r.stdout + r.stderr);
      const b = JSON.parse(r.stdout.match(/CUSTOM_BUILD_RESULT:(.*)/)[1]);
      assert.equal(b.installerLogging.status, c.status);
      assert.equal(b.installerLogging.engine, c.engine);
      const script = await readFile(join(b.sourcePath, 'Invoke-AppDeployToolkit.ps1'), 'utf8');
      if (c.script) {
        assert.doesNotMatch(script, /Start-FactoryLoggedProcess/);
        assert.match(script, /FactoryScripts\\install.ps1/);
      } else {
        assert.match(script, /Start-FactoryLoggedProcess .* -Action 'Install'/);
        assert.match(script, /Start-FactoryLoggedProcess .* -Action 'Uninstall'/);
        const path = 'SupportFiles/FactoryScripts/InstallerLogging.ps1';
        assert.equal(
          b.sourceManifest.find((f) => f.path === path).sha256,
          customHash(await readFile(join(b.sourcePath, path))),
        );
        assert.ok(b.generatedScripts.some((f) => f.path === path));
        assert.match(script, /media\\setup.exe/);
        if (c.args) assert.ok(script.includes(c.args));
      }
      const manifest = JSON.parse(
        (await readFile(join(outputRoot, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, ''),
      );
      assert.deepEqual(manifest.result.installerLogging, b.installerLogging);
    }
  },
);
