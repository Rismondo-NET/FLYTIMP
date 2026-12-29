import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeUpdateState } from '../server/platform-updates.js';
import { automationOpenApi } from '../server/automation-openapi.js';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';

const start = Date.parse('2026-03-02T10:00:00Z'),
  digest = 'c'.repeat(64),
  password = 'Isolated operator fixture 2026';
const release = {
  id: 1,
  tag_name: 'v99.0.0',
  draft: false,
  prerelease: false,
  body: 'Notes',
  published_at: '2026-03-01T08:00:00Z',
  assets: [
    {
      id: 2,
      name: 'FLYTIMP-99.0.0.zip',
      state: 'uploaded',
      size: 123,
      digest: 'sha256:' + digest,
    },
  ],
};

async function fixture(t) {
  const clock = { time: start },
    f = await profileFixture(undefined, 0, '127.0.0.1', () => clock.time);
  t.after(f.close);
  const updates = f.platformUpdates,
    launched = [];
  const root = tempDir('flytimp-automation-platform-');
  writeFileSync(join(root, 'release-manifest.json'), JSON.stringify({ version: updates.version }));
  updates.root = root;
  Object.assign(updates.options, {
    supported: true,
    token: '',
    fetcher: async () => ({ ok: true, text: async () => JSON.stringify([release]) }),
    launch: async (mode) => launched.push(mode),
    probe: async () => ({ running: false }),
  });
  const create = async (actions, extra = {}) =>
    f.api('/automation-identities', 'POST', {
      name: 'Release agent',
      actions,
      expiresAt: new Date(clock.time + 86400000).toISOString(),
      ...extra,
    });
  const client = async (actions, extra) => {
    const creation = await create(actions, extra);
    assert.equal(creation.status, 201, JSON.stringify(creation.data));
    const { token, identity } = creation.data;
    const request = async (path, method = 'GET', body, bearer = token) => {
      const response = await fetch(f.base + '/api/automation/v1' + path, {
        method,
        headers: {
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, data: await response.json() };
    };
    return { token, identity, request, actor: 'automation:' + identity.id };
  };
  const setPhase = (phase) => {
    const record = updates.record();
    writeUpdateState(join(updates.folder, record.operationId, 'state.json'), {
      ...record,
      phase,
      updatedAt: new Date(clock.time).toISOString(),
    });
  };
  return { ...f, clock, updates, launched, create, client, setPhase };
}
const platform = ['platform:read', 'platform-updates:write'];
const writes = [
  ['/platform-updates/check', {}],
  ['/platform-updates/prepare', { key: 'a'.repeat(64) }],
  ['/platform-updates/install', { operationId: 'x', version: '99.0.0' }],
  ['/platform-updates/recover', { operationId: 'x', version: '99.0.0', confirm: true }],
];

test('platform actions need no customer scope and customer actions keep requiring it', async (t) => {
  const f = await fixture(t);
  for (const extra of [{}, { tenantIds: [] }]) {
    const created = await f.create(platform, extra);
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.deepEqual(created.data.identity.customers, []);
  }
  for (const actions of [['jobs:read'], ['platform:read', 'jobs:read']])
    for (const extra of [{}, { tenantIds: [] }]) {
      const refused = await f.create(actions, extra);
      assert.equal(refused.status, 400);
      assert.match(refused.data.error, /at least one customer/);
    }
  // A customer selection on a platform-only credential is dropped, so it lists no customers.
  for (const extra of [
    { tenantIds: ['*'] },
    { tenantIds: ['local'] },
    { tenantIds: ['missing'] },
  ]) {
    const scoped = await f.client(['platform:read'], extra);
    assert.deepEqual(scoped.identity.customers, []);
    assert.deepEqual((await scoped.request('/customers')).data.items, []);
  }
  assert.equal((await f.create(['platform:write'])).status, 400);
  const mixed = await f.create(['platform:read', 'jobs:read'], { tenantIds: ['local'] });
  assert.equal(mixed.status, 201);
  const listed = await f.api('/automation-identities');
  for (const action of platform) assert.ok(listed.data.actions.includes(action));
});

test('only an administrator can issue or replace a credential with platform actions', async (t) => {
  const f = await fixture(t),
    existing = await f.client(platform);
  for (const role of ['operator', 'viewer'])
    assert.equal(
      (
        await f.api('/users', 'POST', {
          username: role + '1',
          name: role,
          role,
          tenantIds: ['*'],
          password,
        })
      ).status,
      200,
    );
  for (const role of ['operator', 'viewer']) {
    await f.login(role + '1', password);
    assert.equal((await f.create(platform)).status, 403);
    assert.equal(
      (await f.api('/automation-identities/' + existing.identity.id, 'DELETE')).status,
      403,
    );
  }
  assert.equal(f.store.all('automationIdentity').length, 1);
});

test('platform routes refuse missing scopes and missing, expired or revoked credentials', async (t) => {
  const f = await fixture(t),
    full = await f.client(platform),
    reader = await f.client(['platform:read']),
    writer = await f.client(['platform-updates:write']),
    customer = await f.client(['jobs:read', 'profiles:read'], { tenantIds: ['local'] });
  const all = [['/platform-updates'], ...writes];
  for (const [path, body] of all) {
    const method = body ? 'POST' : 'GET';
    assert.equal((await full.request(path, method, body, '')).status, 401, path);
    assert.equal((await full.request(path, method, body, 'pfa_wrong')).status, 401, path);
    assert.equal((await customer.request(path, method, body)).status, 403, path);
  }
  for (const [path, body] of writes)
    assert.equal((await reader.request(path, 'POST', body)).status, 403, path);
  assert.equal((await writer.request('/platform-updates')).status, 403);
  assert.equal((await reader.request('/platform-updates')).status, 200);
  assert.equal((await full.request('/customers/local/profiles')).status, 403);
  assert.equal((await full.request('/customers/local/package-jobs')).status, 403);
  // jobs:read covers only the credential's own automation jobs.
  assert.equal((await customer.request('/customers/local/package-jobs')).status, 403);
  assert.deepEqual((await full.request('/customers')).data.items, []);
  assert.equal(f.launched.length, 0);
  assert.equal(f.store.get('platformUpdateCheck', 'current'), null);

  // Neither side's authentication reaches the other's routes.
  assert.equal((await f.api('/automation/v1/platform-updates')).status, 401);
  const browser = await fetch(f.base + '/api/platform-updates', {
    headers: { Authorization: 'Bearer ' + full.token },
  });
  assert.equal(browser.status, 401);

  assert.equal((await f.api('/automation-identities/' + reader.identity.id, 'DELETE')).status, 200);
  assert.equal((await reader.request('/platform-updates')).status, 401);
  f.clock.time += 2 * 86400000;
  for (const [path, body] of all)
    assert.equal((await full.request(path, body ? 'POST' : 'GET', body)).status, 401, path);
});

test('a credential checks, prepares and installs a release under the console safety rules', async (t) => {
  const f = await fixture(t),
    agent = await f.client(platform);
  const initial = await agent.request('/platform-updates');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.version, f.updates.version);
  assert.equal(initial.data.operation, null);
  assert.deepEqual(initial.data.blockers, []);

  assert.equal(
    (await agent.request('/platform-updates/prepare', 'POST', { key: 'a'.repeat(64) })).status,
    409,
  );
  const checked = await agent.request('/platform-updates/check', 'POST', {});
  assert.equal(checked.status, 200, JSON.stringify(checked.data));
  const candidate = checked.data.check.candidate;
  assert.deepEqual(
    [candidate.version, candidate.publishedAt, candidate.sha256, candidate.bytes],
    ['99.0.0', release.published_at, digest, 123],
  );
  assert.equal((await agent.request('/platform-updates/prepare', 'POST', {})).status, 400);

  const prepared = await agent.request('/platform-updates/prepare', 'POST', { key: candidate.key });
  assert.equal(prepared.status, 202, JSON.stringify(prepared.data));
  const operationId = prepared.data.operation.operationId,
    body = { operationId, version: '99.0.0' };
  assert.equal(prepared.data.operation.phase, 'preparing');
  assert.equal(prepared.data.operation.step, 'download');
  assert.equal((await agent.request('/platform-updates/install', 'POST', body)).status, 409);
  f.setPhase('prepared');
  assert.equal(
    (await agent.request('/platform-updates/install', 'POST', { ...body, version: '98.0.0' }))
      .status,
    409,
  );
  f.store.put('job', { id: 'busy', tenantId: 'local', kind: 'build', status: 'queued' });
  const blocked = await agent.request('/platform-updates/install', 'POST', body);
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /Wait for package/);
  assert.match((await agent.request('/platform-updates')).data.blockers.join(), /Wait for package/);
  f.worker.busy = true;
  f.worker.queueActivity = {
    activityId: 'package-worker',
    startedAt: new Date(f.clock.time).toISOString(),
    jobId: 'job-running',
    jobLabel: 'Build · Customer\nApp\u2028 1.0. Wait for this work to finish. · Contoso',
  };
  f.store.remove('job', 'busy');
  // A credential without customer scope never sees which customer application is building.
  const named = await agent.request('/platform-updates/install', 'POST', body);
  assert.equal(named.status, 409);
  assert.doesNotMatch(named.data.error, /Customer|Contoso/);
  assert.match(named.data.error, /In progress · Package job\./);
  const running = (await agent.request('/platform-updates')).data;
  assert.doesNotMatch(JSON.stringify(running), /Customer|Contoso|job-running/);
  delete f.worker.queueActivity;
  const working = await agent.request('/platform-updates/install', 'POST', body);
  assert.equal(working.status, 409);
  assert.match(working.data.error, /In progress/);
  f.worker.busy = false;
  assert.deepEqual(f.launched, ['prepare']);

  const installed = await agent.request('/platform-updates/install', 'POST', body);
  assert.equal(installed.status, 202, JSON.stringify(installed.data));
  assert.equal(installed.data.operation.phase, 'installing');
  assert.deepEqual(f.launched, ['prepare', 'install']);

  assert.equal(f.store.get('platformUpdate', 'current').actor, agent.actor);
  const events = f.store.events('').filter((e) => e.action.startsWith('platform.update.'));
  assert.deepEqual(events.map((e) => e.action).reverse(), [
    'platform.update.checked',
    'platform.update.preparing',
    'platform.update.installing',
  ]);
  assert.ok(events.every((e) => e.actor === agent.actor));
  assert.ok(!JSON.stringify(f.store.events('')).includes(agent.token));
  assert.equal(installed.data.jobs.find((j) => j.operationId === operationId).version, '99.0.0');
});

test('automation recovery passes the update lock that refuses every other change', async (t) => {
  const f = await fixture(t),
    agent = await f.client(platform),
    reader = await f.client(['platform:read']),
    customer = await f.client(['jobs:read', 'profiles:read'], { tenantIds: ['local'] });
  const candidate = (await agent.request('/platform-updates/check', 'POST', {})).data.check
    .candidate;
  const prepared = await agent.request('/platform-updates/prepare', 'POST', { key: candidate.key });
  const body = { operationId: prepared.data.operation.operationId, version: '99.0.0' };
  f.setPhase('prepared');
  assert.equal((await agent.request('/platform-updates/install', 'POST', body)).status, 202);
  assert.equal(f.updates.locked, true);
  const locked = await agent.request('/platform-updates/check', 'POST', {});
  assert.equal(locked.status, 409);
  assert.match(locked.data.error, /platform is updating/);

  f.clock.time += 120000;
  const stopped = await agent.request('/platform-updates');
  assert.equal(stopped.data.operation.taskState, 'stopped');
  assert.equal(stopped.data.operation.recoveryAvailable, true);
  assert.equal(stopped.data.operation.monitoringAvailable, undefined);
  assert.equal(stopped.data.operation.backup, undefined);
  assert.ok(stopped.data.operation.failure.message);
  assert.equal(
    (await agent.request('/platform-updates/recover', 'POST', { ...body, confirm: true }, ''))
      .status,
    401,
  );
  assert.equal(
    (await agent.request('/platform-updates/recover', 'POST', { ...body, confirm: false })).status,
    409,
  );
  // The lock bypass still authorizes the credential: only platform-updates:write recovers.
  for (const other of [reader, customer])
    assert.equal(
      (await other.request('/platform-updates/recover', 'POST', { ...body, confirm: true })).status,
      403,
    );
  const recovering = await agent.request('/platform-updates/recover', 'POST', {
    ...body,
    confirm: true,
  });
  assert.equal(recovering.status, 202, JSON.stringify(recovering.data));
  assert.equal(recovering.data.operation.recovering, true);
  assert.equal(f.launched.at(-1), 'recover');
  const audit = f.store.events('').find((e) => e.action === 'platform.update.recovery.requested');
  assert.equal(audit.actor, agent.actor);
});

test('package jobs are listed per customer with filters, pages and progress fields only', async (t) => {
  const f = await fixture(t),
    reader = await f.client(['package-jobs:read'], { tenantIds: ['local'] });
  const recipe = f.store.all('recipe', 'local')[0];
  for (const [id, kind, status] of [
    ['job-1', 'build', 'failed'],
    ['job-2', 'publish', 'succeeded'],
    ['job-3', 'build', 'succeeded'],
  ])
    f.store.put('job', {
      id,
      tenantId: 'local',
      kind,
      status,
      createdAt: new Date(start).toISOString(),
      error: status === 'failed' ? 'Failed in ' + join(f.dataDir, 'builds') : undefined,
      payload: { recipeId: recipe.id, recipe: { installArgs: '/private-value' } },
      result: { packagePath: join(f.dataDir, 'private.intunewin') },
    });
  const list = async (query = '') =>
    (await reader.request('/customers/local/package-jobs' + query)).data;
  const all = await list();
  assert.deepEqual(
    all.items.map((j) => j.id),
    ['job-3', 'job-2', 'job-1'],
  );
  assert.equal(all.items[0].application, recipe.name);
  assert.ok(!JSON.stringify(all).includes('private'));
  assert.ok(!JSON.stringify(all).includes(JSON.stringify(f.dataDir).slice(1, -1)));
  assert.deepEqual(
    (await list('?kind=build&status=succeeded')).items.map((j) => j.id),
    ['job-3'],
  );
  const first = await list('?kind=build&limit=1');
  assert.equal(first.nextCursor, 'job-3');
  const second = await list('?kind=build&limit=1&after=job-3');
  assert.deepEqual([second.items.map((j) => j.id), second.nextCursor], [['job-1'], null]);
  assert.equal((await reader.request('/customers/local/package-jobs?after=gone')).status, 400);
  const one = await reader.request('/customers/local/package-jobs/job-1');
  assert.equal(one.status, 200);
  assert.equal(one.data.status, 'failed');
  assert.equal((await reader.request('/customers/local/package-jobs/none')).status, 404);
  assert.equal((await reader.request('/customers/other/package-jobs')).status, 404);
});

test('the contract names the action of every platform and package job route', () => {
  const actions = Object.fromEntries(
    Object.entries(automationOpenApi.paths)
      .filter(([path]) => /platform-updates|package-jobs/.test(path))
      .map(([path, item]) => [path, Object.values(item)[0]['x-required-action']]),
  );
  assert.deepEqual(actions, {
    '/platform-updates': 'platform:read',
    '/platform-updates/check': 'platform-updates:write',
    '/platform-updates/prepare': 'platform-updates:write',
    '/platform-updates/install': 'platform-updates:write',
    '/platform-updates/recover': 'platform-updates:write',
    '/customers/{tenantId}/package-jobs': 'package-jobs:read',
    '/customers/{tenantId}/package-jobs/{id}': 'package-jobs:read',
  });
});
