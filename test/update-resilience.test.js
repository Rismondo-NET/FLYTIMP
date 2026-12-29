import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { recipeSchema } from '../server/domain.js';
import {
  buildKey,
  buildKeySourceFiles,
  scopedBuildKeyVersion,
  updateMarkerId,
} from '../server/reuse.js';
import { exportProfile, parsePortable, resolveProfile } from '../server/portable-profiles.js';
import { installerFields, readUpdateResilienceField } from '../public/installer-ui.js';
import { recipePreflight } from '../public/recipe-validation.js';
import { generationFixture, powershell } from './installation-generation-fixture.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { tempDir } from './temp.js';
import { profileFixture } from './profile-fixture.js';

const markerId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const base = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];
test('application marker identity is deterministic and independent of profile, customer, version and settings', () => {
  const original = { source: 'evergreen', evergreenName: 'Example', architecture: 'x64' };
  const id = updateMarkerId(original);
  assert.equal(id, '29e67d8f-5c4d-5396-9872-20b83ff2c874');
  assert.equal(updateMarkerId(structuredClone(original)), id);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  for (const extra of [
    { id: 'another-record', tenantId: 'another-customer' },
    { profileName: 'Another profile' },
    { companyPortal: { description: 'Another display name' } },
    { requirements: { minimumMemoryMB: 4096 } },
    { name: 'Another name' },
    { version: '9.0', settings: { companyName: 'Another customer' } },
    { installContext: 'system' },
  ])
    assert.equal(updateMarkerId({ ...original, ...extra }), id, JSON.stringify(extra));
  const inputs = { runtime: {}, sources: ['synthetic identity inputs'] };
  const payload = { recipe: base, release: { version: '1.0', type: 'msi' }, settings: {} };
  const copy = {
    ...base,
    id: 'copy',
    tenantId: 'copy',
    profileName: 'Copy',
    companyPortal: { description: 'Copy' },
    requirements: { minimumMemoryMB: 4096 },
  };
  assert.equal(buildKey('.', payload, inputs), buildKey('.', { ...payload, recipe: copy }, inputs));
  assert.equal(updateMarkerId(base), updateMarkerId(copy));
});

test('architecture, filters, archive installer, source identity and installation context change the marker', () => {
  const original = { source: 'evergreen', evergreenName: 'Example', architecture: 'x64' };
  for (const change of [
    { architecture: 'x86' },
    { filters: { Channel: 'Beta' } },
    { evergreenName: 'Another' },
    { archiveInstaller: 'setup.exe' },
    { installContext: 'user' },
  ])
    assert.notEqual(updateMarkerId({ ...original, ...change }), updateMarkerId(original));
  for (const [recipe, fields] of [
    [{ source: 'winget', wingetId: 'Vendor.Example' }, ['wingetId']],
    [{ source: 'manual', manualUrl: 'https://example.test/app.exe' }, ['manualUrl']],
    [{ source: 'custom', customSourceId: 'source-one' }, ['customSourceId']],
    [
      {
        source: 'github',
        githubRepository: 'example/app',
        githubChannel: 'stable',
        githubTagPattern: 'v*',
        githubAssetPattern: '*.exe',
        githubInstallerType: 'exe',
        githubConnectionId: 'connection',
      },
      [
        'githubRepository',
        'githubChannel',
        'githubTagPattern',
        'githubAssetPattern',
        'githubInstallerType',
        'githubConnectionId',
      ],
    ],
  ]) {
    for (const field of fields)
      assert.notEqual(
        updateMarkerId({ ...recipe, [field]: recipe[field] + '-changed' }),
        updateMarkerId(recipe),
        field,
      );
  }
});
test('update resilience is optional, portable, validated, and controlled by the advanced checkbox', () => {
  assert.ok(buildKeySourceFiles.includes('powershell/UpdateResilience.ps1'));
  const parsed = recipeSchema.parse(base);
  assert.equal(Object.hasOwn(parsed, 'updateResilience'), false);
  assert.equal(recipeSchema.safeParse({ ...base, updateResilience: 'on' }).success, false);
  assert.equal(recipeSchema.safeParse({ ...base, updateResilience: null }).success, false);
  const profile = exportProfile({ ...base, updateResilience: 'off' });
  assert.equal(parsePortable(profile).spec.recipe.updateResilience, 'off');
  const bindings = Object.fromEntries(
    Object.entries(profile.spec.references).map(([key, alias]) => [alias, base[key]]),
  );
  assert.equal(resolveProfile(profile, bindings).updateResilience, 'off');
  const schema = JSON.parse(readFileSync('docs/portable-profile-v1.schema.json', 'utf8'));
  assert.deepEqual(schema.properties.spec.properties.recipe.properties.updateResilience, {
    type: 'string',
    enum: ['off'],
  });
  assert.match(installerFields(), /name="updateResilience" type="checkbox" checked/);
  assert.doesNotMatch(installerFields({ updateResilience: 'off' }), /checkbox" checked/);
  const data = { updateResilience: 'off' };
  readUpdateResilienceField({ elements: { updateResilience: { checked: true } } }, data);
  assert.equal(Object.hasOwn(data, 'updateResilience'), false);
  readUpdateResilienceField({ elements: { updateResilience: { checked: false } } }, data);
  assert.equal(data.updateResilience, 'off');
  assert.equal(
    recipePreflight({ updateResilience: 'invalid' }).issues[0].field,
    'updateResilience',
  );
  const payload = { recipe: base, settings: {}, release: { version: '1.0', type: 'msi' } };
  const inputs = { runtime: {}, sources: [] };
  assert.equal(
    buildKey('.', payload, inputs),
    buildKey('.', { ...payload, recipe: { ...base, updateResilience: undefined } }, inputs),
  );
  assert.notEqual(
    buildKey('.', payload, inputs),
    buildKey('.', { ...payload, recipe: { ...base, updateResilience: 'off' } }, inputs),
  );
});

test('saving an enabled profile clears an existing opt-out', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const original = f.store.all('recipe', 'local')[0];
  const recipe = recipeSchema.parse(original);
  const path = '/tenants/local/recipes/' + original.id;
  const off = await f.api(path, 'PUT', { ...recipe, updateResilience: 'off' });
  assert.equal(off.status, 200, JSON.stringify(off));
  assert.equal(f.store.get('recipe', original.id).updateResilience, 'off');
  const enabled = await f.api(path, 'PUT', recipe);
  assert.equal(enabled.status, 200, JSON.stringify(enabled));
  assert.equal(Object.hasOwn(f.store.get('recipe', original.id), 'updateResilience'), false);
});

test(
  'runtime marker contract and deployment outcomes, bounded verification and process-tree timeout',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('factory-resilience-runtime-');
    const result = powershell('test/update-resilience-runtime-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(JSON.parse(result.stdout.trim()).checks >= 70);
  },
);

test(
  'template drift, hook composition and signing traversal cover resilience support files',
  { skip: process.platform !== 'win32' },
  () => {
    const result = powershell('test/update-resilience-generation-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('factory-resilience-generation-'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /RESILIENCE_GENERATION_PASSED/);
    const bytes = readFileSync('powershell/UpdateResilience.ps1');
    assert.ok(
      bytes.every((x) => x < 128),
      'New PowerShell helper must be ASCII',
    );
  },
);

test(
  'full package builds register resilience exactly once across installer formats and contexts',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    const msixDir = tempDir('factory-resilience-msix-');
    const msix = powershell('test/user-msix-package-fixture.ps1', ['-Output', msixDir]);
    assert.equal(msix.status, 0, msix.stdout + msix.stderr);
    for (const [name, options] of [
      ['msi', {}],
      ['exe', { type: 'exe' }],
      ['user', { recipe: { installContext: 'user' } }],
      [
        'msix',
        {
          type: 'msix',
          installerBytes: await readFile(join(msixDir, 'main.msix')),
          recipe: { requireSignature: true, signerPattern: 'CN=Fixture Vendor, O=Fixture Vendor' },
          release: { version: '1.0.0.0' },
        },
      ],
      [
        'script',
        {
          mode: 'script',
          recipe: {
            detectionMode: 'custom',
            detectionScript: "Write-Output 'Installed'; exit 0",
            requirementScript: "Write-Output 'True'",
          },
        },
      ],
      ['off', { recipe: { updateResilience: 'off' } }],
      ['no-id', {}],
    ]) {
      const enabled = !['off', 'no-id'].includes(name);
      const built = await f.build('Resilience ' + name, {
        ...options,
        payload: name === 'no-id' ? {} : { markerId },
      });
      assert.equal(
        built.process.status,
        0,
        name + ': ' + built.process.stdout + built.process.stderr,
      );
      const script = (await built.files())['Invoke-AppDeployToolkit.ps1'].toString('utf8');
      assert.equal(
        (script.match(/Add-ADTModuleCallback -Hookpoint PreClose/g) || []).length,
        enabled ? 1 : 0,
      );
      assert.equal(built.result.updateResilience.enabled, enabled);
      const helpers = built.result.sourceManifest.filter((x) =>
        x.path.endsWith('/UpdateResilience.ps1'),
      );
      assert.equal(helpers.length, enabled ? 1 : 0);
      if (enabled) assert.equal(built.result.updateResilience.markerId, markerId);
      if (name === 'no-id') assert.match(built.result.buildNotes.join('\n'), /no markerId/);
    }
  },
);
test('worker shares builds across customers and isolates other marker identities and opt-outs', async (t) => {
  const f = await packageRevisionFixture({ now: () => Date.parse('2026-10-15T12:00:00Z') });
  t.after(() => f.store.close());
  const release = { ...f.release, sha256: 'A'.repeat(64) };
  const installer = {
    installerFacts: { type: release.type, modules: ['powershell/UpdateResilience.ps1'] },
    installerSha256: release.sha256,
    installerBytes: 1,
  };
  f.store.put('build', {
    ...f.build,
    ...installer,
    release,
    buildKeyVersion: scopedBuildKeyVersion,
    buildKey: buildKey(resolve('.'), { ...f.build, ...installer, release }),
    updateResilience: { version: 1, enabled: true, verification: true, markerId },
  });
  const original = f.worker.runner;
  const calls = [];
  f.worker.runner = async (root, action, payload) => {
    calls.push({ action, payload });
    const result = await original(root, action, payload);
    if (action === 'Build') {
      Object.assign(result, installer);
      result.updateResilience =
        payload.recipe.updateResilience === 'off'
          ? { version: 1, enabled: false, reason: 'opted-out' }
          : { version: 1, enabled: true, verification: true, markerId: payload.markerId };
    }
    return result;
  };
  const payload = {
    recipeId: f.recipe.id,
    recipe: f.recipe,
    release,
    settings: f.tenant.settings,
    markerId: 'untrusted-client-value',
  };
  const first = f.worker.enqueue('build', f.tenant.id, payload, 'operator');
  await f.worker.run(first);
  assert.equal(calls.length, 1, 'Wrong stored marker must not be reused');
  assert.equal(calls[0].payload.markerId, updateMarkerId(f.recipe));
  assert.equal(Object.hasOwn(calls[0].payload, 'recipeId'), false);
  const built = f.store.get('build', first.id);
  assert.equal(built.updateResilience.markerId, updateMarkerId(f.recipe));
  f.store.put('tenant', { ...f.tenant, id: 'second-customer' });
  const copy = f.store.put('recipe', {
    ...f.recipe,
    id: 'second-record',
    tenantId: 'second-customer',
  });
  const second = f.worker.enqueue(
    'build',
    copy.tenantId,
    {
      ...payload,
      recipeId: copy.id,
      recipe: copy,
    },
    'operator',
  );
  await f.worker.run(second);
  assert.equal(f.store.get('job', second.id).result.reused, true);
  assert.equal(calls.length, 1);
  assert.equal(
    f.store.get('build', second.id).updateResilience.markerId,
    built.updateResilience.markerId,
  );
  assert.equal(f.store.get('build', second.id).packagePath, built.packagePath);
  const different = f.store.put('recipe', {
    ...copy,
    id: 'different-identity',
    evergreenName: copy.evergreenName + 'Different',
  });
  const differentJob = f.worker.enqueue(
    'build',
    copy.tenantId,
    {
      ...payload,
      recipeId: different.id,
      recipe: different,
    },
    'operator',
  );
  await f.worker.run(differentJob);
  assert.equal(calls.length, 2);
  assert.notEqual(
    f.store.get('build', differentJob.id).updateResilience.markerId,
    built.updateResilience.markerId,
  );
  const off = f.store.put('recipe', {
    ...copy,
    id: 'off-record',
    profileName: 'Off profile',
    isDefaultProfile: false,
    updateResilience: 'off',
  });
  const offPayload = { ...payload, recipeId: off.id, recipe: off };
  // A forged matching key must not allow enabled content into an opted-out build.
  const offResolved = f.worker.currentBuildPayload(offPayload, undefined, copy.tenantId);
  f.store.put('build', {
    ...built,
    id: 'forged-off',
    tenantId: copy.tenantId,
    recipeId: off.id,
    recipe: off,
    buildKey: buildKey(resolve('.'), { ...offResolved, ...installer }),
    updateResilience: built.updateResilience,
  });
  const offJob = f.worker.enqueue('build', copy.tenantId, offPayload, 'operator');
  await f.worker.run(offJob);
  assert.equal(calls.length, 3);
  assert.equal(f.store.get('build', offJob.id).updateResilience.enabled, false);
  assert.notEqual(f.store.get('build', offJob.id).packagePath, built.packagePath);
  // Likewise, enabled content cannot reuse an opted-out candidate even with a matching key.
  f.store.remove('build', first.id);
  f.store.remove('build', second.id);
  f.store.put('build', {
    ...built,
    id: 'forged-on',
    tenantId: copy.tenantId,
    recipeId: copy.id,
    recipe: copy,
    updateResilience: { version: 1, enabled: false },
  });
  const enabledAgain = f.worker.enqueue(
    'build',
    copy.tenantId,
    {
      ...payload,
      recipeId: copy.id,
      recipe: copy,
    },
    'operator',
  );
  await f.worker.run(enabledAgain);
  assert.equal(calls.length, 4);
  assert.equal(f.store.get('build', enabledAgain.id).updateResilience.enabled, true);
});
