import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaults, discoveryKey } from '../server/domain.js';
import { createApplication } from '../server/index.js';
import { exportProfile, revision } from '../server/portable-profiles.js';
import { Store } from '../server/store.js';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';

const tenantId = 'local';
const version = '1.2.3';
const settlementAction = 'publication.package-format.settled';
const template = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];

function seedUpgrade(dataDir, now, rows) {
  const store = new Store(join(dataDir, 'factory.sqlite'), { now });
  try {
    const tenant = store.put('tenant', {
      id: tenantId,
      directoryId: randomUUID(),
      name: 'Imported fixture',
      connectionStatus: 'connected',
      settings: defaults,
    });
    return rows.map(({ name, release, ...publication }) => {
      const recipe = store.put('recipe', {
        ...template,
        id: randomUUID(),
        tenantId,
        source: 'winget',
        wingetId: `Fixture.${name}`,
        filters: { installerType: 'msix', scope: 'user' },
      });
      const cached = store.put('release', {
        id: `${tenantId}:${recipe.id}`,
        tenantId,
        recipeId: recipe.id,
        version,
        type: 'msix',
        discoveryKey: discoveryKey(recipe),
        ...release,
      });
      const imported = store.put('publication', {
        tenantId,
        recipeId: recipe.id,
        version,
        appId: randomUUID(),
        directoryId: tenant.directoryId,
        configurationStatus: 'completed',
        createdAt: new Date(now()).toISOString(),
        ...publication,
      });
      return { tenant, recipe, cached, imported };
    });
  } finally {
    store.close();
  }
}

test('startup settles imported Appx package formats once and audits only saved evidence', () => {
  const dataDir = tempDir('factory-import-format-settlement-');
  let time = Date.UTC(2026, 10, 30);
  const now = () => time;
  const rows = seedUpgrade(dataDir, now, [
    {
      name: 'Recorded',
      release: { packageFormat: 'standalone', uri: 'https://example.invalid/download' },
    },
    {
      name: 'BundleUrl',
      release: { type: 'appx', uri: 'https://example.invalid/App.APPXBUNDLE?download=1' },
    },
    { name: 'StandaloneUrl', release: { uri: 'https://example.invalid/App.msix' } },
    { name: 'Inconclusive', release: { uri: 'https://example.invalid/download' } },
    { name: 'WrongVersion', release: { version: '2.0.0', packageFormat: 'bundle' } },
    { name: 'AlreadyBound', packageFormat: 'bundle', release: { packageFormat: 'standalone' } },
    { name: 'Built', buildId: randomUUID(), release: { packageFormat: 'standalone' } },
    { name: 'Msi', release: { type: 'msi', uri: 'https://example.invalid/app.msi' } },
    { name: 'Malformed', release: { type: 42, uri: 'https://example.invalid/app.msix' } },
  ]);
  const open = () => {
    const store = new Store(join(dataDir, 'factory.sqlite'), { now });
    try {
      return createApplication({
        dataDir,
        store,
        now,
        password: 'Imported test fixture password 2026',
        runner: async () => ({}),
      }).store;
    } catch (error) {
      store.close();
      throw error;
    }
  };
  const store = open();
  const formats = (s) =>
    rows.map(({ imported }) => s.get('publication', imported.id, tenantId).packageFormat);
  const settled = (s) => s.events(tenantId).filter(({ action }) => action === settlementAction);
  const expected = [
    'standalone',
    'bundle',
    'standalone',
    undefined,
    undefined,
    'bundle',
    undefined,
    undefined,
    undefined,
  ];
  let saved;
  try {
    assert.deepEqual(formats(store), expected);
    assert.deepEqual(
      new Map(settled(store).map(({ detail }) => [detail.publicationId, detail.packageFormat])),
      new Map(rows.slice(0, 3).map(({ imported }, i) => [imported.id, expected[i]])),
    );
    saved = store.get('publication', rows[0].imported.id, tenantId);
    store.put('release', { ...rows[3].cached, packageFormat: 'bundle' });
    store.put('release', { ...rows[0].cached, packageFormat: 'bundle' });
  } finally {
    store.close();
  }
  time += 60_000;
  const restarted = open();
  try {
    assert.deepEqual(formats(restarted), expected);
    assert.deepEqual(restarted.get('publication', saved.id, tenantId), saved);
    assert.equal(settled(restarted).length, 3);
  } finally {
    restarted.close();
  }
});

async function saveThroughAutomation(f, tenant, recipe, filters, now) {
  f.automationApi.now = f.automationIdentities.now = now;
  const identity = await f.api('/automation-identities', 'POST', {
    name: 'Imported Appx fixture',
    tenantIds: [tenantId],
    actions: ['profiles:read', 'profiles:plan', 'profiles:apply', 'jobs:read'],
    expiresAt: new Date(now() + 86400000).toISOString(),
  });
  assert.equal(identity.status, 201, JSON.stringify(identity.data));
  const request = async (path, body, key) => {
    const response = await fetch(`${f.base}/api/automation/v1/customers/${tenantId}${path}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + identity.data.token,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const draft = { ...recipe, filters };
  const document = exportProfile(draft);
  const bindings = Object.fromEntries(
    Object.entries(document.spec.references).map(([field, ref]) => [ref, draft[field]]),
  );
  const plan = await request(
    '/profile-plans',
    {
      document,
      bindings,
      profileId: recipe.id,
      expectedRevision: revision(recipe),
      expectedDirectoryId: tenant.directoryId,
    },
    'scope-plan',
  );
  assert.equal(plan.status, 201, JSON.stringify(plan.data));
  const { id, reviewDigest, expectedRevision, expectedDirectoryId } = plan.data;
  const execution = await request(
    `/profile-plans/${id}/execute`,
    {
      reviewDigest,
      expectedRevision,
      expectedDirectoryId,
    },
    'scope-apply',
  );
  assert.equal(execution.status, 202, JSON.stringify(execution.data));
  await f.automationApi.tick();
  const job = f.store.get('automationJob', execution.data.id, tenantId);
  assert.equal(job.status, 'completed', JSON.stringify(job.error));
}

for (const path of ['console', 'automation API']) {
  test(`a scope save through the ${path} before first discovery preserves the imported package format`, async (t) => {
    const dataDir = tempDir('factory-import-format-save-');
    const now = () => Date.UTC(2026, 10, 30);
    const [{ tenant, recipe, cached, imported }] = seedUpgrade(dataDir, now, [
      { name: 'ScopeSave', release: { uri: 'https://example.invalid/app.msix' } },
    ]);
    const f = await profileFixture(dataDir, 0, '127.0.0.1', now);
    t.after(f.close);
    const filters = { ...recipe.filters, scope: 'machine' };
    if (path === 'console') {
      const saved = await f.api(`/tenants/${tenantId}/recipes/${recipe.id}`, 'PUT', {
        ...recipe,
        filters,
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
    } else await saveThroughAutomation(f, tenant, recipe, filters, now);
    assert.equal(f.store.get('recipe', recipe.id, tenantId).filters.scope, 'machine');
    assert.equal(f.store.get('release', cached.id, tenantId), null);
    f.catalogue.discover = async () => ({
      type: 'msix',
      version: '2.0.0',
      architecture: 'x64',
      scope: 'machine',
      packageFormat: 'bundle',
      uri: 'https://example.invalid/app.msixbundle',
      sha256: 'B'.repeat(64),
    });
    f.worker.installerDownloads.download = async () => ({
      plan: { mode: 'installer' },
      evidence: {},
      cleanup: async () => {},
    });
    f.worker.automaticTargets = async () => [{ updatesOnly: false }];
    f.store.put('subscription', {
      tenantId,
      recipeId: recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
    });
    const discovery = f.worker.queueDiscovery(
      tenantId,
      recipe.id,
      { scheduled: true },
      'automatic',
    );
    await f.worker.run(discovery);
    const issue = f.store.get('sourceIssue', cached.id, tenantId);
    assert.equal(issue?.code, 'PACKAGE_FORMAT_CHANGED');
    assert.equal(issue.class, 'decision');
    assert.equal(issue.details.replacementFormat, 'bundle');
    assert.equal(f.store.get('publication', imported.id, tenantId).packageFormat, 'standalone');
    assert.ok(
      !f.store.all('job', tenantId).some(({ kind }) => kind === 'build' || kind === 'publish'),
    );
    assert.deepEqual(f.counts(), { buildCalls: 0, publishCalls: 0 });
  });
}
