import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedErrorDetails } from '../server/error-details.js';
import {
  assertLiveContext,
  assertCreatedContext,
  assertBoundContext,
} from '../server/installation-context.js';
import { createApplication } from '../server/index.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

test('context guards retain expected context and the observed account, including unknown', () => {
  for (const account of ['system', undefined, 'future-value']) {
    const app = { installExperience: { runAsAccount: account } },
      details = { expected: 'user', live: account || 'unknown' };
    const verify = (error) => {
      assert.deepEqual(error.details, details);
      assert.equal(error.status, 409);
      return true;
    };
    assert.throws(() => assertLiveContext(app, 'user'), verify);
    assert.throws(() => assertCreatedContext(app, 'user'), verify);
    assert.throws(
      () => assertBoundContext(null, 'tenant', 'app', app, { installContext: 'user' }),
      verify,
    );
  }
  assert.equal(assertLiveContext({ installExperience: { runAsAccount: 'user' } }, 'user'), 'user');
});

test('details must serialize to a plain object within 2048 UTF-8 bytes', () => {
  const atLimit = { text: 'x'.repeat(2037) };
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit)), 2048);
  assert.deepEqual(boundedErrorDetails(atLimit), atLimit);
  assert.deepEqual(boundedErrorDetails(Object.assign(Object.create(null), { expected: 'user' })), {
    expected: 'user',
  });
  const circular = {};
  circular.self = circular;
  for (const value of [
    { text: 'x'.repeat(2038) },
    { text: 'é'.repeat(1024) },
    null,
    [],
    new Date(),
    new (class Details {})(),
    circular,
    { value: 1n },
    {
      toJSON() {
        return [];
      },
    },
    {
      get value() {
        throw Error('Cannot read');
      },
    },
  ])
    assert.equal(boundedErrorDetails(value), undefined);
});

test('API mismatch includes context details and drops invalid details without changing denied destinations', async (t) => {
  const f = await packageRevisionFixture();
  const c = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    password: 'Fixture password 2026!',
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    f.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Fixture password 2026!' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const path = `${base}/tenants/${f.tenant.id}/builds/${f.build.id}/update-preview/${f.publication.id}`;
  f.app.installExperience.runAsAccount = 'user';
  const response = await fetch(path, { headers: { cookie } }),
    body = await response.json();
  assert.equal(response.status, 409, JSON.stringify(body));
  assert.equal(body.code, 'INSTALL_CONTEXT_MISMATCH');
  assert.deepEqual(body.details, { expected: 'system', live: 'user' });
  const deniedDestinations = [{ tenantId: f.tenant.id, reason: 'Disabled' }];
  for (const details of [{ text: 'é'.repeat(1024) }, ['not a plain object']]) {
    c.worker.packageRevisions.preview = async () => {
      throw Object.assign(Error('Denied'), {
        status: 403,
        code: 'USER_INSTALLATIONS_DISABLED',
        details,
        deniedDestinations,
      });
    };
    const denied = await fetch(path, { headers: { cookie } }),
      data = await denied.json();
    assert.equal(denied.status, 403);
    assert.equal(Object.hasOwn(data, 'details'), false);
    assert.deepEqual(data.deniedDestinations, deniedDestinations);
  }
});

test('failed replacement jobs drop oversized details and clear diagnostics from a prior attempt', async (t) => {
  const f = await packageRevisionFixture();
  t.after(() => f.store.close());
  const job = await f.queue();
  f.worker.runner = async () => {
    throw Object.assign(Error('Staging failed'), {
      code: 'INSTALL_CONTEXT_MISMATCH',
      details: { text: 'é'.repeat(1024) },
    });
  };
  await f.worker.run({ ...job, details: { expected: 'user', live: 'system' } });
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'INSTALL_CONTEXT_MISMATCH');
  assert.equal(Object.hasOwn(failed, 'details'), false);
  assert.equal(f.app.committedContentVersion, '1');
  assert.equal(f.graph.writes.length, 0);
});
