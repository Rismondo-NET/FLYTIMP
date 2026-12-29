import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ServerMaintenance } from '../server/server-maintenance.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

const day = 86400000;

function pruningFixture(t, { enabled, databaseBackupFolder } = {}) {
  const dataDir = tempDir('database-pruning-');
  let time = Date.parse('2026-10-02T12:00:00Z') - 366 * day;
  const now = () => time;
  const store = new Store(join(dataDir, 'factory.sqlite'), { now });
  t.after(() => store.close());
  store.audit('operator', 'customer', 'fixture.old');
  time += 366 * day;
  store.put('tenant', { id: 'unreferenced', iconBase64: 'fixture-image' });
  store.remove('tenant', 'unreferenced');
  if (enabled) store.put('maintenancePolicy', { id: 'global', policy: { enabled } });
  const maintenance = new ServerMaintenance(
    store,
    {},
    {},
    dataDir,
    dataDir,
    { record: () => null },
    { now, databaseBackupFolder },
  );
  const retained = (db = store.db) =>
    ['audit', 'image_assets'].map((table) => db.prepare(`SELECT count(*) n FROM ${table}`).get().n);
  assert.deepEqual(retained(), [1, 1]);
  return { maintenance, retained, store, now };
}

test('automatic database maintenance preserves audit history and images when disabled', async (t) => {
  const { maintenance, retained } = pruningFixture(t);
  await maintenance.automaticDatabase();
  assert.deepEqual(retained(), [1, 1]);
  assert.match(maintenance.status().databasePruningBlocked, /maintenance is disabled/i);
});

test('a failed scheduled snapshot blocks pruning even with a recent backup record', async (t) => {
  const { maintenance, retained, store, now } = pruningFixture(t, {
    enabled: true,
    databaseBackupFolder: 'blocked',
  });
  writeFileSync(maintenance.databaseBackupDir, 'a file cannot hold a snapshot');
  store.put('maintenanceRun', { id: 'database-backup', at: new Date(now() - day).toISOString() });
  await assert.rejects(maintenance.automaticDatabase(), /redirected/);
  assert.deepEqual(retained(), [1, 1]);
  assert.match(maintenance.status().databasePruningBlocked, /snapshot failed/i);
});

test('a successful snapshot preserves the rows before automatic pruning deletes them', async (t) => {
  const { maintenance, retained } = pruningFixture(t, { enabled: true });
  await maintenance.automaticDatabase();
  const { databaseBackup, databasePruningBlocked } = maintenance.status();
  assert.equal(databasePruningBlocked, null);
  assert.deepEqual(retained(), [0, 0]);
  const snapshot = new DatabaseSync(join(maintenance.databaseBackupDir, databaseBackup.file), {
    readOnly: true,
  });
  try {
    assert.deepEqual(retained(snapshot), [1, 1]);
  } finally {
    snapshot.close();
  }
});

test('a recent successful backup permits pruning without taking another snapshot', async (t) => {
  const { maintenance, retained } = pruningFixture(t, { enabled: true });
  const backup = await maintenance.backupDatabase();
  await maintenance.automaticDatabase();
  assert.deepEqual(retained(), [0, 0]);
  assert.deepEqual(maintenance.status().databaseBackup, backup);
  assert.equal(maintenance.status().databasePruningBlocked, null);
});

test('online SQLite backup includes WAL commits, yields to timers and retains only managed snapshots', async (t) => {
  const dataDir = tempDir('online-sqlite-backup-');
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const store = new Store(join(dataDir, 'factory.sqlite'), { now });
  t.after(() => store.close());
  store.db.exec('PRAGMA wal_autocheckpoint=0');
  const maintenance = new ServerMaintenance(
    store,
    {},
    {},
    dataDir,
    dataDir,
    { record: () => null },
    { now },
  );
  const folder = maintenance.databaseBackupDir;
  assert.equal(folder, join(dataDir, 'backups', 'database'));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'operator.sqlite'), 'keep');
  store.put('build', {
    id: 'first',
    tenantId: 'customer',
    settings: { logoBase64: 'fixture-image' },
  });
  store.put('deploymentTelemetry', {
    id: 'report',
    tenantId: 'customer',
    directoryId: 'directory',
    devices: { complete: true, rows: [{ deviceId: 'device', state: 'installed' }] },
  });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 2);
  t.after(() => clearInterval(timer));
  const first = await maintenance.backupDatabase(1);
  assert.ok(ticks > 0);
  const snapshot = new Store(join(folder, first.file), { now, dataDir });
  try {
    assert.equal(snapshot.get('build', 'first').settings.logoBase64, 'fixture-image');
    assert.equal(snapshot.reportOverviews('customer', 'directory')[0].summary.counts.installed, 1);
  } finally {
    snapshot.close();
  }
  clock += 86400000;
  store.put('tenant', { id: 'after-first' });
  const second = await maintenance.backupDatabase(1);
  assert.notEqual(first.file, second.file);
  assert.deepEqual(readdirSync(folder).sort(), [second.file, 'operator.sqlite'].sort());
  assert.deepEqual((await maintenance.plan()).entries, []);
  const db = new DatabaseSync(join(folder, second.file), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT id FROM records WHERE kind='tenant'").get().id, 'after-first');
  } finally {
    db.close();
  }
});

test('database backups reject a destination outside data and a redirected backup directory', async (t) => {
  const dataDir = tempDir('online-backup-root-');
  const outside = tempDir('online-backup-outside-');
  const now = () => Date.parse('2026-10-02T12:00:00Z');
  const store = new Store(join(dataDir, 'factory.sqlite'), { now });
  t.after(() => store.close());
  const maintenance = (options) =>
    new ServerMaintenance(store, {}, {}, dataDir, dataDir, { record: () => null }, options);
  assert.throws(() => maintenance({ databaseBackupFolder: outside }), /subdirectory/);
  assert.throws(
    () => maintenance({ databaseBackupFolder: join('private', 'sqlite-backups') }),
    /outside the private directory/,
  );
  symlinkSync(outside, join(dataDir, 'redirected'), 'junction');
  await assert.rejects(
    maintenance({ databaseBackupFolder: 'redirected' }).backupDatabase(),
    /redirected/,
  );
  assert.deepEqual(readdirSync(outside), []);
});

test('the page shows the installed paths and the same last verified backup as a scan', async (t) => {
  const { maintenance, store, now } = pruningFixture(t);
  maintenance.storage.root = join(maintenance.dataDir, 'artifacts');
  delete maintenance.roots.legacy;
  const at = (daysAgo) => new Date(now() - daysAgo * day).toISOString();
  const backup = (name, receipt) => {
    const path = join(maintenance.roots.backup, name);
    mkdirSync(path, { recursive: true });
    if (receipt)
      writeFileSync(
        join(path, 'maintenance-receipt.json'),
        JSON.stringify({
          schema: 1,
          kind: 'backup',
          root: maintenance.root,
          path,
          verified: true,
          ...receipt,
        }),
      );
    return path;
  };
  const agree = async (expected) => {
    // A fresh start has no scan result, and a scan must not change the answer.
    maintenance.lastScan = null;
    assert.equal((await maintenance.backupInformation()).lastPlatformBackupAt, expected);
    const verified = (await maintenance.plan()).entries.filter((entry) => entry.verified);
    assert.equal(
      verified
        .map((entry) => entry.completedAt)
        .sort()
        .at(-1),
      expected,
    );
    assert.equal((await maintenance.backupInformation()).lastPlatformBackupAt, expected);
  };
  const deployed = (path) =>
    writeFileSync(
      join(maintenance.dataDir, 'release-deployment.json'),
      JSON.stringify({ backup: path }),
    );
  await agree(undefined);
  deployed(backup('without-receipt'));
  await agree(undefined);
  backup('older', { completedAt: at(20) });
  backup('earlier', { completedAt: at(10) });
  await agree(at(10));
  backup('unverified', { completedAt: at(5), verified: false });
  backup('other-installation', { completedAt: at(4), root: join(maintenance.root, 'other') });
  backup('in-the-future', { completedAt: at(-1) });
  await agree(at(10));
  deployed(backup('current', { completedAt: at(1) }));
  await agree(at(1));

  store.put('maintenanceRun', { id: 'database-backup', at: at(2) });
  const paths = await maintenance.backupInformation();
  assert.equal(paths.dataDirectory, maintenance.dataDir);
  assert.equal(paths.databasePath, store.file);
  assert.equal(paths.artifactsDirectory, maintenance.storage.root);
  assert.equal(paths.runtimeDirectory, join(maintenance.root, 'runtime'));
  assert.equal(paths.privateDirectory, join(maintenance.dataDir, 'private'));
  assert.equal(paths.lastDatabaseBackupAt, at(2));
});
