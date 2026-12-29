import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fixEligibility, updateHealthFixKinds } from '../server/update-health-fixes.js';
import { fixFixture } from './update-health-fixes-fixture.js';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';
import { passwordHash } from '../server/security.js';

const day = 86400000;
test('eligibility matrix fails closed and produces exactly the reviewed same-version plans', (t) => {
  const f = fixFixture(t);
  const context = f.context();
  const check = (issue = f.issue, ctx = context, tenant = f.tenant) =>
    fixEligibility(tenant, issue, ctx);
  assert.equal(Object.keys(updateHealthFixKinds).length, 1);
  assert.deepEqual(check().plan.steps, ['rebuild', 'publish']);
  assert.deepEqual(
    check(f.issue, { ...context, rebuildPreview: { ...f.preview, current: true } }).plan.steps,
    ['publish'],
  );
  for (const [reason, issue, ctx, tenant] of [
    ['directory-changed', f.issue, context, { ...f.tenant, directoryId: 'other' }],
    ['directory-changed', { ...f.issue, directoryId: 'other' }],
    [
      'directory-changed',
      f.issue,
      { ...context, settings: { ...context.settings, directoryId: 'other' } },
    ],
    [
      'workflow-off',
      f.issue,
      { ...context, settings: { ...context.settings, fixWorkflow: 'off' } },
    ],
    ...['resolved', 'dismissed'].map((status) => ['issue-not-open', { ...f.issue, status }]),
    ['evidence-stale', { ...f.issue, evidenceStale: true }],
    ['no-current-failures', { ...f.issue, deviceCount: 0 }],
    ...[
      'invalid',
      new Date(f.now() - day).toISOString(),
      new Date(f.now() + 300001).toISOString(),
    ].map((evidenceAt) => ['evidence-stale', { ...f.issue, evidenceAt }]),
    ...['transient', 'environment', 'reboot'].map((className) => [
      'class-not-repairable',
      { ...f.issue, class: className },
    ]),
    ['publication-unavailable', f.issue, { ...context, publication: null }],
    ...[
      { deletedAt: 'now' },
      { appId: '' },
      { buildId: '' },
      { appId: 'other' },
      { recipeId: 'other' },
      { directoryId: 'other' },
    ].map((patch) => [
      'publication-unavailable',
      f.issue,
      { ...context, publication: { ...context.publication, ...patch } },
    ]),
    ['recipe-unavailable', f.issue, { ...context, recipe: null }],
    ['published-build-unavailable', f.issue, { ...context, publishedBuild: null }],
    [
      'release-unavailable',
      f.issue,
      { ...context, rebuildPreview: { ...f.preview, version: null } },
    ],
    [
      'newer-version-available',
      f.issue,
      { ...context, rebuildPreview: { ...f.preview, version: '3.0' } },
    ],
    ['issue-version-changed', { ...f.issue, version: '1.0' }],
    [
      'release-check-required',
      f.issue,
      { ...context, rebuildPreview: { ...f.preview, requiresDiscovery: true } },
    ],
    [
      'package-current',
      f.issue,
      { ...context, latestBuild: f.old, rebuildPreview: { ...f.preview, current: true } },
    ],
  ]) {
    const result = check(issue, ctx || context, tenant || f.tenant);
    assert.equal(result.eligible, false, reason);
    assert.equal(result.reason, reason);
    assert.equal(result.plan, null);
  }
  for (const className of ['detection', 'installer', 'timeout', 'unknown'])
    assert.equal(check({ ...f.issue, class: className }).eligible, true);
});

test('automatic eligibility respects class, all publishing policies, pause, locks, effectiveness and seven-day loop protection', (t) => {
  const f = fixFixture(t),
    ctx = f.context();
  for (const mode of ['current', 'rings', 'upload', 'build', 'check', 'off', 'custom']) {
    const result = fixEligibility(f.tenant, f.issue, {
      ...ctx,
      policy: { ...ctx.policy, mode, paused: false },
    });
    assert.equal(result.autoEligible, ['current', 'rings'].includes(mode), mode);
  }
  for (const [patch, issue, reason] of [
    [{}, { ...f.issue, class: 'installer' }, 'class-requires-review'],
    [{ policy: { mode: 'current', paused: true } }, f.issue, 'updates-paused'],
    [{ blockedReason: 'Rollout active' }, f.issue, 'Rollout active'],
    [{}, { ...f.issue, fixIneffective: true }, 'fix-ineffective'],
    [
      {
        appliedFixes: [
          {
            ...f.issue,
            issueFingerprint: f.issue.fingerprint,
            status: 'applied',
            appliedAt: new Date(f.now() - 7 * day + 1).toISOString(),
          },
        ],
      },
      f.issue,
      'recent-fix-applied',
    ],
  ])
    assert.equal(fixEligibility(f.tenant, issue, { ...ctx, ...patch }).autoReason, reason);
  for (const patch of [
    { appliedAt: new Date(f.now() - 7 * day).toISOString() },
    { issueFingerprint: 'other' },
    { appId: 'other' },
    { directoryId: 'other' },
  ]) {
    const applied = {
      ...f.issue,
      issueFingerprint: f.issue.fingerprint,
      status: 'applied',
      appliedAt: new Date(f.now()).toISOString(),
      ...patch,
    };
    assert.equal(
      fixEligibility(f.tenant, f.issue, { ...ctx, appliedFixes: [applied] }).autoEligible,
      true,
    );
  }
});

for (const workflow of ['off', 'approve-first', 'auto-apply'])
  test('proposal workflow ' + workflow + ' is audited and unique', (t) => {
    const f = fixFixture(t, workflow);
    if (workflow === 'off') {
      assert.throws(f.propose, { status: 409 });
      assert.equal(f.store.all('updateHealthFix').length, 0);
      return;
    }
    const fix = f.propose();
    assert.equal(fix.status, workflow === 'auto-apply' ? 'approved' : 'proposed');
    assert.equal(fix.autoApproved, workflow === 'auto-apply');
    assert.match(fix.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(Date.parse(fix.expiresAt) - f.now(), (fix.autoApproved ? 7 : 14) * day);
    assert.equal(f.propose().id, fix.id);
    const event = f.store.events(f.tenant.id)[0];
    assert.equal(event.action, 'updateHealth.fix.proposed');
    assert.equal(event.detail.workflow, workflow);
    assert.equal(event.detail.autoApproved, fix.autoApproved);
    assert.equal(f.store.events(f.tenant.id).length, 1);
    assert.equal(recordKinds.has('updateHealthFix'), true);
    assert.equal(volatileRecordKinds.has('updateHealthFix'), false);
  });

test('auto-apply falls back to a proposal with a plain reason and manual approval remains possible', (t) => {
  const f = fixFixture(t, 'auto-apply');
  f.block('Another task needs to finish');
  const proposed = f.propose();
  assert.equal(proposed.status, 'proposed');
  assert.equal(proposed.autoReason, 'Another task needs to finish');
  const approved = f.service.approve(f.tenant, proposed.id, 'operator', f.expected);
  assert.equal(approved.autoApproved, false);
  assert.equal(approved.approvedBy, 'operator');
  assert.equal(approved.status, 'approved');
  assert.equal(f.store.events(f.tenant.id)[0].action, 'updateHealth.fix.approved');
});

test('decisions check fingerprint, directory, revision, input review, expiry and allowed states', (t) => {
  const f = fixFixture(t),
    fix = f.propose();
  for (const action of ['approve', 'reject', 'cancel']) {
    for (const patch of [
      { expectedFingerprint: 'old' },
      { expectedDirectoryId: 'old' },
      { expectedRevision: 99 },
    ])
      assert.throws(
        () => f.service[action](f.tenant, fix.id, 'operator', { ...f.expected, ...patch }),
        { status: 409 },
      );
  }
  f.preview.revision = 'c'.repeat(64);
  assert.throws(
    () => f.service.approve(f.tenant, fix.id, 'operator', f.expected),
    /Package inputs changed/,
  );
  f.preview.revision = fix.plan.rebuildRevision;
  const rejected = f.service.reject(f.tenant, fix.id, 'operator', f.expected);
  assert.equal(rejected.status, 'rejected');
  assert.equal(f.store.events(f.tenant.id)[0].action, 'updateHealth.fix.rejected');
  assert.throws(() => f.service.approve(f.tenant, fix.id, 'operator', f.expected), { status: 409 });
  const again = f.propose();
  const approved = f.service.approve(f.tenant, again.id, 'operator', f.expected);
  assert.throws(() => f.service.reject(f.tenant, approved.id, 'operator', f.expected), {
    status: 409,
  });
  assert.equal(f.service.cancel(f.tenant, approved.id, 'operator', f.expected).status, 'cancelled');
  assert.equal(f.store.events(f.tenant.id)[0].action, 'updateHealth.fix.cancelled');
  const expired = f.propose();
  f.advance(14 * day);
  assert.throws(() => f.service.approve(f.tenant, expired.id, 'operator', f.expected), /expired/);
});

test('rekeyed issue IDs are treated as opaque and keep their active fix', (t) => {
  const f = fixFixture(t),
    fix = f.propose();
  f.store.remove('updateHealthIssue', f.issue.id);
  const changed = f.store.put('updateHealthIssue', {
    ...f.issue,
    id: 'new_opaque~token',
    previousId: f.issue.id,
  });
  assert.equal(f.service.propose(f.tenant, changed.id, 'operator').id, fix.id);
  assert.equal(f.service.approve(f.tenant, fix.id, 'operator', f.expected).status, 'approved');
  f.store.put('tenant', { ...f.tenant, directoryId: 'new-directory' });
  assert.throws(() => f.service.cancel(f.tenant, fix.id, 'operator', f.expected), { status: 409 });
});

test('fix API enforces roles, customer scope and stale reviews and includes eligibility in issue detail', async (t) => {
  const f = fixFixture(t);
  const c = createApplication({
    dataDir: tempDir('update-health-fix-api-'),
    password: 'testing password 123',
    deviceReportingOptions: { now: f.now },
    updateHealthOptions: { now: f.now },
    updateHealthFixOptions: { now: f.now },
  });
  for (const kind of [
    'tenant',
    'recipe',
    'build',
    'publication',
    'updateHealthIssue',
    'updateHealthPolicy',
    'subscription',
  ])
    for (const value of f.store.all(kind)) c.store.put(kind, value);
  c.worker.packageRevisions.rebuildPreview = () => ({ ...f.preview });
  const hash = passwordHash('testing password 123');
  for (const role of ['operator', 'viewer'])
    c.store.put('user', {
      id: role,
      username: role,
      role,
      tenantIds: [f.tenant.id],
      passwordHash: hash,
    });
  c.store.put('tenant', { ...f.tenant, id: 'customer-b' });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    c.store.close();
  });
  let cookie = '',
    csrf = '';
  const request = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  const login = async (username) => {
    const res = await request('/login', 'POST', { username, password: 'testing password 123' });
    assert.equal(res.status, 200);
    cookie = res.headers.get('set-cookie').split(';')[0];
    csrf = res.body.csrf;
  };
  const path = '/tenants/customer-a/update-health/issues/' + encodeURIComponent(f.issue.id);
  await login('viewer');
  assert.equal((await request(path)).body.eligibility.eligible, true);
  assert.equal((await request(path + '/fixes', 'POST', f.expected)).status, 403);
  await login('operator');
  assert.equal(
    (await request(path + '/fixes', 'POST', { ...f.expected, expectedFingerprint: 'old' })).status,
    409,
  );
  const proposed = await request(path + '/fixes', 'POST', f.expected);
  assert.equal(proposed.status, 201);
  const fixPath = '/tenants/customer-a/update-health/fixes/' + proposed.body.id;
  assert.equal((await request(path)).body.fix.id, proposed.body.id);
  for (const role of ['viewer', 'operator', 'admin']) {
    await login(role);
    for (const action of ['approve', 'reject', 'cancel']) {
      if (role === 'viewer')
        assert.equal((await request(fixPath + '/' + action, 'POST', f.expected)).status, 403);
      else {
        assert.equal(
          (
            await request(fixPath + '/' + action, 'POST', {
              ...f.expected,
              expectedFingerprint: 'old',
            })
          ).status,
          409,
        );
        assert.equal(
          (
            await request(
              fixPath.replace('customer-a', 'customer-b') + '/' + action,
              'POST',
              f.expected,
            )
          ).status,
          404,
        );
      }
    }
  }
  await login('operator');
  assert.equal(
    (
      await request(
        '/tenants/customer-b/update-health/issues/' + encodeURIComponent(f.issue.id) + '/fixes',
        'POST',
        f.expected,
      )
    ).status,
    404,
  );
  assert.equal((await request(fixPath + '/approve', 'POST', f.expected)).body.status, 'approved');
  c.store.put('tenant', { ...f.tenant, directoryId: 'changed-directory' });
  assert.equal((await request(fixPath + '/cancel', 'POST', f.expected)).status, 409);
  assert.ok(c.store.events(f.tenant.id).some((e) => e.action === 'updateHealth.fix.approved'));
});
