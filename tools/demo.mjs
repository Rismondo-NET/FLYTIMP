// Standalone, disposable console. Never start the scheduler or delivery workers.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { buildKey, buildKeyInputs } from '../server/reuse.js';
import { effectiveSettings } from '../server/profiles.js';
import { Setup } from '../server/setup.js';
import { dismissRunningAppNotice, runningAppBuildPayload } from '../server/running-app-settings.js';
import { tempDir } from '../test/temp.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
import { FakeSoftwareDiscoveryGraph } from '../test/software-discovery-fixture.js';
import { deviceReportingFixture } from '../test/device-reporting-fixture.js';
import { notificationConfigFixture } from '../test/notifications-fixture.js';

// This process only accepts inbound connections. Fail before even resolving a host.
/** @returns {never} */
function offline() {
  console.error('Demo blocked outbound network access.');
  throw Error('This demo is offline. Use the sample data.');
}
Socket.prototype.connect = offline;
dgram.createSocket = offline;
const lookup = dns.lookup;
dns.lookup = new Proxy(lookup, {
  apply(target, self, args) {
    if (args[0] !== '127.0.0.1') offline();
    return Reflect.apply(target, self, args);
  },
});
for (const resolver of [
  dns,
  dns.promises,
  dns.Resolver.prototype,
  dns.promises.Resolver.prototype,
]) {
  for (const key of Object.getOwnPropertyNames(resolver)) {
    if (key.startsWith('resolve') || key === 'reverse' || key === 'lookupService')
      Reflect.set(resolver, key, offline);
  }
}
dns.promises.lookup = offline;
globalThis.fetch = offline;
syncBuiltinESMExports();
const { createApplication } = await import('../server/index.js');
const { ringBreakerEvidence } = await import('../server/ring-failure-breaker.js');
const { changePassword } = await import('../server/passwords.js');
const port = Number(process.env.PORT ?? 5180);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw Error('Choose a PORT between 0 and 65535.');
/** @type {import('node:http').Server | undefined} */
let server;
// Also stops while the sample data still loads, so nothing stays behind.
function stop() {
  if (!server) process.exit(0);
  server.close(() => process.exit(0));
  server.closeAllConnections();
}
// A terminal and npm can both forward the same interrupt during store cleanup.
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('SIGHUP', stop);
process.once('disconnect', stop);
const dataDir = tempDir('flytimp-demo-');
process.on('exit', () => rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
const password = randomUUID();
const start = Date.now();
const ago = (minutes) => new Date(start - minutes * 60000).toISOString();
const graph = new FakeDeploymentGraph();
const request = graph.request.bind(graph);
const customers = new Map();
graph.credentials = (t) => ({ directoryId: t.directoryId });
graph.groupSnapshot = async (t) => ({ items: customers.get(t.id).groups, pages: 1 });
graph.request = async (t, path, ...args) => {
  const { software, report, installations } = customers.get(t.id);
  const managed = path.match(/\/deviceManagement\/managedDevices(?:\/([^/?]+))?(\/detectedApps)?/);
  if (managed) {
    const [, deviceId, inventory] = managed;
    if (!deviceId) return { value: software.devices };
    if (inventory)
      return { value: software.apps.filter((app) => installations.get(app.id).has(deviceId)) };
    return software.devices.find((d) => d.id === deviceId);
  }
  if (path.endsWith('/sendMail')) {
    if (args[1].message.toRecipients[0].emailAddress.address === 'archive@example.invalid')
      throw Object.assign(Error('Retired mailbox'), { status: 404 });
    return {};
  }
  if (path.includes('/detectedApps')) {
    const result = await software.request(t, path, ...args);
    const app = software.apps.find((a) => path.includes('/' + a.id + '/managedDevices'));
    return app
      ? { value: result.value.filter((d) => installations.get(app.id).has(d.id)) }
      : result;
  }
  if (path.includes('/reports/')) return report.graph.request(t, path, ...args);
  if (/deviceEnrollmentConfigurations|assignmentFilters/.test(path)) return { value: [] };
  return request(t, path, ...args);
};
const ids = [
  'Google.Chrome',
  'Mozilla.Firefox',
  'Microsoft.VisualStudioCode',
  '7zip.7zip',
  'Notepad++.Notepad++',
  'VideoLAN.VLC',
  'Git.Git',
  'Microsoft.PowerToys',
  'PuTTY.PuTTY',
  'WinSCP.WinSCP',
];
// Only this disposable, offline installation sees the sample versions.
const names = [
  'Google Chrome',
  'Mozilla Firefox',
  'Visual Studio Code',
  '7-Zip',
  'Notepad++',
  'VLC media player',
  'Git',
  'PowerToys',
  'PuTTY',
  'WinSCP',
];
mkdirSync(join(dataDir, 'catalogue'));
writeFileSync(
  join(dataDir, 'catalogue/winget.json'),
  JSON.stringify({
    provider: 'winget',
    updatedAt: ago(0),
    items: ids.map((id, i) => ({
      id,
      name: names[i],
      publisher: id.split('.')[0],
      version: `1.0.${i + 1}`,
    })),
  }),
);
const demo = createApplication({
  dataDir,
  graph,
  password: randomUUID(),
  runner: async () => {
    throw Error('Windows operations are unavailable in this demo.');
  },
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  deviceReportingOptions: {
    sleep: async () => {},
    download: async (url) => {
      const [customer, filename] = new URL(url).pathname.slice(1).split('/');
      return customers.get(customer).report.options.download('/' + filename);
    },
  },
  riskOptions: {
    sleep: async () => {},
    fetch: async (url) => {
      const releases = String(url).endsWith('/firefox')
        ? [
            { name: '154', eolFrom: ago(2 * 24 * 60).slice(0, 10) },
            { name: '155', isEol: false },
          ]
        : [];
      return Response.json({
        vulnerabilities: [],
        startIndex: 0,
        resultsPerPage: 0,
        totalResults: 0,
        result: { releases },
      });
    },
  },
});
const { store } = demo;
const root = fileURLToPath(new URL('../', import.meta.url));
const inputs = buildKeyInputs(root);
process.prependListener('exit', () => store.close());
changePassword(
  store,
  dataDir,
  { ...store.get('user', 'admin'), name: 'Demo administrator' },
  password,
  { actor: 'system' },
);
store.put('platformSetup', {
  id: 'installation',
  status: 'completed',
  tenantId: 'contoso',
  revision: 1,
  step: 7,
  completed: [],
  skipped: [],
});
const setup = new Setup(store, root, dataDir, false);
for (const key of setup.optionalTasks()) setup.dismiss(key, 'admin');
const local = store.get('tenant', 'local');
const seeds = store.all('recipe', 'local');
for (const recipe of seeds) store.remove('recipe', recipe.id);
store.remove('tenant', 'local');
for (const entry of demo.catalogue.entries) {
  entry.iconUrl = '';
  entry.iconStatus = 'missing';
}
// The same managed device IDs connect report exports, inventory and device lookup.
async function collectResults(tenant, app, slot, healthy) {
  const { software, report, installations } = customers.get(tenant.id);
  const installed = new Set();
  installations.set(app.id, installed);
  report.rows = [];
  report.userRows = [];
  for (const [index, device] of software.devices.entries()) {
    const failure = !healthy && index === slot ? [0x87d1041c, 0x80070070][slot] : undefined;
    const pending =
      !(healthy && slot === 0) && (index === 14 - slot || (slot === 0 && index === 13));
    const state = failure ? 'failed' : pending ? 'pendingInstall' : 'installed';
    if (state === 'installed') installed.add(device.id);
    const identity = {
      ApplicationId: app.id,
      UserId: device.userId,
      UserName: device.userName,
      UserPrincipalName: device.userPrincipalName,
    };
    report.rows.push({
      ...identity,
      DeviceId: device.id,
      DeviceName: device.deviceName,
      AppVersion: app.displayVersion,
      AppInstallState: state,
      InstallState: state,
      ErrorCode: failure ? String(failure | 0) : '',
      LastModifiedDateTime: device.lastSyncDateTime,
    });
    report.userRows.push({
      ...identity,
      InstalledCount: Number(state === 'installed'),
      FailedCount: Number(state === 'failed'),
      PendingInstallCount: Number(pending),
      NotInstalledCount: 0,
      NotApplicableCount: 0,
    });
  }
  software.apps.push({
    id: app.id,
    displayName: app.displayName,
    publisher: app.publisher,
    version: app.displayVersion,
    deviceCount: installed.size,
    platform: 'windows',
  });
  await demo.deviceReporting.collect(tenant, app.id, 'admin');
}
async function seed(tenantId, name) {
  const healthy = tenantId === 'fabrikam';
  const firstAssigned = healthy ? 2 : 0;
  const tenant = store.put('tenant', {
    ...local,
    id: tenantId,
    name: name + ' · Demo',
    directoryId: randomUUID(),
    clientId: randomUUID(),
    authType: 'certificate',
    connectionStatus: 'connected',
  });
  const groups = ['Pilot devices', 'Office devices'].map((displayName) => ({
    id: randomUUID(),
    displayName,
    securityEnabled: true,
  }));
  const software = new FakeSoftwareDiscoveryGraph(),
    report = deviceReportingFixture({ now: ago(5) });
  customers.set(tenantId, { software, report, groups, installations: new Map() });
  software.devices = Array.from({ length: 15 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return {
      id: randomUUID(),
      deviceName: name.slice(0, 3).toUpperCase() + '-DEMO-' + number,
      userId: randomUUID(),
      userName: 'Demo user ' + number,
      userPrincipalName: tenantId + '-' + number + '@example.invalid',
      operatingSystem: 'Windows',
      managedDeviceOwnerType: 'company',
      lastSyncDateTime: ago(5 + index * 2),
    };
  });
  const reportRequest = report.graph.request;
  report.graph.request = async (...args) => {
    const result = await reportRequest(...args);
    if (result.url) result.url = result.url.replace('.net/', '.net/' + tenantId + '/');
    return result;
  };
  await demo.worker.groupDirectory.refresh(tenant, { actor: 'admin' });
  const rings = groups.map((g, i) => ({
    name: g.displayName,
    target: 'groups',
    groupIds: [g.id],
    intent: 'required',
    deadlineDays: 0,
    delayHours: i * 24,
    requireApproval: !!i,
  }));
  store.put('ringTemplate', { id: tenantId, tenantId, rings });
  software.apps = [];
  for (const [i, id] of ids.entries()) {
    await new Promise(setImmediate); // Lets Ctrl+C through.
    const entry = demo.catalogue.get('winget', id);
    const seed = seeds.find((s) => s.name === entry.name || entry.name.includes(s.name));
    const recipe = store.put('recipe', {
      ...(seed ?? {
        source: 'winget',
        wingetId: id,
        signerPattern: entry.publisher,
        allowedHosts: [],
        downloadPolicy: 'source-verified',
        name: entry.name,
        publisher: entry.publisher,
        architecture: 'x64',
        installContext: 'system',
        profileName: 'Default',
        isDefaultProfile: true,
      }),
      id: randomUUID(),
      tenantId,
      iconUrl: '',
      iconSource: 'installer',
      installMode: 'automatic',
      uninstallMode: 'automatic',
    });
    const recipeId = recipe.id,
      createdAt = ago((healthy ? 1920 : 135) + i * 42);
    const release = { version: entry.version, type: i === 0 ? 'msi' : 'exe', architecture: 'x64' };
    store.put('release', {
      ...release,
      id: tenantId + ':' + recipeId,
      tenantId,
      recipeId,
      checkedAt: ago(10),
    });
    store.put('subscription', {
      id: tenantId + ':' + recipeId,
      tenantId,
      recipeId,
      enabled: true,
      autoBuild: false,
      autoPublish: false,
      assignmentMode: 'none',
    });
    const version = !healthy && i === 1 ? '154.0.2' : release.version;
    if (healthy && i >= 8) continue;
    const status = i === 9 ? 'running' : i === 8 ? 'failed' : 'succeeded';
    store.put('job', {
      id: randomUUID(),
      tenantId,
      kind: 'build',
      status,
      payload: { recipeId, recipe, release: { ...release, version } },
      createdAt: i >= 8 ? ago(20) : createdAt,
      startedAt: i >= 8 ? ago(18) : createdAt,
      finishedAt: i === 9 ? undefined : i === 8 ? ago(15) : ago((healthy ? 1915 : 130) + i * 42),
      error:
        i === 8
          ? 'The installer download timed out. Check the source and retry the build.'
          : undefined,
    });
    if (i >= 8) continue;
    const payload = runningAppBuildPayload(store, tenant, {
      recipe,
      release: { ...release, version },
      settings: effectiveSettings(tenant, recipe),
    });
    const build = store.put('build', {
      buildKey: buildKey(root, payload, inputs),
      settings: payload.settings,
      id: randomUUID(),
      tenantId,
      recipeId,
      recipe,
      release: { ...release, version },
      installationPlan: { context: 'system' },
      packageBytes: [131, 75, 116, 2, 7, 43, 65, 278][i] * 1048576,
      toolkitVersion: '4.1.8',
      signature: 'Valid',
      createdAt,
    });
    if (i >= 6) continue;
    const appId = randomUUID(),
      slot = i - firstAssigned,
      assigned = slot >= 0 && slot < 4;
    Object.assign(graph.add(tenantId, appId, recipe.name), {
      publisher: recipe.publisher,
      displayVersion: version,
      isAssigned: assigned,
      committedContentVersion: '1',
      lastModifiedDateTime: createdAt,
      rules: [],
    });
    const pub = store.put('publication', {
      id: randomUUID(),
      tenantId,
      recipeId,
      buildId: build.id,
      appId,
      version,
      configurationStatus: 'completed',
      createdAt,
    });
    if (!assigned) continue;
    const completed = healthy && slot === 0;
    const targets = completed ? groups : [groups[0]];
    graph.assignments.set(
      tenantId + ':' + appId,
      targets.map((group) => ({
        id: randomUUID(),
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: group.id },
        settings: {
          '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
          notifications: 'showAll',
        },
      })),
    );
    await collectResults(tenant, graph.appsByTenant.get(tenantId + ':' + appId), slot, healthy);
    if (slot !== 0) continue;
    const seeded = {
      id: randomUUID(),
      tenantId,
      recipeId,
      publicationId: pub.id,
      appId,
      version,
      status: completed ? 'completed' : 'paused',
      createdAt: ago(completed ? 1800 : 100),
      rings: rings.map((ring, index) => ({
        ...ring,
        status: completed || index === 0 ? 'assigned' : 'pending',
        assignedAt: completed ? ago(index ? 240 : 1740) : index ? undefined : ago(90),
        ...(completed && index ? { approvedAt: ago(250), approvedBy: 'admin' } : {}),
      })),
      failureBreaker: true,
      reportTimes: 'utc',
    };
    const rollout = store.put('rollout', {
      ...seeded,
      breakerEvidence: ringBreakerEvidence(
        seeded,
        tenant,
        demo.deviceReporting.latestReport(tenant, appId),
        Date.now(),
      ),
    });
    demo.notifications.save(
      tenantId,
      {
        version: demo.notifications.version(tenantId),
        ...notificationConfigFixture({
          destinations: (healthy ? ['operations'] : ['operations', 'archive']).map((id) => ({
            id,
            name: id === 'operations' ? 'Operations' : 'Retired archive',
            type: 'email',
            enabled: true,
            sender: 'delivery@example.invalid',
            recipients: [id + '@example.invalid'],
          })),
        }),
      },
      'admin',
    );
    if (healthy)
      demo.notifications.emit(tenantId, 'publication.succeeded', pub.id, { resourceId: pub.id });
    else
      demo.notifications.emit(tenantId, 'rollout.paused', rollout.id, { resourceId: rollout.id });
  }
  dismissRunningAppNotice(store, tenant, 'admin');
  await demo.worker.inventory.sync(tenant);
  await demo.softwareDiscovery.refresh(tenant, { actor: 'admin' });
}
await seed('contoso', 'Contoso');
await seed('fabrikam', 'Fabrikam');
await demo.notifications.tick();
demo.worker.riskInsight.save({ enabled: true }, 'admin');
const risk = await demo.worker.riskInsight.refresh();
if (risk.errors?.length) throw Error('Could not load the simulated risk feeds.');
const app = express();
app.use((req, res, next) => {
  if (
    (!['GET', 'HEAD'].includes(req.method) &&
      !(req.method === 'POST' && ['/api/login', '/api/logout'].includes(req.path))) ||
    req.path.endsWith('/download')
  )
    return res.status(403).json({
      error: 'This demo is read-only. Explore the sample records or restart to reset the demo.',
    });
  next();
});
app.get(['/', '/index.html'], (_req, res) => {
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  res.sendFile(fileURLToPath(new URL('../public/index.html', import.meta.url)));
});
app.use(demo.app);
server = app.listen(port, '127.0.0.1');
server.once('listening', () => {
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  console.log('Address: http://127.0.0.1:' + address.port);
  console.log('User: admin');
  console.log('Password: ' + password);
  console.log('Press Ctrl+C to stop');
});
server.on('error', (error) => {
  if (!('code' in error) || error.code !== 'EADDRINUSE') throw error;
  console.error(
    'Port ' + port + ' is in use. Set PORT to another number and run npm run demo again.',
  );
  process.exit(1);
});
