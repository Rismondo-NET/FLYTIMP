import test from 'node:test';
import assert from 'node:assert/strict';
import { discoveryKey, ringsSchema } from '../server/domain.js';
import { stopped } from '../server/stage-check.js';
import { updateStalls } from '../server/update-stalls.js';
import { fixture, NOW, ago, H } from './update-stalls-fixture.js';

test('unexplained automatic update uses first discovery despite repeated checks and one application action', (t) => {
  const f = fixture(t),
    before = f.store.revision;
  const [item] = f.stalls();
  assert.ok(item, 'a known newer version with no cause must be visible');
  assert.equal(item.since, ago(72));
  assert.equal(
    item.detail,
    'Google Chrome: version 2.0 was found 3 days ago but has not been published to the installation app (still at 1.0), and nothing in FLYTIMP explains why.',
  );
  assert.deepEqual(item.action, { type: 'application', id: 'profile', label: 'Open application' });
  assert.equal(
    f.attention.forTenant('a').some((row) => row.kind === 'update'),
    false,
  );
  assert.equal(f.store.revision, before, 'attention must not persist watchdog records');
});

test('an evaluated automatic policy uses only the watchdog and stays quiet until overdue even when there is a known cause', (t) => {
  const f = fixture(t);
  f.store.put('release', { ...f.release, checkedAt: ago(72) });
  const updates = () =>
    f.attention.forTenant('a').filter((row) => ['update', 'update-stalled'].includes(row.kind));
  assert.deepEqual(
    updates().map((row) => row.kind),
    ['update-stalled'],
  );
  f.store.put('sourceIssue', { id: 'a:profile', tenantId: 'a', recipeId: 'profile' });
  assert.match(updates()[0].detail, /source check needs attention/i);
  f.store.remove('sourceIssue', 'a:profile');
  f.store.put('release', { ...f.release, checkedAt: ago(25) });
  f.store.put('job', { ...f.job, sourceVerifiedAt: ago(30), finishedAt: ago(30) });
  assert.deepEqual(updates(), [], '24 hours of quiet does not replace the watchdog threshold');
  f.store.put('publication', { ...f.store.get('publication', 'a:profile:old'), version: '2.0' });
  assert.deepEqual(updates(), []);
});

for (const ordering of ['unparseable date', 'equal dates with different versions'])
  test(`${ordering} retains the legacy update notice without a watchdog stall`, (t) => {
    const f = fixture(t);
    const publication = f.store.get('publication', 'a:profile:old');
    f.store.put('release', { ...f.release, checkedAt: ago(72) });
    f.store.put('publication', {
      ...publication,
      id: 'unclear-publication',
      version: '1.5',
      createdAt: ordering === 'unparseable date' ? 'garbage' : publication.createdAt,
    });
    const updates = f.attention
      .forTenant('a')
      .filter((row) => ['update', 'update-stalled'].includes(row.kind));
    assert.equal(updates.length, 1);
    assert.equal(updates[0].kind, 'update');
    assert.equal(updates[0].title, 'Update available: 2.0');
    assert.equal(updates[0].detail, 'Intune has 1.5. Automatic updates have not released it yet.');
    assert.equal(updates[0].since, ago(72));
    const result = updateStalls(f.store, f.tenant, { now: NOW });
    assert.deepEqual(result.stalls, []);
    assert.equal(result.evaluated.has(f.recipe.id), false);
  });

test('a known publication configuration cause is shown alongside the overdue version', (t) => {
  const f = fixture(t);
  f.store.put('release', { ...f.release, checkedAt: ago(72) });
  f.store.put('publication', {
    ...f.store.get('publication', 'a:profile:old'),
    id: 'configuration-waiting',
    appId: 'configuration-waiting',
    version: '2.0',
    createdAt: ago(1),
    configurationStatus: 'failed',
  });
  const result = updateStalls(f.store, f.tenant, { now: NOW });
  assert.equal(result.evaluated.has(f.recipe.id), true);
  assert.match(result.stalls[0].cause.detail, /configuration/);
  assert.deepEqual(
    f.attention
      .forTenant('a')
      .filter((row) => ['update', 'update-stalled'].includes(row.kind))
      .map((row) => row.kind),
    ['update-stalled'],
  );
});

for (const shape of [
  'prerelease',
  'two subscriptions',
  'unknown assignment mode',
  'non-required ring',
])
  test(`watchdog-skipped ${shape} retains the legacy quiet-source update notice`, (t) => {
    const f = fixture(t);
    const version = shape === 'prerelease' ? '2.0-beta' : '2.0';
    if (shape === 'two subscriptions')
      f.store.put('subscription', { ...f.sub, id: 'second-subscription' });
    if (shape === 'unknown assignment mode')
      f.store.put('subscription', { ...f.sub, assignmentMode: 'unknown' });
    if (shape === 'non-required ring')
      f.store.put('subscription', {
        ...f.sub,
        assignmentMode: 'rings',
        rings: ringsSchema.parse([
          {
            name: 'Pilot',
            groupIds: ['00000000-0000-4000-8000-000000000001'],
            intent: 'available',
            delayHours: 0,
            deadlineDays: 0,
            requireApproval: false,
          },
        ]),
      });
    const updates = () =>
      f.attention.forTenant('a').filter((row) => ['update', 'update-stalled'].includes(row.kind));
    f.store.put('release', { ...f.release, version, checkedAt: ago(23) });
    assert.deepEqual(updates(), [], 'legacy 24-hour grace period remains');
    f.store.put('release', { ...f.release, version, checkedAt: ago(24) });
    const [item] = updates();
    assert.ok(item, 'skipped shapes must not silently lose their old update notice');
    assert.equal(updates().length, 1);
    assert.equal(item.kind, 'update');
    assert.equal(item.title, `Update available: ${version}`);
    assert.equal(item.detail, 'Intune has 1.0. Automatic updates have not released it yet.');
    assert.equal(item.since, ago(24));
    assert.deepEqual(item.action, {
      type: 'application',
      id: 'profile',
      label: 'Open application',
    });
    const active = f.jobRow({ status: 'queued' });
    assert.deepEqual(updates(), [], 'legacy busy-job suppression remains');
    f.store.put('job', { ...active, status: 'running' });
    assert.deepEqual(updates(), []);
    f.store.remove('job', active.id);
    assert.equal(updates().length, 1);
  });

test('publication automatically clears a stall only on the covered deployment line', (t) => {
  const f = fixture(t);
  f.store.put('subscription', { ...f.sub, updatePurpose: 'update' });
  f.store.put('publication', {
    id: 'update-old',
    tenantId: 'a',
    recipeId: 'profile',
    appId: 'update-app',
    updatesOnly: true,
    version: '1.0',
    createdAt: ago(190),
  });
  f.store.put('publication', {
    id: 'install-new',
    tenantId: 'a',
    recipeId: 'profile',
    appId: 'install-new-app',
    version: '2.0',
    createdAt: ago(2),
  });
  assert.equal(f.stalls().length, 1);
  f.store.put('publication', {
    id: 'update-new',
    tenantId: 'a',
    recipeId: 'profile',
    appId: 'update-new-app',
    updatesOnly: true,
    version: '2.0',
    createdAt: ago(1),
  });
  assert.equal(f.stalls().length, 0);
});

test('48-hour threshold is conservative and exact boundary is not overdue', (t) => {
  const f = fixture(t);
  for (const [hours, expected] of [
    [47, 0],
    [48, 0],
    [48 + 1 / H, 1],
  ]) {
    f.store.put('job', { ...f.job, sourceVerifiedAt: ago(hours), finishedAt: ago(hours) });
    assert.equal(f.stalls().length, expected, `${hours} hours`);
  }
});

for (const kind of ['discover', 'build', 'publish'])
  for (const state of ['queued', 'running', 'retry-waiting'])
    test(`${kind} ${state} explains the overdue update`, (t) => {
      const f = fixture(t);
      f.jobRow({
        kind,
        status: state === 'retry-waiting' ? 'queued' : state,
        ...(state === 'retry-waiting' ? { retry: { state: 'waiting' } } : {}),
      });
      const [stall] = f.stalls();
      assert.match(stall.detail, /queued or running/);
      assert.equal(stall.action.id, 'cause');
    });

for (const kind of ['discover', 'build', 'publish'])
  for (const status of ['cancelled', 'interrupted'])
    test(`${kind} ${status} with stale retry waiting does not explain a newer update`, (t) => {
      const f = fixture(t);
      const stale = f.jobRow({
        kind,
        status,
        retry: { state: 'waiting' },
        finishedAt: ago(200),
        payload: { recipeId: f.recipe.id, release: { version: '1.5' } },
      });
      assert.equal(f.stalls().length, 1);
      f.store.put('job', {
        ...stale,
        status: 'queued',
        payload: { ...stale.payload, release: { version: '2.0' } },
      });
      assert.match(f.stalls()[0].detail, /queued or running/);
    });

for (const cause of [
  'source-issue',
  'dismissed-source-issue',
  'mismatch',
  'publication-configuration',
  'current-build-failure',
  'current-publish-failure',
  'unknown-publish-failure',
  'discovery-failure',
  'source-hold',
  'context-block',
])
  test(`${cause} explains the overdue update`, (t) => {
    const f = fixture(t);
    if (cause.includes('source-issue'))
      f.store.put('sourceIssue', {
        id: 'a:profile',
        tenantId: 'a',
        recipeId: 'profile',
        class: 'transient',
        firstSeenAt: ago(1),
        ...(cause.startsWith('dismissed') ? { dismissedAt: ago(1) } : {}),
      });
    if (cause === 'mismatch')
      f.store.put('build', {
        id: 'build',
        tenantId: 'a',
        recipeId: 'profile',
        release: { version: '2.0' },
        installerVersionEvidence: { verdict: 'mismatch' },
      });
    if (cause === 'publication-configuration')
      f.store.put('publication', {
        ...f.store.get('publication', 'a:profile:old'),
        id: 'configuration-waiting',
        appId: 'configuration-waiting',
        version: '2.0',
        createdAt: ago(1),
        configurationStatus: 'failed',
      });
    if (cause === 'current-build-failure') f.jobRow({});
    if (cause === 'current-publish-failure') {
      f.store.put('build', {
        id: 'build',
        tenantId: 'a',
        recipeId: 'profile',
        release: { version: '2.0' },
      });
      f.jobRow({ kind: 'publish', payload: { recipeId: 'profile', buildId: 'build' } });
    }
    if (cause === 'unknown-publish-failure')
      f.jobRow({ kind: 'publish', payload: { recipeId: 'profile', buildId: 'missing' } });
    if (cause === 'discovery-failure') f.jobRow({ kind: 'discover', finishedAt: ago(0.5) });
    if (cause === 'source-hold')
      f.jobRow({
        kind: 'discover',
        status: 'interrupted',
        sourceHold: { host: 'example.test', until: ago(-2) },
      });
    if (cause === 'context-block')
      f.store.put('subscription', { ...f.sub, installationContextBlock: { reason: 'Blocked' } });
    assert.equal(f.stalls().length, 1);
    assert.doesNotMatch(f.stalls()[0].detail, /nothing in FLYTIMP/);
    f.store.remove('job', 'cause');
    f.store.remove('sourceIssue', 'a:profile');
    f.store.remove('build', 'build');
    f.store.remove('publication', 'configuration-waiting');
    f.store.put('subscription', f.sub);
    assert.match(f.stalls()[0].detail, /nothing in FLYTIMP/);
  });

for (const [kind, statuses] of [
  ['rollout', ['active', 'paused']],
  ['deploymentFlow', ['active', 'attention']],
  ['versionTransition', ['planned', 'active', 'paused', 'failed']],
  ['campaignTarget', ['pending']],
  ['lifecycleJob', ['paused']],
])
  for (const status of statuses)
    test(`${kind} ${status} explains waiting or blocked progress`, (t) => {
      const f = fixture(t);
      f.store.put(kind, {
        id: 'waiting',
        tenantId: 'a',
        recipeId: 'profile',
        status,
        version: '2.0',
        rings: [],
      });
      assert.doesNotMatch(f.stalls()[0].detail, /nothing in FLYTIMP/);
      f.store.put(kind, { ...f.store.get(kind, 'waiting'), status: 'completed' });
      assert.match(f.stalls()[0].detail, /nothing in FLYTIMP/);
    });

for (const setting of [{ enabled: false }, { autoBuild: false }, { autoPublish: false }])
  test(`manual policy ${JSON.stringify(setting)} is never a stall`, (t) => {
    const f = fixture(t);
    f.store.put('subscription', { ...f.sub, ...setting });
    assert.equal(f.stalls().length, 0);
  });

test('paused delivery reports an overdue update with a policy action', (t) => {
  const f = fixture(t);
  f.store.put('subscription', { ...f.sub, paused: true });
  const [stall] = f.stalls();
  assert.match(stall.detail, /updates are paused/);
  assert.equal(stall.action.type, 'update-policy');
});

test('manual source and missing directory are unevaluated, and connection failures explain the stall', (t) => {
  const f = fixture(t);
  f.store.put('recipe', { ...f.recipe, source: 'manual' });
  assert.equal(f.stalls().length, 0);
  f.store.put('recipe', f.recipe);
  f.store.put('tenant', { ...f.tenant, directoryId: '' });
  assert.equal(f.stalls().length, 0);
  f.store.put('tenant', { ...f.tenant, connectionStatus: 'error' });
  assert.match(f.stalls()[0].detail, /connection/i);
});

test('a cause on another application or customer cannot hide this stall', (t) => {
  const f = fixture(t);
  f.application('independent');
  f.store.put('sourceIssue', { id: 'a:independent', tenantId: 'a', recipeId: 'independent' });
  f.store.put('tenant', { id: 'b', directoryId: 'directory-b' });
  f.application('other-customer', 'b');
  f.jobRow({ tenantId: 'b', payload: { recipeId: 'profile' }, status: 'running' });
  assert.deepEqual(
    f.stalls().map((row) => row.recipeId),
    ['profile', 'independent'],
  );
  assert.match(f.stalls().find((row) => row.recipeId === 'profile').detail, /nothing in FLYTIMP/);
  assert.deepEqual(
    f.stalls('b').map((row) => row.recipeId),
    ['other-customer'],
  );
  assert.deepEqual(
    f.attention
      .forUser({ role: 'operator', tenantIds: ['a'] })
      .items.filter((row) => row.kind === 'update-stalled')
      .map((row) => row.customerId),
    ['a', 'a'],
  );
});

test('watchdog filters another customer even when a fixture supplies an unscoped job read', (t) => {
  const f = fixture(t);
  f.store.put('tenant', { id: 'b', directoryId: 'directory-b' });
  f.application('other-customer', 'b');
  f.jobRow({ id: 'b:active', tenantId: 'b', status: 'running' });
  const evaluate = () =>
    updateStalls(f.store, f.tenant, { jobs: f.store.all('job'), now: NOW }).stalls;
  assert.deepEqual(
    evaluate().map((row) => row.recipeId),
    ['profile'],
  );
  f.jobRow({ status: 'running' });
  assert.match(evaluate()[0].cause.detail, /queued or running/);
});

test('unrelated older failed version does not hide a newer unexplained stall', (t) => {
  const f = fixture(t);
  f.jobRow({ payload: { recipeId: 'profile', release: { version: '1.5' } } });
  assert.equal(f.stalls().length, 1);
});

for (const connectionStatus of ['disconnected', 'untested'])
  test(`explicit ${connectionStatus} customer connection explains the overdue update until reconnection`, (t) => {
    const f = fixture(t);
    f.store.put('tenant', { ...f.tenant, connectionStatus });
    assert.match(f.stalls()[0].detail, /connection/i);
    f.store.put('tenant', { ...f.tenant, connectionStatus: 'connected' });
    assert.equal(f.stalls().length, 1);
  });

test('a reviewed inheritance policy from another directory is an explained publication block', (t) => {
  const f = fixture(t, { hasAssignments: true });
  f.store.put('subscription', {
    ...f.sub,
    assignmentMode: 'inherit',
    inheritFromPublicationId: 'a:profile:old',
    inheritancePolicyId: 'reviewed',
    inheritanceDirectoryId: 'previous-directory',
  });
  assert.match(f.stalls()[0].detail, /belongs to another directory/i);
});

test('an old same-version failure for different source bytes does not explain the current update', (t) => {
  const f = fixture(t);
  f.store.put('release', { ...f.release, uri: 'https://downloads.example/current.msi' });
  f.jobRow({
    finishedAt: ago(200),
    payload: {
      recipeId: 'profile',
      release: { version: '2.0', uri: 'https://downloads.example/obsolete.msi' },
      buildKey: 'obsolete-inputs',
    },
  });
  assert.equal(f.stalls().length, 1);
});

test('missing or ambiguous discovery/version evidence never invents an overdue update', (t) => {
  const f = fixture(t);
  for (const version of ['2.0-beta', '', 'unknown', 'v2.0']) {
    f.store.put('release', { ...f.release, version });
    assert.equal(f.stalls().length, 0, version);
  }
  f.store.put('release', { ...f.release, discoveryKey: 'old-source', checkedAt: ago(100) });
  assert.equal(f.stalls().length, 0);
  f.store.put('release', { ...f.release, checkedAt: 'invalid' });
  assert.equal(f.stalls().length, 0);
});

test('legacy v0.46.1-shaped discovery records work without new persisted fields', (t) => {
  const f = fixture(t);
  f.store.remove('job', f.job.id);
  f.store.put('release', { ...f.release, checkedAt: ago(72) });
  assert.equal(f.stalls().length, 1);
  f.store.put('release', { ...f.release, checkedAt: ago(1) });
  assert.equal(
    f.stalls().length,
    0,
    'without retained older evidence, use the successful release timestamp',
  );
});

test('missing ring configuration explains why an old automatic ring policy cannot proceed', (t) => {
  const f = fixture(t, { hasAssignments: true });
  f.store.put('subscription', { ...f.sub, assignmentMode: 'rings' });
  assert.match(f.stalls()[0].detail, /Required rings need to be configured/i);
});

test('missing reviewed inheritance source is a known publication block', (t) => {
  const f = fixture(t, { hasAssignments: true });
  f.store.put('subscription', {
    ...f.sub,
    assignmentMode: 'inherit',
    inheritFromPublicationId: 'missing',
    inheritancePolicyId: 'reviewed',
  });
  assert.match(f.stalls()[0].detail, /reviewed assignment source needs attention/i);
});

test('missing direct assignment targets explain a legacy direct publication policy', (t) => {
  const f = fixture(t, { hasAssignments: true });
  f.store.put('subscription', { ...f.sub, assignmentMode: 'direct' });
  assert.match(f.stalls()[0].detail, /automatic assignment targets are missing/i);
});

test('an installer mismatch resolved by a newer passing build no longer explains non-publication', (t) => {
  const f = fixture(t);
  f.store.put('build', {
    id: 'bad',
    tenantId: 'a',
    recipeId: 'profile',
    release: { version: '2.0' },
    createdAt: ago(50),
    installerVersionEvidence: { verdict: 'mismatch' },
  });
  assert.match(f.stalls()[0].detail, /installer version could not be confirmed/i);
  f.store.put('build', {
    id: 'good',
    tenantId: 'a',
    recipeId: 'profile',
    release: { version: '2.0' },
    createdAt: ago(2),
    installerVersionEvidence: { verdict: 'ok' },
  });
  assert.equal(f.stalls().length, 1);
});

test('reviewed assignment-bearing source selects the automatic line without newest-other-line confusion', (t) => {
  const f = fixture(t, { hasAssignments: true });
  f.store.put('subscription', {
    ...f.sub,
    assignmentMode: 'inherit',
    inheritFromPublicationId: 'a:profile:old',
    inheritancePolicyId: 'reviewed',
  });
  f.store.put('publication', {
    id: 'newer-update-line',
    tenantId: 'a',
    recipeId: 'profile',
    appId: 'update-app',
    updatesOnly: true,
    version: '9.0',
    createdAt: ago(1),
  });
  assert.equal(f.stalls().length, 1);
});

test('a new upload stays overdue while the reviewed older version holds assignments', (t) => {
  const f = fixture(t, { hasAssignments: true });
  f.store.put('subscription', {
    ...f.sub,
    assignmentMode: 'inherit',
    inheritFromPublicationId: 'a:profile:old',
    inheritancePolicyId: 'reviewed',
  });
  const newest = f.store.put('publication', {
    ...f.store.get('publication', 'a:profile:old'),
    id: 'newest',
    appId: 'new-app',
    version: '2.0',
    createdAt: ago(8),
    assignmentsInheritedAt: undefined,
  });
  assert.match(f.stalls()[0].detail, /delivered.*still at 1\.0/);
  f.store.put('subscription', {
    ...f.store.get('subscription', f.sub.id),
    inheritFromPublicationId: newest.id,
  });
  f.store.put('publication', { ...newest, assignmentsInheritedAt: ago(1) });
  assert.deepEqual(f.stalls(), []);
});

test('a later successful build resolves a current-version build failure as a cause', (t) => {
  const f = fixture(t);
  f.jobRow({});
  assert.match(f.stalls()[0].detail, /delivery job needs attention/i);
  f.jobRow({ id: 'recovery', status: 'succeeded', finishedAt: ago(1) });
  assert.equal(f.stalls().length, 1);
});

test('a newer release preserves the age of an uninterrupted upload gap', (t) => {
  const f = fixture(t);
  f.store.put('release', { ...f.release, version: '3.0' });
  assert.equal(f.stalls()[0].since, ago(72));
});

test('a success for another discovery key cannot backdate the current source', (t) => {
  const f = fixture(t);
  f.store.put('job', { ...f.job, payload: { ...f.job.payload, discoveryKey: 'another-source' } });
  assert.equal(f.stalls().length, 0);
});

test('no publication, unknown line version and ambiguous equal-date publications do not invent a stall', (t) => {
  const f = fixture(t),
    publication = f.store.get('publication', 'a:profile:old');
  f.store.remove('publication', publication.id);
  assert.equal(f.stalls().length, 0);
  f.store.put('publication', { ...publication, version: 'unknown' });
  assert.equal(f.stalls().length, 0);
  f.store.put('publication', publication);
  f.store.put('publication', { ...publication, id: 'same-date', version: '3.0' });
  assert.equal(f.stalls().length, 0);
});

test('a permission check error explains the overdue update', (t) => {
  const f = fixture(t);
  f.attention.permissions = { view: () => ({ results: [], error: 'Permission check failed' }) };
  assert.match(f.stalls()[0].detail, /Permission check failed/i);
  f.attention.permissions = undefined;
  assert.equal(f.stalls().length, 1);
});

test('long application labels retain the complete unexplained-stall sentence', (t) => {
  const f = fixture(t);
  f.store.put('recipe', { ...f.recipe, name: f.recipe.name.repeat(30) });
  const [item] = f.stalls();
  assert.ok(item);
  assert.ok(item.detail.endsWith('and nothing in FLYTIMP explains why.'));
});

test('the stall names each covered deployment line that is behind, and only those', (t) => {
  const f = fixture(t);
  const line = (id, version, updatesOnly) =>
    f.store.put('publication', {
      id: 'a:profile:' + id,
      tenantId: 'a',
      recipeId: 'profile',
      appId: 'profile-' + id,
      version,
      updatesOnly,
      createdAt: ago(150),
    });
  // The update-only app already has the current version; only the installation app is behind.
  line('update', '2.0', true);
  const lines = () => updateStalls(f.store, f.tenant, { now: NOW }).stalls[0]?.lines;
  assert.deepEqual(lines(), [{ updatesOnly: false, label: 'Installation app', version: '1.0' }]);
  assert.match(
    f.stalls()[0].detail,
    /not been published to the installation app \(still at 1\.0\), and nothing/,
  );
  line('update', '1.5', true);
  assert.deepEqual(lines(), [
    { updatesOnly: false, label: 'Installation app', version: '1.0' },
    { updatesOnly: true, label: 'Update-only app', version: '1.5' },
  ]);
  assert.match(
    f.stalls()[0].detail,
    /to the installation app \(still at 1\.0\) and the update-only app \(still at 1\.5\), and/,
  );
  assert.equal(f.stalls()[0].id, 'update-stalled:profile', 'the item id is unchanged');
});

test('a stopped update leaves out only a line that waits for its decision', (t) => {
  const f = fixture(t, { hasAssignments: true });
  const update = f.store.put('publication', {
    id: 'update',
    tenantId: 'a',
    recipeId: 'profile',
    version: '1.0',
    appId: 'update-app',
    createdAt: ago(151),
    updatesOnly: true,
  });
  const install = f.store.get('publication', 'a:profile:old');
  const stop = (publication) =>
    f.store.put(
      'rollout',
      stopped(
        {
          id: 'stopped-' + publication.id,
          tenantId: 'a',
          directoryId: 'directory-a',
          recipeId: 'profile',
          publicationId: publication.id,
          appId: publication.appId,
          version: '1.0',
          createdAt: ago(150),
          rings: [
            { name: 'Pilot', status: 'assigned', assignedAt: ago(149) },
            { name: 'All', status: 'pending' },
          ],
        },
        { index: 1, at: ago(100), failed: 1, title: 'Stopped', detail: '', devices: [] },
      ),
    );
  const read = () => updateStalls(f.store, f.tenant, { now: NOW });
  assert.match(f.stalls()[0].detail, /the installation app .* and the update-only app/);
  stop(update);
  assert.match(f.stalls()[0].detail, /published to the installation app \(still at 1\.0\), and/);
  assert.equal(f.stalls()[0].action.type, 'application');
  assert.ok(read().evaluated.has('profile'));
  stop(install);
  assert.deepEqual(f.stalls(), []);
  // Risk must not take this application for one whose update is on its way.
  assert.deepEqual([...read().evaluated], []);
  // An old installation without the flag never counts for the update-only line.
  f.store.remove('rollout', 'stopped-' + update.id);
  f.store.put('publication', { ...install, updatesOnly: undefined });
  assert.match(f.stalls()[0].detail, /published to the update-only app/);
  stop(update);
  // Another cause of the same line keeps its row and its action.
  const next = f.store.put('publication', {
    id: 'next',
    tenantId: 'a',
    recipeId: 'profile',
    version: '2.0',
    appId: 'next-app',
    createdAt: ago(50),
    automatic: true,
    configurationStatus: 'pending',
  });
  assert.equal(f.stalls()[0].action.label, 'Review configuration');
  f.store.remove('publication', next.id);
  assert.deepEqual(f.stalls(), []);
});
