import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { createApplication } from '../server/index.js';
import { protectionIndex } from '../server/protection-index.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { ContentRefreshPolicy } from '../server/content-refresh-policy.js';

const fingerprints = (old) => ({
  schema: 1,
  detection: old ? 'old' : 'fresh',
  requirement: 'same',
  requirementProperties: 'same',
  commands: 'same',
  updateCommands: 'same',
  payload: 'same',
  payloadExceptDetection: 'same',
  cosmetic: 'same',
});
async function fixture(measure = null) {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: measure || (async (_root, input) => fingerprints(input.build.id === f.old.id)),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  const policy = new ContentRefreshPolicy(f.store, f.worker, model, refresh);
  Object.assign(f.worker, {
    contentRefresh: model,
    contentRefreshRevisions: refresh,
    contentRefreshPolicy: policy,
  });
  return {
    ...f,
    model,
    refresh,
    policy,
    now,
    advanceClock: (ms) => {
      clock += ms;
    },
  };
}
test('directory change rebinds legacy publication assessments to the current directory', async (t) => {
  const f = await fixture(null);
  try {
    await f.model.tick();
    assert.equal(f.model.rows(f.tenant).length, 1);
    const old = f.store.get('contentAssessment', f.publication.id);
    const changed = f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
    for (let i = 0; i < 4; i++) {
      f.advanceClock(300001);
      await f.model.tick();
    }
    const saved = f.store.get('contentAssessment', f.publication.id);
    assert.equal(saved.directoryId, changed.directoryId);
    assert.notEqual(saved.assessmentKey, old.assessmentKey);
    assert.equal(f.model.rows(changed).length, 1);
    t.diagnostic(
      JSON.stringify({
        elapsedPasses: 4,
        legacyPublicationStillInAssessmentScope: !f.publication.directoryId,
        assessmentUpdatedToCurrentDirectory: saved.directoryId === changed.directoryId,
        currentDirectoryRows: f.model.rows(changed).length,
      }),
    );
  } finally {
    f.store.close();
  }
});

test('directory changes refuse queued or partial refreshes and building plans until cancelled', async (t) => {
  const f = await fixture();
  const password = 'Directory refresh fixture password 2026!';
  const c = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    password,
    now: f.now,
    contentRefreshOptions: {
      now: f.now,
      measure: async (_root, input) => fingerprints(input.build.id === f.old.id),
    },
    notificationOptions: { now: f.now },
    updateHealthOptions: { now: f.now },
    updateHealthFixOptions: { now: f.now },
    healthGateOptions: { now: f.now },
    storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    f.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await login.json()).csrf;
  const preview = await c.contentRefreshRevisions.preview(f.tenant, f.build.id);
  let operation = await c.contentRefreshRevisions.queue(
    f.tenant,
    f.build.id,
    {
      fingerprint: preview.fingerprint,
      publicationIds: [f.publication.id],
      requestId: randomUUID(),
    },
    'operator',
  );
  assert.equal(f.store.all('job').length, 0);
  const directoryId = randomUUID();
  const input = {
    name: f.tenant.name,
    directoryId,
    clientId: randomUUID(),
    authType: 'certificate',
    certificateThumbprint: 'A'.repeat(40),
    expectedDirectoryId: f.tenant.directoryId,
    confirmDirectoryId: directoryId,
  };
  const change = async () => {
    const response = await fetch(base + '/tenants/' + f.tenant.id, {
      method: 'PUT',
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return { status: response.status, data: await response.json() };
  };
  for (const status of ['queued', 'running', 'partial']) {
    operation = f.store.put('contentRefreshOperation', { ...operation, status });
    const refused = await change();
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /content refreshes/);
    assert.equal(f.store.get('tenant', f.tenant.id).directoryId, f.tenant.directoryId);
    assert.equal(c.contentRefreshRevisions.view(f.tenant).length, 1);
  }
  assert.ok(
    protectionIndex(f.store)
      .reasons(f.tenant.id, { recipeId: f.recipe.id, buildId: f.build.id })
      .includes('Unfinished published content refresh'),
  );
  c.contentRefreshRevisions.cancel(
    f.tenant,
    operation.id,
    { revision: operation.revision },
    'operator',
  );
  const plan = f.store.put('contentRefreshPlan', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    status: 'building',
  });
  assert.equal((await change()).status, 409);
  f.store.put('contentRefreshPlan', { ...plan, status: 'cancelled' });
  f.store.put('contentRefreshOperation', {
    ...operation,
    id: 'other-customer-operation',
    tenantId: 'other',
    status: 'queued',
  });
  assert.equal((await change()).status, 200);
  assert.equal(f.store.get('tenant', f.tenant.id).directoryId, directoryId);
  assert.equal(f.graph.writes.length, 0);
});
