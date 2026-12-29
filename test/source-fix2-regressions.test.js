import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { discoveryKey } from '../server/domain.js';
import { jobNeedsAttention } from '../server/attention.js';
import { hash } from '../server/reuse.js';
import { SourceFailureError } from '../server/source-failures.js';
import {
  discoveryEvidence,
  healSourceFailures,
  recordSourceIssue,
  dismissSourceIssue,
  sourceIssueVisible,
} from '../server/source-issues.js';
import { tempDir } from './temp.js';

const day = 86400000;
const epoch =
  Date.parse('2026-10-10T12:00:00Z') + Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * day;
function fixture(t, historicalStatus = 'failed') {
  let time = epoch,
    error;
  const now = () => time,
    dir = tempDir('source-fix2-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  store.put('tenant', { id: 'customer' });
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: 'customer',
    source: 'winget',
    wingetId: 'Fixture.Source',
    architecture: 'x64',
    filters: {},
  });
  const worker = new Worker(store, {}, resolve('.'), dir, async () => ({}), {
    now,
    random: () => 0,
  });
  worker.catalogue = {
    discover: async () => {
      if (error) throw error;
      return {
        version: '2.0',
        type: 'msi',
        architecture: 'x64',
        uri: 'https://example.test/setup.msi',
      };
    },
    sync: async () => {},
    sources: { winget: { updatedAt: new Date(time).toISOString() } },
  };
  const at = (days) => new Date(epoch + days * day).toISOString();
  // Exactly the 0.45.1 row: no code, sourceReadFailed, sourceFailure or invented source facts.
  const row = (id, extra = {}) => {
    store.put('job', {
      id,
      tenantId: 'customer',
      kind: 'discover',
      status: historicalStatus,
      error:
        historicalStatus === 'interrupted'
          ? 'Service stopped during this job. Inspect artifacts/Intune and explicitly retry.'
          : 'The underlying connection was closed: An unexpected error occurred on a send.',
      createdAt: at(-3),
      startedAt: at(-3),
      ...(historicalStatus === 'interrupted' ? {} : { finishedAt: at(-3) }),
      payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe), scheduled: true },
      ...extra,
    });
    return store.get('job', id);
  };
  const evidence = discoveryEvidence(recipe, '2.0', [
    { type: 'msi', scope: 'user', architecture: 'x64' },
    { type: 'exe', scope: 'machine', architecture: 'x64' },
  ]);
  const decision = () =>
    new SourceFailureError(
      'No machine-compatible installer variant: MSI (scope user): Source declares user scope, incompatible with system installation context; EXE (scope machine): Does not match the recipe filters or archive installer path.',
      { code: 'NO_COMPATIBLE_VARIANT', sourceEvidence: evidence },
    );
  const legacyIssue = (dismissed = false) => {
    store.put('sourceIssue', {
      id: 'customer:profile',
      tenantId: 'customer',
      recipeId: recipe.id,
      code: 'NO_COMPATIBLE_VARIANT',
      fingerprint: hash({ code: 'NO_COMPATIBLE_VARIANT', evidence }),
      evidence,
      message: decision().message,
      firstSeenAt: at(-4),
      lastCheckedAt: at(-3),
      ...(dismissed ? { dismissedAt: at(-2), dismissedBy: 'operator' } : {}),
    });
    return store.get('sourceIssue', 'customer:profile');
  };
  const heal = async () => {
    for (let n = 0; n < 3; n++) await healSourceFailures(store, { state: {} });
  };
  return {
    store,
    worker,
    recipe,
    row,
    at,
    now,
    dir,
    evidence,
    decision,
    legacyIssue,
    heal,
    fail: (e) => {
      error = e;
    },
    advance: (ms) => {
      time += ms;
    },
  };
}

for (const status of ['failed', 'interrupted'])
  for (const path of ['worker', 'heal'])
    test(`FIX2 F1 ${path} ${status} recovers exact uncoded history with 0.45.2-shape source-fact controls only after same-key plain success`, async (t) => {
      const f = fixture(t, status),
        key = discoveryKey(f.recipe);
      f.row('Greenshot');
      f.row('Corsair', {
        error: 'Manifest source returned HTTP 429. Refresh the catalogue if this version moved.',
      });
      f.row('draw.io-evidence', {
        code: 'NO_COMPATIBLE_VARIANT',
        sourceEvidence: f.evidence,
        error: f.decision().message,
      });
      f.row('draw.io-no-evidence', { code: 'NO_COMPATIBLE_VARIANT', error: f.decision().message });
      f.row('rebuild', {
        payload: { recipeId: 'profile', discoveryKey: key, rebuildRevision: 'reviewed-revision' },
      });
      f.row('guided', { payload: { recipeId: 'profile', discoveryKey: key, guidedId: 'guided' } });
      f.row('build-after', {
        payload: { recipeId: 'profile', discoveryKey: key, buildAfterDiscovery: true },
      });
      f.row('campaign', {
        payload: { recipeId: 'profile', discoveryKey: key, campaignId: 'campaign' },
      });
      f.row('msp-bulk', {
        payload: { recipeId: 'profile', discoveryKey: key, mspBulkTargetId: 'target' },
      });
      f.row('after-success', { createdAt: f.at(1), startedAt: f.at(1), finishedAt: f.at(1) });
      f.row('other-customer', { tenantId: 'other-customer' });
      f.row('other-profile', { payload: { recipeId: 'other-profile', discoveryKey: key } });
      f.row('other-key', { payload: { recipeId: 'profile', discoveryKey: 'obsolete-key' } });
      f.row('workflow-marker', { sourceReadFailed: false });
      if (path === 'worker')
        await f.worker.run(f.worker.queueDiscovery('customer', 'profile', {}, 'operator'));
      else {
        const success = f.row('success', {
          status: 'succeeded',
          startedAt: new Date(epoch - 1000).toISOString(),
          finishedAt: new Date(epoch + 21).toISOString(),
          result: { version: '2.0', type: 'msi' },
          error: undefined,
        });
        f.store.put('release', {
          id: 'customer:profile',
          tenantId: 'customer',
          recipeId: 'profile',
          discoveryKey: key,
          checkedAt: f.at(0),
          version: '2.0',
        });
      }
      await f.heal();
      for (const id of ['Greenshot', 'Corsair', 'draw.io-evidence', 'draw.io-no-evidence']) {
        const recovered = f.store.get('job', id);
        assert.equal(recovered.status, 'recovered', id);
        assert.equal(recovered.recoveryReason, 'laterSuccess', id);
        assert.equal(jobNeedsAttention(recovered), false, id);
        if (['Greenshot', 'Corsair'].includes(id)) {
          assert.equal(recovered.code, undefined);
          assert.equal(recovered.sourceIssueId, undefined);
          assert.equal(recovered.sourceFailure, undefined);
        }
      }
      for (const id of [
        'rebuild',
        'guided',
        'build-after',
        'campaign',
        'msp-bulk',
        'after-success',
        'other-customer',
        'other-profile',
        'workflow-marker',
      ]) {
        assert.equal(f.store.get('job', id).status, status, id);
        assert.equal(jobNeedsAttention(f.store.get('job', id)), true, id);
      }
      assert.equal(f.store.get('job', 'other-key').status, 'recovered');
      assert.equal(f.store.get('job', 'other-key').recoveryReason, 'configurationChanged');
      assert.equal(f.store.all('sourceIssue').length, 0);
      const revision = f.store.revision;
      await f.heal();
      assert.equal(f.store.revision, revision);
    });

test('FIX2 F1 uncoded plain history gains neither classification nor ownership without later success', async (t) => {
  const f = fixture(t),
    old = f.row('uncoded');
  await f.heal();
  assert.deepEqual(f.store.get('job', old.id), old);
  assert.equal(f.store.all('sourceIssue').length, 0);
});

test('FIX2 F1 plain legacy recovery requires a completed plain success, not a rebuild or guided success', async (t) => {
  for (const status of ['failed', 'interrupted'])
    for (const extra of [
      { rebuildRevision: 'review' },
      { guidedId: 'guided' },
      { buildAfterDiscovery: true },
      { campaignId: 'campaign' },
    ]) {
      const f = fixture(t, status),
        old = f.row('uncoded'),
        key = discoveryKey(f.recipe);
      const success = f.row('success', {
        status: 'succeeded',
        startedAt: new Date(epoch - 1000).toISOString(),
        finishedAt: new Date(epoch + 21).toISOString(),
        result: { version: '2.0', type: 'msi' },
        payload: { recipeId: 'profile', discoveryKey: key, ...extra },
      });
      f.store.put('release', {
        id: 'customer:profile',
        tenantId: 'customer',
        recipeId: 'profile',
        discoveryKey: key,
        checkedAt: f.at(0),
        version: '2.0',
      });
      await f.heal();
      assert.deepEqual(f.store.get('job', old.id), old);
    }
});

test('FIX2 F2 dismissed decision night one, exhausted connection night two, identical read night three recovers laterRead', async (t) => {
  for (const dismissed of [true, false]) {
    const f = fixture(t);
    f.fail(f.decision());
    const d1 = f.worker.queueDiscovery('customer', 'profile', {}, 'operator');
    await f.worker.run(d1);
    const issue = f.store.get('sourceIssue', 'customer:profile');
    if (dismissed)
      dismissSourceIssue(
        f.store,
        'customer',
        'profile',
        { fingerprint: issue.fingerprint },
        'operator',
      );
    const standing = f.store.get('sourceIssue', issue.id);
    f.advance(day);
    f.fail(
      new SourceFailureError(
        'The underlying connection was closed: An unexpected error occurred on a send.',
        { code: 'ECONNRESET' },
      ),
    );
    const n2 = f.worker.queueDiscovery('customer', 'profile', {}, 'operator');
    for (let n = 0; n < 4; n++) {
      await f.worker.run(f.store.get('job', n2.id));
      f.advance(45 * 60000);
    }
    assert.equal(f.store.get('job', n2.id).status, 'failed');
    assert.deepEqual(f.store.get('sourceIssue', issue.id), standing);
    f.advance(day);
    f.fail(f.decision());
    await f.worker.run(
      f.worker.queueDiscovery('customer', 'profile', { scheduled: true }, 'automatic'),
    );
    const recovered = f.store.get('job', n2.id);
    assert.equal(recovered.status, 'recovered');
    assert.equal(recovered.recoveryReason, 'laterRead');
    assert.equal(f.store.get('job', d1.id).status, 'failed');
    assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, standing.fingerprint);
    assert.equal(f.store.get('sourceIssue', issue.id).dismissedAt, standing.dismissedAt);
  }
});

for (const dismissed of [true, false]) {
  test(`FIX2 F3 classless draw.io issue heals only its class (${dismissed ? 'dismissed' : 'visible'})`, async (t) => {
    const f = fixture(t),
      issue = f.legacyIssue(dismissed);
    f.advance(day);
    await f.heal();
    assert.deepEqual(f.store.get('sourceIssue', issue.id), {
      ...issue,
      class: 'decision',
    });
    assert.equal(sourceIssueVisible(f.store.get('sourceIssue', issue.id), f.now()), !dismissed);
    const revision = f.store.revision;
    await f.heal();
    assert.equal(f.store.revision, revision);
  });
  test(`FIX2 F3 classless decision does not match same-code upstream content (${dismissed})`, async (t) => {
    const f = fixture(t),
      issue = f.legacyIssue(dismissed);
    const d1 = f.row('d1', {
      code: issue.code,
      sourceEvidence: f.evidence,
      sourceIssueId: issue.id,
      sourceIssueFingerprint: issue.fingerprint,
    });
    const empty = new SourceFailureError('No candidates', {
      code: issue.code,
      sourceEvidence: { variants: [] },
    });
    const n2 = f.row('n2', {
      code: issue.code,
      sourceEvidence: { variants: [] },
      finishedAt: f.at(0),
    });
    assert.equal(
      recordSourceIssue(f.store, 'customer', 'profile', empty, { job: n2, exhausted: true }),
      null,
    );
    assert.deepEqual(f.store.get('sourceIssue', issue.id), issue);
    assert.deepEqual(f.store.get('job', d1.id), d1);
    const returned = recordSourceIssue(f.store, 'customer', 'profile', f.decision(), {
      job: f.row('d3', { code: issue.code, sourceEvidence: f.evidence, finishedAt: f.at(1) }),
    }).issue;
    assert.equal(returned.dismissedAt, issue.dismissedAt);
    assert.equal(returned.fingerprint, issue.fingerprint);
  });
  test(`FIX2 F3 unowned same-code row without evidence never downgrades a legacy decision (${dismissed})`, async (t) => {
    const f = fixture(t),
      issue = f.legacyIssue(dismissed);
    const job = f.row('unowned', { code: issue.code, error: issue.message, finishedAt: f.at(0) });
    const recorded = recordSourceIssue(
      f.store,
      'customer',
      'profile',
      { code: job.code, message: job.error },
      { job, exhausted: true },
    ).issue;
    assert.equal(recorded.class, 'decision');
    assert.equal(recorded.fingerprint, issue.fingerprint);
    assert.equal(recorded.dismissedAt, issue.dismissedAt);
  });
}

test('FIX2 F1 an interrupted uncoded row waits for the whole plain job to succeed', async (t) => {
  const f = fixture(t, 'interrupted'),
    old = f.row('uncoded-interruption');
  f.store.put('tenant', { id: 'customer', directoryId: 'directory' });
  f.store.put('subscription', {
    id: 'customer:profile',
    tenantId: 'customer',
    recipeId: 'profile',
    enabled: true,
    autoBuild: true,
    autoPublish: true,
  });
  f.worker.automaticTargets = async () => {
    throw Error('Workflow failure after the source read');
  };
  const check = f.worker.queueDiscovery('customer', 'profile', {}, 'operator');
  await f.worker.run(check);
  assert.equal(f.store.get('job', check.id).status, 'failed');
  assert.deepEqual(f.store.get('job', old.id), old);
  await f.heal();
  assert.deepEqual(f.store.get('job', old.id), old);
});

test('FIX2 F2 heal requires an explicit matching discovery key for a later completed decision read', async (t) => {
  const f = fixture(t);
  const old = f.row('unkeyed-network', { code: 'ECONNRESET', payload: { recipeId: 'profile' } });
  const recipe = f.store.put('recipe', { ...f.recipe, wingetId: 'Fixture.New' });
  const evidence = discoveryEvidence(recipe, '3.0', [
    { type: 'msi', scope: 'user', architecture: 'x64' },
  ]);
  f.row('unkeyed-decision', {
    code: 'NO_COMPATIBLE_VARIANT',
    sourceEvidence: evidence,
    finishedAt: f.at(0),
    payload: { recipeId: 'profile' },
  });
  await f.heal();
  assert.equal(f.store.get('job', old.id).status, 'failed');
  assert.equal(f.store.get('job', old.id).recoveryReason, undefined);
});

test('FIX2 F5 dismissed decision permits obsolete discovery-key supersession without altering dismissal', async (t) => {
  const f = fixture(t),
    issue = f.legacyIssue(true);
  const old = f.row('m3', {
    code: issue.code,
    sourceEvidence: f.evidence,
    payload: { recipeId: 'profile', discoveryKey: 'obsolete-key' },
  });
  await f.heal();
  assert.equal(f.store.get('job', old.id).status, 'recovered');
  assert.equal(f.store.get('job', old.id).recoveryReason, 'configurationChanged');
  assert.equal(f.store.get('sourceIssue', issue.id).dismissedAt, issue.dismissedAt);
  assert.equal(f.store.get('sourceIssue', issue.id).fingerprint, issue.fingerprint);
});

test('FIX2 F7 same-cause newer manifest evidence supersedes with evidenceChanged', async (t) => {
  const f = fixture(t),
    e1 = f.decision();
  const d1 = f.row('d1', { code: e1.code, sourceEvidence: e1.sourceEvidence });
  recordSourceIssue(f.store, 'customer', 'profile', e1, { job: d1 });
  const e2 = new SourceFailureError(e1.message, {
    code: e1.code,
    sourceEvidence: { ...e1.sourceEvidence, manifestVersion: '3.0' },
  });
  recordSourceIssue(f.store, 'customer', 'profile', e2, {
    job: f.row('d2', { code: e2.code, sourceEvidence: e2.sourceEvidence, finishedAt: f.at(0) }),
  });
  assert.equal(f.store.get('job', d1.id).recoveryReason, 'evidenceChanged');
});

test('FIX2 F7 docs state both retry guards and exact legacy recovery boundary', () => {
  const docs = readFileSync(new URL('../docs/APPLICATION-SOURCES.md', import.meta.url), 'utf8');
  assert.match(
    docs,
    /Check now\*\* clears a retry delay when neither a host hold nor the catalogue.refresh guard is active/,
  );
  assert.match(docs, /plain scheduled or manual discover jobs/);
  assert.match(docs, /rebuild|build.after.discovery/);
  assert.match(docs, /later completed source read.*transient.*laterRead/s);
});
