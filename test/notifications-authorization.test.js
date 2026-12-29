import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Store } from '../server/store.js';
import { Notifications, postNotification } from '../server/notifications.js';
import { notificationConfigFixture } from './notifications-fixture.js';

async function sendingFixture(t, type, isTest = false) {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'fixture', directoryId: 'directory-1' });
  const sends = [];
  let release, signal;
  const started = new Promise((resolve) => {
    signal = resolve;
  });
  const wait = () =>
    new Promise((resolve) => {
      release = resolve;
      signal();
    });
  const graph = {
    request: async (_tenant, _path, _method, _body, options) => {
      await wait();
      options.beforeWrite();
      sends.push(type);
    },
  };
  const service = new Notifications(store, graph, Buffer.alloc(32), {
    now,
    post: (url, payload, eventId, options) =>
      postNotification(url, payload, eventId, {
        ...options,
        resolve: wait,
        request: (_url, _options, callback) => {
          sends.push(type);
          const req = new EventEmitter();
          req.end = () => queueMicrotask(() => callback({ statusCode: 204, resume() {} }));
          req.destroy = () => {};
          return req;
        },
      }),
  });
  const config = notificationConfigFixture({
    destinations: [
      {
        id: 'destination',
        name: 'Fixture destination',
        type,
        enabled: true,
        ...(type === 'email'
          ? { sender: 'sender@example.com', recipients: ['ops@example.com'] }
          : { url: 'https://notifications.example.com/hook' }),
      },
    ],
  });
  service.save(tenant.id, config, 'fixture');
  if (isTest) service.test(tenant.id, 'destination', 'fixture');
  else service.emit(tenant.id, 'publication.succeeded', 'event-1');
  const row = store.all('notificationOutbox')[0];
  const delivery = service.deliver(row);
  await started;
  return {
    store,
    service,
    tenant,
    config,
    row,
    sends,
    delivery,
    advance: (ms) => {
      clock += ms;
    },
    release: () => release([{ address: '8.8.8.8', family: 4 }]),
  };
}

for (const transport of ['webhook', 'teams', 'slack', 'email']) {
  for (const change of ['disable', 'destination', 'directory', 'lease', 'expiry', 'status'])
    test(transport + ' rechecks ' + change + ' immediately before submission', async (t) => {
      const f = await sendingFixture(t, transport);
      if (change === 'disable')
        f.service.save(f.tenant.id, { ...f.config, enabled: false }, 'fixture');
      if (change === 'destination')
        f.service.save(
          f.tenant.id,
          {
            ...f.config,
            destinations: [
              {
                ...f.config.destinations[0],
                ...(transport === 'email'
                  ? { recipients: ['changed@example.com'] }
                  : { url: 'https://notifications.example.com/replacement' }),
              },
            ],
          },
          'fixture',
        );
      if (change === 'directory')
        f.store.put('tenant', { ...f.tenant, directoryId: 'directory-2' });
      if (['lease', 'status'].includes(change)) {
        const row = f.store.get('notificationOutbox', f.row.id);
        f.store.put('notificationOutbox', {
          ...row,
          ...(change === 'lease'
            ? { attempts: row.attempts + 1, leaseUntil: row.leaseUntil + 1000 }
            : { status: 'cancelled' }),
        });
      }
      if (change === 'expiry') f.advance(120000);
      f.release();
      await f.delivery;
      assert.equal(f.sends.length, 0);
      const current = f.store.get('notificationOutbox', f.row.id);
      assert.equal(
        current.status,
        ['destination', 'directory', 'status'].includes(change)
          ? 'cancelled'
          : change === 'lease'
            ? 'sending'
            : 'pending',
      );
      if (change === 'lease') assert.equal(current.attempts, 2);
      if (change === 'disable') assert.equal(current.attempts, 0);
    });

  test(
    transport + ' keeps the configured-test exception when notifications are disabled',
    async (t) => {
      const f = await sendingFixture(t, transport, true);
      f.service.save(f.tenant.id, { ...f.config, enabled: false }, 'fixture');
      f.release();
      await f.delivery;
      assert.equal(f.sends.length, 1);
      assert.equal(f.store.get('notificationOutbox', f.row.id).status, 'accepted');
    },
  );
}
