import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';
import { Store } from '../server/store.js';
import { Notifications } from '../server/notifications.js';
import { notificationFixture, notificationConfigFixture } from './notifications-fixture.js';
import {
  emailEvents,
  notificationEmailContext,
  notificationConsoleUrl,
  renderNotificationEmail,
} from '../server/notification-email.js';
import { tempDir } from './temp.js';
import { Graph } from '../server/graph.js';

function fixture(t) {
  const store = new Store(join(tempDir('flytimp-mail-'), 'fixture.sqlite'));
  t.after(() => store.close());
  const tenant = {
    id: 'a',
    name: 'Northwind IT',
    directoryId: 'directory-a',
    settings: { companyName: 'Northwind', psadtBranding: { accentColor: '#336699' } },
  };
  store.put('tenant', tenant);
  store.put('tenant', { id: 'b', name: 'Other customer' });
  store.put('authPolicy', { id: 'console', publicUrl: 'https://console.example.com:8443' });
  return { store, tenant };
}
test('a content refresh that waits for a decision needs attention', () => {
  assert.deepEqual(emailEvents['content-refresh.failed'].slice(0, 2), [
    'Published content refresh needs attention',
    'Needs attention',
  ]);
  assert.doesNotMatch(emailEvents['content-refresh.failed'].join(' '), /stopped/);
});
test('all email types render branded HTML, readable context, inline PNG and authenticated customer links', (t) => {
  const { store, tenant } = fixture(t);
  for (const type of Object.keys(emailEvents)) {
    const event = {
      type,
      id: 'event-1',
      tenantId: 'a',
      occurredAt: '2026-09-20T12:00:00Z',
      count: 4,
      counts: { 'publication.succeeded': 3, 'publication.failed': 1 },
    };
    const mail = renderNotificationEmail(
      event,
      notificationEmailContext(store, tenant, event, 'Europe/Berlin'),
    );
    assert.match(mail.subject, /Northwind IT/);
    assert.match(mail.html, /Northwind/);
    assert.match(mail.html, /20 Sept 2026|20 Sep 2026/);
    assert.match(mail.html, /Europe\/Berlin/);
    assert.match(mail.html, /Open in FLYTIMP/);
    assert.match(mail.html, /customer=a/);
    assert.equal(mail.attachments[0].isInline, true);
    assert.equal(mail.attachments[0].contentId, 'flytimp-brand');
    assert.ok(!mail.html.includes('http://'));
    assert.match(mail.text, /Event reference: event-1/);
  }
});

test('publication email recognises the real wrapped Graph timeout without exposing its cause', async (t) => {
  const now = () => Date.parse('2026-11-11T12:00:00Z');
  const store = new Store(join(tempDir('flytimp-mail-graph-'), 'fixture.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'a', name: 'Test customer' });
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  t.mock.method(globalThis, 'fetch', async () => {
    throw new DOMException('private cause', 'TimeoutError');
  });
  let caught;
  try {
    await graph.request(tenant, '/groups');
  } catch (error) {
    caught = error;
  }
  const job = store.put('job', { tenantId: tenant.id, error: caught.message, code: caught.code });
  const context = notificationEmailContext(store, tenant, {
    type: 'publication.failed',
    resourceId: job.id,
    occurredAt: new Date(now()).toISOString(),
  });
  assert.equal(
    context.failure,
    'The service could not be reached reliably. Check connectivity and retry the job.',
  );
});
test('names are escaped, resource resolution stays inside the customer, and raw errors never leave in email', (t) => {
  const { store, tenant } = fixture(t);
  store.put('recipe', {
    id: 'app-a',
    tenantId: 'a',
    name: 'Editor <script>oops</script>',
    profileName: 'Corporate',
  });
  store.put('job', {
    id: 'job-a',
    tenantId: 'a',
    payload: { recipeId: 'app-a' },
    error: '403 Forbidden; access_token=do-not-send-this',
  });
  const event = {
    type: 'publication.failed',
    id: 'evt',
    tenantId: 'a',
    resourceId: 'job-a',
    occurredAt: '2026-09-20T12:00:00Z',
  };
  let mail = renderNotificationEmail(event, notificationEmailContext(store, tenant, event));
  assert.match(mail.html, /Editor &lt;script&gt;/);
  assert.match(mail.html, /Corporate/);
  assert.match(mail.html, /Graph permissions/);
  assert.ok(!mail.html.includes('<script>'));
  assert.ok(!mail.html.includes('do-not-send-this'));
  store.put('job', {
    id: 'job-b',
    tenantId: 'b',
    payload: { recipeId: 'app-a' },
    error: 'other-customer-secret',
  });
  const foreign = { ...event, resourceId: 'job-b' };
  mail = renderNotificationEmail(foreign, notificationEmailContext(store, tenant, foreign));
  assert.ok(!mail.html.includes('Editor'));
  assert.ok(!mail.html.includes('other-customer-secret'));
});
test('missing URL, deleted resources and invalid branding have useful safe fallbacks', (t) => {
  const { store, tenant } = fixture(t);
  store.put('authPolicy', { id: 'console', publicUrl: 'https://user:password@evil.example/path' });
  tenant.settings.psadtBranding = { logoBase64: 'bad', accentColor: 'red;" onload="alert(1)' };
  const event = {
    type: 'publication.failed',
    id: 'evt',
    tenantId: 'a',
    resourceId: 'deleted',
    occurredAt: 'invalid',
  };
  const context = notificationEmailContext(store, tenant, event, 'invalid');
  const mail = renderNotificationEmail(event, context);
  assert.match(mail.html, /Time unavailable/);
  assert.match(mail.html, /usual FLYTIMP address/);
  assert.ok(!mail.html.includes('href='));
  assert.equal(context.accent, '#b8e600');
  assert.ok(Buffer.from(mail.attachments[0].contentBytes, 'base64').length > 100);
  for (const bad of [
    'javascript:alert(1)',
    'http://example.com',
    'https://example.com/path',
    'https://example.com/?return=evil',
    'https://example.com/#evil',
  ])
    assert.equal(notificationConsoleUrl(bad, 'a', 'notifications'), null);
});
test('transition notices show the stored source and target versions', (t) => {
  const { store, tenant } = fixture(t);
  store.put('versionTransition', {
    id: 'transition-a',
    tenantId: 'a',
    sourceVersion: '1.2.0',
    targetVersion: '2.0.0',
  });
  const event = {
    type: 'version.transition',
    id: 'event',
    tenantId: 'a',
    resourceId: 'transition-a',
    occurredAt: '2026-09-20T12:00:00Z',
    outcome: 'completed',
  };
  const mail = renderNotificationEmail(event, notificationEmailContext(store, tenant, event));
  assert.match(mail.text, /Version change: 1\.2\.0 → 2\.0\.0/);
});
test('preview sends nothing and actual delivery reuses the HTML renderer', async (t) => {
  const { store, tenant } = fixture(t),
    transport = notificationFixture(),
    service = new Notifications(store, transport.graph, randomBytes(32), transport.options);
  service.save(
    tenant.id,
    notificationConfigFixture({
      destinations: [
        {
          id: 'mail',
          name: 'Mail',
          type: 'email',
          sender: 'sender@example.com',
          recipients: ['ops@example.com'],
          enabled: true,
        },
      ],
    }),
    'admin',
  );
  const preview = service.preview('a', 'publication.failed');
  assert.match(preview.html, /data:image\/png;base64,/);
  assert.match(preview.html, /Example application/);
  assert.equal(transport.sends.length, 0);
  assert.equal(store.all('notificationOutbox').length, 0);
  assert.throws(() => service.preview('a', 'unknown'));
  service.emit('a', 'publication.failed', 'test');
  await service.tick();
  assert.equal(transport.sends.length, 1);
  const mail = transport.sends[0].body.message;
  assert.equal(mail.body.contentType, 'HTML');
  assert.equal(mail.attachments[0].isInline, true);
  assert.match(mail.body.content, /Northwind IT/);
  assert.equal(mail.internetMessageHeaders[0].name, 'x-flytimp-event-id');
});
test('email navigation survives an SSO redirect but cannot choose unauthorized customers or arbitrary URLs', () => {
  const saved = new Map(),
    context = {
      location: { search: '?notification=1&customer=a', hash: '#rings' },
      URLSearchParams,
      Date,
      sessionStorage: {
        setItem: (k, v) => saved.set(k, v),
        getItem: (k) => saved.get(k),
        removeItem: (k) => saved.delete(k),
      },
    };
  vm.createContext(context);
  vm.runInContext(
    readFileSync(new URL('../public/notification-navigation.js', import.meta.url), 'utf8'),
    context,
  );
  context.location = { search: '', hash: '' };
  assert.equal(vm.runInContext('takeNotificationNavigation([{id:"a"}]).route', context), 'rings');
  assert.equal(saved.size, 0);
  context.location = { search: '?notification=1&customer=b', hash: '#rings' };
  vm.runInContext('rememberNotificationNavigation()', context);
  assert.equal(vm.runInContext('takeNotificationNavigation([{id:"a"}]).denied', context), true);
  context.location = { search: '?notification=1&customer=a', hash: '#https://evil.example' };
  vm.runInContext('rememberNotificationNavigation()', context);
  assert.equal(saved.size, 0);
});

test('every rendered email destination restores the customer after sign-in', (t) => {
  const { store, tenant } = fixture(t);
  const saved = new Map();
  const context = vm.createContext({
    URLSearchParams,
    Date: class extends Date {
      static now() {
        return Date.parse('2026-10-08T12:00:00Z');
      }
    },
    location: { search: '', hash: '' },
    sessionStorage: {
      setItem: (key, value) => saved.set(key, value),
      getItem: (key) => saved.get(key),
      removeItem: (key) => saved.delete(key),
    },
  });
  vm.runInContext(
    readFileSync(new URL('../public/notification-navigation.js', import.meta.url), 'utf8'),
    context,
  );
  for (const [type, waiting] of [
    ...Object.keys(emailEvents).map((type) => [type, false]),
    ['update-health.issue', true],
    ['unrecognized.event', false],
  ]) {
    const event = { type, tenantId: tenant.id, occurredAt: '2026-10-08T12:00:00Z' };
    const mail = renderNotificationEmail(event, {
      ...notificationEmailContext(store, tenant, event),
      waiting,
    });
    const link = new URL(mail.text.match(/^Open in FLYTIMP: (.+)$/m)[1]);
    context.location = link;
    context.rememberNotificationNavigation();
    context.location = { search: '', hash: '' };
    const target = context.takeNotificationNavigation([tenant]);
    assert.equal(target?.customer, tenant.id, type);
    assert.equal(target.route, link.hash.slice(1), type);
  }
});
