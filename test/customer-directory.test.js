import test from 'node:test';
import assert from 'node:assert/strict';
import { profileFixture } from './profile-fixture.js';
const old = '11111111-1111-4111-8111-111111111111',
  next = '22222222-2222-4222-8222-222222222222',
  client = '33333333-3333-4333-8333-333333333333';
test('directory change preview counts only this customer’s currently visible records and exact confirmation gates saving', async () => {
  const f = await profileFixture();
  try {
    f.store.put('tenant', {
      id: 'a',
      name: 'A',
      directoryId: old,
      clientId: client,
      authType: 'certificate',
      certificateThumbprint: 'A'.repeat(40),
    });
    for (const kind of [
      'notificationConfig',
      'statusAutomation',
      'deploymentReportSchedule',
      'deploymentTelemetryHistory',
      'deploymentVersionObservation',
      'customerReportPolicy',
      'softwareDiscoverySnapshot',
      'riskMapping',
      'troubleshootingConfiguration',
    ]) {
      f.store.put(kind, { id: kind, tenantId: 'a', directoryId: old });
      f.store.put(kind, { id: kind + 'stale', tenantId: 'a', directoryId: next });
      f.store.put(kind, { id: kind + 'other', tenantId: 'b', directoryId: old });
    }
    const input = {
      name: 'A',
      directoryId: next,
      clientId: client,
      authType: 'certificate',
      certificateThumbprint: 'A'.repeat(40),
    };
    assert.equal((await f.api('/tenants/a', 'PUT', input)).status, 409);
    assert.equal(f.store.get('tenant', 'a').directoryId, old);
    const preview = await f.api('/tenants/a/directory-change-preview?directoryId=' + next);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.total, 9);
    assert.equal(preview.data.areas.filter((a) => a.count > 0).length, 7);
    assert.equal(
      preview.data.areas.find((a) => a.label === 'Report schedules and history').count,
      3,
    );
    assert.doesNotMatch(JSON.stringify(preview.data), /stale|other/);
    assert.equal(
      (await f.api('/tenants/a', 'PUT', { ...input, confirmDirectoryId: old })).status,
      409,
    );
    assert.equal(
      (
        await f.api('/tenants/a', 'PUT', {
          ...input,
          expectedDirectoryId: old,
          confirmDirectoryId: next,
        })
      ).status,
      200,
    );
    assert.equal(f.store.get('tenant', 'a').directoryId, next);
    f.store.put('user', { ...f.store.get('user', 'admin'), role: 'viewer' });
    assert.equal(
      (await f.api('/tenants/a/directory-change-preview?directoryId=' + old)).status,
      403,
    );
  } finally {
    await f.close();
  }
});
import { directoryChangePreview } from '../server/customer-directory.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
import { join } from 'node:path';
test('directory preview aggregates SQL counts without loading or parsing record bodies', () => {
  const store = new Store(join(tempDir('flytimp-directory-counts-'), 'factory.sqlite'));
  try {
    for (const kind of [
      'notificationConfig',
      'deploymentTelemetryHistory',
      'build',
      'futureDirectoryRecord',
    ]) {
      store.put(kind, {
        id: kind,
        tenantId: 'a',
        directoryId: old,
        payload: 'x'.repeat(1024 * 1024),
      });
      store.put(kind, { id: kind + 'stale', tenantId: 'a', directoryId: next });
      store.put(kind, { id: kind + 'other', tenantId: 'b', directoryId: old });
    }
    store.put('build', { id: 'unbound', tenantId: 'a' });
    store.all = () => assert.fail('Directory counts must not load or parse record bodies');
    const result = directoryChangePreview(store, { id: 'a', name: 'A', directoryId: old }, next);
    assert.equal(result.total, 4);
    assert.equal(result.areas.find((a) => a.label === 'Notifications').count, 1);
    assert.equal(result.areas.find((a) => a.label === 'Report schedules and history').count, 1);
    assert.equal(
      result.areas.find((a) => a.label === 'Additional directory-bound records').count,
      2,
    );
    assert.equal(
      directoryChangePreview(store, { id: 'a', name: 'A', directoryId: old }, old).total,
      0,
    );
    store.put('riskMapping', { id: 'explicit-null', tenantId: 'local', directoryId: null });
    store.put('build', { id: 'local-unbound', tenantId: 'local' });
    assert.equal(
      directoryChangePreview(store, { id: 'local', name: 'Local', directoryId: null }, next).total,
      1,
    );
  } finally {
    store.close();
  }
});

test('customer list includes the recorded expiry of the connection certificate', async () => {
  const f = await profileFixture();
  try {
    const thumbprint = 'B'.repeat(40),
      notAfter = '2027-03-01T00:00:00.000Z';
    f.store.put('tenant', {
      id: 'cert',
      name: 'Certificate customer',
      directoryId: old,
      clientId: client,
      authType: 'certificate',
      certificateThumbprint: thumbprint.toLowerCase(),
    });
    f.store.put('credentialCertificate', { id: thumbprint, notAfter });
    const listed = (await f.api('/tenants')).data.find((t) => t.id === 'cert');
    assert.equal(listed.certificateNotAfter, notAfter);
    f.store.remove('credentialCertificate', thumbprint);
    const without = (await f.api('/tenants')).data.find((t) => t.id === 'cert');
    assert.equal(Object.hasOwn(without, 'certificateNotAfter'), false);
  } finally {
    await f.close();
  }
});
