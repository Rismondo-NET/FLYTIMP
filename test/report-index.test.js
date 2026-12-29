import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import vm from 'node:vm';
import { storedAssignmentStatus } from '../server/assignment-evidence.js';
import { DeviceReporting } from '../server/device-reporting.js';
import {
  columnDates,
  deviceFigures,
  deviceParts,
  reportColumns,
} from '../server/reporting-summary.js';
import { StatusAutomation } from '../server/status-automation.js';
import { Store } from '../server/store.js';
import { browserSource, consoleFormatSource } from './browser-source.js';
import { deviceReportingFixture, reportingAppId } from './device-reporting-fixture.js';
import { tempDir } from './temp.js';

const start = Date.parse('2026-11-10T12:00:00Z'),
  hour = 3600000,
  iso = (time) => new Date(time).toISOString(),
  id = (appId, tenant = 'lab') => JSON.stringify([tenant, appId]),
  /** @param {string} appId @param {Record<string, string>} devices */
  report = (appId, devices, values = {}) => ({
    id: id(appId, values.tenantId),
    tenantId: 'lab',
    directoryId: 'directory',
    appId,
    name: 'Name of ' + appId,
    collectedAt: iso(start),
    devices: {
      complete: true,
      pages: 1,
      rows: Object.entries(devices).map(([deviceId, state]) => ({
        deviceId,
        deviceName: 'Name of ' + deviceId,
        state,
        reportedAt: iso(start - hour),
      })),
    },
    users: { rows: [] },
    ...values,
  }),
  unread = { complete: false, pages: 0, rows: [], error: { message: 'No answer' } };

function open(t, file = join(tempDir('report-index-'), 'factory.sqlite')) {
  const store = new Store(file, { now: () => start });
  t.after(() => store.db.isOpen && store.close());
  if (!store.get('tenant', 'lab'))
    store.put('tenant', { id: 'lab', directoryId: 'directory', connectionStatus: 'connected' });
  return store;
}
const content = (store) => store.db.prepare('SELECT * FROM report_index ORDER BY id').all();
const rows = (store) => content(store).length;
const installed = (store, tenant = 'lab') =>
  store
    .reportOverviews(tenant, 'directory')
    .map((row) => [row.appId, row.summary.counts?.installed]);
/** What the reports page lists: name, installed and failed devices of each report. */
const listed = (store, tenant = 'lab') =>
  new DeviceReporting(store, {}, { now: () => start })
    .dashboard(tenant)
    .apps.map(({ name, summary: { counts } }) => [name, counts?.installed, counts?.failed]);
/** The devices of a report as the counts over several deployments and the contact dates use them. */
const devices = (store, appId, tenant = 'lab') => {
  const columns = store.reportColumns(id(appId, tenant), tenant);
  return columns && columnDates(columns).flatMap(([deviceId]) => deviceId ?? []);
};
const insert = (store, record, { statement = 'INSERT', tenant = 'lab', body = record } = {}) =>
  store.db
    .prepare(statement + ' INTO records(kind,id,tenant,body) VALUES(?,?,?,?)')
    .run('deploymentTelemetry', record.id, tenant, JSON.stringify(body));

test('the index follows every way a report is written, replaced or deleted', (t) => {
  const store = open(t);
  store.put('deploymentTelemetry', report('app-1', { A1: 'installed', b2: 'failed' }));
  store.put('deploymentTelemetry', report('app-2', { A1: 'installed' }, { tenantId: 'other' }));
  store.put('deploymentTelemetry', report('app-0', { A1: 'installed' }));
  assert.deepEqual(installed(store), [
    ['app-1', 1],
    ['app-0', 1],
  ]);
  assert.deepEqual(installed(store, 'other'), [['app-2', 1]]);

  // Replaced, and rolled back together with its report.
  store.put('deploymentTelemetry', report('app-1', { A1: 'installed', b2: 'installed' }));
  assert.throws(
    () =>
      store.transaction(() => {
        store.put('deploymentTelemetry', report('app-1', {}));
        store.remove('deploymentTelemetry', id('app-0'));
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.deepEqual(installed(store), [
    ['app-1', 2],
    ['app-0', 1],
  ]);

  // A rewrite that keeps the times of the record.
  const stored = store.get('deploymentTelemetry', id('app-1'));
  store.rewrite('deploymentTelemetry', id('app-1'), JSON.stringify({ ...stored, name: 'New' }));
  assert.equal(listed(store)[1][0], 'New');

  store.remove('deploymentTelemetry', id('app-1'));
  assert.deepEqual(installed(store), [['app-0', 1]]);
  assert.equal(rows(store), 2);

  // All records of one customer.
  store.db.prepare('DELETE FROM records WHERE tenant=?').run('lab');
  assert.deepEqual(installed(store), []);
  assert.deepEqual(installed(store, 'other'), [['app-2', 1]]);
  assert.equal(rows(store), 1);
});

test('collecting a report and removing it by hand or by retention keep the index in step', async (t) => {
  const store = open(t),
    f = deviceReportingFixture({ now: iso(start) }),
    service = new DeviceReporting(store, f.graph, { ...f.options, now: () => start }),
    tenant = store.get('tenant', 'lab');
  for (const remove of [
    () => {
      const { revision } = service.deletionPreview(tenant, reportingAppId);
      service.remove(
        tenant,
        reportingAppId,
        { revision, expectedDirectoryId: 'directory', confirmAppId: reportingAppId },
        'operator',
      );
    },
    // The step that the retention runs when an app has been gone from Intune for long enough.
    () => store.transaction(() => service.removeReportData(tenant, reportingAppId)),
  ]) {
    await service.collect(tenant, reportingAppId, 'operator');
    assert.equal(rows(store), 1, 'complete before the first reader');
    assert.equal(service.dashboard('lab').apps.length, 1);
    remove();
    assert.equal(service.dashboard('lab').apps.length, 0);
    assert.equal(rows(store), 0);
  }
});

test('figures are right after an older version wrote and deleted reports', (t) => {
  const file = join(tempDir('report-index-older-'), 'factory.sqlite'),
    before = open(t, file);
  for (const appId of ['changed', 'deleted', 'failed', 'same'])
    before.put('deploymentTelemetry', report(appId, { a: 'installed', b: 'installed' }));
  before.close();

  // The statements of 0.58: it has these tables and triggers in its database and never reads them.
  const older = open(t, file);
  for (const record of [
    report('changed', { a: 'failed' }),
    report('added', { a: 'installed' }),
    report('failed', {}, { devices: unread }),
  ])
    older.db
      .prepare(
        'INSERT INTO records(kind,id,tenant,body) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body WHERE records.tenant=excluded.tenant',
      )
      .run('deploymentTelemetry', record.id, 'lab', JSON.stringify(record));
  older.db
    .prepare('DELETE FROM records WHERE kind=? AND id=? RETURNING tenant')
    .get('deploymentTelemetry', id('deleted'));
  older.close();

  const after = open(t, file);
  assert.equal(rows(after), 4, 'complete before the first reader');
  assert.deepEqual(installed(after), [
    ['changed', 0],
    ['failed', undefined],
    ['same', 2],
    ['added', 1],
  ]);
  assert.deepEqual(devices(after, 'changed'), ['a']);
});

test('a start that is killed while it builds the index continues at the next start', (t) => {
  const file = join(tempDir('report-index-killed-'), 'factory.sqlite'),
    store = open(t, file);
  for (let n = 0; n < 6; n++)
    store.put('deploymentTelemetry', report('app-' + n, { a: 'installed', ['b' + n]: 'failed' }));
  store.completeReportIndex();
  const complete = content(store);
  // The database as a version without the index leaves it.
  store.db.exec(`DROP TRIGGER report_index_insert; DROP TRIGGER report_index_update;
    DROP TRIGGER report_index_delete; DROP TABLE report_index; DROP TABLE report_index_format;`);
  store.close();

  const killed = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      `import { Store } from ${JSON.stringify(new URL('../server/store.js', import.meta.url).href)};
       const prepare = Store.prototype.prepare;
       let reports = 0;
       // After the row of the third report is written, before it is kept.
       Store.prototype.prepare = function (sql) {
         const statement = prepare.call(this, sql);
         return !sql.startsWith('INSERT INTO report_index(') ? statement : {
           run(...values) {
             statement.run(...values);
             if (++reports === 3) process.kill(process.pid, 'SIGKILL');
           },
         };
       };
       new Store(process.argv[1], { now: () => ${start} });
       console.log('finished');`,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(killed.stdout, '', killed.stderr);
  assert.notEqual(killed.status, 0);

  const indexed = [],
    get = Store.prototype.get;
  t.mock.method(Store.prototype, 'get', function (kind, ...key) {
    if (kind === 'deploymentTelemetry') indexed.push(JSON.parse(key[0])[1]);
    return get.call(this, kind, ...key);
  });
  const next = open(t, file);
  assert.deepEqual(indexed, ['app-2', 'app-3', 'app-4', 'app-5'], 'two reports were finished');
  assert.deepEqual(content(next), complete);
});

test('the customer of a report is the one in `records`, not the one in its JSON', (t) => {
  const file = join(tempDir('report-index-owner-'), 'factory.sqlite'),
    assigned = {
      complete: true,
      rows: [{ target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } }],
    },
    store = open(t, file),
    evidence = (from, tenant, appId) =>
      storedAssignmentStatus(from, from.get('tenant', tenant), start)({ appId, recipeId: 'r' });
  store.put('tenant', { id: 'other', directoryId: 'directory', connectionStatus: 'connected' });
  store.put('deploymentTelemetry', report('moved', { a: 'installed' }, { assignments: assigned }));
  assert.equal(evidence(store, 'lab', 'moved'), true);
  store.db.prepare("UPDATE records SET tenant='other' WHERE kind='deploymentTelemetry'").run();
  // A body that names another customer than its record.
  insert(store, report('named', { b: 'failed' }, { assignments: assigned }), {
    body: report('named', { b: 'failed' }, { assignments: assigned, tenantId: 'other' }),
  });
  const check = (from) => {
    assert.deepEqual(listed(from), [['Name of named', 0, 1]]);
    assert.deepEqual(listed(from, 'other'), [['Name of moved', 1, 0]]);
    assert.deepEqual(devices(from, 'named'), ['b']);
    assert.equal(from.reportColumns(id('named'), 'other'), null);
    assert.deepEqual(
      ['lab', 'other'].map((tenant) =>
        ['moved', 'named'].map((appId) => evidence(from, tenant, appId)),
      ),
      [
        [null, true],
        [true, null],
      ],
    );
  };
  check(store);
  store.close();
  check(open(t, file));
});

test('REPLACE and a changed ID drop the rows of every report they touch', (t) => {
  const file = join(tempDir('report-index-replace-'), 'factory.sqlite'),
    store = open(t, file);
  store.put('deploymentTelemetry', report('app-1', { a: 'installed' }));
  store.put('deploymentTelemetry', report('app-2', { b: 'installed' }));
  assert.deepEqual(installed(store), [
    ['app-1', 1],
    ['app-2', 1],
  ]);
  insert(store, report('app-1', { new: 'failed' }), { statement: 'INSERT OR REPLACE' });
  assert.deepEqual(listed(store), [
    ['Name of app-1', 0, 1],
    ['Name of app-2', 1, 0],
  ]);
  assert.deepEqual(devices(store, 'app-1'), ['new']);

  // The second report takes the place of the first.
  const moved = report('app-1', { b: 'pendingInstall' }, { name: 'Moved' });
  store.db
    .prepare('UPDATE OR REPLACE records SET id=?,body=? WHERE id=?')
    .run(moved.id, JSON.stringify(moved), id('app-2'));
  assert.deepEqual(listed(store), [['Moved', 0, 0]]);
  assert.deepEqual(devices(store, 'app-1'), ['b']);
  store.close();
  const next = open(t, file);
  assert.deepEqual(listed(next), [['Moved', 0, 0]]);
  assert.equal(rows(next), 1);
});

test('a row of the index never describes an earlier content of its report', (t) => {
  const store = open(t),
    other = open(t, store.file);
  store.put('deploymentTelemetry', report('app-1', { a: 'installed' }));
  const rewrite = (from, state) =>
    from.db
      .prepare("UPDATE records SET body=? WHERE kind='deploymentTelemetry'")
      .run(JSON.stringify(report('app-1', { [state]: state })));
  rewrite(store, 'failed');
  const get = store.get,
    interrupted = t.mock.method(store, 'get', function (...key) {
      const record = get.apply(this, key);
      interrupted.mock.restore();
      // Another connection stores a new report between reading this one and writing its row.
      rewrite(other, 'installed');
      return record;
    });
  assert.deepEqual(devices(store, 'app-1'), ['failed']);
  assert.equal(rows(store), 0, 'not kept');
  assert.deepEqual(devices(store, 'app-1'), ['installed']);
  assert.deepEqual(listed(store), [['Name of app-1', 1, 0]]);
});

test('a report without device or user rows is empty', (t) => {
  const store = open(t);
  for (const [appId, values] of Object.entries({
    a: { devices: null, users: null },
    b: { devices: undefined, users: undefined },
    c: { devices: { complete: true, rows: null }, users: { rows: null } },
  }))
    insert(store, report(appId, {}, values));
  assert.deepEqual(listed(store), [
    ['Name of a', undefined, undefined],
    ['Name of b', undefined, undefined],
    ['Name of c', 0, 0],
  ]);
  assert.deepEqual(devices(store, 'a'), []);
});

test('an unreadable report stops only the lists of its own connection', (t) => {
  const file = join(tempDir('report-index-broken-'), 'factory.sqlite'),
    store = open(t, file),
    unreadable = { devices: { complete: true, rows: [null] } };
  insert(store, report('earlier', {}, { ...unreadable, directoryId: 'earlier' }));
  insert(store, report('app-1', { a: 'installed' }));
  store.close();
  const next = open(t, file),
    service = new DeviceReporting(next, {}, { now: () => start }),
    status = new StatusAutomation(next, { deviceReporting: service, now: () => start });
  for (const [appId, updatesOnly] of [
    ['earlier', false],
    ['app-1', true],
  ])
    next.put('publication', { id: appId, tenantId: 'lab', recipeId: 'recipe', appId, updatesOnly });
  assert.deepEqual(listed(next), [['Name of app-1', 1, 0]]);
  assert.equal(status.summaries('lab', { includeInactive: true }).length, 1);
  assert.equal(status.view('lab').lastCollectedAt, iso(start));

  // The current connection: writing succeeds and the list shows the error, as without the index.
  next.put('deploymentTelemetry', report('app-2', {}, unreadable));
  assert.throws(() => listed(next), TypeError);
  assert.throws(() => devices(next, 'app-2'), TypeError);
  assert.equal(status.view('lab').lastCollectedAt, iso(start));
});

test('reports that another connection changes while a list is read are read again', (t) => {
  const store = open(t),
    other = open(t, store.file);
  for (const appId of ['app-1', 'app-2', 'app-3', 'app-4'])
    store.put('deploymentTelemetry', report(appId, { a: 'installed' }));
  const make = store.reportIndexRow,
    changed = t.mock.method(store, 'reportIndexRow', function (...key) {
      changed.mock.restore();
      other.put('deploymentTelemetry', report('app-1', { a: 'failed', b: 'failed' }));
      other.remove('deploymentTelemetry', id('app-2'));
      other.put(
        'deploymentTelemetry',
        report('app-4', { a: 'failed' }, { directoryId: 'earlier' }),
      );
      return make.apply(this, key);
    });
  assert.deepEqual(listed(store), [
    ['Name of app-1', 0, 2],
    ['Name of app-3', 1, 0],
  ]);
});

test('lists are complete while the disk is full', (t) => {
  const file = join(tempDir('report-index-full-'), 'factory.sqlite'),
    store = open(t, file),
    many = Object.fromEntries(Array.from({ length: 500 }, (_, n) => ['device-' + n, 'installed']));
  for (const appId of ['app-1', 'app-2'])
    store.put('deploymentTelemetry', report(appId, { ...many, x: 'failed' }));
  const expected = [listed(store), devices(store, 'app-1')];
  assert.equal(rows(store), 2);
  store.db.exec('DELETE FROM report_index; VACUUM');
  store.db.exec('PRAGMA max_page_count=' + store.db.prepare('PRAGMA page_count').get().page_count);
  assert.throws(() => store.put('deploymentTelemetry', report('app-3', many)), /disk is full/);

  const status = new StatusAutomation(store, { deviceReporting: null, now: () => start });
  assert.deepEqual([listed(store), devices(store, 'app-1')], expected);
  assert.equal(status.view('lab').lastCollectedAt, iso(start));
  store.completeReportIndex();
  assert.equal(rows(store), 0);

  store.db.exec('PRAGMA max_page_count=100000');
  assert.deepEqual([listed(store), devices(store, 'app-1')], expected);
  assert.equal(rows(store), 2);
});

test('a row that cannot be kept stops neither the start nor a list nor a transaction', (t) => {
  const file = join(tempDir('report-index-refused-'), 'factory.sqlite'),
    store = open(t, file);
  store.put('deploymentTelemetry', report('app-1', { a: 'installed' }));
  // SQLite itself can undo everything that is open, for example when the disk is full.
  store.db.exec(
    "CREATE TRIGGER full BEFORE INSERT ON report_index BEGIN SELECT RAISE(ROLLBACK,'disk is full'); END;",
  );
  store.close();
  const next = open(t, file),
    expected = [['Name of app-1', 1, 0]];
  assert.deepEqual(listed(next), expected);
  next.transaction(() => {
    next.put('recipe', { id: 'recipe', tenantId: 'lab' });
    assert.deepEqual(listed(next), expected);
  });
  assert.ok(next.get('recipe', 'recipe'));
  assert.equal(rows(next), 0);
  next.db.exec('DROP TRIGGER full');
  assert.deepEqual(listed(next), expected);
  assert.equal(rows(next), 1);
});

test('an index with another format number is built again at the next start', (t) => {
  const file = join(tempDir('report-index-format-'), 'factory.sqlite'),
    store = open(t, file);
  store.put('deploymentTelemetry', report('app-1', { a: 'installed' }));
  store.completeReportIndex();
  const current = content(store),
    format = store.db.prepare('SELECT format FROM report_index_format').all();
  // As another version could leave it: other content, another column and another trigger.
  store.db.exec(`UPDATE report_index_format SET format=format-1;
    UPDATE report_index SET overview='{}';
    ALTER TABLE report_index ADD COLUMN extra TEXT;
    DROP TRIGGER report_index_delete;
    CREATE TRIGGER report_index_delete AFTER DELETE ON records BEGIN SELECT 1; END;`);
  store.close();
  const next = open(t, file);
  assert.deepEqual(content(next), current);
  assert.deepEqual(next.db.prepare('SELECT format FROM report_index_format').all(), format);
  next.remove('deploymentTelemetry', id('app-1'));
  assert.equal(rows(next), 0);
  assert.equal(
    next.all('migration').some((row) => /report-index/.test(row.id)),
    false,
    'the release check compares migration records',
  );
});

/** Reports with every kind of row the stored summary has to describe like the rows themselves. */
function mixedReports() {
  const failed = { state: 'failed', errorHex: '0x00000643', errorCode: 1603 },
    waiting = { state: 'failed', errorHex: '0x87D300C9', errorCode: -2016214839 },
    at = (hours) => iso(start - hours * hour),
    row = (deviceId, state, hours, values = {}) => ({
      deviceId,
      state,
      reportedAt: hours === null ? null : at(hours),
      reportedVersion: '1.0',
      ...values,
    }),
    devices = [
      row('new', 'installed', 0),
      row('future', 'installed', -2),
      row('day', 'installed', 20),
      row('two-days', 'notInstalled', 47),
      row('old', 'installed', 50),
      row('older', 'pendingInstall', 900),
      row('undated', 'installed', null),
      row('failed', 'failed', 3, failed),
      row('waiting', 'failed', 3, waiting),
      // One device with two users: the same outcome, two outcomes, a wait and a failure.
      row('same', 'installed', 1),
      row('same', 'installed', 70),
      row('mixed', 'installed', 1),
      row('mixed', 'failed', 1, failed),
      row('wait-and-fail', 'failed', 2, waiting),
      row('wait-and-fail', 'failed', 2, failed),
      row('part-dated', 'installed', null),
      row('part-dated', 'installed', 5),
      row('conflict', 'unknown', 4, { conflicting: true }),
      row('code', 'unknown', 4, { rawReportState: 'S1' }),
      row('skipped', 'notApplicable', 6),
      row(null, 'installed', 1),
    ],
    earlier = devices.map((item) => ({ ...item, reportedAt: at(9) }));
  return [
    report('install', {}, { devices: { complete: true, pages: 1, rows: devices } }),
    report(
      'update',
      {},
      {
        installContext: 'user',
        // Same name as the first: the list keeps the order in which the reports were stored.
        name: 'Name of install',
        reportTimes: 'utc',
        earlierDeviceRows: earlier,
        users: { rows: [{ id: 'u', conflicting: true }, { id: 'v' }] },
        devices: { complete: true, pages: 1, rows: devices.toReversed() },
      },
    ),
    report(
      'partial',
      {},
      {
        installContext: 'user',
        collectedAt: at(30),
        devices: {
          complete: false,
          pages: 1,
          rows: devices,
          error: { message: 'Intune report export did not complete before the collection timeout' },
        },
      },
    ),
    report('no-answer', {}, { devices: unread, appStatus: 'missing' }),
    // The app of this report was removed from its deployment, and one report is of another tenant.
    report(
      'no-mark',
      { new: 'installed', old: 'failed' },
      { devices: { rows: devices, pages: 1 } },
    ),
    report('removed', { new: 'installed' }),
    report('elsewhere', { new: 'installed' }, { directoryId: 'earlier' }),
  ];
}

test('lists show the same figures from the index as from the stored rows, at every age', (t) => {
  const store = open(t);
  let now = start;
  const service = new DeviceReporting(store, {}, { now: () => now }),
    status = new StatusAutomation(store, { deviceReporting: service, now: () => now }),
    c = vm.createContext({});
  vm.runInContext(consoleFormatSource + browserSource('home-ui.js'), c);
  store.put('recipe', { id: 'recipe', tenantId: 'lab', name: 'App' });
  store.put('recipe', {
    id: 'single',
    tenantId: 'lab',
    name: 'Single',
    profileName: 'Single',
    isDefaultProfile: false,
  });
  for (const [appId, recipeId, updatesOnly, values] of [
    ['older', 'recipe', false, { createdAt: iso(start - 9 * hour) }],
    ['install', 'recipe', false, {}],
    ['update', 'recipe', true, {}],
    ['partial', 'single', false, {}],
    ['removed', 'recipe', true, { deletedAt: iso(start), createdAt: iso(start + hour) }],
  ])
    store.put('publication', {
      id: 'p-' + appId,
      tenantId: 'lab',
      directoryId: 'directory',
      createdAt: iso(start),
      appId,
      recipeId,
      updatesOnly,
      ...values,
    });
  for (const item of mixedReports()) store.put('deploymentTelemetry', item);
  const stored = store
    .all('deploymentTelemetry', 'lab')
    .filter((item) => item.directoryId === 'directory');

  // The same count from the stored rows: every device once, with the result that decides.
  const order = [
      ['failed', 'failed'],
      ['uninstallFailed', 'failed'],
      ['pendingInstall', 'waiting'],
      ['installed', 'installed'],
      ['unknown', 'unknown'],
      ['notInstalled', 'notInstalled'],
      ['notApplicable', 'notApplicable'],
    ],
    counted = (...appIds) => {
      const devices = new Map();
      for (const appId of appIds) {
        const states = new Map();
        for (const row of service.decorate(stored.find((r) => r.appId === appId)).devices.rows) {
          if (!row.deviceId) continue;
          const device = states.get(row.deviceId) || { found: new Set(), skipped: false };
          device.found.add(row.waiting ? 'pendingInstall' : row.state);
          device.skipped ||= row.noSignedInUser === true;
          states.set(row.deviceId, device);
        }
        for (const [deviceId, { found, skipped }] of states) {
          const device = devices.get(deviceId) || { states: new Set(), skipped: true };
          device.states.add(found.size === 1 ? [...found][0] : 'unknown');
          device.skipped &&= skipped;
          devices.set(deviceId, device);
        }
      }
      const figures = deviceFigures([]);
      for (const { states, skipped } of devices.values()) {
        figures.reporting++;
        figures[order.find(([state]) => states.has(state))[1]]++;
        if (skipped) figures.noSignedInUserDevices++;
      }
      return figures;
    };
  for (const hours of [0, 1, 3, 18, 20, 23, 25, 27, 47, 49, 500]) {
    now = start + hours * hour;
    const { apps } = service.dashboard('lab');
    assert.deepEqual(
      apps.map((app) => app.appId),
      ['install', 'update', 'no-answer', 'no-mark', 'partial', 'removed'],
    );
    for (const app of apps) {
      const full = service.decorate(stored.find((item) => item.appId === app.appId));
      assert.deepEqual(app.summary, full.summary, `${app.appId} after ${hours} h`);
      assert.equal(app.collectionTimedOut, full.collectionTimedOut);
      assert.equal(app.collectionFreshness, full.collectionFreshness);
      assert.equal(app.userConflicts, full.users.rows.filter((row) => row.conflicting).length);
      assert.deepEqual(app.figures, full.summary.available ? counted(app.appId) : null);
    }
    c.state = {
      publication: store.all('publication', 'lab'),
      deviceStatus: status.summaries('lab', { includeInactive: true }),
    };
    for (const [recipeId, ...appIds] of [
      ['recipe', 'install', 'update'],
      ['single', 'partial'],
    ]) {
      const { collectedAt, deployments, ...shown } = JSON.parse(
        JSON.stringify(c.applicationDeviceStatus(recipeId)),
      );
      assert.deepEqual(shown, counted(...appIds), `${recipeId} after ${hours} h`);
      assert.equal(deployments, appIds.length);
    }
  }
  for (const { devices, users } of store.reportOverviews('lab', 'directory'))
    assert.equal('rows' in devices || 'rows' in users, false);
  assert.equal(
    store.get('deploymentTelemetry', id('update')).earlierDeviceRows.length,
    21,
    'a rollout that was started before the update still reads them',
  );
});

test('columns keep every report date, and two deployments are joined by device', () => {
  const columns = reportColumns(mixedReports()[0]),
    dates = new Map(columnDates(JSON.parse(JSON.stringify(columns))));
  assert.deepEqual(dates.get('same'), [start - hour, start - 70 * hour]);
  assert.deepEqual(dates.get('part-dated'), [null, start - 5 * hour]);
  assert.deepEqual(dates.get(null), [start - hour]);

  const states = (devices) => reportColumns(report('x', devices)),
    { reporting, installed, failed, waiting, notInstalled } = deviceFigures(
      deviceParts([
        states({ a: 'installed', b: 'failed', c: 'notInstalled' }),
        states({ a: 'installed', b: 'installed', d: 'pendingInstall' }),
      ]),
    );
  assert.deepEqual([reporting, installed, failed, waiting, notInstalled], [4, 1, 1, 1, 1]);
});

/** The figures of the application pages for one deployment profile. */
function figures(store, recipeId) {
  const c = vm.createContext({}),
    service = new DeviceReporting(store, {}, { now: () => start });
  vm.runInContext(consoleFormatSource + browserSource('home-ui.js'), c);
  c.state = {
    publication: store.all('publication', 'lab'),
    deviceStatus: new StatusAutomation(store, {
      deviceReporting: service,
      now: () => start,
    }).summaries('lab', { includeInactive: true }),
  };
  const { installed, failed, reporting } = c.applicationDeviceStatus(recipeId);
  return { installed, failed, reporting };
}
const publish = (store, recipeId, appId, updatesOnly) => {
  store.put('recipe', {
    id: recipeId,
    tenantId: 'lab',
    name: 'App',
    profileName: recipeId,
    isDefaultProfile: false,
  });
  store.put('publication', {
    id: recipeId + appId,
    tenantId: 'lab',
    directoryId: 'directory',
    createdAt: iso(start),
    recipeId,
    appId,
    updatesOnly,
  });
};

test('a failure beside an installation another user postponed is unknown in every figure', (t) => {
  const store = open(t),
    row = (deviceId, userId, errorHex, state = 'failed') => ({
      deviceId,
      userId,
      state,
      errorHex,
      errorCode: Number(errorHex) || null,
      reportedAt: iso(start - hour),
    });
  // 1602: the user postponed it. 1603: the installation failed.
  store.put('deploymentTelemetry', {
    ...report('mixed', {}),
    devices: {
      complete: true,
      pages: 1,
      rows: [
        row('postponed-first', 'one', '0x00000642'),
        row('postponed-first', 'two', '0x00000643'),
        row('failed-first', 'one', '0x00000643'),
        row('failed-first', 'two', '0x00000642'),
        row('only-postponed', 'one', '0x00000642'),
        row('postponed-pending', 'one', '0x00000642'),
        row('postponed-pending', 'two', null, 'pendingInstall'),
        row('contradiction', 'one', '0x00000643'),
        row('contradiction', 'two', null, 'installed'),
        row('postponed-installed', 'one', '0x00000642'),
        row('postponed-installed', 'two', null, 'installed'),
      ],
    },
  });
  const record = store.get('deploymentTelemetry', id('mixed'), 'lab'),
    parts = deviceParts([reportColumns(record)]),
    figures = deviceFigures(parts),
    [overview] = store.reportOverviews('lab', 'directory');
  assert.deepEqual(
    [figures.failed, figures.waiting, figures.unknown, figures.reporting],
    [0, 2, 4, 6],
  );
  assert.deepEqual(
    [
      overview.summary.counts.failed,
      overview.summary.counts.waiting + overview.summary.counts.pendingInstall,
      overview.summary.counts.unknown,
    ],
    [0, 2, 4],
    'the history and Needs attention count the same devices',
  );
  assert.equal(overview.summary.conflictingDevices, 4);
});

test('device IDs stay exact, whatever they contain', (t) => {
  const store = open(t),
    ids = ['abc|123', 'abc', '["x"]', 'a,b', ' '];
  store.put(
    'deploymentTelemetry',
    report('install', { [ids[0]]: 'installed', [ids[1]]: 'failed' }),
  );
  store.put(
    'deploymentTelemetry',
    report('update', Object.fromEntries(ids.map((deviceId) => [deviceId, 'installed']))),
  );
  publish(store, 'recipe', 'install', false);
  publish(store, 'recipe', 'update', true);
  assert.deepEqual(figures(store, 'recipe'), {
    installed: 4,
    failed: 1,
    reporting: 5,
  });
  assert.deepEqual(devices(store, 'update').toSorted(), ids.toSorted());
});

test('two profiles with the same Install app each count with their own Update app', (t) => {
  const store = open(t);
  for (const [appId, reported] of Object.entries({
    install: { a: 'installed', b: 'failed' },
    first: { a: 'installed', c: 'installed' },
    second: { b: 'installed', d: 'failed', e: 'failed' },
  }))
    store.put('deploymentTelemetry', report(appId, reported));
  for (const recipeId of ['first', 'second']) {
    publish(store, recipeId, 'install', false);
    publish(store, recipeId, recipeId, true);
  }
  assert.deepEqual(figures(store, 'first'), {
    installed: 2,
    failed: 1,
    reporting: 3,
  });
  assert.deepEqual(figures(store, 'second'), {
    installed: 1,
    failed: 3,
    reporting: 4,
  });
});
