import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { profileRemovalPreview, removeProfile } from '../server/management-removal.js';
import { protectionIndex } from '../server/protection-index.js';
import { describePolicy } from '../server/update-policy.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';

const instant = Date.parse('2026-10-02T12:00:00Z');
function fixture(t) {
  // Store timestamps, audits and the service all use this one clock.
  t.mock.timers.enable({ apis: ['Date'], now: instant });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = () => Date.now(),
    tenant = store.put('tenant', { id: 'customer', directoryId: 'directory' }),
    recipe = (id) => store.put('recipe', { id, tenantId: tenant.id, name: id, evergreenName: id }),
    source = recipe('draw.io'),
    build = store.put('build', {
      id: 'build',
      tenantId: tenant.id,
      recipeId: source.id,
      release: { version: '1' },
    }),
    publication = (id, recipeId, extra = {}) =>
      store.put('publication', {
        id,
        tenantId: tenant.id,
        recipeId,
        appId: id + '-app',
        version: '1',
        ...extra,
      }),
    install = publication('install', source.id, { buildId: build.id }),
    update = publication('update', source.id, { buildId: build.id, updatesOnly: true }),
    subscription = (recipeId, extra = {}) =>
      store.put('subscription', {
        id: tenant.id + ':' + recipeId,
        tenantId: tenant.id,
        recipeId,
        enabled: true,
        autoBuild: true,
        autoPublish: true,
        assignmentMode: 'inherit',
        inheritFromPublicationId: install.id,
        inheritancePolicyId: recipeId + '-policy',
        inheritanceDirectoryId: tenant.directoryId,
        inheritanceBehavior: 'updateOnly',
        retirePreviousAssignments: true,
        supersedePrevious: true,
        inheritanceTiming: 'shift',
        ...extra,
      }),
    preview = () => profileRemovalPreview(store, tenant, source.id, { now }),
    remove = (input = { revision: preview().revision }) =>
      removeProfile(store, tenant, source.id, input, 'operator', { now });
  return {
    store,
    tenant,
    source,
    build,
    install,
    update,
    recipe,
    publication,
    subscription,
    now,
    preview,
    remove,
  };
}

test('own Update inheritance from Install and profile policies cannot block platform removal', (t) => {
  const f = fixture(t),
    own = f.subscription(f.source.id);
  f.store.put('profileRetention', {
    id: 'retention',
    tenantId: f.tenant.id,
    recipeId: f.source.id,
    enabled: true,
    protectedVersions: ['1'],
  });
  f.store.put('profileDependencies', {
    id: 'dependency',
    tenantId: f.tenant.id,
    recipeId: f.source.id,
    directoryId: f.tenant.directoryId,
    enabled: true,
    dependencies: [{ appId: f.install.appId }],
  });
  const protection = protectionIndex(f.store).reasons(f.tenant.id, {
    buildId: f.build.id,
    recipeId: f.source.id,
    version: '1',
  });
  assert.ok(protection.includes('Selected source for automatic assignment inheritance'));
  assert.ok(protection.includes('Explicitly protected version'));
  assert.deepEqual(f.preview().reasons, []);
  assert.deepEqual(f.preview().inheritanceDependents, []);
  assert.deepEqual(f.remove(), { removed: true, id: f.source.id });
  const stopped = f.store.get('subscription', own.id);
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.autoBuild, false);
  assert.equal(stopped.autoPublish, false);
  assert.deepEqual(f.store.get('publication', f.install.id), f.install);
  assert.deepEqual(f.store.get('publication', f.update.id), f.update);
  assert.equal(f.store.get('profileDependencies', 'dependency').enabled, false);
  assert.equal(f.store.get('removedRecipe', f.source.id).removedAt, '2026-10-02T12:00:00.000Z');
});

test('external inheritance requires explicit reviewed consent even for paused or disabled subscribers', (t) => {
  const f = fixture(t);
  f.recipe('dependent');
  f.subscription('dependent', { enabled: false, paused: true });
  const preview = f.preview();
  assert.equal(preview.inheritanceDependents.length, 1);
  assert.equal(preview.inheritanceDependents[0].name, 'dependent');
  assert.deepEqual(preview.reasons, []);
  for (const input of [
    { revision: preview.revision },
    { revision: preview.revision, stopAutomaticInheritance: false },
  ])
    assert.throws(() => f.remove(input), /explicitly choose/);
  assert.throws(() => f.remove({ stopAutomaticInheritance: true }), /revision/);
  assert.ok(f.store.get('recipe', f.source.id));
  assert.equal(f.store.get('subscription', 'customer:dependent').assignmentMode, 'inherit');
  assert.deepEqual(f.store.events(f.tenant.id), []);
});

test('resolution preserves current publications and automation flags and audits each dependent once, including retries', (t) => {
  const f = fixture(t),
    originals = [];
  const other = f.recipe('other-source'),
    otherSource = f.publication('other-install', other.id);
  for (const id of ['dependent-a', 'dependent-b']) {
    f.recipe(id);
    f.publication(id + '-publication', id, {
      assignments: [{ intent: 'required', target: { groupId: 'current-target' } }],
    });
    originals.push(
      f.subscription(
        id,
        id === 'dependent-a'
          ? { paused: true }
          : {
              inheritanceSources: { install: f.install.id, update: otherSource.id },
              updatePurpose: 'follow',
            },
      ),
    );
  }
  const publications = f.store.all('publication'),
    input = { revision: f.preview().revision, stopAutomaticInheritance: true };
  assert.deepEqual(f.remove(input), { removed: true, id: f.source.id });
  assert.deepEqual(f.store.all('publication'), publications);
  for (const original of originals) {
    const saved = f.store.get('subscription', original.id);
    for (const key of ['enabled', 'autoBuild', 'autoPublish', 'paused', 'updatePurpose'])
      assert.equal(saved[key], original[key], key);
    assert.equal(saved.assignmentMode, 'none');
    assert.equal(saved.inheritFromPublicationId, null);
    assert.equal(saved.inheritanceSources, null);
    assert.equal(saved.inheritancePolicyId, null);
    assert.equal(saved.retirePreviousAssignments, false);
    assert.equal(saved.supersedePrevious, false);
    assert.equal(describePolicy(saved).mode, 'upload');
  }
  const events = f.store.events(f.tenant.id),
    changes = events.filter((e) => e.action === 'automation.inheritance.stopped');
  assert.equal(changes.length, 2);
  assert.equal(events.filter((e) => e.action === 'application.removed').length, 1);
  for (const event of changes) {
    assert.equal(event.actor, 'operator');
    assert.equal(event.detail.name, event.detail.recipeId);
    assert.equal(event.detail.removedRecipeId, f.source.id);
    assert.equal(event.detail.removedName, 'draw.io');
    assert.equal(event.detail.revision, input.revision);
    assert.match(
      event.detail.reason,
      /explicitly stopped.*Existing Intune assignments are unchanged/,
    );
    assert.ok(event.detail.previousSources.some((p) => p.id === f.install.id));
    assert.ok(event.detail.publications.length);
  }
  assert.ok(
    changes
      .find((e) => e.detail.recipeId === 'dependent-b')
      .detail.previousSources.some((p) => p.id === otherSource.id),
  );
  assert.deepEqual(f.remove(input), { removed: true, id: f.source.id });
  assert.deepEqual(f.store.events(f.tenant.id), events);
  assert.throws(() => f.remove({ ...input, revision: 'different' }), /not found/);
  assert.throws(() => f.remove({ ...input, stopAutomaticInheritance: false }), /not found/);
});

test('a stopped dependent cannot execute an old inheritance payload or enqueue catch-up work', (t) => {
  const f = fixture(t);
  f.recipe('dependent');
  const sub = f.subscription('dependent'),
    worker = { enqueue: () => assert.fail('No assignment work may be queued') },
    inheritance = new AssignmentInheritance(f.store, worker);
  f.remove({ revision: f.preview().revision, stopAutomaticInheritance: true });
  assert.throws(
    () =>
      inheritance.guard(f.tenant, {
        recipeId: 'dependent',
        inheritance: {
          sourcePublicationId: f.install.id,
          policyId: sub.inheritancePolicyId,
          directoryId: f.tenant.directoryId,
          behavior: 'updateOnly',
          updatesOnly: true,
        },
      }),
    /policy or source changed/,
  );
  assert.equal(inheritance.catchUp(f.tenant, 'dependent', { automatic: true }, 'automatic'), null);
});
test('the review names retained source profiles from history instead of labelling them as the removed application', (t) => {
  const f = fixture(t),
    historical = f.recipe('historical-source');
  f.store.put('removedRecipe', { ...historical, profileName: 'Historical profile' });
  f.store.remove('recipe', historical.id);
  const source = f.publication('historical-publication', historical.id);
  f.recipe('dependent');
  f.subscription('dependent', { inheritanceSources: { install: f.install.id, update: source.id } });
  const sources = f.preview().inheritanceDependents[0].sources;
  assert.equal(sources.find((p) => p.id === source.id).name, 'Historical profile · Install · 1');
});

test('resolution and removal roll back together if a late write or audit fails', (t) => {
  const f = fixture(t);
  for (const id of ['dependent-a', 'dependent-b']) {
    f.recipe(id);
    f.subscription(id);
  }
  const before = f.store.all('subscription'),
    revision = f.store.revision,
    input = { revision: f.preview().revision, stopAutomaticInheritance: true },
    audit = f.store.audit.bind(f.store);
  const mock = t.mock.method(f.store, 'audit', (actor, tenantId, action, detail) => {
    audit(actor, tenantId, action, detail);
    if (action === 'application.removed') throw Error('Injected final audit failure');
  });
  assert.throws(() => f.remove(input), /Injected final audit failure/);
  assert.deepEqual(f.store.all('subscription'), before);
  assert.ok(f.store.get('recipe', f.source.id));
  assert.equal(f.store.get('removedRecipe', f.source.id), null);
  assert.deepEqual(f.store.events(f.tenant.id), []);
  assert.equal(f.store.revision, revision);
  mock.mock.restore();
  assert.equal(f.remove(input).removed, true);
});

for (const change of [
  'subscription',
  'new-dependent',
  'publication',
  'dependent-name',
  'directory',
])
  test('consent rejects a stale preview after ' + change + ' changes', (t) => {
    const f = fixture(t);
    f.recipe('dependent');
    const sub = f.subscription('dependent'),
      input = { revision: f.preview().revision, stopAutomaticInheritance: true };
    if (change === 'subscription') f.store.put('subscription', { ...sub, paused: true });
    if (change === 'new-dependent') {
      f.recipe('new');
      f.subscription('new');
    }
    if (change === 'publication') f.store.put('publication', { ...f.install, version: '2' });
    if (change === 'dependent-name')
      f.store.put('recipe', { ...f.store.get('recipe', 'dependent'), name: 'Renamed dependent' });
    if (change === 'directory')
      f.tenant = f.store.put('tenant', { ...f.tenant, directoryId: 'replacement' });
    // The directory object supplied by the route is fresh, as req.tenant is in production.
    assert.throws(
      () => removeProfile(f.store, f.tenant, f.source.id, input, 'operator', { now: f.now }),
      /changed/,
    );
    assert.equal(f.store.get('subscription', sub.id).assignmentMode, 'inherit');
    assert.ok(f.store.get('recipe', f.source.id));
    assert.deepEqual(f.store.events(f.tenant.id), []);
  });

test('preview and resolution isolate tenants, including foreign subscriptions pointing at this publication ID', (t) => {
  const f = fixture(t),
    other = f.store.put('tenant', { id: 'other', directoryId: 'other-directory' });
  f.recipe('dependent');
  f.subscription('dependent');
  const foreign = f.store.put('subscription', {
    id: 'other:dependent',
    tenantId: other.id,
    recipeId: 'dependent',
    assignmentMode: 'inherit',
    inheritFromPublicationId: f.install.id,
  });
  assert.equal(f.preview().inheritanceDependents.length, 1);
  assert.throws(
    () =>
      removeProfile(
        f.store,
        other,
        f.source.id,
        { revision: f.preview().revision, stopAutomaticInheritance: true },
        'operator',
        { now: f.now },
      ),
    /not found/,
  );
  const input = { revision: f.preview().revision, stopAutomaticInheritance: true };
  f.remove(input);
  assert.deepEqual(f.store.get('subscription', foreign.id), foreign);
  assert.deepEqual(f.store.events(other.id), []);
  assert.throws(
    () => removeProfile(f.store, other, f.source.id, input, 'operator', { now: f.now }),
    /not found/,
  );
});

test('explicit resolution cannot bypass source or dependent in-flight work and uncertain Intune operations', (t) => {
  const f = fixture(t);
  f.recipe('dependent');
  f.subscription('dependent');
  for (const recipeId of [f.source.id, 'dependent'])
    for (const [kind, status] of Object.entries({
      deploymentFlow: 'attention',
      job: 'running',
      rollout: 'failed',
      versionTransition: 'planned',
      campaignTarget: 'waiting',
      mspBulkTarget: 'running',
      automationJob: 'queued',
      desiredPlan: 'partial',
      intuneConfigurationOperation: 'failed',
    })) {
      f.store.put(kind, {
        id: 'work',
        tenantId: f.tenant.id,
        recipeId,
        status,
        payload: { recipeId },
      });
      const preview = f.preview();
      assert.ok(preview.reasons.length, kind);
      assert.ok(preview.blockers.some((b) => b.kind === kind && b.id === 'work'));
      assert.throws(
        () => f.remove({ revision: preview.revision, stopAutomaticInheritance: true }),
        { status: 409 },
      );
      assert.ok(f.store.get('recipe', f.source.id));
      assert.equal(f.store.get('subscription', 'customer:dependent').assignmentMode, 'inherit');
      f.store.remove(kind, 'work');
    }
  f.store.put('job', {
    id: 'uncertain',
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'interrupted',
    payload: { recipeId: 'dependent', inheritance: { sourcePublicationId: f.install.id } },
  });
  const preview = f.preview();
  assert.match(preview.reasons.join(' '), /Unresolved assignment inheritance/);
  assert.throws(
    () => f.remove({ revision: preview.revision, stopAutomaticInheritance: true }),
    /Unresolved assignment inheritance/,
  );
  assert.deepEqual(f.store.events(f.tenant.id), []);
});

test('the injected clock preserves the expiration rule for planned desired configuration', (t) => {
  const f = fixture(t);
  f.store.put('desiredPlan', {
    id: 'expired',
    tenantId: f.tenant.id,
    recipeId: f.source.id,
    status: 'planned',
    expiresAt: new Date(instant).toISOString(),
  });
  assert.deepEqual(f.preview().reasons, []);
  assert.equal(f.remove().removed, true);
});
