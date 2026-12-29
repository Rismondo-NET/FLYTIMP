import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

const at = Date.parse('2026-10-23T12:00:00Z');
const message =
  'The source lists version 1.142.0, but its installer reports 1.141.2 (file name setup-1.141.2.exe). FLYTIMP did not publish it. This clears when the source lists a matching installer.';

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const graph = new FakeDeploymentGraph();
  const ctx = createApplication({
    dataDir: tempDir('installer-version-assignment-'),
    graph,
    password: 'Installer assignment fixture password',
  });
  const { store } = ctx;
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    ...store.get('tenant', 'local'),
    directoryId: randomUUID(),
  });
  const recipe = store.all('recipe', tenant.id)[0];
  const remote = graph.add(tenant.id);
  const evidence = {
    declared: '1.142.0',
    embedded: { FileVersion: '1.141.2', ProductVersion: '1.141.2' },
    fileName: 'setup-1.141.2.exe',
    verdict: 'mismatch',
    checkedAt: new Date(at).toISOString(),
  };
  const build = store.put('build', {
    id: 'blocked-build',
    tenantId: tenant.id,
    recipeId: recipe.id,
    installerVersionEvidence: evidence,
  });
  const publication = store.put('publication', {
    id: 'published',
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildId: build.id,
    appId: remote.id,
    updatesOnly: true,
  });
  const server = ctx.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  let cookie = '',
    csrf = '';
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const login = await api('/login', {
    username: 'admin',
    password: 'Installer assignment fixture password',
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = login.body.csrf;
  const assignment = { target: 'groups', groupIds: [randomUUID()], intent: 'required' };
  return { ...ctx, graph, tenant, build, publication, api, assignment };
}

for (const page of ['Applications', 'Deployments'])
  test(`${page} assignment API rejects a published mismatch before queueing or Graph writes`, async (t) => {
    const f = await fixture(t);
    const path =
      page === 'Applications'
        ? `/tenants/local/publications/${f.publication.id}/assignments`
        : `/tenants/local/deployments/${f.publication.appId}/assignments`;
    const response = await f.api(path, f.assignment);
    assert.equal(response.status, 409);
    assert.equal(response.body.error, message);
    assert.equal(f.store.all('job').filter((j) => j.kind === 'assign').length, 0);
    assert.equal(f.graph.writes.length, 0);
  });

test('a queued legacy Deployments assignment rechecks the publication by app before writing', async (t) => {
  const f = await fixture(t);
  const job = f.worker.enqueue(
    'assign',
    f.tenant.id,
    {
      recipeId: f.publication.recipeId,
      externalApp: {
        tenantId: f.tenant.id,
        appId: f.publication.appId,
        recipeId: f.publication.recipeId,
        updatesOnly: true,
      },
      assignment: f.assignment,
    },
    'operator',
  );
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'failed');
  assert.equal(f.store.get('job', job.id).error, message);
  assert.equal(f.graph.writes.length, 0);
});

test('Deployments rejects linked content whose replacement build was backfilled as mismatch', async (t) => {
  const f = await fixture(t);
  f.store.remove('publication', f.publication.id);
  f.store.put('deploymentLink', { ...f.publication, observedContext: { value: 'system' } });
  const response = await f.api(
    `/tenants/local/deployments/${f.publication.appId}/assignments`,
    f.assignment,
  );
  assert.equal(response.status, 409);
  assert.equal(response.body.error, message);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'assign').length, 0);
  await assert.rejects(
    () =>
      f.worker.deployment.assign(
        f.tenant,
        { tenantId: f.tenant.id, appId: f.publication.appId, recipeId: f.publication.recipeId },
        f.assignment,
        new Date(at).toISOString(),
      ),
    { code: 'INSTALLER_VERSION_MISMATCH', message },
  );
  assert.equal(f.graph.writes.length, 0);
});

test('the Graph write guard sees mismatch evidence added after assignment validation', async (t) => {
  const f = await fixture(t);
  f.store.put('build', {
    ...f.build,
    installerVersionEvidence: { ...f.build.installerVersionEvidence, verdict: 'ok' },
  });
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const response = await request(...args);
    if (args[1].endsWith('/assignments') && (args[2] || 'GET') === 'GET')
      f.store.put('build', f.build);
    return response;
  };
  await assert.rejects(
    () =>
      f.worker.deployment.assign(
        f.tenant,
        { tenantId: f.tenant.id, appId: f.publication.appId, recipeId: f.publication.recipeId },
        f.assignment,
        new Date(at).toISOString(),
      ),
    { code: 'INSTALLER_VERSION_MISMATCH', message },
  );
  assert.equal(f.graph.writes.length, 0);
});

test('Deployments resolution ignores a foreign customer publication for the same app ID', async (t) => {
  const f = await fixture(t);
  f.store.remove('publication', f.publication.id);
  f.store.put('publication', { ...f.publication, id: 'foreign', tenantId: 'other' });
  const response = await f.api(
    `/tenants/local/deployments/${f.publication.appId}/assignments`,
    f.assignment,
  );
  assert.equal(response.status, 202);
  assert.equal(response.body.payload.externalApp.buildId, undefined);
  await f.worker.run(response.body);
  assert.equal(f.store.get('job', response.body.id).status, 'succeeded');
  assert.equal(f.graph.writes.length, 1);
});
