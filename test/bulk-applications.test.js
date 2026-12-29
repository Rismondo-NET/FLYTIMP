import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { UpdatePolicies } from '../server/update-policy.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { BulkApplications } from '../server/bulk-applications.js';

async function fixture() {
  const f = await packageRevisionFixture({ now: () => Date.parse('2026-10-08T12:00:00Z') });
  const inheritance = new AssignmentInheritance(f.store, f.worker);
  f.worker.assignmentInheritance = inheritance;
  const updatePolicies = new UpdatePolicies(f.store, {
    worker: f.worker,
    assignmentInheritance: inheritance,
  });
  const retried = [];
  const bulk = new BulkApplications(f.store, {
    updatePolicies,
    worker: f.worker,
    retryJob: async (tenant, user, job) => {
      retried.push(job.id);
      return { id: 'fresh-' + job.id };
    },
  });
  const second = f.store.put('recipe', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    name: 'Second app',
    publisher: 'Vendor',
    profileName: 'Default',
    architecture: 'x64',
  });
  const sub = (id) => f.store.get('subscription', `${f.tenant.id}:${id}`);
  return { ...f, bulk, updatePolicies, second, sub, retried };
}

test('bulk actions apply the same rules per application and report each result', async () => {
  const f = await fixture();
  try {
    const ids = [f.recipe.id, f.second.id];
    const off = await f.bulk.run(f.tenant, { action: 'pause', recipeIds: ids }, 'operator');
    assert.deepEqual(
      off.results.map((r) => r.ok),
      [false, false],
    );
    assert.match(off.results[0].error, /Automatic updates are off/);

    const applied = await f.bulk.run(
      f.tenant,
      { action: 'policy', recipeIds: ids, mode: 'check' },
      'operator',
    );
    assert.equal(applied.changed, 2);
    assert.deepEqual([f.sub(f.recipe.id).enabled, f.sub(f.second.id).autoBuild], [true, false]);
    await assert.rejects(
      f.bulk.run(f.tenant, { action: 'policy', recipeIds: ids, mode: 'current' }, 'operator'),
      /review.*assignments/i,
    );
    await assert.rejects(
      f.bulk.run(f.tenant, { action: 'policy', recipeIds: ids }, 'operator'),
      /Choose the update policy/,
    );

    const paused = await f.bulk.run(f.tenant, { action: 'pause', recipeIds: ids }, 'operator');
    assert.equal(paused.changed, 2);
    assert.equal(f.sub(f.recipe.id).paused, true);
    const again = await f.bulk.run(f.tenant, { action: 'pause', recipeIds: ids }, 'operator');
    assert.deepEqual(
      again.results.map((r) => r.skipped),
      [true, true],
    );
    assert.equal(again.changed, 0);
    assert.equal(
      (await f.bulk.run(f.tenant, { action: 'resume', recipeIds: ids }, 'operator')).changed,
      2,
    );
    assert.equal(f.sub(f.recipe.id).paused, false);

    const checked = await f.bulk.run(f.tenant, { action: 'check', recipeIds: ids }, 'operator');
    assert.equal(checked.changed, 2);
    assert.ok(checked.results.every((r) => r.jobId));

    // Retry takes the newest failed job of each application, and says so when there is nothing to retry.
    f.store.put('job', {
      id: 'old-failure',
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'failed',
      payload: { recipeId: f.recipe.id },
      finishedAt: '2026-09-13T00:00:00Z',
    });
    f.store.put('job', {
      id: 'new-failure',
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'failed',
      payload: { recipeId: f.recipe.id },
      finishedAt: '2026-09-14T00:00:00Z',
    });
    f.store.put('job', {
      id: 'guided',
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'failed',
      payload: { recipeId: f.second.id, guidedId: 'flow' },
      finishedAt: '2026-09-14T00:00:00Z',
    });
    const retry = await f.bulk.run(f.tenant, { action: 'retry', recipeIds: ids }, 'operator');
    assert.deepEqual(f.retried, ['new-failure']);
    assert.equal(
      retry.results[1].skipped,
      true,
      'a guided deployment is continued from its own workflow',
    );

    const unknown = await f.bulk.run(
      f.tenant,
      { action: 'check', recipeIds: [randomUUID()] },
      'operator',
    );
    assert.deepEqual([unknown.results[0].ok, unknown.failed], [false, 1]);
    assert.ok(f.store.events(f.tenant.id).some((e) => e.action === 'applications.bulk'));
  } finally {
    f.store.close();
  }
});

test('bulk Keep up to date applies each reviewed source and rejects changes to its revision', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const preview = await f.updatePolicies.assignmentInheritance.snapshots(f.tenant, f.recipe.id);
  const submit = (sourcesRevision) =>
    f.bulk.run(
      f.tenant,
      {
        action: 'policy',
        mode: 'current',
        recipeIds: [f.recipe.id, f.second.id],
        currentReviews: [
          {
            recipeId: f.recipe.id,
            expectedUpdatedAt: null,
            deploymentScope: 'all',
            sourcesRevision,
          },
        ],
      },
      'operator',
    );
  assert.equal((await submit('0'.repeat(64))).failed, 2);
  const result = await submit(preview.revision);
  assert.equal(result.changed, 1);
  assert.equal(result.failed, 1);
  assert.equal(f.sub(f.recipe.id).inheritanceSources.update, f.publication.id);
  assert.equal(f.sub(f.second.id), null);
  assert.equal(f.graph.writes.length, 0);
});

test('bulk retry skips resolved builds and retains unresolved version failures', async (t) => {
  for (const [name, successVersion, skipped, userContext] of [
    ['same version resolved', '2.0', true],
    ['newer version resolved', '2.1', true],
    ['no success', undefined, false],
    ['older version succeeded', '1.9', false],
    ['resolved failure excluded from preflight', '2.0', true, true],
  ])
    await t.test(name, async () => {
      const f = await fixture();
      try {
        f.store.put('job', {
          id: 'failed-build',
          tenantId: f.tenant.id,
          kind: 'build',
          status: 'failed',
          payload: {
            recipeId: f.recipe.id,
            release: { version: '2.0' },
            // A resolved failure must also be excluded from installation-context preflight.
            ...(userContext ? { recipe: { installContext: 'user' } } : {}),
          },
          finishedAt: '2026-10-06T12:00:00Z',
        });
        if (successVersion)
          f.store.put('job', {
            id: 'successful-build',
            tenantId: f.tenant.id,
            kind: 'build',
            status: 'succeeded',
            payload: { recipeId: f.recipe.id, release: { version: successVersion } },
            finishedAt: '2026-10-07T12:00:00Z',
          });
        const result = await f.bulk.run(
          f.tenant,
          { action: 'retry', recipeIds: [f.recipe.id] },
          'operator',
        );
        assert.equal(result.failed, 0);
        assert.equal(result.changed, skipped ? 0 : 1);
        assert.deepEqual(f.retried, skipped ? [] : ['failed-build']);
        assert.equal(result.results[0].ok, true);
        assert.equal(
          result.results[0].message,
          skipped ? 'Nothing to retry' : 'Retried the last failed build',
        );
        if (skipped) assert.equal(result.results[0].skipped, true);
      } finally {
        f.store.close();
      }
    });
});

test('saved views belong to the operator and customer that saved them', async () => {
  const f = await fixture();
  try {
    const user = { id: 'operator' },
      other = { id: 'colleague' };
    const view = { query: 'chrome', source: 'evergreen', automation: 'update', sort: 'name' };
    const saved = f.bulk.saveView(f.tenant, user, { name: 'Updates waiting', view });
    assert.deepEqual(
      f.bulk.views(f.tenant, user).map((v) => v.name),
      ['Updates waiting'],
    );
    assert.deepEqual(
      f.bulk.views(f.tenant, other),
      [],
      'another operator sees their own views only',
    );
    const renamed = f.bulk.saveView(f.tenant, user, {
      name: 'updates waiting',
      view: { ...view, query: 'firefox' },
    });
    assert.equal(renamed.id, saved.id, 'saving the same name replaces that view');
    assert.equal(f.bulk.views(f.tenant, user).length, 1);
    assert.throws(() => f.bulk.deleteView(f.tenant, other, saved.id), /not found/);
    f.bulk.deleteView(f.tenant, user, saved.id);
    assert.deepEqual(f.bulk.views(f.tenant, user), []);
    assert.throws(() => f.bulk.saveView(f.tenant, user, { name: '', view }), /too small|at least/i);
  } finally {
    f.store.close();
  }
});
