import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { compatibility, sourceScope, savePolicy } from '../server/installation-context.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { recipeSchema, defaults } from '../server/domain.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-12-22T12:00:00Z');
const hash = 'A'.repeat(64),
  id = 'Fixture.Context';
const installer = (Scope, extra = {}) => ({
  Architecture: 'x64',
  InstallerType: 'msi',
  InstallerUrl: 'https://example.test/app.msi',
  InstallerSha256: hash,
  ...(Scope ? { Scope } : {}),
  ...extra,
});
const manifest = (Installers) => ({ PackageIdentifier: id, PackageVersion: '1.2.3', Installers });
function fixture(items, runner = async () => assert.fail('Unexpected runner call')) {
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('installation-scope-'), now, id, 'Scope fixture'),
    runner,
    { now },
  );
  c.yaml = async (url) => (url.endsWith('.locale.en-US.yaml') ? {} : manifest(items));
  return c;
}
const recipe = (extra = {}) => ({
  source: 'winget',
  wingetId: id,
  architecture: 'x64',
  filters: { installerType: 'msi' },
  ...extra,
});

test('source scope compatibility distinguishes validity from context and treats undeclared scope conservatively', () => {
  for (const [context, scope, compatible, code] of [
    ['system', 'machine', true, null],
    ['system', 'unknown', true, null],
    ['system', 'user', false, 'SOURCE_SCOPE_USER'],
    ['user', 'user', true, null],
    ['user', 'machine', false, 'SOURCE_SCOPE_MACHINE'],
    ['user', 'unknown', false, 'SOURCE_SCOPE_UNDECLARED'],
  ]) {
    const v = { source: 'winget', scope },
      result = compatibility(v, context);
    assert.equal(sourceScope(v), scope);
    assert.equal(result.compatible, compatible);
    assert.equal(result.code, code);
    assert.ok(result.reason);
  }
  assert.equal(compatibility({}, 'system').reason, 'Source does not declare installation scope');
  assert.equal(sourceScope({ source: 'evergreen', metadata: { Scope: 'machine' } }), 'unknown');
});

test('WinGet scope, elevation and application evidence inherit from the root with installer overrides', () => {
  const rootEntries = [{ DisplayName: 'Root', ProductCode: 'root', DisplayVersion: '1.2.3' }],
    ownEntries = [{ DisplayName: 'User', ProductCode: 'user' }];
  const variants = normalizeWinget({
    ...manifest([
      installer(),
      installer('user', {
        ElevationRequirement: 'elevationProhibited',
        AppsAndFeaturesEntries: ownEntries,
      }),
    ]),
    Scope: 'machine',
    ElevationRequirement: 'elevatesSelf',
    AppsAndFeaturesEntries: rootEntries,
  });
  assert.deepEqual(
    variants.map((v) => v.scope),
    ['machine', 'user'],
  );
  assert.deepEqual(
    variants.map((v) => v.metadata.scope),
    ['machine', 'user'],
  );
  assert.ok(variants.every((v) => v.supported));
  assert.equal(variants[0].elevationRequirement, 'elevatesSelf');
  assert.equal(variants[1].elevationRequirement, 'elevationProhibited');
  assert.equal(variants[0].appsAndFeaturesEntries[0].DisplayVersion, '1.2.3');
  assert.equal(variants[1].appsAndFeaturesEntries[0].ProductCode, 'user');
  assert.equal(normalizeWinget(manifest([installer()]))[0].scope, 'unknown');
});

for (const scopes of [
  ['user', 'machine'],
  ['machine', 'user'],
])
  test(`scope selection is independent of manifest order (${scopes.join(', ')}) and cache context`, async () => {
    const c = fixture(
      scopes.map((scope) => installer(scope, { InstallerSwitches: { Custom: `SCOPE=${scope}` } })),
    );
    for (const context of ['system', 'user', 'system']) {
      const browsing = await c.variants('winget', id, 'x64', { context });
      assert.equal(browsing.variants.filter((v) => v.supported && v.compatible).length, 1);
      assert.equal(browsing.draft.installArgs, '');
      assert.equal(browsing.draft.installArgsMode, 'source');
      const found = await c.discover(recipe({ installContext: context }));
      assert.equal(found.installArgs, `SCOPE=${context === 'user' ? 'user' : 'machine'}`);
      assert.equal(found.scope, context === 'user' ? 'user' : 'machine');
    }
    assert.ok(c.cache.get('winget:' + id).variants.every((v) => !Object.hasOwn(v, 'compatible')));
  });

for (const source of ['manual', 'evergreen'])
  test(`${source} enrichment chooses scope-specific switches even when URL and hash are shared`, async () => {
    const c = fixture(
      ['user', 'machine'].map((scope) =>
        installer(scope, { InstallerSwitches: { Custom: `SCOPE=${scope}` } }),
      ),
      async (_root, action, { recipe }) => {
        assert.equal(action, 'Discover');
        return {
          version: '1.2.3',
          type: 'msi',
          architecture: 'x64',
          sourceArchitecture: 'x64',
          uri: 'https://example.test/app.msi',
          sha256: hash,
          metadata: { Platform: recipe.installContext === 'user' ? 'win32-x64-user' : 'win32-x64' },
        };
      },
    );
    for (const context of ['system', 'user'])
      assert.equal(
        (
          await c.discover(
            recipe({ source, evergreenName: 'MicrosoftVisualStudioCode', installContext: context }),
          )
        ).installArgs,
        `SCOPE=${context === 'user' ? 'user' : 'machine'}`,
      );
  });

test('a user-only EXE stays inspectable but cannot enable system packaging or architectures', async () => {
  const c = fixture([
    installer('user', { InstallerType: 'exe', InstallerUrl: 'https://example.test/user.exe' }),
  ]);
  const result = await c.variants('winget', id),
    v = result.variants[0];
  assert.equal(v.supported, true);
  assert.equal(v.compatible, false);
  assert.equal(v.code, 'SOURCE_SCOPE_USER');
  assert.deepEqual(result.availableArchitectures, []);
  assert.equal(result.draft.installArgs, '');
  const elements = new Map(),
    actions = [{ dataset: { inspectTarget: 'customer' } }];
  const element = (key) => {
    if (!elements.has(key))
      elements.set(key, { firstElementChild: { isConnected: true }, open: true });
    return elements.get(key);
  };
  const ui = {
    api: async () => result,
    $: element,
    modal() {},
    esc: (x) => String(x ?? ''),
    state: { tenant: { name: 'Fixture' } },
    tenantId: 'customer',
    currentUser: { role: 'admin' },
    isMsp: () => true,
    button: () => '',
    badge: () => '',
    empty: () => '',
    perform: (fn) => fn(),
    document: {
      querySelectorAll: () => actions,
      querySelector: (selector) => actions.find((a) => selector.includes('inspect-' + a.target)),
    },
  };
  runInNewContext(
    readFileSync(new URL('../public/msp-ui.js', import.meta.url), 'utf8') +
      '\ncurrentUser = { role: "admin" };',
    ui,
  );
  await ui.inspectSource('winget:' + id);
  assert.ok(actions.every((a) => a.disabled));
  assert.match(element('#modal-body').innerHTML, /Source declares user scope/);
  assert.match(element('#modal-body').innerHTML, /<option value="0" disabled>/);
  await assert.rejects(actions[0].onclick(), /Source declares user scope/);
});

test('installer rejections retain precise saved and published settings without widening eligibility', async () => {
  const c = fixture([
    installer(undefined, { InstallerLocale: 'de-DE' }),
    installer('machine', {
      InstallerType: 'exe',
      InstallerUrl: 'https://example.test/machine.exe',
      InstallerLocale: 'fr-FR',
    }),
  ]);
  await assert.rejects(c.discover(recipe({ filters: { locale: 'en-US' } })), (error) => {
    assert.equal(error.code, 'NO_COMPATIBLE_VARIANT');
    assert.deepEqual(
      error.details.rejectedVariants.map(({ type, scope, mismatches }) => [
        type,
        scope,
        mismatches,
      ]),
      [
        ['msi', 'unknown', [{ key: 'locale', expected: 'en-US', actual: 'de-DE' }]],
        ['exe', 'machine', [{ key: 'locale', expected: 'en-US', actual: 'fr-FR' }]],
      ],
    );
    assert.deepEqual(error.details.alternatives, []);
    return true;
  });
  assert.equal((await c.discover(recipe({ filters: { locale: 'fr-FR' } }))).type, 'exe');
});

test('legacy scope constraints preserve unknown filters, refuse contradictions and never switch installer family', async () => {
  const c = fixture([installer('machine')]),
    legacy = recipe({ filters: { scope: 'unknown', installerType: 'msi' } }),
    before = JSON.stringify(legacy);
  assert.equal((await c.discover(legacy)).scope, 'machine');
  assert.equal(JSON.stringify(legacy), before);
  assert.equal(
    (await c.discover(recipe({ filters: { scope: 'machine', installerType: 'msi' } }))).scope,
    'machine',
  );
  for (const [installContext, scope] of [
    ['system', 'user'],
    ['user', 'machine'],
  ])
    await assert.rejects(c.discover(recipe({ installContext, filters: { scope } })), {
      code: 'INSTALL_CONTEXT_CONTRADICTION',
    });
  const changed = fixture([
    installer('user'),
    installer('machine', {
      InstallerType: 'exe',
      InstallerUrl: 'https://example.test/machine.exe',
    }),
  ]);
  await assert.rejects(
    changed.discover(recipe({ filters: { scope: 'machine', installerType: 'msi' } })),
    (error) =>
      error.code === 'NO_COMPATIBLE_VARIANT' &&
      /MSI \(scope user\)/.test(error.message) &&
      /machine EXE is available/.test(error.message) &&
      /Review a switch/.test(error.message),
  );
  const english = fixture([installer('machine', { InstallerLocale: 'en-US' })]);
  await assert.rejects(
    english.discover(recipe({ filters: { installerType: 'msi', locale: 'de-DE' } })),
    { code: 'NO_COMPATIBLE_VARIANT' },
  );
});

for (const scopes of [
  ['machine', 'unknown'],
  ['unknown', 'machine'],
])
  for (const scope of ['unknown', 'machine'])
    test(`legacy ${scope} preference preserves selection and enrichment (${scopes.join(', ')})`, async () => {
      const items = scopes.map((value) =>
        installer(value === 'unknown' ? undefined : value, {
          InstallerSwitches: { Custom: `SCOPE=${value}` },
        }),
      );
      const runner = async () => ({
        version: '1.2.3',
        type: 'msi',
        architecture: 'x64',
        sourceArchitecture: 'x64',
        uri: 'https://example.test/app.msi',
        sha256: hash,
      });
      for (const source of ['winget', 'manual', 'evergreen']) {
        const legacy = recipe({
            source,
            evergreenName: 'Unmapped',
            filters: { scope, installerType: 'msi' },
          }),
          before = JSON.stringify(legacy);
        const c = fixture(items, runner),
          found = await c.discover(legacy);
        assert.equal(found.installArgs, `SCOPE=${scope}`, source);
        assert.equal(JSON.stringify(legacy), before);
        const remaining = items.filter((item) => (item.Scope || 'unknown') !== scope),
          fallback = await fixture(remaining, runner).discover(legacy);
        assert.equal(
          fallback.installArgs,
          `SCOPE=${scope === 'unknown' ? 'machine' : 'unknown'}`,
          source + ' fallback',
        );
      }
    });

test('legacy scope preference retains installer rank first and manifest order for ties or absent preferences', async () => {
  const ranked = fixture([
    installer(undefined, {
      InstallerType: 'exe',
      InstallerUrl: 'https://example.test/unknown.exe',
    }),
    installer('machine'),
  ]);
  assert.equal((await ranked.discover(recipe({ filters: { scope: 'unknown' } }))).type, 'msi');
  for (const order of [
    ['first', 'second'],
    ['second', 'first'],
  ]) {
    const items = [
      installer('machine', { InstallerSwitches: { Custom: 'SCOPE=machine' } }),
      ...order.map((value) => installer(undefined, { InstallerSwitches: { Custom: value } })),
    ];
    const runner = async () => ({
      version: '1.2.3',
      type: 'msi',
      architecture: 'x64',
      sourceArchitecture: 'x64',
      uri: 'https://example.test/app.msi',
      sha256: hash,
    });
    for (const source of ['winget', 'manual', 'evergreen']) {
      const c = fixture(items, runner),
        base = { source, evergreenName: 'Unmapped' };
      assert.equal(
        (await c.discover(recipe({ ...base, filters: { scope: 'unknown' } }))).installArgs,
        source === 'winget' ? order[0] : undefined,
      );
      assert.equal(
        (await c.discover(recipe({ ...base, filters: { scope: 'machine' } }))).installArgs,
        'SCOPE=machine',
      );
      assert.equal(
        (await c.discover(recipe({ ...base, filters: {} }))).installArgs,
        source === 'winget' ? 'SCOPE=machine' : undefined,
      );
      const onlyUnknown = fixture(items.slice(1), runner);
      assert.equal(
        (await onlyUnknown.discover(recipe({ ...base, filters: { scope: 'machine' } })))
          .installArgs,
        source === 'winget' ? order[0] : undefined,
      );
    }
  }
});

test('pinned mirrors require compatible context and cannot change a known release scope', async () => {
  const c = fixture([installer('machine')]);
  c.overrides['evergreen:Fixture'] = { pinnedDownloadSource: id };
  const base = {
    version: '1.2.3',
    type: 'msi',
    architecture: 'x64',
    sha256: hash,
    uri: 'https://example.test/original.msi',
  };
  assert.equal(
    (await c.pinnedDownload('Fixture', { ...base, scope: 'machine' })).uri,
    'https://example.test/app.msi',
  );
  assert.equal((await c.pinnedDownload('Fixture', { ...base, scope: 'user' })).uri, base.uri);
  assert.equal(
    (await c.pinnedDownload('Fixture', { ...base, scope: 'user' }, { context: 'user' })).uri,
    base.uri,
  );
});

test('context browsing is read-only, validated and available with the user installation gate off', async (t) => {
  const catalogue = fixture([installer('user'), installer('machine')]);
  const { app, store } = createApplication({
    dataDir: tempDir('scope-api-'),
    now,
    catalogue,
    password: 'Scope browsing password 2026',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`,
    login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Scope browsing password 2026' }),
    }),
    cookie = login.headers.get('set-cookie').split(';')[0];
  const revision = store.revision;
  for (const context of ['system', 'user']) {
    const r = await fetch(base + `/catalogue/winget/${id}/variants?context=${context}`, {
      headers: { cookie },
    });
    assert.equal(r.status, 200);
    const result = await r.json();
    assert.equal(
      result.variants.find((v) => v.compatible).scope,
      context === 'user' ? 'user' : 'machine',
    );
  }
  assert.equal(
    (
      await fetch(base + `/catalogue/winget/${id}/variants?context=invalid`, {
        headers: { cookie },
      })
    ).status,
    400,
  );
  assert.equal(store.all('job').length, 0);
  assert.equal(store.revision, revision);
});

test('an enabled user recipe discovers and builds through the worker; revocation blocks queued builds', async (t) => {
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'scope-customer',
    directoryId: randomUUID(),
    settings: defaults,
  });
  const enabled = savePolicy(
    store,
    {
      id: 'platform',
      schemaVersion: 1,
      revision: 0,
      userInstallationsEnabled: true,
      enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
      localPackagingEnabled: false,
    },
    'admin',
  );
  const seed = JSON.parse(
      readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'),
    )[0],
    user = store.put('recipe', {
      ...recipeSchema.parse({
        ...seed,
        ...recipe(),
        installContext: 'user',
        allowedHosts: ['example.test'],
      }),
      tenantId: tenant.id,
    });
  let calls = 0;
  const worker = new Worker(
    store,
    {},
    resolve('.'),
    '.',
    async (_root, action, input) => {
      assert.equal(action, 'Build');
      assert.equal(input.installationPlan.context, 'user');
      calls++;
      return { updatesSupported: true };
    },
    { now },
  );
  worker.catalogue = fixture([installer('user')]);
  let downloads = 0;
  worker.installerDownloads = {
    download: async () => {
      downloads++;
      return { plan: { mode: 'installer' }, evidence: {}, cleanup: async () => {} };
    },
  };
  const discovery = worker.queueDiscovery(tenant.id, user.id, {}, 'operator');
  await worker.run(discovery);
  assert.equal(store.get('job', discovery.id).status, 'succeeded');
  const release = store.get('release', tenant.id + ':' + user.id),
    payload = { recipeId: user.id, recipe: user, release, settings: defaults };
  const job = worker.enqueue('build', tenant.id, payload, 'operator');
  await worker.run(job);
  assert.equal(store.get('job', job.id).status, 'succeeded', store.get('job', job.id).error);
  assert.equal(calls, 1);
  assert.equal(downloads, 1);
  assert.equal(store.get('build', job.id).installationPlan.context, 'user');
  const queued = worker.enqueue('build', tenant.id, payload, 'operator');
  savePolicy(store, { ...enabled, userInstallationsEnabled: false }, 'admin');
  assert.throws(() => worker.enqueue('build', tenant.id, payload, 'operator'), {
    status: 403,
    code: 'USER_INSTALLATIONS_DISABLED',
  });
  await worker.run(queued);
  assert.equal(store.get('job', queued.id).code, 'USER_INSTALLATIONS_DISABLED');
  assert.equal(calls, 1);
  assert.equal(downloads, 1);
});
