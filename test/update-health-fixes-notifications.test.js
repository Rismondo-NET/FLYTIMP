import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Notifications, notificationEvents, notificationPayload } from '../server/notifications.js';
import { notificationEmailContext, renderNotificationEmail } from '../server/notification-email.js';
import { Attention } from '../server/attention.js';
import { notificationFixture, notificationConfigFixture } from './notifications-fixture.js';
import { fixFixture } from './update-health-fixes-fixture.js';

test('proposed and applied fixes notify once by observation, with safe payloads and truthful email', (t) => {
  const f = fixFixture(t),
    transport = notificationFixture();
  const service = new Notifications(f.store, transport.graph, randomBytes(32), {
    ...transport.options,
    now: f.now,
  });
  assert.ok(service.config(f.tenant.id).events.includes('update-health.fix-pending'));
  assert.ok(service.config(f.tenant.id).events.includes('update-health.fix-applied'));
  service.save(f.tenant.id, notificationConfigFixture({ events: notificationEvents }), 'admin');
  const fix = f.propose();
  service.observe(f.tenant);
  service.observe(f.tenant);
  let events = f.store
    .all('notificationEvent', f.tenant.id)
    .filter((event) => event.type.startsWith('update-health.fix-'));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'update-health.fix-pending');
  assert.equal(events[0].resourceId, fix.id);
  f.service.approve(f.tenant, fix.id, 'operator', f.expected);
  service.observe(f.tenant);
  const approved = f.store.get('updateHealthFix', fix.id);
  f.store.put('updateHealthFix', {
    ...approved,
    status: 'applied',
    autoApproved: true,
    appliedAt: new Date(f.now()).toISOString(),
    error: 'SECRET-raw-error',
  });
  service.observe(f.tenant);
  service.observe(f.tenant);
  events = f.store
    .all('notificationEvent', f.tenant.id)
    .filter((event) => event.type.startsWith('update-health.fix-'));
  assert.equal(events.length, 2);
  for (const event of events) {
    const payload = notificationPayload('webhook', event);
    assert.equal(payload.fixId, fix.id);
    assert.equal(payload.evidenceLabel, 'intune-reported');
    assert.match(payload.text, /Open Update health/);
    assert.doesNotMatch(JSON.stringify(payload), /SECRET|fingerprint-a|changes|sampleDevices/);
    const context = notificationEmailContext(f.store, f.tenant, event);
    const mail = renderNotificationEmail(event, context);
    assert.match(mail.html, /Example application/);
    assert.match(mail.html, /intune-reported/);
    assert.match(mail.text, /Evidence collected/);
    assert.doesNotMatch(mail.html, /SECRET|fingerprint-a/);
    if (event.type.endsWith('applied')) {
      assert.match(mail.text, /Automatic/);
      assert.match(mail.text, /does not confirm device recovery/);
    }
  }
});

test('Home approval and ineffective items are directory and fingerprint bound and open Update health', (t) => {
  const f = fixFixture(t),
    fix = f.propose(),
    attention = new Attention(f.store, { now: f.now });
  let items = attention
    .forTenant(f.tenant.id)
    .filter((item) => item.id.startsWith('update-health-fix:'));
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Fix needs approval');
  assert.equal(items[0].severity, 'warning');
  assert.equal(items[0].action.page, 'update-health');
  f.store.put('updateHealthIssue', {
    ...f.issue,
    fixIneffective: true,
    fixAppliedAt: new Date(f.now()).toISOString(),
  });
  assert.equal(
    attention
      .forTenant(f.tenant.id)
      .filter((item) => item.title === 'The fix did not resolve the failures').length,
    1,
  );
  f.store.put('updateHealthIssue', { ...f.issue, fingerprint: 'other' });
  assert.equal(
    attention.forTenant(f.tenant.id).filter((item) => item.title === 'Fix needs approval').length,
    0,
  );
  f.store.put('updateHealthIssue', f.issue);
  f.store.put('tenant', { ...f.tenant, directoryId: 'other' });
  assert.equal(
    attention.forTenant(f.tenant.id).filter((item) => item.kind === 'updateHealth').length,
    0,
  );
});

test('saved notification selections remain unchanged and stale directories cannot emit or expose fix context', (t) => {
  const f = fixFixture(t),
    transport = notificationFixture();
  const service = new Notifications(f.store, transport.graph, randomBytes(32), {
    ...transport.options,
    now: f.now,
  });
  const config = notificationConfigFixture({ events: ['update-health.issue'] });
  service.save(f.tenant.id, config, 'admin');
  f.propose();
  service.observe(f.tenant);
  assert.deepEqual(service.config(f.tenant.id).events, config.events);
  assert.equal(
    f.store.all('notificationEvent').filter((event) => event.type.startsWith('update-health.fix-'))
      .length,
    0,
  );
  service.save(f.tenant.id, { ...config, events: notificationEvents }, 'admin');
  const other = { ...f.tenant, directoryId: 'other' };
  f.store.put('tenant', other);
  service.observe(other);
  assert.equal(
    f.store.all('notificationEvent').filter((event) => event.type.startsWith('update-health.fix-'))
      .length,
    0,
  );
  const fix = f.store.all('updateHealthFix')[0];
  const context = notificationEmailContext(f.store, other, {
    type: 'update-health.fix-applied',
    resourceId: fix.id,
  });
  assert.equal(
    context.facts.some(([key]) => key === 'Application' || key === 'Evidence'),
    false,
  );
});

test('fix observations survive retention and reopening without duplicate notifications and support digest selection', (t) => {
  const f = fixFixture(t),
    transport = notificationFixture(),
    key = randomBytes(32);
  const service = new Notifications(f.store, transport.graph, key, {
    ...transport.options,
    now: f.now,
  });
  service.save(
    f.tenant.id,
    notificationConfigFixture({
      events: ['update-health.fix-pending', 'update-health.fix-applied'],
      digest: { enabled: true, time: '09:00' },
    }),
    'admin',
  );
  f.propose();
  service.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent')[0].digestPending, true);
  for (let n = 0; n < 205; n++)
    f.store.put('notificationObservation', {
      id: 'fixture-observation-' + n,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      value: '',
      createdAt: new Date(f.now()).toISOString(),
    });
  const observation = f.store.all('notificationObservation').find((record) => record.value);
  f.store.put('notificationObservation', {
    ...observation,
    createdAt: '2020-01-01T00:00:00Z',
    updatedAt: '2020-01-01T00:00:00Z',
  });
  service.retain(f.tenant);
  assert.ok(f.store.get('notificationObservation', observation.id));
  const restarted = new Notifications(f.store, transport.graph, key, {
    ...transport.options,
    now: f.now,
  });
  restarted.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent').length, 1);
});
