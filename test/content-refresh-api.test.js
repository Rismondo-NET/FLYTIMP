import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { productKey } from '../server/risk-insight.js';

test('mounted refresh routes enforce role, customer, CSRF and optimistic reviews without Intune writes', async (t) => {
  const now = () => Date.parse('2026-10-02T12:00:00Z');
  const f = await packageRevisionFixture({ now });
  const fingerprints = (old) => ({
    schema: 1,
    detection: old ? 'old' : 'current',
    requirement: 'same',
    requirementProperties: 'same',
    commands: 'same',
    updateCommands: 'same',
    payload: 'same',
    cosmetic: 'same',
  });
  const password = 'Content refresh fixture password 2026!';
  const c = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    password,
    now,
    riskOptions: {
      now,
      map: {
        [productKey(f.recipe.publisher, f.recipe.name)]: { label: f.recipe.name, eol: 'fixture' },
      },
    },
    contentRefreshOptions: {
      now,
      measure: async (_root, input) => fingerprints(input.build.id === f.old.id),
    },
    notificationOptions: { now },
    updateHealthOptions: { now },
    updateHealthFixOptions: { now },
    healthGateOptions: { now },
    storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    f.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const request = async (path, method = 'GET', body, useCsrf = true) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        cookie,
        ...(useCsrf ? { 'x-csrf-token': csrf } : {}),
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username) => {
    const response = await request('/login', 'POST', { username, password });
    assert.equal(response.status, 200);
    cookie = response.headers.get('set-cookie').split(';')[0];
    csrf = response.data.csrf;
  };
  const tenantPath = '/tenants/' + f.tenant.id;
  const reviewPath = tenantPath + '/builds/' + f.build.id + '/content-refresh-preview';
  assert.equal((await request(reviewPath)).status, 401);
  await login('admin');
  for (const role of ['operator', 'viewer'])
    assert.equal(
      (
        await request('/users', 'POST', {
          username: role,
          name: role,
          role,
          password,
          tenantIds: [f.tenant.id],
        })
      ).status,
      200,
    );
  const other = c.store.put('tenant', { ...f.tenant, id: randomUUID() });
  await c.contentRefresh.tick();
  await login('viewer');
  const rebuildPath = '/content-refresh/queue-stale-rebuilds';
  const rebuildRequest = {
    rows: [{ publicationId: 'foreign-or-missing', revision: '0'.repeat(64) }],
  };
  assert.equal(
    (
      await request(tenantPath + '/risk/findings/missing/remediation', 'POST', {
        action: 'onboard',
      })
    ).status,
    403,
  );
  assert.equal((await request('/risk/mappings')).status, 403);
  assert.equal((await request(tenantPath + rebuildPath, 'POST', rebuildRequest)).status, 403);
  assert.equal(
    (await request(tenantPath + '/builds/' + f.build.id + '/validation-overrides')).status,
    403,
  );
  assert.equal(
    (await request(tenantPath + '/vm-validation/build-candidates?buildId=' + f.build.id)).status,
    200,
  );
  assert.equal((await request(tenantPath + '/content-refresh')).data.counts.behind, 1);
  assert.equal((await request(tenantPath + '/content-refresh/operations')).status, 200);
  assert.equal((await request(reviewPath)).status, 403);
  assert.equal(
    (
      await request(tenantPath + '/content-refresh/bulk-preview', 'POST', {
        buildIds: [f.build.id],
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(tenantPath + '/update-health/settings', 'PUT', {
        revision: 0,
        expectedDirectoryId: f.tenant.directoryId,
        contentRefresh: 'automatic',
      })
    ).status,
    403,
  );
  await login('operator');
  assert.equal(
    (
      await request(tenantPath + '/risk/findings/missing/remediation', 'POST', {
        action: 'onboard',
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request('/tenants/' + other.id + '/risk/findings/missing/remediation', 'POST', {
        action: 'onboard',
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request(tenantPath + '/risk/findings/missing/remediation', 'POST', {
        action: 'emergency-msp-campaign',
      })
    ).status,
    403,
  );
  assert.equal((await request('/risk/mappings', 'PUT', {})).status, 403);
  const rebuilds = await request(tenantPath + rebuildPath, 'POST', rebuildRequest);
  assert.equal(rebuilds.status, 202);
  assert.equal(rebuilds.data.results[0].status, 'skipped');
  assert.equal(
    (await request('/tenants/' + other.id + rebuildPath, 'POST', rebuildRequest)).status,
    404,
  );
  assert.equal(
    (
      await request(
        '/tenants/' + other.id + '/vm-validation/build-candidates?buildId=' + f.build.id,
      )
    ).status,
    404,
  );
  assert.equal(
    (await request('/tenants/' + other.id + '/builds/' + f.build.id + '/validation-overrides'))
      .status,
    404,
  );
  assert.deepEqual(
    (await request(tenantPath + '/builds/' + f.build.id + '/validation-overrides')).data,
    { overrides: [] },
  );
  assert.equal((await request('/tenants/' + other.id + '/content-refresh')).status, 404);
  const preview = (await request(reviewPath)).data;
  assert.equal(preview.publications.length, 1);
  const decision = {
    fingerprint: preview.fingerprint,
    publicationIds: [f.publication.id],
    requestId: randomUUID(),
  };
  const queuePath = tenantPath + '/builds/' + f.build.id + '/content-refresh';
  assert.equal((await request(queuePath, 'POST', decision, false)).status, 403);
  assert.equal((await request(queuePath, 'POST', { ...decision, automatic: true })).status, 400);
  assert.equal(
    (await request(queuePath, 'POST', { ...decision, fingerprint: 'a'.repeat(64) })).status,
    409,
  );
  const accepted = await request(queuePath, 'POST', decision);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.data.automatic, false);
  assert.equal((await request(queuePath, 'POST', decision)).data.id, accepted.data.id);
  const cancel =
    tenantPath + '/content-refresh/operations/' + encodeURIComponent(accepted.data.id) + '/cancel';
  assert.equal((await request(cancel, 'POST', { revision: 0 })).status, 409);
  await login('viewer');
  assert.equal((await request(cancel, 'POST', { revision: accepted.data.revision })).status, 403);
  await login('operator');
  assert.equal(
    (await request(cancel, 'POST', { revision: accepted.data.revision })).data.status,
    'cancelled',
  );
  assert.equal(c.store.all('job', f.tenant.id).length, 0);
  assert.equal(f.graph.writes.length, 0);

  const rebuild = await request(
    tenantPath + '/recipes/' + f.recipe.id + '/rebuild-preview?version=' + f.publication.version,
  );
  c.store.remove('build', f.build.id);
  const queued = await request(tenantPath + rebuildPath, 'POST', {
    rows: [{ publicationId: f.publication.id, revision: rebuild.data.revision }],
  });
  assert.equal(queued.data.results[0].status, 'queued', JSON.stringify(queued.data));
  assert.equal(c.store.get('job', queued.data.results[0].jobId, f.tenant.id).kind, 'build');

  c.store.put('riskConfig', { id: 'global', enabled: true, intervalHours: 24 });
  c.store.put('riskFeed', {
    id: 'eol:fixture',
    schemaVersion: 2,
    fetchedAt: new Date(now()).toISOString(),
    cycles: [{ cycle: '1', eol: true }],
  });
  c.store.put('release', { ...f.release, version: '2.0.0' });
  const finding = (await request(tenantPath + '/risk')).data.findings.find((row) => row.severity);
  const riskPath = tenantPath + '/risk/findings/' + finding.id + '/remediation';
  const report = await request(riskPath, 'POST', { action: 'update-now' });
  assert.equal(report.data.preview.version, '2.0.0');
  assert.equal(
    (await request(riskPath, 'POST', { action: 'update-now', revision: '0'.repeat(64) })).status,
    409,
  );
  assert.equal(
    (
      await request(riskPath, 'POST', {
        action: 'update-now',
        publication: {
          buildId: 'foreign-build',
          updatesOnly: true,
          confirm: true,
        },
      })
    ).status,
    404,
  );
  // Publishing an exact build from the finding queues the normal publication job.
  c.store.put('build', {
    ...f.build,
    id: 'risk-build',
    recipeId: f.recipe.id,
    release: { ...f.build.release, version: '2.0.0' },
  });
  const riskPublish = await request(riskPath, 'POST', {
    action: 'update-now',
    publication: { buildId: 'risk-build', updatesOnly: true, allowDuplicate: true, confirm: true },
  });
  assert.equal(riskPublish.status, 202, JSON.stringify(riskPublish.data));
  assert.equal(riskPublish.data.kind, 'publish');
  assert.equal(riskPublish.data.payload.buildId, 'risk-build');
  assert.equal(riskPublish.data.payload.updatesOnly, true);
  assert.equal(riskPublish.data.payload.allowDuplicate, true);
  c.store.remove('job', riskPublish.data.id, f.tenant.id);
  c.store.remove('build', 'risk-build');
  const riskJob = await request(riskPath, 'POST', {
    action: 'update-now',
    revision: report.data.preview.revision,
  });
  assert.equal(riskJob.status, 202);
  assert.equal(riskJob.data.payload.release.version, '2.0.0');
  assert.equal(f.graph.writes.length, 0);
});
