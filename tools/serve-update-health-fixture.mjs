// Disposable browser fixture. Fake Graph only; no outbound requests or worker loop.
import express from 'express';
import { readFileSync, rmSync } from 'node:fs';
import { basename, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { tempDir } from '../test/temp.js';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { defaults, discoveryKey } from '../server/domain.js';
import { buildKey, updateMarkerId } from '../server/reuse.js';
import { effectiveSettings } from '../server/profiles.js';
import { passwordHash } from '../server/security.js';
import { UpdateHealth } from '../server/update-health.js';
import { FakeRemediationsGraph } from '../test/fake-remediations-graph.js';
import { remediationPermission } from '../server/remediations.js';
import { connectionFingerprint } from '../server/connection-identity.js';
import { saveUpdateHealthSettings } from '../server/update-health-settings.js';
const password = 'Update health fixture 2026';
const port = Number(process.env.UPDATE_HEALTH_FIXTURE_PORT || 4316);
const dataDir = tempDir('flytimp-update-health-');
const graph = new FakeRemediationsGraph();
graph.accessToken = async (tenant) =>
  'e30.' +
  Buffer.from(JSON.stringify({ roles: [remediationPermission], tid: tenant.directoryId })).toString(
    'base64url',
  ) +
  '.fixture';
const c = createApplication({
  dataDir,
  password,
  graph,
  runner: async () => {
    throw Error('Packaging is disabled in this fixture');
  },
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  platformUpdateOptions: { supported: false },
});
const tenant = c.store.put('tenant', {
  id: 'fixture-customer',
  name: 'Example customer',
  directoryId: randomUUID(),
  clientId: randomUUID(),
  connectionStatus: 'connected',
  settings: defaults,
});
c.store.put('platformSetup', { ...c.store.get('platformSetup', 'installation'), status: 'paused' });
for (const role of ['operator', 'viewer'])
  c.store.put('user', {
    id: role,
    username: role,
    name: 'Fixture ' + role,
    role,
    tenantIds: [tenant.id],
    passwordHash: passwordHash(password),
  });
c.store.put('group', {
  id: 'fixture-group',
  tenantId: tenant.id,
  groupId: randomUUID(),
  displayName: 'Example device group',
});
const at = new Date().toISOString();
const row = (deviceId, errorCode, state = 'failed', reportedAt = at) => ({
  deviceId,
  deviceName: 'Example device ' + deviceId.slice(-2),
  state,
  errorCode,
  reportedAt,
  reportedVersion: '1.0',
  freshness: 'fresh',
});
const reports = [];
for (const [index, name, rows] of [
  [
    1,
    'Example Editor',
    [
      ...Array.from({ length: 14 }, (_, i) => row('editor-' + i, '0x87D1041C')),
      row('editor-ok', 0, 'installed'),
      row('editor-unknown', 12345),
    ],
  ],
  [
    2,
    'Example Viewer',
    [
      row('viewer-01', 1603),
      row('viewer-02', 1618),
      row('viewer-old', 1603, 'failed', new Date(Date.now() - 2 * 86400000).toISOString()),
      row('viewer-dormant', 1603, 'failed', new Date(Date.now() - 20 * 86400000).toISOString()),
    ],
  ],
  [3, 'Example Archive', [row('archive-01', 1603)]],
  ...[
    'Notes',
    'Player',
    'Composer',
    'Browser',
    'Tool',
    'Database',
    'Reader',
    'Importer',
    'Recovered',
    'Publisher',
    'Approved',
  ].map((name, i) => [i + 4, 'Example ' + name, [row('case-' + i, '0x87D1041C')]]),
]) {
  const recipeId = randomUUID(),
    appId = randomUUID();
  const recipe = c.store.put('recipe', {
    id: recipeId,
    tenantId: tenant.id,
    name,
    source: 'manual',
    manualUrl: 'https://example.test/' + index + '.exe',
    architecture: 'x64',
    publisher: 'Example publisher',
    allowedHosts: ['example.test'],
    signerPattern: 'Example publisher',
    manualVersion: '2.0',
    manualType: 'exe',
    manualSha256: 'a'.repeat(64),
    iconSource: 'installer',
  });
  const release = c.store.put('release', {
    id: tenant.id + ':' + recipeId,
    tenantId: tenant.id,
    recipeId,
    version: '2.0',
    type: 'exe',
    architecture: 'x64',
    uri: recipe.manualUrl,
    discoveryKey: discoveryKey(recipe),
  });
  const old = c.store.put('build', {
    id: 'fixture-build-old-' + index,
    tenantId: tenant.id,
    recipeId,
    recipe,
    release,
    settings: effectiveSettings(tenant, recipe),
    buildKey: 'old-key-' + index,
    createdAt: new Date(Date.now() - 10 * 86400000).toISOString(),
  });
  c.store.put('build', {
    ...old,
    id: 'fixture-build-current-' + index,
    buildKey: buildKey(resolve('.'), {
      recipe,
      release,
      settings: effectiveSettings(tenant, recipe),
    }),
    createdAt: at,
  });
  c.store.put('publication', {
    id: 'fixture-publication-' + index,
    buildId: old.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId,
    recipeId,
    version: '2.0',
    updatesOnly: true,
  });
  const report = c.store.put('deploymentTelemetry', {
    id: JSON.stringify([tenant.id, appId]),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId,
    recipeId,
    name,
    requiredVersion: '2.0',
    collectedAt: at,
    complete: true,
    appStatus: 'available',
    devices: { complete: true, rows },
    users: { complete: true, rows: [] },
    assignments: { complete: true, rows: [] },
  });
  c.store.put('deploymentTelemetryHistory', { ...report, id: randomUUID() });
  reports.push(report);
}
const currentReport = reports[1];
const historicalAt = Date.parse(at) - 25 * 3600000;
const supersededReport = c.store.put('deploymentTelemetry', {
  ...currentReport,
  requiredVersion: '1.9',
  collectedAt: new Date(historicalAt).toISOString(),
  devices: {
    complete: true,
    rows: [row('viewer-previous', 1603, 'failed', new Date(historicalAt).toISOString())],
  },
});
c.store.put('deploymentTelemetryHistory', { ...supersededReport, id: randomUUID() });
new UpdateHealth(c.store, { deviceReporting: c.deviceReporting, now: () => historicalAt }).evaluate(
  tenant,
);
c.store.put('deploymentTelemetry', currentReport);
c.updateHealth.evaluate(tenant);
const superseded = c.updateHealth
  .issues(tenant)
  .find((issue) => issue.appId === currentReport.appId && issue.version === '1.9');
if (superseded?.status !== 'resolved') throw Error('Superseded fixture issue did not resolve');
const unpublished = c.store.put('updateHealthIssue', {
  ...superseded,
  id: 'fixture-unpublished',
  application: 'Example Unpublished',
  resolutionReason: 'unpublished',
  resolvedAt: at,
  deviceCount: 0,
});
const dismissed = c.updateHealth.issues(tenant).find((issue) => issue.class === 'unknown');
c.updateHealth.dismiss(tenant, dismissed.id, 'fixture');
const stale = reports[2];
c.store.put('deploymentTelemetry', {
  ...stale,
  collectedAt: new Date(Date.now() - 2 * 86400000).toISOString(),
});
c.updateHealth.evaluate(tenant);
const fixCases = {};
for (const [index, status] of /** @type {[number, string][]} */ ([
  [1, 'proposed'],
  [2, 'building'],
  [4, 'applied'],
  [5, 'failed'],
  [6, 'applied'],
  [7, 'waiting'],
  [8, 'cancelled'],
  [9, 'expired'],
  [10, 'rejected'],
  [11, 'superseded'],
  [12, 'applied'],
  [13, 'publishing'],
  [14, 'approved'],
])) {
  const issue = c.updateHealth
    .issues(tenant)
    .find(
      (issue) =>
        issue.recipeId === reports[index - 1].recipeId &&
        issue.status === 'open' &&
        issue.class !== 'transient',
    );
  const proposed = c.updateHealthFixes.propose(tenant, issue.id, 'fixture');
  const jobId = 'fixture-job-' + index;
  const fix = c.store.put('updateHealthFix', {
    ...proposed,
    status,
    autoApproved: [4, 6, 12, 13].includes(index),
    ...(status !== 'proposed'
      ? {
          approvedAt: at,
          approvedBy: 'fixture',
          expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        }
      : {}),
    ...(status === 'building'
      ? { plan: { ...proposed.plan, steps: ['rebuild', 'publish'] }, buildJobId: jobId }
      : {}),
    ...(['publishing', 'applied', 'failed'].includes(status)
      ? { buildId: 'fixture-build-current-' + index, publishJobId: jobId }
      : {}),
    ...(status === 'applied'
      ? { appliedAt: index === 6 ? new Date(Date.now() - 8 * 86400000).toISOString() : at }
      : {}),
    ...(status === 'failed'
      ? {
          error:
            'The fixture publication could not complete. Review the publish job before proposing another fix.',
        }
      : {}),
    ...(status === 'waiting'
      ? {
          blockedReason: 'Finish the current rollout before updating this package.',
          resumeStatus: 'approved',
        }
      : {}),
  });
  if (fix.buildJobId || fix.publishJobId)
    c.store.put('job', {
      id: jobId,
      tenantId: tenant.id,
      kind: status === 'building' ? 'build' : 'publish',
      status: status === 'failed' ? 'failed' : status === 'applied' ? 'succeeded' : 'running',
      createdAt: at,
      startedAt: at,
      payload: { recipeId: issue.recipeId, buildId: fix.buildId },
      ...(status === 'failed' ? { error: fix.error } : {}),
    });
  if (status === 'applied')
    c.store.put('updateHealthIssue', {
      ...issue,
      fixId: fix.id,
      fixAppliedAt: fix.appliedAt,
      ...(index === 6 ? { fixIneffective: true } : {}),
      ...(index === 12
        ? {
            status: 'resolved',
            resolvedAt: at,
            resolutionReason: 'recovered',
            resolvedAfterFix: true,
          }
        : {}),
    });
  if (index === 12) {
    const recoveredReport = reports[index - 1];
    c.store.put('deploymentTelemetry', {
      ...recoveredReport,
      devices: { complete: true, rows: [row('case-' + (index - 4), 0, 'installed')] },
    });
  }
  fixCases[index] = { issueId: issue.id, status, ineffective: index === 6 };
}
const states = ['inactive', 'needs-permission', 'blocked', 'pending', 'active', 'error'];
const fixtures = [];
for (const stateName of states) {
  const customer =
    stateName === 'active'
      ? tenant
      : c.store.put('tenant', {
          ...tenant,
          id: 'fixture-' + stateName,
          name: 'Example customer · ' + stateName,
          directoryId: randomUUID(),
        });
  if (customer.id !== tenant.id) {
    for (const kind of [
      'recipe',
      'publication',
      'group',
      'deploymentTelemetry',
      'deploymentTelemetryHistory',
    ])
      for (const row of c.store.all(kind, tenant.id))
        c.store.put(kind, {
          ...row,
          id:
            kind === 'deploymentTelemetry'
              ? JSON.stringify([customer.id, row.appId])
              : customer.id + ':' + row.id,
          tenantId: customer.id,
          directoryId: customer.directoryId,
          ...(row.recipeId ? { recipeId: customer.id + ':' + row.recipeId } : {}),
        });
    c.updateHealth.evaluate(customer);
  }
  c.store.put('permissionCheck', {
    id: customer.id,
    tenantId: customer.id,
    directoryId: customer.directoryId,
    connectionFingerprint: connectionFingerprint(customer),
    checkedAt: at,
    roles: stateName === 'needs-permission' ? [] : [remediationPermission],
  });
  if (stateName === 'inactive')
    saveUpdateHealthSettings(
      c.store,
      customer,
      {
        revision: 0,
        expectedDirectoryId: customer.directoryId,
        remediation: {
          mode: 'off',
          scope: 'targeted',
          groupIds: [],
          schedule: { kind: 'daily', interval: 1 },
        },
      },
      'fixture',
    );
  for (const report of reports)
    graph.appAssignments.set(report.appId, [
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
      },
    ]);
  if (stateName !== 'pending') await c.remediations.reconcile(customer);
  if (['active', 'blocked', 'error'].includes(stateName)) {
    const recipeId =
      customer.id === tenant.id ? reports[0].recipeId : customer.id + ':' + reports[0].recipeId;
    const markerId = updateMarkerId(c.store.get('recipe', recipeId, customer.id));
    graph.summary = { issueDetectedDeviceCount: 12, issueRemediatedDeviceCount: 5 };
    graph.states = Array.from({ length: 12 }, (_, i) => ({
      managedDevice: { id: 'editor-' + i, deviceName: 'Example device ' + i },
      detectionState: 'fail',
      remediationState: 'success',
      lastStateUpdateDateTime: at,
      preRemediationDetectionScriptOutput: JSON.stringify({
        v: 1,
        t: new Date(Date.parse(at) - 3600000).toISOString(),
        m: [{ r: markerId, s: 'f', p: 'v', v: '2.0', a: 2, c: 69050, u: at, k: '' }],
        env: { ime: 'running', gb: 42 },
        re: { n: 1, l: new Date(Date.parse(at) - 7200000).toISOString() },
      }),
      ...(i < 5
        ? {
            postRemediationDetectionScriptOutput: JSON.stringify({
              v: 1,
              t: at,
              m: [{ r: markerId, s: 'o', p: 'v', v: '2.0', a: 0, c: 0, u: at, k: at }],
              env: { ime: 'running', gb: 42 },
              re: { n: 2, l: new Date(Date.parse(at) - 1800000).toISOString() },
            }),
          }
        : {}),
    }));
    await c.remediations.collect(customer);
    if (stateName !== 'active')
      c.store.put('remediationState', {
        ...c.store.get('remediationState', customer.id),
        state: stateName,
        detail:
          stateName === 'blocked'
            ? 'The tenant requires multi-admin approval for script changes.'
            : 'Graph temporarily limited requests; a retry is scheduled.',
        blockedReason: stateName === 'blocked' ? 'approval-required' : null,
        backoffUntil: stateName === 'error' ? new Date(Date.now() + 300000).toISOString() : null,
      });
  }
  fixtures.push({ state: stateName, tenantId: customer.id });
}
for (const role of ['operator', 'viewer'])
  c.store.put('user', { ...c.store.get('user', role), tenantIds: fixtures.map((f) => f.tenantId) });
const launcher = `localStorage.setItem('factory-tenant','${tenant.id}');location.hash='update-health';
new MutationObserver(() => {
  const refresh = document.querySelector('#uh-refresh');
  if (!refresh || document.getElementById('fixture-superseded-issue')) return;
  const button = document.createElement('button');
  button.id = 'fixture-superseded-issue';
  button.type = 'button';
  button.textContent = 'Review superseded issue (resolved)';
  button.addEventListener('click', () => updateHealthIssueDrawer(${JSON.stringify(superseded.id)}));
  refresh.after(button);
  const label = document.createElement('label'); label.textContent = 'Fixture state ';
  const select = document.createElement('select'); select.id = 'fixture-state-select';
  for (const fixture of ${JSON.stringify(fixtures)}) { const option = document.createElement('option'); option.value=fixture.tenantId; option.textContent=fixture.state; option.selected=fixture.tenantId===tenantId; select.append(option); }
  select.addEventListener('change', () => { chooseCustomer(select.value); });
  label.append(select); button.after(label);
}).observe(document.body, {childList: true, subtree: true});`;
const app = express();
app.get('/', (_req, res) =>
  res
    .type('html')
    .send(
      readFileSync(resolve('public/index.html'), 'utf8').replace(
        '<script src="/app.js',
        '<script src="/update-health-fixture.js" defer></script><script src="/app.js',
      ),
    ),
);
app.get('/update-health-fixture.js', (_req, res) => res.type('js').send(launcher));
app.get('/fixture-check', (_req, res) =>
  res.json({
    graphCalls: graph.reads.length + graph.writes.length,
    networkCalls: 0,
    states: fixtures,
    fixCases,
    supersededIssueId: superseded.id,
    supersededStatus: superseded.status,
    unpublishedIssueId: unpublished.id,
  }),
);
app.use(c.app);
const server = app.listen(port, '127.0.0.1', () => {
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  console.log(
    JSON.stringify({
      port: address.port,
      url: 'http://' + address.address + ':' + address.port,
      username: 'admin',
      operator: 'operator',
      viewer: 'viewer',
      password,
      pid: process.pid,
    }),
  );
});
let closing = false;
function close() {
  if (closing) return;
  closing = true;
  c.remediations.stop();
  server.close(() => {
    c.store.close();
    // Verify the absolute deletion target is the disposable directory we created.
    const target = resolve(dataDir),
      rel = relative(resolve(tmpdir()), target);
    if (
      !rel ||
      rel.startsWith('..') ||
      !basename(target).startsWith('flytimp-update-health-') ||
      rel.includes('\\') ||
      rel.includes('/')
    )
      throw Error('Fixture cleanup target escaped temporary directory');
    rmSync(target, { recursive: true, force: true });
    process.exit(0);
  });
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
process.stdin.on('data', (chunk) => {
  if (String(chunk).trim() === 'stop') close();
});
