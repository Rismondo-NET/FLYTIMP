import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { seedVersionTransitions } from './version-transitions-fixture.js';
import { updateBlockers } from '../server/platform-updates.js';
import { boundedErrorDetails } from '../server/error-details.js';
import { tempDir } from './temp.js';
import { Graph } from '../server/graph.js';
import { Worker } from '../server/worker.js';

const at = Date.parse('2026-11-11T12:00:00Z');
const legacy = 'Resume the pending Intune configuration operation before editing this application.';
function fixture() {
  let clock = at;
  const now = () => clock;
  const c = createApplication({
    dataDir: tempDir('factory-handover-heal-'),
    now,
    graph: new IntuneConfigurationGraph(),
    password: 'Handover recovery fixture password',
  });
  const f = seedVersionTransitions(c.store);
  const operation = (patch = {}) => {
    clock = at - 10 * 60000;
    const o = c.store.put('intuneConfigurationOperation', {
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      sourceAppId: f.source.appId,
      targetAppId: f.target.appId,
      origin: 'handover',
      status: 'partial',
      error: 'Original failure',
      failureClass: 'transient',
      steps: [{ id: '0', kind: 'tags', status: 'completed' }],
      ...patch,
    });
    clock = at;
    return o;
  };
  const job = (patch = {}) =>
    c.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'retire',
      status: 'failed',
      createdAt: new Date(at - 20 * 60000).toISOString(),
      finishedAt: new Date(at - 10 * 60000).toISOString(),
      error: legacy,
      code: 'CONFIGURATION_OPERATION_PENDING',
      payload: {
        recipeId: f.recipe.id,
        automatic: true,
        publicationId: f.source.id,
        successorPublicationId: f.target.id,
      },
      ...patch,
    });
  return {
    ...c,
    ...f,
    graph: c.worker.graph,
    operation,
    job,
    now,
    setClock: (v) => {
      clock = v;
    },
    heal: () => c.worker.assignmentInheritance.healHandoverOperations(),
  };
}

test('cancelled operation is not resurrected by an in-flight transition catch', async () => {
  const c = fixture();
  try {
    const snapshot = await c.intuneConfiguration.previewTransition(
      c.tenant,
      c.source.appId,
      c.target.appId,
    );
    const cancelledAt = '2026-11-11T11:59:00Z';
    await assert.rejects(
      c.intuneConfiguration.applyTransition(c.tenant, snapshot, {
        beforeWrite: () => {
          const o = c.store.get('intuneConfigurationOperation', snapshot.id, c.tenant.id);
          c.store.put('intuneConfigurationOperation', {
            ...o,
            status: 'cancelled',
            cancelledAt,
            cancelledBy: 'operator',
          });
          throw Error('Cancelled during write preparation');
        },
      }),
      /Cancelled during write/,
    );
    const saved = c.store.get('intuneConfigurationOperation', snapshot.id, c.tenant.id);
    assert.equal(saved.status, 'cancelled');
    assert.equal(saved.cancelledAt, cancelledAt);
    assert.equal(saved.cancelledBy, 'operator');
  } finally {
    c.store.close();
  }
});

for (const status of ['partial', 'running'])
  for (const failureClass of ['transient', undefined])
    test(`orphan ${status} (${failureClass}) closes, preserves evidence and releases platform update preflight`, () => {
      const c = fixture();
      try {
        const o = c.operation({ status, origin: undefined, failureClass });
        assert.ok(
          updateBlockers(c.store, c.worker, c.worker.storage).includes(
            'Finish pending Intune configuration.',
          ),
        );
        c.heal();
        const saved = c.store.get('intuneConfigurationOperation', o.id, c.tenant.id);
        assert.equal(saved.status, 'cancelled');
        assert.equal(saved.error, o.error);
        assert.deepEqual(saved.steps, o.steps);
        assert.match(saved.closureReason, /idle|orphan/i);
        assert.equal(saved.cancelledAt, new Date(at).toISOString());
        assert.ok(
          !updateBlockers(c.store, c.worker, c.worker.storage).includes(
            'Finish pending Intune configuration.',
          ),
        );
        assert.ok(
          c.store.db
            .prepare('SELECT action FROM audit WHERE tenant = ?')
            .all(c.tenant.id)
            .some((a) => a.action === 'intune.configuration.handover.closed'),
        );
      } finally {
        c.store.close();
      }
    });

const exclusions = {
  'publication owned': (c, o) => ({ publicationId: c.target.id }),
  'transition owned even when completed': (c, o) => {
    c.store.put('versionTransition', {
      tenantId: c.tenant.id,
      status: 'completed',
      steps: [{ snapshot: { id: o.id } }],
    });
    return {};
  },
  'configuration lock held': (c) => {
    c.intuneConfiguration.locks.add(c.tenant.id + ':configuration');
    return {};
  },
  'source deployment lock held': (c) => {
    c.worker.deployment.locks.add(c.tenant.id + ':' + c.source.appId);
    return {};
  },
  'target deployment lock held': (c) => {
    c.worker.deployment.locks.add(c.tenant.id + ':' + c.target.appId);
    return {};
  },
  'queued delayed retire for pair': (c) => {
    c.job({ status: 'queued', notBefore: new Date(at + 3600000).toISOString() });
    return {};
  },
  'running handover for pair through publications': (c) => {
    c.job({
      kind: 'handover',
      status: 'running',
      payload: {
        recipeId: c.recipe.id,
        previousPublicationId: c.source.id,
        publicationId: c.target.id,
      },
    });
    return {};
  },
  'too young': (c) => {
    c.setClock(at + 1);
    return {};
  },
  'other directory': () => ({ directoryId: 'other-directory' }),
  'other origin': () => ({ origin: 'operator' }),
  completed: () => ({ status: 'completed' }),
  cancelled: () => ({ status: 'cancelled' }),
};
for (const [name, exclude] of Object.entries(exclusions))
  test(`orphan recovery excludes ${name}`, () => {
    const c = fixture();
    try {
      const o = c.operation();
      const patch = exclude(c, o);
      c.store.put('intuneConfigurationOperation', { ...o, ...patch });
      // Restore age for every case except the minimum-age case.
      if (name !== 'too young') c.setClock(at + 10 * 60000);
      c.heal();
      assert.equal(
        c.store.get('intuneConfigurationOperation', o.id, c.tenant.id).status,
        patch.status || 'partial',
      );
    } finally {
      c.store.close();
    }
  });

test('lifecycle pending guard carries bounded diagnostic context without Graph bodies', () => {
  const c = fixture();
  try {
    const owner = c.job({ error: 'Graph timeout', code: 'GRAPH_TIMEOUT' });
    const o = c.operation({ owningJobId: owner.id, error: 'private Graph body' });
    assert.throws(
      () => c.worker.deployment.assertLifecycleAvailable(c.tenant.id, undefined, c.recipe.id),
      (error) => {
        assert.equal(error.code, 'CONFIGURATION_OPERATION_PENDING');
        assert.deepEqual(error.details, {
          operationId: o.id,
          origin: 'handover',
          status: 'partial',
          updatedAt: o.updatedAt,
          failureClass: 'transient',
          owningJobId: owner.id,
          blockingJobId: owner.id,
        });
        assert.deepEqual(boundedErrorDetails(error.details), error.details);
        assert.ok(!JSON.stringify(error.details).includes('private'));
        return true;
      },
    );
  } finally {
    c.store.close();
  }
});

test('automatic hand-over keeps the uncertain ESP receipt when retrying with a fresh preview', async (t) => {
  const c = fixture();
  t.after(() => c.store.close());
  const request = c.graph.request.bind(c.graph);
  const old = structuredClone(c.graph.profiles.get('esp-a'));
  let patches = 0,
    stale = true;
  c.graph.request = async (tenant, path, method = 'GET', body, options) => {
    const result = await request(tenant, path, method, body, options);
    if (stale && patches && method === 'GET' && path.endsWith('/deviceEnrollmentConfigurations'))
      return {
        ...result,
        value: result.value.map((profile) =>
          profile.id === old.id ? structuredClone(old) : profile,
        ),
      };
    if (path.endsWith('/esp-a')) {
      if (method === 'PATCH' && ++patches === 1)
        throw Object.assign(Error('Lost response'), { code: 'ECONNRESET' });
      if (method === 'GET' && stale && patches) return structuredClone(old);
    }
    return result;
  };
  const inherit = c.worker.assignmentInheritance;
  const handover = () => {
    inherit.closeHandoverOperations(c.tenant, c.source, c.target);
    return inherit.handover(c.tenant, c.source, c.target);
  };
  await assert.rejects(handover, /Lost response/);
  c.setClock(at + 60000);
  await assert.rejects(handover, /Waiting for Intune to confirm ESP membership/);
  assert.equal(patches, 1);
  stale = false;
  await handover();
  assert.equal(patches, 1);
  assert.ok(c.graph.profiles.get('esp-a').selectedMobileAppIds.includes(c.target.appId));
});

for (const failure of [
  'timeout',
  'network',
  '500',
  '503',
  '429',
  '400',
  '401',
  '404',
  '409',
  'guard',
])
  test(`hand-over ${failure} keeps ownership and phase; only transport failures close immediately`, async () => {
    const c = fixture();
    try {
      const owner = c.job({ status: 'running' });
      const preview = c.intuneConfiguration.previewTransition.bind(c.intuneConfiguration);
      c.intuneConfiguration.previewTransition = async (...args) => {
        const s = await preview(...args);
        return { ...s, steps: s.steps.filter((step) => step.kind === 'category') };
      };
      const request = c.graph.request.bind(c.graph);
      const error = Object.assign(
        Error('Failure under test'),
        failure === 'guard'
          ? {}
          : failure === 'timeout'
            ? { name: 'TimeoutError', code: 'GRAPH_TIMEOUT' }
            : failure === 'network'
              ? { code: 'GRAPH_NETWORK' }
              : { status: Number(failure) },
      );
      c.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
        if (method !== 'GET') {
          await options.beforeWrite?.();
          throw error;
        }
        return request(tenant, path, method, body, options);
      };
      await assert.rejects(
        c.worker.assignmentInheritance.handover(c.tenant, c.source, c.target, {
          owningJobId: owner.id,
          beforeWrite: () => {
            if (failure === 'guard' && c.store.all('intuneConfigurationOperation').length)
              throw error;
          },
        }),
        (caught) => {
          assert.equal(caught, error);
          assert.equal(caught.details.phase, 'Category');
          return true;
        },
      );
      const [o] = c.store.all('intuneConfigurationOperation', c.tenant.id);
      const transient = ['timeout', 'network', '500', '503', '429'].includes(failure);
      assert.equal(o.status, transient ? 'cancelled' : 'partial');
      assert.equal(o.owningJobId, owner.id);
      assert.equal(o.error, error.message);
      assert.equal(
        o.failureClass,
        transient ? 'transient' : failure === 'guard' ? 'guard' : 'permanent',
      );
    } finally {
      c.store.close();
    }
  });

for (const legacyRecord of [false, true])
  test(`one-time orphan heal requeues blocked retire jobs (legacy=${legacyRecord}) atomically`, () => {
    const c = fixture();
    try {
      const old = c.job({ ...(legacyRecord ? { code: undefined } : {}) });
      const owner = c.job({
        id: 'owner',
        error: 'Original failure',
        code: 'GRAPH_TIMEOUT',
        payload: {
          recipeId: c.recipe.id,
          automatic: true,
          publicationId: c.target.id,
          successorPublicationId: c.source.id,
        },
      });
      const o = c.operation({ owningJobId: owner.id });
      c.heal();
      c.heal();
      const jobs = c.store.all('job', c.tenant.id);
      for (const j of [old, owner]) {
        const fresh = jobs.filter((n) => n.payload?.retryOf === j.id);
        assert.equal(fresh.length, 1);
        assert.equal(fresh[0].status, 'queued');
        assert.equal(c.store.get('job', j.id).configurationHeal.newJobId, fresh[0].id);
      }
      assert.equal(
        c.store.db
          .prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'job.configuration.healed'")
          .get().n,
        2,
      );
      assert.equal(c.store.get('intuneConfigurationOperation', o.id).status, 'cancelled');
    } finally {
      c.store.close();
    }
  });

test('recovery respects retire duplicate rules', () => {
  const c = fixture();
  try {
    c.operation();
    const old = c.job();
    c.job({ status: 'queued', payload: { ...old.payload, successorPublicationId: 'unavailable' } });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload.retryOf).length, 0);
  } finally {
    c.store.close();
  }
});

for (const failureClass of ['guard', 'permanent', 'unknown'])
  test(`orphan ${failureClass} operations stay open beyond the minimum age`, () => {
    const c = fixture();
    try {
      const o = c.operation({ failureClass });
      c.setClock(at + 86400000);
      c.heal();
      assert.equal(c.store.get('intuneConfigurationOperation', o.id).status, 'partial');
    } finally {
      c.store.close();
    }
  });

for (const failureClass of [undefined, 'transient', 'guard', 'permanent'])
  for (const reason of ['transient', 'orphan', 'newAttempt'])
    test(`owner heal after ${reason} with class ${failureClass}`, () => {
      const c = fixture();
      try {
        const owner = c.job({ error: 'Original failure', code: 'GRAPH_TIMEOUT' });
        c.operation({
          status: 'cancelled',
          cancelledAt: new Date(at).toISOString(),
          owningJobId: owner.id,
          failureClass,
          handoverHealReason: reason,
        });
        c.heal();
        c.heal();
        assert.equal(
          c.store.all('job').filter((j) => j.payload?.retryOf === owner.id).length,
          failureClass === 'transient' && reason !== 'newAttempt' ? 1 : 0,
        );
      } finally {
        c.store.close();
      }
    });

for (const failureClass of ['guard', 'permanent'])
  test(`a new attempt replaces ${failureClass} operations and heals only blocked jobs`, () => {
    const c = fixture();
    try {
      const owner = c.job({ error: 'Original failure', code: 'POLICY_CHANGED' });
      const blocked = c.job();
      const o = c.operation({ failureClass, owningJobId: owner.id });
      c.worker.assignmentInheritance.closeHandoverOperations(c.tenant, c.source, c.target);
      c.heal();
      assert.equal(
        c.store.get('intuneConfigurationOperation', o.id).handoverHealReason,
        'newAttempt',
      );
      const retries = c.store.all('job').filter((j) => j.payload?.retryOf);
      assert.equal(retries.length, 1);
      assert.equal(retries[0].payload.retryOf, blocked.id);
    } finally {
      c.store.close();
    }
  });

for (const changed of ['message', 'job code', 'failure class', 'owner id', 'close reason'])
  test(`legacy owner timeout match excludes changed ${changed}`, () => {
    const c = fixture();
    try {
      const error =
        changed === 'message' ? 'Another failure' : 'The operation was aborted due to timeout';
      c.job({ error, code: changed === 'job code' ? 'GRAPH_TIMEOUT' : undefined });
      c.operation({
        error,
        failureClass: changed === 'failure class' ? 'guard' : undefined,
        owningJobId: changed === 'owner id' ? 'missing-job' : undefined,
        status: 'cancelled',
        cancelledAt: new Date(at).toISOString(),
        handoverHealReason: changed === 'close reason' ? 'newAttempt' : 'orphan',
      });
      c.heal();
      assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf).length, 0);
    } finally {
      c.store.close();
    }
  });

for (const relation of ['ancestor', 'descendant', 'sibling'])
  for (const state of ['healed', 'queued', 'running'])
    test(`retry chain with ${state} ${relation} is skipped durably`, () => {
      const c = fixture();
      try {
        const parent = c.job({ code: 'OTHER', error: 'Another failure' });
        const old = c.job({ payload: { ...parent.payload, retryOf: parent.id } });
        const member =
          relation === 'ancestor'
            ? parent
            : c.job({
                code: 'OTHER',
                error: 'Another failure',
                payload: {
                  ...old.payload,
                  retryOf: relation === 'descendant' ? old.id : parent.id,
                },
              });
        const other = c.store.put('job', {
          ...member,
          ...(state === 'healed'
            ? { configurationHeal: { at: new Date(at).toISOString() } }
            : { status: state }),
        });
        c.operation({
          status: 'cancelled',
          cancelledAt: new Date(at).toISOString(),
          handoverHealReason: 'orphan',
        });
        c.heal();
        c.store.put('job', { ...other, status: 'failed', code: 'OTHER', error: 'Another failure' });
        c.heal();
        c.heal();
        assert.equal(
          c.store.all('job').filter((j) => j.payload?.retryOf === old.id).length,
          relation === 'descendant' ? 1 : 0,
        );
        assert.ok(c.store.get('job', old.id).configurationHeal || other.configurationHeal);
      } finally {
        c.store.close();
      }
    });

test('transient Graph read timeout inside the guard closes the attempt as transient', async (t) => {
  const c = fixture();
  t.after(() => c.store.close());
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  t.mock.method(globalThis, 'fetch', async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  const preview = c.intuneConfiguration.previewTransition.bind(c.intuneConfiguration);
  c.intuneConfiguration.previewTransition = async (...args) => {
    const snapshot = await preview(...args);
    return { ...snapshot, steps: snapshot.steps.filter((s) => s.kind === 'category') };
  };
  await assert.rejects(
    c.worker.assignmentInheritance.handover(c.tenant, c.source, c.target, {
      beforeWrite: () => {
        if (c.store.all('intuneConfigurationOperation').length)
          return graph.request(c.tenant, '/deviceAppManagement/mobileApps/guard-read');
      },
    }),
    { code: 'GRAPH_TIMEOUT' },
  );
  const [o] = c.store.all('intuneConfigurationOperation');
  assert.equal(o.failureClass, 'transient');
  assert.equal(o.status, 'cancelled');
});

for (const status of [403, 502])
  test(`hand-over non-JSON ${status} fails instead of skipping configuration`, async (t) => {
    const c = fixture();
    t.after(() => c.store.close());
    const graph = new Graph('', '');
    graph.accessToken = async () => 'fixture-token';
    t.mock.method(
      globalThis,
      'fetch',
      async () => new Response('<html>gateway error</html>', { status }),
    );
    const request = c.graph.request.bind(c.graph);
    c.graph.request = (tenant, path, method = 'GET', ...args) =>
      method !== 'GET'
        ? graph.request(tenant, path, method, ...args)
        : request(tenant, path, method, ...args);
    await assert.rejects(
      c.worker.assignmentInheritance.handover(c.tenant, c.source, c.target),
      (error) => {
        assert.equal(error.code, 'GRAPH_NON_JSON');
        assert.equal(error.httpStatus, status);
        assert.equal('status' in error, false);
        return true;
      },
    );
    const [o] = c.store.all('intuneConfigurationOperation');
    assert.equal(o.status, status === 403 ? 'partial' : 'cancelled');
    assert.equal(o.failureClass, status === 403 ? 'permanent' : 'transient');
    assert.equal(c.store.get('publication', c.target.id).handedOverAt, undefined);
  });

test('deleted journal in an in-flight catch never creates an operation without its id', async () => {
  const c = fixture();
  try {
    const snapshot = await c.intuneConfiguration.previewTransition(
      c.tenant,
      c.source.appId,
      c.target.appId,
    );
    await assert.rejects(
      c.intuneConfiguration.applyTransition(c.tenant, snapshot, {
        beforeWrite: () => {
          c.store.remove('intuneConfigurationOperation', snapshot.id);
          throw Error('Operation disappeared');
        },
      }),
      /Operation disappeared/,
    );
    assert.ok(c.store.all('intuneConfigurationOperation').every((o) => o.id === snapshot.id));
  } finally {
    c.store.close();
  }
});

function tickWorker(c) {
  const worker = new Worker(c.store, c.graph, '', c.dataDir, undefined, { now: c.now });
  worker.assignmentInheritance = c.worker.assignmentInheritance;
  return worker;
}

test('periodic worker tick heals an idle orphan without restart or a new attempt', async () => {
  const c = fixture();
  try {
    const o = c.operation();
    const worker = tickWorker(c);
    const controlTick = worker.controlTick();
    await worker.tick();
    await controlTick;
    assert.equal(c.store.get('intuneConfigurationOperation', o.id).status, 'cancelled');
  } finally {
    c.store.close();
  }
});

for (const entry of ['tick', 'recover'])
  test(`worker ${entry} audits a thrown heal once and continues`, async (t) => {
    const c = fixture();
    t.after(() => c.store.close());
    const worker = tickWorker(c);
    t.mock.method(c.worker.assignmentInheritance, 'healHandoverOperations', () => {
      throw Error('Heal failed Bearer private-token ' + 'x'.repeat(600));
    });
    const old = c.job({ kind: 'fixture', status: entry === 'tick' ? 'queued' : 'running' });
    t.mock.method(worker, 'run', async (job) =>
      c.store.put('job', { ...job, status: 'succeeded' }),
    );
    const controlTick = entry === 'tick' ? worker.controlTick() : undefined;
    await worker[entry]();
    await controlTick;
    assert.equal(c.store.get('job', old.id).status, entry === 'tick' ? 'succeeded' : 'interrupted');
    assert.equal(
      c.store.db
        .prepare(
          "SELECT COUNT(*) AS n FROM audit WHERE action = 'intune.configuration.handover.heal.failed'",
        )
        .get().n,
      1,
    );
    const audit = c.store
      .events('')
      .find((e) => e.action === 'intune.configuration.handover.heal.failed');
    assert.match(audit.detail.error, /Bearer \[redacted\]/);
    assert.doesNotMatch(audit.detail.error, /private-token/);
    assert.ok(audit.detail.error.length <= 500);
  });

for (const reason of ['none', 'stale', 'irrelevant'])
  test(`heal does not read jobs without a recent closed hand-over (${reason})`, (t) => {
    const c = fixture();
    t.after(() => c.store.close());
    if (reason !== 'none')
      c.operation({
        status: 'cancelled',
        handoverHealReason: 'orphan',
        cancelledAt: new Date(reason === 'stale' ? at - 14 * 86400000 - 1 : at).toISOString(),
        ...(reason === 'irrelevant' ? { publicationId: c.target.id } : {}),
      });
    const all = c.store.all.bind(c.store);
    t.mock.method(c.store, 'all', (kind, ...args) => {
      assert.notEqual(kind, 'job', 'No jobs can heal in this pass');
      return all(kind, ...args);
    });
    c.heal();
  });

test('heal reads transition ownership once per customer and skips cheap exclusions first', (t) => {
  const c = fixture();
  t.after(() => c.store.close());
  c.operation();
  c.operation();
  c.operation({ publicationId: c.target.id });
  c.operation({ origin: 'operator' });
  c.operation({ status: 'completed' });
  let reads = 0;
  const all = c.store.all.bind(c.store);
  t.mock.method(c.store, 'all', (kind, ...args) => {
    if (kind === 'versionTransition') reads++;
    return all(kind, ...args);
  });
  c.heal();
  assert.equal(reads, 1);
});

for (const patch of [
  { status: 'completed' },
  { status: 'cancelled' },
  { origin: 'operator' },
  { publicationId: 'owned' },
])
  test(`cheap orphan exclusion avoids other record kinds: ${JSON.stringify(patch)}`, (t) => {
    const c = fixture();
    t.after(() => c.store.close());
    c.operation(patch);
    const all = c.store.all.bind(c.store);
    t.mock.method(c.store, 'all', (kind, ...args) => {
      assert.ok(['tenant', 'intuneConfigurationOperation'].includes(kind), kind);
      return all(kind, ...args);
    });
    c.heal();
  });

test('transient owning hand-over job is healed once with its original publication pair', () => {
  const c = fixture();
  try {
    const owner = c.job({
      kind: 'handover',
      code: 'GRAPH_NETWORK',
      error: 'Original failure',
      payload: {
        recipeId: c.recipe.id,
        automatic: true,
        previousPublicationId: c.source.id,
        publicationId: c.target.id,
      },
    });
    c.operation({ owningJobId: owner.id });
    c.heal();
    c.heal();
    const retries = c.store.all('job').filter((j) => j.payload?.retryOf === owner.id);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].kind, 'handover');
    assert.equal(retries[0].payload.previousPublicationId, c.source.id);
    assert.equal(retries[0].payload.publicationId, c.target.id);
  } finally {
    c.store.close();
  }
});

test('two failed siblings spend only one heal in the same pass', () => {
  const c = fixture();
  try {
    const parent = c.job({ code: 'OTHER', error: 'Another failure' });
    const payload = { ...parent.payload, retryOf: parent.id };
    const first = c.job({ payload });
    const second = c.job({ payload });
    c.operation();
    c.heal();
    const retries = c.store
      .all('job')
      .filter((j) => [first.id, second.id].includes(j.payload?.retryOf));
    assert.equal(retries.length, 1);
  } finally {
    c.store.close();
  }
});

for (const condition of ['automatic', 'sweep', 'guided', 'managed', 'msp bulk', 'age'])
  test(`retire recovery excludes only ${condition} with no active competitor`, () => {
    const c = fixture();
    try {
      const old = c.job();
      const patch = {
        automatic: { payload: { ...old.payload, automatic: false } },
        sweep: { payload: { ...old.payload, sweep: true } },
        guided: { payload: { ...old.payload, guidedId: 'workflow' } },
        managed: { payload: { ...old.payload, managedCampaign: true } },
        'msp bulk': { payload: { ...old.payload, mspBulkTargetId: 'workflow' } },
        age: { finishedAt: new Date(at - 14 * 86400000 - 1).toISOString() },
      }[condition];
      c.store.put('job', { ...old, ...patch });
      c.operation();
      c.heal();
      assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf).length, 0);
    } finally {
      c.store.close();
    }
  });

test('a second open operation prevents requeue until all profile blockers are closed', () => {
  const c = fixture();
  try {
    const old = c.job();
    c.operation();
    c.operation({ publicationId: c.target.id });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload.retryOf === old.id).length, 0);
  } finally {
    c.store.close();
  }
});

test('one-time recovery does not become general transient retry for a healed job', () => {
  const c = fixture();
  try {
    const old = c.job();
    c.operation();
    c.heal();
    const fresh = c.store.all('job').find((j) => j.payload.retryOf === old.id);
    c.store.put('job', {
      ...fresh,
      status: 'failed',
      code: 'GRAPH_TIMEOUT',
      error: 'Original failure',
    });
    c.operation({ owningJobId: fresh.id });
    c.heal();
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload.retryOf === fresh.id).length, 0);
  } finally {
    c.store.close();
  }
});

test('worker restart requeues the owner of a running journal', () => {
  const c = fixture();
  try {
    const job = c.job({ status: 'running' });
    const o = c.operation({ status: 'running', owningJobId: job.id });
    c.worker.recover();
    assert.equal(c.store.get('job', job.id).status, 'queued');
    assert.equal(c.store.get('intuneConfigurationOperation', o.id).status, 'running');
  } finally {
    c.store.close();
  }
});

async function publishFixture() {
  const { packageRevisionFixture } = await import('./package-revisions-fixture.js');
  const f = await packageRevisionFixture({ now: () => at });
  const { AssignmentInheritance } = await import('../server/assignment-inheritance.js');
  f.worker.assignmentInheritance = new AssignmentInheritance(f.store, f.worker, { now: () => at });
  f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoPublish: true,
    updatePolicy: { coverage: 'both' },
  });
  const op = f.store.put('intuneConfigurationOperation', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    status: 'cancelled',
    origin: 'handover',
    handoverHealReason: 'orphan',
    cancelledAt: new Date(at).toISOString(),
    steps: [],
  });
  const job = (patch = {}) =>
    f.store.put('job', {
      tenantId: f.tenant.id,
      status: 'failed',
      kind: 'publish',
      createdAt: new Date(at - 600000).toISOString(),
      error: legacy,
      code: 'CONFIGURATION_OPERATION_PENDING',
      uploadAttempted: false,
      details: { operationId: op.id },
      payload: { recipeId: f.recipe.id, buildId: f.build.id, automatic: true, updatesOnly: true },
      ...patch,
    });
  return { ...f, job, op, heal: () => f.worker.assignmentInheritance.healHandoverOperations() };
}

test('blocked automatic publish uses automaticPublishRetry once, retaining its current-policy checks', async () => {
  const c = await publishFixture();
  try {
    const old = c.job();
    let calls = 0;
    const retry = c.worker.automaticPublishRetry.bind(c.worker);
    c.worker.automaticPublishRetry = (...args) => {
      calls++;
      return retry(...args);
    };
    c.heal();
    c.heal();
    const fresh = c.store.all('job').filter((j) => j.payload.retryOf === old.id);
    assert.equal(fresh.length, 1);
    assert.equal(calls, 1);
    assert.equal(fresh[0].uploadAttempted, false);
    assert.equal(c.store.get('job', old.id).configurationHeal.newJobId, fresh[0].id);
  } finally {
    c.store.close();
  }
});

test('publish heal skip stays durable after an already queued upload fails for another reason', async () => {
  const c = await publishFixture();
  try {
    const old = c.job();
    const active = c.job({ status: 'queued' });
    c.heal();
    c.store.put('job', { ...active, status: 'failed', code: 'OTHER', error: 'Another failure' });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === old.id).length, 0);
    assert.equal(c.store.get('job', old.id).configurationHeal.skipped, 'activePublish');
  } finally {
    c.store.close();
  }
});

test('both blocked publish purposes upload exactly once across heal passes', async (t) => {
  const c = await publishFixture();
  t.after(() => c.store.close());
  c.store.put('publication', {
    ...c.publication,
    id: 'installation-line',
    appId: c.graph.add(c.tenant.id).id,
    updatesOnly: false,
  });
  const update = c.job();
  const install = c.job({ payload: { ...update.payload, updatesOnly: false } });
  const uploads = [];
  c.worker.readiness = undefined;
  c.worker.runner = async (_root, action, input) => {
    assert.equal(action, 'Publish');
    uploads.push(input.updatesOnly);
    const app = c.graph.add(c.tenant.id, input.publicationKey, c.recipe.name);
    Object.assign(app, {
      publishingState: 'published',
      committedContentVersion: '1',
      installExperience: { runAsAccount: 'system' },
    });
    return { appId: app.id };
  };
  c.heal();
  const first = c.store.all('job').filter((j) => j.payload?.retryOf);
  assert.equal(first.length, 1);
  const deferred = first[0].payload.retryOf === update.id ? install : update;
  assert.equal(c.store.get('job', deferred.id).configurationHeal, undefined);
  await c.worker.run(first[0]);
  assert.equal(c.store.get('job', first[0].id).status, 'succeeded');
  c.heal();
  const second = c.store.all('job').filter((j) => j.payload?.retryOf === deferred.id);
  assert.equal(second.length, 1);
  await c.worker.run(second[0]);
  assert.equal(c.store.get('job', second[0].id).status, 'succeeded');
  c.heal();
  c.heal();
  assert.deepEqual(uploads.sort(), [false, true]);
  for (const old of [install, update])
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === old.id).length, 1);
});

test('publish outside the retry chain with another build only defers recovery', async (t) => {
  const c = await publishFixture();
  t.after(() => c.store.close());
  const old = c.job();
  const active = c.job({ status: 'running', payload: { ...old.payload, buildId: c.old.id } });
  c.heal();
  assert.equal(c.store.get('job', old.id).configurationHeal, undefined);
  c.store.put('job', { ...active, status: 'succeeded' });
  c.heal();
  c.heal();
  assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === old.id).length, 1);
});

test('publish in the same retry chain stays skipped despite a different purpose and build', async (t) => {
  const c = await publishFixture();
  t.after(() => c.store.close());
  const old = c.job();
  const active = c.job({
    status: 'running',
    payload: { ...old.payload, retryOf: old.id, updatesOnly: false, buildId: c.old.id },
  });
  c.heal();
  assert.equal(c.store.get('job', old.id).configurationHeal.skipped, 'retryChain');
  c.store.put('job', { ...active, status: 'failed', code: 'OTHER', error: 'Another failure' });
  c.heal();
  assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === old.id).length, 1);
});

test('an active retire outside the retry chain only defers recovery', (t) => {
  const c = fixture();
  t.after(() => c.store.close());
  c.operation({
    status: 'cancelled',
    cancelledAt: new Date(at).toISOString(),
    handoverHealReason: 'orphan',
  });
  const old = c.job();
  const active = c.job({ status: 'running' });
  c.heal();
  assert.equal(c.store.get('job', old.id).configurationHeal, undefined);
  c.store.put('job', { ...active, status: 'failed', code: 'OTHER', error: 'Another failure' });
  c.heal();
  c.heal();
  assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === old.id).length, 1);
});

for (const condition of [
  'operation id',
  'created after closure',
  'deployment profile',
  'handover kind',
])
  test(`blocked recovery excludes only ${condition}`, (t) => {
    const c = fixture();
    t.after(() => c.store.close());
    const operation = c.operation({
      status: 'cancelled',
      cancelledAt: new Date(at).toISOString(),
      handoverHealReason: 'orphan',
    });
    const old = c.job();
    const patch = {
      'operation id': { details: { operationId: 'different-operation' } },
      'created after closure': { createdAt: new Date(at + 1).toISOString() },
      'deployment profile': { payload: { ...old.payload, recipeId: 'another-profile' } },
      'handover kind': { kind: 'handover' },
    }[condition];
    c.store.put('job', { ...old, ...patch });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === old.id).length, 0);
    assert.equal(c.store.get('job', old.id).configurationHeal, undefined);
    assert.equal(c.store.get('intuneConfigurationOperation', operation.id).status, 'cancelled');
  });

for (const lock of ['storage', 'platformUpdates'])
  test(`heal leaves the operation and blocked job untouched while ${lock} is locked`, (t) => {
    const c = fixture();
    t.after(() => c.store.close());
    const operation = c.operation();
    const old = c.job();
    if (lock === 'storage') c.worker.storage.locked = true;
    else t.mock.method(c.worker.platformUpdates, 'record', () => ({ phase: 'installing' }));
    c.heal();
    assert.deepEqual(c.store.get('intuneConfigurationOperation', operation.id), operation);
    assert.deepEqual(c.store.get('job', old.id), old);
    assert.equal(c.store.all('job').length, 1);
  });

for (const condition of [
  'attempted',
  'uncertain',
  'manual',
  'installation context',
  'lifecycle',
  'automation off',
  'version changed',
  'purpose changed',
  'build missing',
  'active publish',
  'unresolved upload',
])
  test(`publish heal refuses ${condition}`, async () => {
    const c = await publishFixture();
    try {
      let patch = {};
      if (condition === 'attempted') patch.uploadAttempted = true;
      if (condition === 'uncertain') patch.uploadAttempted = undefined;
      const old = c.job(patch);
      if (condition === 'manual')
        c.store.put('job', { ...old, payload: { ...old.payload, automatic: false } });
      if (condition === 'installation context')
        c.worker.assertInstallationContext = () => {
          throw Error('Context no longer allowed');
        };
      if (condition === 'lifecycle')
        c.worker.deployment.assertLifecycleAvailable = () => {
          throw Error('Lifecycle protected');
        };
      if (condition === 'automation off' || condition === 'purpose changed')
        c.store.put('subscription', {
          ...c.store.get('subscription', c.tenant.id + ':' + c.recipe.id),
          ...(condition === 'automation off'
            ? { autoPublish: false }
            : { updatePurpose: 'install' }),
        });
      if (condition === 'version changed')
        c.store.put('release', { ...c.release, version: '99.0' });
      if (condition === 'build missing')
        c.store.put('job', { ...old, payload: { ...old.payload, buildId: 'missing' } });
      if (condition === 'active publish') c.job({ status: 'queued' });
      if (condition === 'unresolved upload') c.job({ uploadAttempted: true });
      c.heal();
      c.heal();
      assert.equal(c.store.all('job').filter((j) => j.payload.retryOf === old.id).length, 0);
    } finally {
      c.store.close();
    }
  });

test('owning timeout schedules the same job and preserves code and phase', async () => {
  const c = fixture();
  try {
    const owner = c.job({ status: 'queued' });
    c.store.put('subscription', {
      id: `${c.tenant.id}:${owner.payload.recipeId}`,
      tenantId: c.tenant.id,
      recipeId: owner.payload.recipeId,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'inherit',
    });
    const preview = c.intuneConfiguration.previewTransition.bind(c.intuneConfiguration);
    c.intuneConfiguration.previewTransition = async (...args) => {
      const snapshot = await preview(...args);
      return { ...snapshot, steps: snapshot.steps.filter((s) => s.kind === 'category') };
    };
    const request = c.graph.request.bind(c.graph);
    c.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
      if (method !== 'GET') {
        await options.beforeWrite?.();
        throw Object.assign(Error('Graph timed out'), {
          code: 'GRAPH_TIMEOUT',
          details: { method, path: '/deviceAppManagement/mobileApps/{id}/categories/$ref' },
        });
      }
      return request(tenant, path, method, body, options);
    };
    c.worker.assignmentInheritance.retire = (tenant, job) =>
      c.worker.assignmentInheritance.handover(tenant, c.source, c.target, { owningJobId: job.id });
    await c.worker.run(owner);
    const saved = c.store.get('job', owner.id);
    assert.equal(saved.status, 'queued');
    assert.ok(Date.parse(saved.notBefore) > c.now());
    assert.equal(saved.code, 'GRAPH_TIMEOUT');
    assert.equal(saved.details.phase, 'Category');
    assert.equal(saved.details.method, 'POST');
    const [operation] = c.store.all('intuneConfigurationOperation', c.tenant.id);
    assert.equal(operation.status, 'cancelled');
    assert.equal(operation.owningJobId, owner.id);
    c.heal();
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === owner.id).length, 0);
    // JSON records remain readable with optional owner/failure/heal fields; no schema migration.
    const { Store } = await import('../server/store.js');
    const { join } = await import('node:path');
    const read = new Store(join(c.dataDir, 'factory.sqlite'), { now: c.now });
    try {
      assert.equal(
        read.get('intuneConfigurationOperation', operation.id).failureClass,
        'transient',
      );
      assert.equal(read.get('job', owner.id).status, 'queued');
    } finally {
      read.close();
    }
  } finally {
    c.store.close();
  }
});

test('Supersedence failure carries its phase without copying a Graph body into details', async () => {
  const c = fixture();
  try {
    c.intuneConfiguration.previewTransition = async () => ({ steps: [] });
    c.worker.assignmentInheritance.supersede = async () => {
      throw Object.assign(Error('Failure'), {
        code: 'GRAPH_NETWORK',
        details: {
          method: 'POST',
          path: '/deviceAppManagement/mobileApps/{id}/updateRelationships',
        },
      });
    };
    await assert.rejects(
      c.worker.assignmentInheritance.handover(c.tenant, c.source, c.target, { supersede: true }),
      (error) => {
        assert.equal(error.details.phase, 'Supersedence');
        return true;
      },
    );
  } finally {
    c.store.close();
  }
});

for (const reason of ['transient', 'orphan'])
  test(`legacy timeout without ownership heals its exact failed app-pair attempt once after ${reason}`, () => {
    const c = fixture();
    try {
      const owner = c.job({ error: 'The operation was aborted due to timeout', code: undefined });
      const unrelated = c.job({
        error: owner.error,
        code: undefined,
        payload: {
          ...owner.payload,
          publicationId: c.target.id,
          successorPublicationId: c.source.id,
        },
      });
      c.operation({
        origin: undefined,
        owningJobId: undefined,
        failureClass: undefined,
        error: owner.error,
        status: 'cancelled',
        cancelledAt: new Date(at).toISOString(),
        handoverHealReason: reason,
      });
      c.heal();
      c.heal();
      assert.equal(c.store.all('job').filter((j) => j.payload.retryOf === owner.id).length, 1);
      assert.equal(c.store.all('job').filter((j) => j.payload.retryOf === unrelated.id).length, 0);
    } finally {
      c.store.close();
    }
  });

test('failure message text alone never classifies a hand-over as a transport timeout', async () => {
  const c = fixture();
  try {
    const snapshot = await c.intuneConfiguration.previewTransition(
      c.tenant,
      c.source.appId,
      c.target.appId,
    );
    c.graph.request = async () => {
      throw Error('A socket timed out while validating a setting');
    };
    await assert.rejects(
      c.intuneConfiguration.applyTransition(c.tenant, { ...snapshot, origin: 'handover' }),
      /timed out/,
    );
    const o = c.store.get('intuneConfigurationOperation', snapshot.id);
    assert.equal(o.status, 'partial');
    assert.equal(o.failureClass, 'unknown');
  } finally {
    c.store.close();
  }
});

test('pending guard labels legacy operation metadata as unknown without inventing ownership', () => {
  const c = fixture();
  try {
    c.operation({ origin: undefined, failureClass: undefined, owningJobId: undefined });
    assert.throws(
      () => c.worker.deployment.assertLifecycleAvailable(c.tenant.id, undefined, c.recipe.id),
      (error) => {
        assert.equal(error.details.origin, 'unknown');
        assert.equal(error.details.failureClass, 'unknown');
        assert.ok(!('owningJobId' in error.details));
        return true;
      },
    );
  } finally {
    c.store.close();
  }
});

for (const closure of ['operator', 'replaced'])
  for (const shape of ['coded', 'legacy message'])
    test(`blocked ${shape} job is retried once after a ${closure} closure without a heal reason`, () => {
      const c = fixture();
      try {
        const blocked = c.job(shape === 'coded' ? {} : { code: undefined });
        c.operation({
          status: 'cancelled',
          cancelledAt: new Date(at).toISOString(),
          failureClass: undefined,
          ...(closure === 'operator'
            ? { cancelledBy: 'operator', error: 'The operation was aborted due to timeout' }
            : { error: 'Replaced by a new hand-over attempt.' }),
        });
        c.heal();
        c.heal();
        const retries = c.store.all('job').filter((j) => j.payload?.retryOf === blocked.id);
        assert.equal(retries.length, 1);
        assert.equal(retries[0].kind, 'retire');
        assert.equal(c.store.get('job', blocked.id).configurationHeal.newJobId, retries[0].id);
      } finally {
        c.store.close();
      }
    });

test('timed-out owner of a hand-over is not retried after an operator closure', () => {
  const c = fixture();
  try {
    const error = 'The operation was aborted due to timeout';
    const owner = c.job({ error, code: undefined });
    c.operation({
      error,
      failureClass: undefined,
      status: 'cancelled',
      cancelledAt: new Date(at).toISOString(),
      cancelledBy: 'operator',
    });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf).length, 0);
    assert.equal(c.store.get('job', owner.id).configurationHeal, undefined);
  } finally {
    c.store.close();
  }
});

test('blocked job is not retried when the operator closure is older than the window', () => {
  const c = fixture();
  try {
    // Created before the closure and finished inside the job window: only the closure window excludes it.
    c.job({
      createdAt: new Date(at - 16 * 86400000).toISOString(),
      finishedAt: new Date(at - 86400000).toISOString(),
    });
    c.operation({
      status: 'cancelled',
      cancelledAt: new Date(at - 15 * 86400000).toISOString(),
      cancelledBy: 'operator',
    });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf).length, 0);
  } finally {
    c.store.close();
  }
});

for (const failureClass of ['guard', 'permanent', 'unknown'])
  test(`coded job blocked by an operator-cancelled ${failureClass} operation is retried once`, () => {
    const c = fixture();
    try {
      const o = c.operation({
        failureClass,
        status: 'cancelled',
        cancelledAt: new Date(at).toISOString(),
        cancelledBy: 'operator',
      });
      const blocked = c.job({ details: { operationId: o.id } });
      c.heal();
      c.heal();
      assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf === blocked.id).length, 1);
    } finally {
      c.store.close();
    }
  });

test('coded job naming another operation is not retried after an operator closure', () => {
  const c = fixture();
  try {
    c.operation({
      status: 'cancelled',
      cancelledAt: new Date(at).toISOString(),
      cancelledBy: 'operator',
    });
    const blocked = c.job({ details: { operationId: 'another-operation' } });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf).length, 0);
    assert.equal(c.store.get('job', blocked.id).configurationHeal, undefined);
  } finally {
    c.store.close();
  }
});

test('current-shape transient owner is not retried after an operator closure', () => {
  const c = fixture();
  try {
    const owner = c.job({
      code: 'GRAPH_TIMEOUT',
      error: 'Microsoft Graph did not answer in time.',
    });
    c.operation({
      failureClass: 'transient',
      owningJobId: owner.id,
      status: 'cancelled',
      cancelledAt: new Date(at).toISOString(),
      cancelledBy: 'operator',
    });
    c.heal();
    assert.equal(c.store.all('job').filter((j) => j.payload?.retryOf).length, 0);
    assert.equal(c.store.get('job', owner.id).configurationHeal, undefined);
  } finally {
    c.store.close();
  }
});

test('blocked automatic publish is retried once after an operator closure', async () => {
  const c = await publishFixture();
  try {
    c.store.put('intuneConfigurationOperation', {
      ...c.op,
      handoverHealReason: undefined,
      cancelledBy: 'operator',
    });
    const old = c.job();
    c.heal();
    c.heal();
    const fresh = c.store.all('job').filter((j) => j.payload.retryOf === old.id);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].uploadAttempted, false);
  } finally {
    c.store.close();
  }
});
