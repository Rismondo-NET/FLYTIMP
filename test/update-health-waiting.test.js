import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
import { UpdateHealth } from '../server/update-health.js';
import { Attention } from '../server/attention.js';
import { classifyFailure } from '../server/update-failure-classes.js';
import { fresh, summarizeDeviceStatuses } from '../server/reporting-summary.js';
import { runningAppWaitingView } from '../server/running-app-waiting.js';
import { UpdateHealthFixes } from '../server/update-health-fixes.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { Notifications, notificationPayload } from '../server/notifications.js';
import { notificationFixture, notificationConfigFixture } from './notifications-fixture.js';
import { notificationEmailContext, renderNotificationEmail } from '../server/notification-email.js';
import { randomBytes } from 'node:crypto';
const day = 86400000;
function fixture(t) {
  let clock = Date.parse('2026-10-15T12:00:00Z');
  const now = () => clock;
  const store = new Store(join(tempDir('health-waiting-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'directory',
    connectionStatus: 'connected',
  });
  store.put('recipe', { id: 'recipe', tenantId: tenant.id, name: 'Fixture' });
  store.put('publication', {
    id: 'pub',
    tenantId: tenant.id,
    recipeId: 'recipe',
    appId: 'app',
    version: '2',
  });
  let report;
  const reporting = { detail: () => report, history: () => [] };
  const health = new UpdateHealth(store, { deviceReporting: reporting, now });
  const set = (days, code = 1602, count = 2) => {
    report = {
      id: 'telemetry',
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId: 'app',
      name: 'Fixture',
      appStatus: 'available',
      requiredVersion: '2',
      collectedAt: new Date(now()).toISOString(),
      devices: {
        complete: true,
        rows: Array.from({ length: count }, (_, i) => ({
          deviceId: 'device' + i,
          state: code === 0 ? 'installed' : 'failed',
          errorCode: code,
          reportedAt: new Date(now() - days * day).toISOString(),
        })),
      },
    };
    store.put('deploymentTelemetry', report);
    health.evaluate(tenant);
  };
  return {
    store,
    tenant,
    health,
    now,
    set,
    advance: (d) => (clock += d * day),
    issues: () => health.issues(tenant),
    attention: () => new Attention(store, { now }).forTenant(tenant.id),
  };
}
test('1602 is waiting with an honest cancellation limit; genuine MSI concurrency stays transient', () => {
  for (const errorCode of [1602, '0x80070642', -2147023294]) {
    const classified = classifyFailure({ errorCode });
    assert.equal(classified.class, 'waiting', '1602 waiting classification');
    assert.match(classified.explanation, /cancel/i);
    assert.match(classified.explanation, /cannot prove/i);
    assert.ok(classified.sources.length);
  }
  assert.equal(classifyFailure({ errorCode: 1618 }).class, 'transient');
  assert.match(classifyFailure({ errorCode: 1618 }).explanation, /does not prove/i);
});
test('waiting observations are presented separately from failed device signals', (t) => {
  const clock = Date.parse('2026-10-15T12:00:00Z');
  const row = fresh(
    {
      deviceId: 'device',
      state: 'failed',
      errorCode: 1602,
      reportedAt: new Date(clock).toISOString(),
    },
    clock,
    day,
  );
  assert.equal(row.waiting, true, 'read surface identifies waiting without rewriting Intune state');
  assert.equal(row.state, 'failed', 'raw Intune status retained');
  const summary = summarizeDeviceStatuses([row]);
  assert.equal(summary.counts.failed, 0, 'waiting is not a failed device signal');
  assert.equal(summary.counts.waiting, 1, 'waiting devices have a separate count');
  const f = fixture(t),
    reporting = new DeviceReporting(
      f.store,
      {
        request() {
          throw Error('No network');
        },
      },
      { now: f.now },
    );
  const outcomes = reporting.outcomes(f.tenant.id, 'app', {
    directoryId: f.tenant.directoryId,
    devices: { rows: [row] },
  });
  assert.equal(
    outcomes[0].state,
    'pendingInstall',
    'rollout health receives pending work rather than failure',
  );
});
test('waiting below or exactly at threshold raises no issue; above threshold dedupes counts and recovery', (t) => {
  const f = fixture(t);
  f.set(6);
  assert.equal(f.issues().length, 0, 'below threshold has no issue');
  assert.equal(f.attention().filter((i) => i.kind === 'updateHealth').length, 0);
  f.set(7);
  assert.equal(f.issues().length, 0, 'exact threshold has no issue');
  f.set(8);
  assert.equal(f.issues().length, 1, 'above threshold creates one issue');
  const issue = f.issues()[0];
  assert.equal(issue.deviceCount, 2);
  assert.equal(issue.waitingDays, 8);
  const attention = f.attention().find((i) => i.kind === 'updateHealth');
  assert.match(attention.title, /waiting/i);
  assert.doesNotMatch(attention.title, /failing/i);
  assert.match(attention.detail, /2 devices.*8 days/);
  assert.equal(attention.action.tab, 'issues');
  f.set(8);
  assert.equal(f.issues().length, 1, 'waiting dedupes');
  f.health.dismiss(f.tenant, issue.id, 'admin');
  f.set(9);
  assert.equal(f.issues()[0].status, 'dismissed', 'dismissal persists for same waiting codes');
  f.health.reopen(f.tenant, issue.id, 'admin');
  f.advance(2);
  f.set(0, 0);
  assert.equal(f.issues()[0].status, 'resolved', 'success recovers after existing hold');
});
test('alert-after is customer-specific and waiting never becomes dormant failure after fourteen days', (t) => {
  const f = fixture(t);
  f.store.put('runningAppPolicy', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    revision: 1,
    setting: {
      mode: 'prompt',
      deferTimes: 3,
      deferIntervalHours: 24,
      timeoutSeconds: 600,
      silentDays: 0,
      alertAfterDays: 30,
    },
  });
  f.set(20);
  assert.equal(f.issues().length, 0, 'customer threshold respected');
  f.set(31);
  assert.equal(f.issues()[0].deviceCount, 2, 'long waiting devices stay visible');
  assert.equal(f.issues()[0].dormantFailedDevices, 0);
});

test('review 7: waiting notifies once only above threshold with honest email wording', (t) => {
  const f = fixture(t),
    transport = notificationFixture();
  const notifications = new Notifications(f.store, transport.graph, randomBytes(32), {
    ...transport.options,
    now: f.now,
  });
  notifications.save(
    f.tenant.id,
    notificationConfigFixture({ events: ['update-health.issue'] }),
    'admin',
  );
  f.set(6);
  notifications.observe(f.tenant);
  assert.equal(
    f.store.all('notificationEvent').length,
    0,
    'below threshold produces no notification',
  );
  f.set(30);
  notifications.observe(f.tenant);
  notifications.observe(f.tenant);
  const events = f.store.all('notificationEvent').filter((e) => e.type === 'update-health.issue');
  assert.equal(events.length, 1, 'above-threshold waiting notifies once');
  assert.equal(
    notifications.history(f.tenant.id)[0].waiting,
    true,
    'delivery history retains waiting status',
  );
  const webhook = notificationPayload('webhook', events[0]).text;
  assert.match(webhook, /Updates waiting/i, 'webhook identifies waiting');
  assert.match(webhook, /application is open, or a protective condition is not met/);
  assert.match(webhook, /package log on the device names the reason/);
  assert.doesNotMatch(webhook, /waiting for applications to close/i);
  const mail = renderNotificationEmail(
    events[0],
    notificationEmailContext(f.store, f.tenant, events[0]),
  );
  assert.match(mail.subject, /waiting/i, 'waiting email identifies waiting');
  assert.doesNotMatch(mail.subject, /waiting for applications to close/i);
  assert.match(mail.text, /application is open, or a protective condition is not met/);
  assert.match(mail.text, /package log on the device names the reason/);
  assert.match(mail.text, /30 days/);
  assert.doesNotMatch(mail.text, /failing updates|devices failing/i);
  const historical = { ...events[0], resourceId: 'no-longer-retained' };
  assert.match(
    renderNotificationEmail(historical, notificationEmailContext(f.store, f.tenant, historical))
      .subject,
    /waiting/i,
    'retained event preserves historical waiting wording',
  );
  const digest = { ...events[0], type: 'digest', count: 1, counts: { 'update-health.issue': 1 } };
  assert.match(
    notificationPayload('webhook', digest).text,
    /Update health alerts: 1/,
    'mixed health digest avoids calling waiting a failure',
  );
  assert.match(
    renderNotificationEmail(digest, notificationEmailContext(f.store, f.tenant, digest)).text,
    /Update health alerts: 1/,
  );
});

test('review attention: zero-device waiting recovery hold raises no attention', (t) => {
  const f = fixture(t);
  f.set(8);
  f.set(0, 0);
  assert.equal(f.issues()[0].status, 'open', 'existing recovery hold is retained');
  assert.equal(f.issues()[0].deviceCount, 0);
  assert.equal(
    f.attention().filter((i) => i.kind === 'updateHealth').length,
    0,
    'waiting recovery hold stays out of attention',
  );
});
test('continuous waiting survives retry timestamps and ends on a complete success report', (t) => {
  const f = fixture(t);
  f.set(0);
  assert.equal(
    runningAppWaitingView(f.store, f.tenant, f.now())[0].deviceCount,
    2,
    'waiting is visible below threshold',
  );
  for (let i = 0; i < 8; i++) {
    f.advance(1);
    f.set(0);
  }
  assert.equal(
    runningAppWaitingView(f.store, f.tenant, f.now())[0].waitingDays,
    8,
    'continuous waiting population retains first observation',
  );
  assert.equal(f.issues()[0].waitingDays, 8, 'continuous waiting retains first observation');
  const eligibility = UpdateHealthFixes.prototype.eligibility.call({}, f.tenant, f.issues()[0]);
  assert.equal(eligibility.eligible, false, 'waiting never has an automatic fix');
  assert.equal(eligibility.autoEligible, false);
  f.set(0, 0);
  assert.equal(
    runningAppWaitingView(f.store, f.tenant, f.now()).length,
    0,
    'success clears waiting population',
  );
  f.set(0);
  assert.equal(
    runningAppWaitingView(f.store, f.tenant, f.now())[0].waitingDays,
    0,
    'new waiting starts a fresh interval',
  );
});
test('waiting populations disappear when their publication or report evidence is removed', (t) => {
  const f = fixture(t);
  f.set(8);
  f.store.remove('publication', 'pub');
  f.health.evaluate(f.tenant);
  assert.equal(
    runningAppWaitingView(f.store, f.tenant, f.now()).length,
    0,
    'unpublished waiting population is removed',
  );
  assert.equal(f.store.all('updateHealthWaiting').length, 0, 'orphaned waiting state is pruned');
  f.store.put('publication', {
    id: 'pub',
    tenantId: f.tenant.id,
    appId: 'app',
    recipeId: 'recipe',
    version: '2',
  });
  f.set(0);
  f.store.remove('deploymentTelemetry', 'telemetry');
  f.health.evaluate(f.tenant);
  assert.equal(
    runningAppWaitingView(f.store, f.tenant, f.now()).length,
    0,
    'deleted report cannot leave ghost waiting devices',
  );
});
test('report removal clears the waiting interval synchronously before any health evaluation', (t) => {
  const f = fixture(t),
    appId = 'eeeeeeee-1111-4222-8333-444444444444';
  const id = JSON.stringify([f.tenant.id, appId]);
  f.store.put('deploymentTelemetry', {
    id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId,
    devices: { rows: [], complete: true },
  });
  f.store.put('updateHealthWaiting', {
    id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId,
    devices: [{ deviceId: 'device', since: new Date(f.now() - 8 * day).toISOString() }],
  });
  const reporting = new DeviceReporting(
    f.store,
    {
      request() {
        throw Error('No network');
      },
    },
    { now: f.now },
  );
  const preview = reporting.deletionPreview(f.tenant, appId);
  reporting.remove(
    f.tenant,
    appId,
    { revision: preview.revision, expectedDirectoryId: f.tenant.directoryId, confirmAppId: appId },
    'admin',
  );
  assert.equal(
    f.store.get('updateHealthWaiting', id, f.tenant.id),
    null,
    'report removal resets continuous waiting immediately',
  );
});
