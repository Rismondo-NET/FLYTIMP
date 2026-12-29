import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPerfApplication,
  createPerfStore,
  performanceMeter,
  pinPerformanceClock,
} from './perf-fixture.js';
import { profileRemovalPreview } from '../server/management-removal.js';

test('workspace summaries match full reads without parsing historical packaging snapshots', async (t) => {
  const f = await createPerfApplication(t);
  const compact = await f.startup();
  for (const path of [
    '/msp',
    `/tenants/${f.tenant.id}/state`,
    `/tenants/${f.tenant.id}/attention`,
  ]) {
    assert.equal(compact[path].counters.jobParses, 0, `${path}: full jobs`);
    assert.equal(compact[path].counters.buildParses, 0, `${path}: full builds`);
  }
  // Recompute each response using authoritative full records as an independent oracle.
  f.store.overviews = f.store.all.bind(f.store);
  const full = await f.startup();
  for (const path of Object.keys(compact))
    assert.deepEqual(compact[path].body, full[path].body, path);
});

test('activity polling returns bounded summaries while job details keep full snapshots', async (t) => {
  const f = await createPerfApplication(t);
  const saved = f.store.get('job', 'job-0-0', f.tenant.id);
  f.store.put('job', {
    ...saved,
    result: { ...saved.result, updaterControl: { mode: 'disable', policy: 'profile' } },
  });
  const response = await f.request(`/tenants/${f.tenant.id}/jobs/activity`);
  assert.equal(response.status, 200);
  const job = response.body.jobs.find((j) => j.id === 'job-0-0');
  assert.ok(job);
  assert.equal(job.payload.settings, undefined);
  assert.equal(job.payload.recipe, undefined);
  assert.equal(job.result.sourceManifest, undefined);
  assert.equal(job.payload.recipeId, 'recipe-0');
  assert.equal(job.result.buildId, 'build-0-0');
  assert.equal(job.result.updaterControl?.mode, 'disable');
  assert.equal(job.application, 'Fixture application 0');
  const reads = f.requestCounters(`/tenants/${f.tenant.id}/jobs/activity`).methods;
  assert.equal(reads['get:recipe'] || 0, 0, 'Activity must not decode a recipe for every job');
  assert.equal(reads['all:recipe'], 1);
  const detail = await f.request(`/tenants/${f.tenant.id}/jobs/${job.id}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.body.payload.settings.psadtBranding.logoBase64);
  assert.ok(detail.body.payload.recipe.iconBase64);
  assert.ok(
    response.responseBytes < 20000,
    `Activity response was ${response.responseBytes} bytes`,
  );
});

test('app-set revision options read metadata once and preserve reviewed historical revisions', async (t) => {
  const f = await createPerfApplication(t);
  for (const [libraryId, revision, profileName] of [
    ['library-a', 1, 'Default'],
    ['library-b', 1, 'Default'],
    ['library-a', 2, 'Pilot'],
  ])
    f.worker.mspManagement.snapshot('library', {
      id: libraryId,
      revision,
      recipe: { profileName, iconBase64: 'x'.repeat(200000) },
    });
  const response = await f.request('/library/revision-options');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, [
    { libraryId: 'library-a', revision: 1, profileName: 'Default' },
    { libraryId: 'library-b', revision: 1, profileName: 'Default' },
    { libraryId: 'library-a', revision: 2, profileName: 'Pilot' },
  ]);
  assert.ok(response.responseBytes < 500);
  f.worker.mspManagement.snapshot('library', {
    id: 'library-a',
    revision: 3,
    recipe: { profileName: 'New' },
  });
  assert.equal((await f.request('/library/revision-options')).body.at(-1).revision, 3);
  assert.equal(
    (await f.request('/library/library-a/revisions/1')).body.recipe.iconBase64.length,
    200000,
  );
  const administrator = f.store.all('user').find((u) => u.role === 'admin');
  for (const user of [
    { role: 'viewer', tenantIds: ['*'] },
    { role: 'operator', tenantIds: [f.tenant.id] },
  ]) {
    f.store.put('user', { ...administrator, ...user });
    assert.equal((await f.request('/library/revision-options')).status, 403);
  }
  f.store.put('user', { ...administrator, role: 'operator', tenantIds: ['*'] });
  assert.equal((await f.request('/library/revision-options')).status, 200);
});

test('profile removal reads only its own full builds and uses fresh compact job protection', () => {
  const restore = pinPerformanceClock();
  const f = createPerfStore();
  const meter = performanceMeter(f.store);
  try {
    const result = meter.run(() => profileRemovalPreview(f.store, f.tenant, 'recipe-0'));
    assert.equal(result.counters.jobParses, 0);
    assert.equal(result.counters.buildParses, 2);
    const overviews = f.store.overviews;
    f.store.overviews = f.store.all.bind(f.store);
    assert.deepEqual(profileRemovalPreview(f.store, f.tenant, 'recipe-0'), result.value);
    f.store.overviews = overviews;
    f.store.put('job', {
      id: 'new-work',
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'queued',
      payload: { recipeId: 'recipe-0' },
    });
    const fresh = profileRemovalPreview(f.store, f.tenant, 'recipe-0');
    assert.notEqual(fresh.revision, result.value.revision);
    assert.ok(fresh.blockers.some((b) => b.id === 'new-work'));
    assert.ok(fresh.reasons.some((r) => r.includes('queued or running')));
  } finally {
    meter.restore();
    f.close();
    restore();
  }
});
