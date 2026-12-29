import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  utimesSync,
  readdirSync,
  renameSync,
  lstatSync,
  existsSync,
  symlinkSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promises as fs } from 'node:fs';
import { Store } from '../server/store.js';
import { Storage } from '../server/storage.js';
import { ServerMaintenance } from '../server/server-maintenance.js';
import { RetentionRecovery, protectionReasons } from '../server/retention-recovery.js';
import { retentionStatus } from '../server/retention-status.js';
import { storageOverview } from '../server/storage-overview.js';
import { Attention } from '../server/attention.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

const now = Date.parse('2026-09-20T12:00:00Z'),
  old = '2026-01-01T00:00:00Z';
function age(path, when = old) {
  if (lstatSync(path).isDirectory())
    for (const name of readdirSync(path)) age(join(path, name), when);
  utimesSync(path, new Date(when), new Date(when));
}
function fixture(t) {
  const root = tempDir('flytimp-retention-'),
    dataDir = join(root, 'data'),
    store = new Store(join(dataDir, 'factory.sqlite'), { now: () => now });
  const worker = { busy: false, controlBusy: false },
    storage = new Storage(store, worker, dataDir, {
      disk: () => ({ bavail: 80 * 1024 ** 3, bsize: 1 }),
    });
  let operation = null;
  const updates = { record: () => operation, version: '0.53.0' };
  const maintenance = new ServerMaintenance(store, worker, storage, root, dataDir, updates, {
    legacyTemp: join(root, 'temp'),
    now: () => now,
  });
  const retention = new RetentionRecovery(store, {}, worker, storage, {}),
    tenant = store.put('tenant', { id: 'customer', name: 'Customer', directoryId: 'directory' }),
    recipe = store.put('recipe', {
      id: 'app',
      tenantId: tenant.id,
      name: 'Example',
      profileName: 'Default',
    });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    dataDir,
    store,
    worker,
    storage,
    maintenance,
    retention,
    tenant,
    recipe,
    setOperation: (o) => (operation = o),
  };
}
function backup(c, name, date = old, { verified = true } = {}) {
  const path = join(c.maintenance.roots.backup, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'factory.sqlite'), 'backup fixture');
  if (verified)
    writeFileSync(
      join(path, 'maintenance-receipt.json'),
      JSON.stringify({
        schema: 1,
        kind: 'backup',
        root: c.root,
        path,
        version: '0.31.5',
        completedAt: date,
        verified: true,
      }),
    );
  age(path, date);
  return path;
}
function build(c, id, version, date = old) {
  const path = join(c.storage.root, id);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'app.intunewin'), 'fixture bytes');
  age(path, date);
  return c.store.put('build', {
    id,
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    recipe: c.recipe,
    release: { version, architecture: 'x64' },
    createdAt: date,
    packagePath: join(path, 'app.intunewin'),
  });
}
function override(c, options = {}) {
  return c.retention.savePolicy(
    c.tenant,
    c.recipe.id,
    {
      revision: c.retention.policy(c.tenant, c.recipe.id).revision,
      enabled: true,
      localArtifacts: true,
      intuneApps: false,
      keepVersions: 2,
      minAgeDays: 7,
      protectedVersions: [],
      ...options,
    },
    'admin',
  );
}

test('effective status distinguishes inherited cleanup, saved override, changed authorization and blocked execution', async (t) => {
  const c = fixture(t);
  c.storage.save({ ...c.storage.policy(), enabled: true }, 'admin');
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe).enabled, true);
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe).source, 'server');
  override(c);
  let status = retentionStatus(c.store, c.tenant, c.recipe);
  assert.equal(status.enabled, false);
  assert.equal(status.status, 'automation-off');
  assert.equal(status.attention, true);
  const schedule = {
    id: 'customer:app',
    tenantId: 'customer',
    recipeId: 'app',
    enabled: true,
    directoryId: 'directory',
    policyRevision: 1,
    status: 'scheduled',
    nextRunAt: now,
  };
  c.store.put('retentionAutomation', schedule);
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe).enabled, true);
  override(c);
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe).status, 'review-required');
  c.store.put('retentionAutomation', {
    ...schedule,
    policyRevision: 2,
    status: 'queued',
    lastJobId: 'job',
  });
  c.store.put('lifecycleJob', {
    id: 'job',
    tenantId: 'customer',
    status: 'paused',
    error: 'Reference scan failed',
  });
  status = retentionStatus(c.store, c.tenant, c.recipe);
  assert.equal(status.status, 'blocked');
  assert.match(status.detail, /Reference scan failed/);
  c.store.put('lifecycleJob', { id: 'job', tenantId: 'customer', status: 'completed' });
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe).status, 'completed');
  c.store.put('lifecycleJob', { id: 'job', tenantId: 'customer', status: 'running' });
  assert.equal(retentionStatus(c.store, c.tenant, c.recipe).status, 'running');
  assert.equal(
    retentionStatus(c.store, { ...c.tenant, directoryId: 'different' }, c.recipe).status,
    'review-required',
  );
});
test('disabled application override cannot fall through into automatic global deletion', async (t) => {
  const c = fixture(t);
  const oldBuild = build(c, 'old', '1'),
    recent = build(c, 'recent', '2', '2026-02-01');
  c.storage.save({ ...c.storage.policy(), enabled: true, keepVersions: 1, maxAgeDays: 1 }, 'admin');
  assert.equal((await c.storage.plan()).entries.find((e) => e.id === 'old').selected, true);
  override(c, { enabled: false });
  const entry = (await c.storage.plan()).entries.find((e) => e.id === 'old');
  assert.equal(entry.selected, undefined);
  assert.match(entry.reasons.join(), /disabled by this application/);
  await c.storage.clean();
  assert.ok(existsSync(oldBuild.packagePath));
  assert.ok(existsSync(recent.packagePath));
});
test('Intune decision copy describes retirement and the customer default', (t) => {
  const c = fixture(t);
  c.retention.saveIntunePolicy(
    c.tenant,
    c.recipe.id,
    { enabled: true, keepVersions: 2, minAgeDays: 7, revision: 0 },
    'admin',
  );
  const { detail, attention } = retentionStatus(c.store, c.tenant, c.recipe, { intune: true });
  assert.equal(attention, true);
  assert.match(detail, /automatic retirement off/i);
  assert.match(detail, /follow the customer default/i);
});
test('following the server policy requires a fresh reviewed preview, preserves separate Intune policy and revokes combined automation', async (t) => {
  const c = fixture(t);
  build(c, 'old', '1');
  build(c, 'new', '2', '2026-02-01');
  c.storage.save({ ...c.storage.policy(), enabled: true, keepVersions: 1, maxAgeDays: 1 }, 'admin');
  override(c);
  c.store.put('intuneRetention', {
    id: 'customer:app',
    tenantId: 'customer',
    recipeId: 'app',
    directoryId: 'directory',
    enabled: true,
    revision: 1,
  });
  const before = c.store.all('profileRetention');
  let preview = await c.retention.followServerPreview(c.tenant, c.recipe.id);
  assert.deepEqual(c.store.all('profileRetention'), before);
  assert.equal(preview.entries.filter((e) => e.selected).length, 1);
  const inspect = c.storage.inspect.bind(c.storage);
  let changed = false;
  c.storage.inspect = async (dir) => {
    const result = await inspect(dir);
    if (!changed) {
      changed = true;
      override(c, { keepVersions: 3 });
    }
    return result;
  };
  await assert.rejects(
    c.retention.followServer(
      c.tenant,
      c.recipe.id,
      { confirm: true, revision: preview.revision },
      'admin',
    ),
    /state changed/,
  );
  assert.equal(c.retention.policy(c.tenant, c.recipe.id).source, 'application');
  c.storage.inspect = inspect;
  c.store.put('build', { ...c.store.get('build', 'old'), pinned: true });
  await assert.rejects(
    async () =>
      await c.retention.followServer(
        c.tenant,
        c.recipe.id,
        { confirm: true, revision: preview.revision },
        'admin',
      ),
    /changed/,
  );
  preview = await c.retention.followServerPreview(c.tenant, c.recipe.id);
  await assert.rejects(
    async () =>
      await c.retention.followServer(
        c.tenant,
        c.recipe.id,
        { confirm: false, revision: preview.revision },
        'admin',
      ),
  );
  await c.retention.followServer(
    c.tenant,
    c.recipe.id,
    { confirm: true, revision: preview.revision },
    'admin',
  );
  assert.equal(c.retention.policy(c.tenant, c.recipe.id).source, 'default');
  assert.equal(c.store.get('retentionAutomation', 'customer:app').enabled, false);
  assert.equal(c.store.get('intuneRetention', 'customer:app').enabled, true);
  assert.equal((await c.storage.plan()).entries.find((e) => e.id === 'old').selected, undefined);
});
test('overview identifies package versions and ages without querying Intune, and saved inactive cleanup appears in attention', async (t) => {
  const c = fixture(t);
  build(c, 'old', '1');
  override(c);
  const d = await storageOverview(c.storage, c.maintenance, c.tenant);
  assert.equal(d.local.entries[0].builds[0].name, 'Example');
  assert.ok(d.local.entries[0].eligibleAt);
  assert.equal(d.applications[0].local.attention, true);
  assert.equal(d.maintenance.policy.enabled, false);
  const items = new Attention(c.store, {}).forTenant(c.tenant.id);
  assert.ok(items.some((i) => i.kind === 'retention' && i.title === 'Local cleanup needs review'));
});
test('storage overview reports disk capacity and available space from the same sample', async (t) => {
  const c = fixture(t);
  let samples = 0;
  c.storage.disk = () => {
    samples++;
    return { blocks: 160, bavail: 20, bsize: 4096 };
  };
  const { local } = await storageOverview(c.storage, c.maintenance, c.tenant);
  assert.equal(samples, 1);
  assert.equal(local.capacityBytes, 655360);
  assert.equal(local.freeBytes, 81920);
});

test('storage folder explanations use operator-facing cleanup terminology', async (t) => {
  const c = fixture(t);
  build(c, 'old', '1');
  override(c, { enabled: false });
  const orphan = join(c.storage.root, 'orphan');
  mkdirSync(orphan);
  age(orphan, new Date(now));
  const { local } = await storageOverview(c.storage, c.maintenance, c.tenant);
  assert.ok(
    local.entries
      .find((e) => e.id === 'old')
      .reasons.includes('Automatic cleanup is off for this application'),
  );
  assert.ok(
    local.entries.find((e) => e.id === 'orphan').reasons.includes('Output in grace period'),
  );
});

test('storage ledger counts only maintenance roots on the artifacts volume', async (t) => {
  const c = fixture(t);
  backup(c, 'backup');
  const stage = join(c.maintenance.roots.legacy, 'release-1700000000-stage');
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, 'payload'), 'outside');
  const scan = await c.maintenance.plan();
  const stat = fs.stat.bind(fs);
  t.mock.method(fs, 'stat', async (path, options) => {
    const result = await stat(path, options);
    if (path === c.maintenance.roots.legacy) return { dev: result.dev + 1n };
    return result;
  });
  const { maintenance } = await storageOverview(c.storage, c.maintenance, c.tenant);
  assert.deepEqual(maintenance.volumeUsage, {
    sameVolumeBytes: scan.totalBytes - 7,
    otherVolumeBytes: 7,
    unknownVolumeBytes: 0,
  });
});

function deployment(c, input = {}) {
  writeFileSync(
    join(c.dataDir, 'release-deployment.json'),
    JSON.stringify({ version: '0.53.0', installedAt: '2026-09-01T12:00:00Z', ...input }),
  );
}

test('legacy adoption excludes unknown names, unsafe paths and current or newer folders', async (t) => {
  const c = fixture(t),
    unverified = { verified: false },
    candidate = backup(c, 'before-0.44.0-20260101-000000', old, unverified),
    rollback = backup(c, 'before-0.45.0-20260102-000000', old, unverified),
    operation = backup(c, 'before-0.46.0-20260103-000000', old, unverified),
    young = backup(c, 'before-0.47.0-20260910-000000', '2026-09-10', unverified),
    unknown = backup(c, 'manual-copy', old, unverified),
    broken = backup(c, 'before-0.48.0-20260104-000000', old, unverified),
    redirected = join(c.maintenance.roots.backup, 'before-0.49.0-20260105-000000'),
    nested = join(candidate, 'before-0.50.0-20260106-000000');
  mkdirSync(nested);
  age(candidate);
  symlinkSync(candidate, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(broken, 'maintenance-receipt.json'), 'invalid receipt');
  assert.equal((await c.maintenance.legacyPreview()).qualified.length, 0);
  deployment(c, { version: '0.52.0' });
  assert.match((await c.maintenance.legacyPreview()).reason, /deployment time/i);
  deployment(c, { backup: rollback });
  c.setOperation({ phase: 'failed', backup: operation });
  const blocked = await c.maintenance.legacyPreview();
  assert.equal(blocked.qualified.length, 0);
  assert.match(blocked.reason, /platform update/i);
  c.setOperation({ phase: 'completed', backup: operation });
  const preview = await c.maintenance.legacyPreview();
  assert.deepEqual(
    preview.qualified.map((e) => e.path),
    [candidate],
  );
  const exclusions = new Map(preview.excluded.map((e) => [e.path, e.reason]));
  assert.match(exclusions.get(rollback), /rollback/i);
  assert.match(exclusions.get(operation), /rollback/i);
  assert.match(exclusions.get(young), /deployment/i);
  assert.match(exclusions.get(unknown), /name/i);
  assert.match(exclusions.get(redirected), /junction|symbolic/i);
  assert.match(exclusions.get(broken), /receipt/i);
  assert.equal(exclusions.has(nested), false);
});

test('legacy adoption requires fresh review, writes each receipt once and applies normal retention', async (t) => {
  const c = fixture(t);
  const paths = ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01'].map((when, i) =>
    backup(c, `before-0.4${i}.0-${when.replaceAll('-', '')}-000000`, when, { verified: false }),
  );
  const legacyStage = join(c.maintenance.roots.legacy, 'release-1700000000-stage');
  mkdirSync(legacyStage, { recursive: true });
  age(legacyStage);
  deployment(c);
  const { revision } = await c.maintenance.legacyPreview();
  writeFileSync(join(paths[0], 'changed'), 'changed');
  age(paths[0]);
  await assert.rejects(
    c.maintenance.acceptLegacy({ revision, confirm: true }, 'admin'),
    /changed/i,
  );
  assert.ok(paths.every((path) => !existsSync(join(path, 'maintenance-receipt.json'))));

  const preview = await c.maintenance.legacyPreview(),
    input = { revision: preview.revision, confirm: true };
  const result = await c.maintenance.acceptLegacy(input, 'admin');
  assert.equal(result.accepted.length, 5);
  assert.equal(result.errors.length, 0);
  const receiptPath = join(paths[0], 'maintenance-receipt.json'),
    receipt = readFileSync(receiptPath, 'utf8');
  assert.deepEqual(JSON.parse(receipt), {
    schema: 1,
    kind: 'backup',
    root: c.root,
    path: paths[0],
    verified: true,
    completedAt: new Date(old).toISOString(),
    version: '0.40.0',
    accepted: {
      by: 'admin',
      at: new Date(now).toISOString(),
      reason: 'Accepted by operator as a completed legacy upgrade',
    },
  });
  const stage = JSON.parse(readFileSync(join(legacyStage, 'maintenance-receipt.json'), 'utf8'));
  assert.equal(stage.kind, 'staging');
  assert.equal(stage.version, null);
  await assert.rejects(c.maintenance.acceptLegacy(input, 'admin'), /changed/i);
  assert.equal(readFileSync(receiptPath, 'utf8'), receipt);
  assert.equal(
    c.store.db
      .prepare("SELECT COUNT(*) AS count FROM audit WHERE action = 'maintenance.legacy.accepted'")
      .get().count,
    1,
  );
  const p = await c.maintenance.plan();
  assert.equal(p.entries.find((e) => e.path === paths[0]).eligible, true);
  assert.equal(p.entries.find((e) => e.path === legacyStage).eligible, true);
  for (const path of paths.slice(1)) {
    assert.ok(
      p.entries.find((e) => e.path === path).reasons.includes('Recent upgrade backup retained'),
    );
    assert.ok(existsSync(path));
  }
  assert.ok(existsSync(paths[0]));
  assert.ok(existsSync(legacyStage));
});

test('legacy adoption separates successful receipts, cleanup warnings and per-folder failures', async (t) => {
  const c = fixture(t);
  const [clean, warn, fail] = [1, 2, 3].map((n) =>
    backup(c, `before-0.44.${n}-20260101-000000`, old, { verified: false }),
  );
  const receipt = 'maintenance-receipt.json';
  deployment(c);
  const { revision } = await c.maintenance.legacyPreview();
  const link = fs.link.bind(fs),
    unlink = fs.unlink.bind(fs);
  t.mock.method(fs, 'link', (source, destination) => {
    if (destination === join(fail, receipt)) throw Error('Receipt write failed');
    return link(source, destination);
  });
  t.mock.method(fs, 'unlink', (path) => {
    if (path.startsWith(warn) && path.endsWith('.receipt')) {
      assert.equal(lstatSync(warn).mtime.toISOString(), new Date(old).toISOString());
      throw Error('Temporary file is busy');
    }
    return unlink(path);
  });
  const { accepted, errors, warnings } = await c.maintenance.acceptLegacy(
    { revision, confirm: true },
    'admin',
  );
  assert.equal(accepted.length, 2);
  assert.equal(errors.length, 1);
  assert.match(errors[0].error, /Receipt write failed/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].warning, /Temporary file is busy/);
  for (const path of [clean, warn]) {
    assert.ok(existsSync(join(path, receipt)));
    assert.equal(lstatSync(path).mtime.toISOString(), new Date(old).toISOString());
  }
  assert.ok(!existsSync(join(fail, receipt)));
  assert.ok(readdirSync(fail).every((name) => !name.endsWith('.receipt')));
});

test('legacy adoption rolls back its receipt if a junction redirects the folder during link', async (t) => {
  const c = fixture(t),
    path = backup(c, 'before-0.44.0-20260101-000000', old, { verified: false }),
    moved = join(c.root, 'redirected');
  deployment(c);
  const { revision } = await c.maintenance.legacyPreview(),
    link = fs.link.bind(fs);
  t.mock.method(fs, 'link', async (source, destination) => {
    renameSync(path, moved);
    symlinkSync(moved, path, process.platform === 'win32' ? 'junction' : 'dir');
    await link(source, destination);
  });
  const result = await c.maintenance.acceptLegacy({ revision, confirm: true }, 'admin');
  assert.deepEqual(result.accepted, []);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].error, /redirected/i);
  assert.deepEqual(readdirSync(moved), ['factory.sqlite']);
});
test('maintenance keeps newest backups, grace periods, rollback evidence and all unverified legacy folders', async (t) => {
  const c = fixture(t),
    oldPath = backup(c, 'old'),
    rollback = backup(c, 'rollback', '2026-02-01'),
    newest = backup(c, 'newest', '2026-03-01'),
    young = backup(c, 'young', '2026-09-19'),
    legacy = backup(c, 'legacy', old, { verified: false });
  writeFileSync(join(c.dataDir, 'release-deployment.json'), JSON.stringify({ backup: rollback }));
  const p = await c.maintenance.plan({
    enabled: true,
    keepBackups: 1,
    backupDays: 30,
    stagingDays: 7,
  });
  assert.equal(p.entries.find((e) => e.path === oldPath).eligible, true);
  assert.equal(p.entries.find((e) => e.path === newest).eligible, true);
  assert.match(
    p.entries.find((e) => e.path === young).reasons.join(),
    /Recent upgrade backup|retention age/,
  );
  assert.match(p.entries.find((e) => e.path === rollback).reasons.join(), /rollback/);
  assert.match(p.entries.find((e) => e.path === legacy).reasons.join(), /Legacy folder/);
  assert.equal(c.maintenance.policy().enabled, false, 'preview does not enable cleanup');
  await c.maintenance.save({ policy: p.policy, revision: p.revision, confirm: true }, 'admin');
  const plan = await c.maintenance.plan(),
    result = await c.maintenance.clean({ confirm: true, revision: plan.revision }, 'admin');
  assert.equal(result.errors.length, 0);
  assert.equal(existsSync(oldPath), false);
  assert.equal(existsSync(legacy), true);
  assert.equal(existsSync(rollback), true);
  assert.equal(existsSync(young), true);
});
test('maintenance rejects stale approval, unknown updates, nested junctions and redirected ancestors', async (t) => {
  const c = fixture(t),
    target = backup(c, 'old');
  backup(c, 'newer', '2026-02-01');
  const policy = { enabled: false, keepBackups: 1, backupDays: 1, stagingDays: 1 };
  let plan = await c.maintenance.plan(policy);
  writeFileSync(join(target, 'changed.txt'), 'changed');
  await assert.rejects(
    c.maintenance.save({ policy, revision: plan.revision, confirm: true }, 'admin'),
    /changed/,
  );
  assert.ok(existsSync(target));
  c.setOperation({ operationId: 'active', phase: 'failed' });
  plan = await c.maintenance.plan(policy);
  assert.equal(
    plan.entries.some((e) => e.eligible),
    false,
  );
  c.setOperation(null);
  const outside = join(c.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep'), 'keep');
  symlinkSync(outside, join(target, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  plan = await c.maintenance.plan(policy);
  assert.match(plan.entries.find((e) => e.path === target).reasons.join(), /junction/);
  assert.ok(existsSync(join(outside, 'keep')));
  const parent = join(c.root, 'redirect');
  symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(c.maintenance.inspect(parent, join(parent, 'child')), /ENOENT|junction/);
  await assert.rejects(c.maintenance.inspect(c.maintenance.roots.backup, outside), /direct child/);
});
test('only completed bound staging is eligible; current update and unresolved stages stay protected', async (t) => {
  const c = fixture(t);
  for (const [id, phase] of [
    ['old', 'completed'],
    ['current', 'completed'],
    ['failed', 'failed'],
  ]) {
    const path = join(c.maintenance.roots.update, id);
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, 'request.json'),
      JSON.stringify({
        operationId: id,
        root: c.root,
        directory: path,
        release: { version: '0.31.5' },
      }),
    );
    writeFileSync(
      join(path, 'state.json'),
      JSON.stringify({ operationId: id, phase, updatedAt: old }),
    );
    age(path);
  }
  c.setOperation({ operationId: 'current', phase: 'completed' });
  const plan = await c.maintenance.plan();
  assert.equal(plan.entries.find((e) => e.name === 'old').eligible, true);
  assert.match(plan.entries.find((e) => e.name === 'current').reasons.join(), /Latest update/);
  assert.equal(plan.entries.find((e) => e.name === 'failed').eligible, false);
  c.worker.busy = true;
  await assert.rejects(
    c.maintenance.clean({ confirm: true, revision: plan.revision }),
    /platform work/,
  );
  assert.equal(c.storage.locked, false);
});
test('maintenance automation is opt-in and rate-limited; scanning never enables or performs deletion', async (t) => {
  const c = fixture(t),
    target = backup(c, 'old');
  for (let i = 1; i <= 3; i++) backup(c, 'new' + i, `2026-02-0${i}`);
  await c.maintenance.automatic();
  assert.equal(c.store.get('maintenanceRun', 'last'), null);
  const p = await c.maintenance.plan({ ...c.maintenance.policy(), enabled: true });
  assert.ok(existsSync(target));
  await c.maintenance.save({ policy: p.policy, revision: p.revision, confirm: true }, 'admin');
  await c.maintenance.automatic();
  assert.equal(existsSync(target), false);
  const last = c.store.get('maintenanceRun', 'last');
  await c.maintenance.automatic();
  assert.deepEqual(c.store.get('maintenanceRun', 'last'), last);
});
test('maintenance policy preview preserves the results scanned under the saved policy', async (t) => {
  const c = fixture(t);
  for (let i = 0; i < 4; i++) backup(c, 'backup-' + i);
  const saved = await c.maintenance.plan();
  const proposed = await c.maintenance.plan({ ...saved.policy, keepBackups: 1 });
  assert.equal(proposed.entries.filter((entry) => entry.eligible).length, 3);
  const current = c.maintenance.status().lastScan;
  assert.equal(current.eligible, 1);
  assert.equal(current.revision, saved.revision);
});
test('composed worker requires late route services and recovery methods', (t) => {
  const { store, worker } = createApplication({
    dataDir: tempDir('runtime-services-'),
    password: 'Runtime test password 2026',
    now: () => now,
  });
  t.after(() => store.close());
  assert.doesNotThrow(() => worker.assertRuntimeServices());
  const inventory = worker.inventory;
  worker.inventory = { ...inventory, publication() {} };
  assert.throws(() => worker.assertRuntimeServices(), /inventory\.publishedRelease/);
  worker.inventory = inventory;
  worker.guidedDeployment = undefined;
  worker.packageRevisions.recovery.tick = null;
  assert.throws(() => worker.assertRuntimeServices(), /guidedDeployment\.tick/);
  worker.guidedDeployment = { tick() {} };
  assert.throws(() => worker.assertRuntimeServices(), /packageRevisions\.recovery\.tick/);
});

test('storage overview and maintenance endpoints enforce administrator access and CSRF', async (t) => {
  const dir = tempDir('flytimp-retention-api-'),
    c = createApplication({
      dataDir: dir,
      password: 'Retention test password 2026',
      now: () => now,
      maintenanceOptions: { legacyTemp: null },
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  assert.equal((await fetch(base + '/storage/overview?tenantId=local')).status, 401);
  assert.equal((await fetch(base + '/storage/maintenance/legacy/preview')).status, 401);
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Retention test password 2026' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0],
    session = await (await fetch(base + '/session', { headers: { cookie } })).json();
  const projection = await fetch(base + '/storage/policy/preview', {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json', 'x-csrf-token': session.csrf },
    body: JSON.stringify({ ...c.storage.policy(), keepVersions: 5 }),
  });
  assert.equal(projection.status, 200);
  assert.equal((await projection.json()).policy.keepVersions, 5);
  assert.equal(c.storage.policy().keepVersions, 2);
  assert.equal(
    (await fetch(base + '/storage/overview?tenantId=local', { headers: { cookie } })).status,
    200,
  );
  const legacy = await fetch(base + '/storage/maintenance/legacy/preview', { headers: { cookie } });
  assert.equal(legacy.status, 200);
  assert.deepEqual((await legacy.json()).qualified, []);
  const acceptLegacy = (csrf, revision = 'unreviewed') =>
    fetch(base + '/storage/maintenance/legacy/confirm', {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'application/json',
        ...(csrf && { 'x-csrf-token': csrf }),
      },
      body: JSON.stringify({ confirm: true, revision }),
    });
  assert.equal((await acceptLegacy()).status, 403);
  assert.equal((await acceptLegacy(session.csrf)).status, 409);

  const candidate = backup(c, 'before-0.44.0-20260101-000000', old, { verified: false });
  deployment(c, { version: c.platformUpdates.version });
  const { revision } = await c.maintenance.legacyPreview();
  const inspect = c.maintenance.inspect.bind(c.maintenance);
  let writeStatus,
    sawLockedInspection = false;
  c.maintenance.inspect = async (root, path) => {
    if (path === candidate && writeStatus === undefined) {
      assert.equal(c.storage.locked, false);
      const changed = await fetch(base + '/job-history/policy', {
        method: 'PUT',
        headers: { cookie, 'Content-Type': 'application/json', 'x-csrf-token': session.csrf },
        body: JSON.stringify({ days: 45 }),
      });
      writeStatus = changed.status;
    } else if (path === candidate) {
      sawLockedInspection = c.storage.locked;
    }
    return inspect(root, path);
  };
  const accepted = await acceptLegacy(session.csrf, revision);
  assert.equal(writeStatus, 200, 'a console write succeeds while the confirmation scans');
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).accepted.length, 1);
  assert.equal(sawLockedInspection, true, 'the reviewed folder is re-inspected under the lock');
  assert.equal(
    (
      await fetch(base + '/storage/maintenance/preview', {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
    403,
  );
  c.store.put('user', { ...c.store.get('user', 'admin'), role: 'operator' });
  assert.equal(
    (await fetch(base + '/storage/maintenance/legacy/preview', { headers: { cookie } })).status,
    403,
  );
  assert.equal((await acceptLegacy(session.csrf)).status, 403);
  assert.equal(
    (await fetch(base + '/storage/overview?tenantId=local', { headers: { cookie } })).status,
    403,
  );
  assert.equal(
    (
      await fetch(base + '/storage/maintenance/preview', {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json', 'x-csrf-token': session.csrf },
        body: '{}',
      })
    ).status,
    403,
  );
});

test('artifact scans and cleanup yield to timers, and cleanup locks only its destructive work', async (t) => {
  const c = fixture(t);
  for (let i = 0; i < 10; i++) build(c, 'old-' + i, String(i));
  c.storage.save({ ...c.storage.policy(), keepVersions: 1, maxAgeDays: 1 }, 'admin');
  let ticks = 0;
  const timer = setInterval(() => ticks++, 0);
  try {
    const plan = await c.storage.plan();
    assert.ok(ticks > 0, 'scan yields');
    ticks = 0;
    const result = await c.storage.clean('admin', false, plan.revision);
    assert.equal(result.removed.length, 9);
    assert.ok(ticks > 0, 'cleanup yields');
    assert.equal(c.storage.locked, false);
  } finally {
    clearInterval(timer);
  }
});
test('cleanup checks reviewed revisions under its lock and rejects a protection edit during reinspection', async (t) => {
  const c = fixture(t),
    oldBuild = build(c, 'old', '1');
  build(c, 'new', '2', '2026-02-01');
  c.storage.save({ ...c.storage.policy(), keepVersions: 1, maxAgeDays: 1 }, 'admin');
  const reviewed = await c.storage.plan();
  c.store.put('build', { ...oldBuild, pinned: true });
  await assert.rejects(c.storage.clean('admin', false, reviewed.revision), /state changed/);
  assert.ok(existsSync(oldBuild.packagePath));
  c.store.put('build', { ...oldBuild, pinned: false });
  const next = await c.storage.plan(),
    inspect = c.storage.inspect.bind(c.storage);
  let seen = 0;
  c.storage.inspect = async (dir) => {
    const result = await inspect(dir);
    if (dir.endsWith('old') && ++seen === 2) {
      assert.equal(c.storage.locked, true);
      c.store.put('build', { ...oldBuild, pinned: true });
    }
    return result;
  };
  const result = await c.storage.clean('admin', false, next.revision);
  assert.equal(result.removed.length, 0);
  assert.match(result.errors[0].error, /state changed/);
  assert.ok(existsSync(oldBuild.packagePath));
});
test('a folder edit during final cleanup inspection is rejected even when its byte count is unchanged', async (t) => {
  const c = fixture(t),
    b = build(c, 'old', '1');
  build(c, 'new', '2', '2026-02-01');
  c.storage.save({ ...c.storage.policy(), keepVersions: 1, maxAgeDays: 1 }, 'admin');
  const plan = await c.storage.plan(),
    inspect = c.storage.inspect.bind(c.storage);
  let visits = 0;
  c.storage.inspect = async (dir) => {
    if (dir.endsWith('old') && ++visits === 2) writeFileSync(b.packagePath, 'changed bytes');
    return inspect(dir);
  };
  const result = await c.storage.clean('admin', false, plan.revision);
  assert.equal(result.removed.length, 0);
  assert.ok(existsSync(b.packagePath));
  assert.match(result.errors[0].error, /state changed/);
});
test('busy edits explicitly defer before-build cleanup instead of reporting insufficient disk', async (t) => {
  const c = fixture(t);
  build(c, 'old', '1');
  c.storage.save({ ...c.storage.policy(), enabled: true }, 'admin');
  c.storage.disk = () => ({ bavail: 1, bsize: 1 });
  c.storage.mutations = 1;
  assert.equal((await c.storage.clean('scheduler', true)).skipped, true);
  await assert.rejects(
    c.storage.beforeBuild(),
    (e) => e.code === 'STORAGE_CLEANUP_DEFERRED' && /cleanup deferred/i.test(e.message),
  );
  assert.equal(c.storage.locked, false);
  const inspect = c.storage.inspect.bind(c.storage);
  c.storage.inspect = async (dir) => {
    const result = await inspect(dir);
    c.store.put('build', { ...c.store.get('build', 'old'), pinned: true });
    return result;
  };
  await assert.rejects(
    c.storage.beforeBuild(),
    (e) => e.code === 'STORAGE_CLEANUP_DEFERRED' && /state changed/.test(e.message),
  );
});
test('edits during async removal remain visible before the next folder deletion', async (t) => {
  const c = fixture(t);
  build(c, 'a', '1');
  const next = build(c, 'b', '2');
  build(c, 'c', '3', '2026-02-01');
  c.storage.save({ ...c.storage.policy(), keepVersions: 1, maxAgeDays: 1 }, 'admin');
  const plan = await c.storage.plan(),
    rm = fs.rm;
  t.mock.method(fs, 'rm', async (path, options) => {
    await rm(path, options);
    if (path.endsWith('a')) c.store.put('build', { ...next, pinned: true });
  });
  const result = await c.storage.clean('admin', false, plan.revision);
  assert.deepEqual(result.removed, ['a']);
  assert.ok(existsSync(next.packagePath));
  assert.match(result.errors[0].error, /state changed/);
});
test('indexed protections preserve reasons across many builds and jobs without per-build table scans', async (t) => {
  const c = fixture(t),
    builds = [];
  for (let i = 0; i < 30; i++) {
    const b = build(c, 'b' + i, String(i));
    builds.push(b);
    c.store.put('publication', {
      id: 'p' + i,
      tenantId: c.tenant.id,
      recipeId: c.recipe.id,
      buildId: b.id,
      appId: 'a' + i,
    });
    c.store.put('job', {
      id: 'j' + i,
      tenantId: c.tenant.id,
      kind: 'publish',
      status: i % 2 ? 'queued' : 'interrupted',
      payload: { buildId: b.id },
    });
    c.store.put('validationRun', {
      tenantId: c.tenant.id,
      buildId: b.id,
      status: i % 3 ? 'awaiting-results' : 'completed',
    });
  }
  c.store.put('rollout', { tenantId: c.tenant.id, publicationId: 'p0', status: 'paused' });
  c.store.put('subscription', {
    tenantId: c.tenant.id,
    assignmentMode: 'inherit',
    inheritFromPublicationId: 'p2',
  });
  c.store.put('job', {
    tenantId: c.tenant.id,
    kind: 'retire',
    status: 'failed',
    payload: { publicationId: 'p3' },
  });
  c.store.put('vmValidationRun', {
    tenantId: c.tenant.id,
    previousBuildId: 'b4',
    status: 'cleanup-blocked',
  });
  c.store.put('recoveryCapability', { tenantId: c.tenant.id, buildId: 'b5', enabled: true });
  const expected = builds.map((b) =>
      protectionReasons(c.store, c.tenant.id, {
        buildId: b.id,
        recipeId: b.recipeId,
        version: b.release.version,
      }),
    ),
    counts = new Map(),
    all = c.store.all.bind(c.store);
  c.store.all = (kind, ...args) => {
    counts.set(kind, (counts.get(kind) || 0) + 1);
    return all(kind, ...args);
  };
  const context = c.storage.snapshot();
  for (let i = 0; i < builds.length; i++)
    assert.deepEqual(
      context.protection.reasons(c.tenant.id, {
        buildId: builds[i].id,
        recipeId: c.recipe.id,
        version: builds[i].release.version,
      }),
      expected[i],
    );
  counts.clear();
  const plan = await c.storage.plan();
  assert.equal(plan.entries.length, 30);
  assert.ok(plan.entries.every((e) => e.reasons.includes('Queued work or unresolved upload')));
  assert.ok(
    [...counts.values()].every((n) => n <= 2),
    JSON.stringify([...counts]),
  );
  c.store.put('rollout', { tenantId: c.tenant.id, appId: 'p1', status: 'paused' });
  assert.ok(
    !c.storage.reasons(builds[1]).includes('Active or paused rollout'),
    'publication and app identifiers occupy distinct indexes',
  );
});
test('maintenance permits console mutations during scanning and rechecks policy before deletion', async (t) => {
  const c = fixture(t);
  backup(c, 'old');
  backup(c, 'new', '2026-09-01');
  const plan = await c.maintenance.plan(),
    scan = c.maintenance.plan.bind(c.maintenance);
  let checked = false;
  c.maintenance.plan = async () => {
    assert.equal(c.storage.locked, false);
    c.storage.mutations = 1;
    await new Promise((r) => setTimeout(r, 1));
    checked = true;
    c.storage.mutations = 0;
    return scan();
  };
  const result = await c.maintenance.clean({ confirm: true, revision: plan.revision }, 'admin');
  assert.ok(checked);
  assert.equal(result.errors.length, 0);
  assert.equal(c.storage.locked, false);
});
