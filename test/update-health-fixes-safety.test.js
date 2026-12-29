import test from 'node:test';
import assert from 'node:assert/strict';
import { liveFixFixture } from './update-health-fixes-safety-fixture.js';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { registerPackageRevisions } from '../server/package-revisions.js';

test('automatic fixes refuse newer live versions before reviewing ordinary publications', async (t) => {
  const f = await liveFixFixture(t);
  f.app.displayVersion = '9.0';
  await assert.rejects(f.service.preview(f.tenant, f.build.id, f.publication.id), {
    status: 409,
    message: /Review the current publication again/,
  });
  const fix = f.fixes.propose(f.tenant, f.issue.id, 'fixture');
  await f.fixes.tick();
  assert.equal(f.store.get('updateHealthFix', fix.id).status, 'failed');
  assert.equal(f.app.committedContentVersion, '1');
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.calls.length, 0);
});

for (const phase of ['upload', 'activation'])
  test('version drift during ' + phase + ' prevents activation', async (t) => {
    const f = await liveFixFixture(t);
    const fix = f.fixes.propose(f.tenant, f.issue.id, 'fixture');
    await f.fixes.tick();
    const queued = f.store.get('updateHealthFix', fix.id);
    if (phase === 'upload') {
      const runner = f.worker.runner;
      f.worker.runner = async (...args) => {
        const result = await runner(...args);
        f.app.displayVersion = '9.0';
        return result;
      };
    } else {
      const request = f.graph.request;
      f.graph.request = async (tenant, path, method = 'GET', body, options) => {
        if (method === 'PATCH') f.app.displayVersion = '9.0';
        return request(tenant, path, method, body, options);
      };
    }
    await f.worker.run(f.store.get('job', queued.publishJobId));
    const failed = f.store.get('job', queued.publishJobId);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /Review the current publication again/);
    assert.equal(f.app.committedContentVersion, '1');
    assert.equal(f.graph.writes.length, 0);
  });

test('live version participates in the remote review fingerprint', async (t) => {
  const f = await liveFixFixture(t);
  const before = await f.service.snapshot(f.tenant, f.app.id);
  f.app.displayVersion = '9.0';
  const after = await f.service.snapshot(f.tenant, f.app.id);
  assert.notEqual(after.revision, before.revision);
});

async function failedActivation(t) {
  const f = await liveFixFixture(t);
  const fix = f.fixes.propose(f.tenant, f.issue.id, 'fixture');
  await f.fixes.tick();
  const publishing = f.store.get('updateHealthFix', fix.id);
  const request = f.graph.request;
  let failRead = false;
  f.graph.request = async (tenant, path, method = 'GET', ...args) => {
    if (failRead && method === 'GET') {
      failRead = false;
      throw Object.assign(Error('Verification unavailable'), { status: 503 });
    }
    const result = await request(tenant, path, method, ...args);
    if (method === 'PATCH') failRead = true;
    return result;
  };
  await f.worker.run(f.store.get('job', publishing.publishJobId));
  await f.fixes.tick();
  assert.equal(f.app.committedContentVersion, '2');
  assert.equal(f.store.get('job', publishing.publishJobId).status, 'failed');
  assert.equal(f.store.get('updateHealthFix', fix.id).status, 'failed');
  assert.throws(
    () => f.service.assertAvailable(f.tenant.id, f.app.id),
    /Finish the package update/,
  );
  return { ...f, fix, jobId: publishing.publishJobId };
}

test('the Cancel route records recovered active content as recovery', async (t) => {
  const f = await failedActivation(t);
  const routes = new Map();
  registerPackageRevisions(
    { get() {}, post: (path, handler) => routes.set(path, handler) },
    f.service,
  );
  let result;
  await routes.get('/jobs/:id/cancel-update')(
    { tenant: f.tenant, params: { id: f.jobId }, user: { id: 'operator' } },
    {
      json: (job) => {
        result = job;
      },
    },
  );
  assert.equal(result.status, 'recovered');
  assert.equal(f.store.events(f.tenant.id)[0].action, 'publication.update.recovered');
  assert.equal(f.graph.writes.length, 1);
});

for (const action of ['continue', 'cancel'])
  test(action + ' recovers already-active content for a terminal 0.41.0 fix', async (t) => {
    const f = await failedActivation(t);
    // The recovery path is read-only even after automatic authorization is revoked.
    const sub = f.store.all('subscription', f.tenant.id)[0];
    f.store.put('subscription', { ...sub, paused: true, autoPublish: false });
    f.advance(8 * 86400000);
    if (action === 'continue') await f.worker.run(f.service.retry(f.tenant, f.jobId, 'operator'));
    else await f.service.cancel(f.tenant, f.jobId);
    const job = f.store.get('job', f.jobId);
    assert.equal(job.status, 'recovered', job.error);
    assert.equal(f.store.get('updateHealthFix', f.fix.id).status, 'applied');
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
    assert.equal(f.store.get('publication', f.publication.id).buildHistory.length, 1);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.calls.length, 1);
    assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, f.app.id));
  });

for (const change of ['directory', 'integrity', 'fields', 'inactive'])
  test('terminal fix recovery keeps the ' + change + ' guard', async (t) => {
    const f = await failedActivation(t);
    if (change === 'directory')
      f.store.put('tenant', { ...f.tenant, directoryId: 'other-directory' });
    if (change === 'integrity') writeFileSync(f.build.packagePath, 'corrupt');
    if (change === 'fields') f.app.installCommandLine = 'changed';
    if (change === 'inactive') f.app.committedContentVersion = '1';
    if (change === 'directory') {
      const read = t.mock.method(f.graph, 'request', () =>
        assert.fail('Read in a different directory'),
      );
      const job = await f.service.cancel({ ...f.tenant, directoryId: 'other-directory' }, f.jobId);
      assert.equal(job.status, 'cancelled');
      assert.match(job.error, /Intune state unknown at cancel/);
      assert.equal(read.mock.callCount(), 0);
    } else {
      f.advance(6 * 60 * 60_000);
      await f.worker.run(f.service.retry(f.tenant, f.jobId, 'operator'));
      assert.equal(f.store.get('job', f.jobId).status, 'failed');
      f.advance(change === 'integrity' ? 5 * 60_000 : 6 * 60 * 60_000);
      await f.service.recovery.sweep();
      assert.equal(f.store.get('job', f.jobId).status, 'cancelled');
    }
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
    assert.equal(f.graph.writes.length, 1);
  });

function excludeInstallation(f, mode) {
  const install = f.store.put('publication', { ...f.publication, updatesOnly: false });
  const update = f.store.put('publication', {
    ...f.publication,
    id: 'update-publication',
    appId: randomUUID(),
    updatesOnly: true,
    createdAt: new Date(f.now()).toISOString(),
  });
  const sub = f.store.all('subscription', f.tenant.id)[0];
  f.store.put('subscription', {
    ...sub,
    ...(mode === 'inherit'
      ? {
          assignmentMode: 'inherit',
          inheritFromPublicationId: update.id,
          inheritanceBehavior: 'preserve',
        }
      : { assignmentMode: 'rings', updatePurpose: 'update' }),
  });
  return { install, update };
}

for (const mode of ['inherit', 'rings']) {
  test(mode + ' scope retains an Installation proposal for explicit approval', async (t) => {
    const f = await liveFixFixture(t);
    excludeInstallation(f, mode);
    const fix = f.fixes.propose(f.tenant, f.issue.id, 'fixture');
    assert.equal(fix.status, 'proposed');
    assert.equal(fix.autoApproved, false);
    assert.match(fix.autoReason, /outside.*automatic publishing scope/);
    await f.fixes.tick();
    assert.equal(f.store.all('job', f.tenant.id).length, 0);
    f.fixes.approve(f.tenant, fix.id, 'operator', {
      expectedDirectoryId: f.tenant.directoryId,
      expectedFingerprint: f.issue.fingerprint,
      expectedRevision: fix.revision,
    });
    await f.fixes.tick();
    const publishing = f.store.get('updateHealthFix', fix.id);
    await f.worker.run(f.store.get('job', publishing.publishJobId));
    assert.equal(f.store.get('updateHealthFix', fix.id).status, 'applied');
    assert.equal(f.graph.writes.length, 1);
  });

  for (const phase of ['execution', 'queued', 'activation'])
    test(mode + ' scope is rechecked at ' + phase, async (t) => {
      const f = await liveFixFixture(t);
      f.store.put('publication', { ...f.publication, updatesOnly: false });
      const fix = f.fixes.propose(f.tenant, f.issue.id, 'fixture');
      assert.equal(fix.autoApproved, true);
      if (phase !== 'execution') await f.fixes.tick();
      const publishing = f.store.get('updateHealthFix', fix.id);
      if (publishing.publishJobId)
        assert.equal(f.store.get('job', publishing.publishJobId).origin, 'automatic');
      if (phase === 'activation') {
        const runner = f.worker.runner;
        f.worker.runner = async (...args) => {
          const result = await runner(...args);
          excludeInstallation(f, mode);
          return result;
        };
        await f.worker.run(f.store.get('job', publishing.publishJobId));
      } else excludeInstallation(f, mode);
      if (phase === 'queued')
        assert.equal(f.fixes.publishJobBlocked(f.store.get('job', publishing.publishJobId)), true);
      await f.fixes.tick();
      const proposed = f.store.get('updateHealthFix', fix.id);
      assert.equal(proposed.status, 'proposed');
      assert.match(proposed.autoReason, /outside.*automatic publishing scope/);
      assert.equal(f.graph.writes.length, 0);
      f.fixes.approve(f.tenant, fix.id, 'operator', {
        expectedDirectoryId: f.tenant.directoryId,
        expectedFingerprint: f.issue.fingerprint,
        expectedRevision: proposed.revision,
      });
      await f.fixes.tick();
      const resumed = f.store.get('updateHealthFix', fix.id);
      assert.equal(f.store.get('job', resumed.publishJobId).origin, 'operator');
      await f.worker.run(f.store.get('job', resumed.publishJobId));
      assert.equal(f.store.get('updateHealthFix', fix.id).status, 'applied');
      assert.equal(f.graph.writes.length, 1);
    });
}
