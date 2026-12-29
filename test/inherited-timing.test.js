import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import {
  AssignmentInheritance,
  shiftDate,
  assignmentTiming,
  reanchorSettings,
  reanchorAssignments,
  earliestDeadline,
  timingPreview,
  inheritedAssignments,
} from '../server/assignment-inheritance.js';
import { UpdatePolicies, describePolicy } from '../server/update-policy.js';
import { Attention } from '../server/attention.js';

const hour = 3600000,
  day = 86400000,
  T0 = Date.parse('2026-01-01T00:00:00Z');
const allUsers = { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' };
const timed = (start, deadline, extra = {}) => ({
  installTimeSettings: {
    '@odata.type': '#microsoft.graph.mobileAppInstallTimeSettings',
    useLocalTime: false,
    startDateTime: start,
    deadlineDateTime: deadline,
    ...extra,
  },
});

// The source publication was uploaded at T0 (fixture); its assignments start 2 hours later with a 7-day deadline.
async function fixture() {
  const f = await packageRevisionFixture();
  f.publication = f.store.put('publication', { ...f.publication, updatesOnly: false });
  const service = new AssignmentInheritance(f.store, f.worker);
  f.worker.assignmentInheritance = service;
  f.graph.assignments.set(f.tenant.id + ':' + f.app.id, [
    {
      id: randomUUID(),
      intent: 'required',
      target: allUsers,
      settings: {
        notifications: 'showAll',
        ...timed('2026-01-01T02:00:00Z', '2026-01-08T02:00:00Z'),
      },
    },
    {
      id: randomUUID(),
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
        groupId: randomUUID(),
      },
      settings: null,
    },
  ]);
  const settings = await service.configure(f.tenant, f.recipe.id, {
    inheritFromPublicationId: f.publication.id,
    inheritanceRevision: (await service.snapshot(f.tenant, f.recipe.id, f.publication.id)).revision,
    inheritanceBehavior: 'preserve',
  });
  f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    ...settings,
  });
  const original = f.graph.request;
  f.graph.request = async (t, path, method = 'GET', body, options = {}) => {
    if (path.endsWith('/assign') && method === 'POST') {
      await options.beforeWrite?.();
      const id = path.split('/').at(-2);
      f.graph.writes.push({ id, body });
      f.graph.assignments.set(
        t.id + ':' + id,
        body.mobileAppAssignments.map((a) => ({ ...structuredClone(a), id: randomUUID() })),
      );
      return {};
    }
    return original(t, path, method, body, options);
  };
  const next = (from, version) => {
    const app = f.graph.add(f.tenant.id, randomUUID(), 'Version ' + version);
    app.committedContentVersion = '1';
    const destination = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      appId: app.id,
      version,
      createdAt: new Date().toISOString(),
    });
    const sub = service.subscription(f.tenant, f.recipe.id);
    const job = f.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        publicationId: destination.id,
        automatic: true,
        inheritance: {
          sourcePublicationId: from.id,
          policyId: sub.inheritancePolicyId,
          directoryId: f.tenant.directoryId,
          updatesOnly: false,
          behavior: 'preserve',
        },
      },
      'automatic',
    );
    return {
      app,
      destination,
      job,
      rows: () => f.graph.assignments.get(f.tenant.id + ':' + app.id) || [],
    };
  };
  const setTiming = (value) =>
    f.store.put('subscription', {
      ...service.subscription(f.tenant, f.recipe.id),
      inheritanceTiming: value,
    });
  return { ...f, service, next, setTiming };
}

test('shifted dates keep the text form Intune returns, so plan digests still compare exactly', () => {
  assert.equal(
    shiftDate('2026-09-01T09:00:00Z', Date.parse('2026-10-01T09:00:00Z')),
    '2026-10-01T09:00:00Z',
  );
  assert.equal(
    shiftDate('2026-09-01T09:00:00.1234567Z', Date.parse('2026-09-01T09:00:00.123Z') + 30 * day),
    '2026-10-01T09:00:00.1234567Z',
  );
  assert.equal(
    shiftDate('2026-09-01T11:00:00+02:00', Date.parse('2026-09-01T09:00:00Z') + day),
    '2026-09-02T11:00:00+02:00',
  );
  assert.equal(
    shiftDate('not a date', Date.parse('2026-09-02T00:00:00Z')),
    '2026-09-02T00:00:00.000Z',
  );
});

test('the same timing keeps the deadline window and a readable availability delay, and never guesses', () => {
  const at = Date.parse('2026-10-01T12:00:00Z');
  // Delay of 2 hours and a 7-day window.
  let next = reanchorSettings(
    timed('2026-01-01T02:00:00Z', '2026-01-08T02:00:00Z'),
    T0,
    at,
  ).installTimeSettings;
  assert.equal(next.startDateTime, '2026-10-01T14:00:00Z');
  assert.equal(next.deadlineDateTime, '2026-10-08T14:00:00Z');
  // A start 120 days after the anchor is not a delay anyone configured: available at once, window kept.
  const late = assignmentTiming(timed('2026-05-01T00:00:00Z', '2026-05-04T00:00:00Z'), T0);
  assert.equal(late.delayIgnored, true);
  assert.equal(late.delay, 0);
  next = reanchorSettings(
    timed('2026-05-01T00:00:00Z', '2026-05-04T00:00:00Z'),
    T0,
    at,
  ).installTimeSettings;
  assert.equal(next.startDateTime, '2026-10-01T12:00:00Z');
  assert.equal(next.deadlineDateTime, '2026-10-04T12:00:00Z');
  // Available as soon as possible with a deadline 5 days after the anchor.
  next = reanchorSettings(timed(null, '2026-01-06T00:00:00Z'), T0, at).installTimeSettings;
  assert.equal(next.startDateTime, null);
  assert.equal(next.deadlineDateTime, '2026-10-06T12:00:00Z');
  // A deadline before the anchor, or more than 90 days after it, cannot be measured and is kept.
  for (const deadline of ['2025-12-01T00:00:00Z', '2026-06-01T00:00:00Z']) {
    const timing = assignmentTiming(timed(null, deadline), T0);
    assert.equal(timing.kept, true);
    assert.equal(
      reanchorSettings(timed(null, deadline), T0, at).installTimeSettings.deadlineDateTime,
      deadline,
    );
  }
  // Nothing dated, nothing changed; exclusions are never touched.
  const plain = { notifications: 'showAll' };
  assert.equal(reanchorSettings(plain, T0, at), plain);
  assert.equal(reanchorSettings(null, T0, at), null);
  const excluded = {
    intent: 'required',
    target: {
      '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
      groupId: randomUUID(),
    },
    settings: timed('2026-01-01T02:00:00Z', null),
  };
  assert.equal(reanchorAssignments([excluded], T0, at)[0], excluded);
  assert.equal(
    earliestDeadline([
      excluded,
      { intent: 'required', target: allUsers, settings: timed(null, '2026-02-01T00:00:00Z') },
      { intent: 'required', target: allUsers, settings: timed(null, '2026-01-15T00:00:00Z') },
    ]),
    '2026-01-15T00:00:00.000Z',
  );
  const [row] = timingPreview(
    [
      {
        intent: 'required',
        target: allUsers,
        settings: timed('2026-01-01T02:00:00Z', '2026-01-08T02:00:00Z'),
      },
    ],
    T0,
    at,
  );
  assert.deepEqual(
    { passed: row.deadlinePassed, delay: row.delayDays, window: row.windowDays, next: row.next },
    {
      passed: true,
      delay: 2 / 24,
      window: 7,
      next: { startDateTime: '2026-10-01T14:00:00Z', deadlineDateTime: '2026-10-08T14:00:00Z' },
    },
  );
});

test('without the choice, inherited dates are copied exactly as before', async () => {
  const f = await fixture();
  try {
    const v2 = f.next(f.publication, '2.0');
    await f.worker.run(v2.job);
    const job = f.store.get('job', v2.job.id);
    assert.equal(job.status, 'succeeded');
    assert.equal(job.payload.inheritancePlan.timing, 'copy');
    assert.deepEqual(
      inheritedAssignments(v2.rows()),
      inheritedAssignments(f.graph.assignments.get(f.tenant.id + ':' + f.app.id)),
    );
  } finally {
    f.store.close();
  }
});

test('keeping the same timing moves dates to each new version, confirms the write, and does not drift along the chain', async () => {
  const f = await fixture();
  try {
    f.setTiming('shift');
    const v2 = f.next(f.publication, '2.0');
    await f.worker.run(v2.job);
    let job = f.store.get('job', v2.job.id);
    assert.equal(job.status, 'succeeded', job.error);
    assert.equal(job.payload.inheritancePlan.timing, 'shift');
    const captured = Date.parse(job.payload.inheritancePlan.capturedAt),
      row = v2.rows().find((a) => a.target['@odata.type'] === allUsers['@odata.type']),
      t = row.settings.installTimeSettings;
    assert.match(
      t.startDateTime,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
      'the source text form is kept',
    );
    assert.ok(Math.abs(Date.parse(t.startDateTime) - (captured + 2 * hour)) <= 1000);
    assert.equal(Date.parse(t.deadlineDateTime) - Date.parse(t.startDateTime), 7 * day);
    assert.equal(
      v2.rows().find((a) => a.target['@odata.type'].includes('exclusion')).settings,
      null,
      'exclusions are copied untouched',
    );
    assert.equal(
      f.store.get('assignmentTiming', f.tenant.id + ':' + v2.destination.id, f.tenant.id).anchor,
      job.payload.inheritancePlan.capturedAt,
    );
    const writes = f.graph.writes.length;
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
      v2.destination.id,
    );
    // The next version measures from the moment version 2 received its assignments, so the 2-hour delay stays 2 hours.
    const v3 = f.next(v2.destination, '3.0');
    await f.worker.run(v3.job);
    job = f.store.get('job', v3.job.id);
    assert.equal(job.status, 'succeeded', job.error);
    assert.equal(f.graph.writes.length, writes + 1);
    const t3 = v3.rows().find((a) => a.target['@odata.type'] === allUsers['@odata.type'])
      .settings.installTimeSettings;
    assert.ok(
      Math.abs(
        Date.parse(t3.startDateTime) -
          (Date.parse(job.payload.inheritancePlan.capturedAt) + 2 * hour),
      ) <= 2000,
    );
    assert.equal(Date.parse(t3.deadlineDateTime) - Date.parse(t3.startDateTime), 7 * day);
    const preview = await f.service.snapshot(f.tenant, f.recipe.id, v3.destination.id);
    assert.equal(preview.timing.length, 1);
    assert.equal(preview.timing[0].deadlinePassed, false);
    assert.equal(preview.timing[0].windowDays, 7);
  } finally {
    f.store.close();
  }
});

test('a lost response is confirmed by retry against the saved shifted dates, without moving or writing them again', async () => {
  const f = await fixture();
  try {
    f.setTiming('shift');
    const original = f.graph.request;
    let lost = true;
    f.graph.request = async (...args) => {
      const result = await original(...args);
      if (args[1].endsWith('/assign') && lost) {
        lost = false;
        throw Error('Lost response');
      }
      return result;
    };
    const v2 = f.next(f.publication, '2.0');
    await f.worker.run(v2.job);
    const failed = f.store.get('job', v2.job.id);
    assert.equal(failed.status, 'failed');
    const written = structuredClone(v2.rows());
    await new Promise((r) => setTimeout(r, 1100));
    const retry = f.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        ...(await f.service.retry(f.tenant, failed)),
        retryOf: v2.job.id,
      },
      'automatic',
    );
    await f.worker.run(retry);
    assert.equal(f.store.get('job', retry.id).status, 'succeeded');
    assert.equal(f.graph.writes.length, 1);
    assert.deepEqual(inheritedAssignments(v2.rows()), inheritedAssignments(written));
    assert.equal(
      f.store.get('job', retry.id).payload.inheritancePlan.capturedAt,
      failed.payload.inheritancePlan.capturedAt,
    );
  } finally {
    f.store.close();
  }
});

test('reviewing all deployments stays saveable while the timing preview moves with the clock', async () => {
  const f = await fixture();
  try {
    const preview = await f.service.snapshots(f.tenant, f.recipe.id);
    assert.equal(preview.sources[0].timing.length, 1);
    await new Promise((r) => setTimeout(r, 1100));
    const later = await f.service.snapshots(f.tenant, f.recipe.id);
    assert.notDeepEqual(later.sources[0].timing[0].next, preview.sources[0].timing[0].next);
    assert.equal(later.revision, preview.revision);
    assert.equal(
      (await f.service.configureAll(f.tenant, f.recipe.id, preview.revision)).inheritanceSources
        .install,
      f.publication.id,
    );
  } finally {
    f.store.close();
  }
});

test('Home warns while new versions would copy a passed deadline, and not once the same timing is kept', async () => {
  const f = await fixture();
  try {
    const attention = () =>
      new Attention(f.store, { now: () => Date.now() })
        .forTenant(f.tenant.id)
        .filter((i) => i.kind === 'inherited-deadline');
    assert.equal(
      f.store.get('assignmentTiming', f.tenant.id + ':' + f.publication.id, f.tenant.id).deadline,
      '2026-01-08T02:00:00.000Z',
      'reviewing the source records its deadline',
    );
    let items = attention();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'inherited-deadline:' + f.recipe.id);
    assert.equal(items[0].action.type, 'update-policy');
    assert.match(
      items[0].detail,
      /^The deadline of the installation app 1\.2\.3 \(2026-01-08\) has passed\. New versions copy it and install/,
    );
    f.setTiming('shift');
    assert.equal(attention().length, 0);
    f.setTiming('copy');
    f.store.put('subscription', { ...f.service.subscription(f.tenant, f.recipe.id), paused: true });
    assert.equal(attention().length, 0, 'nothing is copied while updates are paused');
    // The daily check refreshes what Home knows: a deadline moved into the future in Intune clears the warning.
    f.store.put('subscription', {
      ...f.service.subscription(f.tenant, f.recipe.id),
      paused: false,
    });
    f.graph.assignments.get(
      f.tenant.id + ':' + f.app.id,
    )[0].settings.installTimeSettings.deadlineDateTime = new Date(Date.now() + 3 * day)
      .toISOString()
      .replace('.000Z', 'Z');
    await f.service.observeTiming(f.tenant, f.recipe.id);
    assert.equal(attention().length, 0);
  } finally {
    f.store.close();
  }
});

test('the update policy saves the choice, keeps it when a client omits it, and describes it', async () => {
  const f = await fixture();
  try {
    const policies = new UpdatePolicies(f.store, {
        worker: f.worker,
        assignmentInheritance: f.service,
      }),
      body = (keepTiming) => ({
        mode: 'current',
        behavior: 'preserve',
        retirePrevious: true,
        supersedePrevious: false,
        uploadAs: 'follow',
        expectedUpdatedAt: f.service.subscription(f.tenant, f.recipe.id).updatedAt,
        ...(keepTiming === undefined ? {} : { keepTiming }),
      });
    const policyId = f.service.subscription(f.tenant, f.recipe.id).inheritancePolicyId;
    let view = await policies.save(f.tenant, f.recipe.id, body(true), 'fixture-admin');
    assert.equal(f.service.subscription(f.tenant, f.recipe.id).inheritanceTiming, 'shift');
    assert.equal(view.policy.keepTiming, true);
    assert.match(view.policy.summary, /same timing/);
    assert.equal(
      f.service.subscription(f.tenant, f.recipe.id).inheritancePolicyId,
      policyId,
      'the reviewed source and policy stay as they were',
    );
    await policies.save(f.tenant, f.recipe.id, body(), 'fixture-admin');
    assert.equal(f.service.subscription(f.tenant, f.recipe.id).inheritanceTiming, 'shift');
    view = await policies.save(f.tenant, f.recipe.id, body(false), 'fixture-admin');
    assert.equal(view.policy.keepTiming, false);
    assert.doesNotMatch(view.policy.summary, /same timing/);
    assert.equal(describePolicy(null).keepTiming, false);
    assert.ok(
      f.store
        .events(f.tenant.id)
        .some((e) => e.action === 'update.policy.saved' && e.detail.keepTiming === true),
    );
  } finally {
    f.store.close();
  }
});

test('the policy review shows both outcomes for each dated assignment and the checkbox picks one', () => {
  const source =
    readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
    '\n' +
    (consoleBadgeSource +
      '\n' +
      consoleFormatSource +
      readFileSync(new URL('../public/application-page-ui.js', import.meta.url), 'utf8'));
  const c = {
    esc: (v) =>
      String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;'),
    date: (v) => 'D:' + v,
    assignmentTargetName: () => 'All users',
  };
  runInNewContext(source, c);
  const at = Date.parse('2026-10-01T12:00:00Z'),
    rows = timingPreview(
      [
        {
          intent: 'required',
          target: allUsers,
          settings: timed('2026-01-01T02:00:00Z', '2026-01-08T02:00:00Z'),
        },
        {
          intent: 'required',
          target: allUsers,
          settings: timed(null, '2025-06-01T00:00:00Z', { useLocalTime: true }),
        },
      ],
      T0,
      at,
    );
  const markup = c.inheritanceTimingMarkup(rows);
  assert.match(markup, /2 assignments have fixed dates/);
  assert.match(markup, /deadline passed/);
  assert.match(
    markup,
    /data-timing="shift">Same timing: available 2 hours after it is assigned, deadline 7 days after that/,
  );
  assert.match(markup, /deadline stays .* device time because it cannot be measured/);
  assert.match(
    markup,
    /data-timing="copy">Copied as is: new versions get these dates, so they install at the next check-in/,
  );
  assert.equal(c.inheritanceTimingMarkup([]), '');
  assert.equal(c.timingSpan(1), '1 day');
  assert.equal(c.timingSpan(0.5), '12 hours');
  assert.equal(c.timingSpan(87 / 24), '3 days 15 hours');
  assert.equal(c.timingSpan(0), '1 hour');
});
