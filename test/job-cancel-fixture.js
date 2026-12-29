import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

export const at = Date.parse('2026-12-01T12:00:00Z');
const password = 'Job cancel fixture 2026';

/** The complete application on a package with a published app: jobs come from its routes and services. */
export async function cancelFixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const now = () => at,
    f = await packageRevisionFixture({ now }),
    options = {
      store: f.store,
      dataDir: f.data,
      graph: f.graph,
      runner: async (root, action, input) =>
        action === 'ValidateRecipe' ? { valid: true } : f.runner(root, action, input),
      password,
      now,
      storageOptions: { disk: () => ({ bavail: 500 * 1024 ** 3, bsize: 1 }) },
      contentRefreshOptions: {
        now,
        measure: async (_root, input) => ({
          schema: 1,
          detection: input.build.id === f.old.id ? 'old' : 'current',
          requirement: 'same',
          requirementProperties: 'same',
          commands: 'same',
          updateCommands: 'same',
          payload: 'same',
          cosmetic: 'same',
        }),
      },
    },
    c = createApplication(options),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await c.worker.waitForBackground();
    f.store.close();
    rmSync(f.data, { recursive: true, force: true });
  });
  // Nothing in these tests may reach for the real catalogue feed.
  c.worker.lastSyncAttempt = at;
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const base = `http://127.0.0.1:${port}/api`,
    session = { cookie: '', 'x-csrf-token': '' };
  const api = async (path, method = 'GET', body = undefined, headers = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...session, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username) => {
    const response = await api('/login', 'POST', { username, password });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    session.cookie = response.headers.get('set-cookie').split(';')[0];
    session['x-csrf-token'] = response.data.csrf;
  };
  await login('admin');
  const home = '/tenants/' + f.tenant.id,
    // Not what the app has already, so carrying it out shows as a write.
    assignment = { target: 'allDevices', intent: 'required' },
    external = f.graph.add(f.tenant.id, randomUUID(), 'External app'),
    jobs = (status = 'queued') =>
      f.store.all('job', f.tenant.id).filter((job) => job.status === status);
  /** A request that must be accepted. */
  const send = async (path, body = {}, method = 'POST', root = home) => {
    const { status, data } = await api(root + path, method, body);
    assert.ok(status < 300, `${path}: ${status} ${JSON.stringify(data)}`);
    return data;
  };
  const upload = (body = {}) =>
    send(`/builds/${f.build.id}/publish`, { updatesOnly: false, allowDuplicate: true, ...body });
  return {
    ...f,
    ...c,
    options,
    now,
    password,
    api,
    login,
    session,
    base,
    home,
    send,
    jobs,
    assignment,
    external,
    recipePath: '/recipes/' + f.recipe.id,
    check: () => send(`/recipes/${f.recipe.id}/discover`),
    startBuild: () => send(`/recipes/${f.recipe.id}/build`),
    upload,
    assign: () => send(`/publications/${f.publication.id}/assignments`, assignment),
    assignExternal: () => send(`/deployments/${external.id}/assignments`, assignment),
    rebuild: async () => {
      const { data } = await api(`${home}/recipes/${f.recipe.id}/rebuild-preview`);
      return send(`/recipes/${f.recipe.id}/rebuild`, { revision: data.revision, force: true });
    },
    cancel: (id, tenantId = f.tenant.id) =>
      api(`/tenants/${tenantId}/jobs/${id}/cancel`, 'POST', {}),
    /** The outcome an attempt left on a job; the job itself came from a route or service. */
    fail: (job, fields = {}) => {
      f.store.put('job', {
        ...f.store.get('job', job.id),
        cancellable: undefined,
        status: 'failed',
        error: 'It failed.',
        attemptId: randomUUID(),
        startedAt: new Date(at).toISOString(),
        finishedAt: new Date(at).toISOString(),
        ...fields,
      });
      return f.store.get('job', job.id);
    },
    automate: (fields = {}) =>
      f.store.put('subscription', {
        id: f.tenant.id + ':' + f.recipe.id,
        tenantId: f.tenant.id,
        recipeId: f.recipe.id,
        enabled: true,
        autoBuild: true,
        autoPublish: true,
        assignmentMode: 'none',
        lastCheckedAt: '2026-01-01T00:00:00Z',
        ...fields,
      }),
  };
}

/** A plan and its execution through the automation API, approved by an administrator. */
export async function automationApi(f, kind, resourceId, request) {
  const { data } = await f.api('/automation-identities', 'POST', {
    name: 'Pipeline',
    tenantIds: [f.tenant.id],
    actions: [kind + ':write'],
    expiresAt: new Date(at + 3600000).toISOString(),
    requestsPerMinute: 100,
  });
  const call = async (path, body) => {
    const response = await fetch(`${f.base}/automation/v1/customers/${f.tenant.id}${path}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + data.token,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.ok(response.status < 300, JSON.stringify(result));
    return result;
  };
  const path = `/operations/${kind}/plans`,
    plan = await call(path, {
      resourceId,
      expectedDirectoryId: f.tenant.directoryId,
      request,
    }),
    review = { reviewDigest: plan.reviewDigest };
  await f.send(`/automation${path}/${plan.id}/approve`, review);
  await call(`${path}/${plan.id}/execute`, review);
}
