import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { tempDir } from './temp.js';

test('every activity reported by the two worker lanes has a catalogue explanation', async (t) => {
  const { backgroundActivities } = await import('../server/background-activity.js');
  const dir = tempDir('background-activity-'),
    now = () => Date.parse('2026-10-03T12:00:00Z'),
    store = new Store(join(dir, 'test.sqlite'), { now }),
    worker = new Worker(store, {}, dir, dir);
  t.after(() => store.close());

  const reported = [];
  for (const lane of ['controlActivity', 'queueActivity']) {
    let active = worker[lane];
    Object.defineProperty(worker, lane, {
      get: () => active,
      set(activity) {
        active = activity;
        if (activity) reported.push([lane, activity.activityId]);
      },
    });
  }
  await worker.tick();
  await worker.waitForBackground();

  for (const [lane, id] of reported) {
    assert.ok(Object.hasOwn(backgroundActivities, id), `unexplained ${lane}: ${id}`);
    assert.match(backgroundActivities[id].label, /\S/);
    assert.match(backgroundActivities[id].detail, /\S/);
  }
  for (const id of ['update-health-script', 'package-revisions', 'source-schedules'])
    assert.ok(
      reported.some(([, reportedId]) => reportedId === id),
      `worker did not report ${id}`,
    );
});

test(
  'the package lane identifies the remaining application when a concurrent job finishes',
  { timeout: 60000 },
  async (t) => {
    const dir = tempDir('package-activity-'),
      now = () => Date.parse('2026-10-03T12:00:00Z'),
      store = new Store(join(dir, 'test.sqlite'), { now }),
      worker = new Worker(store, {}, dir, dir),
      started = { discover: Promise.withResolvers(), build: Promise.withResolvers() },
      finish = { discover: Promise.withResolvers(), build: Promise.withResolvers() };
    worker.github = {};
    worker.run = async (job) => {
      started[job.kind].resolve();
      await finish[job.kind].promise;
    };
    for (const [kind, name] of [
      ['discover', 'Example source app'],
      ['build', 'Example build app'],
    ]) {
      store.put('tenant', { id: kind, name: kind });
      store.put('recipe', { id: kind, tenantId: kind, name, source: 'github' });
      store.put('job', {
        id: kind,
        tenantId: kind,
        status: 'queued',
        kind,
        payload: { recipeId: kind },
      });
    }
    const running = worker.tick();
    t.after(async () => {
      finish.discover.resolve();
      finish.build.resolve();
      await running;
      await worker.waitForBackground();
      store.close();
    });
    await Promise.all([started.discover.promise, started.build.promise]);
    assert.match(worker.queueActivity.jobLabel, /Example build app/);
    const build = worker.activeJobs.get('build').task;
    finish.build.resolve();
    await build;
    assert.match(worker.queueActivity.jobLabel, /Example source app/);
    assert.equal(worker.queueActivity.jobId, 'discover');
  },
);
