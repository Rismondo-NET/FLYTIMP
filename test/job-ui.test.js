import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { packageRevisionFixture } from './package-revisions-fixture.js';
const source =
  readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
  '\n' +
  readFileSync(new URL('../public/publisher-trust-ui.js', import.meta.url), 'utf8') +
  '\n' +
  readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8');
// 0.45.2 browser DTOs carry derived attention; these are not 0.45.1 persisted rows.
const jobDto0452 = (id, status, kind = 'build') => ({
  id,
  status,
  kind,
  needsAttention: ['failed', 'interrupted'].includes(status),
  payload: { recipeId: 'recipe' },
  createdAt:
    typeof id === 'number'
      ? `2026-09-11T10:${String(id).padStart(2, '0')}:00Z`
      : '2026-09-11T10:00:00Z',
});

test('jobs without a start time wait only when queued', () => {
  const ui = setup();
  for (const status of ['succeeded', 'failed', 'interrupted', 'recovered', 'cancelled', 'running'])
    assert.equal(ui.c.jobDuration(jobDto0452(status, status)), 'Not recorded');
  assert.equal(ui.c.jobDuration(jobDto0452('queued', 'queued')), 'Waiting to start');
});

test('job details keep the original error text beside the readable one', () => {
  const error = 'Graph 429: <TooManyRequests> — Too Many Requests';
  for (const role of ['operator', 'viewer']) {
    const row = { ...jobDto0452('graph', 'failed', 'assign'), error };
    const ui = setup([row], role);
    ui.c.showJobDetails(row.id, true, row);
    assert.doesNotMatch(ui.html(), /Original error text/);
    ui.c.readableError = () => 'Microsoft Graph is busy.';
    ui.c.showJobDetails(row.id, true, row);
    assert.match(ui.html(), /<h3>Job message<\/h3><p>Microsoft Graph is busy\.<\/p>/);
    assert.match(
      ui.html(),
      /<summary>Original error text<\/summary><pre>Graph 429: &lt;TooManyRequests> — Too Many Requests<\/pre>/,
    );
  }
});

test('job details show the original of the error they name', () => {
  const [earlier, refusal] = [
    'Graph 409: Conflict — The request timed out',
    'Graph 403: Forbidden — No licence.',
  ];
  const row = {
    ...jobDto0452('resumed', 'failed', 'assign'),
    error: earlier,
    deploymentWorkflow: { status: 'cancelled', stoppedError: refusal },
  };
  const ui = setup([row]),
    translated = [];
  ui.c.readableError = (text) => {
    translated.push(text);
    return text ? 'Readable: ' + text.slice(6, 9) : text;
  };
  ui.c.showJobDetails(row.id, true, row);
  assert.equal(translated.filter((text) => text === refusal).length, 1);
  assert.match(ui.html(), /FLYTIMP reported “Readable: 403”/);
  assert.deepEqual(
    [...ui.html().matchAll(/Original error text<\/summary><pre>([^<]*)</g)].map(
      (match) => match[1],
    ),
    [refusal],
  );
});

test('publisher mismatch dialog compares escaped certificate evidence for every role', () => {
  const job = {
    ...jobDto0452('certificate', 'failed'),
    error: 'Original PowerShell message',
    code: 'INSTALLER_PUBLISHER_MISMATCH',
    details: {
      signatureStatus: 'Valid',
      actualCN: '<img src="invalid">',
      actualO: 'Signed vendor',
      actualIssuer: 'CN=New & Current CA',
      expectedCN: 'Previous vendor',
      expectedO: 'Previous vendor',
      expectedPattern: 'CN=Previous vendor, O=Previous vendor',
      expectedIssuer: 'CN=Old CA',
      mismatches: ['CN', 'O', 'issuer'],
    },
  };
  for (const role of ['admin', 'operator', 'viewer']) {
    const ui = setup([job], role);
    ui.c.showJobDetails(job.id, true, job);
    assert.match(ui.html(), /Original PowerShell message/);
    assert.match(ui.html(), /Expected<\/th><th[^>]*>Found/);
    assert.match(ui.html(), /&lt;img src=&quot;invalid&quot;/);
    assert.match(ui.html(), /CN=Old CA.*CN=New &amp; Current CA/);
    assert.doesNotMatch(ui.html(), /<img src="invalid"/);
    assert.doesNotMatch(ui.html(), /Check source & retry/);
    assert.equal(ui.html().includes('Trust this publisher…'), role === 'admin');
  }
  const hidden = {
    ...job,
    details: {
      ...job.details,
      actualCN: 'Fixture\u200B Tools',
      actualO: '\u202EFixture',
      actualIssuer: 'CN=Issuer\uFEFF',
      expectedIssuer: '',
      mismatches: ['CN', 'O'],
    },
  };
  const ui = setup([hidden], 'admin');
  ui.c.showJobDetails(hidden.id, true, hidden);
  assert.match(ui.html(), /Fixture\[U\+200B\] Tools/);
  assert.match(ui.html(), /\[U\+202E\]Fixture/);
  assert.match(ui.html(), /CN=Issuer\[U\+FEFF\]/);
  assert.match(ui.html(), /invisible characters.*application settings/);
  assert.doesNotMatch(ui.html(), /Trust this publisher…|[\u200B\u202E\uFEFF]/u);
  const blank = {
    ...hidden,
    details: {
      ...hidden.details,
      actualCN: 'Fixture\u00A0Tools',
      actualO: 'Fixture\u3164',
      actualIssuer: 'CN=Issuer',
    },
  };
  ui.c.showJobDetails(blank.id, true, blank);
  assert.match(ui.html(), /Fixture\[U\+00A0\]Tools/);
  assert.match(ui.html(), /Fixture\[U\+3164\]/);
  assert.doesNotMatch(ui.html(), /Trust this publisher…/);
});

test('publisher mismatch dialog names the next step when approval is not offered', () => {
  const details = {
    signatureStatus: 'Valid',
    actualCN: 'Signed vendor',
    actualO: 'Signed vendor',
    actualIssuer: 'CN=Issuer',
    expectedCN: 'Previous vendor',
    expectedO: 'Previous vendor',
    expectedPattern: 'CN=Previous vendor, O=Previous vendor',
    expectedIssuer: '',
    mismatches: ['CN', 'O'],
  };
  const job = {
    ...jobDto0452('certificate', 'failed'),
    error: 'Original PowerShell message',
    code: 'INSTALLER_PUBLISHER_MISMATCH',
    details,
  };
  const open = (row, role, change = () => {}) => {
    const ui = setup([row], role);
    ui.c.state.recipe = [{ id: 'recipe' }];
    change(ui.c.state);
    ui.c.showJobDetails(row.id, true, row);
    return ui.html();
  };
  assert.match(open(job, 'operator'), /An administrator can approve this publisher\./);
  assert.doesNotMatch(open(job, 'admin'), /An administrator can approve/);

  const wildcard = {
    ...job,
    details: { ...details, expectedPattern: 'CN=Previous*', mismatches: ['pattern'] },
  };
  for (const role of ['admin', 'operator']) {
    const html = open(wildcard, role);
    assert.match(html, /id="job-edit-recipe">Edit application settings/);
    assert.doesNotMatch(html, /Trust this publisher…|An administrator can approve/);
  }
  assert.doesNotMatch(open(wildcard, 'viewer'), /job-edit-recipe/);

  // A found identity the server would refuse as a wildcard still gets a next step.
  const bracketed = open(
    { ...job, details: { ...details, actualO: 'Signed [EU] vendor' } },
    'admin',
  );
  assert.match(
    bracketed,
    /cannot be approved here\. Enter the exact CN and O in application settings\./,
  );
  assert.match(bracketed, /id="job-edit-recipe"/);
  assert.doesNotMatch(bracketed, /Trust this publisher…/);

  const removed = open(job, 'admin', (state) => (state.removedRecipe = [{ id: 'recipe' }]));
  assert.match(removed, /application profile was removed from the platform/);
  assert.doesNotMatch(removed, /Trust this publisher…|job-edit-recipe/);

  const resolved = open(
    { ...job, resolution: { version: '2.0', finishedAt: '2026-10-08T11:00:00Z' } },
    'admin',
  );
  assert.match(resolved, /job-outcome-lead">Resolved: a later build of version 2\.0 succeeded/);
  assert.match(resolved, /Expected<\/th><th[^>]*>Found/);
  assert.doesNotMatch(
    resolved,
    /Review the installer’s publisher identity|Trust this publisher…|An administrator can approve/,
  );
});

test('history uses counted chips including dismissed jobs without a duplicate status select', () => {
  const ui = setup([
    jobDto0452('active', 'queued'),
    jobDto0452('done', 'succeeded'),
    { ...jobDto0452('hidden', 'failed'), dismissedAt: '2026-10-08T11:00:00Z' },
  ]);
  ui.c.state.jobHistoryDays = 45;
  const html = ui.c.jobHistoryMarkup();
  assert.match(html, /Finished jobs are cleared from this list after 45 days\./);
  assert.match(html, /data-job-status="dismissed"[^>]*>Dismissed jobs <span>1<\/span>/);
  assert.match(html, /data-job-status="progress"[^>]*>In progress <span>1<\/span>/);
  assert.doesNotMatch(html, /id="job-status"/);
  const chips = ['all', 'progress', 'attention', 'finished', 'dismissed'].map((status) => ({
    dataset: { jobStatus: status },
    setAttribute(name, value) {
      this[name] = value;
    },
  }));
  for (const id of ['job-search', 'job-results', 'job-sort', 'job-kind', 'job-period'])
    ui.nodes['#' + id] = { querySelectorAll: () => [] };
  ui.c.document.querySelectorAll = (selector) => (selector === '[data-job-status]' ? chips : []);
  ui.c.bindJobHistory();
  chips[4].onclick();
  assert.match(ui.nodes['#job-results'].innerHTML, /data-job-detail="hidden"/);
  assert.doesNotMatch(
    ui.nodes['#job-results'].innerHTML,
    /data-job-detail="active"|data-job-detail="done"/,
  );
  assert.equal(chips[4]['aria-pressed'], 'true');
  assert.equal(chips[0]['aria-pressed'], 'false');
});

test('job results show timing only when a duration or waiting state is available', () => {
  const recorded = {
    ...jobDto0452('recorded', 'succeeded'),
    startedAt: '2026-10-08T12:00:00Z',
    finishedAt: '2026-10-08T12:00:30Z',
  };
  const ui = setup([jobDto0452('unrecorded', 'succeeded'), recorded]);
  const markup = ui.c.jobRowsMarkup();
  assert.doesNotMatch(markup, /Not recorded/);
  assert.match(markup, /30s execution/);
});

test('Clear finished jobs sends only successful, recovered and cancelled jobs, disables duplicates and pluralizes the server count', async () => {
  for (const count of [1, 2]) {
    const rows = [
      'succeeded',
      'failed',
      'interrupted',
      'recovered',
      'cancelled',
      'queued',
      'running',
    ].map((status) => ({ ...jobDto0452(status, status), updatedAt: '2026-10-08T11:00:00Z' }));
    let finish;
    const requests = [],
      ui = setup(rows, 'operator', (path, method, body) => {
        requests.push({ path, method, body });
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
    const button = { disabled: false };
    const pending = ui.c.dismissFinishedJobs(button);
    assert.equal(button.disabled, true);
    await ui.c.dismissFinishedJobs(button);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/tenants/lab/jobs/dismiss');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].body.finished, true);
    assert.deepEqual(
      Array.from(requests[0].body.jobs, (j) => j.id),
      ['succeeded', 'recovered', 'cancelled'],
    );
    finish({ dismissed: count, jobs: [] });
    await pending;
    assert.ok(ui.calls.includes(count === 1 ? '1 job dismissed' : '2 jobs dismissed'));
    assert.equal(button.disabled, false);
  }
});

test('Clear finished jobs restores the button after failure and ignores replies after customer navigation', async () => {
  const row = { ...jobDto0452('done', 'succeeded'), updatedAt: '2026-10-08T11:00:00Z' };
  const ui = setup([row], 'operator', async () => {
    throw Error('Job changed');
  });
  const button = { disabled: false };
  await assert.rejects(ui.c.dismissFinishedJobs(button), /Job changed/);
  assert.equal(button.disabled, false);
  let finish;
  ui.c.api = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = ui.c.dismissFinishedJobs(button);
  ui.c.tenantId = 'other';
  finish({ dismissed: 1, jobs: [{ id: row.id, dismissedAt: '2026-10-08T12:00:00Z' }] });
  await pending;
  assert.equal(ui.c.state.job[0].dismissedAt, undefined);
  assert.equal(ui.calls.length, 0);
});

test('waiting build retry shows its network recovery message and next attempt in Jobs', () => {
  const row = {
    ...jobDto0452('retry', 'queued'),
    retry: { state: 'waiting' },
    notBefore: '2026-10-08T12:05:00Z',
    message: 'Retrying in 5 minutes after a network interruption.',
    error: 'ECONNRESET',
  };
  const ui = setup([row]);
  assert.match(ui.c.jobStatusLabel(row), /Waiting to retry - next try/);
  ui.c.showJobDetails(row.id);
  assert.match(ui.html(), /Retrying in 5 minutes after a network interruption/);
  assert.doesNotMatch(ui.html(), /Waiting for the packaging worker|id="job-retry"/);
});

for (const message of [
  'Retrying in 5 minutes because the source asked us to wait.',
  'Retrying in 5 minutes because the source is temporarily unavailable.',
  undefined,
])
  test(`waiting build retry displays its supplied cause or a neutral fallback: ${message}`, () => {
    const row = {
      ...jobDto0452('retry', 'queued'),
      retry: { state: 'waiting' },
      notBefore: '2026-10-08T12:05:00Z',
      message,
    };
    const ui = setup([row]);
    ui.c.showJobDetails(row.id);
    assert.ok(ui.html().includes(message || 'Retrying the build.'));
    assert.doesNotMatch(ui.html(), /after a network interruption/);
  });

test('resolved build remains Failed in All history with its error and a localized explanation', () => {
  const row = {
    ...jobDto0452('old', 'failed'),
    needsAttention: false,
    error: 'Original network failure',
    resolution: { jobId: 'success', version: '2.0', finishedAt: '2026-10-02T12:00:00Z' },
  };
  const ui = setup([row]);
  ui.c.date = () => '2 Oct, 14:00';
  ui.c.showJobDetails(row.id);
  assert.match(ui.html(), /Failed/);
  assert.match(ui.html(), /Resolved: a later build of version 2\.0 succeeded 2 Oct, 14:00/);
  assert.match(ui.html(), /Original network failure/);
  assert.doesNotMatch(ui.html(), /Review the error, then|id="job-retry"/);
  assert.equal(ui.c.jobsMatching([row], { query: '', status: 'all' }).length, 1);
  assert.equal(ui.c.jobsMatching([row], { query: '', status: 'attention' }).length, 0);
  assert.equal(ui.c.jobsMatching([row], { query: '', status: 'dismissed' }).length, 0);
  assert.match(ui.c.jobRowsMarkup(), /Resolved: a later build/);
});

test('a job of a removed application stays Failed in history, explains why, escapes its text and offers no retry', () => {
  const row = {
    ...jobDto0452('removed', 'failed'),
    needsAttention: false,
    error: 'Original <b>failure</b>',
    resolution: { reason: 'applicationRemoved' },
  };
  const ui = setup([row]);
  ui.c.showJobDetails(row.id);
  assert.match(ui.html(), /Failed/);
  assert.match(ui.html(), /Resolved: the application was removed from the platform\./);
  assert.match(ui.html(), /Original &lt;b>failure&lt;\/b>/);
  assert.doesNotMatch(ui.html(), /Original <b>|id="job-retry"/);
  assert.equal(ui.c.jobsMatching([row], { query: '', status: 'all' }).length, 1);
  assert.equal(ui.c.jobsMatching([row], { query: '', status: 'attention' }).length, 0);
});

test('a failed assignment to an external Intune app without a resolution keeps its retry action', () => {
  const row = {
    ...jobDto0452('external', 'failed', 'assign'),
    payload: { recipeId: 'intune:1111-2222' },
    error: 'Assignment failed',
  };
  const ui = setup([row]);
  ui.c.showJobDetails(row.id);
  assert.doesNotMatch(ui.html(), /application was removed/);
  assert.match(ui.html(), /id="job-retry"[^>]*>Retry assignment/);
  assert.equal(ui.c.jobsMatching([row], { query: '', status: 'attention' }).length, 1);
});

test('installer version mismatch job details preserve the source message and escape its file name', () => {
  const row = {
    ...jobDto0452('mismatch', 'failed'),
    code: 'INSTALLER_VERSION_MISMATCH',
    error:
      'The source lists version 2.0, but its installer reports 1.0 (file name setup<old>.exe). FLYTIMP did not publish it. This clears when the source lists a matching installer.',
  };
  const ui = setup([row]);
  ui.c.showJobDetails(row.id);
  assert.match(
    ui.html(),
    /<p>The source lists version 2\.0, but its installer reports 1\.0 \(file name setup&lt;old>\.exe\)\. FLYTIMP did not publish it\. This clears when the source lists a matching installer\.<\/p>/,
  );
  assert.doesNotMatch(ui.html(), /<old>|keeps retrying|clears this when a check succeeds/);
});

test('job resolution changes refresh an open failed dialog without a stored revision change', async () => {
  const row = { ...jobDto0452('old', 'failed'), needsAttention: false };
  const fresh = {
    ...row,
    resolution: { jobId: 'success', version: '2', finishedAt: '2026-10-02T12:00:00Z' },
  };
  const ui = setup([row], 'operator', async () => fresh);
  ui.c.showJobDetails(row.id);
  assert.doesNotMatch(ui.html(), /Resolved:/);
  await ui.timers.shift()();
  assert.match(ui.html(), /Resolved: a later build of version 2 succeeded/);
});

test('bulk clear excludes resolved history and applies a resolution that arrived after confirmation', async () => {
  const resolved = {
    ...jobDto0452('resolved', 'failed'),
    needsAttention: false,
    resolution: { jobId: 'success', version: '2', finishedAt: '2026-10-02T12:00:00Z' },
  };
  const unresolved = { ...jobDto0452('pending', 'failed'), updatedAt: '2026-10-01T12:00:00Z' };
  const requests = [];
  const ui = setup([resolved, unresolved], 'operator', async (path, method, body) => {
    if (path.endsWith('/attention')) return {};
    requests.push(body);
    return {
      dismissed: 0,
      alreadyDismissed: 0,
      jobs: [],
      unchangedJobs: [
        {
          id: unresolved.id,
          updatedAt: unresolved.updatedAt,
          needsAttention: false,
          resolution: resolved.resolution,
        },
      ],
    };
  });
  await ui.c.clearFailedJobs();
  await ui.nodes['#clear-jobs-confirm'].onclick({ currentTarget: ui.nodes['#clear-jobs-confirm'] });
  assert.equal(requests[0].attentionOnly, true);
  assert.deepEqual(
    Array.from(requests[0].jobs, (j) => j.id),
    ['pending'],
  );
  assert.equal(ui.c.state.job[1].needsAttention, false);
  assert.equal(ui.c.state.job[1].dismissedAt, undefined);
  assert.match(ui.c.jobOutcome(ui.c.state.job[1]), /Resolved:/);
});

test('FIX5 F4 failed discovery dialog formats structured hold time in its visible message', () => {
  const until = '2026-10-08T12:17:00.032Z';
  const job = {
    ...jobDto0452(1, 'failed', 'discover'),
    error: 'Host is paused.',
    sourceHold: { host: 'cdn.example.test', until },
  };
  const ui = setup([job]);
  ui.c.date = () => '8 Oct, 14:17';
  ui.c.showJobDetails(job.id);
  assert.match(ui.html(), /cdn.example.test is paused until 8 Oct, 14:17/);
  assert.match(ui.html(), /Retry from Jobs when it has passed/);
  assert.doesNotMatch(ui.html(), /2026-10-08T|Waiting to retry/);
});

test('FIX6 an exhausted deferred check shows next scheduled check wording in the dialog', () => {
  const job = {
    ...jobDto0452(1, 'failed', 'discover'),
    sourceDeferred: true,
    sourceHold: { host: 'cdn.example.test', until: '2026-10-08T12:17:00.032Z' },
    error:
      'cdn.example.test stayed paused for the whole retry window. The check could not run; it will run at the next scheduled check.',
    retry: { state: 'exhausted' },
  };
  const ui = setup([job]);
  ui.c.showJobDetails(job.id);
  assert.match(ui.html(), /stayed paused for the whole retry window/);
  assert.match(ui.html(), /next scheduled check/);
  assert.doesNotMatch(ui.html(), /Retry from Jobs when it has passed|Waiting to retry|2026-10-08T/);
});

test('FIX4 F5 completed discovery explains the earlier attempt without a Job message', () => {
  const job = {
    ...jobDto0452(1, 'succeeded', 'discover'),
    retry: { state: 'recovered', lastError: 'Manifest source returned HTTP 429. <unsafe>' },
  };
  const ui = setup([job]);
  ui.c.showJobDetails(job.id);
  assert.match(ui.html(), /Earlier attempt: Manifest source returned HTTP 429\. &lt;unsafe>/);
  assert.doesNotMatch(ui.html(), /Job message/);
});

test('FIX4 F6 review source issue requires ownership and an existing owning issue', () => {
  for (const [fields, expected] of [
    [{ sourceIssueId: 'lab:recipe', sourceIssueExists: true }, true],
    [{ sourceIssueFingerprint: 'fingerprint', sourceIssueExists: true }, true],
    [
      { code: 'NO_COMPATIBLE_VARIANT', payload: { recipeId: 'recipe', buildAfterDiscovery: true } },
      false,
    ],
    [{ sourceIssueId: 'lab:recipe', sourceIssueExists: false }, false],
    [{ sourceIssueFingerprint: 'fingerprint', sourceIssueExists: false }, false],
    [{ code: 'NO_COMPATIBLE_VARIANT', sourceIssueExists: true }, false],
  ]) {
    const job = { ...jobDto0452(1, 'failed', 'discover'), ...fields },
      ui = setup([job]);
    ui.c.showJobDetails(job.id);
    assert.equal(ui.html().includes('id="job-source-issue"'), expected, JSON.stringify(fields));
  }
});

test('FIX4 F6 an open job dialog removes source review when only the live issue signal changes', async () => {
  const old = {
    ...jobDto0452(1, 'failed', 'discover'),
    sourceIssueId: 'lab:recipe',
    sourceIssueExists: true,
  };
  const fresh = { ...old, sourceIssueExists: false };
  const ui = setup([old], 'operator', async () => fresh);
  ui.c.showJobDetails(old.id);
  assert.match(ui.html(), /id="job-source-issue"/);
  await ui.timers.shift()();
  assert.doesNotMatch(ui.html(), /id="job-source-issue"/);
});
test('FIX2 F6 clear confirmation selects exactly failed jobs needing attention', async () => {
  const rows = [
    jobDto0452(1, 'failed'),
    jobDto0452(2, 'interrupted'),
    { ...jobDto0452(3, 'failed', 'discover'), sourceIssueId: 'lab:recipe', needsAttention: false },
    {
      ...jobDto0452(4, 'failed', 'discover'),
      sourceIssueFingerprint: 'a'.repeat(64),
      needsAttention: false,
    },
    { ...jobDto0452(5, 'failed'), dismissedAt: '2026-10-08', needsAttention: false },
    {
      ...jobDto0452(6, 'failed', 'retire'),
      // State summaries omit sweep; the derived DTO attention value retains its exclusion.
      needsAttention: false,
    },
    jobDto0452(7, 'failed', 'platform-update'),
  ];
  const requests = [],
    ui = setup(rows, 'operator', async (...args) => {
      requests.push(args);
      return {
        dismissed: 2,
        alreadyDismissed: 0,
        jobs: rows.slice(0, 2).map((j) => ({
          id: j.id,
          updatedAt: '2026-10-08T12:00:01Z',
          dismissedAt: '2026-10-08T12:00:01Z',
        })),
      };
    });
  await ui.c.clearFailedJobs();
  assert.match(ui.html(), /Acknowledge 2 failed jobs\?/);
  assert.equal(requests.length, 0);
  assert.match(ui.html(), /2 failed or interrupted jobs/);
  await ui.nodes['#clear-jobs-confirm'].onclick({ currentTarget: ui.nodes['#clear-jobs-confirm'] });
  assert.deepEqual(
    Array.from(requests[0][2].jobs, (j) => j.id),
    [1, 2],
  );
});

for (const status of ['failed', 'interrupted'])
  for (const [ownership, fields] of [
    ['source issue id', { kind: 'discover', sourceIssueId: 'lab:recipe' }],
    ['source issue fingerprint', { kind: 'discover', sourceIssueFingerprint: 'a'.repeat(64) }],
    ['assignment sweep', { kind: 'retire' }],
  ])
    test(`FIX3 F3 0.45.2 DTO ${status} ${ownership} can be dismissed from its detail button`, async () => {
      const selected = {
        ...jobDto0452(1, status),
        ...fields,
        id: 'selected-history',
        needsAttention: false,
        updatedAt: '2026-10-08T12:00:00Z',
      };
      const rows = [selected, jobDto0452(2, 'failed')],
        requests = [],
        ui = setup(rows, 'operator', async (...args) => {
          requests.push(args);
          return {
            dismissed: 1,
            alreadyDismissed: 0,
            jobs: [
              {
                id: selected.id,
                updatedAt: '2026-10-08T12:00:01Z',
                dismissedAt: '2026-10-08T12:00:01Z',
              },
            ],
          };
        });
      ui.c.showJobDetails(selected.id);
      assert.match(ui.html(), /id="job-dismiss">Dismiss failed job<\/button>/);
      await ui.nodes['#job-dismiss'].onclick();
      assert.match(ui.html(), /Acknowledge failed job\?/);
      assert.match(ui.html(), /1 failed or interrupted job<\/p>/);
      assert.doesNotMatch(ui.html(), /2 failed or interrupted jobs/);
      await ui.nodes['#clear-jobs-confirm'].onclick({
        currentTarget: ui.nodes['#clear-jobs-confirm'],
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0][0], '/tenants/lab/jobs/dismiss');
      assert.equal(requests[0][1], 'POST');
      assert.deepEqual(
        Array.from(requests[0][2].jobs, (row) => ({ ...row })),
        [{ id: selected.id, expectedUpdatedAt: selected.updatedAt }],
      );
      assert.ok(ui.calls.includes('1 failed job acknowledged.'));
    });

test('acknowledging a retained job outside the recent list submits only its saved revision', async () => {
  const retained = { ...jobDto0452('older', 'failed'), updatedAt: '2026-10-08T12:00:00Z' };
  const writes = [];
  const ui = setup([jobDto0452('other', 'failed')], 'operator', async (path, method, body) => {
    writes.push({ path, method, body });
    return { jobs: [], dismissed: 1 };
  });
  await ui.c.clearFailedJobs(retained.id, retained);
  assert.match(ui.html(), /Acknowledge failed job\?/);
  await ui.nodes['#clear-jobs-confirm'].onclick({ currentTarget: ui.nodes['#clear-jobs-confirm'] });
  assert.equal(writes.length, 1);
  assert.deepEqual(
    Array.from(writes[0].body.jobs, (row) => ({ ...row })),
    [{ id: retained.id, expectedUpdatedAt: retained.updatedAt }],
  );
});

test('FIX3 F3 explicit dismissal ignores other failures after the selected job completes', async () => {
  const selected = { ...jobDto0452(1, 'succeeded'), id: 'completed' },
    rows = [selected, jobDto0452(2, 'failed')],
    requests = [],
    ui = setup(rows, 'operator', async (...args) => {
      requests.push(args);
      return { job: rows };
    });
  await ui.c.clearFailedJobs(selected.id, { ...selected, status: 'failed' });
  assert.equal(ui.html(), '');
  assert.deepEqual(ui.calls, ['No failed jobs to acknowledge.']);
  assert.equal(requests.length, 0);
});

test('FIX2 F7 outcomes distinguish evidence change, key change and completed later read', () => {
  const { c } = setup(),
    base = jobDto0452(1, 'recovered', 'discover');
  assert.equal(
    c.jobOutcome({ ...base, recoveryReason: 'evidenceChanged' }),
    'Superseded - newer source evidence for the same problem.',
  );
  assert.equal(
    c.jobOutcome({ ...base, recoveryReason: 'configurationChanged' }),
    'Superseded - the source configuration changed.',
  );
  assert.equal(
    c.jobOutcome({ ...base, recoveryReason: 'laterRead' }),
    'Recovered automatically - a later source read completed.',
  );
});
test('a package update that waits for Continue or Cancel needs attention', () => {
  const { c } = setup();
  for (const status of ['failed', 'interrupted'])
    assert.match(
      c.jobOutcome({ ...jobDto0452(1, status, 'publish'), payload: { replacement: true } }),
      /^Package update needs attention\. Continue it, or cancel it/,
    );
});
test('held source outcomes use local next-try time even when a legacy message contains raw ISO', () => {
  const { c } = setup(),
    row = {
      ...jobDto0452(1, 'queued', 'discover'),
      retry: { state: 'waiting' },
      waitReason: 'source-hold',
      notBefore: '2026-10-08T20:16:00Z',
      message: 'Source held until 2026-10-08T20:16:00Z.',
    };
  const text = c.jobOutcome(row);
  assert.match(text, /Source checks delayed - retrying at/);
  assert.doesNotMatch(text, /2026-10-08T|Z\./);
  assert.equal(c.sourceCheckMessage(row), text);
});
test('job history attention includes pending platform approval alongside failed work', () => {
  const rows = [
      { ...jobDto0452(1, 'waiting', 'platform-update'), needsAttention: false },
      { ...jobDto0452(2, 'failed'), needsAttention: true },
      { ...jobDto0452(3, 'failed', 'discover'), needsAttention: false },
      { ...jobDto0452(4, 'waiting', 'platform-update'), dismissedAt: '2026-10-08' },
    ],
    { c } = setup(rows);
  assert.deepEqual(
    Array.from(c.jobsMatching(rows, { query: '', status: 'attention' }), (j) => j.id).sort(),
    [1, 2],
  );
});
test('new and historical obsolete copies describe the skip without offering a retry', () => {
  const { c } = setup();
  for (const status of ['failed', 'cancelled']) {
    const job = {
      ...jobDto0452(1, status, 'publish'),
      uploadAttempted: false,
      resolution: { reason: 'obsoleteCopy', version: '2', sourceVersion: '3.0' },
    };
    assert.equal(c.jobStatusLabel(job), 'Skipped');
    assert.match(c.jobOutcome(job), /Upload skipped:.*3\.0.*No assignments changed/);
    assert.equal(c.jobRecoveryMarkup(job), '');
  }
});

test('job history trusts the attention DTO and names source retry and automatic recovery as text', () => {
  const rows = [
      {
        ...jobDto0452(1, 'failed', 'discover'),
        sourceIssueId: 'lab:recipe',
        needsAttention: false,
      },
      { ...jobDto0452(2, 'failed'), needsAttention: true },
      {
        ...jobDto0452(3, 'queued', 'discover'),
        retry: { state: 'waiting' },
        notBefore: '2026-10-08T20:16:00Z',
      },
      { ...jobDto0452(4, 'recovered', 'discover'), recoveryReason: 'laterSuccess' },
    ],
    { c } = setup(rows);
  assert.deepEqual(
    Array.from(c.jobsMatching(rows, { query: '', status: 'attention' }), (j) => j.id),
    [2],
  );
  assert.match(c.jobStatusLabel(rows[2]), /Waiting to retry - next try/);
  assert.equal(c.jobOutcome(rows[3]), 'Recovered automatically - a later source check succeeded.');
});
function setup(jobs = [], role = 'admin', api = async () => ({})) {
  const heading = { isConnected: true },
    error = {
      focus() {
        this.focused = true;
      },
    },
    retry = {},
    reconcile = { elements: { appId: { value: ' abc ' } }, querySelector: () => retry };
  const nodes = {
    '#modal': { open: true },
    '#modal-body h2': heading,
    '#job-action-error': error,
    '#job-retry': retry,
    '#job-reconcile': reconcile,
    '#job-done': {},
    '#job-other-actions': {},
    '#job-progress': { querySelector: () => null },
    '#job-progress-status': {},
    '#clear-jobs-cancel': {},
    '#clear-jobs-confirm': {},
    '#clear-jobs-error': { isConnected: true },
  };
  let html = '';
  const calls = [];
  const c = {
    Date: class extends Date {
      constructor(value = '2026-10-08T12:00:00Z') {
        super(value);
      }
      static now() {
        return Date.parse('2026-10-08T12:00:00Z');
      }
    },
    document: { querySelectorAll: () => [] },
    state: { job: jobs, build: [], tenant: { name: 'Customer' } },
    tenantId: 'lab',
    deploymentFlowsMarkup: () => '',
    currentUser: {
      user: 'operator',
      name: 'Operator',
      role,
      csrf: 'fixture-csrf',
      portalOnly: false,
      tenantIds: ['lab'],
      providerId: 'local',
    },
    recipeName: () => '<Example>',
    date: (v) => v || 'Not yet',
    esc: (v) =>
      String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    empty: (a, b) => a + b,
    $: (s) => nodes[s],
    setTimeout: (fn, ms) => (ms === 1000 ? ticks : timers).push(fn),
    modal: (value) => {
      html = value;
      for (const id of ['job-dismiss', 'job-source-issue', 'job-blocking']) {
        delete nodes['#' + id];
        if (value.includes(`id="${id}"`))
          nodes['#' + id] = {
            addEventListener(event, handler) {
              this['on' + event] = handler;
            },
          };
      }
    },
    closeModal: () => {
      heading.isConnected = false;
      calls.push('close');
    },
    api,
    perform: (fn) => fn(),
    showSourceIssue: (recipeId) => calls.push({ sourceIssue: recipeId }),
    refresh: async () => {},
    render: () => {},
    refreshAttention: async () => {},
    hideDismissedJobAttention: () => {},
    toast: (m) => calls.push(m),
    location: {},
    packageSection: 0,
    page: 'builds',
  };
  const timers = [],
    ticks = [];
  runInNewContext(
    consoleBadgeSource +
      '\n' +
      consoleFormatSource +
      source +
      '\nfunction setView(v){jobView=v;} Object.assign(globalThis, {jobStatusLabel, jobOutcomeRevision});',
    c,
  );
  return { c, heading, error, retry, reconcile, nodes, calls, timers, html: () => html };
}

test('job details offer Cancel job only when the server allows it', async () => {
  const waiting = { ...jobDto0452('waiting', 'queued', 'build'), cancellable: true },
    requests = [];
  for (const role of ['admin', 'operator', 'viewer']) {
    const ui = setup([waiting], role, async (...args) => requests.push(args)),
      button = {
        addEventListener(event, handler) {
          this[event] = handler;
        },
      };
    ui.nodes['#job-cancel'] = button;
    ui.c.showJobDetails(waiting.id, true, waiting);
    assert.equal(ui.html().includes('id="job-cancel"'), role !== 'viewer', role);
    assert.equal(ui.html().includes('hasn’t started'), role !== 'viewer', role);
    if (role !== 'operator') continue;
    await button.click({ currentTarget: {} });
    assert.deepEqual(requests[0].slice(0, 2), ['/tenants/lab/jobs/waiting/cancel', 'POST']);
    assert.ok(ui.calls.includes('Job cancelled.'));
  }
  const { c } = setup([]);
  const combined = { ...waiting, payload: { ...waiting.payload, buildAfterDiscovery: true } },
    ui = setup([combined]);
  ui.c.showJobDetails(combined.id, true, combined);
  assert.match(ui.html(), /neither the source check nor the build that follows it runs/);
  assert.notEqual(c.jobOutcomeRevision(waiting), c.jobOutcomeRevision(combined));
  assert.notEqual(
    c.jobOutcomeRevision(waiting),
    c.jobOutcomeRevision({ ...waiting, cancellable: undefined }),
    'an open dialog notices that the choice is gone',
  );
});

test('a job that cannot be cancelled names what owns it in one sentence and opens that', () => {
  const show = (fields, { role = 'admin', msp = true, recipes = [{ id: 'recipe' }] } = {}) => {
    const job = {
        ...jobDto0452('waiting', 'queued', 'assign'),
        ...fields,
        payload: { recipeId: 'recipe', ...fields.payload },
      },
      ui = setup([job], role);
    ui.c.isMsp = () => msp;
    ui.c.state.recipe = recipes;
    ui.c.canOpenAttentionAction = (action) => !!action;
    ui.c.showJobDetails(job.id, true, job);
    return ui.html();
  };
  const button = (html) => html.match(/id="job-owner">([^<]*)</)?.[1],
    sentence = (html) => html.match(/<p>([^<]*(?:cancelled|managed in)[^<]*)<\/p>/)?.[1];
  for (const [fields, text, label] of [
    [{ payload: { guidedId: 'g' } }, /step of a guided deployment/, undefined],
    [{ payload: { campaignId: 'c' } }, /step of a campaign/, 'Open campaign'],
    [{ payload: { mspBulkTargetId: 't' } }, /belongs to a bulk assignment/, 'Open bulk results'],
    [{ origin: 'automatic' }, /queued automatically/, 'Review update policy'],
    [{ payload: { automatic: true } }, /queued automatically/, 'Review update policy'],
    [{}, /can’t be cancelled; it runs when its turn comes/, undefined],
  ]) {
    const html = show(fields);
    assert.match(sentence(html), text);
    assert.match(sentence(html), /^[^.]+\.$/, 'one sentence');
    assert.equal(button(html), label);
    assert.doesNotMatch(html, /id="job-cancel"/);
    assert.equal(sentence(show(fields, { role: 'viewer' })), undefined);
    for (const status of ['running', 'succeeded', 'failed', 'interrupted', 'cancelled'])
      assert.equal(sentence(show({ ...fields, status })), undefined, status);
  }
  // Nothing opens that the person cannot reach.
  assert.equal(button(show({ payload: { campaignId: 'c' } }, { msp: false })), undefined);
  assert.equal(button(show({ origin: 'automatic' }, { recipes: [] })), undefined);
  // An incomplete job still opens.
  assert.match(show({ payload: { recipeId: undefined } }), /it runs when its turn comes/);
});

test('a cancelled job says who cancelled it, once, and where the work starts again', () => {
  const cancelled = {
      ...jobDto0452('gone', 'cancelled', 'build'),
      cancelledBy: 'ops',
      finishedAt: '2026-10-08T11:59:00Z',
      error: 'Cancelled by Alex <Operator>.',
    },
    show = (fields = {}) => {
      const job = { ...cancelled, ...fields },
        ui = setup([job]);
      ui.c.state.recipe = [{ id: 'recipe' }];
      ui.c.canOpenAttentionAction = () => true;
      const actions = [];
      ui.c.runAttentionAction = ({ action }) => actions.push({ ...action });
      ui.nodes['#job-owner'] = { addEventListener: (_event, handler) => handler() };
      ui.c.showJobDetails(job.id, true, job);
      return { html: ui.html(), action: actions[0], rows: ui.c.jobRowsMarkup() };
    };
  for (const [fields, action] of [
    [{ kind: 'discover' }, { type: 'application', id: 'recipe', label: 'Open application' }],
    [{ kind: 'build' }, { type: 'application', id: 'recipe', label: 'Open application' }],
  ]) {
    const { html, action: opened, rows } = show(fields);
    assert.equal(
      html.split('Cancelled by Alex &lt;Operator>.').length,
      2,
      'the dialog says it once',
    );
    assert.equal(rows.split('Cancelled by Alex &lt;Operator>.').length, 2, 'the list says it once');
    assert.match(html, /2026-10-08T11:59:00Z/);
    assert.match(html, /<p>Nothing was changed; [^.<]+\.<\/p>/);
    assert.doesNotMatch(html, /id="job-(retry|cancel)"|Job message/);
    assert.deepEqual(opened, action);
  }
});

for (const guided of [false, true])
  test(`an accepted job recovery remains acknowledged when workspace refresh fails (guided ${guided})`, async () => {
    const job = jobDto0452('recover', 'failed', 'publish');
    job.uploadAttempted = true;
    if (guided) job.payload.guidedId = 'deployment';
    const writes = [],
      progress = [];
    const ui = setup([job], 'operator', async (path) => {
      writes.push(path);
      return {};
    });
    const verify = {};
    ui.nodes['#job-find-upload'] = verify;
    ui.c.refresh = async () => {
      throw Error('Temporary outage');
    };
    ui.c.showDeploymentProgress = async (id) => progress.push(id);
    ui.c.showJobDetails(job.id, true);
    await verify.onclick();
    await verify.onclick();
    assert.equal(writes.length, 1);
    assert.ok(
      ui.calls.some(
        (message) =>
          typeof message === 'string' &&
          /verified and linked.*refresh the workspace.*Temporary outage/.test(message),
      ),
    );
    assert.deepEqual(progress, guided ? ['deployment'] : []);
  });

test('platform work details escape settings text and keep elapsed time and installation approval visible', () => {
  const job = {
    id: 'platform-work:configuration',
    kind: 'platform-work',
    status: 'running',
    application: 'Saving platform changes',
    activityId: 'configuration-changes',
    scheduled: false,
    detail: 'FLYTIMP is saving a change to <settings>.',
    startedAt: '2026-10-08T11:59:15Z',
  };
  const ui = setup([job]);
  ui.c.showJobDetails(job.id);
  const html = ui.html();
  assert.match(html, /Saving platform changes/);
  assert.match(html, /&lt;settings>/);
  assert.match(html, /45s elapsed/);
  assert.match(html, /Review installation becomes available/);
  assert.doesNotMatch(html, /own schedule|<settings>/);
});

test('queued and running delivery deferrals show the reason and next time without failure details', () => {
  for (const [status, flag] of [
    ['queued', { waitReason: 'deliveryDeferred' }],
    ['running', { deliveryDeferred: true }],
  ]) {
    const job = {
      ...jobDto0452('deferred-delivery', status),
      ...flag,
      code: 'DELIVERY_DEFERRED',
      details: { phase: 'write' },
      notBefore: '2026-10-08T12:01:00Z',
      [status === 'queued' ? 'message' : 'error']:
        'Automatic updates are on hold while this deployment workflow is open.',
    };
    const ui = setup([job]);
    ui.c.showJobDetails(job.id);
    assert.equal(ui.c.jobStatusLabel(job), 'Waiting');
    assert.match(ui.html(), /Automatic updates are on hold while this deployment workflow is open/);
    assert.match(ui.html(), /Next try/);
    assert.doesNotMatch(ui.html(), /Failure details|Failure code|Waiting for the packaging worker/);
    assert.doesNotMatch(ui.c.jobRowsMarkup(), /class="error-text"/);
  }
});

test('a terminal guided upload offers dismissal instead of retry or navigation to the closed workflow', () => {
  for (const status of ['cancelled', 'completed']) {
    const job = {
      ...jobDto0452('stopped-upload', 'failed', 'publish'),
      error: 'Deployment is no longer active.',
      uploadAttempted: false,
      retryWorkflow: 'deployment workflow',
      deploymentWorkflow: { status, stoppedError: 'The reviewed settings changed.' },
      laterDelivery: { application: 'Example <app>', version: '2.0' },
      payload: { recipeId: 'recipe', guidedId: 'flow', buildId: 'build', updatesOnly: true },
    };
    const ui = setup([job]);
    ui.c.showJobDetails(job.id);
    assert.match(ui.html(), new RegExp(`workflow was ${status}`, 'i'));
    assert.match(ui.html(), /Nothing was uploaded by this job/i);
    assert.match(
      ui.html(),
      /The deployment ended because FLYTIMP reported “The reviewed settings changed/,
    );
    assert.match(ui.html(), /Example &lt;app> 2\.0 was delivered afterwards/);
    assert.match(
      ui.html(),
      /<button[^>]+(?:id="job-dismiss"[^>]+class="primary"|class="primary"[^>]+id="job-dismiss")/,
    );
    // As the completing action it follows Done instead of sitting with the secondary actions.
    assert.match(
      ui.html(),
      /id="job-done">Done<\/button><button type="button" id="job-dismiss" class="primary">Dismiss failed job<\/button><\/div>/,
    );
    assert.doesNotMatch(ui.html(), /Retry upload|Back to deployment|id="job-retry"/);
  }
});

test('open workflows direct failed jobs to their own checkpoint instead of direct retry', () => {
  for (const [workflow, payload] of [
    ['deployment workflow', { guidedId: 'flow' }],
    ['Application sets', { mspBulkTargetId: 'target' }],
  ]) {
    for (const kind of ['publish', 'assign']) {
      const job = {
        ...jobDto0452('held', 'failed', kind),
        retryWorkflow: workflow,
        deploymentWorkflow:
          workflow === 'deployment workflow' ? { status: 'attention' } : undefined,
        uploadAttempted: false,
        payload: { ...payload, recipeId: 'recipe', buildId: 'build' },
      };
      const ui = setup([job]);
      ui.c.showJobDetails(job.id);
      assert.match(
        ui.html(),
        workflow === 'deployment workflow' ? /Back to deployment/ : /Application sets/,
      );
      assert.doesNotMatch(ui.html(), /Retry upload|Retry inheritance|id="job-retry"/);
    }
  }
});

test('failed context discovery keeps its recovery and dismisses only the selected job', async () => {
  const failed = {
    ...jobDto0452(1, 'failed', 'discover'),
    id: 'context-failed',
    code: 'NO_COMPATIBLE_VARIANT',
    payload: { recipeId: 'recipe', guidedId: 'workflow' },
    updatedAt: '2026-09-30T10:00:00Z',
  };
  const requests = [],
    ui = setup([failed], 'operator', async (...args) => {
      requests.push(args);
      if (args[0] === '/tenants/lab/jobs/dismiss')
        return {
          dismissed: 1,
          alreadyDismissed: 0,
          jobs: [
            {
              id: failed.id,
              updatedAt: '2026-10-08T12:00:01Z',
              dismissedAt: '2026-10-08T12:00:01Z',
            },
          ],
        };
      return failed;
    });
  ui.c.state.recipe = [{ id: 'recipe', source: 'winget' }];
  ui.c.state.build = [{ id: failed.id }];
  await ui.c.showJobDetails(failed.id);
  assert.ok(ui.html().includes(ui.c.jobRecoveryMarkup(failed)));
  assert.match(ui.html(), /Inspect variants/);
  assert.match(ui.html(), /id="job-dismiss">Dismiss failed job<\/button>/);
  assert.match(ui.html(), /id="job-done">Done<\/button><\/div>$/);
  assert.doesNotMatch(ui.html(), /id="job-(?:workflow|package|deployments|reporting)"/);
  await ui.nodes['#job-dismiss'].onclick();
  assert.equal(requests.length, 1);
  assert.match(ui.html(), /Acknowledge failed job\?/);
  await ui.nodes['#clear-jobs-confirm'].onclick({
    currentTarget: ui.nodes['#clear-jobs-confirm'],
  });
  assert.equal(requests[1][0], '/tenants/lab/jobs/dismiss');
  assert.equal(requests[1][1], 'POST');
  assert.equal(requests[1][2].jobs.length, 1);
  assert.equal(requests[1][2].jobs[0].id, failed.id);
  assert.equal(requests[1][2].jobs[0].expectedUpdatedAt, failed.updatedAt);
  assert.ok(ui.calls.includes('1 failed job acknowledged.'));
});

test('dismissed context failures can be restored through the existing endpoint', async () => {
  const failed = {
    ...jobDto0452(1, 'interrupted', 'discover'),
    id: 'context-dismissed',
    code: 'INSTALL_CONTEXT_CONTRADICTION',
    dismissedAt: '2026-09-30T10:00:00Z',
    updatedAt: '2026-09-30T10:00:01Z',
  };
  const requests = [],
    ui = setup([failed], 'admin', async (...args) => {
      requests.push(args);
      return args[1] === 'POST'
        ? { restored: true, job: { id: failed.id, updatedAt: '2026-10-08T12:00:01Z' } }
        : failed;
    });
  await ui.c.showJobDetails(failed.id);
  assert.match(ui.html(), /id="job-dismiss">Restore to jobs<\/button>/);
  await ui.nodes['#job-dismiss'].onclick();
  assert.equal(requests[1][0], '/tenants/lab/jobs/context-dismissed/restore');
  assert.equal(requests[1][1], 'POST');
  assert.equal(requests[1][2].expectedUpdatedAt, failed.updatedAt);
  assert.ok(ui.calls.includes('Job restored to the jobs list.'));
});

test('discovery source issues can be reviewed using durable ownership and an existing issue', async () => {
  for (const evidence of [
    { sourceIssueId: 'lab:recipe', sourceIssueExists: true },
    { sourceIssueFingerprint: 'fingerprint', sourceIssueExists: true },
  ]) {
    const failed = { ...jobDto0452(1, 'failed', 'discover'), ...evidence },
      ui = setup([failed], 'operator', async () => failed);
    await ui.c.showJobDetails(failed.id);
    assert.match(ui.html(), /id="job-source-issue">Review source issue<\/button>/);
    await ui.nodes['#job-source-issue'].onclick();
    assert.deepEqual(ui.calls, [{ sourceIssue: 'recipe' }]);
    ui.c.tenantId = 'other';
    await ui.nodes['#job-source-issue'].onclick();
    assert.equal(ui.calls.length, 1);
  }
});

test('owned discovery jobs open the current source issue and omit review after it clears', async () => {
  const failed = {
      ...jobDto0452(1, 'failed', 'discover'),
      code: 'NO_COMPATIBLE_VARIANT',
      sourceIssueFingerprint: 'fingerprint',
      sourceIssueExists: true,
    },
    ui = setup([failed], 'operator', async () => failed);
  ui.c.state.recipe = [{ id: 'recipe', source: 'winget', name: 'Fixture app' }];
  ui.c.modalCheckpoint = () => () => true;
  ui.nodes['#source-issue-check'] = {};
  ui.nodes['#source-issue-dismiss'] = {};
  ui.nodes['#source-issue-done'] = {};
  ui.nodes['#source-issue-profile'] = {};
  runInNewContext(readFileSync(new URL('../public/home-ui.js', import.meta.url), 'utf8'), ui.c);
  let issue = {
    code: failed.code,
    title: 'Choose an installer',
    summary: 'The last check could not select an installer.',
    message: 'Choose a compatible installer',
    details: { alternatives: [{ key: 'exe', type: 'exe', scope: 'machine' }] },
  };
  ui.c.scoped = async (path) => {
    assert.equal(path, '/recipes/recipe/source-issue');
    return issue;
  };
  await ui.c.showJobDetails(failed.id);
  assert.doesNotMatch(ui.html(), /data-family-key/);
  await ui.nodes['#job-source-issue'].onclick();
  assert.match(ui.html(), /Fixture app: choose an installer/);
  assert.match(ui.html(), /All users.*Use this installer/);
  issue = null;
  failed.sourceIssueExists = false;
  await ui.c.showJobDetails(failed.id);
  assert.equal(ui.nodes['#job-source-issue'], undefined);
});

test('viewers see context recovery evidence without dismissal, restore or switching actions', async () => {
  for (const dismissedAt of [undefined, '2026-09-30T10:00:00Z']) {
    const failed = {
      ...jobDto0452(1, 'failed', 'discover'),
      code: 'NO_COMPATIBLE_VARIANT',
      sourceIssueId: 'lab:recipe',
      dismissedAt,
      details: { alternatives: [{ key: 'exe', type: 'exe', scope: 'machine' }] },
    };
    const ui = setup([failed], 'viewer', async () => failed);
    ui.c.state.recipe = [{ id: 'recipe', source: 'winget' }];
    await ui.c.showJobDetails(failed.id);
    assert.match(ui.html(), /class="context-error"/);
    assert.doesNotMatch(ui.html(), /job-dismiss|job-source-issue|data-family-key|context-recovery/);
    assert.equal(ui.nodes['#job-dismiss'], undefined);
    assert.equal(ui.nodes['#job-source-issue'], undefined);
  }
});

test('ordinary failures keep their existing recovery and footer actions', () => {
  const failed = jobDto0452(1, 'failed');
  const ui = setup([failed]);
  ui.c.state.build = [{ id: failed.id }];
  ui.c.showJobDetails(failed.id);
  assert.match(ui.html(), /Check source & retry/);
  assert.match(
    ui.html(),
    /<div class="dialog-footer"><div class="footer-secondary" id="job-other-actions"><button type="button" id="job-package">View package<\/button><button type="button" id="job-dismiss">Dismiss failed job<\/button><\/div><button type="button" id="job-done">Done<\/button><\/div>$/,
  );
  assert.equal(ui.nodes['#job-source-issue'], undefined);
});

test('source issue review is limited to failed discovery jobs with a profile reference', async () => {
  for (const extra of [
    { kind: 'build' },
    { status: 'succeeded' },
    { status: 'recovered' },
    { payload: {} },
  ]) {
    const failed = {
        ...jobDto0452(1, 'failed', 'discover'),
        code: 'NO_COMPATIBLE_VARIANT',
        sourceIssueFingerprint: 'fingerprint',
        ...extra,
      },
      ui = setup([failed], 'admin', async () => failed);
    await ui.c.showJobDetails(failed.id);
    assert.doesNotMatch(ui.html(), /job-source-issue/);
  }
});

test('failed replacement details survive worker persistence and render once in the full job view', async (t) => {
  const f = await packageRevisionFixture({ now: () => Date.parse('2026-10-08T12:00:00Z') });
  t.after(() => f.store.close());
  const queued = await f.queue();
  f.app.installExperience.runAsAccount = 'user';
  await f.worker.run(queued);
  const failed = f.store.get('job', queued.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'INSTALL_CONTEXT_MISMATCH');
  assert.deepEqual(failed.details, { expected: 'system', live: 'user' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.graph.writes.length, 0);
  const { details, ...summary } = failed,
    ui = setup([summary], 'admin', async () => failed);
  ui.c.state.recipe = [f.recipe];
  await ui.c.showJobDetails(failed.id);
  assert.match(ui.html(), /<dt>Expected context<\/dt><dd>system<\/dd>/);
  assert.match(ui.html(), /<dt>Live context<\/dt><dd>user<\/dd>/);
  assert.match(ui.html(), /Job message/);
  assert.doesNotMatch(ui.html(), /job-outcome-lead/);
  assert.equal(
    ui.html().split('The live app does not confirm the expected installation context.').length - 1,
    1,
  );
});
test('filters all jobs before paging and sorts newest first', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({
    ...jobDto0452(i, i === 2 ? 'failed' : 'succeeded'),
    createdAt: new Date(i * 60000).toISOString(),
  }));
  const { c } = setup(rows);
  assert.deepEqual(
    Array.from(c.jobsMatching(rows, { query: '', status: 'attention' }), (j) => j.id),
    [2],
  );
  assert.equal(c.jobsMatching(rows, { query: '', status: 'all' })[0].id, 59);
  c.jobHistoryMarkup();
  assert.equal((c.jobRowsMarkup().match(/data-job-detail=/g) || []).length, 50);
  assert.match(c.jobRowsMarkup(), /Show 50 more/);
  c.setView({ tenant: 'lab', query: '', status: 'all', limit: 100 });
  assert.equal((c.jobRowsMarkup().match(/data-job-detail=/g) || []).length, 60);
  c.setView({ tenant: 'lab', query: 'not found', status: 'all', limit: 50 });
  assert.match(c.jobRowsMarkup(), /No matching jobs/);
  c.tenantId = 'other';
  assert.match(c.jobHistoryMarkup(), /Showing 50 of 60/);
});
test('completed assignment and upload outcomes do not imply device installation success', () => {
  const { c } = setup();
  assert.equal(c.jobOutcome(jobDto0452(1, 'succeeded', 'assign')), 'Assignments saved to Intune.');
  assert.equal(c.jobOutcome(jobDto0452(1, 'succeeded', 'publish')), 'App uploaded to Intune.');
  assert.match(c.jobOutcome(jobDto0452(1, 'queued')), /Waiting/);
  assert.match(c.jobOutcome(jobDto0452(1, 'running')), /Creating/);
});

test('job sort choices retain filtering and order timestamps or status explicitly', () => {
  const rows = [jobDto0452(3, 'failed'), jobDto0452(1, 'succeeded'), jobDto0452(2, 'failed')],
    { c } = setup(rows);
  assert.deepEqual(
    Array.from(c.jobsMatching(rows, { query: '', status: 'all', sort: 'oldest' }), (j) => j.id),
    [1, 2, 3],
  );
  assert.deepEqual(
    Array.from(
      c.jobsMatching(rows, { query: '', status: 'attention', sort: 'oldest' }),
      (j) => j.id,
    ),
    [2, 3],
  );
  assert.deepEqual(
    Array.from(c.jobsMatching(rows, { query: '', status: 'all', sort: 'status' }), (j) => j.id),
    [1, 3, 2],
  );
});

test('verified unchanged releases and recovered duplicate alerts say already up to date', () => {
  const { c } = setup();
  for (const kind of ['discover', 'build', 'publish'])
    assert.match(
      c.jobOutcome({
        ...jobDto0452(1, 'succeeded', kind),
        result: { alreadyUpToDate: true, version: '34.0.3' },
      }),
      /^Already up to date · 34\.0\.3\./,
    );
  assert.match(
    c.jobOutcome({
      ...jobDto0452(1, 'recovered', 'publish'),
      recoveryReason: 'alreadyUpToDate',
      result: { version: '34.0.3' },
    }),
    /Existing Intune publication verified/,
  );
});

test('incomplete EXE recipes direct operators to editing instead of an ineffective source retry', () => {
  const failed = {
    ...jobDto0452(1, 'failed'),
    error:
      'EXE recipe is incomplete: configure silent install arguments, an uninstall executable or registry key.',
  };
  const { c } = setup([failed]);
  c.state.recipe = [{ id: 'recipe' }];
  assert.match(c.jobOutcome(failed), /Complete the application recipe/);
  assert.match(c.jobRecoveryMarkup(failed), /Edit recipe/);
  assert.doesNotMatch(c.jobRecoveryMarkup(failed), /id="job-retry"/);
  c.currentUser.role = 'viewer';
  assert.doesNotMatch(c.jobRecoveryMarkup(failed), /<button/);
  c.currentUser.role = 'admin';
  c.state.recipe = [];
  assert.doesNotMatch(c.jobRecoveryMarkup(failed), /<button/);
  assert.match(c.jobRecoveryMarkup({ ...failed, error: 'Download timed out' }), /id="job-retry"/);
});
for (const [cause, failure, build, expected] of [
  [
    'missing files (410)',
    {
      error:
        'Local files were removed. Build this application again before downloading or publishing.',
    },
    {},
    'Build again',
  ],
  ['deleted artifact flag', {}, { artifactsDeletedAt: '2026-10-08T10:00:00Z' }, 'Build again'],
  [
    'typed duplicate',
    { errorCode: 'DUPLICATE_PUBLICATION', error: 'A duplicate was detected.' },
    {},
    'Review deployments',
  ],
  [
    'legacy duplicate',
    {
      error:
        'This version already exists in Intune. Review Deployments before creating another publication.',
    },
    {},
    'Review deployments',
  ],
  [
    'incomplete recipe',
    { error: 'EXE recipe is incomplete: detection is required.' },
    {},
    'Edit recipe',
  ],
  [
    'unsupported update purpose',
    { payload: { updatesOnly: true } },
    { updatesSupported: false },
    'Edit recipe',
  ],
  [
    'patch purpose',
    {
      error:
        'A patch updates devices that already have the application, so it can only be published as an update-only app.',
    },
    {},
    'Review upload purpose',
  ],
  ['installation context', { errorCode: 'USER_INSTALLATIONS_DISABLED' }, {}, 'Open policy'],
  ['campaign', { payload: { campaignId: 'campaign' } }, {}, 'Open campaign'],
  [
    'claimed validation override',
    { payload: { overrideId: 'used-override', updatesOnly: true } },
    {},
    'Review validation override',
  ],
  ['transient failure', { error: 'Graph did not respond.' }, {}, 'Retry upload'],
]) {
  test(`an upload that did not start routes ${cause} to ${expected}`, () => {
    const { c } = setup();
    const saved = jobDto0452('upload', 'failed', 'publish');
    const job = {
      ...saved,
      ...failure,
      uploadAttempted: false,
      payload: { ...saved.payload, buildId: 'build', ...failure.payload },
    };
    c.state.build = [{ id: 'build', ...build }];
    c.state.recipe = [{ id: job.payload.recipeId }];
    const recovery = c.jobUploadState(job);
    assert.equal(recovery.action, expected);
    assert.equal(typeof recovery.handler, 'function');
    assert.match(c.jobRecoveryMarkup(job), new RegExp(expected));
  });
}

test('the 410 action opens a rebuild review and never posts another upload', async () => {
  const saved = jobDto0452('upload', 'failed', 'publish');
  const job = {
    ...saved,
    uploadAttempted: false,
    error:
      'Local files were removed. Build this application again before downloading or publishing.',
    payload: { ...saved.payload, buildId: 'build', updatesOnly: false },
  };
  const requests = [];
  const { c, calls } = setup([job], 'operator', async (...args) => {
    requests.push(args);
    return job;
  });
  c.showRebuildForm = (id) => calls.push(['rebuild', id]);
  await c.openUploadRecovery(job.id);
  assert.deepEqual(calls, [['rebuild', job.payload.recipeId]]);
  assert.equal(requests.length, 1);
  assert.match(requests[0][0], /jobs\/upload$/);
});

test('a previously claimed override opens a fresh review for the same purpose', async () => {
  const saved = jobDto0452('upload', 'failed', 'publish');
  const job = {
    ...saved,
    uploadAttempted: false,
    payload: { ...saved.payload, buildId: 'build', updatesOnly: true, overrideId: 'used-override' },
  };
  const requests = [];
  const { c, calls } = setup([job], 'operator', async (...args) => {
    requests.push(args);
    return job;
  });
  c.showPublishForm = (id, request, options) => calls.push({ id, request, ...options });
  await c.openUploadRecovery(job.id);
  assert.deepEqual(calls, [
    { id: 'build', request: undefined, updatesOnly: true, reviewOverride: true },
  ]);
  assert.equal(requests.length, 1);
});

test('upload recovery distinguishes pre-upload failure from an uncertain upload; viewers cannot retry', () => {
  const { c } = setup();
  const failed = { ...jobDto0452(1, 'failed', 'publish'), uploadAttempted: false };
  failed.payload.buildId = 'package';
  assert.ok(!c.jobRecoveryMarkup(failed).includes('<form'));
  assert.match(c.jobRecoveryMarkup({ ...failed, uploadAttempted: true }), /Verify existing upload/);
  assert.match(c.jobRecoveryMarkup(failed), /id="job-retry-upload"[^>]*>Retry upload/);
  assert.equal(c.jobOutcome(failed), 'Upload didn’t start.');
  assert.match(
    c.jobRecoveryMarkup({ ...failed, uploadAttempted: true }),
    /id="job-find-upload"[^>]*>Verify now/,
  );
  const automatic = { ...failed, payload: { recipeId: 'recipe', automatic: true } };
  assert.match(c.jobRecoveryMarkup(automatic), /id="job-retry"[^>]*>Retry upload/);
  assert.doesNotMatch(
    c.jobRecoveryMarkup({
      ...automatic,
      payload: { ...automatic.payload, campaignId: 'campaign' },
    }),
    /job-retry/,
  );
  c.currentUser.role = 'viewer';
  assert.ok(!c.jobRecoveryMarkup({ ...failed, uploadAttempted: true }).includes('<form'));
  assert.ok(!c.jobRecoveryMarkup(jobDto0452(2, 'failed')).includes('<button'));
  assert.ok(!c.jobRecoveryMarkup(automatic).includes('<button'));
});
test('metadata and errors are escaped in rows and recovery details', () => {
  const bad = {
    ...jobDto0452(1, 'failed'),
    error: '<img src=x onerror=alert(1)>',
    id: '\" onclick=alert(1)',
  };
  const { c, html } = setup([bad]);
  c.jobHistoryMarkup();
  assert.ok(!c.jobRowsMarkup().includes('<img'));
  assert.match(c.jobRowsMarkup(), /&quot;/);
  c.showJobDetails(bad.id);
  assert.match(html(), /&lt;img/);
  assert.ok(!html().includes('<Example>'));
});
test('retry prevents duplicate requests and preserves the dialog after a rejection', async () => {
  let reject;
  const requests = [];
  const t = setup([jobDto0452(1, 'failed')], 'admin', (...args) => {
    requests.push(args);
    return new Promise((_, r) => (reject = r));
  });
  t.c.showJobDetails(1);
  const pending = t.retry.onclick();
  await t.retry.onclick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], '/tenants/lab/jobs/1/retry');
  assert.equal(t.retry.disabled, true);
  reject(Error('Source unavailable'));
  await pending;
  assert.equal(t.heading.isConnected, true);
  assert.equal(t.error.textContent, 'Source unavailable');
  assert.equal(t.error.focused, true);
  assert.equal(t.retry.disabled, false);
});
test('a legacy failed upload can open the retention plan named by its retry refusal', async () => {
  const job = { ...jobDto0452(1, 'failed', 'publish'), uploadAttempted: false };
  job.payload.automatic = true;
  const t = setup([job], 'operator', async () => {
    throw Object.assign(Error('The cleanup plan is paused.'), {
      code: 'RETENTION_PLAN_PROTECTED',
      details: { planId: 'blocking-plan' },
    });
  });
  const buttons = [];
  t.c.document.createElement = () => ({});
  t.nodes['#job-other-actions'].append = (button) => buttons.push(button);
  t.c.openRetentionPlan = (...args) => t.calls.push(args);
  t.c.showJobDetails(1);
  assert.equal(buttons.length, 0);
  await t.retry.onclick();
  await t.retry.onclick();
  assert.equal(t.error.textContent, 'The cleanup plan is paused.');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, 'View retention plan');
  buttons[0].onclick();
  assert.deepEqual(t.calls, [['blocking-plan', 'lab']]);
});
test('a late recovery reports the queued job and leaves a replacement dialog alone', async () => {
  let resolve;
  const t = setup([jobDto0452(1, 'failed')], 'admin', () => new Promise((r) => (resolve = r)));
  t.c.showJobDetails(1);
  const pending = t.retry.onclick();
  t.heading.isConnected = false;
  resolve({});
  await pending;
  assert.deepEqual(t.calls, [
    'Source check queued. The package is rebuilt after discovery succeeds.',
  ]);
});
test('an open failed upload refreshes its recovery state without requiring a status change', async () => {
  const failed = { ...jobDto0452(1, 'failed', 'publish'), uploadAttempted: true };
  const requests = [];
  const t = setup([failed], 'admin', async (path) => {
    requests.push(path);
    return { ...failed, uploadAttempted: false };
  });
  t.c.showJobDetails(1);
  assert.match(t.html(), /Upload needs verification/);
  await t.timers.shift()();
  assert.deepEqual(requests, ['/tenants/lab/jobs/1']);
  assert.match(t.html(), /Upload didn’t start/);
  assert.doesNotMatch(t.html(), /Verify existing upload/);
});
test('job polling ignores timestamp-only changes and responses for another customer', async () => {
  const running = jobDto0452(1, 'running', 'publish');
  let resolve;
  const t = setup([running], 'admin', () => new Promise((r) => (resolve = r)));
  t.c.showJobDetails(1);
  let draws = 0;
  const modal = t.c.modal;
  t.c.modal = (h) => {
    draws++;
    modal(h);
  };
  const first = t.timers.shift()();
  resolve({ ...running, updatedAt: 'later' });
  await first;
  assert.equal(draws, 0);
  const second = t.timers.shift()();
  t.c.tenantId = 'other';
  resolve({ ...running, uploadAttempted: false });
  await second;
  assert.equal(draws, 0);
});

for (const action of ['dismiss', 'clear', 'restore'])
  test(`${action} patches visible jobs and concurrency timestamps before attention returns, without reloading state`, async () => {
    const stamp = '2026-10-08T12:00:01Z',
      selected = {
        ...jobDto0452('selected', 'failed'),
        updatedAt: '2026-10-08T12:00:00Z',
        ...(action === 'restore'
          ? { dismissedAt: '2026-10-08T11:00:00Z', dismissedBy: 'old' }
          : {}),
      },
      other = { ...jobDto0452('other', 'interrupted'), updatedAt: selected.updatedAt },
      requests = [],
      ui = setup([selected, other], 'admin', async (path, method, body) => {
        requests.push({ path, method, body });
        if (path.endsWith('/attention')) return new Promise(() => {});
        if (path.endsWith('/restore'))
          return {
            restored: true,
            job: {
              id: selected.id,
              updatedAt: stamp,
              needsAttention: true,
              sourceIssueExists: false,
            },
          };
        return {
          dismissed: body.jobs.length,
          alreadyDismissed: 0,
          jobs: body.jobs.map(({ id }) => ({
            id,
            updatedAt: stamp,
            dismissedAt: stamp,
            dismissedBy: 'operator',
            needsAttention: false,
            sourceIssueExists: false,
          })),
        };
      });
    ui.c.refresh = () => {
      throw Error('Workspace refresh is forbidden');
    };
    ui.c.refreshAttention = () => ui.c.api('/tenants/lab/attention');
    let rendered;
    ui.c.render = () => {
      rendered = ui.c.state.job.map((j) => ({ ...j }));
    };
    if (action === 'restore') await ui.c.restoreDismissedJob(selected);
    else {
      await ui.c.clearFailedJobs(action === 'dismiss' ? selected.id : undefined);
      assert.equal(requests.length, 0, 'confirmation opens without a request');
      await ui.nodes['#clear-jobs-confirm'].onclick({
        currentTarget: ui.nodes['#clear-jobs-confirm'],
      });
    }
    assert.deepEqual(
      requests.map((r) => r.path),
      [
        action === 'restore' ? '/tenants/lab/jobs/selected/restore' : '/tenants/lab/jobs/dismiss',
        '/tenants/lab/attention',
      ],
    );
    assert.equal(rendered[0].updatedAt, stamp);
    assert.equal(rendered[0].dismissedAt, action === 'restore' ? undefined : stamp);
    assert.equal(rendered[0].dismissedBy, action === 'restore' ? undefined : 'operator');
    assert.equal(rendered[0].status, 'failed');
    assert.deepEqual(rendered[0].payload, selected.payload);
    assert.equal(rendered[1].updatedAt, action === 'clear' ? stamp : other.updatedAt);
    assert.ok(ui.calls.some((c) => /acknowledged|restored/.test(c)));
    if (action !== 'clear') {
      const changed = ui.c.state.job[0];
      if (action === 'restore') {
        await ui.c.clearFailedJobs(changed.id);
        await ui.nodes['#clear-jobs-confirm'].onclick({
          currentTarget: ui.nodes['#clear-jobs-confirm'],
        });
      } else await ui.c.restoreDismissedJob(changed);
      const next = requests[2];
      assert.equal(
        action === 'restore' ? next.body.jobs[0].expectedUpdatedAt : next.body.expectedUpdatedAt,
        stamp,
      );
    }
  });

test('clear keeps its confirmation and re-enables the button after a stale-job rejection', async () => {
  let reject;
  const ui = setup([jobDto0452(1, 'failed')], 'admin', () => new Promise((_, r) => (reject = r)));
  await ui.c.clearFailedJobs();
  const button = ui.nodes['#clear-jobs-confirm'];
  const pending = button.onclick({ currentTarget: button });
  assert.equal(button.disabled, true);
  reject(Error('A selected job changed'));
  await pending;
  assert.equal(button.disabled, false);
  assert.equal(ui.nodes['#clear-jobs-error'].textContent, 'A selected job changed');
  assert.equal(ui.c.state.job[0].dismissedAt, undefined);
  assert.deepEqual(ui.calls, []);
});

test('restore disables duplicate submission and restores its button after rejection', async () => {
  const row = { ...jobDto0452('dismissed', 'failed'), dismissedAt: '2026-10-08T11:00:00Z' };
  let reject;
  const requests = [],
    ui = setup([row], 'admin', (path) => {
      requests.push(path);
      return new Promise((_, r) => (reject = r));
    }),
    button = {};
  const pending = ui.c.restoreDismissedJob(row, button);
  assert.equal(button.disabled, true);
  await ui.c.restoreDismissedJob(row, button);
  assert.deepEqual(requests, ['/tenants/lab/jobs/dismissed/restore']);
  reject(Error('Job changed'));
  await assert.rejects(pending, /Job changed/);
  assert.equal(button.disabled, false);
  assert.equal(ui.c.state.job[0], row);
  assert.deepEqual(ui.calls, []);
});

for (const action of ['dismiss', 'restore'])
  test(`an idempotent ${action} reconciles another operator's visibility and saved timestamp`, async () => {
    const row = {
        ...jobDto0452('selected', 'failed'),
        updatedAt: '2026-10-08T11:00:00Z',
        ...(action === 'restore'
          ? { dismissedAt: '2026-10-08T11:00:00Z', dismissedBy: 'old' }
          : {}),
      },
      saved = {
        id: row.id,
        updatedAt: '2026-10-08T12:00:00Z',
        dismissedAt: '2026-10-08T12:00:00Z',
        dismissedBy: 'other-operator',
      },
      ui = setup([row], 'admin', async () =>
        action === 'restore'
          ? {
              restored: false,
              job: {
                id: row.id,
                updatedAt: saved.updatedAt,
                needsAttention: true,
                sourceIssueExists: false,
              },
            }
          : { dismissed: 0, alreadyDismissed: 1, jobs: [], alreadyDismissedJobs: [saved] },
      );
    if (action === 'restore') await ui.c.restoreDismissedJob(row);
    else {
      await ui.c.clearFailedJobs(row.id);
      await ui.nodes['#clear-jobs-confirm'].onclick({
        currentTarget: ui.nodes['#clear-jobs-confirm'],
      });
    }
    const patched = ui.c.state.job[0];
    assert.equal(patched.updatedAt, saved.updatedAt);
    assert.equal(patched.dismissedAt, action === 'restore' ? undefined : saved.dismissedAt);
    assert.equal(patched.dismissedBy, action === 'restore' ? undefined : 'other-operator');
  });

test('a no-op restore uses the healed server outcome instead of stamping an old failure with its revision', async () => {
  const old = {
      ...jobDto0452('healed', 'failed'),
      dismissedAt: '2026-10-08T11:00:00Z',
      updatedAt: '2026-10-08T11:00:00Z',
    },
    healed = {
      ...jobDto0452('healed', 'succeeded'),
      updatedAt: '2026-10-08T12:00:00Z',
      result: { inherited: true },
    },
    ui = setup([old], 'admin', async () => ({
      restored: false,
      job: {
        id: healed.id,
        updatedAt: healed.updatedAt,
        needsAttention: false,
        sourceIssueExists: false,
      },
      currentJob: healed,
    }));
  await ui.c.restoreDismissedJob(old);
  assert.equal(ui.c.state.job[0].status, 'succeeded');
  assert.equal(ui.c.state.job[0].needsAttention, false);
  assert.equal(ui.c.state.job[0].dismissedAt, undefined);
  assert.deepEqual(ui.c.state.job[0].result, healed.result);
  assert.equal(ui.c.state.job[0].updatedAt, healed.updatedAt);
});

for (const action of ['dismiss', 'restore'])
  test(`a late ${action} response cannot patch another customer`, async () => {
    let resolve;
    const row = {
        ...jobDto0452('selected', 'failed'),
        dismissedAt: action === 'restore' ? 'earlier' : undefined,
      },
      ui = setup([row], 'admin', () => new Promise((r) => (resolve = r)));
    let pending;
    if (action === 'restore') pending = ui.c.restoreDismissedJob(row);
    else {
      await ui.c.clearFailedJobs(row.id);
      pending = ui.nodes['#clear-jobs-confirm'].onclick({
        currentTarget: ui.nodes['#clear-jobs-confirm'],
      });
    }
    ui.c.tenantId = 'other';
    resolve(
      action === 'restore'
        ? { restored: true, job: { id: row.id, updatedAt: 'later' } }
        : { dismissed: 1, jobs: [{ id: row.id, updatedAt: 'later', dismissedAt: 'later' }] },
    );
    await pending;
    assert.equal(ui.c.state.job[0], row);
    assert.deepEqual(ui.calls, []);
  });

test('waiting inheritance has plain-language details, saved observations and only progress classification', async () => {
  const waiting = {
    ...jobDto0452(1, 'queued', 'assign'),
    payload: {
      recipeId: 'recipe',
      inheritance: true,
    },
    verification: {
      state: 'waiting',
      checkedAt: '2026-10-08T12:01:00Z',
      attempts: 13,
      deadline: '2026-10-08T13:30:00Z',
      expectedCount: 1,
      observedCount: 0,
      observed: [],
    },
  };
  const t = setup([waiting], 'operator', async () => waiting);
  assert.equal(t.c.jobStatusLabel(waiting), 'Waiting for Intune to confirm');
  assert.equal(t.c.jobsMatching([waiting], { query: '', status: 'attention' }).length, 0);
  assert.equal(t.c.jobsMatching([waiting], { query: '', status: 'progress' }).length, 1);
  await t.c.showJobDetails(waiting.id);
  assert.match(t.html(), /Intune accepted the assignments but has not reported them yet/);
  assert.match(t.html(), /FLYTIMP checks again automatically until 2026-10-08T13:30:00Z/);
  assert.match(t.html(), /Assignment plan/);
  assert.match(t.html(), /What Intune returned/);
  assert.match(t.html(), /No assignments found/);
  assert.doesNotMatch(t.html(), /id="job-retry"/);
});
test('deadline failure retains Retry inheritance and explains a differing redacted read-back', async () => {
  const failed = {
    ...jobDto0452(1, 'failed', 'assign'),
    code: 'INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT',
    payload: { recipeId: 'recipe', inheritance: {}, inheritancePlan: { assignments: [{}] } },
    verification: {
      state: 'expired',
      checkedAt: '2026-10-08T13:30:00Z',
      attempts: 20,
      deadline: '2026-10-08T13:30:00Z',
      expectedCount: 1,
      observedCount: 1,
      differences: ['settings.notifications', 'settings.<unsafe>'],
      observed: [
        {
          intent: 'available',
          targetType: 'microsoft.graph.groupAssignmentTarget',
          groupId: '<group>',
          filterType: 'exclude',
        },
      ],
    },
  };
  const t = setup([failed], 'operator', async () => failed);
  await t.c.showJobDetails(failed.id);
  assert.match(t.html(), /Retry inheritance/);
  assert.match(t.html(), /1 assignment\(s\) found that differ from the plan/);
  assert.match(t.html(), /Differs in: settings.notifications, settings.&lt;unsafe>/);
  assert.doesNotMatch(t.html(), /settings.<unsafe>/);
  assert.match(t.html(), /Available.*Group.*&lt;group>.*exclude/);
  const before = t.c.jobOutcomeRevision(failed);
  failed.verification.attempts++;
  assert.notEqual(t.c.jobOutcomeRevision(failed), before);
});

test('reading hidden job payload fields preserves an in-progress upload recovery form', async () => {
  const failed = { ...jobDto0452('upload', 'failed', 'publish'), uploadAttempted: true },
    t = setup([failed], 'admin', async () => ({
      ...failed,
      payload: { ...failed.payload, manifest: { applicationName: 'Example' } },
    }));
  t.c.showJobDetails(failed.id);
  let draws = 0;
  const modal = t.c.modal;
  t.c.modal = (html) => {
    draws++;
    t.reconcile.elements.appId.value = '';
    modal(html);
  };
  t.reconcile.elements.appId.value = 'operator-entered-id';
  await t.timers.shift()();
  assert.equal(draws, 0);
  assert.equal(t.reconcile.elements.appId.value, 'operator-entered-id');
});

test('a build completing in the open dialog reads its new package without a workspace reload', async () => {
  const running = jobDto0452('build-job', 'running'),
    completed = { ...running, status: 'succeeded', result: { buildId: 'new-package' } },
    packageRecord = { id: 'new-package', recipeId: 'recipe', release: { version: '1.0' } },
    requests = [];
  const t = setup([running], 'admin', async (path) => {
    requests.push(path);
    if (path === '/tenants/lab/jobs/build-job') return completed;
    if (path === '/tenants/lab/builds/new-package') return packageRecord;
    throw Error('Unexpected request: ' + path);
  });
  const buttons = [];
  t.c.document.createElement = () => ({});
  t.nodes['#job-done'].after = (button) => buttons.push(button);
  t.nodes['#job-package'] = {};
  t.c.showBuildDetails = (id) => t.calls.push(id);
  t.c.showPackageDelivery = (id) => t.calls.push('publish:' + id);
  t.c.perform = (fn) => fn();
  t.c.showJobDetails(running.id);
  assert.doesNotMatch(t.html(), /id="job-package"/);
  await t.timers.shift()();
  assert.deepEqual(requests, ['/tenants/lab/jobs/build-job', '/tenants/lab/builds/new-package']);
  assert.equal(t.timers.length, 0, 'terminal transition stops polling');
  assert.match(t.html(), /id="job-package"/);
  t.nodes['#job-package'].onclick();
  buttons.find((b) => b.textContent === 'Upload to Intune').onclick();
  assert.deepEqual(t.calls, ['new-package', 'publish:new-package']);
});

test('a closed dialog ignores a late package read triggered by a completed build', async () => {
  const running = jobDto0452('build-job', 'running');
  let resolve, readingBuild;
  const started = new Promise((r) => (readingBuild = r));
  const t = setup([running], 'admin', (path) => {
    if (path === '/tenants/lab/jobs/build-job')
      return Promise.resolve({
        ...running,
        status: 'succeeded',
        result: { buildId: 'new-package' },
      });
    readingBuild();
    return new Promise((r) => (resolve = r));
  });
  t.c.showJobDetails(running.id);
  const pending = t.timers.shift()();
  await started;
  t.c.closeModal();
  resolve({ id: 'new-package', recipeId: 'recipe' });
  await pending;
  assert.equal(t.c.state.build.length, 0);
  assert.equal(t.c.state.job[0], running);
});

for (const action of ['clear', 'restore'])
  for (const interruption of ['Escape', 'poll redraw'])
    test(`${action} applies success after ${interruption} without closing a replacement dialog`, async () => {
      let resolve;
      const row = {
          ...jobDto0452('selected', 'failed'),
          updatedAt: '2026-10-08T11:00:00Z',
          ...(action === 'restore' ? { dismissedAt: '2026-10-08T11:30:00Z' } : {}),
        },
        ui = setup([row], 'admin', () => new Promise((r) => (resolve = r)));
      let renders = 0,
        attention = 0;
      ui.c.render = () => renders++;
      ui.c.refreshAttention = () => attention++;
      let pending;
      if (action === 'restore') pending = ui.c.restoreDismissedJob(row, { disabled: false });
      else {
        await ui.c.clearFailedJobs();
        const button = ui.nodes['#clear-jobs-confirm'];
        pending = button.onclick({ currentTarget: button });
      }
      // A redraw detaches the old nodes. Escape leaves their content connected but closes the dialog.
      if (interruption === 'poll redraw') {
        ui.heading.isConnected = false;
        ui.nodes['#clear-jobs-error'].isConnected = false;
        ui.nodes['#modal-body h2'] = { isConnected: true };
      } else ui.nodes['#modal'].open = false;
      resolve(
        action === 'restore'
          ? {
              restored: true,
              job: {
                id: row.id,
                updatedAt: '2026-10-08T12:00:00Z',
                needsAttention: true,
                sourceIssueExists: false,
              },
            }
          : {
              dismissed: 1,
              alreadyDismissed: 0,
              jobs: [
                {
                  id: row.id,
                  updatedAt: '2026-10-08T12:00:00Z',
                  dismissedAt: '2026-10-08T12:00:00Z',
                  dismissedBy: 'operator',
                  needsAttention: false,
                  sourceIssueExists: false,
                },
              ],
            },
      );
      await pending;
      assert.equal(ui.c.state.job[0].updatedAt, '2026-10-08T12:00:00Z');
      assert.equal(Boolean(ui.c.state.job[0].dismissedAt), action === 'clear');
      assert.equal(renders, 1);
      assert.equal(attention, 1);
      assert.ok(ui.calls.some((call) => /acknowledged|restored/.test(call)));
      assert.ok(!ui.calls.includes('close'), 'the closed or replacement dialog is left alone');
    });

test('summary result and unchanged full result do not redraw job details on polling', async () => {
  const summary = { ...jobDto0452('result', 'succeeded', 'discover'), result: { version: '1.2' } },
    full = {
      ...summary,
      result: {
        ...summary.result,
        sourceManifest: [{ name: 'installer', metadata: { size: 12345 } }],
        checkedUrl: 'https://example.test/installer',
      },
    },
    ui = setup([summary], 'admin', async () => full);
  let draws = 0;
  const modal = ui.c.modal;
  ui.c.modal = (markup, options) => {
    draws++;
    modal(markup, options);
  };
  ui.c.showJobDetails(summary.id);
  await ui.timers.shift()();
  assert.equal(ui.timers.length, 0);
  assert.equal(draws, 1);
  assert.match(ui.html(), /Source checked.*1\.2/);
});

test('terminal detail reads retry after a pending action and a transient read failure', async () => {
  const summary = jobDto0452('terminal', 'failed', 'discover');
  const full = {
    ...summary,
    resolution: { jobId: 'newer-build', version: '2.0', finishedAt: '2026-10-08T12:00:00Z' },
  };
  let rejectAction;
  let detailReads = 0;
  const ui = setup([summary], 'operator', async (_path, method) => {
    if (method === 'POST') return new Promise((_, reject) => (rejectAction = reject));
    if (++detailReads === 1) throw Error('Connection reset');
    return full;
  });
  ui.c.showJobDetails(summary.id);
  const action = ui.retry.onclick();
  try {
    await ui.timers.shift()();
    assert.equal(detailReads, 0, 'poll skips an in-flight action');
    assert.equal(ui.timers.length, 1, 'the skipped read is rescheduled');
  } finally {
    rejectAction(Error('Retry was rejected'));
    await action;
  }
  await ui.timers.shift()();
  assert.equal(detailReads, 1);
  assert.equal(ui.timers.length, 1, 'a failed read is rescheduled');
  await ui.timers.shift()();
  assert.equal(detailReads, 2);
  assert.match(ui.html(), /Resolved: a later build of version 2.0 succeeded/);
  assert.equal(ui.timers.length, 0, 'completed terminal detail reads stop polling');
});

test('compact inheritance jobs load their full assignment plan before showing details', async () => {
  const summary = {
      ...jobDto0452('inheritance-summary', 'succeeded', 'assign'),
      payload: { recipeId: 'recipe', inheritance: true },
    },
    full = {
      ...summary,
      payload: {
        ...summary.payload,
        inheritancePlan: {
          assignments: [
            {
              intent: 'required',
              target: {
                '@odata.type': '#microsoft.graph.groupAssignmentTarget',
                groupId: 'reviewed-group',
              },
            },
          ],
        },
      },
    },
    ui = setup([summary], 'operator', async () => full);
  await ui.c.showJobDetails(summary.id);
  assert.match(ui.html(), /Assignment plan/);
  assert.match(ui.html(), /1 assignment\(s\) planned/);
  assert.equal(
    ui.c.state.job[0].payload.inheritancePlan.assignments[0].target.groupId,
    'reviewed-group',
  );
});

test('job details show an updater outcome that arrives after a compact result', async () => {
  const summary = { ...jobDto0452('updater', 'succeeded'), result: {} },
    fresh = { ...summary, result: { updaterControl: { mode: 'disable', policy: 'profile' } } },
    ui = setup([summary], 'viewer', async () => fresh);
  ui.c.state.build = [{ id: 'updater' }];
  ui.c.showJobDetails(summary.id);
  assert.doesNotMatch(ui.html(), /Built-in updates disabled/);
  await ui.timers.shift()();
  assert.match(ui.html(), /Built-in updates disabled with custom settings/);
});

test('dismissed job read failure replaces the reading dialog with an escaped error and Done', async () => {
  const row = { ...jobDto0452('dismissed', 'failed'), dismissedAt: '2026-10-08T11:00:00Z' },
    ui = setup([row], 'admin', async () => {
      throw Error('Read failed <unsafe>');
    });
  ui.nodes['#modal-body'] = { innerHTML: '' };
  const pending = ui.c.showJobDetails(row.id);
  assert.match(ui.html(), /Reading job details/);
  await pending;
  const markup = ui.nodes['#modal-body'].innerHTML || ui.html();
  assert.match(markup, /Read failed &lt;unsafe>/);
  assert.doesNotMatch(markup, /Reading job details/);
  assert.match(markup, /id="job-done"[^>]*>Done/);
  ui.nodes['#job-done'].onclick();
  assert.ok(ui.calls.includes('close'));
});

test('a job link loads details outside the list and hides restore when the server reports expiry', async () => {
  const expired = {
      ...jobDto0452('older/job', 'failed'),
      error: 'Saved package failure',
      dismissedAt: '2026-10-08T11:00:00Z',
      restoreExpired: true,
    },
    reads = [];
  const ui = setup([], 'operator', async (path) => {
    reads.push(path);
    return expired;
  });
  await ui.c.showJobDetails(expired.id);
  assert.deepEqual(reads, ['/tenants/lab/jobs/older%2Fjob']);
  assert.match(ui.html(), /Saved package failure/);
  assert.doesNotMatch(ui.html(), /Restore to jobs|Dismiss failed job/);
  assert.equal(ui.c.state.job.length, 0);
});

test('application history shows the retention notice for the jobs supplied by the server', () => {
  const row = jobDto0452('visible', 'succeeded'),
    ui = setup([row]);
  ui.c.state.jobHistoryDays = 14;
  runInNewContext(
    readFileSync(new URL('../public/application-page-ui.js', import.meta.url), 'utf8'),
    ui.c,
  );
  const html = ui.c.applicationHistory({ id: 'recipe' });
  assert.match(html, /Finished jobs are cleared from this list after 14 days\./);
  assert.match(html, /data-job-detail="visible"/);
  assert.match(ui.c.applicationHistory({ id: 'empty' }), /No jobs in the last 14 days\./);
  ui.c.state.hasJobHistoryByRecipe = { recipe: true, expired: true };
  assert.match(ui.c.applicationHistory({ id: 'expired' }), /No jobs in the last 14 days\./);
  assert.match(ui.c.applicationHistory({ id: 'empty' }), /14 days\..*No history yet/);
  const cancelled = { status: 'cancelled', cancelledBy: 'ops', error: 'Cancelled by Alex.' };
  ui.c.state.job = [{ ...row, ...cancelled, payload: { recipeId: 'recipe' } }];
  assert.equal(ui.c.applicationHistory({ id: 'recipe' }).split(cancelled.error).length, 2);
});

test('an empty job history names the current retention period', () => {
  const ui = setup([]);
  ui.c.state.jobHistoryDays = 21;
  assert.match(ui.c.jobHistoryMarkup(), /No jobs in the last 21 days\./);
  assert.doesNotMatch(ui.c.jobHistoryMarkup(), /No jobs yet/);
});

test('restore patches server attention and source ownership even when the loaded summary suggests a failure', async () => {
  const row = { ...jobDto0452('sweep', 'failed', 'retire'), dismissedAt: '2026-10-08T11:00:00Z' },
    ui = setup([row], 'admin', async () => ({
      restored: true,
      job: {
        id: row.id,
        updatedAt: '2026-10-08T12:00:00Z',
        needsAttention: false,
        sourceIssueExists: true,
      },
    }));
  await ui.c.restoreDismissedJob(row);
  assert.equal(ui.c.state.job[0].needsAttention, false);
  assert.equal(ui.c.state.job[0].sourceIssueExists, true);
});

for (const action of ['clear', 'restore'])
  test(`${action} updates loaded MSP counts and customer badges before attention returns`, async () => {
    const row = {
        ...jobDto0452('selected', 'failed'),
        ...(action === 'restore'
          ? { dismissedAt: '2026-10-08T11:00:00Z', needsAttention: false }
          : {}),
      },
      ui = setup([row], 'admin', async () =>
        action === 'restore'
          ? {
              restored: true,
              job: {
                id: row.id,
                updatedAt: '2026-10-08T12:00:00Z',
                needsAttention: true,
                sourceIssueExists: false,
              },
            }
          : {
              dismissed: 1,
              alreadyDismissed: 0,
              jobs: [
                {
                  id: row.id,
                  updatedAt: '2026-10-08T12:00:00Z',
                  dismissedAt: '2026-10-08T12:00:00Z',
                  dismissedBy: 'operator',
                  needsAttention: false,
                  sourceIssueExists: false,
                },
              ],
            },
      );
    ui.c.page = 'msp';
    ui.c.consoleDetailReady = (name) => name === 'fleet';
    ui.c.fleet = {
      counts: { failed: action === 'clear' ? 3 : 2 },
      customers: [
        { id: 'lab', failed: action === 'clear' ? 1 : 0 },
        { id: 'other', failed: 2 },
      ],
      jobs: [{ ...row, tenantId: 'lab' }],
    };
    ui.c.refreshAttention = () => new Promise(() => {});
    if (action === 'restore') await ui.c.restoreDismissedJob(row);
    else {
      await ui.c.clearFailedJobs();
      await ui.nodes['#clear-jobs-confirm'].onclick({
        currentTarget: ui.nodes['#clear-jobs-confirm'],
      });
    }
    assert.equal(ui.c.fleet.counts.failed, action === 'clear' ? 2 : 3);
    assert.equal(ui.c.fleet.customers[0].failed, action === 'clear' ? 0 : 1);
    assert.equal(ui.c.fleet.customers[1].failed, 2);
    assert.equal(ui.c.fleet.jobs[0].needsAttention, action === 'restore');
  });

test('a delayed clear reply cannot undo a newer restored revision or fleet attention', async () => {
  let resolveClear;
  const row = { ...jobDto0452('selected', 'failed'), updatedAt: '2026-10-08T12:00:00Z' },
    ui = setup([row], 'admin', async (path) => {
      if (path.endsWith('/dismiss')) return new Promise((r) => (resolveClear = r));
      return {
        restored: true,
        job: {
          id: row.id,
          updatedAt: '2026-10-08T12:00:02Z',
          needsAttention: true,
          sourceIssueExists: false,
        },
      };
    });
  ui.c.consoleDetailReady = (name) => name === 'fleet';
  ui.c.fleet = {
    counts: { failed: 1 },
    customers: [{ id: 'lab', failed: 1 }],
    jobs: [{ ...row, tenantId: 'lab' }],
  };
  ui.c.refreshGeneration = 1;
  await ui.c.clearFailedJobs();
  const pending = ui.nodes['#clear-jobs-confirm'].onclick({
    currentTarget: ui.nodes['#clear-jobs-confirm'],
  });
  ui.nodes['#modal'].open = false;
  const dismissed = {
    ...row,
    updatedAt: '2026-10-08T12:00:01Z',
    dismissedAt: '2026-10-08T12:00:01Z',
    needsAttention: false,
  };
  // A poll observed the server dismissal while its POST reply remained delayed.
  ui.c.state.job = [dismissed];
  ui.c.fleet.jobs = [{ ...dismissed, tenantId: 'lab' }];
  ui.c.fleet.counts.failed = 0;
  ui.c.fleet.customers[0].failed = 0;
  await ui.c.restoreDismissedJob(dismissed);
  const restoredGeneration = ui.c.refreshGeneration;
  let hidden = 0;
  ui.c.hideDismissedJobAttention = () => hidden++;
  resolveClear({
    dismissed: 1,
    alreadyDismissed: 0,
    jobs: [
      {
        id: row.id,
        updatedAt: dismissed.updatedAt,
        dismissedAt: dismissed.dismissedAt,
        dismissedBy: 'operator',
        needsAttention: false,
        sourceIssueExists: false,
      },
    ],
  });
  await pending;
  assert.equal(ui.c.state.job[0].updatedAt, '2026-10-08T12:00:02Z');
  assert.equal(ui.c.state.job[0].dismissedAt, undefined);
  assert.equal(ui.c.state.job[0].needsAttention, true);
  assert.equal(ui.c.fleet.counts.failed, 1);
  assert.equal(ui.c.fleet.customers[0].failed, 1);
  assert.equal(ui.c.fleet.jobs[0].dismissedAt, undefined);
  assert.equal(ui.c.refreshGeneration, restoredGeneration);
  assert.equal(hidden, 0);
});

for (const action of ['clear', 'restore'])
  test(`${action} reply during a return to its customer preserves the pending workspace reload`, async () => {
    let resolve;
    const row = {
        ...jobDto0452('selected', 'failed'),
        updatedAt: '2026-10-08T12:00:00Z',
        ...(action === 'restore' ? { dismissedAt: '2026-10-08T11:00:00Z' } : {}),
      },
      ui = setup([row], 'admin', () => new Promise((r) => (resolve = r)));
    ui.c.state.tenant.id = 'lab';
    let renders = 0;
    ui.c.render = () => renders++;
    let pending;
    if (action === 'restore') pending = ui.c.restoreDismissedJob(row);
    else {
      await ui.c.clearFailedJobs();
      pending = ui.nodes['#clear-jobs-confirm'].onclick({
        currentTarget: ui.nodes['#clear-jobs-confirm'],
      });
    }
    ui.c.tenantId = 'other';
    const other = {
      tenant: { id: 'other', name: 'Other' },
      job: [jobDto0452('other-job', 'failed')],
      build: [],
    };
    ui.c.state = other;
    ui.c.tenantId = 'lab';
    ui.c.refreshGeneration = 2;
    resolve(
      action === 'restore'
        ? {
            restored: true,
            job: {
              id: row.id,
              updatedAt: '2026-10-08T12:00:01Z',
              needsAttention: true,
              sourceIssueExists: false,
            },
          }
        : {
            dismissed: 1,
            alreadyDismissed: 0,
            jobs: [
              {
                id: row.id,
                updatedAt: '2026-10-08T12:00:01Z',
                dismissedAt: '2026-10-08T12:00:01Z',
                dismissedBy: 'operator',
                needsAttention: false,
                sourceIssueExists: false,
              },
            ],
          },
    );
    await pending;
    assert.equal(ui.c.state, other);
    assert.equal(ui.c.refreshGeneration, 2, 'the required customer reload stays eligible to apply');
    assert.equal(renders, 0, 'never render the other customer under the selected customer');
  });

test('HS-1 Job history preserves full escaped errors and shows a shared cause and next step', () => {
  const error = 'Graph failure '.repeat(30) + '<unsafe ending>';
  const job = {
    ...jobDto0452('blocked', 'failed', 'retire'),
    code: 'CONFIGURATION_OPERATION_PENDING',
    error,
  };
  const ui = setup([job]);
  const html = ui.c.jobRowsMarkup();
  assert.ok(html.includes(error.replace('<', '&lt;')));
  assert.match(html, /unfinished Intune configuration/);
  assert.match(html, /automatically|automatic/);
  assert.equal((html.match(/<button/g) || []).length, 1);
});

test('HS-1 Details exposes code, structured diagnostics and the blocking job identity', () => {
  const owner = { ...jobDto0452('owner', 'failed', 'retire'), application: 'Source application' };
  const blocked = {
    ...jobDto0452('blocked', 'failed', 'publish'),
    error: 'Blocked',
    code: 'CONFIGURATION_OPERATION_PENDING',
    details: {
      operationId: 'operation<id>',
      origin: 'handover',
      status: 'partial',
      updatedAt: '2026-10-08T11:00:00Z',
      failureClass: 'transient',
      owningJobId: owner.id,
    },
  };
  const ui = setup([blocked, owner]);
  ui.c.showJobDetails(blocked.id);
  assert.match(ui.html(), /CONFIGURATION_OPERATION_PENDING/);
  assert.match(ui.html(), /operation&lt;id>/);
  assert.match(ui.html(), /Source application/);
  assert.match(ui.html(), /Remove previous version/);
  assert.match(ui.html(), /id="job-blocking"/);
  assert.match(ui.html(), /2026-09-11T10:00:00Z/);
});

test('V4 a queued job can open its blocking job and retention plan', () => {
  const job = {
    ...jobDto0452('blocked', 'queued', 'publish'),
    waitReason: 'deliveryDeferred',
    code: 'RETENTION_PLAN_PROTECTED',
    details: { blockingJobId: 'earlier-update', planId: 'plan' },
  };
  const ui = setup([job]);
  const buttons = [];
  ui.c.document.createElement = () => ({});
  ui.nodes['#job-other-actions'].append = (button) => buttons.push(button);
  ui.c.openActivityJob = (id) => ui.calls.push(id);
  ui.c.openRetentionPlan = (id) => ui.calls.push(id);
  ui.c.showJobDetails(job.id);
  assert.match(ui.html(), /Open blocking job/);
  ui.nodes['#job-blocking'].onclick();
  buttons.find((button) => button.textContent === 'View retention plan').onclick();
  assert.deepEqual(ui.calls, ['earlier-update', 'plan']);
});

test('V4 a queued job exposes the blocking workflow and an operator can cancel queued verification', () => {
  const job = {
    ...jobDto0452('blocked', 'queued', 'publish'),
    waitReason: 'deliveryDeferred',
    code: 'DEPLOYMENT_WORKFLOW_PENDING',
    details: { workflowId: 'flow' },
    payload: { replacement: { appId: 'app' } },
    replacementRecovery: { verificationOnly: true },
  };
  const ui = setup([job]);
  ui.nodes['#job-blocking-operation'] = {};
  ui.c.showDeploymentProgress = (id) => ui.calls.push(id);
  ui.c.showJobDetails(job.id);
  assert.match(ui.html(), /Open deployment workflow/);
  assert.match(ui.html(), /Cancel package update/);
  ui.nodes['#job-blocking-operation'].onclick();
  assert.deepEqual(ui.calls, ['flow']);
});

test('E1 a queued replacement offers Cancel and opens the exact blocking rollout', () => {
  const job = {
    ...jobDto0452('blocked', 'queued', 'publish'),
    waitReason: 'deliveryDeferred',
    code: 'PACKAGE_REVISION_ROLLOUT_PENDING',
    details: { rolloutId: 'rollout' },
    payload: { replacement: { appId: 'app' } },
  };
  const ui = setup([job]);
  ui.nodes['#job-blocking-operation'] = {};
  ui.c.location = { hash: '' };
  ui.c.showJobDetails(job.id);
  assert.match(ui.html(), /Cancel package update/);
  assert.match(ui.html(), /Open blocking rollout/);
  ui.nodes['#job-blocking-operation'].onclick();
  assert.equal(ui.c.location.hash, 'rings?rollout=rollout');
});

test('a lifecycle failure can open a blocking job outside the loaded history', () => {
  const blocked = {
    ...jobDto0452('blocked', 'failed', 'publish'),
    error: 'Delivery waited 24 hours for the blocking operation.',
    code: 'LIFECYCLE_CONFLICT_TIMEOUT',
    details: { blockingJobId: 'earlier-update' },
  };
  const ui = setup([blocked]);
  ui.c.openActivityJob = (id) => ui.calls.push(id);
  ui.c.showJobDetails(blocked.id);
  assert.match(ui.html(), /<button[^>]+id="job-blocking">Open blocking job<\/button>/);
  ui.nodes['#job-blocking'].onclick();
  assert.deepEqual(ui.calls, ['earlier-update']);
});

test('Graph failures describe the failed job without assuming which changes reached Intune', () => {
  for (const [kind, code] of [
    ['assign', 'GRAPH_NETWORK'],
    ['handover', 'GRAPH_TIMEOUT'],
  ]) {
    const job = { ...jobDto0452(kind, 'failed', kind), code, error: 'Response unavailable' };
    const ui = setup([job]);
    ui.c.showJobDetails(job.id);
    assert.doesNotMatch(
      ui.html(),
      /A transient hand-over attempt|profiles still wait for the previous version|supersedence is not set/,
    );
    assert.match(ui.html(), /Intune.*before retrying/);
    if (kind === 'handover')
      assert.match(ui.html(), /scope tags, categories.*Enrollment Status Page/);
  }
});

test('HS-1 Graph timeout details include the failing phase and method/path', () => {
  const row = {
    ...jobDto0452('timeout', 'failed', 'retire'),
    code: 'GRAPH_TIMEOUT',
    error: 'Timeout',
    details: { phase: 'Enrollment Status Page', method: 'PATCH', path: '/deviceManagement/{id}' },
  };
  const ui = setup([row]);
  ui.c.showJobDetails(row.id);
  assert.match(ui.html(), /Microsoft Graph did not answer in time/);
  assert.match(ui.html(), /Enrollment Status Page/);
  assert.match(ui.html(), /PATCH/);
  assert.match(ui.html(), /deviceManagement/);
});

test('Job history gives every source failure class a cause and a next step', async () => {
  const { classifySourceFailure, sourceFailureCatalogue } =
    await import('../server/source-failures.js');
  const seen = new Set();
  for (const entry of sourceFailureCatalogue.entries) {
    const sourceFailure = classifySourceFailure(entry.fixture.error, entry.fixture.context);
    seen.add(sourceFailure.class);
    const job = {
      ...jobDto0452(entry.id, 'failed', 'discover'),
      code: sourceFailure.code,
      error: 'Recorded source error',
      sourceFailure,
    };
    const html = setup([job]).c.jobRowsMarkup();
    assert.ok(html.includes(`<small class="job-cause">${entry.summary}</small>`), entry.id);
    assert.match(
      html,
      entry.retryable
        ? /<small class="job-next">No further automatic retry is scheduled/
        : /<small class="job-next">This job is not retried automatically\./,
      entry.id,
    );
  }
  assert.deepEqual([...seen].sort(), Object.keys(sourceFailureCatalogue.classes).sort());
});

test('Job history keeps code-specific guidance and stays silent without source facts', () => {
  const known = {
    ...jobDto0452('known', 'failed', 'discover'),
    code: 'GRAPH_TIMEOUT',
    error: 'Recorded source error',
    sourceFailure: { class: 'transient', summary: 'Source summary <b>' },
  };
  assert.doesNotMatch(setup([known]).c.jobRowsMarkup(), /Source summary/);
  const escaped = { ...known, id: 'escaped', code: 'UPSTREAM_NETWORK' };
  assert.match(setup([escaped]).c.jobRowsMarkup(), /Source summary &lt;b>/);
  for (const job of [
    { ...jobDto0452('plain', 'failed', 'build'), error: 'Build failed' },
    { ...escaped, id: 'resolved', resolution: { kind: 'superseded' } },
    { ...escaped, id: 'waiting', status: 'queued' },
    { ...escaped, id: 'bad', sourceFailure: { class: 'transient', summary: 7 } },
  ])
    assert.doesNotMatch(setup([job]).c.jobRowsMarkup(), /job-cause/, job.id);
});

test('an MSIX architecture refusal loads the full job and names the installer the source check picked', async () => {
  const summary = {
      ...jobDto0452('msix-arch', 'failed', 'build'),
      error: 'MSIX manifest architecture differs from the recipe',
      payload: { recipeId: 'recipe' },
    },
    full = (sourceArchitecture, uri, architecture = 'x64') => ({
      ...summary,
      payload: {
        recipeId: 'recipe',
        recipe: { architecture },
        release: { sourceArchitecture, uri },
      },
    }),
    general =
      /<small class="job-cause">The downloaded MSIX package is built for a different architecture than this profile installs\./;
  // A history row has no payload: the general explanation, no guessed architectures.
  assert.match(setup([summary]).c.jobRowsMarkup(), general);
  // Details opened from the list reads the saved job before it renders.
  const ui = setup([summary], 'operator', async () =>
    full('x86', 'https://example.test/production-windows-x86/2.0/App-x86.msix?sig=%3Cb%3E'),
  );
  await ui.c.showJobDetails(summary.id);
  assert.match(
    ui.html(),
    /<small class="job-cause">The source check picked the x86 installer \(App-x86\.msix\), but this profile installs x64\. The build stopped before packaging it\.<\/small>/,
  );
  assert.match(
    ui.html(),
    /<small class="job-next">A build that reuses this saved release fails the same way; the installer has to be looked up again\. If a new source check still picks the x86 installer, review the profile’s architecture and filters\.<\/small>/,
  );
  // A workflow-owned build gets the same requirement and no promise about how its retry works.
  const guided = full('arm64', 'https://example.test/App-arm64.msix');
  guided.payload.guidedId = 'g1';
  const guidedUi = setup([guided]);
  guidedUi.c.showJobDetails(guided.id, true);
  assert.match(guidedUi.html(), /still picks the arm64 installer/);
  assert.doesNotMatch(guidedUi.html(), /checked again before a retry|id="job-retry"/);
  assert.equal(ui.c.state.job[0].payload.release.sourceArchitecture, 'x86');
  // An undeclared, neutral or matching source architecture names no culprit; the file name is escaped.
  for (const job of [
    full('unknown', 'https://example.test/App.msix'),
    full('neutral', 'https://example.test/App.msix'),
    full('', 'https://example.test/App.msix'),
    full('x64', 'https://example.test/App-x64.msix'),
    full('x86', 'https://example.test/releases/latest/', 'arm64x'),
  ]) {
    const other = setup([job]);
    other.c.showJobDetails(job.id, true);
    assert.match(other.html(), general, JSON.stringify(job.payload.release));
    assert.match(
      other.html(),
      /A retry downloads the same installer unless the source offers a different one\./,
    );
  }
  const escaped = setup([full('x86', 'https://example.test/%3Cimg%3E.msix')]);
  escaped.c.showJobDetails(summary.id, true);
  assert.match(escaped.html(), /\(&lt;img>\.msix\)/);
  // Trailing slash: a directory is not a file name.
  const directory = setup([full('x86', 'https://example.test/releases/latest/')]);
  directory.c.showJobDetails(summary.id, true);
  assert.match(directory.html(), /picked the x86 installer, but/);
});

test('Job history hides source guidance on dismissed jobs and names no retry for workflow jobs', () => {
  const failed = {
    ...jobDto0452('failed-source', 'failed', 'discover'),
    code: 'UPSTREAM_NETWORK',
    error: 'Recorded source error',
    sourceFailure: { class: 'transient', summary: 'Source summary' },
  };
  const dismissed = { ...failed, id: 'dismissed', dismissedAt: '2026-10-08T11:00:00Z' };
  const ui = setup([dismissed]);
  ui.c.setView({ tenant: 'lab', query: '', status: 'dismissed', limit: 50 });
  assert.match(ui.c.jobRowsMarkup(), /Recorded source error/);
  assert.doesNotMatch(ui.c.jobRowsMarkup(), /job-cause/);
  ui.c.showJobDetails(dismissed.id, true);
  assert.match(ui.html(), /Dismissed/);
  assert.doesNotMatch(ui.html(), /job-cause/);
  const guided = { ...failed, id: 'guided', payload: { recipeId: 'recipe', guidedId: 'g1' } };
  const guidedUi = setup([guided]);
  guidedUi.c.showJobDetails(guided.id);
  assert.match(guidedUi.html(), /No further automatic retry is scheduled for this job\.</);
  assert.match(guidedUi.html(), /Open the deployment workflow/);
  assert.doesNotMatch(guidedUi.html(), /id="job-retry"|[Rr]etry to check/);
});

test('a refused duplicate upload names the matching Intune app and the line it already serves', () => {
  const base = {
    ...jobDto0452('dup', 'failed', 'publish'),
    code: 'PUBLISH_DUPLICATE',
    error:
      'This version already exists in Intune. Review Deployments before creating another publication.',
    uploadAttempted: false,
  };
  const sameLine = {
    ...base,
    payload: { ...base.payload, updatesOnly: true },
    details: {
      requestedLine: 'update',
      duplicates: [
        {
          appId: 'a',
          name: 'Antigravity 2.36.0 [x64] (Update)',
          version: '2.36.0',
          line: 'update',
        },
      ],
    },
  };
  let ui = setup([sameLine]);
  let html = ui.c.jobRowsMarkup();
  assert.match(
    html,
    /Nothing was uploaded: Antigravity 2\.36\.0 \[x64\] \(Update\) 2\.36\.0 already exists in Intune for this application \(Update existing installations\)/,
  );
  assert.match(html, /review or assign it in Deployments/);
  assert.match(html, /choose Required installation or Available in Company Portal/);
  assert.match(html, /Dismissing this job changes nothing in Intune/);
  const unlinked = {
    ...base,
    details: {
      requestedLine: 'install',
      duplicates: [{ appId: 'b', name: '<Other> app', version: '1.0', line: 'unlinked' }],
    },
  };
  ui = setup([unlinked]);
  html = ui.c.jobRowsMarkup();
  assert.match(html, /not linked to FLYTIMP/);
  assert.ok(!html.includes('<Other>'));
  const other = {
    ...base,
    details: {
      requestedLine: 'install',
      duplicates: [{ appId: 'c', name: 'Shared app', version: '2.0', line: 'other' }],
    },
  };
  ui = setup([other]);
  assert.match(ui.c.jobRowsMarkup(), /Shared app 2\.0, which belongs to another application/);
  // A job recorded before 0.53.2 has no details and still gets a plain explanation.
  ui = setup([base]);
  assert.match(ui.c.jobRowsMarkup(), /Intune already has an app with this name and version/);
});

const MB = 1048576;
const buildSteps = ['prepare', 'download', 'verify', 'assemble', 'package', 'check'];
const runningBuild = (progress, fields = {}) => ({
  ...jobDto0452('live', 'running'),
  startedAt: '2026-10-08T11:56:49Z',
  progress: progress && { steps: buildSteps, since: '2026-10-08T11:58:00Z', ...progress },
  ...fields,
});
/** The elements that drawJobProgress fills. */
function progressBlock(html) {
  const nodes = {
    '[data-job-amount]': {},
    '[data-job-time]': html.includes('data-job-time') ? {} : null,
    progress: html.includes('<progress') ? {} : null,
  };
  return { nodes, querySelector: (selector) => nodes[selector] };
}
const shownProgress = (c, job) => {
  const html = c.jobProgressMarkup(job),
    block = progressBlock(html);
  c.drawJobProgress(block, job);
  return {
    html,
    amount: block.nodes['[data-job-amount]'].textContent,
    time: block.nodes['[data-job-time]']?.textContent,
    value: block.nodes.progress?.value,
  };
};

test('a running step shows a bar only when its size is known, otherwise the steps with the done ones ticked', () => {
  const { c } = setup();
  const known = shownProgress(
    c,
    runningBuild({ step: 'download', done: 34.9 * MB, total: 142 * MB }, { usualMs: 251000 }),
  );
  assert.match(known.html, /<strong>Downloading the installer<\/strong>/);
  assert.match(known.html, new RegExp(`<progress max="${142 * MB}" aria-label="Downloading`));
  assert.doesNotMatch(known.html, /<ol|%/);
  assert.equal(known.amount, ' · 34 of 142 MB');
  assert.equal(known.value, 34.9 * MB);
  assert.equal(known.time, '3 min 11 s · usually about 4 min');

  const growing = shownProgress(c, runningBuild({ step: 'download', done: 142 * MB }));
  assert.equal(growing.amount, ' · 142 MB');
  assert.equal(growing.time, '3 min 11 s');
  assert.doesNotMatch(growing.html, /<progress/);
  assert.match(growing.html, /<li class="done"><span aria-hidden="true">✓<\/span>Prepare/);
  assert.match(growing.html, /<li aria-current="step">Download<\/li><li>Verify<\/li>/);
  assert.equal(growing.html.match(/<li/g).length, buildSteps.length);
});

test('an upload counts the parts of the Intune module, and one part is no measure', () => {
  const { c } = setup(),
    steps = ['connect', 'create', 'upload', 'finish', 'confirm', 'configure'],
    upload = (progress) => shownProgress(c, runningBuild({ steps, step: 'upload', ...progress }));
  const third = upload({ done: 2, total: 16 });
  assert.equal(third.amount, ' · part 3 of 16');
  assert.match(third.html, /<progress max="16"/);
  assert.equal(third.value, 2, 'the part that is being sent is not done');
  for (const progress of [{ done: 0, total: 1 }, {}, { total: 16 }]) {
    const { amount, html } = upload(progress);
    assert.equal(amount, '');
    assert.doesNotMatch(html, /<progress /);
    assert.match(html, /<li aria-current="step">Upload<\/li><li>Finish<\/li>/);
  }
  const alone = shownProgress(c, runningBuild({ steps: ['confirm'], step: 'confirm' }));
  assert.match(alone.html, /Confirming the upload in Intune/);
  assert.doesNotMatch(alone.html, /<ol/, 'one step is no list');
});

test('a job without progress keeps its sentence, and a note of the server stays beside the action', () => {
  const { c } = setup();
  const plain = shownProgress(c, runningBuild(undefined));
  assert.match(plain.html, /<strong>Creating the installation package\.<\/strong>/);
  assert.doesNotMatch(plain.html, /<ol|<progress/);
  assert.equal(plain.time, '3 min 11 s');
  const unknown = c.jobProgressMarkup(runningBuild({ step: '<img>' }));
  assert.match(unknown, /Creating the installation package/);
  assert.doesNotMatch(unknown, /<img/);
  const noted = c.jobProgressMarkup(runningBuild({ step: 'check' }, { message: 'Stops <soon>.' }));
  assert.match(noted, /Checking the package.*<p>Stops &lt;soon>\.<\/p>/);
  const queued = (waitingFor) =>
    shownProgress(c, { ...jobDto0452('next', 'queued'), waitingFor }).html;
  assert.match(queued(undefined), /Waiting for the packaging worker\.</);
  assert.match(queued({}), /which is busy with another job\./);
  assert.match(queued({ application: 'A&B' }), /which is busy with A&amp;B\./);
  assert.match(queued({ application: 'A', customer: 'C' }), /which is busy with A for C\./);
  assert.doesNotMatch(queued({}), /data-job-time/);
});

test('amounts and usual durations carry no false precision', () => {
  const { c } = setup();
  assert.deepEqual(
    [
      [0],
      [900],
      [0, 5 * 1024],
      [96 * MB - 1, 96 * MB],
      [96 * MB, 96 * MB],
      [1.29 * 1024 * MB, 3 * 1024 * MB],
      // Not finished, so it never reads as if it were.
      [96.2 * MB, 96.7 * MB],
      [96.71 * MB, 96.74 * MB],
      [1.21 * 1024 * MB, 1.27 * 1024 * MB],
      [undefined, 96 * MB],
    ].map(([done, total]) => c.jobProgressAmount({ step: 'download', done, total })),
    [
      '0 KB',
      '0 KB',
      '0 of 5 KB',
      '95 of 96 MB',
      '96 of 96 MB',
      '1.2 of 3.0 GB',
      '96.2 of 96.7 MB',
      '96.7 MB',
      '1.21 of 1.27 GB',
      '',
    ],
  );
  assert.equal(c.jobProgressAmount(undefined), '');
  assert.deepEqual(
    [undefined, 3000, 42000, 58000, 100000, 251000, 4500000].map((ms) => c.usualDuration(ms)),
    [
      '',
      'about 10 s',
      'about 40 s',
      'about 1 min',
      'about 2 min',
      'about 4 min',
      'about 1 h 15 min',
    ],
  );
});

test('an open job dialog follows its job in place and announces only a new step', async () => {
  let current = runningBuild({ step: 'download', done: 1 * MB, total: 9 * MB });
  const t = setup([current], 'admin', async () => current);
  let draws = 0,
    modals = 0;
  const modal = t.c.modal,
    nodes = {
      '[data-job-amount]': {},
      '[data-job-time]': {},
      progress: {},
    };
  t.c.modal = (html) => {
    modals++;
    modal(html);
  };
  t.nodes['#job-progress'] = {
    querySelector: (selector) => nodes[selector],
    set innerHTML(value) {
      draws++;
      this.html = value;
    },
  };
  t.c.showJobDetails(current.id, true, current);
  assert.match(t.html(), /<div id="job-progress"><div class="job-progress">/);
  assert.equal(nodes['[data-job-amount]'].textContent, ' · 1 of 9 MB');
  current = runningBuild({ step: 'download', done: 5 * MB, total: 9 * MB });
  await t.timers.shift()();
  assert.equal(nodes['[data-job-amount]'].textContent, ' · 5 of 9 MB');
  assert.deepEqual([draws, modals], [0, 1]);
  assert.equal(t.nodes['#job-progress-status'].textContent, undefined);
  current = runningBuild({ step: 'verify' });
  await t.timers.shift()();
  assert.deepEqual([draws, modals], [1, 1]);
  assert.match(t.nodes['#job-progress'].html, /Verifying the installer/);
  assert.equal(t.nodes['#job-progress-status'].textContent, 'Verifying the installer');
  // The list of a step turns into a bar: drawn again, but nothing new to announce.
  t.nodes['#job-progress-status'].textContent = 'announced';
  current = runningBuild({ step: 'verify', done: 1 * MB, total: 9 * MB });
  await t.timers.shift()();
  assert.deepEqual([draws, modals], [2, 1]);
  assert.equal(t.nodes['#job-progress-status'].textContent, 'announced');
  current = { ...current, status: 'succeeded', progress: undefined };
  await t.timers.shift()();
  assert.equal(modals, 2, 'the end replaces the dialog content');
  assert.doesNotMatch(t.html(), /id="job-progress"/);
});

test('a job dialog that is drawn again keeps its open sections and the focus', () => {
  const t = setup([]),
    section = (text, open) => {
      const details = { open },
        summary = {
          textContent: text,
          closest: (selector) => (selector === 'details' ? details : summary),
          focus() {
            t.c.document.activeElement = this;
          },
        };
      return summary;
    };
  let summaries = [section('Job reference & timing', true), section('Original error', false)];
  const body = { scrollTop: 40, querySelectorAll: () => summaries },
    status = { isConnected: true, textContent: '' },
    done = {
      id: 'job-done',
      closest: () => null,
      focus() {
        t.c.document.activeElement = this;
      },
    };
  Object.assign(t.nodes, {
    '#modal-body': body,
    '#job-progress-status': status,
    '.job-progress-action strong': { textContent: 'Connecting to Intune' },
  });
  t.c.document.getElementById = (id) => (id === 'job-done' ? done : null);
  const action = t.nodes['.job-progress-action strong'];
  for (const [focused, earlier] of [
    [summaries[0], 'Connecting to Intune'],
    [{ ...done }, 'Waiting'],
  ]) {
    t.c.document.activeElement = focused;
    summaries[0].closest('details').open = true;
    action.textContent = earlier;
    const restore = t.c.jobDialogPlace();
    action.textContent = 'Connecting to Intune';
    summaries = [section('Job reference & timing', false), section('Original error', false)];
    body.scrollTop = 0;
    t.c.document.activeElement = { closest: () => null };
    restore();
    assert.deepEqual(
      summaries.map((summary) => summary.closest('details').open),
      [true, false],
    );
    assert.equal(t.c.document.activeElement, focused.id ? done : summaries[0]);
    assert.equal(body.scrollTop, 40);
    for (const timer of t.timers.splice(0)) timer();
    assert.equal(
      status.textContent,
      earlier === 'Waiting' ? 'Connecting to Intune' : '',
      'only a new action is announced',
    );
  }
});
