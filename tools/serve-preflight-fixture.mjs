import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
const c = createApplication({
  dataDir: mkdtempSync(join(tmpdir(), 'factory-preflight-ui-')),
  password: 'Preflight fixture password 2026',
  runner: async (_root, action) => {
    if (action === 'Variants')
      return {
        items: ['English', 'MUI', 'German'].map((Language) => ({
          version: '26.002.21901',
          type: 'exe',
          architecture: 'x64',
          uri: 'https://example.com/reader.exe',
          metadata: { Language, Type: 'exe' },
        })),
      };
    if (action === 'Discover')
      return {
        version: '1.0',
        type: 'exe',
        architecture: 'x64',
        uri: 'https://example.com/app.exe',
      };
    if (action === 'ValidateRecipe') return { valid: true };
    throw Error('Fixture does not build or publish');
  },
});
const r = c.store.put('recipe', {
  ...c.store.all('recipe', 'local')[0],
  id: 'incomplete-fixture',
  name: 'Incomplete EXE fixture',
  evergreenName: 'FixtureExe',
  filters: { Type: 'exe' },
  installArgs: '',
  uninstallFile: '',
  uninstallArgs: '',
  detectionFile: '',
  detectionPath: '',
  applicationId: 'fixture-exe',
});
c.store.put('release', {
  id: 'local:' + r.id,
  tenantId: 'local',
  recipeId: r.id,
  version: '1.0',
  type: 'exe',
  checkedAt: new Date().toISOString(),
});
c.app.listen(18771, '127.0.0.22', () =>
  console.log(
    'Preflight fixture: http://127.0.0.22:18771; password: Preflight fixture password 2026',
  ),
);
