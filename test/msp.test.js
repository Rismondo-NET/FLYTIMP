import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { normalizeWinget } from '../server/catalogue.js';
import { compatibility } from '../server/installation-context.js';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-10-12T12:00:00Z');

test('MSP campaigns isolate customer settings, preserve overrides, retry idempotently and enforce scoped roles', async () => {
  const runner = async (_root, action, { recipe, release, outputRoot }) => {
    if (action === 'Discover')
      return {
        version: '2.0',
        type: 'msi',
        architecture: 'x64',
        uri: 'https://example.com/app.msi',
      };
    if (action === 'Build')
      return { packagePath: join(outputRoot, 'app.intunewin'), packageBytes: 100, release };
    throw new Error('Unexpected worker action');
  };
  const { app, store, worker, catalogue } = createApplication({
    now,
    dataDir: seedWinget(tempDir('msp-test-'), now, 'Google.Chrome', 'Google Chrome'),
    password: 'Admin test password 2026',
    runner,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const request = async (path, method = 'GET', body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (username, password) => {
    const r = await request('/login', 'POST', { username, password });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  try {
    await login('admin', 'Admin test password 2026');
    const customer = async (name) =>
      (
        await request('/tenants', 'POST', {
          name,
          directoryId: randomUUID(),
          clientId: randomUUID(),
          authType: 'secret',
          clientSecret: 'test-secret-not-returned',
        })
      ).data;
    const a = await customer('Alpha'),
      b = await customer('Bravo');
    a.settings.logPath = 'C:\\Alpha\\Logs';
    b.settings.logPath = 'C:\\Bravo\\Logs';
    await request(`/tenants/${a.id}/settings`, 'PUT', a.settings);
    await request(`/tenants/${b.id}/settings`, 'PUT', b.settings);
    const set = (
      await request('/app-sets', 'POST', { name: 'Browsers', libraryIds: ['GoogleChrome'] })
    ).data;
    const input = {
      appSetId: set.id,
      tenantIds: [a.id, b.id],
      stage: 'build',
      overwrite: false,
      updatesOnly: true,
      operationKey: randomUUID(),
    };
    const preview = await request('/campaigns/preview', 'POST', input);
    assert.equal(preview.data.valid, true);
    assert.equal(preview.data.targets[0].settings.logPath, 'C:\\Alpha\\Logs');
    assert.equal(preview.data.targets[1].settings.logPath, 'C:\\Bravo\\Logs');
    const commit = {
      planId: preview.data.planId,
      revision: preview.data.revision,
      operationKey: input.operationKey,
      targetIds: preview.data.targets.map((t) => t.id),
    };
    const campaign = await request('/campaigns', 'POST', commit);
    assert.equal(campaign.status, 201, JSON.stringify(campaign.data));
    await worker.mspManagement.tick();
    assert.equal(store.all('job').length, 2);
    assert.equal((await request('/campaigns', 'POST', commit)).data.id, campaign.data.id);
    assert.equal(store.all('job').length, 2);
    worker.catalogue = null;
    for (let i = 0; i < 8; i++) await worker.tick();
    assert.equal(store.all('build').length, 2);
    for (const build of store.all('build'))
      assert.equal(
        build.settings.logPath,
        build.tenantId === a.id ? 'C:\\Alpha\\Logs' : 'C:\\Bravo\\Logs',
      );
    const aRecipe = store.all('recipe', a.id)[0];
    await request(`/tenants/${a.id}/recipes/${encodeURIComponent(aRecipe.id)}`, 'PUT', {
      ...aRecipe,
      installArgs: 'CUSTOM=1',
    });
    const override = await request('/campaigns/preview', 'POST', input);
    assert.equal(override.data.targets[0].action, 'Keep customer override');
    assert.equal(override.data.targets[0].recipe.installArgs, 'CUSTOM=1');
    assert.equal(
      (
        await request('/campaigns/preview', 'POST', {
          ...input,
          overwrite: true,
          overrideReason: 'Retire customer override',
        })
      ).data.targets[0].recipe.installArgs,
      '',
    );
    assert.equal(
      (await request('/campaigns/preview', 'POST', { ...input, stage: 'rollout' })).data.valid,
      false,
    );
    const viewer = await request('/users', 'POST', {
      username: 'alpha-viewer',
      name: 'Customer viewer',
      password: 'Viewer test password 2026',
      role: 'viewer',
      tenantIds: [a.id],
    });
    assert.equal(viewer.status, 200);
    assert.equal(viewer.data.passwordHash, undefined);
    await login('alpha-viewer', 'Viewer test password 2026');
    assert.equal((await request('/tenants')).data.length, 1);
    assert.equal((await request('/msp')).data.customers.length, 1);
    assert.ok(
      (await request('/msp')).data.campaigns.every((c) =>
        c.targets.every((t) => t.tenantId === a.id),
      ),
    );
    assert.equal((await request(`/tenants/${b.id}/state`)).status, 404);
    assert.equal((await request(`/tenants/${a.id}/settings`, 'PUT', a.settings)).status, 403);
    assert.equal((await request('/library')).status, 403);
    assert.equal((await request('/users')).status, 403);
    assert.equal((await request('/campaigns', 'POST', input)).status, 403);
    const search = await request('/catalogue?q=chrome&provider=winget');
    assert.equal(search.status, 200);
    assert.ok(search.data.items.some((x) => x.id === 'Google.Chrome'));
    await login('admin', 'Admin test password 2026');
    const queuedPlan = (
      await request('/campaigns/preview', 'POST', { ...input, stage: 'configure' })
    ).data;
    const queued = await request('/campaigns', 'POST', {
      planId: queuedPlan.planId,
      revision: queuedPlan.revision,
      operationKey: randomUUID(),
      targetIds: queuedPlan.targets.filter((t) => !t.skip && !t.errors.length).map((t) => t.id),
    });
    await request(`/campaigns/${queued.data.id}/cancel`, 'POST', {});
    assert.ok(
      store
        .all('job')
        .filter((j) => j.payload.campaignId === queued.data.id)
        .every((j) => j.status === 'cancelled'),
    );
    assert.equal(
      store.events(a.id).filter((e) => e.action === 'settings.updated')[0].actor,
      'admin',
    );
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});

test('WinGet installer selection respects machine scope, inherited metadata and MSI preference', () => {
  const variants = normalizeWinget({
    PackageVersion: '1.2.3',
    InstallerType: 'exe',
    Scope: 'machine',
    InstallerSwitches: { Silent: '/S' },
    Installers: [
      {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/user.exe',
        InstallerSha256: 'A'.repeat(64),
        Scope: 'user',
      },
      {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/app.exe',
        InstallerSha256: 'B'.repeat(64),
      },
      {
        Architecture: 'x64',
        InstallerType: 'wix',
        InstallerUrl: 'https://example.com/app.msi',
        InstallerSha256: 'C'.repeat(64),
      },
    ],
  });
  assert.equal(variants[0].type, 'msi');
  const user = variants.find((v) => v.uri.endsWith('user.exe'));
  assert.equal(user.supported, true);
  assert.equal(compatibility(user, 'system').compatible, false);
  assert.equal(compatibility(user, 'system').code, 'SOURCE_SCOPE_USER');
  assert.equal(variants.find((v) => v.uri.endsWith('app.exe')).installArgs, '/S');
});

test('one failed customer build does not prevent other campaign targets finishing', async () => {
  const runner = async (_root, action, input) => {
    if (action === 'Discover') return { version: '1.2', type: 'msi' };
    if (action === 'Build') {
      if (input.settings.companyName === 'Fail customer')
        throw new Error('Expected customer failure');
      return { packageBytes: 10 };
    }
  };
  const { store, worker } = createApplication({
    now,
    dataDir: seedWinget(tempDir('msp-worker-'), now),
    runner,
    password: 'Testing password 2026',
  });
  try {
    const recipe = store.all('recipe', 'local')[0];
    store.put('campaign', { id: 'c', status: 'active' });
    for (const name of ['Fail customer', 'Working customer'])
      worker.enqueue(
        'discover',
        'local',
        {
          recipeId: recipe.id,
          recipe,
          settings: { companyName: name },
          campaignId: 'c',
          targetId: name,
          stage: 'build',
        },
        'operator',
      );
    for (let i = 0; i < 4; i++) await worker.tick();
    assert.equal(store.all('build').length, 1);
    assert.equal(store.all('job').filter((j) => j.status === 'failed').length, 1);
    assert.equal(store.all('build')[0].settings.companyName, 'Working customer');
  } finally {
    store.close();
  }
});

test('campaign upload-to-ring progression keeps each customer group and waits for approval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const assignments = [];
  const rows = new Map();
  const graph = {
    list: async (tenant, path) => rows.get(tenant.id + ':' + path.split('/').at(-2)) || [],
    credentials: (tenant) => ({ directoryId: tenant.id }),
    request: async () => ({
      publishingState: 'published',
      installExperience: { runAsAccount: 'system' },
      committedContentVersion: '1',
    }),
    validateGroups: async () => {},
    ensureAssignment: async (tenant, appId, body, before, _check, onDispatch, onAcknowledged) => {
      await before();
      const key = tenant.id + ':' + appId;
      const existing = rows.get(key) || [];
      onDispatch(existing);
      assignments.push({ tenantId: tenant.id, groupId: body.target.groupId });
      const receipt = { ...body, id: randomUUID() };
      rows.set(key, [...existing, receipt]);
      onAcknowledged(receipt);
      return receipt;
    },
  };
  const runner = async (_root, action, input) => {
    if (action === 'Build') {
      mkdirSync(input.outputRoot, { recursive: true });
      const packagePath = join(input.outputRoot, 'fixture.intunewin');
      writeFileSync(packagePath, 'fixture');
      return { packageBytes: 7, packagePath };
    }
    return action === 'Discover'
      ? { version: '1.2.3', type: 'msi' }
      : action === 'Publish'
        ? { appId: randomUUID() }
        : null;
  };
  const { store, worker } = createApplication({
    dataDir: seedWinget(tempDir('msp-rings-'), Date.now),
    graph,
    runner,
    password: 'Testing password 2026',
  });
  try {
    const recipe = store.all('recipe', 'local')[0],
      expected = new Map();
    store.put('campaign', { id: 'rollout-campaign', status: 'active' });
    for (const tenantId of ['customer-a', 'customer-b']) {
      store.put('tenant', {
        id: tenantId,
        name: tenantId,
        settings: {},
        directoryId: randomUUID(),
      });
      const r = store.put('recipe', { ...recipe, id: tenantId + ':app', tenantId });
      const groupId = randomUUID();
      expected.set(tenantId, groupId);
      worker.enqueue(
        'discover',
        tenantId,
        {
          recipeId: r.id,
          recipe: r,
          settings: {},
          campaignId: 'rollout-campaign',
          targetId: tenantId,
          stage: 'rollout',
          updatesOnly: true,
          rings: [
            {
              name: 'Pilot',
              delayHours: 0,
              requireApproval: true,
              groupIds: [groupId],
              excludeGroupIds: [],
              intent: 'required',
              deadlineDays: 1,
            },
          ],
        },
        'operator',
      );
    }
    for (let i = 0; i < 6; i++) await worker.tick();
    assert.equal(store.all('publication').length, 2);
    assert.equal(store.all('rollout').length, 2);
    assert.equal(assignments.length, 0);
    for (const r of store.all('rollout'))
      store.put('rollout', {
        ...r,
        rings: r.rings.map((g) => ({ ...g, approvedAt: new Date().toISOString() })),
      });
    await worker.rings();
    assert.equal(assignments.length, 2);
    for (const a of assignments) assert.equal(a.groupId, expected.get(a.tenantId));
    assert.ok(store.all('rollout').every((r) => r.status === 'completed'));
  } finally {
    store.close();
  }
});
