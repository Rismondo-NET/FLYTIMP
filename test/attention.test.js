import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Attention, compareVersions, jobNeedsAttention } from '../server/attention.js';
import { Worker } from '../server/worker.js';
import { VersionTransitions } from '../server/version-transitions.js';
import { tempDir } from './temp.js';

const H = 3600000,
  now = Date.parse('2026-09-14T12:00:00Z'),
  ago = (hours) => new Date(now - hours * H).toISOString();

test('Attention covers blocked lifecycle records and ignores stale directory records', (t) => {
  const store = new Store(join(tempDir('attention-lifecycle-'), 'db.sqlite'), { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'current' });
  const scope = { tenantId: tenant.id, directoryId: tenant.directoryId, recipeId: 'profile' };
  store.put('recipe', { id: 'profile', tenantId: tenant.id, name: 'Fixture' });
  store.put('desiredPlan', { ...scope, id: 'partial', appId: randomUUID(), status: 'partial' });
  store.put('desiredPlan', { ...scope, id: 'old', directoryId: 'old', status: 'partial' });
  store.put('vmValidationRun', { ...scope, id: 'blocked', status: 'cleanup-blocked' });
  store.put('transitionPolicy', { ...scope, id: 'policy', enabled: true, error: 'Needs review' });
  for (const [id, status, hours] of [
    ['failed', 'failed', 1],
    ['waiting', 'waiting', 25],
    ['recent', 'waiting', 1],
  ]) {
    store.put('updateHealthIssue', {
      ...scope,
      id: 'issue-' + id,
      appId: randomUUID(),
      status: 'open',
      class: 'installer',
      fingerprint: id,
      deviceCount: 1,
      evidenceAt: ago(1),
    });
    store.put('updateHealthFix', {
      ...scope,
      id,
      status,
      statusChangedAt: ago(hours),
      issueId: 'issue-' + id,
      issueFingerprint: id,
    });
  }
  store.put('customSource', {
    id: 'source',
    tenantId: tenant.id,
    mode: 'licensed',
    maintainedRecipeId: 'profile',
  });
  store.put('release', { ...scope, id: 'customer:profile', version: '2' });
  const items = new Map(new Attention(store).forTenant(tenant.id).map((item) => [item.id, item]));
  for (const id of [
    'desired-plan:partial',
    'vm-validation:blocked',
    'transition-policy:policy',
    'update-health-fix:failed',
    'update-health-fix:waiting',
    'licensed-source:source',
  ])
    assert.ok(items.has(id), id);
  assert.ok(!items.has('desired-plan:old'));
  assert.ok(!items.has('update-health-fix:recent'));
  const attention = new Attention(store);
  const updateIssue = (id, patch) => {
    const row = store.get('updateHealthIssue', 'issue-' + id, tenant.id);
    store.put('updateHealthIssue', { ...row, ...patch });
  };
  updateIssue('failed', { status: 'resolved' });
  updateIssue('waiting', { fingerprint: 'new-failure' });
  assert.ok(
    attention.forTenant(tenant.id).every((item) => !item.id.startsWith('update-health-fix:')),
  );
  updateIssue('waiting', { fingerprint: 'waiting', directoryId: 'old' });
  assert.ok(
    attention.forTenant(tenant.id).every((item) => !item.id.startsWith('update-health-fix:')),
  );
});

test('an unconnected customer still gets attention for local jobs without inventory', (t) => {
  const store = new Store(join(tempDir('attention-without-directory-'), 'db.sqlite'), {
    now: () => now,
  });
  t.after(() => store.close());
  store.put('tenant', { id: 'customer', name: 'Awaiting connection' });
  store.put('recipe', { id: 'profile', tenantId: 'customer', name: 'Fixture' });
  store.put('job', {
    id: 'failed-build',
    tenantId: 'customer',
    kind: 'build',
    status: 'failed',
    createdAt: ago(1),
    payload: { recipeId: 'profile' },
  });
  const attention = new Attention(store, { now: () => now });
  assert.ok(attention.forTenant('customer').some((item) => item.kind === 'job'));
  store.put('tenant', { ...store.get('tenant', 'customer'), directoryId: 'current-directory' });
  assert.ok(attention.forTenant('customer').some((item) => item.kind === 'job'));
  store.put('inventory', {
    id: 'customer',
    directoryId: 'old-directory',
    catalogApps: [{ id: 'stale', matches: [{ recipeId: 'profile' }] }],
  });
  assert.ok(!attention.forTenant('customer').some((item) => item.kind === 'catalog-app'));
});

for (const [reason, profile, hold] of [
  ['empty customer rings', false],
  ['Available customer rings', false],
  ['Available application rings', true],
  ['legacy customer rings with the policy then paused', false, 'paused'],
  ['legacy customer rings with a transition then started', false, 'transition'],
  ['legacy customer rings with configuration pending', false, 'configuration'],
  ['legacy customer rings with another configuration operation pending', false, 'operation'],
  ['legacy customer rings with a higher version already rolled out', false, 'higher-version'],
  ['legacy customer rings with a superseding upload then deleted', false, 'superseded'],
])
  test(`Home reports invalid rings for a rollout blocked by ${reason}`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const store = new Store(join(tempDir('rollout-rings-attention-'), 'db.sqlite'), {
      now: () => now,
    });
    try {
      let configurationPending = false;
      const deployment = {
          assertLifecycleAvailable() {
            if (configurationPending)
              throw Object.assign(Error('Fixture configuration must finish'), {
                status: 409,
                code: 'CONFIGURATION_OPERATION_PENDING',
              });
          },
        },
        worker = new Worker(store, {}, '.', '.'),
        attention = new Attention(store, { deployment }),
        ring = {
          name: 'Pilot',
          delayHours: 0,
          requireApproval: false,
          groupIds: [randomUUID()],
          intent: 'required',
          deadlineDays: 0,
        },
        template = { id: 'customer', tenantId: 'customer' },
        items = () =>
          attention.forTenant('customer').filter((row) => row.id === 'rollout-rings:upload');
      worker.transitions = new VersionTransitions(store, {}, worker);
      worker.deployment = deployment;
      store.put('tenant', { id: 'customer', directoryId: randomUUID() });
      store.put('recipe', { id: 'profile', tenantId: 'customer', name: 'Fixture' });
      const sub = store.put('subscription', {
        id: 'customer:profile',
        tenantId: 'customer',
        recipeId: 'profile',
        enabled: true,
        autoPublish: true,
        assignmentMode: hold ? undefined : 'rings',
        lastCheckedAt: ago(1),
        rings: profile ? [{ ...ring, intent: 'available' }] : null,
      });
      const publication = store.put('publication', {
        id: 'upload',
        tenantId: 'customer',
        recipeId: 'profile',
        automatic: true,
        appId: 'app',
        version: '2.0',
        createdAt: ago(1),
      });
      store.put('ringTemplate', {
        ...template,
        rings: profile
          ? [ring]
          : reason.startsWith('empty')
            ? []
            : [{ ...ring, intent: 'available' }],
      });
      worker.schedule();
      worker.schedule();
      assert.equal(store.all('rollout', 'customer').length, 0);
      assert.equal(items().length, 1);
      assert.equal(items()[0].application, 'Fixture');
      if (hold === 'paused') store.put('subscription', { ...sub, paused: true });
      if (hold === 'transition')
        store.put('versionTransition', {
          tenantId: 'customer',
          recipeId: 'profile',
          status: 'active',
        });
      if (hold === 'configuration')
        store.put('publication', {
          ...store.get('publication', publication.id),
          configurationStatus: 'pending',
        });
      if (hold === 'operation') configurationPending = true;
      if (hold === 'higher-version')
        store.put('rollout', {
          tenantId: 'customer',
          recipeId: 'profile',
          publicationId: 'manual',
          version: '3.0',
          status: 'completed',
          rings: [],
        });
      if (hold === 'superseded') {
        const newer = store.put('publication', {
          ...publication,
          id: 'newer-upload',
          version: '3.0',
        });
        worker.schedule();
        assert.equal(store.get('publication', 'upload').rolloutSupersededBy, newer.id);
        assert.equal(items().length, 0);
        store.put('publication', { ...newer, deletedAt: ago(0) });
        worker.schedule();
        assert.equal(store.get('publication', 'upload').rolloutSupersededBy, newer.id);
      }
      assert.equal(items().length, 1);
      const remaining = {
        paused: /policy.*paused/i,
        transition: /version transition.*active/i,
        configuration: /configuration.*pending/i,
        operation: /configuration.*pending/i,
        'higher-version': /3\.0.*already.*rolled out/i,
      }[hold];
      if (remaining) assert.match(items()[0].detail, remaining);
      if (profile) {
        assert.match(items()[0].detail, /application update policy.*Required/);
        assert.equal(items()[0].action.type, 'update-policy');
        store.put('subscription', { ...sub, rings: [ring] });
      } else {
        assert.match(items()[0].detail, /customer template.*Required/);
        assert.equal(items()[0].action.page, 'rings');
        store.put('ringTemplate', { ...template, rings: [ring] });
      }
      assert.equal(items().length, 0);
      worker.schedule();
      assert.equal(store.get('publication', 'upload').rolloutRingsBlockedAt, undefined);
      if (hold === 'higher-version') assert.equal(store.all('rollout', 'customer').length, 1);
      else if (remaining) assert.equal(store.all('rollout', 'customer').length, 0);
      else assert.equal(store.all('rollout', 'customer')[0].publicationId, 'upload');
      assert.equal(items().length, 0);
    } finally {
      store.close();
    }
  });

test('one attention predicate excludes issue ownership, retry waiting, sweeps and Intune waiting', () => {
  const failed = { kind: 'discover', status: 'failed', payload: {} };
  assert.equal(jobNeedsAttention(failed), true);
  assert.equal(jobNeedsAttention({ ...failed, status: 'interrupted' }), true);
  for (const fields of [
    { sourceIssueId: 'customer:profile' },
    { sourceIssueFingerprint: 'fingerprint' },
    { dismissedAt: ago(1) },
    { status: 'queued', retry: { state: 'waiting' } },
    { kind: 'retire', payload: { sweep: true } },
    { status: 'recovered' },
    {
      kind: 'assign',
      payload: { inheritance: true },
      status: 'queued',
      verification: { state: 'waiting' },
    },
    {
      kind: 'assign',
      payload: { inheritance: true },
      status: 'running',
      verification: { state: 'checking' },
    },
  ])
    assert.equal(jobNeedsAttention({ ...failed, ...fields }), false, JSON.stringify(fields));
});
test('Home shows one visible source condition with confirmed-version evidence and hides its jobs', () => {
  const store = new Store(join(tempDir('source-home-attention-'), 'db.sqlite'), { now: () => now });
  try {
    store.put('tenant', { id: 'customer', directoryId: '' });
    store.put('subscription', {
      id: 'customer:profile',
      tenantId: 'customer',
      recipeId: 'profile',
      enabled: true,
      autoBuild: true,
    });
    store.put('recipe', { id: 'profile', tenantId: 'customer', name: 'Fixture' });
    store.put('sourceIssue', {
      id: 'customer:profile',
      tenantId: 'customer',
      recipeId: 'profile',
      class: 'rate-limited',
      host: 'example.test',
      occurrences: 2,
      scheduledOccurrences: 2,
      firstSeenAt: ago(25),
      lastSuccessAt: ago(48),
      lastGoodVersion: '1.2.3',
    });
    for (const id of ['night-one', 'night-two'])
      store.put('job', {
        id,
        tenantId: 'customer',
        kind: 'discover',
        status: 'failed',
        sourceIssueId: 'customer:profile',
        payload: { recipeId: 'profile' },
      });
    const attention = new Attention(store, { now: () => now });
    const rows = attention
      .forTenant('customer')
      .filter((r) => ['source-issue', 'job'].includes(r.kind));
    assert.equal(rows.length, 1);
    assert.match(rows[0].detail, /Automatic updates for Fixture are on hold at 1\.2\.3/);
    assert.match(rows[0].detail, /The source temporarily limited.*Source checks will continue\./);
    store.put('sourceIssue', {
      ...store.get('sourceIssue', 'customer:profile'),
      lastSuccessAt: ago(23),
    });
    assert.equal(
      attention.forTenant('customer').filter((r) => r.kind === 'source-issue').length,
      0,
    );
  } finally {
    store.close();
  }
});
test('source attention sends ISO evidence fields for client localization and honest decision guidance', () => {
  const store = new Store(join(tempDir('source-attention-local-time-'), 'db.sqlite'), {
    now: () => now,
  });
  try {
    store.put('tenant', { id: 'customer', directoryId: '' });
    store.put('recipe', { id: 'profile', tenantId: 'customer', name: 'Fixture' });
    for (const [kind, title] of [
      ['decision', 'Fixture: review installer settings'],
      ['configuration', 'Fixture: review the source setup'],
    ]) {
      store.put('sourceIssue', {
        id: 'customer:profile',
        tenantId: 'customer',
        recipeId: 'profile',
        class: kind,
        occurrences: 1,
        firstSeenAt: ago(1),
        lastSuccessAt: ago(48),
        lastGoodVersion: '1.2.3',
      });
      const row = new Attention(store, { now: () => now })
        .forTenant('customer')
        .find((r) => r.kind === 'source-issue');
      assert.equal(row.title, title);
      assert.equal(row.sourceIssue.firstSeenAt, ago(1));
      assert.equal(row.sourceIssue.lastSuccessAt, ago(48));
      assert.equal(row.sourceIssue.class, kind);
      assert.doesNotMatch(row.detail, /UTC|\d{2}:\d{2}|keeps retrying|1 checks/);
    }
  } finally {
    store.close();
  }
});
function fixture() {
  const store = new Store(join(tempDir('factory-attention-'), 'db.sqlite'), { now: () => now });
  const tenant = store.put('tenant', {
    id: 'a',
    name: 'Customer A',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  store.put('tenant', {
    id: 'b',
    name: 'Customer B',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  const recipe = store.put('recipe', {
    id: 'chrome',
    tenantId: 'a',
    name: 'Chrome',
    publisher: 'Google',
    profileName: 'Default',
  });
  const permissions = {
    view: () => ({
      checkedAt: ago(1),
      error: null,
      results: [
        { permission: 'Group.Read.All', required: true, status: 'granted' },
        {
          permission: 'Mail.Send',
          required: false,
          featureLabel: 'Email notifications',
          status: 'missing',
        },
      ],
    }),
  };
  const statusAutomation = {
    targets: () => [{ appId: 'app-2', recipeId: 'chrome', version: '2.0' }],
    summaries: () => [
      {
        appId: 'app-2',
        collectedAt: ago(2),
        figures: { reporting: 100, installed: 70, failed: 25 },
      },
    ],
    view: () => ({ enabled: true, failing: [] }),
  };
  return {
    store,
    tenant,
    recipe,
    attention: new Attention(store, { permissions, statusAutomation, now: () => now }),
  };
}

test('version comparison handles numeric segments and longer versions', () => {
  assert.equal(compareVersions('141.0.7390.54', '140.0.7339.81'), 1);
  assert.equal(compareVersions('1.10', '1.9'), 1);
  assert.equal(compareVersions('2.0', '2.0.0'), 0);
  assert.equal(compareVersions('26.03', '26.3.1'), -1);
});
test('update health scripts Home attention provides a next step without raw service errors', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  f.store.put('remediationState', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    state: 'error',
    detail: '<raw Graph error>',
    statusChangedAt: ago(2),
  });
  const item = f.attention.forTenant(f.tenant.id).find((item) => item.kind === 'remediation');
  assert.match(item.detail, /Open Update health Settings/);
  assert.doesNotMatch(item.detail, /raw Graph error/);
});
test('update health attention uses singular for one device and plural otherwise', () => {
  const f = fixture();
  try {
    const issue = f.store.put('updateHealthIssue', {
      id: 'a:app-a:installer:2.0',
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: 'app-a',
      recipeId: f.recipe.id,
      application: 'Example application',
      class: 'installer',
      classTitle: 'Installer failure',
      status: 'open',
      deviceCount: 1,
      reportingDeviceCount: 10,
      firstSeenAt: ago(1),
      evidenceAt: ago(1),
    });
    const title = () =>
      f.attention.forTenant(f.tenant.id).find((item) => item.kind === 'updateHealth').title;
    assert.equal(title(), 'Updates failing on 1 device');
    for (const deviceCount of [2, 10]) {
      f.store.put('updateHealthIssue', { ...issue, deviceCount });
      assert.equal(title(), `Updates failing on ${deviceCount} devices`);
    }
    const lastSeenAt = ago(2);
    f.store.put('updateHealthIssue', {
      ...issue,
      deviceCount: 0,
      evidenceAt: ago(0),
      lastSeenAt,
    });
    const waiting = f.attention.forTenant(f.tenant.id).find((item) => item.kind === 'updateHealth');
    assert.equal(waiting.title, 'Updates awaiting recovery confirmation');
    assert.equal(waiting.severity, 'info');
    assert.match(waiting.detail, /24 hours since the last failure sighting/);
    assert.equal(waiting.since, lastSeenAt);
    f.store.put('updateHealthIssue', { ...issue, deviceCount: 0, evidenceStale: true });
    const stale = f.attention.forTenant(f.tenant.id).find((item) => item.kind === 'updateHealth');
    assert.equal(stale.title, 'Update recovery needs fresh evidence');
    assert.match(stale.detail, /Open the device report to collect from Intune/);
    f.store.put('updateHealthIssue', {
      ...issue,
      class: 'waiting',
      deviceCount: 0,
      evidenceStale: true,
    });
    assert.equal(
      f.attention.forTenant(f.tenant.id).some((item) => item.id === 'update-health:' + issue.id),
      false,
    );
  } finally {
    f.store.close();
  }
});

test('stale update evidence follows other warnings and keeps its order when evidence age changes', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  f.attention.statusAutomation.view = () => ({
    enabled: true,
    failing: [{ lastRunAt: ago(2), lastError: 'Collection failed' }],
  });
  const save = (id, evidenceAt) =>
    f.store.put('updateHealthIssue', {
      id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: id,
      recipeId: f.recipe.id,
      class: 'detection',
      status: 'open',
      deviceCount: 1,
      reportingDeviceCount: 1,
      firstSeenAt: ago(900),
      evidenceAt,
    });
  save('missing', undefined);
  save('older', ago(800));
  save('newer', ago(80));
  const warnings = (items) =>
    items.filter((item) => item.severity === 'warning').map((item) => item.id);
  const expected = [
    'status-collection',
    'permissions',
    'update-health:missing',
    'update-health:newer',
    'update-health:older',
  ];
  assert.deepEqual(warnings(f.attention.forTenant(f.tenant.id)), expected);
  save('newer', ago(1000));
  assert.deepEqual(warnings(f.attention.forUser({ role: 'admin' }).items), [
    'status-collection',
    'status-collection',
    'permissions',
    'permissions',
    'update-health:missing',
    'update-health:newer',
    'update-health:older',
  ]);
});

test('vulnerability attention opens risk details rather than linking back to the application', () => {
  const f = fixture();
  try {
    f.attention.riskInsight = {
      findings: () => [
        {
          recipeId: 'chrome',
          product: 'Chrome',
          version: '2.0',
          severity: 'warning',
          exploited: [{ cve: 'CVE-2026-111' }],
          cves: [],
          checkedAt: ago(1),
        },
      ],
    };
    const item = f.attention.forTenant('a').find((i) => i.kind === 'risk');
    assert.deepEqual(item.action, { type: 'page', page: 'risk', label: 'Review risk details' });
  } finally {
    f.store.close();
  }
});

test('failures are grouped per application and task, with the first failure as the waiting time', () => {
  const f = fixture();
  try {
    for (const [id, hours] of [
      ['j1', 10],
      ['j2', 4],
    ])
      f.store.put('job', {
        id,
        tenantId: 'a',
        kind: 'build',
        status: 'failed',
        error: 'Download failed',
        payload: { recipeId: 'chrome' },
        finishedAt: ago(hours),
      });
    f.store.put('job', {
      id: 'dismissed',
      tenantId: 'a',
      kind: 'discover',
      status: 'failed',
      dismissedAt: ago(1),
      payload: { recipeId: 'chrome' },
      finishedAt: ago(1),
    });
    f.store.put('job', {
      id: 'upload',
      tenantId: 'a',
      kind: 'publish',
      status: 'failed',
      uploadAttempted: true,
      error: 'Lost response',
      payload: { recipeId: 'chrome' },
      finishedAt: ago(3),
    });
    const items = f.attention.forTenant('a'),
      builds = items.filter((i) => i.kind === 'job' && i.title === 'Package build failed');
    assert.equal(builds.length, 1);
    assert.match(builds[0].detail, /^2 failed attempts/);
    assert.equal(builds[0].since, ago(10));
    assert.equal(builds[0].action.id, 'j2');
    assert.equal(items.find((i) => i.title === 'Upload needs verification').severity, 'critical');
    assert.equal(
      items.some((i) => i.action?.id === 'dismissed'),
      false,
    );
    assert.deepEqual(
      items.map((i) => i.severity),
      [...items.map((i) => i.severity)].sort(
        (x, y) =>
          ['critical', 'warning', 'info'].indexOf(x) - ['critical', 'warning', 'info'].indexOf(y),
      ),
    );
  } finally {
    f.store.close();
  }
});

test('stopped deployments, approvals that are due, paused rings and failing installations need attention', () => {
  const f = fixture();
  try {
    f.store.put('job', {
      id: 'flow-job',
      tenantId: 'a',
      kind: 'build',
      status: 'failed',
      payload: { recipeId: 'chrome', guidedId: 'flow' },
      finishedAt: ago(5),
    });
    f.store.put('deploymentFlow', {
      id: 'flow',
      tenantId: 'a',
      recipeId: 'chrome',
      status: 'attention',
      error: 'Build failed',
    });
    const ring = (name, extra) => ({
      name,
      target: 'allDevices',
      groupIds: [],
      excludeGroupIds: [],
      intent: 'required',
      delayHours: 24,
      requireApproval: true,
      deadlineDays: 0,
      status: 'pending',
      ...extra,
    });
    f.store.put('rollout', {
      id: 'due',
      tenantId: 'a',
      recipeId: 'chrome',
      version: '2.0',
      status: 'active',
      createdAt: ago(30),
      rings: [
        ring('Pilot', { status: 'assigned', assignedAt: ago(26), requireApproval: false }),
        ring('Broad'),
      ],
    });
    f.store.put('rollout', {
      id: 'waiting',
      tenantId: 'a',
      recipeId: 'chrome',
      version: '2.0',
      status: 'active',
      createdAt: ago(30),
      rings: [
        ring('Pilot', { status: 'assigned', assignedAt: ago(2), requireApproval: false }),
        ring('Broad'),
      ],
    });
    const items = f.attention.forTenant('a');
    assert.equal(items.filter((i) => i.kind === 'flow').length, 1);
    assert.equal(
      items.some((i) => i.action?.id === 'flow-job'),
      false,
      'the job is shown through its deployment',
    );
    assert.deepEqual(
      items.filter((i) => i.kind === 'approval').map((i) => i.id),
      ['approval:due:1'],
    );
    assert.equal(items.find((i) => i.kind === 'failures').severity, 'critical');
    assert.match(items.find((i) => i.kind === 'failures').detail, /25% of 100/);
    assert.equal(items.find((i) => i.kind === 'permissions').severity, 'warning');
  } finally {
    f.store.close();
  }
});

test('available updates appear unless automatic updates will release them soon', () => {
  const f = fixture();
  try {
    f.store.put('publication', {
      id: 'p',
      tenantId: 'a',
      recipeId: 'chrome',
      appId: 'app-2',
      version: '140.0.1',
      createdAt: ago(100),
    });
    f.store.put('release', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      version: '141.0.2',
      checkedAt: ago(2),
    });
    assert.match(f.attention.forTenant('a').find((i) => i.kind === 'update').title, /141\.0\.2/);
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'update'),
      false,
      'recently found and handled automatically',
    );
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      paused: true,
    });
    assert.match(
      f.attention.forTenant('a').find((i) => i.kind === 'update').title,
      /updates paused/,
    );
    f.store.put('release', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      version: '140.0.1',
      checkedAt: ago(2),
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'update'),
      false,
    );
  } finally {
    f.store.close();
  }
});

test('the all-customers view only includes customers the operator can access', () => {
  const f = fixture();
  try {
    f.store.put('recipe', { id: 'b-app', tenantId: 'b', name: 'Other', publisher: 'Vendor' });
    f.store.put('job', {
      id: 'b-job',
      tenantId: 'b',
      kind: 'discover',
      status: 'failed',
      payload: { recipeId: 'b-app' },
      finishedAt: ago(1),
    });
    const scoped = f.attention.forUser({ role: 'operator', tenantIds: ['a'] });
    assert.equal(
      scoped.items.some((i) => i.customerId === 'b'),
      false,
    );
    assert.ok(scoped.items.every((i) => i.customerId === 'a'));
    assert.ok(
      f.attention
        .forUser({ role: 'admin', tenantIds: ['*'] })
        .items.some((i) => i.customerId === 'b'),
    );
  } finally {
    f.store.close();
  }
});
test('an update-only line that outruns the installation app is flagged, because new devices still get the old version', () => {
  const f = fixture();
  try {
    const pub = (version, updatesOnly, hours) =>
      f.store.put('publication', {
        id: 'p-' + version + updatesOnly,
        tenantId: 'a',
        recipeId: 'chrome',
        appId: 'app-' + version + updatesOnly,
        version,
        updatesOnly,
        createdAt: ago(hours),
      });
    pub('140.0', false, 100);
    pub('141.0', true, 2);
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'rings',
      updatePurpose: 'update',
    });
    const item = f.attention.forTenant('a').find((i) => i.kind === 'install-behind');
    assert.match(item.title, /New devices still get 140.0/);
    assert.deepEqual(item.action, {
      type: 'update-policy',
      id: 'chrome',
      label: 'Review update policy',
    });
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'rings',
      updatePurpose: 'follow',
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'install-behind'),
      false,
      'following deployments updates both existing purposes',
    );
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'rings',
      updatePurpose: 'install',
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'install-behind'),
      false,
      'uploading new versions as installation apps brings that line forward',
    );
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: 'p-140.0false',
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'install-behind'),
      false,
      'inheriting from the installation app keeps that line current',
    );
    // An automation record saved before the upload choice existed pins nothing, so it reaches both deployments.
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'install-behind'),
      false,
      'a policy saved before the upload choice existed updates both deployments',
    );
    // One reviewed source still covers one deployment, so the other one is named as left behind.
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: 'p-141.0true',
    });
    assert.match(
      f.attention.forTenant('a').find((i) => i.kind === 'install-behind').title,
      /New devices still get 140.0/,
    );
  } finally {
    f.store.close();
  }
});
test('an installation-only policy flags the update deployment left behind and clears after both are included', () => {
  const f = fixture();
  try {
    const update = f.store.put('publication', {
      id: 'copilot-update',
      tenantId: 'a',
      recipeId: 'chrome',
      appId: 'update-app',
      version: '1.1.23',
      updatesOnly: true,
      createdAt: ago(100),
    });
    const install = f.store.put('publication', {
      id: 'copilot-install',
      tenantId: 'a',
      recipeId: 'chrome',
      appId: 'install-app',
      version: '1.1.26',
      updatesOnly: false,
      createdAt: ago(2),
    });
    const sub = f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: install.id,
    });
    const item = f.attention.forTenant('a').find((i) => i.kind === 'update-behind');
    assert.match(item.title, /Update-only app stays at 1\.1\.23/);
    assert.match(item.detail, /installation app is at 1\.1\.26/);
    assert.match(item.detail, /saved policy does not update it/);
    assert.deepEqual(item.action, {
      type: 'update-policy',
      id: 'chrome',
      label: 'Review update policy',
    });
    f.store.put('subscription', {
      ...sub,
      inheritanceSources: { install: install.id, update: update.id },
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'update-behind'),
      false,
      'a policy covering both purposes can catch up without a scope warning',
    );
    f.store.put('subscription', { ...sub, inheritanceSources: { install: install.id } });
    assert.ok(
      f.attention.forTenant('a').some((i) => i.kind === 'update-behind'),
      'all-deployment policies only cover their reviewed sources',
    );
    for (const assignmentMode of ['rings', 'none']) {
      f.store.put('subscription', {
        ...sub,
        assignmentMode,
        inheritanceSources: null,
        updatePurpose: 'install',
      });
      assert.ok(f.attention.forTenant('a').some((i) => i.kind === 'update-behind'));
      f.store.put('subscription', {
        ...sub,
        assignmentMode,
        inheritanceSources: null,
        updatePurpose: 'follow',
      });
      assert.equal(
        f.attention.forTenant('a').some((i) => i.kind === 'update-behind'),
        false,
      );
    }
    f.store.put('subscription', { ...sub, inheritanceSources: null });
    f.store.put('publication', { ...update, version: '1.1.26' });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'update-behind'),
      false,
      'equal versions do not claim the update app is behind',
    );
    f.store.put('publication', { ...update, deletedAt: ago(1) });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'update-behind'),
      false,
      'retired deployments do not need scope warnings',
    );
  } finally {
    f.store.close();
  }
});

test('an older installation assignment source still covers the installation purpose', () => {
  const f = fixture();
  try {
    for (const [id, version, updatesOnly, hours] of [
      ['source', '140.0', false, 100],
      ['install', '141.0', false, 50],
      ['update', '142.0', true, 2],
    ])
      f.store.put('publication', {
        id,
        tenantId: 'a',
        recipeId: 'chrome',
        appId: id,
        version,
        updatesOnly,
        createdAt: ago(hours),
      });
    f.store.put('subscription', {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: 'source',
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'install-behind'),
      false,
    );
  } finally {
    f.store.close();
  }
});

test('a new version uploaded without assignments is flagged while an older version of the same deployment still delivers', () => {
  const f = fixture();
  try {
    const pub = (id, version, updatesOnly, hours) =>
      f.store.put('publication', {
        id,
        tenantId: 'a',
        recipeId: 'chrome',
        appId: 'app-' + id,
        version,
        updatesOnly,
        createdAt: ago(hours),
      });
    pub('old-install', '140.0', false, 100);
    pub('new-install', '141.0', false, 2);
    pub('old-update', '140.0', true, 100);
    const inventory = (apps) =>
      f.store.put('inventory', {
        id: 'a',
        tenantId: 'a',
        directoryId: f.store.get('tenant', 'a').directoryId,
        checkedAt: ago(1),
        apps,
        catalogApps: [],
      });
    inventory([
      { id: 'app-old-install', assigned: true },
      { id: 'app-new-install', assigned: false },
      { id: 'app-old-update', assigned: true },
    ]);
    const sub = (extra) =>
      f.store.put('subscription', {
        id: 'a:chrome',
        tenantId: 'a',
        recipeId: 'chrome',
        enabled: true,
        autoBuild: true,
        autoPublish: true,
        assignmentMode: 'none',
        ...extra,
      });
    sub();
    const items = f.attention.forTenant('a').filter((i) => i.kind === 'unassigned');
    assert.equal(items.length, 1, 'only the deployment whose newest app is unassigned is reported');
    assert.match(items[0].title, /141\.0 is uploaded but not assigned/);
    assert.match(items[0].detail, /still delivers 140\.0/);
    assert.deepEqual(items[0].action, {
      type: 'update-policy',
      id: 'chrome',
      label: 'Review update policy',
    });
    // Nothing to say while Intune has not been read, when the new app is assigned, or when no older version delivers.
    inventory([
      { id: 'app-old-install', assigned: true },
      { id: 'app-new-install', assigned: false, assignmentKnown: false },
    ]);
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'unassigned'),
      false,
      'an unread assignment state is not reported as unassigned',
    );
    inventory([
      { id: 'app-old-install', assigned: true },
      { id: 'app-new-install', assigned: true },
    ]);
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'unassigned'),
      false,
    );
    inventory([
      { id: 'app-old-install', assigned: false },
      { id: 'app-new-install', assigned: false },
    ]);
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'unassigned'),
      false,
      'a deployment nobody receives yet is not a regression',
    );
    // A policy that writes assignments answers for itself, and an inventory from another directory is not used.
    inventory([
      { id: 'app-old-install', assigned: true },
      { id: 'app-new-install', assigned: false },
    ]);
    sub({ assignmentMode: 'rings' });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'unassigned'),
      false,
    );
    sub();
    f.store.put('inventory', {
      id: 'a',
      tenantId: 'a',
      directoryId: 'other-directory',
      checkedAt: ago(1),
      apps: [
        { id: 'app-new-install', assigned: false },
        { id: 'app-old-install', assigned: true },
      ],
      catalogApps: [],
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'unassigned'),
      false,
    );
  } finally {
    f.store.close();
  }
});
test('a Keep up to date source without assignments is flagged while an older app of the same deployment still carries them', () => {
  const f = fixture();
  try {
    const pub = (id, version, updatesOnly, hours) =>
      f.store.put('publication', {
        id,
        tenantId: 'a',
        recipeId: 'chrome',
        appId: 'app-' + id,
        version,
        updatesOnly,
        createdAt: ago(hours),
      });
    pub('old-update', '140.0', true, 100);
    pub('new-update', '141.0', true, 30);
    pub('new-install', '141.0', false, 2);
    const inventory = (apps) =>
      f.store.put('inventory', {
        id: 'a',
        tenantId: 'a',
        directoryId: f.store.get('tenant', 'a').directoryId,
        checkedAt: ago(1),
        apps,
        catalogApps: [],
      });
    inventory([
      { id: 'app-old-update', assigned: true },
      { id: 'app-new-update', assigned: false },
      { id: 'app-new-install', assigned: true },
    ]);
    const sub = {
      id: 'a:chrome',
      tenantId: 'a',
      recipeId: 'chrome',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritanceSources: { install: 'new-install', update: 'new-update' },
      inheritanceBehavior: 'preserve',
      inheritancePolicyId: 'p',
    };
    f.store.put('subscription', sub);
    const items = f.attention.forTenant('a').filter((i) => i.kind === 'source-unassigned');
    assert.equal(items.length, 1, 'only the deployment whose source has no assignments');
    assert.match(items[0].title, /update-only versions arrive without assignments/);
    assert.match(
      items[0].detail,
      /copies assignments from 141\.0, which has none, while 140\.0 still carries them/,
    );
    assert.deepEqual(items[0].action, {
      type: 'update-policy',
      id: 'chrome',
      label: 'Review update policy',
    });
    // Nothing to report once the source is the app that carries the deployment, or when nothing older does.
    f.store.put('subscription', {
      ...sub,
      inheritanceSources: { ...sub.inheritanceSources, update: 'old-update' },
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'source-unassigned'),
      false,
    );
    f.store.put('subscription', sub);
    inventory([
      { id: 'app-old-update', assigned: false },
      { id: 'app-new-update', assigned: false },
      { id: 'app-new-install', assigned: true },
    ]);
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'source-unassigned'),
      false,
      'a deployment nobody receives is not reported here',
    );
    inventory([
      { id: 'app-old-update', assigned: true },
      { id: 'app-new-update', assigned: false, assignmentKnown: false },
    ]);
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'source-unassigned'),
      false,
      'an unread assignment state is not reported',
    );
  } finally {
    f.store.close();
  }
});
test('an app Microsoft already maintains in the Intune catalogue is pointed out instead of deployed twice', () => {
  const f = fixture();
  try {
    f.store.put('inventory', {
      id: 'a',
      tenantId: 'a',
      directoryId: f.store.get('tenant', 'a').directoryId,
      checkedAt: ago(1),
      apps: [],
      catalogApps: [
        {
          id: 'cat-1',
          name: 'Chrome',
          publisher: 'Google',
          version: '141.0',
          assigned: true,
          source: 'enterprise-app-catalog',
          matches: [{ recipeId: 'chrome', name: 'Chrome' }],
        },
      ],
    });
    const offer = f.attention.forTenant('a').find((i) => i.kind === 'catalog-app');
    assert.match(offer.title, /already has Chrome/);
    assert.equal(offer.severity, 'info');
    f.store.put('publication', {
      id: 'own',
      tenantId: 'a',
      recipeId: 'chrome',
      appId: 'app-own',
      version: '140.0',
      createdAt: ago(50),
    });
    assert.match(
      f.attention.forTenant('a').find((i) => i.kind === 'catalog-app').detail,
      /install over each other/,
    );
    f.store.put('inventory', {
      id: 'a',
      tenantId: 'a',
      directoryId: 'other-directory',
      checkedAt: ago(1),
      apps: [],
      catalogApps: [
        { id: 'cat-1', name: 'Chrome', publisher: 'Google', matches: [{ recipeId: 'chrome' }] },
      ],
    });
    assert.equal(
      f.attention.forTenant('a').some((i) => i.kind === 'catalog-app'),
      false,
      'an inventory from another directory is not used',
    );
  } finally {
    f.store.close();
  }
});

test('a broken running-application setting links to Settings → Package defaults', (t) => {
  const store = new Store(join(tempDir('attention-running-app-'), 'db.sqlite'), { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'current' });
  store.put('runningAppPolicy', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    revision: -1,
  });
  const item = new Attention(store, { now: () => now })
    .forTenant(tenant.id)
    .find((entry) => entry.id === 'running-app-setting');
  assert.deepEqual(item?.action, {
    type: 'page',
    page: 'settings/package-defaults',
    label: 'Repair setting',
  });
});
