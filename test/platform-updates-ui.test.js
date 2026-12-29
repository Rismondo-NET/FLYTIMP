import { browserStatement, consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const storageSource = readFileSync(
    new URL('../public/storage-retention-ui.js', import.meta.url),
    'utf8',
  ),
  // The shared "Checked <time> / Refresh" header is defined once in the storage script.
  adminCheckedSource =
    browserStatement(storageSource, /^const storageClock\s*=/m) +
    '\n' +
    browserStatement(storageSource, /^function adminChecked\(/m),
  source =
    consoleFormatSource +
    adminCheckedSource +
    readFileSync(new URL('../public/platform-updates-ui.js', import.meta.url), 'utf8'),
  esc = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (character) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
    );

function updateData(overrides = {}) {
  return {
    version: '0.41.0',
    supported: true,
    credentialConfigured: true,
    credentialSource: 'console',
    checking: false,
    check: {
      checkedAt: '2026-10-03T10:49:00.000Z',
      message: 'A verified release asset is available.',
      candidate: {
        version: '0.41.1',
        key: 'reviewed-release',
        name: 'FLYTIMP-0.41.1.zip',
        bytes: 14 * 1024 ** 2,
        publishedAt: '2026-10-03T10:39:00.000Z',
        url: 'https://github.com/Rismondo-NET/FLYTIMP/releases/tag/v0.41.1',
        notes: 'Release notes',
        sha256: 'a'.repeat(64),
      },
    },
    blockers: [],
    operation: null,
    jobs: [],
    ...overrides,
  };
}

function operation(phase, overrides = {}) {
  return {
    operationId: 'e3e1b5f2-cdac-4a17-a23e-054de39a3c32',
    version: '0.41.1',
    phase,
    message: 'Backing up, installing and restarting the platform.',
    recoveryAvailable: false,
    failure: null,
    ...overrides,
  };
}

test('only a prepared release waits for routine work before installation review', () => {
  const work = {
    kind: 'platform-work',
    application: 'Update health script <review>',
    status: 'running',
    activityId: 'update-health-script',
    scheduled: true,
    startedAt: '2026-10-03T10:48:00Z',
    message: 'Wait for the Update health script step to finish.',
  };
  const data = updateData({ jobs: [work], blockers: [work.message] });
  const ui = fixture({ ...data, operation: operation('preparing') });
  ui.c.Date = class extends Date {
    static now() {
      return Date.parse('2026-10-03T10:49:00Z');
    }
  };
  assert.doesNotMatch(ui.c.platformUpdatesView(), /waiting for routine|Update health script/);

  const prepared = { ...data, operation: operation('prepared') };
  ui.setData(prepared);
  const waiting = ui.c.platformUpdatesView();
  assert.match(waiting, /Installation is waiting for routine background work/);
  assert.match(waiting, /Update health script &lt;review&gt;.*1m 0s elapsed/s);
  assert.match(waiting, /Review installation<\/strong> becomes available automatically/);
  assert.match(waiting, /Install &amp; restart/);
  assert.match(waiting, /data-action="platform-update-install"[^>]+disabled/);

  ui.setData({ ...prepared, blockers: [], jobs: [] });
  assert.doesNotMatch(ui.c.platformUpdatesView(), /waiting for routine/);
  assert.match(
    ui.c.platformUpdatesView(),
    /data-action="platform-update-install" class="primary"\s*>Review installation/,
  );
  assert.deepEqual(ui.calls, []);
});

test('installation review names current settings changes and keeps other blocker instructions', () => {
  const work = {
    kind: 'platform-work',
    application: 'Saving platform changes',
    status: 'running',
    activityId: 'configuration-changes',
    scheduled: false,
    message: 'Wait for settings changes to finish.',
  };
  const data = updateData({
    operation: operation('prepared'),
    jobs: [work],
    blockers: [work.message, 'Pause active rollouts.'],
  });
  const html = fixture(data).c.platformUpdatesView();
  assert.match(html, /Installation is waiting for work to finish/);
  assert.match(html, /Saving platform changes/);
  assert.match(html, /Pause active rollouts/);
  assert.doesNotMatch(html, /routine background work/);
});

function fixture(data = updateData()) {
  const actions = [],
    calls = [],
    timers = [],
    nodes = new Map(),
    node = () => ({ isConnected: true, disabled: false, hidden: false, textContent: '' }),
    c = vm.createContext({
      fixtureData: data,
      AbortController,
      currentUser: { role: 'admin' },
      page: 'platform-updates',
      state: { job: [] },
      esc,
      date: (value) => esc(value || 'Not yet'),
      title: (eyebrow, heading, description, buttons = '') =>
        `<header><h1>${esc(heading)}</h1><p>${esc(description)}</p>${buttons}</header>`,
      button: (label, action, id = '', className = 'small') =>
        `<button class="${esc(className)}" data-action="${esc(action)}" data-id="${esc(id)}">${esc(label)}</button>`,
      empty: (heading, message) => `<p>${esc(heading)} ${esc(message)}</p>`,
      document: {
        querySelector: () => ({ content: '0.41.0' }),
        querySelectorAll: () => actions,
      },
      $: (selector) => {
        if (!nodes.has(selector)) nodes.set(selector, node());
        return nodes.get(selector);
      },
      api: async (...args) => {
        calls.push(args);
        return c.fixtureData;
      },
      perform: (fn) => fn(),
      confirmAction: async () => true,
      render: () => {
        c.rendered = (c.rendered || 0) + 1;
        c.lastRenderHtml = c.platformUpdatesView();
      },
      modalCheckpoint: () => () => true,
      modal: (html) => {
        c.modalHtml = html;
      },
      closeModal() {},
      toast() {},
      location: {
        reload: () => {
          c.reloaded = true;
        },
      },
      clearTimeout() {},
      setTimeout: (callback, delay) => {
        timers.push({ callback, delay });
        return timers.length;
      },
      window: { addEventListener() {} },
    });
  vm.runInContext(source, c);
  vm.runInContext('platformUpdateData = fixtureData', c);
  return {
    c,
    calls,
    nodes,
    timers,
    setData(next) {
      c.fixtureData = next;
      vm.runInContext('platformUpdateData = fixtureData', c);
    },
    bindAction(action) {
      const el = { ...node(), dataset: { action } };
      actions.push(el);
      // Binding normally refreshes status. Action tests supply an already loaded snapshot.
      vm.runInContext('platformUpdateLoading = true', c);
      c.bindPlatformUpdates();
      vm.runInContext('platformUpdateLoading = false', c);
      return el;
    },
  };
}

function actionTag(html, action) {
  return html.match(new RegExp(`<button\\b(?=[^>]*\\bdata-action="${action}")[^>]*>`))?.[0];
}

test('the loading and loaded Platform updates subtitles match', () => {
  const { c, setData } = fixture(null);
  const loading = c.platformUpdatesView();
  assert.match(loading, /role="status">Loading update status/);
  assert.match(loading, /Keep FLYTIMP current\. You choose when to install\./);

  setData(updateData());
  assert.match(c.platformUpdatesView(), /Keep FLYTIMP current\. You choose when to install\./);
});

test('an available release shows version, metadata and actions above live progress', () => {
  const { c } = fixture();
  const html = c.platformUpdatesView();
  const header = html.slice(0, html.indexOf('<ol class="platform-update-steps"'));
  assert.match(header, /FLYTIMP 0\.41\.0 .*→.* 0\.41\.1<\/h2>/);
  assert.match(
    header,
    /Update available.*>14 MB<\/span><span class="muted">Released .*<\/span><span class="muted">Last checked/,
  );
  for (const action of [
    'platform-update-refresh',
    'platform-update-prepare',
    'platform-update-check',
  ]) {
    assert.ok(actionTag(header, action), action);
    assert.equal(html.split(`data-action="${action}"`).length, 2, action);
  }
  assert.match(html, /aria-label="Update progress".*Release status/);
});

test('a current release shows checked and verified installation times with a quiet overview', () => {
  const { c } = fixture(
    updateData({
      check: { status: 'no_release', checkedAt: '2026-10-03T10:49:00.000Z' },
      jobs: [
        {
          kind: 'platform-update',
          status: 'succeeded',
          version: '0.41.0',
          finishedAt: '2026-10-02T10:49:00.000Z',
        },
        {
          kind: 'platform-update',
          status: 'failed',
          version: '0.41.0',
          finishedAt: '2026-10-03T10:00:00.000Z',
        },
      ],
    }),
  );
  const html = c.platformUpdatesView();
  assert.match(html, /Up to date/);
  assert.match(html, /Releases checked.*2026-10-03T10:49:00.*>Stable releases/);
  assert.match(html, /Installed.*2026-10-02T10:49:00/);
  assert.match(html, /When an update is available/);
  assert.doesNotMatch(html, /aria-label="Update progress"|Pending|Recent releases/);
  assert.doesNotMatch(actionTag(html, 'platform-update-check'), /\bprimary\b/);
});

test('a disconnected idle view explains paused actions without referring to a stepper', () => {
  const { c } = fixture(
    updateData({ check: { status: 'no_release', checkedAt: '2026-10-03T10:49:00.000Z' } }),
  );
  vm.runInContext('platformUpdateConnectionLost = true', c);
  const html = c.platformUpdatesView();
  assert.match(
    html,
    /The connection is unavailable\. Update actions are paused while FLYTIMP reconnects\./,
  );
  assert.doesNotMatch(html, /steps below|aria-label="Update progress"/);
  assert.match(actionTag(html, 'platform-update-check'), /disabled/);
});

test('an idle status error replaces the previous release-check message', () => {
  const { c } = fixture(
    updateData({
      check: { status: 'no_release', message: 'No newer verified release is available.' },
    }),
  );
  vm.runInContext('platformUpdateStatusError = "Permission denied."', c);
  const html = c.platformUpdatesView();
  assert.match(html, /Unable to refresh update status.*Permission denied/);
  assert.doesNotMatch(html, /No newer verified release is available/);
});

test('a current release omits installation time when only other releases have install records', () => {
  const { c } = fixture(
    updateData({
      check: { status: 'no_release', checkedAt: '2026-10-03T10:49:00.000Z' },
      jobs: [
        {
          kind: 'platform-update',
          status: 'succeeded',
          version: '0.40.0',
          finishedAt: '2026-10-01T10:49:00.000Z',
        },
      ],
    }),
  );
  assert.doesNotMatch(c.platformUpdatesView(), /Installed.*2026-10-01/);
});

test('completion shows the matching update duration, both releases and the reported backup', () => {
  const completed = operation('completed', {
    step: 'restart',
    backup: 'D:\\Backups\\Before <upgrade>',
    updatedAt: '2026-10-03T10:53:10.000Z',
  });
  const f = fixture(
    updateData({
      version: '0.41.1',
      operation: completed,
      jobs: [
        { id: 'platform-update:older', kind: 'platform-update', startedAt: '2026-10-02T10:49:00Z' },
        {
          id: `platform-update:${completed.operationId}`,
          kind: 'platform-update',
          startedAt: '2026-10-03T10:49:00Z',
          finishedAt: completed.updatedAt,
        },
      ],
    }),
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /0\.41\.0.*0\.41\.1/);
  assert.match(html, /Update took 4 min 10 s/);
  assert.match(html, /D:\\Backups\\Before &lt;upgrade&gt;/);
  assert.equal([...html.matchAll(/role="status"/g)].length, 1);
  assert.match(html, /class="platform-update-footer"[\s\S]*Reload console/);
});

function assertUnavailable(html, action) {
  const tag = actionTag(html, action);
  assert.ok(!tag || /\bdisabled\b/.test(tag), `${action} must be absent or disabled`);
}

test('an unchanged poll advances measured preparation time without replacing the controls', async () => {
  const current = operation('preparing', { step: 'verify' });
  const f = fixture(
    updateData({
      operation: current,
      jobs: [
        {
          id: 'platform-update:' + current.operationId,
          kind: 'platform-update',
          startedAt: '2026-10-03T10:49:00.000Z',
        },
      ],
    }),
  );
  let now = Date.parse('2026-10-03T10:52:10.000Z');
  f.c.Date = class extends Date {
    static now() {
      return now;
    }
  };
  assert.match(f.c.platformUpdatesView(), /Started 3 min ago · running 3 min 10 s/);
  const query = f.c.document.querySelector;
  const elapsed = {};
  f.c.document.querySelector = (selector) =>
    selector === '[data-platform-update-elapsed]' ? elapsed : query(selector);
  now += 5_000;
  await f.c.loadPlatformUpdates();
  assert.equal(elapsed.textContent, 'Started 3 min ago · running 3 min 15 s');
  assert.equal(f.c.rendered, undefined);
});

test('active installation has one status and five stages and no failure or recovery action', () => {
  const f = fixture(
    updateData({
      operation: operation('installing', {
        failure: {
          phase: 'installing',
          message: 'Backing up, installing and restarting the platform.',
          rollback: 'No verified rollback outcome recorded.',
          logExcerpt: 'No additional log output recorded.',
        },
      }),
    }),
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /Installing/);
  assert.match(html, /role="status"/);
  assert.match(html, /<span role="status"><span class="status-chip/);
  for (const stage of [
    'Check',
    'Download &amp; verify',
    'Back up',
    'Install',
    'Restart &amp; verify',
  ])
    assert.match(html, new RegExp(`>${stage}<`));
  assert.doesNotMatch(html, /Failure details|Recover operation|No verified rollback outcome/);
  assertUnavailable(html, 'platform-update-prepare');
  assertUnavailable(html, 'platform-update-check');
  assert.equal(actionTag(html, 'platform-update-recover'), undefined);
  assert.match(
    html,
    /<details[^>]*data-platform-detail="technical"[^>]*><summary>Technical details/,
  );
  assert.ok(html.indexOf('>Install<') < html.indexOf('>Restart &amp; verify<'));
  assert.doesNotMatch(html, /aria-current="step"/);
});

test('view state separates running work, recovery and genuine failure', () => {
  const f = fixture(),
    cases = [
      {
        operation: operation('preparing'),
        expected: { active: true, recovery: false, showFailure: false, canPrepare: false },
      },
      {
        operation: operation('prepared'),
        expected: { active: false, recovery: false, canInstall: true },
      },
      {
        operation: operation('installing', { step: 'install', failure: { message: 'old' } }),
        expected: { active: true, recovery: false, showFailure: false, canRecover: false },
      },
      {
        operation: operation('installing', { recoveryAvailable: true }),
        expected: { active: false, recovery: true, canPrepare: false, canRecover: true },
      },
      {
        operation: operation('installing', { recovering: true, step: 'recover' }),
        expected: { active: true, recovery: false, showFailure: false, canRecover: false },
      },
      {
        operation: operation('failed', { failure: { message: 'Download failed.' } }),
        expected: { active: false, recovery: false, showFailure: true, canPrepare: true },
      },
    ];
  for (const { operation: current, expected } of cases) {
    const view = f.c.platformUpdateViewState(updateData({ operation: current }));
    for (const [key, value] of Object.entries(expected))
      assert.equal(view[key], value, `${current.phase}/${current.step || 'legacy'} ${key}`);
  }
});

test('stage progress uses reported worker evidence and stops at the interrupted stage', () => {
  const cases = [
    {
      operation: operation('preparing', { step: 'verify' }),
      expected: ['Complete', 'In progress', 'Pending', 'Pending', 'Pending'],
      current: 1,
    },
    {
      operation: operation('installing', { step: 'install' }),
      expected: ['Complete', 'Complete', 'Complete', 'In progress', 'Pending'],
      current: 1,
    },
    {
      operation: operation('installing', { step: 'verify' }),
      expected: ['Complete', 'In progress', 'Pending', 'Pending', 'Pending'],
      current: 1,
    },
    {
      operation: operation('installing', { step: 'health', recoveryAvailable: true }),
      expected: ['Complete', 'Complete', 'Complete', 'Complete', 'Stopped'],
      current: 0,
    },
  ];
  for (const { operation: current, expected, current: activeSteps } of cases) {
    const html = fixture(updateData({ operation: current })).c.platformUpdatesView(),
      statuses = [
        ...html.matchAll(/<li\b[^>]*>[\s\S]*?<small>([^<]*)<\/small>[\s\S]*?<\/li>/g),
      ].map((match) => match[1]);
    assert.deepEqual(statuses, expected, current.step);
    assert.equal((html.match(/aria-current="step"/g) || []).length, activeSteps, current.step);
  }
});

test('interrupted installation requires recovery and cannot start another preparation', async () => {
  const f = fixture(
    updateData({ operation: operation('installing', { recoveryAvailable: true }) }),
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /Recovery required/);
  assert.ok(actionTag(html, 'platform-update-recover'));
  assertUnavailable(html, 'platform-update-prepare');
  await f.bindAction('platform-update-prepare').onclick();
  assert.equal(f.calls.filter((call) => call[0] === '/platform-updates/prepare').length, 0);
});

test('unavailable GitHub release check reports a failed check instead of an up-to-date platform', () => {
  const data = updateData({
      check: {
        status: 'unavailable',
        candidate: null,
        message: 'GitHub release access is unavailable.',
        checkedAt: '2026-10-03T10:49:00.000Z',
      },
    }),
    f = fixture(data),
    view = f.c.platformUpdateViewState(data),
    html = f.c.platformUpdatesView();
  assert.equal(view.label, 'Could not check for updates');
  assert.match(html, /Could not check for updates/);
  assert.match(html, /GitHub release access is unavailable/);
  assert.doesNotMatch(html, /Up to date/);
  assertUnavailable(html, 'platform-update-prepare');
  assert.ok(actionTag(html, 'platform-update-check'));
});

test('recovery explains why an active or unverified maintenance task disables its action', async () => {
  for (const [taskState, explanation] of [
    ['running', /maintenance task.*(?:running|finish)|still running|finish.*task/i],
    ['unknown', /maintenance task status could not be confirmed\. Recovery is paused/i],
  ]) {
    const f = fixture(
        updateData({
          operation: operation('failed', { recoveryAvailable: true, taskState }),
        }),
      ),
      html = f.c.platformUpdatesView();
    assert.match(html, /Recovery required/);
    assert.match(html, explanation, taskState);
    assert.match(actionTag(html, 'platform-update-recover') || '', /\bdisabled\b/);
    await f.bindAction('platform-update-recover').onclick();
    assert.equal(f.calls.filter((call) => call[0] === '/platform-updates/recover').length, 0);
  }
});

test('stopped installation without recoverable evidence reports an interruption and retains diagnostics', async () => {
  const data = updateData({
      operation: operation('installing', {
        taskState: 'stopped',
        step: 'health',
        failure: {
          phase: 'health',
          message: 'The health check task stopped before completion.',
          rollback: 'No verified rollback outcome recorded.',
          logExcerpt: 'The service health check did not complete.',
        },
      }),
    }),
    f = fixture(data),
    view = f.c.platformUpdateViewState(data),
    html = f.c.platformUpdatesView();
  assert.equal(view.label, 'Update interrupted');
  assert.equal(view.active, false);
  assert.equal(view.blocked, true);
  assert.equal(view.showFailure, true);
  assert.match(html, /Update interrupted/);
  assert.match(html, /Failure details/);
  assert.match(html, /The health check task stopped before completion/);
  assert.match(html, />Restart &amp; verify<\/strong><small>Stopped<\/small>/);
  assert.doesNotMatch(html, /Installing update|aria-current="step"/);
  for (const action of [
    'platform-update-prepare',
    'platform-update-install',
    'platform-update-check',
  ])
    assertUnavailable(html, action);
  assert.equal(actionTag(html, 'platform-update-recover'), undefined);
  await f.bindAction('platform-update-prepare').onclick();
  assert.equal(f.calls.filter((call) => call[0] === '/platform-updates/prepare').length, 0);
});

test('a verified release shows waiting while blockers disable installation review', async () => {
  const f = fixture(
    updateData({
      blockers: ['Wait for package and deployment jobs to finish.'],
      operation: operation('prepared', { message: 'Release verified and ready to install.' }),
    }),
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /Waiting to install/);
  assert.match(html, /Release verified/);
  assert.match(html, /Wait for package and deployment jobs to finish/);
  assert.match(actionTag(html, 'platform-update-install') || '', /\bdisabled\b/);
  await f.bindAction('platform-update-install').onclick();
  assert.equal(f.c.modalHtml, undefined);
  assert.equal(f.calls.filter((call) => call[0] === '/platform-updates/install').length, 0);
});

test('completion prompts stale browsers to reload and keeps current console history', () => {
  const job = { id: 'platform-update:complete', kind: 'platform-update', status: 'succeeded' },
    f = fixture(
      updateData({
        version: '0.41.1',
        check: null,
        operation: operation('completed', { message: 'Platform updated. Reload the console.' }),
        jobs: [job],
      }),
    );
  assert.match(f.c.platformUpdatesView(), /Reload console/);
  f.c.document.querySelector = () => ({ content: '0.41.1' });
  assert.doesNotMatch(f.c.platformUpdatesView(), /Reload console/);
  f.c.syncPlatformUpdateJobs();
  assert.equal(f.c.state.job[0].id, job.id);
  assert.equal(f.c.state.job[0].status, 'succeeded');
});

test('genuine failures show escaped diagnostics and recovery only when available', () => {
  const failure = {
      phase: '<phase>',
      message: '<failure> & "details"',
      rollback: 'Restored previous version 0.41.0',
      logExcerpt: '<script>unsafe()</script>',
    },
    f = fixture(
      updateData({
        operation: operation('failed', {
          message: failure.message,
          failure,
          recoveryAvailable: true,
        }),
      }),
    );
  const html = f.c.platformUpdatesView();
  assert.match(html, /Failure details/);
  assert.match(html, /&lt;failure&gt; &amp; &quot;details&quot;/);
  assert.match(html, /Rollback outcome.*Restored previous version 0\.41\.0/s);
  assert.match(html, /&lt;script&gt;unsafe\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<failure>|<phase>|<script>/);
  assert.ok(actionTag(html, 'platform-update-recover'));
  f.setData(updateData({ operation: operation('failed', { failure }) }));
  assert.equal(actionTag(f.c.platformUpdatesView(), 'platform-update-recover'), undefined);
});

test('release notes and blocker content stay escaped inside the update panel', () => {
  const data = updateData();
  data.check.candidate.notes = '<img src=x onerror="unsafe()"> & changes';
  data.blockers = ['<script>blocker()</script>'];
  data.operation = operation('prepared');
  const html = fixture(data).c.platformUpdatesView();
  assert.match(html, /&lt;img src=x onerror=&quot;unsafe\(\)&quot;&gt; &amp; changes/);
  assert.match(html, /&lt;script&gt;blocker\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img|<script>/);
});

test('polling retains installation evidence across a restart and reconnects automatically', async () => {
  const f = fixture(updateData({ operation: operation('installing') }));
  let request = 0;
  f.c.api = async () => {
    if (++request === 1) throw Error('The server is restarting.');
    return updateData({
      version: '0.41.1',
      check: null,
      operation: operation('completed', { message: 'Platform update completed.' }),
    });
  };
  await f.c.loadPlatformUpdates();
  assert.match(f.c.platformUpdatesView(), /Waiting for update status/);
  assert.doesNotMatch(f.c.platformUpdatesView(), /Failure details|Recovery required/);
  assert.equal(f.timers.at(-1).delay, 5000);
  await f.timers.at(-1).callback();
  assert.equal(f.c.reloaded, true);
  assert.equal(request, 2);
});

test('connection loss disables a previously ready install until fresh status arrives', async () => {
  const f = fixture(updateData({ operation: operation('prepared') })),
    install = f.bindAction('platform-update-install');
  let unreachable = true;
  f.c.api = async () => {
    if (unreachable) throw Error('The server could not be reached.');
    return f.c.fixtureData;
  };
  await f.c.loadPlatformUpdates();
  assert.match(
    actionTag(f.c.platformUpdatesView(), 'platform-update-install') || '',
    /\bdisabled\b/,
  );
  await install.onclick();
  assert.equal(f.c.modalHtml, undefined);
  unreachable = false;
  await f.c.loadPlatformUpdates();
  const tag = actionTag(f.c.platformUpdatesView(), 'platform-update-install');
  assert.ok(tag);
  assert.doesNotMatch(tag, /\bdisabled\b/);
});

test('obsolete recovery and installation actions cannot bypass the current operation state', async () => {
  const f = fixture(updateData({ operation: operation('prepared') })),
    install = f.bindAction('platform-update-install'),
    recover = f.bindAction('platform-update-recover');
  f.setData(updateData({ operation: operation('installing') }));
  await install.onclick();
  await recover.onclick();
  assert.equal(f.c.modalHtml, undefined);
  assert.equal(f.calls.filter((call) => call[1] === 'POST').length, 0);
});

test('available release preparation sends the reviewed release key', async () => {
  const f = fixture();
  await f.bindAction('platform-update-prepare').onclick();
  const request = f.calls.find((call) => call[0] === '/platform-updates/prepare');
  assert.ok(request);
  assert.equal(request[1], 'POST');
  assert.equal(request[2].key, 'reviewed-release');
});

test('a newer candidate is reviewed under its own version after an earlier preparation fails', async () => {
  const data = updateData({
    operation: operation('failed', {
      failure: { phase: 'preparing', message: 'Earlier download failed.' },
    }),
  });
  Object.assign(data.check.candidate, {
    version: '0.41.2',
    key: 'newer-reviewed-release',
    notes: 'Changes in the newer release',
  });
  const f = fixture(data),
    html = f.c.platformUpdatesView();
  assert.match(html, /id="platform-update-heading">[^<]*0\.41\.0[\s\S]*?<\/span> 0\.41\.2<\/h2>/);
  assert.match(html, /Update available/);
  assert.match(html, /Release notes for 0\.41\.2/);
  assert.match(html, /Changes in the newer release/);
  assert.match(html, /Failure details for FLYTIMP 0\.41\.1/);
  assert.match(
    html,
    /class="is-pending"[^<]*[\s\S]*?>Download &amp; verify<\/strong><small>Pending/,
  );
  await f.bindAction('platform-update-prepare').onclick();
  assert.equal(
    f.calls.find((call) => call[0] === '/platform-updates/prepare')[2].key,
    'newer-reviewed-release',
  );
});

test('prepared releases keep installation available while allowing a new release check', async () => {
  const f = fixture(updateData({ operation: operation('prepared') })),
    html = f.c.platformUpdatesView();
  for (const action of [
    'platform-update-install',
    'platform-update-check',
    'platform-update-credential',
  ]) {
    assert.ok(actionTag(html, action));
    assert.doesNotMatch(actionTag(html, action), /\bdisabled\b/);
  }
  assertUnavailable(html, 'platform-update-prepare');
  await f.bindAction('platform-update-check').onclick();
  assert.equal(f.calls.find((call) => call[0] === '/platform-updates/check')[1], 'POST');
});

test('replacing a prepared release requires confirmation for the reviewed candidate', async () => {
  for (const outcome of ['cancel', 'changed', 'confirm']) {
    const data = updateData({ operation: operation('prepared') });
    Object.assign(data.check.candidate, { version: '0.41.2', key: 'replacement-release' });
    const f = fixture(data),
      html = f.c.platformUpdatesView();
    assert.match(html, /Download &amp; verify 0\.41\.2/);
    assert.match(html, /Release notes for 0\.41\.2/);
    assert.match(html, /replaces the prepared 0\.41\.1 release/);
    f.c.confirmAction = async (options) => {
      assert.equal(options.heading, 'Replace prepared FLYTIMP 0.41.1 with 0.41.2?');
      if (outcome === 'changed') {
        const next = structuredClone(data);
        next.check.candidate.key = 'unreviewed-release';
        f.setData(next);
      }
      return outcome !== 'cancel';
    };
    await f.bindAction('platform-update-prepare').onclick();
    const requests = f.calls.filter((call) => call[0] === '/platform-updates/prepare');
    assert.equal(requests.length, outcome === 'confirm' ? 1 : 0, outcome);
    if (outcome === 'confirm') assert.equal(requests[0][2].key, 'replacement-release');
  }
});

test('cancelling recovery restores controls replaced by a changed poll during confirmation', async () => {
  const f = fixture(updateData({ operation: operation('failed', { recoveryAvailable: true }) })),
    recover = f.bindAction('platform-update-recover');
  let cancel;
  f.c.confirmAction = () =>
    new Promise((resolve) => {
      cancel = resolve;
    });
  f.c.render = () => {
    recover.isConnected = false;
    f.c.rendered = (f.c.rendered || 0) + 1;
    f.c.lastRenderHtml = f.c.platformUpdatesView();
  };
  const pending = recover.onclick();
  f.c.fixtureData = updateData({
    operation: operation('failed', {
      recoveryAvailable: true,
      updatedAt: '2026-10-03T11:00:00.000Z',
    }),
  });
  await f.c.loadPlatformUpdates();
  assert.match(actionTag(f.c.lastRenderHtml, 'platform-update-recover'), /\bdisabled\b/);
  cancel(false);
  await pending;
  assert.doesNotMatch(actionTag(f.c.lastRenderHtml, 'platform-update-recover'), /\bdisabled\b/);
  const renders = f.c.rendered;
  await f.c.loadPlatformUpdates();
  assert.equal(f.c.rendered, renders);
  assert.equal(f.calls.filter((call) => call[1] === 'POST').length, 0);
});

test('permission and application errors show their actual message and pause actions until status returns', async () => {
  for (const status of [403, 500]) {
    const f = fixture(updateData({ operation: operation('prepared') })),
      install = f.bindAction('platform-update-install');
    f.c.api = async () => {
      throw Object.assign(Error('Administrator access <required>.'), { status });
    };
    await f.c.loadPlatformUpdates();
    const html = f.c.platformUpdatesView();
    assert.match(html, /<span role="status"><span[^>]*>Unable to refresh update status/);
    assert.match(html, /Administrator access &lt;required&gt;/);
    assert.doesNotMatch(html, /service may be restarting|reconnecting automatically/i);
    assert.match(actionTag(html, 'platform-update-install'), /\bdisabled\b/);
    await install.onclick();
    assert.equal(f.c.modalHtml, undefined);
    f.c.api = async () => f.c.fixtureData;
    await f.c.loadPlatformUpdates();
    assert.doesNotMatch(f.c.platformUpdatesView(), /Administrator access &lt;required&gt;/);
    assert.doesNotMatch(
      actionTag(f.c.platformUpdatesView(), 'platform-update-install'),
      /\bdisabled\b/,
    );
  }
});

test('confirmed recovery sends the exact operation and target version', async () => {
  const current = operation('installing', { recoveryAvailable: true }),
    f = fixture(updateData({ operation: current }));
  await f.bindAction('platform-update-recover').onclick();
  const request = f.calls.find((call) => call[0] === '/platform-updates/recover');
  assert.ok(request);
  assert.equal(request[1], 'POST');
  assert.equal(request[2].operationId, current.operationId);
  assert.equal(request[2].version, current.version);
  assert.equal(request[2].confirm, true);
});

test('installation confirmation rechecks blockers before dispatch', async () => {
  const current = operation('prepared'),
    f = fixture(updateData({ operation: current }));
  await f.bindAction('platform-update-install').onclick();
  assert.match(f.c.modalHtml, /Install FLYTIMP 0\.41\.1/);
  const checkbox = f.nodes.get('#platform-update-confirm'),
    apply = f.nodes.get('#platform-update-apply');
  checkbox.checked = true;
  checkbox.onchange({ target: checkbox });
  assert.equal(apply.disabled, false);
  f.setData(updateData({ operation: current, blockers: ['A package build has started.'] }));
  await apply.onclick();
  assert.equal(f.calls.filter((call) => call[0] === '/platform-updates/install').length, 0);
});

test('refresh leaves detached controls alone after rendering the new status', async () => {
  const f = fixture(),
    refresh = f.bindAction('platform-update-refresh');
  f.c.render = () => {
    refresh.isConnected = false;
  };
  f.c.fixtureData = updateData({ check: null });
  await refresh.onclick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0], '/platform-updates');
  assert.equal(refresh.disabled, true);
});

test('changed manual refresh renders available actions enabled after the request finishes', async () => {
  const f = fixture(),
    refresh = f.bindAction('platform-update-refresh');
  f.c.fixtureData = updateData({
    check: { ...f.c.fixtureData.check, checkedAt: '2026-10-03T10:50:00.000Z' },
  });
  f.c.render = () => {
    refresh.isConnected = false;
    f.c.lastRenderHtml = f.c.platformUpdatesView();
  };
  await refresh.onclick();
  const tag = actionTag(f.c.lastRenderHtml, 'platform-update-prepare');
  assert.ok(tag);
  assert.doesNotMatch(tag, /\bdisabled\b/);
});

test('unchanged status polling preserves the current DOM instead of rendering again', async () => {
  const f = fixture();
  await f.c.loadPlatformUpdates();
  assert.equal(f.c.rendered, undefined);
  assert.equal(f.timers.at(-1).delay, 5000);
});

test('changed status polling preserves open details and focused controls', async () => {
  for (const focus of ['summary', 'action']) {
    const f = fixture(),
      existingDetails = [
        { dataset: { platformDetail: 'notes' }, open: true },
        { dataset: { platformDetail: 'technical' }, open: false },
      ],
      restoredDetails = [
        { dataset: { platformDetail: 'notes' }, open: false },
        { dataset: { platformDetail: 'technical' }, open: true },
      ],
      restoredFocus = {
        focus(options) {
          this.focusOptions = options;
        },
      };
    f.c.document.activeElement = {
      dataset: focus === 'action' ? { action: 'platform-update-refresh' } : {},
      closest: () => existingDetails[0],
    };
    f.c.document.querySelectorAll = () => existingDetails;
    f.c.document.querySelector = (selector) => {
      if (selector === 'meta[name="factory-version"]') return { content: '0.41.0' };
      if (selector === '[data-platform-detail="notes"]') return restoredDetails[0];
      if (selector === '[data-platform-detail="technical"]') return restoredDetails[1];
      if (
        selector === '[data-platform-detail="notes"] > summary' ||
        selector === '[data-action="platform-update-refresh"]'
      )
        return restoredFocus;
      return null;
    };
    f.c.fixtureData = updateData({ operation: operation('preparing', { step: 'download' }) });
    await f.c.loadPlatformUpdates();
    assert.equal(f.c.rendered, 1);
    assert.equal(restoredDetails[0].open, true);
    assert.equal(restoredDetails[1].open, false);
    assert.equal(restoredFocus.focusOptions.preventScroll, true);
  }
});

test('maintenance status keeps real progress visible and pauses console controls', () => {
  const f = fixture(
    updateData({
      supported: false,
      maintenance: { active: true, observedAt: '2026-10-04T10:00:00Z' },
      operation: operation('installing', { step: 'backup', taskState: 'running' }),
    }),
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /Console paused · live update progress/);
  assert.match(html, />Back up<\/strong><small>In progress<\/small>/);
  assert.match(html, /aria-current="step"/);
  assert.doesNotMatch(html, /development checkout|repository access|connection interrupted/i);
  for (const action of ['install', 'recover', 'prepare', 'check', 'credential'])
    assertUnavailable(html, 'platform-update-' + action);
});

test('offline time advances while progress remains explicitly last confirmed', async () => {
  const f = fixture(updateData({ operation: operation('installing', { step: 'backup' }) }));
  let now = 1000000;
  f.c.Date = class extends Date {
    static now() {
      return now;
    }
  };
  f.c.api = async () => {
    throw Error('Offline');
  };
  await f.c.loadPlatformUpdates();
  assert.match(f.c.platformUpdatesView(), /Reconnecting to update status · 0s/);
  now += 305000;
  await f.c.loadPlatformUpdates();
  const html = f.c.platformUpdatesView();
  assert.match(html, /Reconnecting to update status · 5m 5s/);
  assert.match(html, />Back up<\/strong><small>Last confirmed<\/small>/);
  assert.doesNotMatch(html, /aria-current="step"|Update failed/);
  assert.match(html, /taking longer than expected/);
  assert.match(html, /Recover-PlatformUpdate\.ps1/);
  assert.match(html, new RegExp(operation('installing').operationId));
  assert.equal(f.c.rendered, 2);
});

test('unreadable monitor evidence does not present stale work as live progress', () => {
  const f = fixture(
    updateData({
      supported: false,
      maintenance: { active: true, statusUnavailable: true },
      operation: operation('installing', { step: 'health' }),
    }),
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /latest updater status could not be read/);
  assert.match(html, />Restart &amp; verify<\/strong><small>Last confirmed<\/small>/);
  assert.doesNotMatch(html, /aria-current="step"/);
});

test('verified maintenance outcome waits for the matching main service before reloading once', async () => {
  const f = fixture(updateData({ operation: operation('installing', { step: 'health' }) }));
  const completed = updateData({
    supported: false,
    maintenance: { active: true, outcomeVersion: '0.41.1' },
    operation: operation('completed', { step: 'restart' }),
  });
  f.c.fixtureData = completed;
  await f.c.loadPlatformUpdates();
  assert.match(f.c.platformUpdatesView(), /Returning to console/);
  assert.doesNotMatch(f.c.platformUpdatesView(), /Reload console|new release is running/);
  assert.equal(f.c.reloaded, undefined);
  f.c.fixtureData = updateData({ version: '0.41.0', operation: operation('completed') });
  await f.c.loadPlatformUpdates();
  assert.equal(f.c.reloaded, undefined);
  assert.doesNotMatch(f.c.platformUpdatesView(), /new release is running|Reload console/);
  f.c.fixtureData = updateData({
    version: '0.41.1',
    operation: operation('completed', { operationId: 'different-operation' }),
  });
  await f.c.loadPlatformUpdates();
  assert.equal(f.c.reloaded, undefined);
  let reloads = 0;
  f.c.location.reload = () => reloads++;
  f.c.fixtureData = updateData({ version: '0.41.1', operation: operation('completed') });
  await f.c.loadPlatformUpdates();
  await f.c.loadPlatformUpdates();
  assert.equal(reloads, 1);
});

test('automatic return to a rolled back version requires explicit verified monitor outcome', async () => {
  for (const verified of [false, true]) {
    const f = fixture(updateData({ operation: operation('installing') }));
    f.c.fixtureData = updateData({
      supported: false,
      maintenance: { active: true, ...(verified ? { outcomeVersion: '0.41.0' } : {}) },
      operation: operation('failed'),
    });
    await f.c.loadPlatformUpdates();
    f.c.fixtureData = updateData({ version: '0.41.0', operation: operation('failed') });
    await f.c.loadPlatformUpdates();
    assert.equal(!!f.c.reloaded, verified);
  }
});

test('offline server recovery is scoped to a valid operation and has no mutation action', () => {
  const f = fixture(
    updateData({
      supported: false,
      maintenance: { active: true },
      operation: operation('failed', { taskState: 'stopped' }),
    }),
  );
  const html = f.c.platformUpdatesView();
  assert.match(html, /PowerShell as administrator/);
  assert.match(html, /-Root \$PWD\.Path -OperationId/);
  assert.equal(actionTag(html, 'platform-update-recover'), undefined);
  f.setData(
    updateData({
      maintenance: { active: true },
      operation: operation('failed', { operationId: "'; malicious" }),
    }),
  );
  assert.doesNotMatch(f.c.platformUpdatesView(), /Recover-PlatformUpdate\.ps1/);
});

test('install obtains fresh authorized status and refuses a changed operation before POST', async () => {
  for (const changed of [false, true]) {
    const f = fixture(
      updateData({ operation: operation('prepared', { monitoringAvailable: true }) }),
    );
    await f.bindAction('platform-update-install').onclick();
    assert.match(f.c.modalHtml, /keep showing live update progress/);
    const checkbox = f.nodes.get('#platform-update-confirm'),
      apply = f.nodes.get('#platform-update-apply');
    checkbox.checked = true;
    checkbox.onchange({ target: checkbox });
    if (changed)
      f.c.fixtureData = updateData({
        operation: operation('prepared', { operationId: 'different-operation' }),
      });
    await apply.onclick();
    const requests = f.calls.filter((call) => call[0] === '/platform-updates/install');
    assert.equal(requests.length, changed ? 0 : 1);
    if (!changed) {
      const post = f.calls.indexOf(requests[0]);
      assert.equal(f.calls[post - 1][0], '/platform-updates');
      assert.equal(f.calls[post - 1][1], 'GET');
    }
  }
});

test('a hanging status connection is aborted and resumes scheduled polling', async () => {
  const f = fixture(updateData({ operation: operation('installing', { step: 'install' }) }));
  f.c.api = (_path, _method, _data, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Error('Status request timed out')));
    });
  const pending = f.c.loadPlatformUpdates();
  assert.equal(f.timers.at(-1).delay, 15000);
  f.timers.at(-1).callback();
  await pending;
  assert.match(f.c.platformUpdatesView(), /Waiting for update status/);
  assert.equal(f.timers.at(-1).delay, 5000);
});

test('normal service return after automatic rollback uses explicit outcome from that operation', async () => {
  const f = fixture(updateData({ operation: operation('installing') }));
  f.c.fixtureData = updateData({ operation: operation('failed', { outcomeVersion: '0.41.0' }) });
  await f.c.loadPlatformUpdates();
  assert.equal(f.c.reloaded, true);
});

test('install refuses a monitor grant failure before stopping the console', async () => {
  const f = fixture(
    updateData({ operation: operation('prepared', { monitoringAvailable: true }) }),
  );
  await f.bindAction('platform-update-install').onclick();
  const checkbox = f.nodes.get('#platform-update-confirm'),
    apply = f.nodes.get('#platform-update-apply');
  checkbox.checked = true;
  checkbox.onchange({ target: checkbox });
  f.c.fixtureData = updateData({
    operation: operation('prepared', { monitoringAvailable: false }),
  });
  await assert.rejects(apply.onclick(), /Live update status could not be authorized/);
  assert.equal(f.calls.filter((call) => call[0] === '/platform-updates/install').length, 0);
  assert.equal(apply.disabled, false);
});

test('a late completion response cannot reload a page the administrator navigated to', async () => {
  const f = fixture(updateData({ operation: operation('installing') }));
  let complete;
  f.c.api = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  const pending = f.c.loadPlatformUpdates();
  f.c.page = 'applications';
  complete(updateData({ version: '0.41.1', operation: operation('completed') }));
  await pending;
  assert.equal(f.c.reloaded, undefined);
  assert.equal(f.c.rendered, undefined);
});

test('a delayed background status cannot overwrite an accepted install response', async () => {
  const data = updateData({ operation: operation('prepared', { monitoringAvailable: true }) }),
    f = fixture(data);
  await f.bindAction('platform-update-install').onclick();
  const checkbox = f.nodes.get('#platform-update-confirm'),
    apply = f.nodes.get('#platform-update-apply');
  checkbox.checked = true;
  checkbox.onchange({ target: checkbox });
  let background,
    count = 0;
  f.c.api = async (_path, method) => {
    if (++count === 1)
      return new Promise((resolve) => {
        background = resolve;
      });
    if (method === 'POST')
      return updateData({ operation: operation('installing', { step: 'backup' }) });
    return data;
  };
  const pending = f.c.loadPlatformUpdates();
  await apply.onclick();
  background(data);
  await pending;
  const html = f.c.platformUpdatesView();
  assert.match(html, /Installing update/);
  assert.match(html, />Back up<\/strong><small>In progress<\/small>/);
  assert.doesNotMatch(html, /Ready to install/);
});

test('maintenance heartbeat timestamps preserve the DOM when progress is unchanged', async () => {
  const data = updateData({
      maintenance: {
        active: true,
        observedAt: '2026-10-04T10:00:00Z',
        lastStatusAt: '2026-10-04T10:00:00Z',
      },
      operation: operation('installing', { step: 'backup' }),
    }),
    f = fixture(data);
  f.c.fixtureData = {
    ...data,
    maintenance: {
      ...data.maintenance,
      observedAt: '2026-10-04T10:00:05Z',
      lastStatusAt: '2026-10-04T10:00:05Z',
    },
  };
  await f.c.loadPlatformUpdates();
  assert.equal(f.c.rendered, undefined);
  f.c.fixtureData = {
    ...f.c.fixtureData,
    maintenance: { ...f.c.fixtureData.maintenance, statusUnavailable: true },
  };
  await f.c.loadPlatformUpdates();
  assert.equal(f.c.rendered, 1);
  assert.match(f.c.platformUpdatesView(), /Last confirmed/);
});

test('closing during the status check preserves confirmed installation and its safety checks', async () => {
  for (const changed of [false, true]) {
    const f = fixture(
      updateData({ operation: operation('prepared', { monitoringAvailable: true }) }),
    );
    const messages = [];
    let open = true;
    f.c.modalCheckpoint = () => () => open;
    f.c.closeModal = () => assert.fail('replacement dialog');
    f.c.toast = (message) => messages.push(message);
    await f.bindAction('platform-update-install').onclick();
    const checkbox = f.nodes.get('#platform-update-confirm');
    checkbox.checked = true;
    checkbox.onchange({ target: checkbox });
    if (changed)
      f.c.fixtureData = updateData({
        operation: operation('prepared', { operationId: 'changed' }),
      });
    const action = f.nodes.get('#platform-update-apply').onclick();
    open = false;
    await action;
    assert.equal(
      f.calls.filter((call) => call[0] === '/platform-updates/install').length,
      changed ? 0 : 1,
    );
    assert.match(messages.join(' '), changed ? /not started/i : /installation requested/i);
  }
});
