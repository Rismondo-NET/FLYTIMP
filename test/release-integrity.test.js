import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

const tool = new URL('../tools/verify-release-integrity.mjs', import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  '$1',
);
function fixture() {
  const root = tempDir('factory-integrity-');
  mkdirSync(join(root, 'data'));
  const store = new Store(join(root, 'data', 'factory.sqlite'), {
    now: () => Date.parse('2026-07-01T12:00:00.000Z'),
  });
  store.put('tenant', { id: 'customer', name: 'Customer' });
  store.put('deploymentReportSchedule', {
    id: 'manual',
    tenantId: 'customer',
    appId: 'app-1',
    enabled: true,
    intervalHours: 24,
    changedBy: 'operator',
  });
  writeFileSync(join(root, 'served.txt'), 'installed file\n');
  writeFileSync(
    join(root, 'release-manifest.json'),
    JSON.stringify({
      version: '9.9.9',
      files: [
        {
          path: 'served.txt',
          sha256: createHash('sha256')
            .update(readFileSync(join(root, 'served.txt')))
            .digest('hex'),
        },
      ],
    }),
  );
  return { root, store };
}
const run = (root, mode) => {
  try {
    return {
      code: 0,
      evidence: JSON.parse(
        execFileSync(process.execPath, [tool, root, mode, 'release-test'], { encoding: 'utf8' }),
      ),
    };
  } catch (error) {
    return { code: error.status, evidence: JSON.parse(String(error.stdout)) };
  }
};

test('Job history reads preserve every hashed kind and saving the setting changes only its policy', async (t) => {
  const { root, store } = fixture(),
    password = 'testing password 123';
  t.mock.timers.enable({ apis: ['Date'], now: store.now() });
  const { app } = createApplication({
      store,
      dataDir: join(root, 'data'),
      now: store.now,
      password,
    }),
    server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`,
    login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    }),
    headers = {
      cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await login.json()).csrf,
      'content-type': 'application/json',
    };
  store.put('job', {
    id: 'finished',
    tenantId: 'local',
    kind: 'discover',
    status: 'succeeded',
    finishedAt: new Date(store.now() - 32 * 86400000).toISOString(),
    payload: {},
  });
  assert.equal(run(root, 'before').code, 0);
  for (const path of ['/tenants/local/state', '/tenants/local/jobs/activity']) {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(data.job || data.jobs, []);
  }
  const read = run(root, 'after');
  assert.equal(read.code, 0);
  assert.deepEqual(read.evidence.changedRecords, []);

  const saved = await fetch(base + '/job-history/policy', {
    headers,
    method: 'PUT',
    body: JSON.stringify({ days: 60 }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { days: 60 });
  assert.deepEqual(run(root, 'after').evidence.changedRecords, ['jobHistoryPolicy']);
});

test('the first start with the report index passes the check of the platform update', () => {
  const { root, store } = fixture(),
    file = join(root, 'data', 'factory.sqlite'),
    now = store.now;
  store.put('deploymentTelemetry', {
    id: JSON.stringify(['customer', 'app-1']),
    tenantId: 'customer',
    directoryId: 'directory',
    appId: 'app-1',
    devices: { complete: true, rows: [{ deviceId: 'device', state: 'installed' }] },
  });
  // The database as a version without the index leaves it.
  store.db.exec(`DROP TRIGGER report_index_insert; DROP TRIGGER report_index_update;
    DROP TRIGGER report_index_delete; DROP TABLE report_index; DROP TABLE report_index_format;`);
  store.close();
  assert.equal(run(root, 'before').code, 0);
  const updated = new Store(file, { now });
  assert.equal(updated.reportOverviews('customer', 'directory').length, 1);
  updated.close();
  const { code, evidence } = run(root, 'after');
  assert.equal(code, 0);
  assert.deepEqual(evidence.changedRecords, []);
});

test('deployment verification ignores schedules the console maintains and still catches operator configuration changes', () => {
  const f = fixture();
  try {
    assert.equal(run(f.root, 'before').evidence.status, 'captured');
    // The console adds its own report schedules and moves their run state while the release is deployed.
    f.store.put('deploymentReportSchedule', {
      id: 'auto',
      tenantId: 'customer',
      appId: 'app-2',
      enabled: true,
      intervalHours: 12,
      automatic: true,
      changedBy: 'status-automation',
      nextRunAt: '2026-09-14T12:00:00Z',
      failureCount: 0,
    });
    f.store.put('deploymentReportSchedule', {
      id: 'auto',
      tenantId: 'customer',
      appId: 'app-2',
      enabled: true,
      intervalHours: 12,
      automatic: true,
      changedBy: 'status-automation',
      nextRunAt: '2026-09-15T00:00:00Z',
      lastRunAt: '2026-09-14T12:00:01Z',
      failureCount: 0,
    });
    const passed = run(f.root, 'after');
    assert.equal(passed.evidence.status, 'passed', JSON.stringify(passed.evidence.changedRecords));
    assert.equal(passed.code, 0);
    assert.deepEqual(
      passed.evidence.automaticRecords.deploymentReportSchedule,
      { before: 0, after: 1 },
      'added console schedules are reported, not failed',
    );

    // An operator-configured schedule must never change during a deployment.
    f.store.put('deploymentReportSchedule', {
      id: 'manual',
      tenantId: 'customer',
      appId: 'app-1',
      enabled: false,
      intervalHours: 24,
      changedBy: 'operator',
    });
    const failed = run(f.root, 'after');
    assert.equal(failed.evidence.status, 'failed');
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.evidence.changedRecords, ['deploymentReportSchedule']);

    // A record that merely notes automation created it is still customer data.
    f.store.put('publication', {
      id: 'auto',
      tenantId: 'customer',
      recipeId: 'app',
      appId: 'app-1',
      version: '1.0',
      automatic: true,
    });
    run(f.root, 'before');
    f.store.put('publication', {
      id: 'auto',
      tenantId: 'customer',
      recipeId: 'app',
      appId: 'app-1',
      version: '2.0',
      automatic: true,
    });
    const publication = run(f.root, 'after');
    assert.deepEqual(
      publication.evidence.changedRecords,
      ['publication'],
      'automatic publications stay in the comparison',
    );
    f.store.put('publication', {
      id: 'auto',
      tenantId: 'customer',
      recipeId: 'app',
      appId: 'app-1',
      version: '1.0',
      automatic: true,
    });
    // Installed files are still verified against the release manifest.
    writeFileSync(join(f.root, 'served.txt'), 'changed after install\n');
    assert.deepEqual(run(f.root, 'after').evidence.failedFiles, ['served.txt']);
  } finally {
    f.store.close();
  }
});

test('report absence evidence is excluded from release integrity hashes', () => {
  const f = fixture();
  try {
    assert.equal(run(f.root, 'before').evidence.status, 'captured');
    f.store.put('deploymentReportRetention', {
      id: 'retained-report',
      tenantId: 'customer',
      directoryId: 'fixture-directory',
      appId: 'app-1',
      goneAt: new Date(f.store.now()).toISOString(),
      source: 'inventory',
    });
    const result = run(f.root, 'after');
    assert.equal(result.code, 0);
    assert.deepEqual(result.evidence.changedRecords, []);
  } finally {
    f.store.close();
  }
});

test('integrity captures every persisted configuration kind and refuses unknown kinds', () => {
  const f = fixture();
  try {
    for (const kind of [
      'customerIntuneRetention',
      'customerIntuneRetentionAutomation',
      'transitionPolicy',
      'permissionCheck',
      'intuneView',
    ]) {
      f.store.put(kind, { id: 'one', value: 1 });
      run(f.root, 'before');
      f.store.put(kind, { id: 'one', value: 2 });
      assert.deepEqual(run(f.root, 'after').evidence.changedRecords, [kind]);
    }
    f.store.put('unexpectedFutureKind', { id: 'unknown' });
    assert.notEqual(run(f.root, 'before').code, 0);
  } finally {
    f.store.close();
  }
});

test('automatic version observations use the same integrity treatment as telemetry history', () => {
  const { store, root } = fixture();
  try {
    assert.equal(run(root, 'before').code, 0);
    const scope = {
      tenantId: 'customer',
      directoryId: 'directory',
      appId: 'app-1',
      requiredVersion: '2.0',
    };
    store.put('deploymentTelemetryHistory', {
      ...scope,
      id: 'collection',
      collectedAt: '2026-07-01T12:00:00.000Z',
    });
    store.put('deploymentVersionObservation', {
      ...scope,
      id: 'first-observation',
      firstObservedAt: '2026-07-01T12:00:00.000Z',
      incomplete: false,
    });
    const result = run(root, 'after');
    assert.equal(result.code, 0, JSON.stringify(result.evidence));
    assert.deepEqual(result.evidence.changedRecords, []);
  } finally {
    store.close();
  }
});

test('integrity compares the exact logical snapshot across automatic image migration', () => {
  const f = fixture();
  let tenant;
  try {
    tenant = {
      ...f.store.get('tenant', 'customer'),
      settings: { psadtBranding: { logoBase64: 'original/image' } },
    };
    // Simulate an older inline database after its before-update evidence was captured.
    f.store.db
      .prepare("UPDATE records SET body=? WHERE kind='tenant' AND id='customer'")
      .run(JSON.stringify(tenant));
    f.store.db.exec('UPDATE image_storage_migration SET completed=0,cursor=0');
    assert.equal(run(f.root, 'before').code, 0);
  } finally {
    f.store.close();
  }
  const migrated = new Store(join(f.root, 'data', 'factory.sqlite'));
  try {
    const after = run(f.root, 'after');
    assert.equal(after.code, 0, JSON.stringify(after.evidence));
    assert.deepEqual(after.evidence.changedRecords, []);
    migrated.put('tenant', {
      ...tenant,
      settings: { psadtBranding: { logoBase64: 'changed/image' } },
    });
    assert.deepEqual(run(f.root, 'after').evidence.changedRecords, ['tenant']);
  } finally {
    migrated.close();
  }
});

test('release verification reports orphaned public assets', () => {
  const f = fixture();
  try {
    run(f.root, 'before');
    mkdirSync(join(f.root, 'public'));
    writeFileSync(join(f.root, 'public/orphan.js'), 'old release script');
    assert.deepEqual(run(f.root, 'after').evidence.failedFiles, ['extra:public/orphan.js']);
  } finally {
    f.store.close();
  }
});

test('cleanup history and its backfill marker are runtime data while other migration evidence remains protected', () => {
  const f = fixture();
  try {
    f.store.put('migration', { id: 'operator-evidence', value: 1 });
    run(f.root, 'before');
    f.store.put('cleanupHistory', { id: 'item', tenantId: 'customer', outcome: 'deleted' });
    f.store.put('migration', {
      id: 'cleanup-history-v1',
      completedAt: '2026-10-02T12:00:00Z',
      jobs: 1,
      items: 1,
    });
    const passed = run(f.root, 'after');
    assert.equal(passed.code, 0);
    assert.deepEqual(passed.evidence.automaticRecords.migration, { before: 0, after: 1 });
    f.store.put('migration', { id: 'operator-evidence', value: 2 });
    assert.deepEqual(run(f.root, 'after').evidence.changedRecords, ['migration']);
  } finally {
    f.store.close();
  }
});
