import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recipeSchema, defaults } from '../server/domain.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';
import { tempDir } from './temp.js';

const ps = (file, args) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024 },
  );
const appIcon =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

// The production shape behind these tests: ImageGlass's MSI declares ALLUSERS=2 with MSIINSTALLPERUSER=1.
// Intune ran it as SYSTEM without ALLUSERS=1, so it installed into the SYSTEM profile, where no user can
// start it, and the product still counted as installed.
test(
  'a copy installed for the SYSTEM account only is removed before installing, and detection does not count it',
  { skip: process.platform !== 'win32' },
  () => {
    const result = ps(resolve('test/msi-scope-fixture.ps1'), ['-Workspace', resolve('.')]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /MSI_SCOPE_CHECKS_PASSED/);
  },
);

test(
  'update-only requirements repair SYSTEM-only MSIs without detecting them as healthy or downgrading them',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = tempDir('factory-msi-repair-');
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const setup = ps(resolve('test/msi-repair-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const cases = JSON.parse(
      (await readFile(join(scratch, 'cases.json'), 'utf8')).replace(/^\uFEFF/, ''),
    );
    for (const c of cases)
      for (const [kind, output, status] of [
        ['requirement', c.eligible ? 'True' : 'False', 0],
        ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
      ]) {
        const result = ps(join(scratch, `${c.name}-${kind}.ps1`), []);
        assert.equal(result.status, status, `${c.name}/${kind}: ${result.stdout}${result.stderr}`);
        assert.equal(result.stdout.trim(), output, `${c.name}/${kind}`);
        assert.equal(result.stderr, '');
      }
  },
);
test(
  'every MSI package installs for all users unless its recipe sets ALLUSERS itself',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = customSourcesFixture();
    t.after(f.close);
    const runtime = join(f.dataDir, 'runtime');
    await mkdir(runtime, { recursive: true });
    await cp(resolve('runtime/PSADT'), join(runtime, 'PSADT'), { recursive: true });
    const tool = Buffer.from('Fixture only; execution replaced');
    await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
    await writeFile(
      join(runtime, 'runtime-lock.json'),
      JSON.stringify({ intuneWinSha256: customHash(tool) }),
    );
    const starter = JSON.parse(await readFile('catalog/recipes.json', 'utf8'))[0];
    const build = async (name, installArgs) => {
      const files = { 'media/setup.msi': 'Fixture MSI' },
        source = f.sources.save('lab', { name, mode: 'installer' }, 'tester');
      const upload = await f.sources.begin(
        'lab',
        source.id,
        customManifest(files, { primaryPath: 'media/setup.msi' }),
        'tester',
      );
      const version = await fillCustomUpload(f.sources, upload, files);
      const recipe = recipeSchema.parse({
        ...starter,
        name,
        source: 'custom',
        customSourceId: source.id,
        customSourceVersionId: version.id,
        requireSignature: false,
        detectionMode: 'custom',
        detectionScript: "Write-Output 'fixture'",
        requirementScript: "Write-Output 'True'",
        iconSource: 'url',
        iconBase64: appIcon,
        installArgs,
      });
      const release = f.sources.discover('lab', recipe),
        customSource = await f.sources.resolveBuild('lab', recipe, release),
        outputRoot = join(f.dataDir, name);
      const payloadPath = join(f.dataDir, name + '.json');
      await writeFile(
        payloadPath,
        JSON.stringify({
          recipe,
          release,
          customSource,
          settings: defaults,
          outputRoot,
          runtimeRoot: runtime,
        }),
      );
      const result = ps(resolve('test/custom-sources-build-fixture.ps1'), [
        '-PayloadPath',
        payloadPath,
      ]);
      assert.equal(result.status, 0, name + ': ' + result.stdout + result.stderr);
      return readFile(join(outputRoot, 'Source', 'Invoke-AppDeployToolkit.ps1'), 'utf8');
    };
    const script = await build('Per machine', '');
    assert.match(
      script,
      /Start-ADTMsiProcess -Action Install -FilePath '[^']+' -AdditionalArgumentList 'ALLUSERS=1'/,
    );
    // The removal step comes first and covers the packaged product; it is one line, so the generated
    // install and uninstall commands stay single and unambiguous.
    const lines = script.split(/\r?\n/),
      removal = lines.findIndex((l) =>
        l.includes("$factoryProduct in @(@('{CA711C9E-1FCA-4EF4-964A-989C9080E309}')"),
      ),
      install = lines.findIndex((l) => /^\s+Start-ADTMsiProcess -Action Install /.test(l));
    assert.ok(
      removal >= 0 && removal < install,
      'the removal of a SYSTEM-only copy precedes the installation',
    );
    assert.equal(
      lines.filter((l) => /^\s+Start-ADTMsiProcess -Action Uninstall /.test(l)).length,
      1,
    );
    const explicit = await build('Recipe scope', 'ALLUSERS=2 MSIINSTALLPERUSER=""');
    assert.match(explicit, /-AdditionalArgumentList 'ALLUSERS=2 MSIINSTALLPERUSER=""'/);
    assert.doesNotMatch(explicit, /ALLUSERS=1/);
  },
);
