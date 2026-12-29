import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Notifications } from '../server/notifications.js';
import { notificationConfigFixture } from './notifications-fixture.js';
import { fixFixture } from './update-health-fixes-fixture.js';

function countHistory(store) {
  const counts = {
    updateHealthIssue: { reads: 0, parsed: 0 },
    updateHealthFix: { reads: 0, parsed: 0 },
  };
  const all = store.all.bind(store);
  store.all = (kind, ...args) => {
    const rows = all(kind, ...args);
    if (counts[kind]) {
      counts[kind].reads++;
      counts[kind].parsed += rows.length;
    }
    return rows;
  };
  return counts;
}

test('idle fix scheduling loads each history once and indexes previousId aliases', async (t) => {
  const f = fixFixture(t, 'auto-apply');
  f.store.remove('updateHealthIssue', f.issue.id);
  const count = 1000;
  f.store.transaction(() => {
    for (let n = 0; n < count; n++) {
      const issue = {
        ...f.issue,
        id: 'current-' + n,
        previousId: 'previous-' + n,
        fingerprint: 'fingerprint-' + n,
      };
      f.store.put('updateHealthIssue', issue);
      f.store.put('updateHealthFix', {
        id: 'fix-' + n,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        issueId: issue.previousId,
        issueFingerprint: issue.fingerprint,
        status: 'failed',
        createdAt: new Date(f.now()).toISOString(),
      });
    }
  });
  const counts = countHistory(f.store);
  await f.service.tick();
  assert.deepEqual(counts, {
    updateHealthIssue: { reads: 1, parsed: count },
    updateHealthFix: { reads: 1, parsed: count },
  });
  assert.equal(f.calls.length, 0);
});

test('notification observation is linear and skips unchanged health history', () => {
  const now = () => Date.parse('2026-10-02T12:00:00Z');
  const store = new Store(':memory:');
  try {
    const tenant = store.put('tenant', { id: 'fixture', directoryId: 'directory-1' });
    const service = new Notifications(store, {}, Buffer.alloc(32), { now });
    service.save(
      tenant.id,
      { ...notificationConfigFixture(), events: ['publication.succeeded'] },
      'fixture',
    );
    const count = 1000;
    store.transaction(() => {
      for (let n = 0; n < count; n++) {
        store.put('updateHealthIssue', {
          id: 'issue-' + n,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          status: 'dismissed',
          fingerprint: 'fingerprint-' + n,
        });
        store.put('updateHealthFix', {
          id: 'fix-' + n,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          issueId: 'issue-' + n,
          status: 'failed',
        });
      }
    });
    const counts = countHistory(store);
    service.observe(tenant);
    assert.deepEqual(counts, {
      updateHealthIssue: { reads: 1, parsed: count },
      updateHealthFix: { reads: 1, parsed: count },
    });
    service.observe(tenant);
    assert.equal(counts.updateHealthIssue.reads, 1);
    assert.equal(counts.updateHealthFix.reads, 1);
    assert.equal(store.all('notificationObservation').length, 2);
  } finally {
    store.close();
  }
});

test('notification indexes retain aliases, de-duplication and proposal expiry', () => {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const store = new Store(':memory:');
  try {
    const tenant = store.put('tenant', { id: 'fixture', directoryId: 'directory-1' });
    const service = new Notifications(store, {}, Buffer.alloc(32), { now });
    service.save(
      tenant.id,
      { ...notificationConfigFixture(), events: ['update-health.fix-pending'] },
      'fixture',
    );
    store.put('updateHealthIssue', {
      id: 'current',
      previousId: 'previous',
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      status: 'open',
      fingerprint: 'failure',
    });
    store.put('updateHealthFix', {
      id: 'fix',
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      issueId: 'previous',
      issueFingerprint: 'failure',
      status: 'proposed',
      expiresAt: new Date(clock + 10000).toISOString(),
    });
    service.observe(tenant);
    assert.equal(store.all('notificationEvent').length, 1);
    service.observe(tenant);
    assert.equal(store.all('notificationEvent').length, 1);
    clock += 10001;
    service.observe(tenant);
    const observed = store.all('notificationObservation').find((row) => row.sequence === 2);
    assert.equal(observed.value, '');
    const restarted = new Notifications(store, {}, Buffer.alloc(32), { now });
    restarted.observe(tenant);
    assert.equal(store.all('notificationEvent').length, 1);
  } finally {
    store.close();
  }
});
