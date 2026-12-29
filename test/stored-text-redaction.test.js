import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { createBuildResponses } from '../server/build-response.js';
import { Attention } from '../server/attention.js';
import { Notifications } from '../server/notifications.js';
import { createApplication } from '../server/index.js';
import { notificationConfigFixture, notificationFixture } from './notifications-fixture.js';
import { tempDir } from './temp.js';
import { profileFixture } from './profile-fixture.js';
import { fixture as stallFixture, ago } from './update-stalls-fixture.js';

// Error text stored before 0.55.0 redacted it at the source.
const signature = 'Zm9yZ2VkLXNpZ25hdHVyZQ%3D%3D';
const signedUrl = `https://fixture.blob.core.windows.net/content/package.intunewin?sv=2024-11-04&se=2026-12-10&sp=r&sig=${signature}`;
const storedError = `Upload failed: PUT ${signedUrl} returned 403`;
const leaks = (value) => {
  const text = JSON.stringify(value);
  return text.includes(signature) || text.includes('sv=2024-11-04');
};

test('item 13: the job presenter redacts a signed URL in stored error text', () => {
  const responses = createBuildResponses(() => []);
  const job = responses.job({
    id: 'job-1',
    kind: 'publish',
    status: 'failed',
    error: storedError,
    message: `Waiting for ${signedUrl}`,
    uploadReconciliation: { state: 'operator', error: storedError },
    payload: { recipe: { uri: 'https://example.com/setup.msi?channel=stable' } },
  });
  assert.equal(leaks(job), false);
  assert.match(job.error, /package\.intunewin\?\[redacted\]/);
  // A field that is not free text keeps its value.
  assert.equal(job.payload.recipe.uri, 'https://example.com/setup.msi?channel=stable');
});

test('round 12: a parameter named for a signature is redacted in every field, first in a query, after &amp; or in a fragment', () => {
  const responses = createBuildResponses(() => []);
  const secrets = Array.from({ length: 7 }, (_, index) => `ROUND12SECRET${index}`);
  const stored = {
    id: 'job-round-12',
    kind: 'publish',
    status: 'running',
    message: `Waiting for https://h.example/p?oauth_signature=${secrets[0]}&x=1`,
    progress: [
      `Reading https://h.example/p?x=1&amp;api_sig=${secrets[1]}`,
      `Opened https://h.example/p#access_sig=${secrets[2]}`,
      `oauth_signature=${secrets[3]} was sent`,
    ],
    payload: {
      recipe: {
        uri: `https://h.example/p?api_sig=${secrets[4]}`,
        source: 'https://example.com/setup.msi?channel=stable&design=wide',
      },
    },
    error: `Download of https://h.example/p#sig=${secrets[5]} failed`,
    result: { link: `https://h.example/p?X-Amz-Signature=${secrets[6]}&x=1` },
  };
  const job = responses.job(stored);
  const text = JSON.stringify(job);
  for (const secret of secrets) assert.equal(text.includes(secret), false, secret);
  assert.equal(job.message, 'Waiting for https://h.example/p?[redacted]');
  assert.equal(job.payload.recipe.uri, 'https://h.example/p?[redacted]');
  assert.equal(job.progress[2], 'oauth_signature=[redacted] was sent');
  // Unsigned definitions stay readable, a parameter that merely contains "sig" included.
  assert.equal(
    job.payload.recipe.source,
    'https://example.com/setup.msi?channel=stable&design=wide',
  );
});

test('item 13: the job presenter redacts every stored string by value, also in retries and arrays', () => {
  const responses = createBuildResponses(() => []);
  const stored = {
    id: 'job-2',
    kind: 'publish',
    status: 'failed',
    retry: { attempts: 2, lastError: storedError },
    details: { attempts: [{ outcome: storedError }], lines: [storedError, 'plain'] },
    payload: { recipe: { uri: 'https://example.com/setup.msi?channel=stable' } },
  };
  const before = JSON.stringify(stored);
  const job = responses.job(stored);
  assert.equal(leaks(job), false);
  assert.match(job.retry.lastError, /package\.intunewin\?\[redacted\]/);
  assert.match(job.details.lines[0], /package\.intunewin\?\[redacted\]/);
  assert.equal(job.details.lines[1], 'plain');
  // The request definition is not error text; the stored record itself is never rewritten.
  assert.equal(job.payload.recipe.uri, 'https://example.com/setup.msi?channel=stable');
  assert.equal(JSON.stringify(stored), before);
});

test('item 13: the activity presenter redacts a signed URL in stored error text', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const dataDir = tempDir('redaction-activity-');
  const c = createApplication({ dataDir, password: 'Redaction fixture password 2026' });
  const tenant = c.store.put('tenant', { id: 'local', name: 'Local', directoryId: randomUUID() });
  const recipe = c.store.put('recipe', { id: randomUUID(), tenantId: tenant.id, name: 'Fixture' });
  c.store.put('job', {
    id: randomUUID(),
    tenantId: tenant.id,
    kind: 'publish',
    status: 'failed',
    payload: { recipeId: recipe.id },
    error: storedError,
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Redaction fixture password 2026' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const response = await fetch(`${base}/tenants/${tenant.id}/jobs/activity`, {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  const jobs = body.jobs || body.items || body;
  assert.ok(JSON.stringify(jobs).includes('package.intunewin?[redacted]'));
  assert.equal(leaks(body), false);
});

test('item 13: attention item details redact a signed URL in stored error text', (t) => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'alpha', name: 'Alpha', directoryId: randomUUID() });
  const recipe = store.put('recipe', { id: randomUUID(), tenantId: tenant.id, name: 'Fixture' });
  store.put('job', {
    id: randomUUID(),
    tenantId: tenant.id,
    kind: 'assign',
    status: 'queued',
    waitReason: 'deliveryDeferred',
    payload: { recipeId: recipe.id },
    message: storedError,
    code: 'DELIVERY_DEFERRED',
    details: {},
    lifecycleWaitStartedAt: now - 7 * 60 * 60_000,
  });
  const items = new Attention(store, { now: () => now }).forTenant(tenant.id);
  const wait = items.find((item) => item.id.startsWith('delivery-wait:'));
  assert.ok(wait, 'the six-hour wait item is raised');
  assert.match(wait.detail, /package\.intunewin\?\[redacted\]/);
  assert.equal(leaks(items), false);
});

test('round 11: attention items follow the stored-record rules, keeping an unsigned vendor URL readable', (t) => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'alpha', name: 'Alpha', directoryId: randomUUID() });
  const recipe = store.put('recipe', { id: randomUUID(), tenantId: tenant.id, name: 'Fixture' });
  const vendor = 'https://downloads.example.com/get?product=setup&version=1.2.3';
  for (const message of [`Waiting for ${vendor}`, `Waiting for ${signedUrl}`])
    store.put('job', {
      id: randomUUID(),
      tenantId: tenant.id,
      kind: 'assign',
      status: 'queued',
      waitReason: 'deliveryDeferred',
      payload: { recipeId: recipe.id },
      message,
      code: 'DELIVERY_DEFERRED',
      details: {},
      lifecycleWaitStartedAt: now - 7 * 60 * 60_000,
    });
  const waits = new Attention(store, { now: () => now })
    .forTenant(tenant.id)
    .filter((item) => item.id.startsWith('delivery-wait:'));
  assert.equal(waits.length, 2);
  assert.ok(
    waits.some((item) => item.detail.includes(vendor)),
    JSON.stringify(waits),
  );
  assert.ok(waits.some((item) => /package\.intunewin\?\[redacted\]/.test(item.detail)));
  assert.equal(leaks(waits), false);
});

test('item 13: notification history redacts a signed URL in a stored delivery error', (t) => {
  const dir = tempDir('redaction-notifications-');
  const now = Date.parse('2026-12-09T08:00:00Z');
  const store = new Store(join(dir, 'test.sqlite'), { now: () => now });
  t.after(() => store.close());
  const fixture = notificationFixture();
  store.put('tenant', { id: 'a', directoryId: 'directory-a', connectionStatus: 'connected' });
  const service = new Notifications(store, fixture.graph, randomBytes(32), {
    ...fixture.options,
    now: () => now,
  });
  service.save('a', notificationConfigFixture(), 'admin');
  store.put('notificationOutbox', {
    id: randomUUID(),
    tenantId: 'a',
    directoryId: 'directory-a',
    destinationId: 'lab-webhook',
    eventType: 'publication.failed',
    status: 'failed',
    createdAt: new Date(now).toISOString(),
    error: storedError,
  });
  const history = service.view('a').history;
  assert.equal(history.length, 1);
  assert.match(history[0].error, /package\.intunewin\?\[redacted\]/);
  assert.equal(leaks(history), false);
});

test('item 13: a stalled-update attention item redacts a signed URL quoted from a stored cause', (t) => {
  const f = stallFixture(t);
  f.store.put('release', { ...f.release, checkedAt: ago(72) });
  f.store.put('publication', {
    ...f.store.get('publication', 'a:profile:old'),
    id: 'configuration-waiting',
    appId: 'configuration-waiting',
    version: '2.0',
    createdAt: ago(1),
    configurationStatus: 'failed',
    configurationError: storedError,
  });
  const stalled = f.attention.forTenant('a').filter((row) => row.kind === 'update-stalled');
  assert.equal(stalled.length, 1);
  assert.match(stalled[0].detail, /package\.intunewin\?\[redacted\]/);
  assert.equal(leaks(stalled), false);
  // The complete sentence is kept: a stalled-update detail is never clipped.
  assert.ok(stalled[0].detail.endsWith('returned 403'), stalled[0].detail);
});

test('item 13: every string of an attention item is redacted, also a source issue message, through the API', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const password = 'Redaction fixture password 2026';
  const c = createApplication({ dataDir: tempDir('redaction-source-issue-'), password });
  // The cross-customer list leaves out the local workspace.
  const tenant = c.store.put('tenant', { id: 'alpha', name: 'Alpha', directoryId: randomUUID() });
  const recipe = c.store.put('recipe', { id: randomUUID(), tenantId: tenant.id, name: 'Fixture' });
  c.store.put('sourceIssue', {
    id: `${tenant.id}:${recipe.id}`,
    tenantId: tenant.id,
    recipeId: recipe.id,
    class: 'configuration',
    code: 'SOURCE_DOWNLOAD_FAILED',
    message: storedError,
    host: 'fixture.blob.core.windows.net',
    occurrences: 3,
    firstSeenAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const response = await fetch(base + '/attention', { headers: { cookie } });
  assert.equal(response.status, 200);
  const body = await response.json();
  const item = (Array.isArray(body) ? body : body.items || []).find(
    (row) => row.id === 'source-issue:' + recipe.id,
  );
  assert.ok(item, 'the source issue item is shown');
  assert.match(item.sourceIssue.message, /package\.intunewin\?\[redacted\]/);
  assert.equal(leaks(body), false);
  // Only the presentation is redacted.
  assert.equal(
    c.store.get('sourceIssue', `${tenant.id}:${recipe.id}`, tenant.id).message,
    storedError,
  );
});

test('item 13: job details redact a signed URL in the stored request payload, keeping unsigned definitions', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const password = 'Redaction fixture password 2026';
  const c = createApplication({ dataDir: tempDir('redaction-payload-'), password });
  const tenant = c.store.put('tenant', { id: 'alpha', name: 'Alpha', directoryId: randomUUID() });
  const recipe = c.store.put('recipe', { id: randomUUID(), tenantId: tenant.id, name: 'Fixture' });
  const definition = 'https://example.com/setup.msi?channel=stable';
  const job = c.store.put('job', {
    id: randomUUID(),
    tenantId: tenant.id,
    kind: 'build',
    status: 'failed',
    payload: {
      recipeId: recipe.id,
      release: { version: '1.0', uri: signedUrl },
      recipe: { uri: definition },
    },
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const response = await fetch(`${base}/tenants/${tenant.id}/jobs/${job.id}`, {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.payload.release.uri, signedUrl.split('?')[0] + '?[redacted]');
  assert.equal(body.payload.recipe.uri, definition);
  assert.equal(leaks(body), false);
  // Only the presentation is redacted.
  assert.equal(c.store.get('job', job.id, tenant.id).payload.release.uri, signedUrl);
});

test('finding 5: an unsigned vendor URL outside error text stays readable in job details and the automation API', async (t) => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = await profileFixture(undefined, 0, '127.0.0.1', () => now);
  t.after(f.close);
  const vendor = 'https://downloads.example.com/get?product=setup&version=1.2.3';
  const put = (id, fields) =>
    f.store.put('job', {
      id,
      tenantId: 'local',
      kind: 'build',
      status: 'running',
      createdAt: new Date(now).toISOString(),
      payload: {},
      ...fields,
    });
  put('unsigned', {
    message: `Downloading ${vendor}`,
    result: { sourceUrl: vendor },
    error: `Download failed: GET ${vendor}&token=private returned 403`,
  });
  put('signed', { message: `Uploading to ${signedUrl}`, result: { uploadUrl: signedUrl } });
  const details = async (id) => {
    const response = await f.api(`/tenants/local/jobs/${id}`);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };
  const unsigned = await details('unsigned');
  assert.equal(unsigned.message, `Downloading ${vendor}`);
  assert.equal(unsigned.result.sourceUrl, vendor);
  // Error text still loses every URL query: it can quote a credential that carries no signature name.
  assert.match(unsigned.error, /get\?\[redacted\]/);
  assert.ok(!unsigned.error.includes('token=private'));
  const signed = await details('signed');
  assert.equal(leaks(signed), false);
  assert.match(signed.message, /package\.intunewin\?\[redacted\]/);
  assert.match(signed.result.uploadUrl, /package\.intunewin\?\[redacted\]/);

  const identity = await f.api('/automation-identities', 'POST', {
    name: 'Redaction reader',
    actions: ['package-jobs:read'],
    tenantIds: ['local'],
    expiresAt: new Date(now + 86400000).toISOString(),
  });
  assert.equal(identity.status, 201, JSON.stringify(identity.data));
  const automation = async (id) => {
    const response = await fetch(`${f.base}/api/automation/v1/customers/local/package-jobs/${id}`, {
      headers: { Authorization: 'Bearer ' + identity.data.token },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await automation('unsigned')).message, `Downloading ${vendor}`);
  const automated = await automation('signed');
  assert.equal(leaks(automated), false);
  assert.match(automated.message, /package\.intunewin\?\[redacted\]/);
  // Only the presentation is redacted.
  assert.equal(f.store.get('job', 'signed', 'local').result.uploadUrl, signedUrl);
});

test('stored command errors lose credentials in retries while request definitions stay intact', () => {
  const cmd = 'setup /password "Zq1\\" Zq2" /qn';
  const stored = {
    id: 'job-command',
    kind: 'build',
    status: 'failed',
    error: cmd,
    retry: { lastError: JSON.stringify(['-Password', 'Zq3']) },
    payload: { recipe: { installArgs: '-Password $env:PW' } },
  };
  const before = JSON.stringify(stored);
  const job = createBuildResponses(() => []).job(stored);
  assert.equal(job.error, 'setup /password [redacted]');
  assert.deepEqual(JSON.parse(job.retry.lastError), ['-Password', '[redacted]']);
  assert.deepEqual(job.payload, stored.payload);
  assert.equal(JSON.stringify(stored), before);
});
