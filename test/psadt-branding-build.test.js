import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recipeSchema, defaults } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';

const appIcon =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

windowsTest(
  'real PSADT packages preserve app icons, customer assets, UI policy and independent deployment modes',
  async (t) => {
    const f = customSourcesFixture();
    t.after(f.close);
    const runtime = join(f.dataDir, 'runtime');
    await mkdir(runtime, { recursive: true });
    await cp(resolve('runtime/PSADT'), join(runtime, 'PSADT'), { recursive: true });
    const tool = Buffer.from('Fixture only; all launches intercepted');
    await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
    await writeFile(
      join(runtime, 'runtime-lock.json'),
      JSON.stringify({ intuneWinSha256: customHash(tool) }),
    );
    const logo = await readFile('runtime/PSADT/Assets/Banner.Classic.png'),
      banner = Buffer.from(appIcon, 'base64');
    const source = f.sources.save('lab', { name: 'Branding script', mode: 'script' }, 'tester');
    const files = {
      'install.ps1': "throw 'No installer may execute'",
      'uninstall.ps1': "throw 'No uninstaller may execute'",
    };
    const upload = await f.sources.begin(
      'lab',
      source.id,
      customManifest(files, {
        entryPoints: { install: 'install.ps1', uninstall: 'uninstall.ps1' },
      }),
      'tester',
    );
    const version = await fillCustomUpload(f.sources, upload, files);
    const starter = JSON.parse(await readFile('catalog/recipes.json', 'utf8'))[0];
    const base = recipeSchema.parse({
      ...starter,
      name: 'Branding',
      source: 'custom',
      customSourceId: source.id,
      customSourceVersionId: version.id,
      requireSignature: false,
      detectionMode: 'custom',
      detectionScript: "Write-Output 'fixture'",
      requirementScript: "Write-Output 'True'",
      iconSource: 'url',
      iconBase64: appIcon,
    });
    const cases = [
      {
        name: 'legacy',
        branding: undefined,
        install: 'Silent',
        uninstall: undefined,
        expectedUninstall: 'Silent',
      },
      {
        name: 'legacy-prompt',
        branding: { logoBase64: logo.toString('base64') },
        install: 'Auto',
        prompt: true,
        uninstall: undefined,
        expectedUninstall: 'Auto',
      },
      {
        name: 'full',
        branding: {
          logoBase64: logo.toString('base64'),
          logoDarkBase64: banner.toString('base64'),
          bannerBase64: banner.toString('base64'),
          dialogStyle: 'Classic',
          accentColor: '#0078d7',
        },
        install: 'Interactive',
        prompt: true,
        uninstall: 'Silent',
        expectedUninstall: 'Silent',
      },
      {
        name: 'interactive-remove',
        branding: { dialogStyle: 'Fluent', accentColor: '#aa3377' },
        install: 'NonInteractive',
        uninstall: 'Interactive',
        expectedUninstall: 'Interactive',
      },
      {
        name: 'noninteractive-remove',
        branding: { logoDarkBase64: logo.toString('base64') },
        install: 'Silent',
        uninstall: 'NonInteractive',
        expectedUninstall: 'NonInteractive',
      },
      {
        name: 'auto-remove',
        branding: undefined,
        install: 'Auto',
        uninstall: 'Auto',
        expectedUninstall: 'Auto',
      },
    ];
    for (const c of cases) {
      const recipe = recipeSchema.parse({
        ...base,
        runningApp: c.prompt
          ? {
              enabled: true,
              language: 'de',
              processes: [{ name: 'fixture.exe', description: 'Fixture' }],
              install: { behavior: 'prompt' },
              update: { behavior: 'skip' },
              uninstall: { behavior: 'prompt' },
            }
          : undefined,
      });
      const release = f.sources.discover('lab', recipe),
        customSource = await f.sources.resolveBuild('lab', recipe, release);
      const settings = {
        ...defaults,
        deployMode: c.install,
        ...(c.uninstall ? { uninstallDeployMode: c.uninstall } : {}),
        ...(c.branding ? { psadtBranding: c.branding } : {}),
      };
      const payload = {
          recipe,
          release,
          customSource,
          settings,
          outputRoot: join(f.dataDir, c.name),
          runtimeRoot: runtime,
        },
        payloadPath = join(f.dataDir, c.name + '.json');
      await writeFile(payloadPath, JSON.stringify(payload));
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          resolve('test/psadt-branding-build-fixture.ps1'),
          '-PayloadPath',
          payloadPath,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 3 * 1024 * 1024 },
      );
      assert.equal(result.status, 0, c.name + ': ' + result.stdout + result.stderr);
      const build = JSON.parse(result.stdout.match(/CUSTOM_BUILD_RESULT:(.*)/)[1]),
        config = JSON.parse(result.stdout.match(/BRANDING_CONFIG:(.*)/)[1]);
      assert.equal(
        build.installCommand,
        `Invoke-AppDeployToolkit.exe -DeploymentType Install -DeployMode ${c.install}`,
      );
      assert.equal(
        build.uninstallCommand,
        `Invoke-AppDeployToolkit.exe -DeploymentType Uninstall -DeployMode ${c.expectedUninstall}`,
      );
      assert.deepEqual(await readFile(build.iconPath), Buffer.from(appIcon, 'base64'));
      assert.deepEqual(
        await readFile(join(build.sourcePath, 'Assets/AppIcon.png')),
        Buffer.from(appIcon, 'base64'),
      );
      assert.equal(
        config.Assets.Logo,
        c.branding?.logoBase64 ? '..\\Assets\\CustomerLogo.png' : '..\\Assets\\AppIcon.png',
      );
      assert.equal(
        config.Assets.LogoDark,
        c.branding?.logoDarkBase64 ? '..\\Assets\\CustomerLogoDark.png' : config.Assets.Logo,
      );
      assert.equal(
        config.Assets.Banner,
        c.branding?.bannerBase64 ? '..\\Assets\\CustomerBanner.png' : undefined,
      );
      for (const [property, name] of [
        ['logoBase64', 'CustomerLogo.png'],
        ['logoDarkBase64', 'CustomerLogoDark.png'],
        ['bannerBase64', 'CustomerBanner.png'],
      ]) {
        const entry = build.sourceManifest.find((x) => x.path === 'Assets/' + name);
        if (c.branding?.[property]) {
          const bytes = Buffer.from(c.branding[property], 'base64');
          assert.deepEqual(await readFile(join(build.sourcePath, 'Assets', name)), bytes);
          assert.equal(entry.sha256, customHash(bytes));
          assert.equal(entry.bytes, bytes.length);
        } else assert.equal(entry, undefined);
      }
      if (c.branding?.dialogStyle) assert.equal(config.UI.DialogStyle, c.branding.dialogStyle);
      if (c.branding?.accentColor)
        assert.equal(
          config.UI.FluentAccentColor >>> 0,
          parseInt('ff' + c.branding.accentColor.slice(1), 16),
        );
      if (c.prompt) {
        assert.equal(config.UI.LanguageOverride, 'de');
        assert.equal(config.UI.DeferExitCode, 1602);
        assert.equal(config.UI.DefaultExitCode, 1602);
      }
      const manifest = JSON.parse(
        (await readFile(join(payload.outputRoot, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, ''),
      );
      assert.deepEqual(manifest.settings.psadtBranding, c.branding);
      assert.equal(manifest.result.uninstallCommand, build.uninstallCommand);
      assert.match(await readFile(build.packagePath, 'utf8'), /simulated package/);
    }
  },
);

test('branding source changes invalidate package reuse', async (t) => {
  const f = customSourcesFixture();
  t.after(f.close);
  await mkdir(join(f.dataDir, 'powershell'));
  const recipe = JSON.parse(await readFile('catalog/recipes.json', 'utf8'))[0],
    payload = {
      recipe,
      settings: defaults,
      release: { version: '1.0', type: 'msi', architecture: 'x64' },
    };
  await writeFile(join(f.dataDir, 'powershell/Branding.ps1'), 'original');
  const before = buildKey(f.dataDir, payload);
  await writeFile(join(f.dataDir, 'powershell/Branding.ps1'), 'changed');
  assert.notEqual(buildKey(f.dataDir, payload), before);
});
