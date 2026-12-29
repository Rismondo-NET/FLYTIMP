import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Attention, registerAttention, jobNeedsAttention } from '../server/attention.js';
import { registerMsp, canAccess } from '../server/msp.js';
import { tempDir } from './temp.js';
import { sourceChecksContinue } from '../server/source-issues.js';
import { createBuildResponses } from '../server/build-response.js';
import { fileURLToPath } from 'node:url';

const now = () => Date.parse('2026-10-08T12:00:00Z');
function fixture(t, dataDir = tempDir('console-reload-speed-')) {
  const store = new Store(join(dataDir, 'db.sqlite'), { now });
  t.after(() => store.close());
  return store;
}
function route(register, deps, path, req) {
  let handler, bytes;
  const router = {
    get(p, ...handlers) {
      if (p === path) handler = handlers.at(-1);
    },
    post() {},
    put() {},
    delete() {},
  };
  register(router, deps);
  handler(req, {
    json(body) {
      bytes = JSON.stringify(body);
    },
  });
  return bytes;
}

function sourceFixture(t) {
  const store = fixture(t),
    tenant = store.put('tenant', { id: 'source-customer', name: 'Sources', directoryId: '' });
  for (let i = 0; i < 20; i++) {
    const recipeId = 'recipe-' + i;
    store.put('recipe', {
      id: recipeId,
      tenantId: tenant.id,
      name: 'Source ' + i,
      source: 'evergreen',
      evergreenName: recipeId,
      architecture: 'x64',
    });
    store.put('subscription', {
      id: tenant.id + ':' + recipeId,
      tenantId: tenant.id,
      recipeId,
      enabled: i % 4 === 0,
    });
    store.put('sourceIssue', {
      id: tenant.id + ':' + recipeId,
      tenantId: tenant.id,
      recipeId,
      class: i % 2 ? 'configuration' : 'decision',
      firstSeenAt: '2026-10-08T10:00:00Z',
      occurrences: 2,
    });
  }
  for (let i = 0; i < 50; i++)
    store.put('job', {
      id: 'job-' + i,
      tenantId: tenant.id,
      kind: i < 20 ? 'discover' : 'build',
      status: ['succeeded', 'queued', 'running', 'succeeded'][i % 4],
      payload: { recipeId: 'recipe-' + (i % 20) },
    });
  return { store, tenant, attention: new Attention(store, { now }) };
}

test('source-issue attention preserves the same workflow data for mixed schedules and jobs', (t) => {
  const { store, tenant, attention } = sourceFixture(t);
  // Inline old issue pass: both calls decide independently from whole-kind reads.
  const expected = store.all('sourceIssue', tenant.id).map((issue) => ({
    customerId: tenant.id,
    customerName: tenant.name,
    id: 'source-issue:' + issue.recipeId,
    kind: 'source-issue',
    severity: 'warning',
    title:
      store.get('recipe', issue.recipeId, tenant.id).name +
      (issue.class === 'decision' ? ': review installer settings' : ': review the source setup'),
    application: store.get('recipe', issue.recipeId, tenant.id).name,
    recipeId: issue.recipeId,
    detail:
      issue.class === 'decision'
        ? 'The source check could not select an installer using this profile’s settings. This started on Oct 8. Edit the profile to review its installer settings.'
        : 'The source could not be checked with the current setup. This started on Oct 8. Edit the profile to review its source settings.',
    sourceIssue: {
      class: issue.class,
      host: issue.host,
      firstSeenAt: issue.firstSeenAt,
      occurrences: 2,
      lastGoodVersion: issue.lastGoodVersion,
      lastSuccessAt: issue.lastSuccessAt,
      checksContinue: sourceChecksContinue(store, tenant.id, issue.recipeId),
    },
    since: issue.firstSeenAt,
    action: { type: 'source-issue', id: issue.recipeId, label: 'Review source check' },
  }));
  assert.equal(JSON.stringify(attention.forTenant(tenant.id)), JSON.stringify(expected));
  assert.deepEqual(
    expected.map((row) => row.sourceIssue.checksContinue),
    Array.from({ length: 20 }, (_, i) => i % 4 !== 3),
  );
});

test('attention job and subscription reads do not grow with visible source issues', (t) => {
  const { store, tenant, attention } = sourceFixture(t),
    original = store.all.bind(store),
    overviews = store.overviews.bind(store),
    reads = { job: 0, jobOverview: 0, subscription: 0 };
  let issueLimit = 1;
  store.all = (kind, ...args) => {
    reads[kind] = (reads[kind] || 0) + 1;
    const rows = original(kind, ...args);
    return kind === 'sourceIssue' ? rows.slice(0, issueLimit) : rows;
  };
  store.overviews = (kind, ...args) => {
    if (kind === 'job') reads.jobOverview++;
    return overviews(kind, ...args);
  };
  attention.forTenant(tenant.id);
  const one = { job: reads.job, jobOverview: reads.jobOverview, subscription: reads.subscription };
  for (const kind of Object.keys(reads)) reads[kind] = 0;
  issueLimit = 20;
  attention.forTenant(tenant.id);
  const many = { job: reads.job, jobOverview: reads.jobOverview, subscription: reads.subscription };
  assert.deepEqual(many, one);
  assert.deepEqual(many, { job: 0, jobOverview: 1, subscription: 1 });
});
// Inline pre-SPEED-1 MSP handler, including the per-target whole-kind read.
function legacyMsp(app, { store, catalogue }) {
  app.get('/api/msp', (req, res) => {
    const visible = store.all('tenant').filter((t) => canAccess(req.user, t.id));
    const jobs = store.all('job').filter((j) => canAccess(req.user, j.tenantId)),
      rollouts = store.all('rollout').filter((r) => canAccess(req.user, r.tenantId));
    const customers = visible.map((t) => ({
      id: t.id,
      name: t.name,
      directoryId: t.directoryId,
      connectionStatus: t.connectionStatus,
      connectionError: t.connectionError,
      connectionCheckedAt: t.connectionCheckedAt,
      apps: store.all('recipe', t.id).length,
      packages: store.all('build', t.id).filter((b) => !b.artifactsDeletedAt).length,
      published: store.all('publication', t.id).filter((p) => !p.deletedAt).length,
      automated: store.all('subscription', t.id).filter((s) => s.enabled).length,
      failed: jobs.filter((j) => j.tenantId === t.id && jobNeedsAttention(j)).length,
      ringCount: store.get('ringTemplate', t.id)?.rings.length || 0,
      enrollments: store.all('enrollment', t.id),
    }));
    const campaigns = store
      .all('campaign')
      .map((c) => ({
        id: c.id,
        appSetName: c.appSetName,
        stage: c.input.stage,
        actor: c.actor,
        status: c.status,
        createdAt: c.createdAt,
        targets: c.targets
          .filter((t) => canAccess(req.user, t.tenantId))
          .map((t) => {
            const history = jobs.filter(
                (j) => j.payload.campaignId === c.id && j.payload.targetId === t.id,
              ),
              last = history.at(-1),
              rollout = rollouts.find(
                (r) =>
                  r.campaignId === c.id && r.recipeId === t.recipeId && r.tenantId === t.tenantId,
              );
            const durable = c.managed
              ? store
                  .all('campaignTarget', t.tenantId)
                  .find((x) => x.campaignId === c.id && x.targetId === t.id)
              : null;
            return {
              id: t.id,
              tenantId: t.tenantId,
              customerName: t.customerName,
              name: t.recipe.name,
              action: t.action,
              status:
                durable?.status ||
                (c.managed
                  ? 'not selected'
                  : c.status === 'cancelled'
                    ? 'cancelled'
                    : rollout
                      ? rollout.status
                      : last?.status || 'configured'),
              step: durable?.step || (rollout ? 'rings' : last?.kind || 'configuration'),
              error: durable?.error || last?.error,
              jobId: last?.id,
              rolloutId: rollout?.id,
            };
          }),
      }))
      .filter((c) => c.targets.length);
    res.json({
      customers,
      campaigns,
      jobs: jobs.slice(-100).map(({ payload, ...j }) => ({
        ...j,
        needsAttention: jobNeedsAttention({ ...j, payload }),
        recipeId: payload.recipeId,
        application: store.get('recipe', payload.recipeId, j.tenantId)?.name || 'Application',
        campaignId: payload.campaignId,
      })),
      rollouts,
      catalogue: catalogue.status(),
      counts: {
        customers: customers.filter((t) => t.id !== 'local').length,
        apps: customers.reduce((a, t) => a + t.apps, 0),
        published: customers.reduce((a, t) => a + t.published, 0),
        queued: jobs.filter((j) => ['queued', 'running'].includes(j.status)).length,
        failed: jobs.filter(jobNeedsAttention).length,
      },
    });
  });
}

test('MSP registration requires the response projector before registering routes', (t) => {
  const store = fixture(t);
  for (const buildResponses of [
    undefined,
    null,
    {},
    { job: () => {} },
    { campaignTarget: () => {} },
  ]) {
    const registered = [];
    const router = Object.fromEntries(
      ['get', 'post', 'put', 'delete'].map((method) => [method, (path) => registered.push(path)]),
    );
    assert.throws(() => registerMsp(router, { store, worker: {}, catalogue: {}, buildResponses }), {
      name: 'TypeError',
      message: 'registerMsp requires buildResponses from createBuildResponses()',
    });
    assert.deepEqual(registered, [], 'registration must fail before adding any routes');
  }
});

test('MSP response stays byte-identical and campaign target reads stay one per customer', (t) => {
  const dataDir = tempDir('console-reload-msp-'),
    store = fixture(t, dataDir),
    catalogue = { status: () => ({ status: 'idle' }) },
    worker = {},
    buildResponses = createBuildResponses(() => [
      fileURLToPath(new URL('../', import.meta.url)),
      dataDir,
      join(dataDir, 'artifacts'),
    ]),
    deps = { store, worker, catalogue, buildResponses },
    admin = { user: { role: 'admin' } };
  const seed = (count) => {
    for (const tenantId of ['a', 'b', 'hidden']) {
      store.put('tenant', { id: tenantId, name: tenantId });
      store.put('job', {
        id: tenantId + '-job',
        tenantId,
        kind: 'build',
        status: 'failed',
        payload: { recipeId: 'recipe', campaignId: 'managed', targetId: 'target-0' },
      });
      for (let i = 0; i < count; i++)
        store.put('campaignTarget', {
          id: tenantId + '-target-' + i,
          tenantId,
          campaignId: 'managed',
          targetId: 'target-' + i,
          status: i % 2 ? 'failed' : 'succeeded',
          step: 'build',
          error: i % 2 ? 'Original failure' : undefined,
        });
    }
    for (const id of ['managed', 'legacy'])
      store.put('campaign', {
        id,
        managed: id === 'managed',
        appSetName: 'Fixture',
        input: { stage: 'build' },
        status: 'active',
        targets: ['a', 'b', 'hidden'].flatMap((tenantId) =>
          Array.from({ length: count }, (_, i) => ({
            id: 'target-' + i,
            tenantId,
            customerName: tenantId,
            recipeId: 'recipe',
            recipe: { name: 'Fixture' },
            action: 'build',
          })),
        ),
      });
  };
  const run = (register, req = admin) => route(register, deps, '/api/msp', req);
  seed(1);
  const original = store.all.bind(store);
  let reads = 0;
  store.all = (kind, ...args) => {
    if (kind === 'campaignTarget') reads++;
    return original(kind, ...args);
  };
  run(registerMsp);
  assert.equal(reads, 3);
  seed(30);
  reads = 0;
  const bytes = run(registerMsp);
  assert.equal(reads, 3);
  assert.equal(bytes, run(legacyMsp));
  const scoped = { user: { role: 'operator', tenantIds: ['a', 'b'] } };
  reads = 0;
  assert.equal(run(registerMsp, scoped), run(legacyMsp, scoped));
  const target = store.get('campaignTarget', 'a-target-0');
  store.put('campaignTarget', { ...target, status: 'interrupted', error: 'New failure' });
  assert.notEqual(run(registerMsp), bytes);
  assert.equal(run(registerMsp), run(legacyMsp));
});

// Inline reference for the old attention issue/fix passes. This fixture has no other alerts.
function legacyHealthAttention(store, tenant) {
  const items = [],
    add = (item) =>
      items.push({
        customerId: tenant.id,
        customerName: tenant.name,
        ...item,
        detail: item.detail,
      });
  for (const issue of store.all('updateHealthIssue', tenant.id)) {
    if (issue.directoryId !== tenant.directoryId || !tenant.directoryId || issue.status !== 'open')
      continue;
    add({
      id: 'update-health:' + issue.id,
      kind: 'updateHealth',
      severity: 'warning',
      title: 'Updates failing on 2 devices',
      application: issue.application,
      recipeId: issue.recipeId,
      detail: 'Installer failure',
      since: issue.firstSeenAt,
      action: { type: 'page', page: 'update-health', label: 'Review' },
    });
  }
  for (const fix of store.all('updateHealthFix', tenant.id)) {
    if (
      !tenant.directoryId ||
      fix.directoryId !== tenant.directoryId ||
      fix.status !== 'proposed' ||
      Date.parse(fix.expiresAt) <= now()
    )
      continue;
    const issue = store
      .all('updateHealthIssue', tenant.id)
      .find((issue) => issue.id === fix.issueId || issue.previousId === fix.issueId);
    if (
      !issue ||
      issue.directoryId !== tenant.directoryId ||
      issue.status !== 'open' ||
      issue.fingerprint !== fix.issueFingerprint
    )
      continue;
    add({
      id: 'update-health-fix:' + fix.id,
      kind: 'updateHealth',
      severity: 'warning',
      title: 'Fix needs approval',
      application: issue.application,
      recipeId: fix.recipeId,
      detail: 'Review the same-version package fix and what stays unchanged.',
      since: fix.createdAt,
      action: { type: 'page', page: 'update-health', label: 'Review fix' },
    });
  }
  items.sort((a, b) => String(a.since || '').localeCompare(String(b.since || '')));
  return JSON.stringify({
    items,
    summary: { total: items.length, critical: 0, warning: items.length, info: 0 },
    checkedAt: '2026-10-08T12:00:00.000Z',
  });
}

test('attention response stays byte-identical and issue reads do not grow with proposed fixes', (t) => {
  const store = fixture(t),
    tenant = store.put('tenant', { id: 'customer', name: 'Fixture', directoryId: 'directory' }),
    attention = new Attention(store, { now });
  for (let i = 0; i < 24; i++)
    store.put('updateHealthIssue', {
      id: 'issue-' + i,
      previousId: 'previous-' + i,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      status: 'open',
      class: 'installer',
      deviceCount: 2,
      reportingDeviceCount: 100,
      application: 'Fixture ' + i,
      recipeId: 'recipe-' + i,
      fingerprint: 'fingerprint-' + i,
      evidenceAt: '2026-10-08T11:00:00Z',
      firstSeenAt: '2026-10-07T12:00:00Z',
    });
  const seed = (count) => {
    for (let i = 0; i < count; i++)
      store.put('updateHealthFix', {
        id: 'fix-' + i,
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        status: 'proposed',
        issueId: (i % 2 ? 'previous-' : 'issue-') + i,
        issueFingerprint: 'fingerprint-' + i,
        expiresAt: '2026-10-09T12:00:00Z',
        createdAt: '2026-10-08T11:00:00Z',
        recipeId: 'recipe-' + i,
      });
  };
  const run = () =>
    route(
      (scoped, deps) => registerAttention({ get() {} }, scoped, deps),
      { attention },
      '/attention',
      { tenant },
    );
  const original = store.all.bind(store);
  let reads = 0;
  store.all = (kind, ...args) => {
    if (kind === 'updateHealthIssue') reads++;
    return original(kind, ...args);
  };
  seed(1);
  run();
  assert.equal(reads, 1);
  seed(24);
  reads = 0;
  const bytes = run();
  assert.equal(reads, 1);
  assert.equal(bytes, legacyHealthAttention(store, tenant));
  store.put('updateHealthIssue', {
    ...store.get('updateHealthIssue', 'issue-0'),
    status: 'resolved',
  });
  assert.notEqual(run(), bytes);
  assert.equal(run(), legacyHealthAttention(store, tenant));
});
