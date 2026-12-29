import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recipeSchema, defaults } from '../server/domain.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';

const installerIcon =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

// The production shape behind this test: Thunderbird's icon is a Wikimedia URL, and Wikimedia answered
// HTTP 429. The whole build failed, reported as an installer download, so the new version never shipped.
test('an icon host that keeps refusing the download falls back to the installer icon, and says so; without one the build names both failures', async (t) => {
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
  const build = async (name, mode, refused) => {
    const files =
      mode === 'script'
        ? {
            'install.ps1': "throw 'No installer may execute'",
            'uninstall.ps1': "throw 'No uninstaller may execute'",
          }
        : { 'media/setup.msi': 'Fixture MSI' };
    const source = f.sources.save('lab', { name, mode }, 'tester');
    const upload = await f.sources.begin(
      'lab',
      source.id,
      customManifest(
        files,
        mode === 'script'
          ? { entryPoints: { install: 'install.ps1', uninstall: 'uninstall.ps1' } }
          : { primaryPath: 'media/setup.msi' },
      ),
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
      iconUrl: 'https://icons.example/app.png',
      iconBase64: undefined,
    });
    const release = f.sources.discover('lab', recipe),
      customSource = await f.sources.resolveBuild('lab', recipe, release);
    const payload = {
        recipe,
        release,
        customSource,
        settings: defaults,
        outputRoot: join(f.dataDir, name),
        runtimeRoot: runtime,
        testIconRefused: refused,
        testInstallerIcon: installerIcon,
      },
      payloadPath = join(f.dataDir, name + '.json');
    await writeFile(payloadPath, JSON.stringify(payload));
    return spawnSync(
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
  };
  const fallback = await build('Icon fallback', 'installer', 'refused');
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  const built = JSON.parse(fallback.stdout.match(/CUSTOM_BUILD_RESULT:(.*)/)[1]);
  assert.equal(
    built.iconFallback,
    "Icon download returned HTTP 429 from icons.example. The host was still refusing requests after 3 attempts. Retry later. This version uses the installer's own icon.",
  );
  assert.deepEqual(
    await readFile(join(built.sourcePath, 'Assets/AppIcon.png')),
    Buffer.from(installerIcon, 'base64'),
  );
  for (const [name, mode, refused, reason] of [
    [
      'No installer icon',
      'installer',
      'no-installer-icon',
      'The installer has no icon to use instead: MSI contains no embedded icon.',
    ],
    ['Script icon', 'script', 'refused', 'Retry later.'],
  ]) {
    const failed = await build(name, mode, refused),
      output = failed.stdout + failed.stderr;
    assert.notEqual(failed.status, 0, name);
    assert.match(output, /Icon download returned HTTP 429 from icons\.example/, name);
    assert.ok(output.includes(reason), name + ': ' + output);
    assert.doesNotMatch(output, /Installer download/, name);
  }
});
