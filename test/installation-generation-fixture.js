import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recipeSchema, defaults } from '../server/domain.js';
import { installationPlan } from '../server/installation-context.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';

export const powershell = (file, args = []) =>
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
    { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
  );
const icon =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
export async function generationFixture(t, { inertTemplate = false } = {}) {
  const now = () => Date.parse('2026-10-15T12:00:00Z');
  const f = customSourcesFixture({ now });
  t.after(f.close);
  const runtime = join(f.dataDir, 'runtime');
  await mkdir(runtime, { recursive: true });
  if (inertTemplate) {
    const toolkit = join(runtime, 'PSADT');
    for (const dir of ['Assets', 'Config', 'PSAppDeployToolkit', 'SupportFiles', 'Files'])
      await mkdir(join(toolkit, dir), { recursive: true });
    await writeFile(join(toolkit, 'Invoke-AppDeployToolkit.exe'), 'inert fixture file');
    await writeFile(
      join(toolkit, 'PSAppDeployToolkit', 'PSAppDeployToolkit.psd1'),
      "@{ ModuleVersion = '4.1.8' }",
    );
    await writeFile(
      join(toolkit, 'Invoke-AppDeployToolkit.ps1'),
      `$adtSession = @{
    RequireAdmin = $true
    AppVendor = ''
    AppName = ''
    AppVersion = ''
    AppArch = ''
}
function Install-ADTDeployment {
    ## <Perform Installation tasks here>
}
function Uninstall-ADTDeployment {
    ## <Perform Uninstallation tasks here>
}
## MARK: Invocation
`.replaceAll('\n', '\r\n'),
    );
  } else await cp(resolve('runtime/PSADT'), join(runtime, 'PSADT'), { recursive: true });
  const tool = Buffer.from('Fixture only; execution replaced');
  await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
  await writeFile(
    join(runtime, 'runtime-lock.json'),
    JSON.stringify({ intuneWinSha256: customHash(tool) }),
  );
  let number = 0;
  return {
    ...f,
    runtime,
    async build(name, options = {}) {
      const mode = options.mode || 'installer';
      const type = options.type || 'msi',
        primaryPath = 'media/setup.' + type,
        pe = Buffer.alloc(512);
      pe.write('MZ');
      pe.writeUInt32LE(128, 60);
      pe.writeUInt32LE(0x4550, 128);
      pe.writeUInt16LE(0x8664, 132);
      const files =
        mode === 'script'
          ? {
              'entry/install.ps1': "Write-Output 'inert install'",
              'entry/uninstall.ps1': "Write-Output 'inert uninstall'",
            }
          : {
              [primaryPath]:
                options.installerBytes ||
                (type === 'exe'
                  ? Buffer.concat([pe, Buffer.from('Inno Setup Setup Data (6.4.0)')])
                  : 'Fixture MSI'),
              ...options.files,
            };
      const source = f.sources.save('lab', { name, mode }, 'tester'),
        upload = await f.sources.begin(
          'lab',
          source.id,
          customManifest(
            files,
            mode === 'script'
              ? { entryPoints: { install: 'entry/install.ps1', uninstall: 'entry/uninstall.ps1' } }
              : { primaryPath, transforms: options.transforms || [] },
          ),
          'tester',
        ),
        version = await fillCustomUpload(f.sources, upload, files);
      const recipe = recipeSchema.parse({
        name,
        publisher: 'Fixture Vendor',
        source: 'custom',
        customSourceId: source.id,
        customSourceVersionId: version.id,
        architecture: 'x64',
        allowedHosts: ['example.test'],
        requireSignature: false,
        signerPattern: '*',
        iconSource: 'url',
        iconBase64: icon,
        ...(type === 'exe'
          ? {
              installArgs: '/VERYSILENT',
              uninstallMode: 'installer',
              uninstallArgs: '/VERYSILENT',
              detectionMode: 'custom',
              detectionScript: "Write-Output 'fixture'",
              requirementScript: "Write-Output 'True'",
            }
          : {}),
        ...options.recipe,
      });
      const release = { ...f.sources.discover('lab', recipe), ...options.release },
        customSource = await f.sources.resolveBuild('lab', recipe, release),
        outputRoot = join(f.dataDir, 'build-' + ++number),
        payload = {
          recipe,
          release,
          customSource,
          settings: structuredClone(defaults),
          outputRoot,
          runtimeRoot: runtime,
          testMsi: { InspectedProperties: ['ALLUSERS', 'MSIINSTALLPERUSER'], ...options.msi },
          ...(typeof options.payload === 'function' ? options.payload(recipe) : options.payload),
        };
      payload.installationPlan ??= installationPlan(recipe, release);
      const payloadPath = outputRoot + '.json';
      await writeFile(payloadPath, JSON.stringify(payload));
      const process = powershell(options.fixtureScript || 'test/custom-sources-build-fixture.ps1', [
        '-PayloadPath',
        payloadPath,
      ]);
      const match = process.stdout.match(/^CUSTOM_BUILD_RESULT:(.+)$/m),
        result = match ? JSON.parse(match[1]) : null;
      const failed = process.stdout.match(/^CUSTOM_BUILD_FAILURE:(.+)$/m);
      const config = process.stdout.match(/^CUSTOM_BUILD_CONFIG:(.+)$/m);
      return {
        process,
        result,
        config: config ? JSON.parse(config[1]) : null,
        failure: failed ? JSON.parse(failed[1]) : null,
        payload,
        outputRoot,
        async files() {
          return Object.fromEntries(
            await Promise.all(
              [
                ['Invoke-AppDeployToolkit.ps1', 'Source/Invoke-AppDeployToolkit.ps1'],
                ['config.psd1', 'Source/Config/config.psd1'],
                ['Detect.ps1', 'Detect.ps1'],
                ['Require-Installed.ps1', 'Require-Installed.ps1'],
              ].map(async ([name, path]) => [name, await readFile(join(outputRoot, path))]),
            ),
          );
        },
      };
    },
  };
}
