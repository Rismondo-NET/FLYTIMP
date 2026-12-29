import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { consoleBadgeSource, consoleFormatSource, consoleRouteSource } from './browser-source.js';
import { jobNeedsAttention } from '../server/attention.js';

const source = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const home = source('home-ui.js');
const relativeTime = home.slice(home.indexOf('function ago('), home.indexOf('function until('));

test('sidebar shows an idle explanation whenever no jobs are active', () => {
  for (const rows of [[], [job('done', 'succeeded')], [job('failure', 'failed')]]) {
    const f = sidebarFixture(rows);
    f.c.renderActivity();
    assert.match(f.dock.innerHTML, /No jobs running/);
    assert.match(f.dock.innerHTML, /Builds, uploads and assignments appear here while they run\./);
  }
  const f = sidebarFixture([job('queued', 'queued')]);
  f.c.renderActivity();
  assert.doesNotMatch(f.dock.innerHTML, /No jobs running/);
});

test('the expanded publisher failure compares the issuer and offers admins a confirmation', async () => {
  const row = job('mismatch', 'failed', {
    code: 'INSTALLER_PUBLISHER_MISMATCH',
    payload: { recipeId: 'application' },
    details: {
      signatureStatus: 'Valid',
      actualCN: 'Vendor',
      actualO: 'Vendor',
      actualIssuer: 'CN=Found & Issuer',
      expectedIssuer: 'CN=Old Issuer',
      expectedCN: 'Vendor',
      expectedO: 'Vendor',
      expectedPattern: 'CN=Vendor, O=Vendor',
      mismatches: ['issuer'],
    },
  });
  const f = sidebarFixture([row]);
  for (const role of ['viewer', 'operator', 'admin']) {
    f.c.currentUser.role = role;
    const markup = f.c.activityRow(row);
    assert.match(markup, /Issuer.*CN=Old Issuer.*CN=Found &amp; Issuer/);
    assert.equal(markup.includes('Trust this publisher…'), role === 'admin');
  }
  const calls = [];
  // A refused request leaves the decision available.
  f.c.confirmAction = async () => true;
  f.c.api = async () => {
    throw Error('refused');
  };
  await assert.rejects(f.c.confirmPublisherTrust(row), /refused/);
  assert.match(f.c.activityRow(row), /Trust this publisher…/);
  f.c.confirmAction = async (options) => {
    assert.match(options.description, /valid signature/i);
    assert.match(options.description, /every future build/i);
    assert.match(options.detailsHtml, /Vendor/);
    assert.match(options.detailsHtml, /CN=Found &amp; Issuer/);
    assert.match(options.confirmLabel, /Replace issuer/);
    return true;
  };
  f.c.api = async (path, method, body) => calls.push({ path, method, body });
  f.c.refresh = async () => {};
  f.c.toast = () => {};
  await f.c.confirmPublisherTrust(row);
  assert.equal(calls[0].path, '/tenants/lab/jobs/mismatch/trust-publisher');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body.replaceIssuer, true);
  assert.equal(calls[0].body.expectedIssuer, 'CN=Old Issuer');
  // The row can outlive the request until the next poll; it must not offer the decision twice.
  await f.c.confirmPublisherTrust(row);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(f.c.activityRow(row), /Trust this publisher…/);
  assert.match(f.c.activityRow(row), /Publisher saved\. The work continues in Jobs\./);
});

test('a publisher decision is sent once and names the workflow it continues', async () => {
  const details = {
    signatureStatus: 'Valid',
    actualCN: 'Vendor',
    actualO: 'Vendor',
    actualIssuer: 'CN=Issuer',
    expectedIssuer: '',
    expectedCN: 'Previous',
    expectedO: 'Previous',
    expectedPattern: 'CN=Previous, O=Previous',
    mismatches: ['CN', 'O'],
  };
  const row = (id, payload) =>
    job(id, 'failed', {
      code: 'INSTALLER_PUBLISHER_MISMATCH',
      payload: { recipeId: 'application', ...payload },
      details,
    });
  for (const [id, payload, effect, label, done] of [
    ['standalone', {}, /queues a new package build/, 'build again', /Build queued/],
    [
      'guided',
      { guidedId: 'flow' },
      /continues the deployment/,
      'continue deployment',
      /deployment continues/,
    ],
    [
      'campaign',
      { campaignId: 'c', managedCampaign: true },
      /continues the campaign/,
      'continue campaign',
      /campaign continues/,
    ],
  ]) {
    const f = sidebarFixture([row(id, payload)]);
    f.c.currentUser.role = 'admin';
    const calls = [],
      toasts = [];
    let release;
    f.c.confirmAction = (options) => {
      assert.match(options.detailsHtml, effect);
      assert.equal(options.confirmLabel, `Trust publisher and ${label}`);
      return new Promise((resolve) => (release = resolve));
    };
    f.c.api = async (path) => calls.push(path);
    f.c.refresh = async () => {};
    f.c.toast = (text) => toasts.push(text);
    const first = f.c.confirmPublisherTrust(row(id, payload)),
      second = f.c.confirmPublisherTrust(row(id, payload));
    release(true);
    await Promise.all([first, second]);
    assert.equal(calls.length, 1);
    assert.match(toasts[0], done);
  }
  const resolved = { ...row('resolved', {}), resolution: { version: '2.0' } };
  const f = sidebarFixture([resolved]);
  f.c.currentUser.role = 'admin';
  assert.doesNotMatch(f.c.activityRow(resolved), /Publisher certificate|Trust this publisher…/);
});

test('Clearing finished jobs shows the count and excludes failed and interrupted jobs', () => {
  for (const [role, rows, visible] of [
    ['admin', [job('done', 'succeeded')], true],
    ['operator', [job('recovered', 'recovered')], true],
    ['viewer', [job('done', 'succeeded')], false],
    ['operator', [job('failed', 'failed'), job('interrupted', 'interrupted')], false],
    ['admin', [job('running', 'running'), job('queued', 'queued')], false],
    ['admin', [job('hidden', 'failed', { dismissedAt: '2026-10-08T11:00:00Z' })], false],
    // A failed source check tracked by its own source issue no longer needs a job decision.
    [
      'admin',
      [job('resolved', 'failed', { kind: 'discover', sourceIssueId: 'customer:profile' })],
      true,
    ],
    ['admin', [], false],
  ]) {
    const f = sidebarFixture(rows);
    f.c.currentUser.role = role;
    f.c.renderActivity();
    const header = f.dock.innerHTML.split('<div id="activity-content">')[0];
    assert.equal(
      /id="activity-dismiss-all"[^>]*>Clear 1 finished job<\/button>/.test(header),
      visible,
    );
  }
});

test('Clearing finished jobs leaves the failure count and retains dismissed history', async () => {
  const rows = ['succeeded', 'failed', 'interrupted', 'recovered'].map((status) =>
    job(status, status, { updatedAt: '2026-10-08T11:00:00Z' }),
  );
  const f = sidebarFixture(rows),
    toasts = [];
  f.c.renderActivity();
  f.c.render = () => f.c.renderActivity();
  f.c.hideDismissedJobAttention = () => {};
  f.c.refreshAttention = async () => {};
  f.c.toast = (message) => toasts.push(message);
  f.c.api = async (_path, _method, body) => ({
    dismissed: body.jobs.length,
    jobs: body.jobs.map((row) => ({
      id: row.id,
      updatedAt: '2026-10-08T12:00:00Z',
      dismissedAt: '2026-10-08T12:00:00Z',
      dismissedBy: 'operator',
      needsAttention: false,
    })),
  });
  await f.c.dismissFinishedJobs({ disabled: false });
  assert.match(f.dock.innerHTML, /Acknowledge 2 failed jobs/);
  assert.match(f.dock.innerHTML, /data-activity-expand="failed"/);
  assert.equal(f.node('#activity-count').hidden, false);
  assert.equal(f.node('#activity-count').textContent, '2');
  assert.equal(f.c.jobsMatching(f.c.state.job, { query: '', status: 'dismissed' }).length, 2);
  assert.deepEqual(toasts, ['2 jobs dismissed']);
});

test('the sidebar counts and clears only eligible jobs on the server activity list', async () => {
  const old = job('expired', 'succeeded'),
    recent = job('recent', 'succeeded', { finishedAt: '2026-10-01T12:00:00Z' }),
    f = sidebarFixture([old, recent]);
  f.c.renderActivity();
  assert.match(f.dock.innerHTML, /Clear 2 finished jobs/);
  f.c.page = 'overview';
  const writes = [];
  f.c.api = async (path, method, body) => {
    if (path.endsWith('/jobs/activity'))
      return {
        jobs: [recent, job('active', 'queued'), job('attention', 'failed')],
        jobHistoryDays: 14,
      };
    if (path.endsWith('/jobs/dismiss')) {
      writes.push(...Array.from(body.jobs, ({ id }) => id));
      return { dismissed: 1, jobs: [] };
    }
    return {};
  };
  await f.c.refreshActivity();
  assert.doesNotMatch(f.dock.innerHTML, /Finished jobs are cleared from this list/);
  assert.match(f.dock.innerHTML, /Clear 1 finished job<\/button>/);
  assert.doesNotMatch(f.dock.innerHTML, /data-activity-expand="expired"/);
  f.c.render = () => f.c.renderActivity();
  f.c.toast = () => {};
  f.c.refreshAttention = async () => {};
  await f.c.dismissFinishedJobs({ disabled: false });
  assert.deepEqual(writes, [recent.id]);
});

test('obsolete upload moves to Recent jobs with a neutral skipped badge', () => {
  const row = {
    ...job('old', 'failed', {
      kind: 'publish',
      uploadAttempted: false,
      resolution: { reason: 'obsoleteCopy', version: '2', sourceVersion: '3' },
    }),
    needsAttention: false,
  };
  const f = sidebarFixture([row]);
  f.c.renderActivity();
  assert.match(f.dock.innerHTML, /Recent jobs.*Skipped.*Upload skipped:/s);
  assert.doesNotMatch(
    f.dock.innerHTML,
    /Needs attention|Acknowledge|Failed|Upload didn’t start|activity-row failed/,
  );
  assert.equal(f.node('#activity-count').hidden, true);
});

test('resolved failed build moves to Recent jobs with its resolution instead of retry guidance', () => {
  const row = {
    ...job('resolved', 'failed', {
      error: 'Original network failure',
      resolution: { jobId: 'success', version: '2', finishedAt: '2026-10-02T12:00:00Z' },
    }),
    needsAttention: false,
    application: 'Fixture',
  };
  const f = sidebarFixture([row]);
  f.c.renderActivity();
  assert.match(f.dock.innerHTML, /Recent jobs/);
  assert.match(f.dock.innerHTML, /Resolved: a later build of version 2 succeeded/);
  assert.match(f.dock.innerHTML, /Failed/);
  assert.doesNotMatch(f.dock.innerHTML, /aria-label="Needs attention"|id="activity-clear"/);
  assert.equal(f.node('#activity-count').hidden, true);
});

test('a changed resolution refreshes Job history even when attention and stored revision stay the same', async () => {
  const row = {
    ...job('resolved', 'failed'),
    needsAttention: false,
    resolution: { jobId: 'success', version: '2', finishedAt: '2026-10-02T12:00:00Z' },
  };
  const f = sidebarFixture([row]);
  f.c.page = 'builds';
  f.c.packageSection = 2;
  let refreshes = 0;
  f.c.api = async () => ({ jobs: [{ ...row, resolution: { ...row.resolution, version: '3' } }] });
  f.c.refresh = async () => {
    refreshes++;
  };
  vm.runInContext('activityJobs=state.job', f.c);
  await f.c.refreshActivity();
  assert.equal(refreshes, 1);
});
for (const field of ['needsAttention', 'sourceIssueExists'])
  test(`FIX5 F6 Job history refreshes when only ${field} changes during heal`, async () => {
    const old = job('source', 'failed', {
      updatedAt: '2026-10-08T12:00:00Z',
      sourceIssueExists: false,
    });
    const f = sidebarFixture([old]);
    let refreshes = 0;
    f.c.page = 'builds';
    f.c.packageSection = 2;
    f.c.api = async () => ({ jobs: [{ ...old, [field]: !old[field] }] });
    f.c.refresh = async () => {
      refreshes++;
    };
    vm.runInContext('activityJobs=state.job', f.c);
    await f.c.refreshActivity();
    assert.equal(refreshes, 1);
  });

test('FIX5 F4 Jobs sidebar formats structured host pause time without a raw ISO token', () => {
  const until = '2026-10-08T12:17:00.032Z';
  const row = job('paused', 'failed', {
    kind: 'discover',
    error: 'Host is paused.',
    sourceHold: { host: 'cdn.example.test', until },
  });
  const f = sidebarFixture([row]);
  f.c.date = () => '8 Oct, 14:17';
  const html = f.c.activityRow(row);
  assert.match(html, /cdn.example.test is paused until 8 Oct, 14:17/);
  assert.match(html, /Retry from Jobs when it has passed/);
  assert.doesNotMatch(html, /2026-10-08T/);
});

test('FIX6 the sidebar shows exhausted background pause wording without a manual retry instruction', () => {
  const row = job('exhausted', 'failed', {
    kind: 'discover',
    sourceDeferred: true,
    sourceHold: { host: 'cdn.example.test', until: '2026-10-08T12:17:00.032Z' },
    error:
      'cdn.example.test stayed paused for the whole retry window. The check could not run; it will run at the next scheduled check.',
    retry: { state: 'exhausted' },
  });
  const f = sidebarFixture([row]);
  const html = f.c.activityRow(row);
  assert.match(html, /stayed paused for the whole retry window/);
  assert.match(html, /next scheduled check/);
  assert.doesNotMatch(html, /Retry from Jobs when it has passed|Waiting to retry|2026-10-08T/);
});
function sidebarFixture(jobs = []) {
  const nodes = new Map(),
    saved = new Map(),
    classes = new Set(),
    timers = [];
  let html = '';
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        id: id.slice(1),
        hidden: false,
        textContent: '',
        scrollTop: 0,
        attributes: {},
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
        addEventListener() {},
        querySelector: () => null,
        focus() {
          c.document.activeElement = this;
        },
      });
    return nodes.get(id);
  };
  const workspace = {
    style: { setProperty() {} },
    classList: {
      toggle(name, enabled) {
        enabled ? classes.add(name) : classes.delete(name);
      },
    },
  };
  const dock = node('#activity-dock');
  dock.contains = (element) => element?.inDock === true;
  dock.querySelectorAll = (selector) => {
    const field = {
      '[data-activity-acknowledge]': 'activityAcknowledge',
      '[data-activity-expand]': 'activityExpand',
      '[data-activity-retention-plan]': 'activityRetentionPlan',
    }[selector];
    if (!field) return [];
    const matches = new RegExp(`id="([^"]+)" ${selector.slice(1, -1)}="([^"]+)"`, 'g');
    return [...(dock.innerHTML || '').matchAll(matches)].map(([, id, value]) => {
      const button = node('#' + id);
      button.dataset = { [field]: value };
      return button;
    });
  };
  dock.querySelector = () => null;
  const c = vm.createContext({
    URLSearchParams,
    location: { hash: '#overview' },
    Date: class extends Date {
      constructor(value = '2026-10-08T12:00:00Z') {
        super(value);
      }
      static now() {
        return Date.parse('2026-10-08T12:00:00Z');
      }
    },
    date: (v) => v,
    $: node,
    esc: (value) =>
      String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    recipeName: () => 'Application',
    state: { tenant: { name: 'Fixture customer' }, job: jobs, build: [] },
    tenantId: 'lab',
    currentUser: { role: 'admin' },
    modal: (value) => {
      html = value;
      node('#modal').open = true;
      node('#modal-body h2').isConnected = true;
    },
    closeModal: () => {
      node('#modal').open = false;
      node('#modal-body h2').isConnected = false;
    },
    document: {
      activeElement: null,
      querySelectorAll: () => [],
      querySelector: (selector) => (selector === '.workspace' ? workspace : null),
      getElementById: (id) => nodes.get('#' + id),
    },
    localStorage: {
      getItem: (key) => saved.get(key),
      setItem: (key, value) => saved.set(key, value),
    },
    setInterval() {},
    setTimeout: (fn) => timers.push(fn),
    window: { addEventListener() {} },
  });
  vm.runInContext(
    source('installation-context-ui.js') +
      '\n' +
      source('publisher-trust-ui.js') +
      '\n' +
      consoleBadgeSource +
      '\n' +
      consoleFormatSource +
      source('job-ui.js') +
      '\n' +
      relativeTime +
      '\n' +
      source('management-ui.js'),
    c,
  );
  return { c, node, dock, saved, classes, workspace, timers, html: () => html };
}
const job = (id, status, fields = {}) => {
  const row = {
    id,
    kind: 'build',
    status,
    application: 'Google Chrome',
    createdAt: '2026-10-03T12:00:00Z',
    ...fields,
  };
  return { ...row, needsAttention: jobNeedsAttention(row) };
};

test('pending platform approval remains visible in the Jobs badge and its own sidebar group', () => {
  const { c, node, dock } = sidebarFixture([
    job('approval', 'waiting', { kind: 'platform-update', application: 'FLYTIMP 0.45.2' }),
    job('source', 'failed', { kind: 'discover', sourceIssueId: 'customer:profile' }),
  ]);
  c.renderActivity();
  assert.equal(node('#activity-count').hidden, false);
  assert.equal(node('#activity-count').textContent, '1');
  assert.equal(node('#activity-count').className, 'activity-count attention');
  assert.equal(
    node('#activity-toggle').attributes['aria-label'],
    'Jobs: 0 active · 1 need attention',
  );
  assert.match(dock.innerHTML, /Awaiting approval/);
  assert.doesNotMatch(dock.innerHTML, /aria-label="Needs attention"/);
});
test('sidebar counts exclude dismissed and recovered failures, and separates platform approval from active work', () => {
  const { c, node, dock } = sidebarFixture([
    job('failed', 'failed', { error: '<script>unsafe</script>' }),
    job('dismissed', 'failed', { dismissedAt: '2026-10-03' }),
    job('recovered', 'recovered'),
    job('queued', 'queued', { createdAt: '2026-10-03T13:00:00Z' }),
    job('running', 'running'),
    job('approval', 'waiting', { kind: 'platform-update', application: 'FLYTIMP 0.41.0' }),
  ]);
  c.renderActivity();
  assert.equal(node('#activity-count').textContent, '2');
  assert.equal(node('#activity-count').className, 'activity-count attention');
  assert.equal(
    node('#activity-toggle').attributes['aria-label'],
    'Jobs: 2 active · 2 need attention',
  );
  assert.match(dock.innerHTML, /Active.*Needs attention.*Recent jobs/s);
  assert.match(dock.innerHTML, /Platform · all customers/);
  assert.match(dock.innerHTML, /&lt;script>unsafe&lt;\/script>/);
  assert.doesNotMatch(dock.innerHTML, /data-activity-expand="dismissed"/);
  assert.ok(
    dock.innerHTML.indexOf('data-activity-expand="running"') <
      dock.innerHTML.indexOf('data-activity-expand="queued"'),
  );
  c.currentUser.role = 'viewer';
  c.renderActivity();
  assert.doesNotMatch(dock.innerHTML, /id="activity-clear"/);
});
test('source-owned failures and waiting retries do not enter the Jobs attention group', () => {
  const { c, node, dock } = sidebarFixture([
    job('owned', 'failed', { kind: 'discover', sourceIssueId: 'lab:profile' }),
    job('fingerprint', 'failed', { kind: 'discover', sourceIssueFingerprint: 'fingerprint' }),
    job('retry', 'queued', {
      kind: 'discover',
      retry: { state: 'waiting' },
      notBefore: '2026-10-08T20:16:00Z',
    }),
    job('healed', 'recovered', { kind: 'discover', recoveryReason: 'laterSuccess' }),
  ]);
  c.renderActivity();
  assert.equal(node('#activity-count').className, 'activity-count active');
  assert.equal(
    node('#activity-toggle').attributes['aria-label'],
    'Jobs: 1 active · 0 need attention',
  );
  assert.doesNotMatch(dock.innerHTML, /aria-label="Needs attention"/);
  assert.match(dock.innerHTML, /Waiting to retry - next try/);
  assert.match(dock.innerHTML, /Recovered automatically - a later source check succeeded/);
});

test('header launcher and Escape persist visibility and restore focus without a bottom strip', () => {
  const { c, node, dock, saved, classes, workspace } = sidebarFixture([job('active', 'running')]);
  c.renderActivity();
  assert.equal(dock.hidden, true);
  assert.equal(node('#activity-count').className, 'activity-count active');
  node('#activity-toggle').onclick();
  assert.equal(dock.hidden, false);
  assert.equal(classes.has('jobs-open'), true);
  assert.equal(saved.get('factory-jobs-expanded'), 'true');
  assert.equal(c.document.activeElement, node('#activity-close'));
  node('#modal').open = true;
  dock.onkeydown({ key: 'Escape' });
  assert.equal(dock.hidden, false);
  node('#modal').open = false;
  let prevented = false;
  dock.onkeydown({
    key: 'Escape',
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(dock.hidden, true);
  assert.equal(classes.has('jobs-open'), false);
  assert.equal(saved.get('factory-jobs-expanded'), 'false');
  assert.equal(c.document.activeElement, node('#activity-toggle'));
  assert.equal(workspace.style.paddingBottom, undefined);
  assert.doesNotMatch(dock.innerHTML, /id="activity-toggle"/);
});

test('Jobs starts compact and reveals the selected narrative and actions on demand', () => {
  const { c, node, dock } = sidebarFixture([
    job('failed', 'failed', { error: 'A detailed failure explanation.' }),
    job('active', 'running'),
    job('recent', 'succeeded'),
  ]);
  c.setActivityExpanded(true);
  assert.doesNotMatch(dock.innerHTML, /aria-expanded="true"/);
  assert.match(dock.innerHTML, /class="activity-reason"[^>]*>A detailed failure explanation\./);
  assert.match(dock.innerHTML, /data-activity-expand="failed" aria-expanded="false"[^>]*>Details</);
  assert.match(
    dock.innerHTML,
    /id="activity-detail-failed" hidden><p class="activity-message">A detailed failure explanation\.<\/p>/,
  );
  node('#activity-row-failed').onclick();
  assert.match(dock.innerHTML, /data-activity-expand="failed" aria-expanded="true"/);
  assert.match(
    dock.innerHTML,
    /id="activity-detail-failed" ><p class="activity-message">A detailed failure explanation\.<\/p>/,
  );
  node('#activity-row-failed').onclick();
  assert.match(dock.innerHTML, /id="activity-detail-failed" hidden>/);
  node('#activity-row-active').onclick();
  assert.match(dock.innerHTML, /data-activity-expand="active" aria-expanded="true"/);
  node('#activity-row-recent').onclick();
  assert.match(dock.innerHTML, /data-activity-expand="recent" aria-expanded="true"/);
  assert.match(dock.innerHTML, /data-activity-job="recent">Open job details<\/button>/);
  c.tenantId = 'other';
  c.renderActivity();
  assert.doesNotMatch(dock.innerHTML, /aria-expanded="true"/);
});

test('the Jobs card acknowledges only the selected failure using its latest revision', async () => {
  const selected = job('selected', 'failed', { updatedAt: '2026-10-08T11:00:00Z' }),
    other = job('other', 'failed', { updatedAt: '2026-10-08T11:30:00Z' }),
    { c, node, dock, html } = sidebarFixture([selected, other]),
    calls = [];
  c.perform = (action) => action();
  c.api = async (path, method, body) => {
    calls.push([path, method, JSON.parse(JSON.stringify(body))]);
    throw Error('Fixture stops after recording the request');
  };
  c.setActivityExpanded(true);
  await node('#activity-acknowledge-selected').onclick();
  assert.match(html(), /<h2>Acknowledge failed job\?<\/h2>/);
  assert.match(html(), /Remove this job from the jobs panel/);
  assert.match(html(), /id="clear-jobs-confirm"[^>]*>Acknowledge failed job<\/button>/);
  node('#clear-jobs-error').isConnected = true;
  await node('#clear-jobs-confirm').onclick({ currentTarget: node('#clear-jobs-confirm') });
  assert.deepEqual(calls, [
    [
      '/tenants/lab/jobs/dismiss',
      'POST',
      { jobs: [{ id: 'selected', expectedUpdatedAt: selected.updatedAt }] },
    ],
  ]);
  c.currentUser.role = 'viewer';
  node('#modal').open = false;
  c.renderActivity();
  assert.doesNotMatch(dock.innerHTML, /data-activity-acknowledge/);
});

test('the Jobs bulk footer appears only when there are multiple eligible failures', () => {
  const selected = job('selected', 'failed'),
    other = job('other', 'interrupted');
  for (const rows of [[selected], [selected, other]]) {
    const { c, dock } = sidebarFixture(rows);
    c.renderActivity();
    assert.match(dock.innerHTML, /data-activity-acknowledge="selected"/);
    assert.equal(dock.innerHTML.includes('id="activity-clear"'), rows.length === 2);
  }
});

test('the Jobs activity row links a stored retention refusal to its plan', () => {
  const calls = [],
    { c, node, dock } = sidebarFixture([
      job('refused', 'failed', {
        kind: 'publish',
        error: 'The cleanup plan is paused.',
        code: 'RETENTION_PLAN_PROTECTED',
        details: { planId: 'blocking-plan' },
      }),
    ]);
  c.openRetentionPlan = (...args) => calls.push(args);
  c.setActivityExpanded(true);
  node('#activity-row-refused').onclick();
  assert.match(
    dock.innerHTML,
    /data-activity-retention-plan="blocking-plan">View retention plan<\/button>/,
  );
  node('#activity-retention-refused').onclick();
  assert.deepEqual(calls, [['blocking-plan', 'lab']]);
});

test('poll redraw retains expanded row, scroll and focus; dialog keeps its return-focus target', () => {
  const { c, node, dock } = sidebarFixture([job('failed', 'failed')]);
  c.setActivityExpanded(true);
  const row = node('#activity-row-failed');
  row.onclick();
  row.inDock = true;
  c.document.activeElement = row;
  node('#activity-content').scrollTop = 180;
  c.renderActivity();
  assert.match(dock.innerHTML, /data-activity-expand="failed" aria-expanded="true"/);
  assert.equal(c.document.activeElement, row);
  assert.equal(node('#activity-content').scrollTop, 180);
  const existing = dock.innerHTML;
  node('#modal').open = true;
  vm.runInContext(
    "activityJobs = [activityJobs[0], {id:'new',kind:'build',status:'failed',needsAttention:true,application:'Firefox'}]",
    c,
  );
  c.renderActivity();
  assert.equal(node('#activity-count').textContent, '2');
  assert.equal(dock.innerHTML, existing);
  node('#modal').open = false;
  c.renderActivity();
  assert.match(dock.innerHTML, /data-activity-expand="new"/);
});

test('pending details and package reads cannot cross a customer switch', async () => {
  for (const packageView of [false, true]) {
    const { c } = sidebarFixture();
    let resolve,
      opened = 0;
    c.api = () => new Promise((r) => (resolve = r));
    c.showJobDetails = c.showBuildDetails = () => opened++;
    const before = c.state;
    const pending = c.openActivityJob('failed', packageView);
    c.tenantId = 'other';
    resolve(job('failed', 'failed'));
    await pending;
    assert.equal(opened, 0);
    assert.equal(c.state, before);
  }
});

test('assignment details render before any request and refresh only the selected job', async () => {
  const queued = job('assign', 'queued', { kind: 'assign' }),
    unrelated = job('other', 'succeeded'),
    f = sidebarFixture([queued, unrelated]),
    requests = [];
  f.c.api = (path) => {
    requests.push(path);
    return Promise.resolve({ ...queued, status: 'succeeded' });
  };
  const before = f.c.state;
  const pending = f.c.openActivityJob('assign');
  assert.match(f.html(), /Assign application/);
  assert.match(f.html(), /Waiting for the packaging worker/);
  assert.equal(requests.length, 0);
  await pending;
  await f.timers.shift()();
  assert.deepEqual(requests, ['/tenants/lab/jobs/assign']);
  assert.match(f.html(), /Assignments saved to Intune/);
  assert.equal(f.c.state, before);
  assert.equal(
    f.c.state.job.find((j) => j.id === 'other'),
    unrelated,
  );
});

test('sidebar details open a newly polled job missing from workspace state', async () => {
  const f = sidebarFixture([job('other', 'succeeded')]),
    fresh = job('new', 'running', { kind: 'assign', application: 'GitHub Copilot app' });
  f.c.freshJob = fresh;
  vm.runInContext("activityScope='lab'; activityJobs=[freshJob]", f.c);
  f.c.api = () => {
    throw Error('Opening cached details must not wait for a request');
  };
  const pending = f.c.openActivityJob('new');
  assert.match(f.html(), /Assign application/);
  assert.match(f.html(), /GitHub Copilot app/);
  assert.match(f.html(), /Saving assignments to Intune/);
  await pending;
  assert.equal(
    f.c.state.job.find((j) => j.id === 'new'),
    fresh,
  );
});

test('uncached job details show feedback while reading one job and ignore a closed dialog', async () => {
  const f = sidebarFixture(),
    requests = [];
  let resolve;
  f.c.api = (path) => {
    requests.push(path);
    return new Promise((r) => (resolve = r));
  };
  const before = f.c.state;
  const pending = f.c.openActivityJob('missing/id');
  assert.match(f.html(), /role="status"/);
  assert.equal(f.node('#modal').open, true);
  assert.deepEqual(requests, ['/tenants/lab/jobs/missing%2Fid']);
  f.c.closeModal();
  resolve(job('missing/id', 'queued', { kind: 'assign' }));
  await pending;
  assert.equal(f.c.state, before);
  assert.equal(f.c.state.job.length, 0);
  assert.equal(f.node('#modal').open, false);
});

test('an uncached job read failure replaces the loading message inside the dialog', async () => {
  const f = sidebarFixture();
  f.c.api = async () => {
    throw Error('Job <gone>');
  };
  await f.c.openActivityJob('gone').catch(() => {});
  assert.match(f.html(), /role="alert"/);
  assert.match(f.html(), /Job &lt;gone>/);
  assert.doesNotMatch(f.html(), /role="status"/);
  assert.equal(f.c.state.job.length, 0);
  f.node('#job-done').onclick();
  assert.equal(f.node('#modal').open, false);
});

test('details never use sidebar jobs belonging to a different customer', async () => {
  const current = job('same', 'queued', { kind: 'assign' }),
    f = sidebarFixture([current]);
  f.c.staleJob = job('same', 'failed', { error: 'Another customer error' });
  vm.runInContext("activityScope='other'; activityJobs=[staleJob]", f.c);
  f.c.api = () => {
    throw Error('Opening current details must not request workspace state');
  };
  await f.c.openActivityJob('same');
  assert.match(f.html(), /Waiting for the packaging worker/);
  assert.doesNotMatch(f.html(), /Another customer error/);
});

test('sidebar rows seeded from workspace summaries still read full context recovery references', async () => {
  const failed = job('context-failure', 'failed', {
      kind: 'publish',
      code: 'LIVE_CONTEXT_UNKNOWN',
      payload: { recipeId: 'recipe' },
    }),
    f = sidebarFixture([failed]),
    requests = [];
  f.c.renderActivity();
  f.c.api = async (path) => {
    requests.push(path);
    return { ...failed, payload: { recipeId: 'recipe', appId: 'live-app' } };
  };
  await f.c.openActivityJob(failed.id);
  assert.deepEqual(requests, ['/tenants/lab/jobs/context-failure']);
  assert.match(f.html(), /Reread app/);
  assert.equal(f.c.state.job[0].payload.appId, 'live-app');
});

test('recent jobs start expanded and respect collapsed state across poll redraws', () => {
  const { c, dock } = sidebarFixture([job('done', 'succeeded')]);
  c.renderActivity();
  assert.match(dock.innerHTML, /<details class="activity-recent" open>/);
  vm.runInContext('activityRecentExpanded = true', c);
  c.renderActivity();
  assert.match(dock.innerHTML, /<details class="activity-recent" open>/);
  vm.runInContext('activityRecentExpanded = false', c);
  c.renderActivity();
  assert.match(dock.innerHTML, /<details class="activity-recent" >/);
});

test('package actions use a fresh build reference and platform work never exposes package actions', async () => {
  const { c } = sidebarFixture();
  const requests = [];
  c.api = async (path) => {
    requests.push(path);
    return job('publish', 'failed', { payload: { buildId: 'package' } });
  };
  let opened;
  c.showBuildDetails = (id) => (opened = id);
  await c.openActivityJob('publish', true);
  assert.equal(opened, 'package');
  assert.deepEqual(requests, ['/tenants/lab/jobs/publish']);
  assert.equal(c.activityBuild(job('package', 'running', { kind: 'platform-work' })), null);
});

test('clear and restore update Jobs, Home and all-customer attention using only mutation and attention calls', async () => {
  const selected = job('selected', 'failed', { updatedAt: '2026-10-08T11:00:00Z' }),
    f = sidebarFixture([selected]),
    requests = [],
    toasts = [];
  vm.runInContext(source('home-ui.js') + '\n' + source('permissions-ui.js'), f.c);
  f.c.state.recipe = [];
  f.c.state.publication = [];
  f.c.tenants = [{ id: 'lab' }, { id: 'other' }];
  f.c.isMsp = () => true;
  f.c.title = () => '';
  f.c.button = () => '';
  f.c.statusLine = () => '';
  f.c.attentionWorklistMarkup = (items) => items.map((i) => i.title).join('|');
  f.c.toast = (message) => toasts.push(message);
  const item = {
      id: 'job:selected',
      customerId: 'lab',
      severity: 'critical',
      title: 'Selected failure',
      action: { type: 'job', id: 'selected' },
    },
    other = { ...item, id: 'job:other', customerId: 'other', title: 'Other failure' };
  f.c.initial = {
    scope: 'lab',
    items: [item],
    summary: { total: 1, critical: 1, warning: 0, info: 0 },
  };
  f.c.other = other;
  vm.runInContext(
    'attentionData=initial; allAttention=withAttentionItems(initial, [initial.items[0], other]); homeScope="all"',
    f.c,
  );
  let home = '',
    finishAttention,
    onRender;
  f.c.render = () => {
    f.c.renderActivity();
    home = f.c.homeView();
    onRender?.();
  };
  f.c.api = async (path, method, body) => {
    requests.push(path);
    if (path.endsWith('/attention')) {
      const data = await new Promise((r) => (finishAttention = r));
      return data;
    }
    if (path.endsWith('/restore'))
      return {
        restored: true,
        job: {
          id: selected.id,
          updatedAt: '2026-10-08T12:00:02Z',
          needsAttention: true,
          sourceIssueExists: false,
        },
      };
    assert.equal(method, 'POST');
    assert.equal(body.jobs[0].expectedUpdatedAt, selected.updatedAt);
    return {
      dismissed: 1,
      alreadyDismissed: 0,
      jobs: [
        {
          id: selected.id,
          updatedAt: '2026-10-08T12:00:01Z',
          dismissedAt: '2026-10-08T12:00:01Z',
          dismissedBy: 'operator',
          needsAttention: false,
          sourceIssueExists: false,
        },
      ],
    };
  };
  f.c.render();
  assert.equal(f.node('#activity-count').textContent, '1');
  assert.match(home, /<p>2 total · 2 critical · 0 need review · 0 waiting<\/p>/);
  await f.c.clearFailedJobs();
  f.node('#clear-jobs-error').isConnected = true;
  await f.node('#clear-jobs-confirm').onclick({ currentTarget: f.node('#clear-jobs-confirm') });
  assert.equal(f.node('#activity-count').hidden, true);
  assert.doesNotMatch(f.dock.innerHTML, /data-activity-expand="selected"/);
  assert.match(home, /<p>1 total · 1 critical · 0 need review · 0 waiting<\/p>/);
  assert.match(home, /Other failure/);
  assert.doesNotMatch(home, /Selected failure/);
  assert.ok(toasts.includes('1 failed job acknowledged.'));
  let ready = new Promise((r) => (onRender = r));
  finishAttention({ items: [], summary: { total: 0, critical: 0, warning: 0, info: 0 } });
  await ready;
  f.node('#modal').open = true;
  f.node('#modal-body h2').isConnected = true;
  await f.c.restoreDismissedJob(f.c.state.job[0]);
  assert.equal(f.node('#activity-count').textContent, '1');
  assert.equal(f.node('#activity-count').hidden, false);
  ready = new Promise((r) => (onRender = r));
  finishAttention(f.c.initial);
  await ready;
  assert.match(home, /<p>2 total · 2 critical · 0 need review · 0 waiting<\/p>/);
  assert.match(home, /Selected failure/);
  assert.deepEqual(requests, [
    '/tenants/lab/jobs/dismiss',
    '/tenants/lab/attention',
    '/tenants/lab/jobs/selected/restore',
    '/tenants/lab/attention',
  ]);
});

test('restoring full dismissed sweep and source-owned records preserves their attention exclusions', async () => {
  for (const fields of [
    { kind: 'retire', payload: { sweep: true } },
    { sourceIssueId: 'lab:recipe' },
  ]) {
    const row = job('dismissed', 'failed', {
        ...fields,
        dismissedAt: '2026-10-08T11:00:00Z',
        updatedAt: '2026-10-08T11:00:00Z',
      }),
      f = sidebarFixture([row]),
      requests = [];
    f.c.api = async (path) => {
      requests.push(path);
      return path.endsWith('/restore')
        ? {
            restored: true,
            job: {
              id: row.id,
              updatedAt: '2026-10-08T12:00:00Z',
              needsAttention: false,
              sourceIssueExists: !!fields.sourceIssueId,
            },
          }
        : row;
    };
    f.c.refreshAttention = async () => {};
    f.c.toast = () => {};
    f.c.render = () => f.c.renderActivity();
    await f.c.openActivityJob(row.id);
    await f.c.restoreDismissedJob(f.c.state.job[0]);
    assert.equal(f.node('#activity-count').hidden, true);
    assert.equal(f.c.state.job[0].dismissedAt, undefined);
    assert.equal(f.c.state.job[0].needsAttention, false);
    assert.deepEqual(requests, [
      '/tenants/lab/jobs/dismissed',
      '/tenants/lab/jobs/dismissed/restore',
    ]);
  }
});

test('an activity request started before dismissal cannot restore stale visibility or reload the workspace', async () => {
  const row = job('failed', 'failed', { updatedAt: '2026-10-08T11:00:00Z' }),
    f = sidebarFixture([row]);
  f.c.renderActivity();
  let resolve;
  f.c.api = () => new Promise((r) => (resolve = r));
  f.c.hideDismissedJobAttention = () => {};
  f.c.refresh = () => {
    throw Error('A stale activity response must not reload state');
  };
  f.c.page = 'builds';
  f.c.packageSection = 2;
  const pending = f.c.refreshActivity();
  f.c.patchJobVisibility([
    { id: row.id, updatedAt: '2026-10-08T12:00:00Z', dismissedAt: '2026-10-08T12:00:00Z' },
  ]);
  f.c.renderActivity();
  resolve({ jobs: [row] });
  await pending;
  f.c.renderActivity();
  assert.equal(f.node('#activity-count').hidden, true);
  assert.doesNotMatch(f.dock.innerHTML, /data-activity-expand="failed"/);
});

test('clear includes newly polled failures before the workspace has seen them', async () => {
  const f = sidebarFixture(),
    fresh = job('new', 'failed', { updatedAt: '2026-10-08T11:00:00Z' });
  f.c.fresh = fresh;
  vm.runInContext('activityScope="lab"; activityJobs=[fresh]', f.c);
  await f.c.clearFailedJobs();
  assert.match(f.html(), /Acknowledge failed job/);
  f.c.hideDismissedJobAttention = () => {};
  f.c.patchJobVisibility([
    { id: fresh.id, updatedAt: '2026-10-08T12:00:00Z', dismissedAt: '2026-10-08T12:00:00Z' },
  ]);
  assert.equal(f.c.state.job[0].id, fresh.id);
  assert.equal(f.c.state.job[0].dismissedAt, '2026-10-08T12:00:00Z');
});

test('an older all-customer attention response cannot undo a visibility refresh', async () => {
  const f = sidebarFixture();
  vm.runInContext(source('home-ui.js') + '\n' + source('permissions-ui.js'), f.c);
  f.c.page = 'overview';
  f.c.render = () => {};
  const responses = [];
  f.c.api = () => new Promise((r) => responses.push(r));
  const old = f.c.loadAllAttention();
  const fresh = f.c.refreshAttention();
  responses[1]({ items: [], summary: { total: 0, critical: 0, warning: 0, info: 0 } });
  await fresh;
  responses[0]({
    items: [{ customerId: 'lab', action: { type: 'job', id: 'dismissed' } }],
    summary: { total: 1 },
  });
  await old;
  assert.equal(vm.runInContext('allAttention?.summary.total || 0', f.c), 0);
});

test('a pending global attention read retains visibility updates for a customer after switching away', async () => {
  const f = sidebarFixture();
  vm.runInContext(source('home-ui.js') + '\n' + source('permissions-ui.js'), f.c);
  f.c.page = 'overview';
  f.c.render = () => {};
  const responses = [];
  f.c.api = () => new Promise((r) => responses.push(r));
  const old = f.c.loadAllAttention(),
    scoped = f.c.refreshAttention();
  responses[1]({ items: [], summary: { total: 0 } });
  await scoped;
  f.c.tenantId = 'other';
  vm.runInContext('attentionData={scope:"other",items:[],summary:{total:0}}', f.c);
  responses[0]({
    items: [{ customerId: 'lab', severity: 'critical', action: { type: 'job', id: 'dismissed' } }],
    summary: { total: 1 },
  });
  await old;
  assert.equal(vm.runInContext('allAttention.summary.total', f.c), 0);
});

test('opening all-customer attention cannot discard a scoped visibility refresh', async () => {
  const f = sidebarFixture();
  vm.runInContext(source('home-ui.js') + '\n' + source('permissions-ui.js'), f.c);
  f.c.page = 'overview';
  f.c.render = () => {};
  const responses = [];
  f.c.api = () => new Promise((r) => responses.push(r));
  const scoped = f.c.refreshAttention(),
    global = f.c.loadAllAttention();
  const fresh = {
    items: [{ customerId: 'lab', severity: 'critical', action: { type: 'job', id: 'restored' } }],
    summary: { total: 1 },
  };
  responses[0](fresh);
  await scoped;
  responses[1](fresh);
  await global;
  assert.equal(vm.runInContext('attentionData.summary.total', f.c), 1);
  assert.equal(vm.runInContext('allAttention.summary.total', f.c), 1);
});

for (const loaded of [false, true])
  test(`local dismissal survives a stale global read when scoped attention is unavailable (${loaded ? 'loaded' : 'initial'} global list)`, async () => {
    const f = sidebarFixture();
    vm.runInContext(source('home-ui.js') + '\n' + source('permissions-ui.js'), f.c);
    f.c.page = 'overview';
    f.c.render = () => {};
    const item = {
      customerId: 'lab',
      severity: 'critical',
      action: { type: 'job', id: 'dismissed' },
    };
    f.c.snapshot = { items: [item], summary: { total: 1 } };
    if (loaded) vm.runInContext('allAttention=snapshot', f.c);
    let resolve;
    f.c.api = () => new Promise((r) => (resolve = r));
    const pending = f.c.loadAllAttention();
    f.c.hideDismissedJobAttention(new Set(['dismissed']));
    resolve(f.c.snapshot);
    await pending;
    assert.equal(vm.runInContext('allAttention.summary.total', f.c), 0);
  });

test('local dismissal also prunes a pending customer override when current scoped attention is unavailable', async () => {
  const f = sidebarFixture();
  vm.runInContext(source('home-ui.js') + '\n' + source('permissions-ui.js'), f.c);
  f.c.page = 'overview';
  f.c.render = () => {};
  const responses = [];
  f.c.api = () => new Promise((r) => responses.push(r));
  const pending = f.c.loadAllAttention(),
    scoped = f.c.refreshAttention();
  const snapshot = {
    items: [{ customerId: 'lab', severity: 'critical', action: { type: 'job', id: 'dismissed' } }],
    summary: { total: 1 },
  };
  responses[1](snapshot);
  await scoped;
  vm.runInContext('attentionData={scope:"other",items:[],summary:{total:0}}', f.c);
  f.c.hideDismissedJobAttention(new Set(['dismissed']));
  responses[0](snapshot);
  await pending;
  assert.equal(vm.runInContext('allAttention.summary.total', f.c), 0);
});

for (const [page, optionalColumns, statePath] of [
  ['builds', false, '/tenants/lab/state'],
  ['catalog', false, '/tenants/lab/state'],
  ['catalog', true, '/tenants/lab/state?applicationFacts=1'],
]) {
  test(`a workspace response started before a visibility change cannot overwrite patched jobs (${page}, optional columns ${optionalColumns ? 'on' : 'off'})`, async () => {
    const row = job('selected', 'failed'),
      f = sidebarFixture([row]);
    const app = source('app.js');
    f.c.page = page;
    f.c.location.hash = '#' + page;
    f.c.startupGeneration = 0;
    f.c.applicationHasOptionalColumns = () => optionalColumns;
    vm.runInContext(
      consoleRouteSource +
        '\n' +
        app.slice(app.indexOf('let refreshGeneration ='), app.indexOf('\nfunction render()')),
      f.c,
    );
    vm.runInContext(source('home-ui.js'), f.c);
    f.c.render = () => f.c.renderActivity();
    f.c.hideDismissedJobAttention = () => {};
    const responses = [];
    f.c.api = (path) => new Promise((resolve) => responses.push({ path, resolve }));
    const pending = f.c.refresh({ workspaceOnly: true });
    assert.deepEqual(
      responses.map(({ path }) => path),
      [statePath, '/tenants/lab/attention'],
    );
    f.c.patchJobVisibility([
      { id: row.id, updatedAt: '2026-10-08T12:00:00Z', dismissedAt: '2026-10-08T12:00:00Z' },
    ]);
    responses[0].resolve({ tenant: { name: 'Fixture customer' }, job: [row], build: [] });
    responses[1].resolve({ items: [] });
    await pending;
    assert.equal(f.c.state.job[0].dismissedAt, '2026-10-08T12:00:00Z');
  });
}

test('Intune confirmation waits appear as active work with status text and no attention badge', () => {
  const waiting = {
    ...job('confirming', 'queued'),
    kind: 'assign',
    payload: { recipeId: 'recipe', inheritance: {} },
    verification: { state: 'waiting', deadline: '2026-10-08T13:30:00Z' },
  };
  const { c, node, dock } = sidebarFixture([waiting]);
  c.setActivityExpanded(true);
  assert.equal(node('#activity-status').textContent, '1 active · 0 need attention');
  assert.equal(node('#activity-count').className, 'activity-count active');
  assert.match(dock.innerHTML, /Waiting for Intune to confirm/);
  assert.match(dock.innerHTML, /Intune accepted the assignments/);
  assert.doesNotMatch(dock.innerHTML, /Needs attention|Review update/);
});

test('HS-1 sidebar expansion contains the full escaped failure with cause and next step', () => {
  const error = 'A long Graph request failure '.repeat(12) + '<final cause>';
  const row = job('timeout', 'failed', { code: 'GRAPH_TIMEOUT', error });
  const f = sidebarFixture([row]);
  const html = f.c.activityRow(row);
  assert.ok(
    html.includes(error.replace('<', '&lt;').replace('>', '&gt;')) ||
      html.includes(error.replace('<', '&lt;')),
  );
  assert.match(html, /Microsoft Graph did not answer in time/);
  assert.match(html, /Retry|retry/);
});

test('the jobs launcher sits between the search breadcrumb and the account popover', () => {
  const header = source('index.html').match(/<header\b[^]*?<\/header/)[0];
  assert.match(
    header,
    /id="console-search"[^]*?workspace-breadcrumb[^]*?id="activity-toggle"[^]*?aria-controls="activity-dock"[^]*?popovertarget="account-menu"/,
  );
});

test('a running job names its current action in its row and its usual duration in the details', () => {
  const f = sidebarFixture([
    job('upload', 'running', {
      kind: 'publish',
      startedAt: '2026-10-08T11:59:00Z',
      usualMs: 250000,
      progress: {
        step: 'upload',
        steps: ['connect', 'upload'],
        done: 2,
        total: 16,
      },
    }),
    job('assign', 'running', { kind: 'assign' }),
    job('next', 'queued', { waitingFor: { application: 'App <one>', customer: 'Customer B' } }),
  ]);
  f.c.renderActivity();
  assert.match(
    f.dock.innerHTML,
    /<small class="activity-action">Uploading to Intune · part 3 of 16<\/small>/,
  );
  assert.match(f.dock.innerHTML, /<p class="activity-message">Usually about 4 min\.<\/p>/);
  assert.equal(f.dock.innerHTML.split('Saving assignments to Intune').length, 2, 'said once');
  assert.match(
    f.dock.innerHTML,
    /Waiting for the packaging worker, which is busy with App &lt;one> for Customer B\./,
  );
});
