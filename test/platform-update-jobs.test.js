import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { PlatformUpdates, writeUpdateState, updateBlockers } from '../server/platform-updates.js';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';

test('platform jobs follow the independent worker, retain history and never enter the package queue', async (t) => {
  const dir = tempDir('platform-jobs-'),
    store = new Store(join(dir, 'test.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'release-manifest.json'), JSON.stringify({ version: '0.31.5' }));
  const worker = { busy: false },
    storage = { locked: false, mutations: 0 },
    updater = new PlatformUpdates(store, worker, storage, dir, dir, '0.31.5', {
      supported: true,
      launch: async () => {},
    });
  store.put('platformUpdateCheck', {
    id: 'current',
    checkedAt: new Date().toISOString(),
    candidate: { version: '0.32.0', key: 'reviewed' },
  });
  await updater.prepare('admin', 'reviewed');
  const first = updater.record(),
    file = join(updater.folder, first.operationId, 'state.json');
  assert.equal(updater.jobs()[0].status, 'running');
  assert.equal(store.all('job').length, 0);
  assert.deepEqual(updateBlockers(store, worker, storage), []);
  writeUpdateState(file, { ...first, phase: 'prepared' });
  assert.equal(updater.jobs()[0].status, 'waiting');
  await updater.install('admin', first.operationId, '0.32.0');
  assert.equal(updater.jobs()[0].status, 'running');
  const finishedAt = '2026-09-20T12:00:00.000Z';
  writeUpdateState(file, {
    ...first,
    phase: 'completed',
    updatedAt: finishedAt,
    finishedAt,
    backup: 'private-host-path',
  });
  const before = updater.jobs()[0];
  assert.equal(before.status, 'succeeded');
  assert.equal(before.finishedAt, finishedAt);
  assert.doesNotMatch(JSON.stringify(before), /private-host-path|reviewed|Reload/);
  await updater.prepare('admin', 'reviewed');
  rmSync(join(updater.folder, first.operationId), { recursive: true, force: true });
  const restarted = new PlatformUpdates(store, worker, storage, dir, dir, '0.31.5', {
    supported: true,
  });
  assert.deepEqual(
    restarted.jobs().find((j) => j.id === before.id),
    before,
  );
  const second = updater.record();
  writeUpdateState(join(updater.folder, second.operationId, 'state.json'), {
    ...second,
    phase: 'prepared',
  });
  await updater.prepare('admin', 'reviewed');
  assert.equal(
    updater.jobs().find((j) => j.operationId === second.operationId).status,
    'cancelled',
  );
  const third = updater.record();
  writeUpdateState(join(updater.folder, third.operationId, 'state.json'), {
    ...third,
    phase: 'failed',
    message: 'Download failed',
    finishedAt,
  });
  assert.equal(updater.jobs().find((j) => j.operationId === third.operationId).status, 'failed');
});

test('installed or older checked releases cannot be prepared again after restart', async (t) => {
  const dir = tempDir('platform-stale-'),
    store = new Store(join(dir, 'test.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const updater = new PlatformUpdates(store, {}, {}, dir, dir, '0.32.0', { supported: true });
  for (const version of ['0.32.0', '0.31.5']) {
    store.put('platformUpdateCheck', {
      id: 'current',
      checkedAt: new Date().toISOString(),
      candidate: { version, key: 'old' },
    });
    assert.equal(updater.status().check.candidate, null);
    await assert.rejects(updater.prepare('admin', 'old'), /Check for updates/);
  }
});

test('legacy operations without start timestamps keep their original history dates when replaced', async (t) => {
  const dir = tempDir('platform-legacy-'),
    store = new Store(join(dir, 'test.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const updater = new PlatformUpdates(store, {}, {}, dir, dir, '0.31.5', {
    supported: true,
    launch: async () => {},
  });
  store.put('platformUpdate', {
    id: 'current',
    operationId: 'legacy',
    release: { version: '0.31.5' },
    phase: 'completed',
  });
  const before = updater.jobs()[0];
  store.put('platformUpdateCheck', {
    id: 'current',
    checkedAt: new Date().toISOString(),
    candidate: { version: '0.32.0', key: 'new' },
  });
  await updater.prepare('admin', 'new');
  assert.deepEqual(
    updater.jobs().find((j) => j.id === before.id),
    before,
  );
});

test('legacy completed updates appear in state and activity only for platform administrators', async () => {
  const f = await profileFixture();
  try {
    f.store.put('platformUpdate', {
      id: 'current',
      operationId: 'legacy-operation',
      release: { version: '0.31.5', sha256: 'private-digest' },
      phase: 'completed',
      message: 'Reload the console',
      backup: 'private-backup',
    });
    for (const path of ['/tenants/local/state', '/tenants/local/jobs/activity']) {
      const result = await f.api(path),
        jobs = result.data.job || result.data.jobs;
      assert.equal(result.status, 200);
      assert.equal(jobs.filter((j) => j.kind === 'platform-update').length, 1);
      assert.doesNotMatch(JSON.stringify(jobs), /private-digest|private-backup|Reload/);
    }
    for (const role of ['operator', 'viewer']) {
      f.store.put('user', { ...f.store.get('user', 'admin'), role });
      for (const path of ['/tenants/local/state', '/tenants/local/jobs/activity']) {
        const result = await f.api(path);
        assert.equal(
          (result.data.job || result.data.jobs).some((j) => j.kind === 'platform-update'),
          false,
        );
      }
      assert.equal((await f.api('/platform-updates')).status, 403);
    }
    assert.equal(f.store.all('job').length, 0);
  } finally {
    await f.close();
  }
});

test('administrators dismiss and restore finished platform updates without changing update history', async () => {
  const f = await profileFixture();
  try {
    const at = '2026-10-10T12:00:00.000Z';
    for (const phase of ['completed', 'cancelled', 'failed'])
      f.store.put('platformUpdateHistory', {
        id: phase,
        operationId: phase,
        release: { version: '0.45.1' },
        phase,
        createdAt: at,
        updatedAt: at,
      });
    const history = JSON.stringify(f.store.all('platformUpdateHistory'));
    const jobs = (await f.api('/tenants/local/jobs/activity')).data.jobs.filter(
      (j) => j.kind === 'platform-update',
    );
    const pick = (id) => jobs.find((j) => j.operationId === id);
    const select = (...ids) => ({
      jobs: ids.map((id) => ({ id: pick(id).id, expectedUpdatedAt: pick(id).updatedAt })),
    });
    // A failure still needs a decision; nothing is dismissed when one selected job is refused.
    const refused = await f.api(
      '/platform-updates/jobs/dismiss',
      'POST',
      select('completed', 'failed'),
    );
    assert.equal(refused.status, 409);
    assert.equal(f.store.all('platformJobDismissal').length, 0);
    const stale = await f.api('/platform-updates/jobs/dismiss', 'POST', {
      jobs: [{ id: pick('completed').id, expectedUpdatedAt: '2026-01-01T00:00:00.000Z' }],
    });
    assert.equal(stale.status, 409);
    const done = await f.api(
      '/platform-updates/jobs/dismiss',
      'POST',
      select('completed', 'cancelled'),
    );
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal(done.data.dismissed, 2);
    assert.equal(JSON.stringify(f.store.all('platformUpdateHistory')), history);
    for (const path of ['/tenants/local/state', '/tenants/local/jobs/activity']) {
      const rows = (await f.api(path)).data;
      const listed = (rows.job || rows.jobs).filter((j) => j.kind === 'platform-update');
      assert.ok(listed.find((j) => j.operationId === 'completed').dismissedAt);
      assert.ok(listed.find((j) => j.operationId === 'cancelled').dismissedAt);
      assert.equal(listed.find((j) => j.operationId === 'failed').dismissedAt, undefined);
    }
    const again = await f.api(
      '/platform-updates/jobs/dismiss',
      'POST',
      select('completed', 'cancelled'),
    );
    assert.equal(again.data.dismissed, 0);
    const restored = await f.api(
      `/platform-updates/jobs/${encodeURIComponent(pick('completed').id)}/restore`,
      'POST',
      {},
    );
    assert.equal(restored.data.restored, true);
    assert.equal(restored.data.job.dismissedAt, undefined);
    assert.deepEqual(
      f.store.all('platformJobDismissal').map((r) => r.operationId),
      ['cancelled'],
    );
    assert.ok(
      f.store.events('').some((event) => event.action === 'platform.jobs.dismissed') &&
        f.store.events('').some((event) => event.action === 'platform.job.restored'),
    );
    f.store.put('user', { ...f.store.get('user', 'admin'), role: 'operator' });
    assert.equal(
      (await f.api('/platform-updates/jobs/dismiss', 'POST', select('cancelled'))).status,
      403,
    );
  } finally {
    await f.close();
  }
});

test('work blocking installation review is explained to administrators in state and activity', async () => {
  const now = () => Date.parse('2026-10-03T12:02:00Z'),
    f = await profileFixture(undefined, undefined, undefined, now);
  try {
    f.worker.busy = true;
    f.worker.queueActivity = { activityId: 'storage-cleanup', startedAt: '2026-10-03T12:00:00Z' };
    f.worker.controlBusy = true;
    f.worker.controlActivity = {
      activityId: 'update-health-script',
      startedAt: '2026-10-03T12:01:00Z',
    };
    f.storage.locked = true;
    f.storage.mutations = 2;
    const status = (await f.api('/platform-updates')).data;
    assert.equal(status.jobs.filter((j) => j.kind === 'platform-work').length, 4);
    const script = status.jobs.find((job) => job.id === 'platform-work:scheduler');
    assert.equal(script.application, 'Update health script');
    assert.equal(script.activityId, 'update-health-script');
    assert.equal(script.scheduled, true);
    assert.match(script.detail, /Intune.*results/);
    assert.ok(status.blockers.includes(script.message));
    const settings = status.jobs.find((job) => job.id === 'platform-work:configuration');
    assert.equal(settings.application, 'Saving platform changes');
    assert.equal(settings.scheduled, false);
    assert.doesNotMatch(status.blockers.join(' '), /Platform work or another/);
    for (const path of ['/tenants/local/state', '/tenants/local/jobs/activity']) {
      const result = await f.api(path),
        jobs = result.data.job || result.data.jobs;
      assert.equal(jobs.filter((j) => j.kind === 'platform-work').length, 4);
      assert.ok(
        jobs.filter((j) => j.kind === 'platform-work').every((j) => j.status === 'running'),
      );
      assert.equal(jobs.find((job) => job.id === script.id).detail, script.detail);
    }
    assert.equal(f.store.all('job').length, 0, 'live platform work never enters the package queue');
    for (const role of ['operator', 'viewer']) {
      f.store.put('user', { ...f.store.get('user', 'admin'), role });
      for (const path of ['/tenants/local/state', '/tenants/local/jobs/activity']) {
        const result = await f.api(path);
        assert.equal(
          (result.data.job || result.data.jobs).some((j) => j.kind === 'platform-work'),
          false,
        );
      }
    }
    f.worker.busy = false;
    f.worker.controlBusy = false;
    f.storage.locked = false;
    f.storage.mutations = 0;
    assert.deepEqual(f.worker.platformUpdates.jobs(), []);
    assert.deepEqual(updateBlockers(f.store, f.worker, f.storage), []);
  } finally {
    await f.close();
  }
});

test('package activity stays visible across customers without counting the same work twice', async () => {
  const now = () => Date.parse('2026-10-03T12:02:00Z'),
    f = await profileFixture(undefined, undefined, undefined, now);
  try {
    f.store.put('tenant', {
      ...f.store.get('tenant', 'local'),
      id: 'other',
      name: 'Other customer',
    });
    f.store.put('job', {
      id: 'source-check',
      tenantId: 'other',
      kind: 'discover',
      status: 'running',
      payload: { recipeId: 'fixture-profile' },
    });
    f.worker.busy = true;
    f.worker.queueActivity = {
      activityId: 'package-jobs',
      jobLabel: 'Source check · Example app · Other customer',
      startedAt: '2026-10-03T12:00:00Z',
      jobId: 'source-check',
    };
    for (const path of ['/state', '/jobs/activity']) {
      for (const scope of ['local', 'other']) {
        const result = await f.api('/tenants/' + scope + path);
        assert.equal(result.status, 200, JSON.stringify(result.data));
        const jobs = result.data.job || result.data.jobs,
          active = jobs.filter((j) => j.status === 'running');
        assert.equal(active.length, 1);
        assert.equal(active[0].kind, scope === 'other' ? 'discover' : 'platform-work');
        if (scope === 'local') {
          assert.match(active[0].application, /Example app/);
          assert.equal(active[0].activityId, 'package-jobs');
          assert.equal(active[0].scheduled, false);
        }
      }
    }
    assert.match(updateBlockers(f.store, f.worker, f.storage).join(' '), /Source check/);
    const c = uiContext(),
      work = f.worker.platformUpdates.jobs()[0];
    c.state.job = [{ id: 'source-check', kind: 'discover', status: 'running' }];
    c.fixtureWork = work;
    vm.runInContext(
      source('platform-updates-ui.js') +
        '\nplatformUpdateData={jobs:[fixtureWork]}; syncPlatformUpdateJobs()',
      c,
    );
    assert.equal(c.state.job.length, 1);
    assert.equal(c.state.job[0].kind, 'discover');
  } finally {
    await f.close();
  }
});

test(
  'scheduler activity identifies the awaited task and control does not block the queue',
  { timeout: 60000 },
  async (t) => {
    const dir = tempDir('platform-scheduler-'),
      store = new Store(join(dir, 'test.sqlite')),
      worker = new Worker(store, {}, dir, dir);
    t.after(() => store.close());
    let release;
    worker.desiredConfiguration = { tick: () => new Promise((resolve) => (release = resolve)) };
    const running = worker.controlTick();
    assert.equal(worker.controlActivity?.activityId, 'desired-configuration');
    assert.match(updateBlockers(store, worker, {}).join(' '), /Apply reviewed settings/);
    release();
    await running;
    assert.equal(worker.controlActivity, null);
    assert.deepEqual(updateBlockers(store, worker, {}), []);
    worker.storage = { automatic: async () => {} };
    worker.mspManagement = {
      tick: async () => {
        throw Error('fixture scheduler failure');
      },
    };
    try {
      await worker.tick();
      assert.equal(worker.queueActivity, null);
      assert.equal(worker.busy, false);
      assert.equal(worker.controlActivity?.activityId, 'desired-configuration');
      assert.ok(
        store
          .events('')
          .some(
            (event) =>
              event.action === 'campaign.tick.failed' &&
              event.detail.error === 'fixture scheduler failure',
          ),
      );
    } finally {
      release();
      await worker.waitForBackground();
    }
  },
);

test('the final content revision scheduler phase reports its actual task using the worker clock', async (t) => {
  const dir = tempDir('platform-revision-scheduler-'),
    store = new Store(join(dir, 'test.sqlite')),
    worker = new Worker(store, {}, dir, dir),
    started = Promise.withResolvers(),
    paused = Promise.withResolvers();
  worker.now = () => Date.parse('2026-10-03T12:00:00Z');
  worker.contentRefreshRevisions = {
    tick: async () => {
      started.resolve();
      await paused.promise;
    },
  };
  const running = worker.controlTick();
  t.after(async () => {
    paused.resolve();
    await running;
    store.close();
  });
  await started.promise;
  assert.equal(worker.controlActivity.activityId, 'package-revisions');
  assert.equal(worker.controlActivity.startedAt, '2026-10-03T12:00:00.000Z');
  assert.match(updateBlockers(store, worker, {}).join(' '), /Package replacements/);
  paused.resolve();
  await running;
  assert.equal(worker.controlActivity, null);
});

const source = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const esc = (s) =>
  String(s ?? '')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
function uiContext() {
  const c = vm.createContext({
    currentUser: { role: 'admin' },
    document: { querySelector: () => ({ content: '0.31.5' }) },
    esc,
    date: (s) => s || 'Not yet',
    title: () => '',
    adminChecked: () => '',
    button: () => '',
    empty: () => '',
    setInterval() {},
    window: { addEventListener() {} },
    state: { job: [] },
  });
  vm.runInContext(consoleBadgeSource + '\n' + consoleFormatSource, c);
  return c;
}

test('reload notice disappears for the loaded console, remains for stale browsers, and retains history', () => {
  const c = uiContext();
  vm.runInContext(source('platform-updates-ui.js'), c);
  vm.runInContext(
    "platformUpdateData={version:'0.31.5',check:null,blockers:[],operation:{phase:'completed',version:'0.31.5',message:'Platform updated. Reload the console to use the new version.'},jobs:[{id:'platform-update:test',kind:'platform-update',status:'succeeded'}]}",
    c,
  );
  assert.doesNotMatch(
    vm.runInContext('platformUpdatesView()', c),
    /Reload console|Update to .*completed/,
  );
  vm.runInContext('syncPlatformUpdateJobs()', c);
  assert.equal(c.state.job[0].status, 'succeeded');
  c.document.querySelector = () => ({ content: '0.31.4' });
  assert.match(vm.runInContext('platformUpdatesView()', c), /Reload console/);
  for (const [phase, label] of [
    ['preparing', 'Preparing update'],
    ['prepared', 'Ready to install'],
    ['installing', 'Installing update'],
    ['failed', 'Update failed'],
  ]) {
    c.document.querySelector = () => ({ content: '0.31.5' });
    vm.runInContext(`platformUpdateData.operation.phase='${phase}'`, c);
    assert.match(vm.runInContext('platformUpdatesView()', c), new RegExp(label));
  }
});

test('platform jobs have approval and failure outcomes without package retry or dismissal', () => {
  const c = uiContext();
  vm.runInContext(
    source('installation-context-ui.js') +
      '\n' +
      source('job-ui.js') +
      '\n' +
      source('management-ui.js'),
    c,
  );
  const job = {
    id: 'platform-update:test',
    kind: 'platform-update',
    application: 'FLYTIMP 0.32.0',
    status: 'waiting',
    message: 'Review installation',
    createdAt: '2026-09-20',
  };
  assert.equal(c.jobsMatching([job], { query: 'FLYTIMP', status: 'attention' }).length, 1);
  assert.equal(
    c.jobOutcome({ ...job, status: 'failed', message: 'Download failed' }),
    'Download failed',
  );
  const nodes = new Map();
  c.$ = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, {});
    return nodes.get(selector);
  };
  c.closeModal = () => {};
  let markup = '';
  c.modal = (html) => (markup = html);
  c.tenantId = 'local';
  c.showPlatformUpdateJob({ ...job, status: 'failed' });
  assert.match(markup, /Platform · all customers/);
  assert.doesNotMatch(markup, /id="job-retry"|id="job-dismiss"|id="job-restore"/);
  c.showPlatformUpdateJob({ ...job, status: 'succeeded', dismissedAt: '2026-10-10' });
  assert.match(markup, /Dismissed 2026-10-10/);
  assert.match(markup, /id="job-restore"/);
});

test('Clear finished jobs includes finished platform updates for administrators only', async () => {
  for (const role of ['admin', 'operator']) {
    const c = uiContext();
    c.currentUser = { role };
    vm.runInContext(
      source('installation-context-ui.js') +
        '\n' +
        source('job-ui.js') +
        '\n' +
        source('management-ui.js'),
      c,
    );
    const requests = [];
    c.tenantId = 'local';
    c.state = { tenant: { id: 'local', name: 'Customer' }, job: [] };
    c.toast = () => {};
    c.render = () => {};
    c.refreshAttention = () => {};
    c.$ = () => ({ hidden: true });
    c.api = async (path, method, body) => {
      requests.push({ path, body });
      return { dismissed: body.jobs.length, jobs: [] };
    };
    const at = '2026-10-10T12:00:00Z';
    c.state.job = [
      { id: 'build', kind: 'build', status: 'succeeded', updatedAt: at },
      { id: 'platform-update:done', kind: 'platform-update', status: 'succeeded', updatedAt: at },
      { id: 'platform-update:wait', kind: 'platform-update', status: 'waiting', updatedAt: at },
      {
        id: 'platform-update:failed',
        kind: 'platform-update',
        status: 'failed',
        needsAttention: true,
        updatedAt: at,
      },
      { id: 'platform-work:worker', kind: 'platform-work', status: 'running', updatedAt: at },
    ];
    await c.dismissFinishedJobs({ disabled: false });
    assert.deepEqual(
      requests.map((r) => [r.path, Array.from(r.body.jobs, (j) => j.id)]),
      [
        ['/tenants/local/jobs/dismiss', ['build']],
        ...(role === 'admin' ? [['/platform-updates/jobs/dismiss', ['platform-update:done']]] : []),
      ],
      role,
    );
  }
});

test('live platform work is searchable, opens read-only details and synchronizes with the dock immediately', () => {
  const c = uiContext();
  c.agoPhrase = () => '';
  vm.runInContext(
    source('installation-context-ui.js') +
      '\n' +
      source('publisher-trust-ui.js') +
      '\n' +
      source('job-ui.js') +
      '\n' +
      source('management-ui.js') +
      '\n' +
      source('platform-updates-ui.js'),
    c,
  );
  const job = {
    id: 'platform-work:scheduler',
    kind: 'platform-work',
    scope: 'platform',
    application: 'Update health script',
    status: 'running',
    activityId: 'update-health-script',
    scheduled: true,
    detail: 'Checks the Intune script and collects its results.',
    message: 'Wait for the Update health script step to finish.',
  };
  assert.equal(
    c.jobsMatching([job], { query: 'Update health', status: 'progress', period: '1' }).length,
    1,
  );
  assert.equal(c.jobDuration(job), 'Timing unavailable');
  const nodes = new Map();
  c.$ = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, {});
    return nodes.get(selector);
  };
  c.closeModal = () => {};
  let markup = '';
  c.modal = (html) => (markup = html);
  c.tenantId = 'local';
  c.state = { job: [job] };
  vm.runInContext('activitySelectedId=state.job[0].id', c);
  const row = c.activityRow(job);
  assert.match(row, /Update health script/);
  assert.match(row, /Checks the Intune script and collects its results/);
  assert.match(row, /on its own schedule/);
  assert.match(row, /Review installation becomes available/);
  c.showJobDetails(job.id);
  assert.match(markup, /Update health script.*Platform · all customers/s);
  assert.match(markup, /Checks the Intune script and collects its results/);
  assert.match(markup, /on its own schedule/);
  assert.match(markup, /Review installation becomes available/);
  assert.doesNotMatch(markup, /id="job-retry"|id="job-dismiss"|id="job-find-upload"/);
  vm.runInContext(
    "activityScope='local'; activityJobs=state.job; platformUpdateData={jobs:[]}; syncPlatformUpdateJobs()",
    c,
  );
  assert.equal(c.state.job.length, 0);
  assert.equal(vm.runInContext('activityJobs.length', c), 0);
  c.fixtureJob = job;
  vm.runInContext('platformUpdateData={jobs:[fixtureJob]}; syncPlatformUpdateJobs()', c);
  assert.equal(vm.runInContext('activityJobs[0].application', c), 'Update health script');
});

test('idle header Jobs stays reachable on every page and Job history opens the existing Packages page', () => {
  const c = uiContext(),
    workspace = { style: { setProperty() {} }, classList: { toggle() {} } },
    dock = { contains: () => false, querySelectorAll: () => [], querySelector: () => null },
    nodes = new Map([
      ['#activity-dock', dock],
      ['#shell', { hidden: false }],
    ]);
  c.$ = (selector) => {
    if (!nodes.has(selector))
      nodes.set(selector, {
        addEventListener() {},
        focus() {},
        setAttribute(k, v) {
          this[k] = v;
        },
      });
    return nodes.get(selector);
  };
  c.document.querySelector = (selector) => (selector === '.workspace' ? workspace : null);
  c.localStorage = { getItem: () => null, setItem() {} };
  c.tenantId = 'local';
  c.state = { tenant: { name: 'Customer' }, job: [] };
  let rendered = 0;
  c.render = () => rendered++;
  vm.runInContext(
    source('installation-context-ui.js') +
      '\n' +
      source('job-ui.js') +
      '\n' +
      source('management-ui.js'),
    c,
  );
  for (const page of ['catalog', 'discover', 'deployments', 'builds', 'platform-updates']) {
    c.page = page;
    c.packageSection = 2;
    c.renderActivity();
    assert.equal(dock.hidden, true, page);
    assert.equal(nodes.get('#activity-toggle')['aria-expanded'], 'false');
    assert.equal(workspace.style.paddingBottom, undefined);
  }
  c.page = 'builds';
  c.packageSection = 0;
  nodes.get('#activity-history').onclick();
  assert.equal(c.packageSection, 2);
  assert.equal(rendered, 1);
  // Restricted browser storage must not make the control disappear or prevent expansion.
  c.localStorage = {
    getItem() {
      throw Error('blocked');
    },
    setItem() {
      throw Error('blocked');
    },
  };
  nodes.get('#activity-toggle').onclick();
  assert.equal(dock.hidden, false);
  assert.equal(nodes.get('#activity-toggle')['aria-expanded'], 'true');
  assert.doesNotMatch(source('delivery-workspace.css'), /#activity-dock\s*\{\s*display\s*:\s*none/);
});
