import test from 'node:test';
import assert from 'node:assert/strict';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { desiredFixture } from './desired-configuration-fixture.js';
import { installerPolicySchema } from '../server/assignment-controls.js';
const mismatch = { code: 'INSTALL_CONTEXT_MISMATCH' },
  unknown = { code: 'LIVE_CONTEXT_UNKNOWN' };

for (const [planned, live] of [
  ['system', 'user'],
  ['user', 'system'],
  ['system', undefined],
])
  test(`replacement preview rejects ${planned} plan with live ${live}`, async (t) => {
    const f = await packageRevisionFixture();
    t.after(() => f.store.close());
    // Exercise the live Graph boundary while user publication is still temporarily blocked.
    f.worker.assertInstallationContext = () => {};
    f.store.put('build', { ...f.build, installationPlan: { context: planned } });
    f.store.put('publication', { ...f.publication, installContext: planned });
    f.app.installExperience.runAsAccount = live;
    await assert.rejects(
      f.service.preview(f.tenant, f.build.id, f.publication.id),
      live ? mismatch : unknown,
    );
    assert.equal(f.graph.writes.length, 0);
  });

for (const moment of ['staging', 'beforeWrite', 'reconciliation'])
  test(`replacement checks live context during ${moment} without activating content`, async (t) => {
    const f = await packageRevisionFixture();
    t.after(() => f.store.close());
    const job = await f.queue();
    if (moment === 'staging')
      f.worker.runner = async (...args) => {
        const r = await f.runner(...args);
        f.app.installExperience.runAsAccount = 'user';
        return r;
      };
    if (moment === 'beforeWrite') {
      const request = f.graph.request.bind(f.graph);
      f.graph.request = async (t, p, m = 'GET', b, o) => {
        if (m === 'PATCH') f.app.installExperience.runAsAccount = 'user';
        return request(t, p, m, b, o);
      };
    }
    if (moment === 'reconciliation') {
      const staged = await f.runner(null, 'StageUpdate', {});
      f.store.put('job', { ...job, stagedUpdate: staged });
      f.app.committedContentVersion = '2';
      f.app.installExperience.runAsAccount = 'user';
    }
    await assert.rejects(f.service.run(f.store.get('job', job.id), f.tenant), mismatch);
    assert.equal(f.graph.writes.length, 0);
    assert.equal(f.app.committedContentVersion, moment === 'reconciliation' ? '2' : '1');
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
  });

test('bound policy writes and publication configuration reject mismatches and unknown context', async (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  const c = f.worker.assignmentControls;
  // The fixture's inventory is intentionally minimal; exercise the public save contract.
  c.inventory.exclusive = async (_t, _id, fn) => fn();
  c.inventory.assertEditable = () => {};
  const policy = installerPolicySchema.parse({ restartBehavior: 'suppress' });
  for (const live of ['user', undefined]) {
    f.app.installExperience.runAsAccount = live;
    const detail = await c.detail(f.tenant, f.appId);
    await assert.rejects(
      c.save(f.tenant, f.appId, { revision: detail.revision, policy }, 'operator'),
      live ? mismatch : unknown,
    );
    await assert.rejects(
      c.applyPublication(f.tenant, f.publication, { recipe: { installerPolicy: policy } }),
      live ? mismatch : unknown,
    );
  }
  f.app.installExperience.runAsAccount = 'system';
  const detail = await c.detail(f.tenant, f.appId);
  f.graph.beforeMutation = () => {
    f.app.installExperience.runAsAccount = 'user';
  };
  await assert.rejects(
    c.save(f.tenant, f.appId, { revision: detail.revision, policy }, 'operator'),
    mismatch,
  );
  assert.equal(f.graph.writes.length, 0);
});

test('context drift is blocking and never a desired-configuration restoration', async (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  f.app.installExperience.runAsAccount = 'user';
  const snapshot = await f.service.inspect(f.tenant, f.appId, 'operator'),
    drift = snapshot.diff.find((d) => d.key === 'app.runAsAccount');
  assert.equal(drift.reason, mismatch.code);
  assert.equal(drift.blocking, true);
  assert.equal(drift.restorable, false);
  assert.deepEqual(drift.actions, []);
  for (const action of ['restore-desired', 'adopt-live', 'leave-unmanaged'])
    await assert.rejects(
      f.service.preview(
        f.tenant,
        f.appId,
        {
          snapshotId: snapshot.id,
          expectedDesiredRevision: snapshot.desired.revision,
          reason: 'Review context mismatch',
          choices: [{ key: drift.key, action }],
        },
        'operator',
      ),
      mismatch,
    );
  assert.equal(f.graph.writes.length, 0);
});

test('a saved staged policy cannot overwrite live context during a resumed replacement', async (t) => {
  const f = await packageRevisionFixture();
  t.after(() => f.store.close());
  const job = await f.queue(),
    staged = await f.runner(null, 'StageUpdate', {});
  staged.patch.installExperience = { runAsAccount: 'user' };
  f.store.put('job', { ...job, stagedUpdate: staged });
  await assert.rejects(f.service.run(f.store.get('job', job.id), f.tenant), mismatch);
  assert.equal(f.app.committedContentVersion, '1');
  assert.equal(f.app.installExperience.runAsAccount, 'system');
  assert.equal(f.graph.writes.length, 0);
});
