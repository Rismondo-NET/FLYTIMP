import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { DeviceReporting, normalizeUserStatuses } from '../server/device-reporting.js';
import { Deployment } from '../server/deployment.js';
import { Troubleshooting } from '../server/troubleshooting.js';
import { runningAppWaitingView } from '../server/running-app-waiting.js';
import { updateMarkerId } from '../server/reuse.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';

export function troubleshootingFixture() {
  let now = Date.parse('2026-09-11T12:00:00Z');
  const dir = tempDir('factory-investigation-'),
    store = new Store(join(dir, 'test.db'), { now: () => now }),
    graph = new FakeDeploymentGraph();
  const tenant = store.put('tenant', { id: 'customer-a', directoryId: randomUUID() }),
    appId = randomUUID(),
    deviceId = randomUUID(),
    at = () => new Date(now).toISOString();
  graph.add(tenant.id, appId, 'Investigation <script>bad()</script>');
  const reporting = new DeviceReporting(store, graph, { now: () => now }),
    service = new Troubleshooting(
      store,
      { deviceReporting: reporting, graph, deployment: new Deployment(store, graph) },
      { now: () => now },
    );
  const report = {
    id: JSON.stringify([tenant.id, appId]),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId,
    sequence: 1,
    name: 'Test application',
    source: 'Intune report',
    requiredVersion: '2.0',
    collectedAt: at(),
    complete: true,
    appStatus: 'available',
    devices: {
      rows: [
        {
          id: 'row',
          deviceId,
          userId: 'user1',
          reportedAt: at(),
          collectedAt: at(),
          state: 'failed',
          reportedVersion: '1.0',
          errorHex: '0x87D1041C',
        },
      ],
      complete: true,
      pages: 1,
    },
    users: { rows: [], independent: true, complete: true },
    assignments: { rows: [], complete: true },
  };
  const save = () => {
    store.put('deploymentTelemetry', report);
    store.put('deploymentTelemetryHistory', { ...report, id: 'history' });
  };
  save();
  return {
    store,
    graph,
    tenant,
    appId,
    deviceId,
    report,
    service,
    at,
    save,
    advance: (ms) => (now += ms),
    close: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const setup = (t) => {
  const f = troubleshootingFixture();
  t.after(f.close);
  return f;
};
const finding = (data, code) => data.findings.find((f) => f.code === code);
test('troubleshooting names a skipped user-context deployment when no row has a work account', (t) => {
  const f = setup(t);
  f.report.installContext = 'user';
  const [initial] = f.report.devices.rows;
  const skipped = { ...initial, state: 'notApplicable', userId: '', errorHex: null };
  f.report.devices.rows = [skipped];
  f.save();
  let data = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.equal(finding(data, 'no-signed-in-user')?.title, 'No signed-in work account');
  assert.equal(finding(data, 'not-applicable'), undefined);
  f.report.devices.rows.push({ ...skipped, userId: 'real-user' });
  f.save();
  data = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.equal(finding(data, 'no-signed-in-user'), undefined);
  assert.ok(finding(data, 'not-applicable'));
});
test('every deterministic conclusion links evidence and detection remains a hypothesis', (t) => {
  const f = setup(t),
    d = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.equal(finding(d, 'error-0X87D1041C').level, 'confirmed');
  assert.equal(d.evidence.find((e) => e.kind === 'failure-class').data.class, 'detection');
  assert.equal(finding(d, 'detection-mismatch').level, 'hypothesis');
  for (const x of d.findings) {
    assert.ok(x.evidence.length);
    assert.ok(x.nextStep && x.effect);
    for (const id of x.evidence) assert.ok(d.evidence.some((e) => e.id === id));
  }
  assert.equal(f.graph.writes.length, 0);
});
test('waiting and remediation evidence stay scoped to the selected device, directory and package', (t) => {
  const f = setup(t);
  const scope = { tenantId: f.tenant.id, directoryId: f.tenant.directoryId };
  const recipe = {
    id: 'profile',
    ...scope,
    name: 'Fixture',
    source: 'evergreen',
    evergreenName: 'fixture',
  };
  const version = f.report.requiredVersion;
  f.store.put('recipe', recipe);
  f.store.put('publication', {
    ...scope,
    id: 'publication',
    appId: f.appId,
    recipeId: recipe.id,
    version,
  });
  f.store.put('updateHealthWaiting', {
    ...scope,
    id: f.report.id,
    reportId: f.report.id,
    appId: f.appId,
    recipeId: recipe.id,
    version,
    evidenceAt: f.at(),
    deviceCount: 102,
    devices: [
      { deviceId: f.deviceId, since: f.at() },
      ...Array.from({ length: 101 }, (_, i) => ({ deviceId: 'other-' + i, since: f.at() })),
    ],
  });
  const remediation = f.store.put('remediationEvidence', {
    ...scope,
    id: f.tenant.id + ':' + f.deviceId,
    markersAt: f.at(),
    markers: [
      { markerId: updateMarkerId(recipe), version, state: 'failed', phase: 'verify', exitCode: 1 },
    ],
    waits: [{ markerId: updateMarkerId(recipe), version, at: f.at(), reason: 'defer-interval' }],
  });
  const waiting = runningAppWaitingView(f.store, f.tenant, f.store.now())[0];
  assert.equal(waiting.deviceCount, 102);
  assert.equal(waiting.devices.length, 100);
  assert.equal(waiting.devicesTruncated, true);
  assert.match(
    waiting.devices.find((device) => device.deviceId === f.deviceId).reason,
    /next prompt/,
  );
  let investigation = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.ok(finding(investigation, 'update-waiting'));
  assert.ok(finding(investigation, 'package-marker'));
  assert.match(
    investigation.evidence.find((e) => e.kind === 'update-waiting').data.reason,
    /next prompt/,
  );
  assert.ok(
    investigation.evidence.some(
      (e) => e.kind === 'remediation-marker' && e.data.state === 'waiting',
    ),
  );
  f.store.put('remediationEvidence', { ...remediation, directoryId: 'other' });
  investigation = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.equal(finding(investigation, 'package-marker'), undefined);
  assert.equal(investigation.evidence.find((e) => e.kind === 'update-waiting').data.reason, null);
});
test('stale, contradictory and absent observations never become a current confirmed outcome', (t) => {
  const f = setup(t);
  f.advance(2 * 86400000);
  let d = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.equal(finding(d, 'error-0X87D1041C').level, 'hypothesis');
  f.report.collectedAt = f.at();
  f.report.devices.rows.push({
    ...f.report.devices.rows[0],
    reportedAt: f.at(),
    state: 'installed',
    errorHex: null,
  });
  f.save();
  d = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.equal(finding(d, 'installed-observed').level, 'hypothesis');
  assert.match(finding(d, 'report-uncertain').title, /conflict/);
  f.store.put('deploymentTelemetry', { ...f.report, devices: { rows: [], complete: true } });
  d = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.ok(finding(d, 'missing-device'));
});
test('unknown errors preserve raw codes without fabricated semantics, user aggregate cannot establish device outcome', (t) => {
  const f = setup(t);
  f.report.devices.rows[0].errorHex = '0xDEADBEEF';
  f.report.users.rows = normalizeUserStatuses(
    [
      {
        UserId: 'user1',
        InstalledCount: '100',
        FailedCount: '0',
        NotInstalledCount: '0',
        NotApplicableCount: '0',
        PendingInstallCount: '0',
      },
    ],
    { tenantId: f.tenant.id, appId: f.appId, collectedAt: f.at() },
  );
  f.save();
  const d = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.match(finding(d, 'error-0XDEADBEEF').explanation, /No verified explanation/);
  assert.equal(finding(d, 'user-scope-user1').level, 'unavailable');
});
test('multiple assignment intents, exclusion and filters remain unresolved without membership evidence', async (t) => {
  const f = setup(t);
  f.graph.assignments.set(f.tenant.id + ':' + f.appId, [
    {
      id: 'a',
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
    {
      id: 'b',
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
        groupId: randomUUID(),
      },
    },
    {
      id: 'c',
      intent: 'uninstall',
      target: {
        '@odata.type': '#microsoft.graph.groupAssignmentTarget',
        groupId: randomUUID(),
        deviceAndAppManagementAssignmentFilterId: randomUUID(),
      },
    },
  ]);
  const d = await f.service.inspect(f.tenant, f.appId, f.deviceId, 'actor');
  assert.equal(finding(d, 'targeting-unresolved').level, 'unavailable');
  assert.equal(d.evidence.find((e) => e.kind === 'assignments').data.rows.length, 3);
  assert.equal(f.graph.writes.length, 0);
});
test('rollout approval and pause are confirmed control-plane conditions without asserting device membership', (t) => {
  const f = setup(t);
  f.store.put('rollout', {
    id: 'roll',
    tenantId: f.tenant.id,
    appId: f.appId,
    status: 'paused',
    rings: [
      { name: 'Pilot', status: 'assigned' },
      { name: 'Production', status: 'pending', requireApproval: true, groupIds: ['unresolved'] },
    ],
  });
  const d = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.match(finding(d, 'approval-roll').explanation, /membership/);
  assert.ok(finding(d, 'paused-roll'));
});
test('dependency failure correlation uses actual dependency report and retains uncertainty', async (t) => {
  const f = setup(t),
    dep = randomUUID();
  f.graph.add(f.tenant.id, dep);
  f.graph.relations.set(f.tenant.id + ':' + f.appId, [
    {
      '@odata.type': '#microsoft.graph.mobileAppDependency',
      sourceId: f.appId,
      targetId: dep,
      dependencyType: 'autoInstall',
    },
  ]);
  f.store.put('deploymentTelemetry', {
    ...f.report,
    id: JSON.stringify([f.tenant.id, dep]),
    appId: dep,
  });
  const d = await f.service.inspect(f.tenant, f.appId, f.deviceId, 'actor');
  assert.equal(finding(d, 'dependency-' + dep).level, 'hypothesis');
});
test('review 1: waiting dependency is not presented as a failure cause', async (t) => {
  const f = setup(t),
    dep = randomUUID();
  f.graph.add(f.tenant.id, dep);
  f.graph.relations.set(f.tenant.id + ':' + f.appId, [
    {
      '@odata.type': '#microsoft.graph.mobileAppDependency',
      sourceId: f.appId,
      targetId: dep,
      dependencyType: 'autoInstall',
    },
  ]);
  f.store.put('deploymentTelemetry', {
    ...f.report,
    id: JSON.stringify([f.tenant.id, dep]),
    appId: dep,
    devices: {
      ...f.report.devices,
      rows: f.report.devices.rows.map((r) => ({ ...r, errorHex: '0x80070642' })),
    },
  });
  const d = await f.service.inspect(f.tenant, f.appId, f.deviceId, 'actor');
  assert.equal(
    finding(d, 'dependency-' + dep),
    undefined,
    'waiting dependency creates no failure hypothesis',
  );
});
test('read permissions and reconnection reject stale-directory evidence and asynchronous collection', async (t) => {
  const f = setup(t);
  f.graph.request = async () => {
    throw Object.assign(Error('secret=https://token.invalid'), { status: 403 });
  };
  const d = await f.service.inspect(f.tenant, f.appId, f.deviceId, 'actor');
  assert.ok(finding(d, 'configuration-unavailable'));
  assert.ok(!JSON.stringify(d).includes('token.invalid'));
  f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
  assert.throws(() => f.service.investigate(f.tenant, f.appId, f.deviceId), /directory changed/);
  assert.throws(
    () => f.service.investigate(f.store.get('tenant', f.tenant.id), f.appId, f.deviceId),
    /not found/,
  );
});
test('support evidence is allowlisted, reviewed, scoped, bounded, single-upload and expires', (t) => {
  const f = setup(t),
    r = f.service.request(
      f.tenant,
      f.appId,
      f.deviceId,
      { expectedDirectoryId: f.tenant.directoryId, expiresHours: 1, confirm: true },
      'operator',
    );
  const raw = {
    schemaVersion: 1,
    requestId: r.id,
    appId: f.appId,
    deviceId: f.deviceId,
    collectedAt: f.at(),
    password: 'secret',
    rawLog: 'private',
    observations: [
      {
        kind: 'detection',
        observedAt: f.at(),
        source: 'ime-log',
        result: 'failed',
        userName: 'private',
        artifactSha256: 'A'.repeat(64),
      },
    ],
  };
  const p = f.service.preview(f.tenant, r.id, raw);
  assert.ok(!JSON.stringify(p).includes('private'));
  assert.equal(p.bundle.observations[0].artifactSha256, 'a'.repeat(64));
  assert.throws(
    () =>
      f.service.upload(
        f.tenant,
        r.id,
        { bundle: raw, revision: 'b'.repeat(64), confirm: true },
        'operator',
      ),
    /preview changed/,
  );
  assert.throws(
    () => f.service.preview(f.tenant, r.id, { ...raw, deviceId: 'other' }),
    /designated/,
  );
  assert.throws(
    () => f.service.preview(f.tenant, r.id, { ...raw, rawLog: 'x'.repeat(65537) }),
    /64 KiB/,
  );
  const saved = f.service.upload(
    f.tenant,
    r.id,
    { bundle: raw, revision: p.revision, confirm: true },
    'operator',
  );
  assert.equal(saved.actor, 'operator');
  assert.equal(
    finding(f.service.investigate(f.tenant, f.appId, f.deviceId), 'support-' + saved.id).level,
    'hypothesis',
  );
  assert.throws(
    () =>
      f.service.upload(
        f.tenant,
        r.id,
        { bundle: raw, revision: p.revision, confirm: true },
        'operator',
      ),
    /already/,
  );
  f.advance(3600001);
  f.service.purge();
  assert.equal(f.store.all('troubleshootingSupportBundle').length, 0);
  assert.equal(f.store.all('troubleshootingSupportRequest').length, 0);
});
test('support collection rejects impossible timestamps and executable fields never survive preview', (t) => {
  const f = setup(t),
    r = f.service.request(
      f.tenant,
      f.appId,
      f.deviceId,
      { expectedDirectoryId: f.tenant.directoryId, expiresHours: 1, confirm: true },
      'operator',
    );
  const raw = {
    schemaVersion: 1,
    requestId: r.id,
    appId: f.appId,
    deviceId: f.deviceId,
    collectedAt: f.at(),
    observations: [
      {
        kind: 'installer',
        source: 'psadt-log',
        result: 'unknown',
        observedAt: '2030-01-01T00:00:00Z',
        command: 'powershell.exe',
      },
    ],
  };
  assert.throws(() => f.service.preview(f.tenant, r.id, raw), /timestamps/);
  raw.observations[0].observedAt = f.at();
  assert.ok(!JSON.stringify(f.service.preview(f.tenant, r.id, raw)).includes('powershell'));
});
test('version differences do not order vendor versions and ring delay uses actual predecessor assignment', (t) => {
  const f = setup(t);
  f.report.devices.rows[0].reportedVersion = '3.0';
  f.save();
  f.store.put('rollout', {
    id: 'delayed',
    tenantId: f.tenant.id,
    appId: f.appId,
    status: 'active',
    createdAt: '2026-09-01T00:00:00Z',
    rings: [
      { status: 'assigned', assignedAt: f.at() },
      { status: 'pending', delayHours: 24, requireApproval: false },
    ],
  });
  const d = f.service.investigate(f.tenant, f.appId, f.deviceId);
  assert.match(finding(d, 'version-difference').explanation, /does not order/);
  assert.match(finding(d, 'delay-delayed').explanation, /2026-09-12T12:00:00.000Z/);
});
test('customer reconnection during configuration reads cannot persist evidence under the new connection', async (t) => {
  const f = setup(t),
    request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const response = await request(...args);
    f.store.put('tenant', { ...f.tenant, directoryId: 'new-directory' });
    return response;
  };
  await assert.rejects(
    f.service.inspect(f.tenant, f.appId, f.deviceId, 'actor'),
    /directory changed/,
  );
  assert.equal(f.store.all('troubleshootingConfiguration').length, 0);
});
test('current unpublished configuration and denied reads have explicit, sourced conditions', async (t) => {
  const f = setup(t);
  f.graph.appsByTenant.get(f.tenant.id + ':' + f.appId).publishingState = 'processing';
  let d = await f.service.inspect(f.tenant, f.appId, f.deviceId, 'actor');
  assert.equal(finding(d, 'content-not-ready').level, 'confirmed');
  f.graph.request = async () => {
    throw Object.assign(Error('Denied'), { status: 403 });
  };
  d = await f.service.inspect(f.tenant, f.appId, f.deviceId, 'actor');
  assert.equal(finding(d, 'configuration-permission').level, 'confirmed');
});
test('mounted API enforces roles, customer scope and expected directory', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const tenant = f.store.put('tenant', {
      ...f.store.get('tenant', 'local'),
      id: 'lab',
      directoryId: randomUUID(),
    }),
    appId = randomUUID(),
    deviceId = randomUUID(),
    at = new Date().toISOString();
  f.store.put('deploymentTelemetry', {
    id: JSON.stringify([tenant.id, appId]),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId,
    collectedAt: at,
    devices: { rows: [{ deviceId, reportedAt: at, state: 'failed' }], complete: true },
    users: { rows: [], complete: true },
    assignments: { rows: [], complete: false },
  });
  const path = `/tenants/lab/troubleshooting/${appId}/devices/${deviceId}`;
  assert.equal((await f.api(path)).status, 200);
  assert.equal(
    (
      await f.api(path + '/support', 'POST', {
        expectedDirectoryId: 'wrong',
        expiresHours: 1,
        confirm: true,
      })
    ).status,
    409,
  );
  f.store.put('user', { ...f.store.get('user', 'admin'), role: 'viewer' });
  assert.equal(
    (
      await f.api(path + '/support', 'POST', {
        expectedDirectoryId: tenant.directoryId,
        expiresHours: 1,
        confirm: true,
      })
    ).status,
    403,
  );
  assert.equal((await f.api(path)).status, 200);
  f.store.put('user', { ...f.store.get('user', 'admin'), tenantIds: ['local'] });
  assert.equal((await f.api(path)).status, 404);
});
