import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Authentication } from '../server/auth.js';
import { PlatformUpdates, updateBlockers, writeUpdateState } from '../server/platform-updates.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

const epoch = Date.parse('2030-01-02T12:00:00Z');

test('auth session creation, idle expiry, and absolute expiry use the store clock', (t) => {
  let time = epoch;
  const store = new Store(':memory:', { now: () => time });
  t.after(() => store.close());
  const auth = new Authentication({ store, key: Buffer.alloc(32) });
  const user = store.put('user', { id: 'admin', role: 'admin' });
  store.put('authPolicy', { id: 'console', idleMinutes: 2, absoluteMinutes: 3 });
  auth.issue({ headers: {}, secure: true }, { cookie() {} }, user, null);
  const [session] = store.all('session');
  assert.equal(session.createdAt, epoch);
  assert.equal(session.idleExpires, epoch + 120000);
  assert.equal(session.expires, epoch + 180000);

  time = epoch + 120001;
  assert.equal(auth.sessionValid(session), false);
  time = epoch + 90000;
  assert.equal(auth.sessionValid(session), true);
  auth.touch(session);
  const refreshed = store.get('session', session.id);
  assert.equal(refreshed.idleExpires, epoch + 180000);
  time = epoch + 180001;
  assert.equal(auth.sessionValid(refreshed), false);
});

test('platform update preparation expires reviewed releases after one clock hour', async (t) => {
  const root = tempDir('flytimp-update-clock-');
  let time = epoch + 3600001;
  const store = new Store(':memory:', { now: () => time });
  t.after(() => store.close());
  const updater = new PlatformUpdates(store, {}, {}, root, root, '1.0.0', {
    supported: true,
    launch: async () => {},
  });
  store.put('platformUpdateCheck', {
    id: 'current',
    checkedAt: '2030-01-02T12:00:00.000Z',
    candidate: { version: '1.1.0', key: 'reviewed' },
  });
  await assert.rejects(updater.prepare('admin', 'reviewed'), /Check for updates again/);
  time--;
  await updater.prepare('admin', 'reviewed');
  assert.equal(updater.record().createdAt, '2030-01-02T13:00:00.000Z');
});

test('platform update blockers release expired notification leases at the clock boundary', (t) => {
  let time = epoch;
  const store = new Store(':memory:', { now: () => time });
  t.after(() => store.close());
  store.put('notificationOutbox', { id: 'lease', status: 'sending', leaseUntil: epoch + 1 });
  assert.deepEqual(updateBlockers(store, {}, {}), ['Wait for notification delivery.']);
  time++;
  assert.deepEqual(updateBlockers(store, {}, {}), []);
});

test('platform monitor grant issuance and pruning share the session clock', (t) => {
  const root = tempDir('flytimp-monitor-clock-'),
    operationId = '11111111-2222-4333-8444-555555555555';
  let time = epoch;
  const store = new Store(':memory:', { now: () => time });
  t.after(() => store.close());
  const updater = new PlatformUpdates(store, {}, {}, root, root, '1.0.0', { supported: true });
  const directory = join(updater.folder, operationId),
    runnerTools = join(directory, 'runner', 'tools');
  mkdirSync(runnerTools, { recursive: true });
  writeFileSync(join(runnerTools, 'platform-update-monitor.mjs'), '// fixture');
  const record = { id: 'current', operationId, phase: 'prepared' };
  store.put('platformUpdate', record);
  writeUpdateState(join(directory, 'state.json'), record);
  const auth = new Authentication({ store, key: Buffer.alloc(32) });
  updater.authentication = auth;
  const user = store.put('user', { id: 'admin', role: 'admin' });
  const req = { headers: {}, user, secure: true };
  auth.issue(req, { cookie() {} }, user, null);
  const [session] = store.all('session');
  const response = { cookie: (_name, _value, options) => (response.maxAge = options.maxAge) };
  assert.equal(updater.issueMonitorGrant({ ...req, session }, response, operationId), true);
  assert.equal(response.maxAge, session.idleExpires - epoch);

  time = session.idleExpires;
  updater.pruneMonitorGrants();
  assert.deepEqual(
    JSON.parse(readFileSync(join(directory, 'monitor-access.json'), 'utf8')).grants,
    [],
  );
  assert.equal(updater.issueMonitorGrant({ ...req, session }, response, operationId), false);
});
