import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { setImmediate as yieldTurn } from 'node:timers/promises';
const code =
  consoleFormatSource +
  readFileSync(new URL('../public/cleanup-history-ui.js', import.meta.url), 'utf8');
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const item = (extra = {}) => ({
  id: 'item',
  at: '2026-10-02T12:00:00.000Z',
  firstSeenAt: '2026-10-01T12:00:00.000Z',
  occurrences: 1,
  kind: 'local-files',
  where: 'Local storage',
  outcome: 'deleted',
  recipeId: 'app',
  applicationName: 'Application <img>',
  profileName: 'Default <script>',
  version: '1.0',
  buildId: 'build',
  appId: '',
  assignmentId: '',
  folderId: '',
  fileCount: 1,
  files: ['Installer <img>.msi'],
  bytes: 1024,
  reason: 'Deleted <script>',
  rule: 'Rule <img>',
  policy: { source: 'application', keepVersions: 2, minAgeDays: 30 },
  policyRevision: 3,
  actor: 'Operator <img>',
  automatic: true,
  approval: { actor: 'Admin <img>', at: '2026-10-01', jobId: 'job' },
  legacy: false,
  ...extra,
});
const data = (extra = {}) => ({
  tenantId: 'a',
  entries: [item()],
  summary: {
    total: 2,
    deleted: 1,
    skipped: 1,
    failed: 0,
    occurrences: 2,
    bytes: 1024,
    unknownBytes: 0,
  },
  applications: [{ id: 'app', name: 'Application <img>' }],
  from: '2026-09-02',
  to: '2026-10-02',
  retentionDays: 365,
  itemLimit: 10000,
  nonDeletedItemLimit: 2500,
  nextCursor: 'older',
  limitations: 'History before this release is incomplete.',
  ...extra,
});
function context(extra = {}) {
  const elements = new Map();
  const element = (selector) => {
    if (!elements.has(selector))
      elements.set(selector, { value: '', onclick: null, onsubmit: null });
    return elements.get(selector);
  };
  const c = vm.createContext({
    console,
    Date,
    JSON,
    URLSearchParams,
    encodeURIComponent,
    esc,
    currentUser: {
      user: 'viewer',
      name: 'Viewer',
      role: 'viewer',
      csrf: 'fixture-csrf',
      portalOnly: false,
      tenantIds: ['a'],
      providerId: 'local',
    },
    page: 'cleanup-history',
    tenantId: 'a',
    state: { tenant: { name: 'Customer <img>', directoryId: 'dir' }, recipe: [{ id: 'app' }] },
    title: (_a, b, c, d) => `<h1>${b}</h1>${c}${d}`,
    storageSize: (n) => n + ' bytes',
    date: (s) => s,
    document: { querySelector: element },
    $: element,
    render() {},
    ...extra,
  });
  vm.runInContext(code, c);
  return { c, element };
}

test('viewer history escapes every descriptive field, links current applications and explains removals and limits', async () => {
  const { c } = context({ api: async () => data() });
  await c.loadCleanupHistory();
  const html = c.cleanupHistoryView();
  assert.match(html, /Application &lt;img&gt;/);
  assert.match(html, /Installer &lt;img&gt;\.msi/);
  assert.match(html, /Rule &lt;img&gt;/);
  assert.match(html, /Operator &lt;img&gt;/);
  assert.match(html, /Admin &lt;img&gt;/);
  assert.match(html, /href="#application\/app"/);
  assert.match(html, /Automation/);
  assert.match(html, /365 days and 10,000 items/);
  assert.match(html, /History before this release is incomplete/);
  assert.match(html, /1024 bytes/);
  assert.doesNotMatch(html, /<img>|<script>|Administrator access required/);
  assert.equal((html.match(/<h1>/g) || []).length, 1);
  c.state.recipe = [];
  assert.match(c.cleanupHistoryView(), /profile no longer available/);
  assert.doesNotMatch(c.cleanupHistoryView(), /href="#application/);
});

test('cleanup counts distinguish zero, one and many and group all visible totals', async () => {
  for (const n of [0, 1, 10000]) {
    const response = data();
    response.summary.unknownBytes = n;
    response.summary.deleted = 10000;
    response.entries[0].fileCount = n;
    response.entries[0].policy.minAgeDays = 1;
    const { c } = context({ api: async () => response });
    await c.loadCleanupHistory();
    const html = c.cleanupHistoryView();
    assert.match(html, /<strong>10,000<\/strong>/);
    assert.match(html, /2,500 places/);
    assert.match(html, /1 day<\/small>/);
    if (n === 0) assert.match(html, /No deletions lack a size measurement/);
    if (n === 1) {
      assert.match(html, /1 deletion has no size measurement/);
      assert.match(html, / · 1 file<\/summary>/);
      assert.doesNotMatch(html, /1 files|1 days/);
    }
    if (n === 10000) {
      assert.match(html, /10,000 deletions have no size measurement/);
      assert.match(html, / · 10,000 files<\/summary>/);
    }
  }
});

test('kind, outcome, application and UTC period filters reach the API; paging preserves filters and escapes URLs', async () => {
  const paths = [],
    { c, element } = context({
      api: async (path) => {
        paths.push(path);
        return data();
      },
    });
  await c.loadCleanupHistory();
  c.bindCleanupHistory();
  for (const [k, v] of Object.entries({
    kind: 'intune-app',
    outcome: 'failed',
    application: 'app & extra',
    from: '2026-10-01',
    to: '2026-10-02',
  }))
    element('#cleanup-' + k).value = v;
  element('#cleanup-history-filters').onsubmit({ preventDefault() {} });
  await yieldTurn();
  c.bindCleanupHistory();
  let params = new URL('https://fixture.invalid' + paths.at(-1)).searchParams;
  assert.equal(params.get('kind'), 'intune-app');
  assert.equal(params.get('outcome'), 'failed');
  assert.equal(params.get('application'), 'app & extra');
  assert.equal(params.get('from'), '2026-10-01T00:00:00.000Z');
  assert.equal(params.get('to'), '2026-10-02T23:59:59.999Z');
  element('#cleanup-next').onclick();
  await yieldTurn();
  params = new URL('https://fixture.invalid' + paths.at(-1)).searchParams;
  assert.equal(params.get('cursor'), 'older');
  assert.equal(params.get('application'), 'app & extra');
  c.bindCleanupHistory();
  assert.match(c.cleanupHistoryView(), /Page 2/);
  element('#cleanup-previous').onclick();
  await yieldTurn();
  assert.equal(new URL('https://fixture.invalid' + paths.at(-1)).searchParams.has('cursor'), false);
});

test('late requests cannot populate another customer, role, directory or page; failed reads keep a retry message', async () => {
  for (const change of ['tenant', 'role', 'directory', 'page']) {
    let resolve,
      rendered = 0;
    const { c } = context({
      api: () => new Promise((r) => (resolve = r)),
      render: () => rendered++,
    });
    const pending = c.loadCleanupHistory();
    if (change === 'tenant') c.tenantId = 'b';
    if (change === 'role') c.currentUser.role = 'operator';
    if (change === 'directory') c.state.tenant.directoryId = 'other';
    if (change === 'page') c.page = 'overview';
    resolve(data());
    await pending;
    assert.equal(rendered, 1, 'only initial loading render happened');
    assert.equal(vm.runInContext('cleanupHistoryData', c), null);
  }
  const { c } = context({
    api: async () => {
      throw Error('Unavailable <img>');
    },
  });
  await c.loadCleanupHistory();
  assert.match(c.cleanupHistoryView(), /role="alert"/);
  assert.match(c.cleanupHistoryView(), /Unavailable &lt;img&gt;.*Refresh to retry/);
  c.api = async () => data({ entries: [], nextCursor: null });
  await c.loadCleanupHistory();
  assert.match(c.cleanupHistoryView(), /No cleanup items match/);
  assert.doesNotMatch(c.cleanupHistoryView(), /Unavailable/);
});

test('cached records disappear immediately on customer and user changes and newer requests supersede old pages', async () => {
  const { c } = context({ api: async () => data() });
  await c.loadCleanupHistory();
  c.tenantId = 'b';
  assert.doesNotMatch(c.cleanupHistoryView(), /Installer &lt;img&gt;/);
  c.tenantId = 'a';
  let first, second;
  c.api = () => new Promise((r) => (first ? (second = r) : (first = r)));
  const a = c.loadCleanupHistory(),
    b = c.loadCleanupHistory();
  second(data({ entries: [item({ applicationName: 'Newest' })] }));
  await b;
  first(data({ entries: [item({ applicationName: 'Stale' })] }));
  await a;
  assert.match(c.cleanupHistoryView(), /Newest/);
  assert.doesNotMatch(c.cleanupHistoryView(), /Stale/);
  c.currentUser.user = 'another';
  assert.doesNotMatch(c.cleanupHistoryView(), /Newest/);
});

test('outcomes, assignment retirement, unknown bytes and historic approvals have distinct readable labels', async () => {
  const { c } = context({
    api: async () =>
      data({
        entries: [
          item({
            kind: 'intune-assignment',
            where: 'Intune',
            outcome: 'skipped',
            assignmentId: 'assignment',
            reason: 'Pinned version',
            bytes: null,
            automatic: false,
          }),
          item({
            kind: 'intune-app',
            where: 'Intune',
            outcome: 'failed',
            reason: 'Connection uncertain',
            bytes: null,
            automatic: null,
            legacy: true,
            policy: null,
          }),
        ],
      }),
  });
  await c.loadCleanupHistory();
  const html = c.cleanupHistoryView();
  assert.match(html, /Intune assignment/);
  assert.match(html, /Pinned version/);
  assert.match(html, /Connection uncertain/);
  assert.match(html, /Not measured/);
  assert.match(html, /Historical policy details unavailable/);
  assert.match(html, /Backfilled record/);
  assert.match(html, /Authorized by/);
});

test('coalesced outcomes show occurrence totals and escaped first and last seen dates', async () => {
  const { c } = context({
    api: async () =>
      data({
        entries: [
          item({
            outcome: 'skipped',
            occurrences: 720,
            firstSeenAt: '2026-09-01 <img>',
            at: '2026-10-02 <script>',
          }),
          item({ outcome: 'failed', occurrences: 3 }),
          item(),
        ],
        summary: {
          total: 3,
          deleted: 1,
          skipped: 1,
          failed: 1,
          occurrences: 724,
          bytes: 1024,
          unknownBytes: 0,
        },
      }),
  });
  await c.loadCleanupHistory();
  const html = c.cleanupHistoryView();
  assert.match(html, /Skipped 720 times, last seen 2026-10-02 &lt;script&gt;/);
  assert.match(html, /First seen 2026-09-01 &lt;img&gt;/);
  assert.match(html, /Failed 3 times, last seen/);
  assert.match(html, /<small>of 3 distinct items<\/small>/);
  assert.match(html, /Their retained lifetime total is 724 recorded occurrences\./);
  assert.match(html, /at most 2,500 places \(25%\)/);
  assert.doesNotMatch(html, /Deleted 1 time|<img>|<script>/);
});
