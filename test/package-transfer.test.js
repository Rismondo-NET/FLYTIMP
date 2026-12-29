import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { PackageTransfer } from '../server/package-transfer.js';
import { fileHash } from '../server/reuse.js';
import { passwordHash } from '../server/security.js';
import { CustomSources } from '../server/custom-sources.js';
import { customManifest, fillCustomUpload } from './custom-sources-fixture.js';
import { tempDir } from './temp.js';
import { fixtureDisk } from './storage-fixture.js';
import { effectiveRunningApp } from '../server/running-app-defaults.js';
import { runningAppSchema } from '../server/running-app.js';
const clock = Date.parse('2026-10-15T12:00:00Z');
async function fixture(t) {
  const dir = tempDir('package-move-'),
    c = createApplication({
      dataDir: dir,
      password: 'Fixture password 2026',
      now: () => clock,
    }),
    s = c.store;
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  s.put('tenant', { ...s.get('tenant', 'local'), id: 'a', name: 'Customer A' });
  s.put('tenant', { ...s.get('tenant', 'local'), id: 'b', name: 'Customer B' });
  const recipe = s.put('recipe', { ...s.all('recipe', 'local')[0], id: 'profile', tenantId: 'a' }),
    folder = join(dir, 'artifacts', 'fixture');
  mkdirSync(folder, { recursive: true });
  const artifact = {};
  for (const [key, name] of [
    ['package', 'app.intunewin'],
    ['detection', 'detect.ps1'],
    ['requirement', 'require.ps1'],
    ['icon', 'icon.png'],
  ]) {
    const path = join(folder, name);
    writeFileSync(path, 'fixture ' + key);
    artifact[key + 'Path'] = path;
    artifact[key + 'Sha256'] = await fileHash(path);
  }
  const build = s.put('build', {
    id: 'built',
    tenantId: 'a',
    recipeId: recipe.id,
    recipe,
    release: { version: '1.0', architecture: 'x64', type: 'msi' },
    settings: { companyName: 'Customer A' },
    ...artifact,
  });
  const service = new PackageTransfer(s, c.worker, c.storage);
  return { ...c, s, recipe, build, service };
}
const command = (p) => ({
  revision: p.revision,
  confirmName: p.name,
  ...(p.targetTenantId ? { targetTenantId: p.targetTenantId } : {}),
});

test('review 8: inherited closing builds cannot move to Shared or another customer', async (t) => {
  const f = await fixture(t),
    { s, service } = f;
  const resolved = effectiveRunningApp(f.recipe, { mode: 'prompt-close' }, {});
  s.put('build', {
    ...f.build,
    recipe: resolved.recipe,
    runningAppDefaultInputs: { runningApp: f.recipe.runningApp },
  });
  const preview = service.preview('a', 'profile');
  assert.ok(
    preview.reasons.some((r) => /resolved under this customer's platform setting/i.test(r)),
    'outgoing preview explains closing authority boundary',
  );
  await assert.rejects(
    service.move('a', 'profile', command(preview), 'admin'),
    /remove .*retained.*builds.*shared library/i,
    'inherited closing transfer refused',
  );
  assert.ok(s.get('recipe', f.recipe.id));
  assert.doesNotMatch(preview.reasons.join(' '), /rebuild for the target customer/i);
  s.put('library', { id: 'shared', name: f.recipe.name, recipe: f.recipe, revision: 1 });
  s.put('build', {
    ...f.build,
    id: 'shared-build',
    tenantId: '',
    libraryId: 'shared',
    recipe: resolved.recipe,
  });
  const incoming = service.preview(null, 'shared', 'b');
  assert.ok(
    incoming.reasons.some((r) => /rebuild for the target customer/i.test(r)),
    'incoming preview explains closing authority boundary',
  );
  assert.match(incoming.reasons.join(' '), /remove .*retained.*builds.*shared recipe/i);
  await assert.rejects(
    service.move(null, 'shared', command(incoming), 'admin'),
    /rebuild for the target customer/i,
  );
  assert.equal(s.all('build', 'b').length, 0);
  s.put('build', { ...f.build, id: 'new-nonclosing-build' });
  assert.match(service.preview('a', 'profile').reasons.join(' '), /retained closing builds/);
  s.put('build', { ...s.get('build', 'built'), artifactsDeletedAt: new Date(clock).toISOString() });
  assert.doesNotMatch(service.preview('a', 'profile').reasons.join(' '), /closing authority/);
  s.put('build', {
    ...s.get('build', 'shared-build'),
    artifactsDeletedAt: new Date(clock).toISOString(),
  });
  assert.doesNotMatch(service.preview(null, 'shared', 'b').reasons.join(' '), /closing authority/);
});

test('review 8: explicit closing and inherited non-closing builds still transfer both ways', async (t) => {
  for (const explicit of [true, false]) {
    const f = await fixture(t),
      { s, service } = f;
    const authored = explicit
      ? {
          ...f.recipe,
          runningApp: runningAppSchema.parse({
            enabled: true,
            discoverFromInstallLocation: true,
            install: { behavior: 'close' },
            update: { behavior: 'prompt', timeoutAction: 'close' },
          }),
        }
      : f.recipe;
    s.put('recipe', authored);
    const resolved = effectiveRunningApp(authored, { mode: 'prompt' }, {});
    s.put('build', { ...f.build, recipe: resolved.recipe });
    s.put('job', {
      id: f.build.id,
      tenantId: 'a',
      payload: {
        recipe: authored,
        ...(explicit ? {} : { runningAppDefaultInputs: { runningApp: authored.runningApp } }),
      },
    });
    const out = service.preview('a', 'profile');
    assert.deepEqual(out.reasons, [], 'supported policy transfer has no closure block');
    const shared = await service.move('a', 'profile', command(out), 'admin');
    const incoming = service.preview(null, shared.id, 'b');
    assert.deepEqual(incoming.reasons, []);
    await service.move(null, shared.id, command(incoming), 'admin');
    assert.equal(s.all('build', 'b').length, 1);
  }
});

test('review 8 ancestry: historical inherited closing bytes cannot be laundered through multiple moves', async (t) => {
  const f = await fixture(t),
    { s, service } = f;
  const resolved = effectiveRunningApp(f.recipe, { mode: 'prompt-close' }, {});
  s.put('recipe', { ...f.recipe, runningApp: resolved.recipe.runningApp });
  s.put('job', {
    id: 'original',
    tenantId: 'source',
    payload: {
      recipe: resolved.recipe,
      runningAppDefaultInputs: { runningApp: f.recipe.runningApp },
    },
  });
  s.put('build', { ...f.build, id: 'original', tenantId: 'source', recipe: resolved.recipe });
  s.put('build', {
    ...f.build,
    id: 'intermediate',
    tenantId: '',
    recipe: resolved.recipe,
    transferredFromBuildId: 'original',
  });
  s.put('build', { ...f.build, recipe: resolved.recipe, transferredFromBuildId: 'intermediate' });
  const p = service.preview('a', 'profile');
  assert.ok(
    p.reasons.some((r) => /resolved under this customer's platform setting/.test(r)),
    'multi-hop inherited authority remains blocked',
  );
  await assert.rejects(
    service.move('a', 'profile', command(p), 'admin'),
    /remove .*retained.*builds.*shared library/i,
  );
});

test('review 8 authorship: disabling a saved recipe does not change proven explicit build authority', async (t) => {
  const f = await fixture(t),
    { s, service } = f;
  const explicit = {
    ...f.recipe,
    runningApp: runningAppSchema.parse({
      enabled: true,
      discoverFromInstallLocation: true,
      install: { behavior: 'close' },
    }),
  };
  s.put('build', { ...f.build, recipe: explicit });
  s.put('job', { id: f.build.id, tenantId: 'a', payload: { recipe: explicit } });
  assert.deepEqual(
    service.preview('a', 'profile').reasons,
    [],
    'retained job proves historical explicit policy',
  );
  const shared = await service.move(
    'a',
    'profile',
    command(service.preview('a', 'profile')),
    'admin',
  );
  const incoming = service.preview(null, shared.id, 'b');
  assert.deepEqual(
    incoming.reasons,
    [],
    'explicit provenance survives a move even with a disabled library recipe',
  );
  await service.move(null, shared.id, command(incoming), 'admin');
});

test('review 8 unknown authority: absent or cyclic evidence cannot authorize closing transfers', async (t) => {
  const f = await fixture(t),
    { s, service } = f;
  const resolved = effectiveRunningApp(f.recipe, { mode: 'prompt-close' }, {});
  s.put('recipe', { ...f.recipe, runningApp: resolved.recipe.runningApp });
  for (const extra of [{}, { transferredFromBuildId: f.build.id }]) {
    s.put('build', { ...f.build, recipe: resolved.recipe, ...extra });
    assert.ok(
      service.preview('a', 'profile').reasons.some((r) => /provenance|authority/i.test(r)),
      'unknown or cyclic closing authority fails closed',
    );
  }
});
test('move recipe and real package bytes to Shared and back; storage protects references and automation stops', async (t) => {
  const f = await fixture(t),
    { s, service, build } = f;
  s.put('subscription', {
    id: 'a:profile',
    tenantId: 'a',
    recipeId: 'profile',
    enabled: true,
    autoBuild: true,
    autoPublish: false,
  });
  const shared = await service.move(
    'a',
    'profile',
    command(service.preview('a', 'profile')),
    'admin',
  );
  assert.equal(s.get('recipe', 'profile'), null);
  assert.equal(s.get('subscription', 'a:profile').enabled, false);
  assert.ok(s.get('removedRecipe', 'profile'));
  const packageRow = s.all('build', '')[0];
  assert.equal(packageRow.packageSha256, build.packageSha256);
  assert.equal(readFileSync(packageRow.packagePath, 'utf8'), 'fixture package');
  assert.ok(s.get('build', 'built').artifactsDeletedAt);
  assert.equal((await f.storage.plan()).entries.find((e) => e.id === 'fixture').eligible, false);
  const moved = await service.move(
    null,
    shared.id,
    command(service.preview(null, shared.id, 'b')),
    'admin',
  );
  assert.equal(s.get('library', shared.id), null);
  assert.ok(s.get('libraryRevision', shared.id + ':1'));
  assert.ok(s.get('recipe', moved.id, 'b'));
  assert.equal(s.all('subscription', 'b').length, 0);
  const imported = s.all('build', 'b')[0];
  assert.equal(imported.recipeId, moved.id);
  assert.equal(imported.settings.companyName, 'Customer A');
  assert.equal(imported.packageSha256, build.packageSha256);
  assert.ok(existsSync(imported.packagePath));
  assert.equal(s.all('publication', 'b').length, 0);
  assert.equal(f.storage.locked, false);
});
test('published build stays recoverable in its customer when package is shared', async (t) => {
  const f = await fixture(t),
    { s, service } = f;
  const publication = s.put('publication', {
    id: 'pub',
    tenantId: 'a',
    recipeId: 'profile',
    buildId: 'built',
    appId: 'remote-app',
    version: '1.0',
  });
  await service.move('a', 'profile', command(service.preview('a', 'profile')), 'admin');
  assert.deepEqual(s.get('publication', 'pub'), publication);
  assert.equal(s.get('build', 'built').artifactsDeletedAt, undefined);
  assert.equal((await f.storage.previewBuild(s.get('build', 'built'))).shared, true);
});
test('stale review, busy worker, corrupted files and wrong customer never partially move packages', async (t) => {
  const f = await fixture(t),
    { s, service } = f,
    p = service.preview('a', 'profile');
  await assert.rejects(service.move('b', 'profile', command(p), 'admin'), /not found/);
  f.worker.busy = true;
  await assert.rejects(service.move('a', 'profile', command(p), 'admin'), /current job/);
  f.worker.busy = false;
  s.put('recipe', { ...f.recipe, name: 'Changed' });
  await assert.rejects(service.move('a', 'profile', command(p), 'admin'), /changed/);
  writeFileSync(f.build.packagePath, 'corrupt');
  await assert.rejects(
    service.move('a', 'profile', command(service.preview('a', 'profile')), 'admin'),
    /integrity/,
  );
  assert.ok(s.get('recipe', 'profile'));
  assert.equal(s.all('library').filter((l) => l.createdBy === 'admin').length, 0);
  assert.equal(s.get('build', 'built').artifactsDeletedAt, undefined);
  assert.equal(f.storage.locked, false);
});
test('duplicate destination and referenced shared recipe block moves', async (t) => {
  const { s, service, recipe } = await fixture(t);
  const shared = await service.move(
    'a',
    'profile',
    command(service.preview('a', 'profile')),
    'admin',
  );
  s.put('recipe', { ...recipe, id: 'duplicate', tenantId: 'b' });
  assert.match(service.preview(null, shared.id, 'b').reasons.join(' '), /already has/);
  s.remove('recipe', 'duplicate');
  s.put('appSet', { id: 'set', libraryIds: [shared.id], revision: 1 });
  await assert.rejects(
    service.move(null, shared.id, command(service.preview(null, shared.id, 'b')), 'admin'),
    /referenced/,
  );
  assert.ok(s.get('library', shared.id));
});
test('moving a profile cannot silently resolve another profile’s inheritance, even without local builds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const f = await fixture(t),
    { s, service } = f;
  s.remove('build', 'built');
  s.put('recipe', {
    ...f.recipe,
    id: 'dependent',
    profileName: 'Dependent',
    isDefaultProfile: false,
  });
  s.put('publication', { id: 'source', tenantId: 'a', recipeId: 'profile', appId: 'source-app' });
  const subscription = s.put('subscription', {
    id: 'a:dependent',
    tenantId: 'a',
    recipeId: 'dependent',
    assignmentMode: 'inherit',
    inheritFromPublicationId: 'source',
  });
  const preview = service.preview('a', 'profile');
  assert.match(
    preview.reasons.join(' '),
    /Other profiles inherit assignments.*Dependent.*update policies/,
  );
  const libraries = s.all('library'),
    events = s.events('a');
  await assert.rejects(
    service.move('a', 'profile', command(preview), 'admin'),
    /Other profiles inherit/,
  );
  assert.deepEqual(s.get('subscription', subscription.id), subscription);
  assert.ok(s.get('recipe', 'profile'));
  assert.deepEqual(s.all('library'), libraries);
  assert.deepEqual(s.events('a'), events);
  assert.ok(existsSync(f.build.packagePath));
});
test('redistributable custom content is copied and rebound; private content cannot be shared', async (t) => {
  const f = await fixture(t),
    { s, service } = f;
  f.worker.customSources = new CustomSources(s, '.', f.dataDir, {
    now: () => clock,
    disk: fixtureDisk(),
    runner: async (_root, _action, payload) => ({
      version: payload.expectedVersion,
      sha256: await fileHash(payload.path),
      signature: 'Valid',
      publisherMatches: true,
    }),
  });
  const custom = f.worker.customSources,
    contents = { 'setup.exe': 'fixture installer' },
    source = custom.save('a', { name: 'Custom fixture', mode: 'installer' }, 'admin');
  assert.equal(source.createdAt, new Date(clock).toISOString());
  const upload = await custom.begin(
      'a',
      source.id,
      customManifest(contents, { primaryPath: 'setup.exe' }),
      'admin',
    ),
    v = await fillCustomUpload(custom, upload, contents);
  s.put('recipe', {
    ...f.recipe,
    source: 'custom',
    customSourceId: source.id,
    customSourceVersionId: v.id,
  });
  assert.match(service.preview('a', 'profile').reasons.join(' '), /customer-only/);
  custom.save(
    'a',
    {
      name: source.name,
      mode: 'installer',
      sharingRights: 'redistributable',
      rightsStatement: 'Fixture redistribution allowed',
    },
    'admin',
    source.id,
  );
  const shared = await service.move(
    'a',
    'profile',
    command(service.preview('a', 'profile')),
    'admin',
  );
  const lib = s.get('library', shared.id);
  assert.equal(lib.recipe.customSourceId, undefined);
  assert.ok(lib.sharedSource);
  const moved = await service.move(
      null,
      shared.id,
      command(service.preview(null, shared.id, 'b')),
      'admin',
    ),
    recipe = s.get('recipe', moved.id, 'b');
  assert.notEqual(recipe.customSourceId, source.id);
  const release = custom.discover('b', recipe);
  await custom.resolveBuild('b', recipe, release);
  assert.ok(s.get('customSourceVersion', v.id, 'a'));
});
test('HTTP transfer and ring deletion enforce admin, CSRF and tenant boundaries', async (t) => {
  const f = await fixture(t),
    { s } = f,
    server = f.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + '/api' + path, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (username) => {
    const r = await api('/login', 'POST', { username, password: 'Fixture password 2026' });
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  s.put('user', {
    id: 'operator',
    role: 'operator',
    tenantIds: ['a'],
    passwordHash: passwordHash('Fixture password 2026'),
  });
  s.put('rollout', { id: 'ring', tenantId: 'b', status: 'cancelled', rings: [] });
  await login('operator');
  assert.equal((await api('/tenants/a/recipes/profile/transfer')).status, 403);
  assert.equal((await api('/tenants/b/rollouts/ring/deletion')).status, 404);
  await login('admin');
  const preview = (await api('/tenants/a/recipes/profile/transfer')).data;
  assert.equal(
    (await api('/tenants/a/recipes/profile/transfer', 'POST', command(preview), 'wrong')).status,
    403,
  );
  assert.equal(
    (await api('/tenants/a/recipes/profile/transfer', 'POST', command(preview))).status,
    200,
  );
  const ring = (await api('/tenants/b/rollouts/ring/deletion')).data;
  assert.equal(
    (await api('/tenants/b/rollouts/ring', 'DELETE', { revision: ring.revision })).status,
    200,
  );
});

test('G1 transfers reject legacy signer recipes without changing packages or source records', async (t) => {
  const f = await fixture(t),
    { s, service } = f;
  s.put('recipe', { ...f.recipe, signerPattern: '*Vendor*' });
  const before = s.all('library').length;
  await assert.rejects(
    service.move('a', 'profile', command(service.preview('a', 'profile')), 'admin'),
    /Only CN and O are compared/,
  );
  assert.ok(s.get('recipe', 'profile'));
  assert.equal(s.all('library').length, before);
  assert.equal(s.get('build', 'built').artifactsDeletedAt, undefined);
  s.put('recipe', f.recipe);
  const shared = await service.move(
      'a',
      'profile',
      command(service.preview('a', 'profile')),
      'admin',
    ),
    library = s.get('library', shared.id);
  s.put('library', { ...library, recipe: { ...library.recipe, signerPattern: '*Vendor*' } });
  await assert.rejects(
    service.move(null, shared.id, command(service.preview(null, shared.id, 'b')), 'admin'),
    /Only CN and O are compared/,
  );
  assert.ok(s.get('library', shared.id));
  assert.equal(s.all('recipe', 'b').length, 0);
  assert.equal(s.all('build', 'b').length, 0);
  assert.equal(f.storage.locked, false);
});
