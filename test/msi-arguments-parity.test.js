import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recipeSchema, defaults } from '../server/domain.js';
import { Worker } from '../server/worker.js';
import { reconstructMsiArguments } from '../server/msi-arguments.js';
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
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve(file),
      ...args,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
  );
const icon =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

test(
  'real MSI inspection records the exact queried properties even when their values are absent',
  { skip: process.platform !== 'win32' },
  () => {
    const result = ps('test/msi-inspection-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('msi-inspection-'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const [present, absent] = JSON.parse(result.stdout.replace(/^\uFEFF/, '')),
      expected = [
        'ProductCode',
        'ProductVersion',
        'ProductName',
        'Manufacturer',
        'UpgradeCode',
        'ALLUSERS',
        'MSIINSTALLPERUSER',
      ];
    assert.deepEqual(present.InspectedProperties, expected);
    assert.deepEqual(absent.InspectedProperties, expected);
    assert.equal(present.ALLUSERS, '2');
    assert.equal(present.MSIINSTALLPERUSER, '1');
    assert.equal(Object.hasOwn(absent, 'ALLUSERS'), false);
    assert.equal(Object.hasOwn(absent, 'MSIINSTALLPERUSER'), false);
  },
);

test(
  'MSI argument reconstruction and recorded build evidence match generated PowerShell arguments',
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
    const starter = JSON.parse(await readFile('catalog/recipes.json', 'utf8'))[0],
      cases = [
        { name: 'Default' },
        { name: 'Explicit empty', installArgs: '  ALLUSERS=2 MSIINSTALLPERUSER=""  ' },
        {
          name: 'Shortcut scope',
          installArgs: 'INSTALLDIR="C:\\Program Files\\Fixture"',
          suppressDesktopShortcut: true,
          desktopShortcutMSIArgs: 'ALLUSERS=2 MSIINSTALLPERUSER=""',
        },
        {
          name: 'Maintained shortcut',
          evergreenName: 'MozillaFirefox',
          installArgs: 'DESKTOP_SHORTCUT=true OTHER="two words"',
          suppressDesktopShortcut: true,
        },
        {
          name: 'Combined policies',
          installArgs: 'INSTALLDIR="C:\\Program Files\\Fixture"',
          suppressDesktopShortcut: true,
          desktopShortcutMSIArgs: 'DESKTOP=0',
          updaterControl: 'disable',
          updaterPolicyId: 'zoom',
        },
        {
          name: 'Custom updater scope',
          updaterControl: 'disable',
          updaterActions: [
            { type: 'installArgument', value: 'ALLUSERS=2', installerTypes: ['msi'] },
            { type: 'installArgument', value: 'MSIINSTALLPERUSER=""', installerTypes: ['msi'] },
          ],
        },
        {
          name: 'Registry only updater',
          updaterControl: 'disable',
          updaterPolicyId: 'google-chrome',
        },
      ];
    for (const changes of cases) {
      const files = { 'media/setup.msi': 'Fixture MSI' },
        source = f.sources.save('lab', { name: changes.name, mode: 'installer' }, 'tester'),
        upload = await f.sources.begin(
          'lab',
          source.id,
          customManifest(files, { primaryPath: 'media/setup.msi' }),
          'tester',
        ),
        version = await fillCustomUpload(f.sources, upload, files);
      const recipe = recipeSchema.parse({
        ...starter,
        source: 'custom',
        customSourceId: source.id,
        customSourceVersionId: version.id,
        requireSignature: false,
        detectionMode: 'custom',
        detectionScript: "Write-Output 'fixture'",
        requirementScript: "Write-Output 'True'",
        iconSource: 'url',
        iconBase64: icon,
        ...changes,
      });
      const release = f.sources.discover('lab', recipe),
        customSource = await f.sources.resolveBuild('lab', recipe, release),
        outputRoot = join(f.dataDir, changes.name),
        payloadPath = join(f.dataDir, changes.name + '.json');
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
      const result = ps('test/custom-sources-build-fixture.ps1', ['-PayloadPath', payloadPath]);
      assert.equal(result.status, 0, changes.name + ': ' + result.stdout + result.stderr);
      const built = JSON.parse(result.stdout.match(/^CUSTOM_BUILD_RESULT:(.+)$/m)[1]),
        script = await readFile(join(outputRoot, 'Source', 'Invoke-AppDeployToolkit.ps1'), 'utf8');
      const match = script.match(
        /^\s+Start-ADTMsiProcess -Action Install .*? -AdditionalArgumentList '((?:[^']|'')*)'/m,
      );
      assert.ok(match, changes.name);
      const generated = match[1].replaceAll("''", "'");
      assert.equal(reconstructMsiArguments(recipe, release), generated, changes.name);
      assert.equal(built.msiArguments, generated, changes.name);
      const manifest = JSON.parse(
        (await readFile(join(outputRoot, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, ''),
      );
      assert.equal(manifest.result.msiArguments, generated);
      // The worker persists the generator's exact string along with the inspected MSI evidence.
      const saved = f.store.put('recipe', { ...recipe, tenantId: 'lab' }),
        worker = new Worker(f.store, {}, resolve('.'), f.dataDir, async () => built);
      worker.customSources = f.sources;
      const job = worker.enqueue(
        'build',
        'lab',
        {
          recipeId: saved.id,
          recipe: saved,
          release,
          settings: defaults,
        },
        'operator',
      );
      await worker.run(job);
      assert.equal(
        f.store.get('job', job.id).status,
        'succeeded',
        f.store.get('job', job.id).error,
      );
      assert.equal(f.store.get('build', job.id).msiArguments, generated);
    }
  },
);
