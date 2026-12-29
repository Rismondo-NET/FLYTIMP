import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createApplication } from '../server/index.js';
import { buildKey, fileHash, updateMarkerId } from '../server/reuse.js';
import { effectiveSettings } from '../server/profiles.js';
import { tempDir } from './temp.js';

export async function readinessFixture({ now = Date.now } = {}) {
  const dataDir = tempDir('factory-readiness-');
  const app = createApplication({
    dataDir,
    now,
    password: 'Readiness fixture password 2026',
    graph: {
      credentials() {
        throw Error('No credentials in this fixture');
      },
      request() {
        throw Error('No live Graph allowed');
      },
    },
  });
  const recipe = app.store.all('recipe', 'local')[0],
    release = {
      version: '1.0',
      architecture: 'x64',
      type: 'msi',
      uri: 'https://example.com/app.msi',
      sha256: 'A'.repeat(64),
      checkedAt: new Date(now()).toISOString(),
    };
  const settings = effectiveSettings(app.store.get('tenant', 'local'), recipe),
    dir = join(dataDir, 'artifacts', 'fixture');
  mkdirSync(dir, { recursive: true });
  const b = {
    id: 'fixture',
    tenantId: 'local',
    recipeId: recipe.id,
    recipe,
    release,
    settings,
    createdAt: '2026-01-01T00:00:00.000Z',
    runtime: { psadt: '4.1.8', powershell: '5.1' },
    installerSha256: 'A'.repeat(64),
    sourcePath: dir,
    codeSigning: { enabled: false },
    updateResilience: {
      version: 1,
      enabled: true,
      markerId: updateMarkerId(recipe),
      verification: true,
    },
    signature: 'NotSigned',
    toolkitVersion: '4.1.8',
    packageBytes: 10,
    ...runningAppBuildPayload(app.store, { id: 'local' }, { recipe, settings }),
    buildKey: buildKey(
      resolve('.'),
      runningAppBuildPayload(app.store, { id: 'local' }, { recipe, release, settings }),
    ),
  };
  for (const [pathKey, hashKey, file] of [
    ['packagePath', 'packageSha256', 'app.intunewin'],
    ['iconPath', 'iconSha256', 'Icon.png'],
    ['detectionPath', 'detectionSha256', 'Detect.ps1'],
    ['requirementPath', 'requirementSha256', 'Require.ps1'],
  ]) {
    const path = join(dir, file);
    writeFileSync(path, 'isolated fixture ' + file);
    b[pathKey] = path;
    b[hashKey] = await fileHash(path);
  }
  const script = join(dir, 'Invoke-AppDeployToolkit.ps1');
  writeFileSync(script, "Write-Output 'simulated fixture'");
  b.generatedScripts = [{ path: 'Invoke-AppDeployToolkit.ps1', sha256: await fileHash(script) }];
  app.store.put('release', {
    ...release,
    id: 'local:' + recipe.id,
    tenantId: 'local',
    recipeId: recipe.id,
  });
  const build = app.store.put('build', b);
  return { ...app, build, recipe };
}
