import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Attention } from '../server/attention.js';
import { Catalogue } from '../server/catalogue.js';
import { RiskInsight } from '../server/risk-insight.js';
import {
  RISK_DELIVERY_DAYS,
  deliveryEvidence,
  riskDelivery,
  riskDeliveryDetail,
  unresolvedSourceRecipes,
} from '../server/risk-delivery.js';
import { UpdateHealth } from '../server/update-health.js';
import { Notifications } from '../server/notifications.js';
import { tempDir } from './temp.js';

const day = 86400000;
const start = Date.parse('2026-12-01T12:00:00Z');

function openStore(t, name) {
  let clock = start;
  const now = () => clock;
  const store = new Store(join(tempDir(name), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'directory',
    connectionStatus: 'connected',
  });
  store.put('recipe', { id: 'app', tenantId: tenant.id, name: 'Fixture', publisher: 'Vendor' });
  return { store, tenant, now, advance: (days) => (clock += days * day) };
}
const ago = (days, at = start) => new Date(at - days * day).toISOString();

function wingetCatalogue(installers, installerType = 'nullsoft') {
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('quiet-locale-'), () => start, 'Fixture.Locale', 'Fixture', '2.0'),
    undefined,
    { now: () => start },
  );
  const id = 'Fixture.Locale';
  c.yaml = async () => ({
    PackageIdentifier: id,
    PackageVersion: '2.0',
    Installers: installers.map(([locale, file, type = 'nullsoft']) => ({
      Architecture: 'x64',
      InstallerType: type,
      Scope: 'machine',
      ...(locale ? { InstallerLocale: locale } : {}),
      InstallerUrl: `https://example.test/${file}.exe`,
      InstallerSha256: 'A'.repeat(64),
    })),
  });
  return c.discover({
    source: 'winget',
    wingetId: id,
    architecture: 'x64',
    filters: { scope: 'machine', installerType, locale: 'en-US' },
  });
}

test('a manifest that stops declaring the installer locale still matches the saved locale', async () => {
  assert.match((await wingetCatalogue([['', 'neutral']])).uri, /neutral/);
  assert.match(
    (
      await wingetCatalogue([
        ['', 'neutral'],
        ['en-US', 'declared'],
      ])
    ).uri,
    /declared/,
    'the declared locale wins',
  );
  for (const installers of [
    [['de-DE', 'german']],
    [
      ['de-DE', 'german'],
      ['', 'neutral'],
    ],
  ])
    await assert.rejects(
      wingetCatalogue(installers),
      { code: 'NO_COMPATIBLE_VARIANT' },
      'a source that still names languages is not guessed at',
    );
});

function riskSeverity(t, cves, version = '162.0.1') {
  const f = openStore(t, 'quiet-risk-');
  f.store.put('release', { id: f.tenant.id + ':app', tenantId: f.tenant.id, version });
  const risk = new RiskInsight(f.store, { now: f.now });
  risk.config = () => ({ enabled: true, intervalHours: 24 });
  risk.identity = () => ({ key: 'fixture', label: 'Fixture', cpe: 'cpe:2.3:a:vendor:fixture' });
  risk.assessedFeed = (key) =>
    key.startsWith('nvd:') ? { cves, complete: true, fetchedAt: ago(0) } : null;
  return risk.findingsForObservations(f.tenant.id, [
    { recipeId: 'app', key: 'fixture', name: 'Fixture', version, sources: ['Packaged here'] },
  ])[0];
}
const range = (value = {}) => ({
  startIncluding: null,
  startExcluding: null,
  endIncluding: null,
  endExcluding: null,
  exact: null,
  any: false,
  ...value,
});

test('msi and wix name the same installer type, other types still need a decision', async () => {
  for (const [saved, offered] of [
    ['wix', 'msi'],
    ['msi', 'wix'],
  ]) {
    const only = [
      ['', 'setup', 'nullsoft'],
      ['', 'renamed', offered],
    ];
    assert.match((await wingetCatalogue(only, saved)).uri, /renamed/);
    assert.match(
      (await wingetCatalogue([...only, ['', 'exact', saved]], saved)).uri,
      /exact/,
      'the saved name wins',
    );
    await assert.rejects(wingetCatalogue([['', 'setup', 'nullsoft']], saved), {
      code: 'NO_COMPATIBLE_VARIANT',
    });
  }
  await assert.rejects(wingetCatalogue([['', 'renamed', 'msi']], 'nullsoft'), {
    code: 'NO_COMPATIBLE_VARIANT',
  });
});

test('old vulnerabilities without a version range stay listed but no longer call for review', (t) => {
  const old = { id: 'CVE-2007-1', published: '2007-04-24', score: 10 };
  const unversioned = riskSeverity(t, [{ ...old, ranges: [range({ any: true })] }]);
  assert.equal(unversioned.cveCount, 1);
  assert.equal(unversioned.severity, 'info');
  const elsewhere = [range({ any: true }), range({ endIncluding: '3.0.11' })];
  assert.equal(riskSeverity(t, [{ ...old, ranges: elsewhere }]).severity, 'info');
  assert.equal(
    riskSeverity(t, [{ ...old, ranges: [range({ endExcluding: '163' })] }]).severity,
    'warning',
    'a matching range counts at any age',
  );
  assert.equal(
    riskSeverity(t, [{ ...old, published: '2026-11-20', ranges: [range({ any: true })] }]).severity,
    'warning',
    'a recent flaw without a fixed version stays visible',
  );
  assert.equal(
    riskSeverity(t, [{ ...old, published: null, ranges: [range({ any: true })] }]).severity,
    'warning',
    'an unknown date is not treated as old',
  );
});

test('a known fix that the update source does not offer needs a person after two weeks', (t) => {
  const cve = { id: 'CVE-2026-1', score: 9.8 };
  const lag = (published, endExcluding) =>
    riskSeverity(t, [{ ...cve, published, ranges: [range({ endExcluding })] }])
      .affectedBeyondSource;
  assert.deepEqual(lag('2026-11-01', '164'), { version: '164', overdue: true });
  assert.deepEqual(lag('2026-11-28', '164'), { version: '164', overdue: false });
  const inclusive = (endIncluding) =>
    riskSeverity(t, [{ ...cve, published: '2026-11-01', ranges: [range({ endIncluding })] }])
      .affectedBeyondSource;
  assert.deepEqual(inclusive('163.5'), { version: '163.5', overdue: true });
  assert.equal(inclusive('162.0.1'), null, 'nothing newer is known');
  assert.equal(
    riskSeverity(t, [{ ...cve, published: '2026-11-01', ranges: [range({ any: true })] }])
      .affectedBeyondSource,
    null,
    'no fixed version is known',
  );
  assert.match(
    riskDeliveryDetail({ behind: false, affectedBeyondSource: { version: '164', overdue: true } }),
    /up to 164, beyond the newest version the update source offers/,
  );
});

test('a dismissed source issue still blocks automatic updates', () => {
  const issue = { recipeId: 'app', code: 'NO_COMPATIBLE_VARIANT', class: 'decision' };
  const recipes = (extra) => [...unresolvedSourceRecipes([{ ...issue, ...extra }], start)];
  assert.deepEqual(recipes({}), ['app']);
  assert.deepEqual(recipes({ dismissedAt: ago(1) }), ['app']);
});

const policy = {
  recipeId: 'app',
  enabled: true,
  autoBuild: true,
  autoPublish: true,
  assignmentMode: 'inherit',
  inheritanceSources: { update: 'new' },
};
const pub = (id, version, days, extra = {}) => ({
  id,
  recipeId: 'app',
  appId: 'app-' + id,
  version,
  updatesOnly: true,
  createdAt: ago(days),
  ...extra,
});
const installed = {
  recipeId: 'app',
  version: '1.0',
  vendorVersion: '3.0',
  behind: true,
  exploited: [],
  sources: ['Installed software'],
};
function decide(
  finding,
  { sub = policy, pubs, assigned = true, inventory = false, absent = [], blocked, stalls } = {},
) {
  const publications = pubs || [pub('new', '3.0', 5)];
  return riskDelivery({
    findings: [finding, { recipeId: 'app', version: '3.0', assigned }],
    subscriptions: [sub],
    publications,
    blockedRecipes: new Set(blocked),
    stalls: () => stalls || { stalls: [], evaluated: new Set() },
    evidence: {
      directoryId: 'directory',
      inventoryCurrent: () => inventory,
      reportedAbsent: (appId) => absent.includes(appId),
    },
    now: start,
  })(finding);
}

test('risk alerts wait while automatic updates deliver the newer version, but not for ever', () => {
  assert.equal(decide(installed).handled, true);
  assert.deepEqual(decide(installed, { pubs: [pub('new', '3.0', RISK_DELIVERY_DAYS)] }), {
    handled: false,
    overdue: { days: RISK_DELIVERY_DAYS, reported: true },
  });
  assert.deepEqual(
    decide(installed, {
      pubs: [pub('new', '3.0', 1), pub('older', '2.0', 40, { deletedAt: 'x' })],
    }),
    { handled: false, overdue: { days: 40, reported: true } },
    'frequent releases do not restart the period',
  );
  const packageOnly = { ...installed, sources: ['Intune apps'] };
  const pubs = [
    pub('new', '3.0', 60),
    pub('old', '1.0', 90),
    pub('deleted', '1.0', 95, { deletedAt: 'x' }),
    pub('previous', '1.0', 99, { directoryId: 'previous' }),
  ];
  assert.equal(
    decide(packageOnly, { pubs, inventory: true, absent: ['app-old'] }).handled,
    true,
    'no device has the older version',
  );
  for (const [finding, options] of [
    [packageOnly, { inventory: false, absent: ['app-old'] }],
    [packageOnly, { inventory: true }],
    [
      { ...packageOnly, appIds: ['linked'] },
      { inventory: true, absent: ['app-old'] },
    ],
    [packageOnly, { inventory: true, pubs: pubs.slice(0, 1) }],
  ]) {
    const result = decide(finding, { pubs, ...options });
    assert.deepEqual(result, { handled: false, overdue: { days: 60, reported: false } });
    assert.match(riskDeliveryDetail(packageOnly, result.overdue), /no current software inventory/);
  }
  assert.equal(decide({ ...installed, version: '3.0', behind: false }).handled, true);
});

test('only a complete, current inventory of this customer proves that a version is gone', (t) => {
  const f = openStore(t, 'quiet-evidence-');
  const evidence = () => deliveryEvidence(f.store, f.tenant, f.now());
  assert.equal(evidence().inventoryCurrent(), false);
  const sync = (extra) =>
    f.store.put('softwareDiscoverySync', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      complete: true,
      count: 5,
      checkedAt: ago(1),
      ...extra,
    });
  sync({});
  assert.equal(evidence().inventoryCurrent(), true);
  for (const extra of [
    { complete: false },
    { count: 0 },
    { checkedAt: ago(4) },
    { directoryId: 'other' },
  ]) {
    sync(extra);
    assert.equal(evidence().inventoryCurrent(), false, JSON.stringify(extra));
  }
  sync({ checkedAt: ago(8) });
  f.store.put('softwareDiscoveryConfig', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    intervalHours: 168,
  });
  assert.equal(evidence().inventoryCurrent(), true, 'a weekly collection stays current');
  const absent = (devices, extra) => {
    f.store.put('deploymentTelemetry', {
      id: JSON.stringify([f.tenant.id, 'app-old']),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: 'app-old',
      devices,
      ...extra,
    });
    return evidence().reportedAbsent('app-old');
  };
  const rows = [{ deviceId: 'a', state: 'notApplicable' }];
  assert.equal(evidence().reportedAbsent('app-old'), false, 'no report proves nothing');
  assert.equal(absent({ complete: true, rows }), true);
  assert.equal(absent({ complete: false, rows }), false);
  assert.equal(absent({ complete: true, rows }, { directoryId: 'other' }), false);
  assert.equal(
    absent({ complete: true, rows: [...rows, { deviceId: 'b', state: 'installed' }] }),
    false,
  );
});

test('risk alerts remain wherever a person has to act', () => {
  for (const [name, finding, options] of [
    ['exploited', { ...installed, exploited: [{ cve: 'CVE-1' }] }],
    ['ring approval', { ...installed, pendingRingApprovals: 1 }],
    ['paused', installed, { sub: { ...policy, paused: true } }],
    ['manual', installed, { sub: { ...policy, autoPublish: false } }],
    ['source blocked', installed, { blocked: ['app'] }],
    ['not assigned', installed, { assigned: false }],
    ['not published', installed, { pubs: [pub('new', '2.0', 5)] }],
    ['out of support', { ...installed, behind: false, support: { ended: true } }],
    [
      'fixed upstream only',
      { ...installed, behind: false, affectedBeyondSource: { version: '4.0', overdue: true } },
    ],
  ])
    assert.equal(decide(finding, options).handled, false, name);
  const pubs = [pub('new', '2.0', 5)];
  const evaluated = new Set(['app']);
  assert.equal(decide(installed, { pubs, stalls: { stalls: [], evaluated } }).handled, true);
  assert.equal(
    decide(installed, { pubs, stalls: { stalls: [{ recipeId: 'app' }], evaluated } }).handled,
    false,
    'a stalled update is not being delivered',
  );
});

test('home hides delivered risks and explains the ones that outlast the delivery period', (t) => {
  const f = openStore(t, 'quiet-risk-home-');
  f.store.put('subscription', { ...policy, id: 'customer:app', tenantId: f.tenant.id });
  f.store.put('publication', { ...pub('new', '3.0', 5), tenantId: f.tenant.id });
  const finding = {
    ...installed,
    product: 'Fixture',
    severity: 'warning',
    cves: [{ id: 'CVE-1' }],
    checkedAt: ago(0),
  };
  const riskInsight = {
    findings: () => [finding, { recipeId: 'app', version: '3.0', assigned: true }],
    notificationFindings: () => [{ ...finding, notificationId: 'risk' }],
  };
  const attention = new Attention(f.store, { now: f.now, riskInsight });
  const risks = () => attention.forTenant(f.tenant.id).filter((item) => item.kind === 'risk');
  const notifications = new Notifications(f.store, {}, Buffer.alloc(32), { now: f.now });
  notifications.riskInsight = riskInsight;
  notifications.routing = () => ({ local: {}, global: null });
  const sent = [];
  notifications.emit = (_tenant, type) => sent.push(type);
  notifications.observeRisk(f.tenant);
  assert.deepEqual(risks(), []);
  assert.deepEqual(sent, []);
  f.advance(RISK_DELIVERY_DAYS);
  notifications.observeRisk(f.tenant);
  assert.match(risks()[0].detail, /published 19 days ago, but a device still reports this one/);
  assert.deepEqual(sent, ['risk.finding']);
});

test('an Available app with an update-only companion is not reported as left behind', (t) => {
  const f = openStore(t, 'quiet-companion-');
  const put = (row) => f.store.put('publication', { ...row, tenantId: f.tenant.id });
  put(pub('install', '2.0', 20, { updatesOnly: false }));
  put(pub('new', '3.0', 2, { companionSourcePublicationId: 'install' }));
  const save = (extra) =>
    f.store.put('subscription', { ...policy, id: 'customer:app', tenantId: f.tenant.id, ...extra });
  const behind = () =>
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .some((item) => item.kind === 'install-behind');
  save({});
  assert.equal(behind(), true, 'without a companion the policy leaves the line behind');
  save({ updateCompanion: { sourcePublicationId: 'another' } });
  assert.equal(behind(), true, 'a companion of another app does not cover this one');
  save({ updateCompanion: { sourcePublicationId: 'install' } });
  assert.equal(behind(), false);
});

function healthFixture(t) {
  const f = openStore(t, 'quiet-health-');
  const reports = new Map();
  const health = new UpdateHealth(f.store, {
    deviceReporting: { detail: (_tenant, appId) => reports.get(appId), history: () => [] },
    now: f.now,
  });
  return {
    ...f,
    health,
    report(appId, version, rows, extra = {}) {
      if (!f.store.get('publication', 'pub-' + appId))
        f.store.put('publication', {
          id: 'pub-' + appId,
          tenantId: f.tenant.id,
          recipeId: 'app',
          appId,
          version,
        });
      const report = {
        id: 'telemetry-' + appId,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        appId,
        name: 'Fixture ' + version,
        appStatus: 'available',
        requiredVersion: version,
        collectedAt: new Date(f.now()).toISOString(),
        devices: { complete: true, rows },
        ...extra,
      };
      reports.set(appId, report);
      f.store.put('deploymentTelemetry', report);
      health.evaluate(f.tenant);
    },
    evidence(deviceId, days) {
      f.store.put('remediationEvidence', {
        id: f.tenant.id + ':' + deviceId,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        lastStateUpdateAt: ago(days, f.now()),
        markers: [],
      });
    },
    open: () => health.issues(f.tenant).filter((issue) => issue.status === 'open'),
    items: () =>
      new Attention(f.store, { now: f.now })
        .forTenant(f.tenant.id)
        .filter((item) => item.kind === 'updateHealth'),
  };
}
const waiting = (deviceId, days) => ({
  deviceId,
  state: 'failed',
  errorCode: 1602,
  reportedAt: ago(days),
});

test('a device that is switched off does not keep counting as waiting', (t) => {
  const f = healthFixture(t);
  f.evidence('online', 0.5);
  f.evidence('off', 7);
  f.report('one', '2', [waiting('off', 10)]);
  assert.deepEqual(f.open(), [], 'it waited three days before it was switched off');
  f.report('one', '2', [waiting('off', 10), waiting('online', 9)]);
  assert.deepEqual([f.open()[0].deviceCount, f.open()[0].waitingDays], [1, 9]);
  for (let i = 0; i < 5; i++) {
    f.advance(1);
    f.evidence('online', 0.5);
    f.report('one', '2', [{ ...waiting('off', 0), reportedAt: ago(10) }]);
  }
  f.evidence('off', 0);
  f.report('one', '2', [{ ...waiting('off', 0), reportedAt: ago(10) }]);
  assert.deepEqual(f.open(), [], 'twelve days off are not made up for when it returns');
  for (let i = 0; i < 5; i++) {
    f.advance(1);
    f.evidence('off', 0);
    f.report('one', '2', [{ ...waiting('off', 0), reportedAt: ago(10) }]);
  }
  assert.deepEqual([f.open()[0].deviceCount, f.open()[0].waitingDays], [1, 8]);
});

test('a single waiting device is measured from its own contacts', (t) => {
  const f = healthFixture(t);
  const scripts = () =>
    f.store.put('remediationState', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      summary: { latestRunAt: ago(0, f.now()) },
    });
  const row = { ...waiting('off', 0), reportedAt: ago(0) };
  f.evidence('off', 0);
  f.report('one', '2', [row]);
  for (let i = 0; i < 12; i++) {
    f.advance(1);
    scripts();
    f.report('one', '2', [row]);
    assert.deepEqual(f.open(), [], 'other devices still run the scripts');
  }
  f.evidence('off', 0);
  f.report('one', '2', [row]);
  assert.deepEqual(f.open(), [], 'the silence is known in full when the device returns');
});

test('a shutdown of every device raises no waiting alert', (t) => {
  const f = healthFixture(t);
  const row = { ...waiting('off', 0), reportedAt: ago(0) };
  f.evidence('off', 0);
  f.report('one', '2', [row]);
  for (let i = 0; i < 14; i++) {
    f.advance(1);
    f.report('one', '2', [row]);
    assert.deepEqual(f.open(), []);
  }
});

test('a device that left the scope of the health scripts is measured in full', (t) => {
  const f = healthFixture(t);
  const row = () => ({ ...waiting('on', 0), reportedAt: ago(0, f.now()) });
  f.evidence('on', 0);
  f.report('one', '2', [row()]);
  const evidence = f.store.get('remediationEvidence', f.tenant.id + ':on');
  f.store.put('remediationEvidence', { ...evidence, collectedAt: ago(0) });
  for (let i = 0; i < 8; i++) {
    f.advance(1);
    f.store.put('remediationState', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      summary: { latestRunAt: ago(0, f.now()), collectedAt: ago(0, f.now()) },
    });
    if (i === 4) f.store.remove('remediationEvidence', evidence.id);
    f.report('one', '2', [row()]);
  }
  assert.equal(f.open()[0].waitingDays, 8);
});

test('waiting is still measured in full without current health script results', (t) => {
  const f = healthFixture(t);
  f.report('one', '2', [waiting('off', 10)]);
  assert.equal(f.open()[0].waitingDays, 10, 'no health scripts');
  f.evidence('off', 7);
  const active = { deviceId: 'on', state: 'installed', reportedAt: ago(0.5) };
  f.report('one', '2', [waiting('off', 10), active]);
  assert.equal(f.open()[0].waitingDays, 10, 'scripts that stopped reporting prove nothing');
});

const skip = (deviceId, at) => ({
  deviceId,
  state: 'notApplicable',
  userId: '00000000-0000-0000-0000-000000000000',
  reportedAt: ago(3, at),
});
function skipFixture(t) {
  const f = healthFixture(t);
  const notifications = new Notifications(f.store, {}, Buffer.alloc(32), { now: f.now });
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      enabled: true,
      destinations: [
        { id: 'sink', name: 'Sink', type: 'webhook', url: 'https://example.com/x', enabled: true },
      ],
    },
    'admin',
  );
  const sent = [];
  notifications.emit = (_tenant, type, _source, details) =>
    type.startsWith('update-health') && sent.push([type, details.resourceId.split(':').at(-1)]);
  return {
    ...f,
    notifications,
    report: (version, devices) =>
      f.report(
        'app-' + version,
        version,
        devices.map((id) => skip(id, f.now())),
        { installContext: 'user' },
      ),
    retire: (version) =>
      f.store.put('publication', {
        ...f.store.get('publication', 'pub-app-' + version),
        deletedAt: 'x',
      }),
    issue: (version) => f.health.issues(f.tenant).find((row) => row.version === version),
    titles: () => f.items().map((item) => item.title),
    notified() {
      notifications.observe(f.tenant);
      return sent.splice(0);
    },
  };
}

test('a skipped per-user app is one condition across versions', (t) => {
  const f = skipFixture(t);
  f.report('1', ['a', 'b']);
  assert.equal(f.items()[0].severity, 'info');
  assert.deepEqual(f.notified(), [['update-health.issue', '1']]);
  f.report('2', ['a']);
  assert.equal(f.issue('2').status, 'open');
  assert.deepEqual(f.titles(), ['No signed-in work account on 2 devices']);
  assert.deepEqual(f.notified(), [], 'the next version adds no second alert');

  f.retire('1');
  f.advance(2);
  f.report('2', ['a']);
  assert.equal(f.issue('1').status, 'resolved');
  assert.deepEqual(f.titles(), ['No signed-in work account on 1 device'], 'the item moves on');
  assert.deepEqual(f.notified(), [], 'a removed version is not a recovery');

  f.report('2', ['a', 'c', 'd']);
  assert.deepEqual(f.titles(), ['No signed-in work account on 3 devices']);
  assert.deepEqual(f.notified(), [['update-health.issue', '2']], 'further devices are new');
  f.report('2', []);
  f.advance(2);
  f.report('2', []);
  assert.equal(f.issue('2').status, 'resolved');
  assert.deepEqual(f.notified(), [['update-health.resolved', '2']]);
});

test('the largest group of skipped devices stands for the smaller ones', (t) => {
  const f = skipFixture(t);
  f.report('1', ['a']);
  f.report('2', ['a', 'b', 'c']);
  assert.deepEqual(f.titles(), ['No signed-in work account on 3 devices']);
  f.report('3', ['a', 'd']);
  assert.equal(f.titles().length, 2, 'a device outside that group is shown');
});

test('findings name the Intune apps whose reports can prove that a version is gone', (t) => {
  const f = openStore(t, 'quiet-app-ids-');
  const put = (kind, row) => f.store.put(kind, { ...row, tenantId: f.tenant.id });
  put('publication', { ...pub('old', '1.0', 5), directoryId: f.tenant.directoryId });
  put('inventory', {
    id: f.tenant.id,
    directoryId: f.tenant.directoryId,
    checkedAt: ago(0),
    apps: [{ id: 'linked', name: 'Fixture', publisher: 'Vendor', version: '1.0', recipeId: 'app' }],
  });
  const found = new RiskInsight(f.store, { now: f.now }).findings(f.tenant.id);
  const ids = found.filter((row) => row.version === '1.0').flatMap((row) => row.appIds);
  assert.deepEqual(ids.sort(), ['app-old', 'linked']);
});

test('an alert held for later delivery survives the replacement of its version', (t) => {
  const f = skipFixture(t);
  f.report('1', ['a']);
  f.report('2', ['a']);
  const event = {
    type: 'update-health.issue',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    resourceId: f.issue('1').id,
    issueIncidentId: f.issue('1').incidentId,
  };
  const inactive = new Map([['app-1', 'unassigned']]);
  assert.equal(f.issue('1').status, 'open');
  assert.equal(f.notifications.isOpenHealthEvent(event, inactive), true, 'its app is inactive');
  f.retire('1');
  f.advance(2);
  f.report('2', ['a']);
  assert.equal(f.issue('1').status, 'resolved');
  assert.equal(f.notifications.isOpenHealthEvent(event, new Map()), true);
  f.report('2', []);
  f.advance(2);
  f.report('2', []);
  assert.equal(f.notifications.isOpenHealthEvent(event, new Map()), false);
});

test('a version replaced before its successor reports sends one alert and one recovery', (t) => {
  const f = skipFixture(t);
  f.report('1', ['a']);
  assert.equal(f.notified().length, 1);
  f.retire('1');
  f.advance(2);
  f.report('2', []);
  assert.equal(f.issue('1').status, 'resolved');
  assert.deepEqual(f.notified(), [], 'the successor may be skipped as well');
  f.report('2', ['a']);
  assert.equal(f.titles().length, 1);
  assert.deepEqual(f.notified(), []);
  f.report('2', []);
  f.advance(2);
  f.report('2', []);
  assert.deepEqual(f.notified(), [['update-health.resolved', '2']]);

  const other = skipFixture(t);
  other.report('1', ['a']);
  other.notified();
  other.retire('1');
  other.advance(2);
  other.report('2', []);
  assert.deepEqual(other.notified(), []);
  other.advance(13);
  assert.deepEqual(other.notified(), [['update-health.resolved', '1']], 'held for 14 days');
});

test('a dismissed skip stays dismissed for new versions until something changes', (t) => {
  const f = skipFixture(t);
  f.report('1', ['a', 'b']);
  f.report('2', ['a']);
  f.health.dismiss(f.tenant, f.issue('1').id, 'operator');
  assert.equal(f.issue('2').status, 'dismissed', 'the hidden version belongs to the decision');
  f.retire('1');
  f.advance(5);
  f.report('3', ['a']);
  assert.deepEqual([f.issue('3').status, f.issue('3').dismissedBy], ['dismissed', 'operator']);
  assert.deepEqual(f.titles(), []);

  f.report('3', ['a', 'c']);
  assert.equal(f.issue('3').status, 'open', 'another device was never part of the decision');
  assert.deepEqual(f.titles(), ['No signed-in work account on 2 devices']);

  f.health.reopen(f.tenant, f.issue('2').id, 'operator');
  f.notified();
  f.health.dismiss(f.tenant, f.issue('3').id, 'operator');
  assert.deepEqual(f.titles(), [], 'both versions were skipped on a dismissed device');
  f.health.reopen(f.tenant, f.issue('2').id, 'operator');
  assert.equal(f.titles().length, 1, 'reopening brings the item back');
});

test('the same skip after a recovery is a new condition', (t) => {
  const f = skipFixture(t);
  f.report('1', ['a']);
  f.notified();
  f.report('1', []);
  f.advance(2);
  f.report('1', []);
  assert.deepEqual(f.notified(), [['update-health.resolved', '1']]);
  f.advance(30);
  f.report('2', ['a']);
  assert.deepEqual(f.titles(), ['No signed-in work account on 1 device']);
  assert.deepEqual(f.notified(), [['update-health.issue', '2']]);
});
