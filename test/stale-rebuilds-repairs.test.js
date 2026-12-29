import test from 'node:test';
import assert from 'node:assert/strict';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshPolicy } from '../server/content-refresh-policy.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { Inventory } from '../server/inventory.js';
import { facts } from './stale-rebuilds-fixture.js';
import { liveFixFixture } from './update-health-fixes-safety-fixture.js';

/** A failure report arrives after the scheduled check queued a rebuild of the same application. */
async function fixture(t, lag) {
  const f = await liveFixFixture(t);
  f.store.remove('build', f.build.id);
  f.store.remove('updateHealthIssue', f.issue.id);
  const model = new ContentRefresh(f.store, f.worker, {
    now: f.now,
    measure: async (_root, input) => ({
      ...facts('current'),
      ...(input.mode === 'measure' && input.build.id === f.old.id ? { [lag]: 'previous' } : {}),
    }),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  Object.assign(f.worker, {
    contentRefresh: model,
    contentRefreshRevisions: refresh,
    contentRefreshPolicy: new ContentRefreshPolicy(f.store, f.worker, model, refresh),
    inventory: new Inventory(f.store, f.graph, f.worker.deployment),
  });
  f.health.contentRefresh = model;
  const { id, tenantId, recipeId, checkedAt, discoveryKey, ...found } = f.release;
  f.worker.runner = async (root, action, input) =>
    action === 'Discover' ? { ...found } : f.runner(root, action, input);
  const run = async () => {
    for (const job of f.store.all('job').filter((row) => row.status === 'queued'))
      await f.worker.run(job);
  };
  await model.tick();
  f.worker.schedule();
  await run();
  const [job] = f.store.all('job').filter((row) => row.kind === 'build');
  assert.deepEqual([job.status, job.payload.staleRebuild], ['queued', true]);
  const report = (patch) => f.store.put('updateHealthIssue', { ...f.issue, ...patch });
  const fixes = () => f.store.all('updateHealthFix');
  return { ...f, model, run, report, fixes, service: f.fixes };
}

test('an automatic repair waits for the rebuild and then publishes its package', async (t) => {
  const f = await fixture(t, 'requirement');
  f.report({ class: 'detection' });
  await f.service.tick();
  assert.deepEqual(f.fixes(), [], 'the next pass decides again');
  await f.run();
  f.advance(300001);
  await f.model.tick();
  await f.service.tick();
  const [fix, ...more] = f.fixes();
  assert.deepEqual(more, []);
  assert.equal(fix.autoApproved, true);
  assert.deepEqual(fix.plan.steps, ['publish']);
});

test('a repair that needs approval can be approved after the rebuild', async (t) => {
  const f = await fixture(t, 'detection');
  const issue = f.report({ class: 'installer' });
  await f.service.tick();
  assert.deepEqual(f.fixes(), []);
  await f.run();
  f.advance(300001);
  await f.model.tick();
  await f.service.tick();
  const [fix] = f.fixes();
  assert.equal(fix.status, 'proposed');
  f.service.approve(f.tenant, fix.id, 'operator', {
    expectedDirectoryId: f.tenant.directoryId,
    expectedFingerprint: issue.fingerprint,
    expectedRevision: fix.revision,
  });
  assert.equal(f.fixes()[0].status, 'approved');
});

test('a person can still ask for a proposal while the rebuild waits', async (t) => {
  const f = await fixture(t, 'requirement');
  const issue = f.report({ class: 'installer' });
  const fix = f.service.propose(f.tenant, issue.id, 'operator');
  assert.equal(fix.status, 'proposed');
});

test('removed files of the published package do not cause a repair', async (t) => {
  const f = await liveFixFixture(t);
  const current = f.store.get('build', f.build.id);
  f.store.put('publication', { ...f.publication, buildId: current.id });
  f.store.put('build', { ...current, artifactsDeletedAt: new Date(f.now()).toISOString() });
  assert.equal(f.fixes.eligibility(f.tenant, f.issue).reason, 'package-current');
});
