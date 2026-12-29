import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { protectionIndex } from '../server/protection-index.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { createApplication } from '../server/index.js';
import { Attention } from '../server/attention.js';

const at = Date.parse('2026-10-02T12:00:00Z');
const now = () => at;
const fingerprints = (old = false) => ({
  schema: 1,
  detection: old ? 'old' : 'current',
  requirement: old ? 'old' : 'current',
  requirementProperties: 'same',
  commands: 'same',
  updateCommands: 'same',
  payload: 'same',
  cosmetic: 'same',
});
async function fixture(clockNow = now) {
  const f = await packageRevisionFixture({ now: clockNow });
  const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
  Object.assign(app, structuredClone({ ...f.app, id: app.id }));
  f.graph.assignments.set(
    f.tenant.id + ':' + app.id,
    structuredClone(f.graph.assignments.get(f.tenant.id + ':' + f.app.id)),
  );
  f.graph.relations.set(
    f.tenant.id + ':' + app.id,
    structuredClone(f.graph.relations.get(f.tenant.id + ':' + f.app.id)),
  );
  const install = f.store.put('publication', {
    ...f.publication,
    id: randomUUID(),
    appId: app.id,
    updatesOnly: false,
  });
  const model = new ContentRefresh(f.store, f.worker, {
    now: clockNow,
    measure: async (_root, input) => fingerprints(input.build.id === f.old.id),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service, {
    now: clockNow,
  });
  f.worker.contentRefreshRevisions = refresh;
  const decision = async () => {
    const preview = await refresh.preview(f.tenant, f.build.id);
    return {
      fingerprint: preview.fingerprint,
      publicationIds: preview.publications.map((row) => row.publicationId),
      requestId: randomUUID(),
    };
  };
  const get = (op) => f.store.get('contentRefreshOperation', op.id, f.tenant.id);
  return { ...f, model, refresh, install, installApp: app, decision, get };
}
test('unchanged scripts with legacy Unicode transport are included in scoped refresh review and clear after verified activation', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const bytes = Buffer.from('\uFEFFWrite-Output "München"\r\n');
  writeFileSync(f.old.detectionPath, bytes);
  f.store.put('build', {
    ...f.old,
    detectionSha256: createHash('sha256').update(bytes).digest('hex'),
  });
  f.model.measure = async () => fingerprints();
  let preview = await f.refresh.preview(f.tenant, f.build.id);
  assert.equal(preview.publications.length, 2);
  assert.ok(preview.publications.every((p) => p.reasons.join() === 'detection' && p.automaticSafe));
  const op = await f.refresh.queue(
    f.tenant,
    f.build.id,
    {
      fingerprint: preview.fingerprint,
      publicationIds: [f.publication.id],
      requestId: randomUUID(),
    },
    'operator',
  );
  const done = await finish(f, op);
  assert.equal(done.status, 'completed');
  assert.equal(
    f.store.get('publication', f.publication.id).publishedDetectionSha256,
    f.build.detectionSha256.toLowerCase(),
  );
  preview = await f.refresh.preview(f.tenant, f.build.id);
  assert.deepEqual(
    preview.publications.map((p) => p.publicationId),
    [f.install.id],
  );
});

async function finish(f, op) {
  for (
    let count = 0;
    count < 12 && !['completed', 'partial', 'cancelled'].includes(op.status);
    count++
  ) {
    op = await f.refresh.advance(f.tenant, op);
    for (const row of op.publications)
      if (row.jobId) {
        const job = f.store.get('job', row.jobId, f.tenant.id);
        if (job.status === 'queued') await f.worker.run(job);
      }
  }
  return op;
}

for (const paused of [true, false]) {
  test(`R5 a real refresh prequeue wait is tracked and resolved (operator blocker: ${paused})`, async (t) => {
    let time = at;
    const f = await fixture(() => time);
    t.after(() => f.store.close());
    const c = createApplication({
      store: f.store,
      dataDir: f.data,
      graph: f.graph,
      runner: f.runner,
      password: 'Local fixture password 2026',
      now: () => time,
      contentRefreshOptions: {
        now: () => time,
        measure: async (_root, input) => fingerprints(input.build.id === f.old.id),
      },
    });
    const refresh = c.contentRefreshRevisions;
    const preview = await refresh.preview(f.tenant, f.build.id);
    const op = await refresh.queue(
      f.tenant,
      f.build.id,
      {
        fingerprint: preview.fingerprint,
        publicationIds: preview.publications.map((row) => row.publicationId),
        requestId: randomUUID(),
      },
      'operator',
    );
    let rollout = f.store.put('rollout', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: f.app.id,
      status: paused ? 'paused' : 'active',
      version: '1.2.3',
      rings: [],
    });
    const alerts = () =>
      new Attention(f.store, { now: () => time })
        .forTenant(f.tenant.id)
        .filter((row) => row.id.includes(op.id));
    await refresh.tick();
    assert.equal(f.get(op).publications[0].status, 'waiting');
    assert.equal(f.get(op).publications[0].lifecycleWait.startedAt, time);
    if (paused) {
      time += 5 * 60 * 60_000;
      f.store.put('rollout', { ...rollout, status: 'completed' });
      rollout = f.store.put('rollout', { ...rollout, id: randomUUID(), status: 'paused' });
      await refresh.tick();
      assert.equal(f.get(op).publications[0].lifecycleWait.startedAt, time);
      time += 60 * 60_000;
      await refresh.tick();
      assert.equal(alerts().length, 0);
      time += 20 * 24 * 60 * 60_000;
      await refresh.tick();
      assert.equal(f.get(op).publications[0].status, 'waiting');
      assert.equal(alerts().length, 1);
      assert.match(alerts()[0].detail, /Published content refresh.*rollout/i);
      assert.equal(alerts()[0].action.href, '#rings?rollout=' + rollout.id);
      f.store.put('rollout', { ...rollout, status: 'completed' });
      time += 15 * 60_000;
      await refresh.tick();
      assert.equal(f.get(op).publications[0].status, 'publishing');
      assert.equal(alerts().length, 0);
    } else {
      time += 6 * 60 * 60_000;
      await refresh.tick();
      assert.equal(f.get(op).publications[0].status, 'needs-review');
    }
    assert.equal(f.graph.writes.length, 0);
  });
}

for (const first of ['refresh tick', 'general sweep']) {
  test(`V2 pre-staging version mismatch has the same outcome with ${first} first`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    op = await f.refresh.advance(f.tenant, op);
    const row = op.publications[0];
    f.graph.appsByTenant.get(f.tenant.id + ':' + row.appId).displayVersion = 'changed';
    await f.worker.run(f.store.get('job', row.jobId));
    assert.equal(f.store.get('job', row.jobId).code, 'LIVE_VERSION_MISMATCH');
    if (first === 'general sweep') await f.service.recovery.sweep();
    await f.refresh.tick();
    await f.service.recovery.sweep();
    const done = await finish(f, f.get(op));
    assert.equal(done.status, 'partial');
    assert.deepEqual(
      done.publications.map((entry) => entry.status),
      ['needs-review', 'succeeded'],
    );
  });
}

test('V7 repeated prequeue refresh timeouts audit one waiting transition', async (t) => {
  let time = at;
  const f = await fixture(() => time);
  t.after(() => f.store.close());
  const op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
  t.mock.method(f.service, 'queue', async () => {
    throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
  });
  for (let i = 0; i < 3; i++) {
    await f.refresh.tick();
    time += 60_000;
  }
  assert.equal(f.get(op).publications[0].status, 'waiting');
  assert.equal(
    f.store
      .events(f.tenant.id)
      .filter((entry) => entry.action === 'contentRefresh.publication.waiting').length,
    1,
  );
});

test('V2 an existing partial refresh advances after a legacy version-mismatch cancellation', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
  op = await f.refresh.advance(f.tenant, op);
  const row = op.publications[0];
  const job = f.store.get('job', row.jobId);
  f.store.put('job', {
    ...job,
    status: 'cancelled',
    code: 'LIVE_VERSION_MISMATCH',
    error: 'The live version changed.',
    replacementRecovery: { outcome: 'review-stale' },
  });
  f.store.put('contentRefreshOperation', {
    ...op,
    status: 'partial',
    publications: [{ ...row, status: 'failed' }, ...op.publications.slice(1)],
  });
  await f.refresh.tick();
  const done = await finish(f, f.get(op));
  assert.deepEqual(
    done.publications.map((entry) => entry.status),
    ['needs-review', 'succeeded'],
  );
});

test('C4 a transient refresh queue read preserves approval and retries after backoff', async (t) => {
  let time = at;
  const f = await fixture(() => time);
  t.after(() => f.store.close());
  const op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
  const queue = t.mock.method(f.service, 'queue', async () => {
    throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
  });
  const waiting = await f.refresh.advance(f.tenant, op);
  assert.equal(waiting.status, 'running');
  assert.equal(waiting.publications[0].status, 'waiting');
  await f.refresh.tick();
  assert.equal(queue.mock.callCount(), 1);
  queue.mock.restore();
  time += 60_000;
  const done = await finish(f, f.get(op));
  assert.equal(done.status, 'completed');
});

test('C6 a completed job whose publication moved becomes one review item', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
  const first = await f.refresh.advance(f.tenant, op);
  const row = first.publications[0];
  await f.worker.run(f.store.get('job', row.jobId, f.tenant.id));
  const publication = f.store.get('publication', row.publicationId, f.tenant.id);
  f.store.put('publication', { ...publication, buildId: 'newer-package' });
  const done = await finish(f, f.get(op));
  assert.equal(done.status, 'partial');
  assert.equal(done.publications[0].status, 'needs-review');
  assert.equal(done.publications[1].status, 'succeeded');
  const events = f.store
    .events(f.tenant.id)
    .filter((entry) => entry.action === 'contentRefresh.publication.review.required');
  assert.equal(events.length, 1);
});

test('C5 refresh resumes remaining publications after an accepted write is verified', async (t) => {
  let time = at;
  const f = await fixture(() => time);
  t.after(() => f.store.close());
  const op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
  const first = await f.refresh.advance(f.tenant, op);
  const request = f.graph.request.bind(f.graph);
  let activated = false;
  const mock = t.mock.method(f.graph, 'request', async (...args) => {
    if (activated) throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
    const result = await request(...args);
    if (args[2] === 'PATCH') activated = true;
    return result;
  });
  await f.worker.run(f.store.get('job', first.publications[0].jobId, f.tenant.id));
  await f.refresh.tick();
  mock.mock.restore();
  time += 60_000;
  await f.service.recovery.sweep();
  await f.refresh.tick();
  const done = await finish(f, f.get(op));
  assert.equal(done.status, 'completed');
  assert.equal(f.graph.writes.length, 2);
});

test('M7 inventory freshness can change delivery scope after review without rejecting unchanged assignments', async () => {
  for (const assignmentChanged of [false, true]) {
    let clock = at;
    const f = await fixture(() => clock);
    try {
      for (const pub of [f.publication, f.install]) {
        f.graph.assignments.set(f.tenant.id + ':' + pub.appId, []);
        f.store.put('publication', {
          ...pub,
          id: 'head-' + pub.id,
          appId: 'head-' + pub.appId,
          buildId: f.build.id,
          createdAt: new Date(at + 1000).toISOString(),
        });
      }
      f.store.put('inventory', {
        id: f.tenant.id,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        complete: true,
        checkedAt: new Date(at - 86400000).toISOString(),
        apps: [f.publication, f.install].map((pub) => ({
          id: pub.appId,
          assignmentKnown: true,
          assigned: false,
        })),
      });
      const preview = await f.refresh.preview(f.tenant, f.build.id);
      assert.ok(preview.publications.every((row) => row.delivering === false));
      const decision = {
        fingerprint: preview.fingerprint,
        publicationIds: preview.publications.map((row) => row.publicationId),
        requestId: randomUUID(),
      };
      clock++;
      const fresh = await f.refresh.preview(f.tenant, f.build.id);
      assert.ok(fresh.publications.every((row) => row.delivering === true));
      assert.equal(fresh.fingerprint, preview.fingerprint);
      if (assignmentChanged) {
        f.graph.assignments.set(f.tenant.id + ':' + f.app.id, [
          {
            intent: 'required',
            target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
          },
        ]);
        await assert.rejects(
          f.refresh.queue(f.tenant, f.build.id, decision, 'operator'),
          /changed/,
        );
        assert.equal(f.store.all('contentRefreshOperation').length, 0);
      } else {
        const operation = await f.refresh.queue(f.tenant, f.build.id, decision, 'operator');
        assert.equal(operation.status, 'queued');
      }
      assert.equal(f.graph.writes.length, 0);
    } finally {
      f.store.close();
    }
  }
});

test('one approved refresh updates both publication kinds through independent guarded revision jobs', async () => {
  const f = await fixture();
  try {
    const assignments = structuredClone(f.graph.assignments),
      dependencies = structuredClone(f.graph.relations);
    const preview = await f.refresh.preview(f.tenant, f.build.id);
    assert.equal(preview.publications.length, 2);
    assert.equal(new Set(preview.publications.map((row) => row.revision)).size, 2);
    const data = await f.decision();
    let op = await f.refresh.queue(f.tenant, f.build.id, data, 'operator');
    const protection = protectionIndex(f.store);
    assert.ok(
      protection
        .reasons(f.tenant.id, { buildId: f.build.id })
        .includes('Unfinished published content refresh'),
    );
    op = await finish(f, op);
    assert.equal(op.status, 'completed');
    assert.ok(op.publications.every((row) => row.status === 'succeeded'));
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
    assert.equal(f.store.get('publication', f.install.id).buildId, f.build.id);
    assert.deepEqual(f.graph.assignments, assignments);
    assert.deepEqual(f.graph.relations, dependencies);
    assert.equal(f.graph.writes.length, 2);
    assert.equal((await f.refresh.queue(f.tenant, f.build.id, data, 'operator')).id, op.id);
    assert.equal(f.store.all('job').length, 2);
    assert.equal(
      f.store.get('job', op.publications[0].jobId).finishedAt,
      new Date(at).toISOString(),
    );
    assert.ok(f.store.events(f.tenant.id).some((row) => row.action === 'contentRefresh.completed'));
  } finally {
    f.store.close();
  }
});

test('partial failure survives restart and resumes only the stopped publication', async () => {
  const f = await fixture();
  try {
    let failNext = true;
    const runner = f.worker.runner;
    const op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    const second = op.publications[1].appId;
    f.worker.runner = async (...args) => {
      if (args[1] === 'StageUpdate' && args[2].appId === second && failNext) {
        failNext = false;
        throw Error('Fixture staging failure');
      }
      return runner(...args);
    };
    let current = await finish(f, op);
    assert.equal(current.status, 'partial');
    assert.deepEqual(
      current.publications.map((row) => row.status),
      ['succeeded', 'failed'],
    );
    assert.match(current.publications[1].error, /staging failure/);
    assert.equal(f.graph.writes.length, 1);
    f.refresh = new ContentRefreshRevisions(f.store, f.worker, f.model, f.service, { now });
    f.worker.contentRefreshRevisions = f.refresh;
    current = f.refresh.resume(f.tenant, current.id, { revision: current.revision }, 'operator');
    assert.equal(current.origin, 'operator');
    assert.equal(f.store.get('job', current.publications[1].jobId).origin, 'operator');
    current = await finish(f, current);
    assert.equal(current.status, 'completed');
    assert.equal(f.graph.writes.length, 2);
    assert.equal(f.store.all('job').length, 2);
  } finally {
    f.store.close();
  }
});

test('a lost revision queue response reconciles the durable job without another request', async () => {
  const f = await fixture();
  try {
    const queue = f.service.queue.bind(f.service);
    f.service.queue = async (...args) => {
      await queue(...args);
      throw Error('Response lost');
    };
    let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    op = await f.refresh.advance(f.tenant, op);
    assert.equal(op.status, 'running');
    assert.ok(op.publications[0].jobId);
    await f.refresh.advance(f.tenant, op);
    assert.equal(f.store.all('job').length, 1);
  } finally {
    f.store.close();
  }
});

test('live version, assignments, locks, rollout and tenant guards reject stale reviews without writes', async () => {
  const f = await fixture();
  try {
    f.app.displayVersion = 'different';
    let preview = await f.refresh.preview(f.tenant, f.build.id);
    assert.match(
      preview.publications.find((row) => row.publicationId === f.publication.id).error,
      /live application version/,
    );
    f.app.displayVersion = f.release.version;
    const data = await f.decision();
    f.graph.assignments.get(f.tenant.id + ':' + f.app.id)[0].intent = 'available';
    await assert.rejects(f.refresh.queue(f.tenant, f.build.id, data, 'operator'), /changed/);
    f.store.put('rollout', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      status: 'active',
    });
    preview = await f.refresh.preview(f.tenant, f.build.id);
    assert.ok(preview.publications.every((row) => /rollout/.test(row.error)));
    await assert.rejects(
      f.refresh.preview({ ...f.tenant, directoryId: 'other' }, f.build.id),
      /directory changed/,
    );
    assert.equal(f.graph.writes.length, 0);
    assert.equal(f.store.all('job').length, 0);
  } finally {
    f.store.close();
  }
});

test('live version changes during staging prevent content activation', async () => {
  let clock = at;
  const f = await fixture(() => clock);
  try {
    let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    op = await f.refresh.advance(f.tenant, op);
    const row = op.publications[0],
      runner = f.worker.runner;
    f.worker.runner = async (...args) => {
      const result = await runner(...args);
      if (args[2].appId === row.appId)
        f.graph.appsByTenant.get(f.tenant.id + ':' + args[2].appId).displayVersion = 'different';
      return result;
    };
    await f.worker.run(f.store.get('job', row.jobId));
    op = await f.refresh.advance(f.tenant, op);
    assert.equal(op.status, 'running');
    assert.equal(op.publications[0].status, 'needs-review');
    assert.match(op.publications[0].error, /live application version/);
    assert.equal(f.graph.writes.length, 0);
    op = await finish(f, op);
    assert.equal(op.status, 'partial');
    assert.deepEqual(
      op.publications.map((item) => item.status),
      ['needs-review', 'succeeded'],
    );
    assert.equal(f.graph.writes.length, 1);
    assert.ok(['failed', 'cancelled'].includes(f.store.get('job', row.jobId).status));
    clock += 14 * 24 * 60 * 60_000;
    await f.refresh.tick();
    assert.equal(f.store.get('job', row.jobId).status, 'cancelled');
    op = await f.refresh.cancel(f.tenant, op.id, { revision: op.revision }, 'operator');
    assert.equal(op.status, 'cancelled');
    assert.equal(f.store.get('publication', row.publicationId).buildId, f.old.id);
  } finally {
    f.store.close();
  }
});

test('an application lock acquired after review defers the guarded publication job', async () => {
  let clock = at;
  const f = await fixture(() => clock);
  try {
    let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    op = await f.refresh.advance(f.tenant, op);
    const row = op.publications[0],
      key = f.tenant.id + ':' + row.appId;
    f.worker.deployment.locks.add(key);
    await f.worker.run(f.store.get('job', row.jobId));
    op = await f.refresh.advance(f.tenant, op);
    const waiting = f.store.get('job', row.jobId, f.tenant.id);
    assert.equal(op.status, 'running');
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.waitReason, 'deliveryDeferred');
    assert.match(waiting.message, /being edited/);
    assert.equal(f.graph.writes.length, 0);
    assert.equal(f.calls.length, 0);
    f.worker.deployment.locks.delete(key);
    clock = Date.parse(waiting.notBefore);
    op = await finish(f, op);
    assert.equal(op.status, 'completed');
  } finally {
    f.store.close();
  }
});

test('review inputs cannot be retargeted and bulk requests report each application failure', async () => {
  const f = await fixture();
  try {
    const data = await f.decision();
    const bulk = await f.refresh.bulkPreview(f.tenant, [f.build.id, randomUUID()]);
    assert.equal(bulk.results[0].preview.publications.length, 2);
    assert.ok(bulk.results[1].error);
    const result = await f.refresh.bulkQueue(
      f.tenant,
      [
        { buildId: f.build.id, decision: data },
        { buildId: randomUUID(), decision: { ...data, requestId: randomUUID() } },
      ],
      'operator',
    );
    assert.ok(result.results[0].operation);
    assert.ok(result.results[1].error);
    await assert.rejects(
      f.refresh.queue(
        f.tenant,
        f.build.id,
        { ...data, publicationIds: [f.install.id] },
        'operator',
      ),
      /another content review/,
    );
    assert.equal(f.graph.writes.length, 0);
    f.refresh.cancel(
      f.tenant,
      result.results[0].operation.id,
      { revision: result.results[0].operation.revision },
      'operator',
    );
    assert.equal(f.refresh.view(f.tenant)[0].status, 'cancelled');
  } finally {
    f.store.close();
  }
});

test('a live-version refusal at review leaves that publication unchanged and refreshes the others', async () => {
  const f = await fixture();
  try {
    f.app.displayVersion = 'different';
    const assignments = structuredClone(f.graph.assignments);
    const dependencies = structuredClone(f.graph.relations);
    const preview = await f.refresh.preview(f.tenant, f.build.id);
    const refused = preview.publications.find((row) => row.publicationId === f.publication.id);
    assert.equal(refused.needsReview, true);
    assert.match(refused.error, /The live application version differs from the reviewed package/);
    let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    op = await finish(f, op);
    assert.equal(op.status, 'partial');
    assert.equal(
      op.publications.find((row) => row.publicationId === refused.publicationId).status,
      'needs-review',
    );
    assert.equal(
      op.publications.find((row) => row.publicationId === f.install.id).status,
      'succeeded',
    );
    assert.equal(f.app.committedContentVersion, '1');
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
    assert.equal(f.store.get('publication', f.install.id).buildId, f.build.id);
    assert.equal(f.graph.writes.length, 1);
    assert.deepEqual(f.graph.assignments, assignments);
    assert.deepEqual(f.graph.relations, dependencies);
    assert.equal(f.store.all('job').length, 1);
  } finally {
    f.store.close();
  }
});

test('a live-version refusal before queuing one publication does not stop other reviewed publications', async () => {
  const f = await fixture();
  try {
    let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    const refused = op.publications[0];
    f.graph.appsByTenant.get(f.tenant.id + ':' + refused.appId).displayVersion = 'different';
    op = await finish(f, op);
    assert.equal(op.status, 'partial');
    assert.deepEqual(
      op.publications.map((row) => row.status),
      ['needs-review', 'succeeded'],
    );
    assert.equal(op.publications[0].jobId, null);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.store.get('publication', refused.publicationId).buildId, f.old.id);
    assert.match(
      op.publications[0].error,
      /The live application version differs from the reviewed package/,
    );
  } finally {
    f.store.close();
  }
});

test('a version refusal after activation remains stopped for recovery and cannot continue the other publication', async () => {
  const f = await fixture();
  try {
    let op = await f.refresh.queue(f.tenant, f.build.id, await f.decision(), 'operator');
    const refused = op.publications[0];
    const request = f.graph.request.bind(f.graph);
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[2] === 'PATCH')
        f.graph.appsByTenant.get(f.tenant.id + ':' + refused.appId).displayVersion = 'different';
      return result;
    };
    op = await finish(f, op);
    assert.equal(op.status, 'partial');
    assert.deepEqual(
      op.publications.map((row) => row.status),
      ['failed', 'pending'],
    );
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.store.get('job', refused.jobId || op.publications[0].jobId).status, 'failed');
    assert.equal(f.store.get('publication', refused.publicationId).buildId, f.old.id);
    assert.equal(
      f.graph.appsByTenant.get(f.tenant.id + ':' + refused.appId).committedContentVersion,
      '2',
    );
    op = await f.refresh.cancel(f.tenant, op.id, { revision: op.revision }, 'operator');
    assert.equal(op.status, 'cancelled');
    assert.equal(f.store.get('job', refused.jobId || op.publications[0].jobId).status, 'cancelled');
    assert.equal(f.graph.writes.length, 1);
  } finally {
    f.store.close();
  }
});

test('the review marks an app that needs its own Intune app, and only that one', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const other = f.recipe.architecture === 'x64' ? 'x86' : 'x64';
  const build = f.store.put('build', {
    ...f.old,
    id: randomUUID(),
    recipe: { ...f.old.recipe, architecture: other },
  });
  f.store.put('publication', { ...f.install, buildId: build.id });
  f.model.measure = async (_root, input) => fingerprints(input.build.id !== f.build.id);
  const { publications } = await f.refresh.preview(f.tenant, f.build.id);
  const row = (id) => publications.find((item) => item.publicationId === id);
  assert.equal(row(f.install.id).needsOwnApp, true);
  assert.match(row(f.install.id).error, new RegExp(`^This Intune app is ${other} and the package`));
  assert.equal(row(f.publication.id).needsOwnApp, undefined);
  assert.equal(row(f.publication.id).error, null);
});
