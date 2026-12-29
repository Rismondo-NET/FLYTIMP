import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { profileFixture } from './profile-fixture.js';
import {
  exportProfile,
  resolveProfile,
  parsePortable,
  serializePortable,
  revision,
} from '../server/portable-profiles.js';
import { automationCli } from '../tools/automation-cli.mjs';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';

async function fixture(
  t,
  actions = ['profiles:read', 'profiles:plan', 'profiles:apply', 'jobs:read'],
) {
  const f = await profileFixture();
  t.after(f.close);
  const creation = await f.api('/automation-identities', 'POST', {
    name: 'CI fixture',
    tenantIds: ['local'],
    actions,
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  assert.equal(creation.status, 201);
  const token = creation.data.token,
    identity = creation.data.identity,
    request = async (path, method = 'GET', body, key) => {
      const response = await fetch(f.base + '/api/automation/v1' + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          ...(key ? { 'Idempotency-Key': key } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, data: await response.json() };
    };
  const profile = f.store.all('recipe', 'local')[0],
    document = exportProfile(profile),
    bindings = Object.fromEntries(
      Object.entries(document.spec.references).map(([field, ref]) => [ref, profile[field]]),
    );
  return { ...f, identity, token, request, profile, document, bindings };
}
const planBody = (f) => ({
  document: f.document,
  bindings: f.bindings,
  profileId: f.profile.id,
  expectedRevision: revision(f.store.get('recipe', f.profile.id, 'local')),
  expectedDirectoryId: null,
});
async function plan(f, key = 'plan-1') {
  const result = await f.request('/customers/local/profile-plans', 'POST', planBody(f), key);
  assert.equal(result.status, 201, JSON.stringify(result));
  return result.data;
}
const executeBody = (p) => ({
  reviewDigest: p.reviewDigest,
  expectedRevision: p.expectedRevision,
  expectedDirectoryId: p.expectedDirectoryId,
});

test('a full automation IP table evicts oldest clients and still authenticates a new valid client', async (t) => {
  const f = await fixture(t),
    identities = f.automationIdentities;
  let now = Date.now();
  identities.now = () => now;
  for (let i = 0; i < 10000; i++) identities.preRate('client-' + i);
  assert.equal(identities.attempts.size, 10000);
  const context = identities.authenticate({
    ip: '198.51.100.1',
    secure: true,
    headers: { authorization: 'Bearer ' + f.token },
  });
  assert.equal(context.identityId, f.identity.id);
  assert.equal(identities.attempts.size, 10000);
  assert.equal(identities.attempts.has('client-0'), false);
  assert.equal(identities.authorize(context, 'local', 'profiles:read').id, 'local');
  for (let i = 1; i < 300; i++) identities.preRate('198.51.100.1');
  assert.throws(
    () =>
      identities.authenticate({
        ip: '198.51.100.1',
        secure: true,
        headers: { authorization: 'Bearer ' + f.token },
      }),
    { status: 429 },
  );
  now += 60000;
  assert.equal(
    identities.authenticate({
      ip: '198.51.100.1',
      secure: true,
      headers: { authorization: 'Bearer ' + f.token },
    }).identityId,
    f.identity.id,
  );
  assert.equal(identities.attempts.size, 1);
});

test('automation credentials are hashed, scoped, expiring and absent from listings and audit', async (t) => {
  const f = await fixture(t);
  assert.ok(!JSON.stringify(f.store.all('automationIdentity')).includes(f.token));
  assert.ok(!JSON.stringify(f.store.events('')).includes(f.token));
  assert.ok(!JSON.stringify((await f.api('/automation-identities')).data).includes('secretHash'));
  assert.equal((await f.request('/customers/local/profiles')).status, 200);
  assert.equal((await f.request('/customers/other/profiles')).status, 404);
  f.automationIdentities.now = () => Date.now() + 2 * 86400000;
  assert.equal((await f.request('/customers/local/profiles')).status, 401);
});
test('read-only credentials validate without mutations and cannot plan or execute', async (t) => {
  const f = await fixture(t, ['profiles:read']);
  assert.equal(
    (await f.request('/customers/local/profiles/validate', 'POST', { document: f.document }))
      .status,
    200,
  );
  assert.equal(
    (await f.request('/customers/local/profile-plans', 'POST', planBody(f), 'blocked')).status,
    403,
  );
  assert.equal(f.store.all('automationPlan').length, 0);
  assert.equal(f.store.all('automationJob').length, 0);
});
test('browser sessions never replace bearer credentials and bearer cannot access browser APIs', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.api('/automation/v1/customers/local/profiles')).status, 401);
  const response = await fetch(f.base + '/api/tenants', {
    headers: { Authorization: 'Bearer ' + f.token },
  });
  assert.equal(response.status, 401);
  const mutation = await fetch(f.base + '/api/automation-identities', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + f.token, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(mutation.status, 401);
});
test('reviewed import jobs are durable, exactly idempotent and preserve opaque bindings', async (t) => {
  const f = await fixture(t);
  f.document.spec.recipe.suppressDesktopShortcut = true;
  const p = await plan(f),
    again = await plan(f);
  assert.equal(p.id, again.id);
  assert.ok(!JSON.stringify(p).includes(f.profile.iconUrl));
  const path = '/customers/local/profile-plans/' + p.id + '/execute',
    first = await f.request(path, 'POST', executeBody(p), 'apply');
  assert.equal(first.status, 202);
  assert.equal((await f.request(path, 'POST', executeBody(p), 'apply')).data.id, first.data.id);
  assert.equal((await f.request(path, 'POST', executeBody(p), 'other-key')).data.id, first.data.id);
  assert.equal(f.store.all('automationJob').length, 1);
  assert.equal(f.store.get('automationJob', first.data.id).origin, 'operator');
  await f.automationApi.tick();
  const status = await f.request('/customers/local/jobs/' + first.data.id);
  assert.equal(status.data.status, 'completed');
  assert.equal(f.store.get('recipe', f.profile.id, 'local').iconUrl, f.profile.iconUrl);
  assert.equal(f.store.get('recipe', f.profile.id, 'local').suppressDesktopShortcut, true);
  assert.deepEqual(f.counts(), { buildCalls: 0, publishCalls: 0 });
});
test('an applied profile that changes the publisher records its old and new settings', async (t) => {
  const f = await fixture(t);
  const apply = async (key) => {
    const p = await plan(f, key);
    const path = '/customers/local/profile-plans/' + p.id + '/execute';
    const answer = await f.request(path, 'POST', executeBody(p), key + '-apply');
    assert.equal(answer.status, 202, JSON.stringify(answer.data));
    await f.automationApi.tick();
    return f.store
      .events('local')
      .filter((event) => event.action === 'automation.profile.applied')
      .map((event) => (typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail));
  };
  f.document.spec.recipe.suppressDesktopShortcut = true;
  assert.equal((await apply('first'))[0].before, undefined, 'other changes add nothing');
  f.document.spec.recipe.signerPattern = 'CN="New Publisher", O="New Publisher"';
  const change = (await apply('second')).find((event) => event.before);
  assert.ok(change, 'the publisher change is in the audit entry');
  assert.equal(change.before.signerPattern, f.profile.signerPattern);
  assert.deepEqual(change.after, {
    requireSignature: true,
    signerPattern: 'CN="New Publisher", O="New Publisher"',
    signerIssuer: f.profile.signerIssuer || '',
  });
});
test('revocation after queue stops apply and cannot be bypassed by existing plans', async (t) => {
  const f = await fixture(t),
    p = await plan(f);
  const job = (
    await f.request(
      '/customers/local/profile-plans/' + p.id + '/execute',
      'POST',
      executeBody(p),
      'apply',
    )
  ).data;
  await f.api('/automation-identities/' + f.identity.id, 'DELETE');
  await f.automationApi.tick();
  assert.equal(f.store.get('automationJob', job.id).status, 'cancelled');
  assert.equal((await f.request('/customers/local/profiles')).status, 401);
  assert.equal(revision(f.store.get('recipe', f.profile.id)), revision(f.profile));
});
test('stale revisions, expired plans, wrong review digest and changed directory block execution', async (t) => {
  for (const mode of ['stale', 'expired', 'digest', 'directory']) {
    const f = await fixture(t),
      p = await plan(f);
    let body = executeBody(p);
    if (mode === 'stale') f.store.put('recipe', { ...f.profile, installArgs: 'changed' });
    if (mode === 'expired') f.automationApi.now = () => Date.now() + 7200000;
    if (mode === 'digest') body.reviewDigest = '0'.repeat(64);
    if (mode === 'directory')
      f.store.put('tenant', { ...f.store.get('tenant', 'local'), directoryId: 'new-directory' });
    const result = await f.request(
      '/customers/local/profile-plans/' + p.id + '/execute',
      'POST',
      body,
      'apply',
    );
    assert.equal(result.status, 409, mode);
    assert.equal(f.store.all('automationJob').length, 0);
  }
});
test('idempotency conflicts, queue-time revision changes and rate limits fail closed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-01T08:00:00Z') });
  const f = await fixture(t),
    p = await plan(f);
  assert.equal(
    (
      await f.request(
        '/customers/local/profile-plans',
        'POST',
        { ...planBody(f), document: { ...f.document, metadata: { name: 'Changed' } } },
        'plan-1',
      )
    ).status,
    409,
  );
  const job = (
    await f.request(
      '/customers/local/profile-plans/' + p.id + '/execute',
      'POST',
      executeBody(p),
      'apply',
    )
  ).data;
  f.store.put('recipe', { ...f.profile, installArgs: 'keep external edit' });
  await f.automationApi.tick();
  assert.equal(f.store.get('automationJob', job.id).status, 'failed');
  assert.equal(f.store.get('recipe', f.profile.id).installArgs, 'keep external edit');
  const identity = f.store.get('automationIdentity', f.identity.id);
  f.store.put('automationIdentity', { ...identity, requestsPerMinute: 1 });
  assert.equal((await f.request('/customers/local/profiles')).status, 429);
});
test('portable JSON/YAML round trips exclude raw private content and reject unknown keys and aliases', async (t) => {
  const f = await fixture(t),
    original = {
      ...f.profile,
      installScript: 'secret installer command',
      manualUrl: 'https://private.invalid/token',
      iconBase64: 'binary-secret',
    };
  const document = exportProfile(original),
    raw = serializePortable(document, 'yaml');
  assert.ok(!raw.includes('secret installer'));
  assert.ok(!raw.includes('private.invalid'));
  assert.ok(!raw.includes('binary-secret'));
  const bindings = Object.fromEntries(
    Object.entries(document.spec.references).map(([field, ref]) => [ref, original[field]]),
  );
  assert.equal(resolveProfile(parsePortable(raw), bindings).installScript, original.installScript);
  assert.throws(() => parsePortable({ ...document, tenantId: 'private-id' }));
  assert.throws(() => parsePortable('value: &x [1]\nother: *x'));
  assert.throws(() => resolveProfile(document, {}), /binding/);
  assert.throws(
    () => resolveProfile(document, { ...bindings, secret: 'unexpected' }),
    /unexpected/,
  );
});

test('profile export exposes per-field inline selection and safe reasons over API and CLI', async (t) => {
  const f = await fixture(t);
  f.store.put('recipe', {
    ...f.profile,
    installArgs: '/quiet',
    uninstallArgs: 'PIDKEY=fixture-key',
  });
  const path = '/customers/local/profiles/' + f.profile.id + '/export';
  const normal = await f.request(path);
  assert.equal(normal.data.document.spec.references.installArgs, 'binding-installArgs');
  const selected = await f.request(path + '?inline=installArgs,uninstallArgs');
  assert.equal(selected.status, 200);
  assert.equal(selected.data.document.spec.recipe.installArgs, '/quiet');
  assert.equal(selected.data.document.spec.references.uninstallArgs, 'binding-uninstallArgs');
  assert.deepEqual(selected.data.inlineWarnings, [
    { field: 'uninstallArgs', reason: 'credential-like-content' },
  ]);
  assert.equal((await f.request(path + '?inline=githubConnectionId')).status, 400);
  const yaml = await fetch(
    f.base + '/api/automation/v1' + path + '?format=yaml&inline=installArgs,uninstallArgs',
    { headers: { Authorization: 'Bearer ' + f.token } },
  );
  assert.equal(parsePortable(await yaml.text()).spec.recipe.installArgs, '/quiet');
  assert.deepEqual(
    JSON.parse(yaml.headers.get('X-FLYTIMP-Inline-Warnings')),
    selected.data.inlineWarnings,
  );
  const warnings = [];
  const cli = await automationCli(
    [
      'export',
      '--profile',
      f.profile.id,
      '--customer',
      'local',
      '--inline',
      'installArgs,uninstallArgs',
    ],
    {
      env: { FACTORY_URL: f.base, FACTORY_AUTOMATION_TOKEN: f.token },
      output() {},
      warn: (message) => warnings.push(message),
    },
  );
  assert.deepEqual(cli, selected.data.document);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /uninstallArgs.*credential/i);
  assert.ok(!JSON.stringify(warnings).includes('fixture-key'));
});

test('legacy inline credentialed URLs validate and plan with warnings and redacted review data', async (t) => {
  const f = await fixture(t);
  const payload = planBody(f);
  const profile = payload.document.spec.recipe;
  const secret = 'fixture-review-url-secret';
  profile.companyPortal = { informationUrl: `https://example.com/help#access_token=${secret}` };
  profile.msixDependencies = [
    { uri: `https://example.com/tokens/${secret}/library.msix`, sha256: 'a'.repeat(64) },
  ];
  const validated = await f.request('/customers/local/profiles/validate', 'POST', {
    document: payload.document,
  });
  const expectedWarnings = ['companyPortal', 'msixDependencies'].map((field) => ({
    field,
    reason: 'credential-like-content',
  }));
  assert.equal(validated.status, 200);
  assert.deepEqual(validated.data.inlineWarnings, expectedWarnings);
  assert.ok(!JSON.stringify(validated.data).includes(secret));
  assert.deepEqual(validated.data.redactedFields, ['companyPortal', 'msixDependencies']);
  assert.deepEqual(
    validated.data.requiredBindings,
    Object.values(payload.document.spec.references),
  );
  assert.ok(validated.data.requiredBindings.length > 0);
  const bindings = Object.fromEntries(
    validated.data.requiredBindings.map((name) => [name, payload.bindings[name]]),
  );
  const submitted = { ...payload, bindings };
  const preview = await f.request(
    '/customers/local/profile-plans',
    'POST',
    submitted,
    'legacy-urls',
  );
  assert.equal(preview.status, 201);
  assert.deepEqual(preview.data.inlineWarnings, expectedWarnings);
  assert.ok(!JSON.stringify(preview.data).includes(secret));
  assert.ok(!JSON.stringify(f.store.all('automationPlan')).includes(secret));
  assert.ok(!JSON.stringify(f.store.all('automationRequest')).includes(secret));
  assert.equal(
    (
      await f.request(
        `/customers/local/profile-plans/${preview.data.id}/execute`,
        'POST',
        executeBody(preview.data),
        'apply-legacy',
      )
    ).status,
    202,
  );
  await f.automationApi.tick();
  const saved = f.store.get('recipe', f.profile.id, 'local');
  assert.equal(saved.companyPortal.informationUrl, profile.companyPortal.informationUrl);
  assert.equal(saved.msixDependencies[0].uri, profile.msixDependencies[0].uri);

  // A plan saved by an earlier release may still have the original review document and diff.
  const oldResponse = {
    ...preview.data,
    inlineWarnings: undefined,
    document: payload.document,
    changes: [{ field: 'companyPortal', before: undefined, after: profile.companyPortal }],
  };
  const record = f.store.get('automationPlan', preview.data.id, 'local');
  f.store.put('automationPlan', {
    ...record,
    document: oldResponse.document,
    changes: oldResponse.changes,
    inlineWarnings: undefined,
  });
  const request = f.store
    .all('automationRequest', 'local')
    .find(({ response }) => response.id === preview.data.id);
  f.store.put('automationRequest', { ...request, response: oldResponse });
  const [read, replay] = await Promise.all([
    f.request(`/customers/local/profile-plans/${preview.data.id}`),
    f.request('/customers/local/profile-plans', 'POST', submitted, 'legacy-urls'),
  ]);
  for (const result of [read, replay]) {
    assert.ok(!JSON.stringify(result.data).includes(secret));
    assert.deepEqual(result.data.inlineWarnings, expectedWarnings);
  }
});
test('portal viewers and operators cannot create or revoke automation identities', async (t) => {
  const f = await fixture(t);
  for (const [id, role, portalOnly] of [
    ['portal', 'viewer', true],
    ['operator', 'operator', false],
  ]) {
    f.store.put('user', {
      id,
      role,
      portalOnly,
      tenantIds: ['local'],
      passwordHash: passwordHash('Fixture password 2026'),
    });
    await f.login(id, 'Fixture password 2026');
    assert.equal((await f.api('/automation-identities')).status, 403);
    for (const path of [f.identity.id, f.identity.id + '/entry'])
      assert.equal((await f.api('/automation-identities/' + path, 'DELETE')).status, 403);
  }
});
test('CLI validates and diffs offline, requires explicit reviewed digest and never follows redirects', async (t) => {
  const f = await fixture(t),
    dir = tempDir('factory-cli-'),
    file = join(dir, 'profile.yaml'),
    planFile = join(dir, 'plan.json');
  writeFileSync(file, serializePortable(f.document, 'yaml'));
  let calls = 0;
  const dependencies = {
    env: {},
    request: () => {
      calls++;
      throw Error('Unexpected network');
    },
    output: () => {},
  };
  assert.equal((await automationCli(['validate', '--file', file], dependencies)).valid, true);
  assert.deepEqual(
    (await automationCli(['diff', '--before', file, '--after', file], dependencies)).changes,
    [],
  );
  assert.equal(calls, 0);
  writeFileSync(planFile, JSON.stringify(await plan(f)));
  await assert.rejects(
    () =>
      automationCli(['apply', '--plan', planFile, '--url', f.base, '--customer', 'local'], {
        ...dependencies,
        env: { FACTORY_AUTOMATION_TOKEN: f.token },
      }),
    /review-digest/,
  );
});

test('administrator can revoke during storage maintenance while normal mutations remain blocked', async (t) => {
  const f = await fixture(t);
  f.storage.locked = true;
  assert.equal((await f.api('/automation-identities/' + f.identity.id, 'DELETE')).status, 200);
  assert.equal((await f.api('/automation-identities', 'POST', {})).status, 409);
  assert.equal((await f.request('/customers/local/profiles')).status, 401);
});

test('named profile collisions fail at planning and are rechecked immediately before applying', async (t) => {
  const f = await fixture(t),
    body = planBody(f);
  delete body.profileId;
  body.expectedRevision = 'absent';
  assert.equal(
    (await f.request('/customers/local/profile-plans', 'POST', body, 'duplicate')).status,
    409,
  );
  body.document = structuredClone(f.document);
  body.document.spec.recipe.profileName = 'CI Profile';
  const p = (await f.request('/customers/local/profile-plans', 'POST', body, 'new')).data;
  assert.ok(p.id);
  const job = (
    await f.request(
      '/customers/local/profile-plans/' + p.id + '/execute',
      'POST',
      executeBody(p),
      'apply',
    )
  ).data;
  f.store.put('recipe', {
    ...f.profile,
    id: 'external-peer',
    profileName: 'CI Profile',
    isDefaultProfile: false,
  });
  await f.automationApi.tick();
  assert.equal(f.store.get('automationJob', job.id).status, 'failed');
  assert.equal(
    f.store.all('recipe', 'local').filter((r) => r.profileName === 'CI Profile').length,
    1,
  );
});
test('cursor pagination uses consistent ordering for legacy mixed-case profile identities', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'B', 'a-1', 'Z'])
    f.store.put('recipe', {
      ...f.profile,
      id,
      profileName: 'Legacy ' + id,
      isDefaultProfile: false,
    });
  const expected = f.store
    .all('recipe', 'local')
    .map((r) => r.id)
    .sort((a, b) => a.localeCompare(b));
  let after = '',
    seen = [];
  do {
    const result = await f.request(
      '/customers/local/profiles?limit=2&after=' + encodeURIComponent(after),
    );
    assert.equal(result.status, 200);
    seen.push(...result.data.items.map((r) => r.id));
    after = result.data.nextCursor;
  } while (after);
  assert.deepEqual(seen, expected);
});

test('profile imports recheck active campaign and desired ownership before queueing and committing', async (t) => {
  for (const kind of ['campaignTarget', 'desiredPlan']) {
    const f = await fixture(t),
      p = await plan(f),
      record = {
        id: 'protected',
        tenantId: 'local',
        recipeId: f.profile.id,
        status: kind === 'campaignTarget' ? 'waiting' : 'planned',
      };
    f.store.put(kind, record);
    const path = '/customers/local/profile-plans/' + p.id + '/execute';
    assert.equal((await f.request(path, 'POST', executeBody(p), 'blocked')).status, 409, kind);
    f.store.remove(kind, record.id);
    const job = (await f.request(path, 'POST', executeBody(p), 'queued')).data;
    assert.ok(job.id);
    f.store.put(kind, record);
    await f.automationApi.tick();
    assert.equal(f.store.get('automationJob', job.id).status, 'failed', kind);
    assert.equal(revision(f.store.get('recipe', f.profile.id)), revision(f.profile));
    assert.deepEqual(f.counts(), { buildCalls: 0, publishCalls: 0 });
  }
});

test('automation imports enforce shared EXE preflight for manual, custom and freshly discovered types', async (t) => {
  for (const mode of ['manual', 'custom', 'saved', 'after-queue']) {
    const f = await fixture(t),
      recipe = {
        ...f.profile,
        filters: {},
        installArgs: '',
        installScript: '',
        uninstallFile: '',
        uninstallRegistryKey: undefined,
        uninstallScript: '',
        detectionMode: 'automatic',
        detectionPath: '',
        detectionFile: '',
        detectionRegistryKey: undefined,
        detectionScript: '',
      };
    if (mode === 'manual') {
      recipe.source = 'manual';
      recipe.manualType = 'exe';
      recipe.manualUrl = 'https://example.invalid/setup.exe';
      recipe.manualVersion = '1.0';
      recipe.manualSha256 = '0'.repeat(64);
    }
    if (mode === 'custom') {
      recipe.source = 'custom';
      recipe.customSourceId = '12345678-1234-4234-8234-123456789012';
      recipe.customSourceVersionId = '12345678-1234-4234-8234-123456789013';
      f.automationApi.customSources = { discover: () => ({ type: 'exe' }) };
    }
    f.profile = f.store.put('recipe', recipe);
    f.document = exportProfile(f.profile);
    f.bindings = Object.fromEntries(
      Object.entries(f.document.spec.references).map(([field, alias]) => [alias, f.profile[field]]),
    );
    f.store.remove('release', 'local:' + recipe.id);
    if (mode === 'saved')
      f.store.put('release', { id: 'local:' + recipe.id, tenantId: 'local', type: 'exe' });
    const result = await f.request(
      '/customers/local/profile-plans',
      'POST',
      planBody(f),
      'preflight',
    );
    if (mode !== 'after-queue') {
      assert.equal(result.status, 422, mode);
      assert.equal(f.store.all('automationPlan').length, 0);
      continue;
    }
    assert.equal(result.status, 201, 'Unknown type remains configurable until discovery');
    const p = result.data,
      job = (
        await f.request(
          '/customers/local/profile-plans/' + p.id + '/execute',
          'POST',
          executeBody(p),
          'execute',
        )
      ).data;
    f.store.put('release', { id: 'local:' + recipe.id, tenantId: 'local', type: 'exe' });
    await f.automationApi.tick();
    assert.equal(f.store.get('automationJob', job.id).status, 'failed');
    assert.equal(revision(f.store.get('recipe', recipe.id)), revision(f.profile));
    assert.deepEqual(f.counts(), { buildCalls: 0, publishCalls: 0 });
  }
});

test('a credential can be created without an expiry, but only on purpose', async (t) => {
  const f = await fixture(t),
    create = (fields) =>
      f.api('/automation-identities', 'POST', {
        name: 'Service',
        tenantIds: ['local'],
        actions: ['profiles:read'],
        ...fields,
      });
  assert.equal((await create({})).status, 400, 'a forgotten expiry grants nothing');
  assert.equal(
    (await create({ expiresAt: new Date(Date.now() + 400 * 86400000).toISOString() })).status,
    400,
  );
  const { status, data } = await create({ expiresAt: null });
  assert.equal(status, 201);
  assert.equal(data.identity.expiresAt, null);
  const call = () =>
    fetch(f.base + '/api/automation/v1/customers/local/profiles', {
      headers: { Authorization: 'Bearer ' + data.token },
    });
  f.automationIdentities.now = () => Date.now() + 20 * 365 * 86400000;
  assert.equal((await call()).status, 200, 'it still works years later');
  assert.equal((await f.request('/customers/local/profiles')).status, 401);
  // A damaged date never counts as no expiry.
  for (const expiresAt of [undefined, '', 'never']) {
    f.store.put('automationIdentity', {
      ...f.store.get('automationIdentity', data.identity.id),
      expiresAt,
    });
    assert.equal((await call()).status, 401);
  }
});
test('a credential is deleted only after it stopped working, and its token stays refused', async (t) => {
  const f = await fixture(t),
    path = '/automation-identities/' + f.identity.id,
    listed = async () =>
      (await f.api('/automation-identities')).data.identities.find((i) => i.id === f.identity.id);
  assert.equal((await listed()).lastUsedAt, null);
  assert.equal((await f.request('/customers/local/profiles')).status, 200);
  assert.ok(Math.abs(Date.now() - Date.parse((await listed()).lastUsedAt)) < 120000);
  assert.equal((await f.api(path + '/entry', 'DELETE')).status, 409);
  assert.equal((await f.request('/customers/local/profiles')).status, 200);

  const p = await plan(f),
    job = (
      await f.request(
        '/customers/local/profile-plans/' + p.id + '/execute',
        'POST',
        executeBody(p),
        'apply',
      )
    ).data;
  assert.equal((await f.api(path, 'DELETE')).status, 200);
  assert.ok((await listed()).revokedAt, 'revoking keeps the entry');
  assert.equal((await f.api(path + '/entry', 'DELETE')).status, 200);
  assert.equal(await listed(), undefined);
  assert.ok(!f.store.get('automationRate', f.identity.id));
  assert.equal((await f.api(path + '/entry', 'DELETE')).status, 404);
  assert.equal((await f.request('/customers/local/profiles')).status, 401);
  await f.automationApi.tick();
  assert.equal(f.store.get('automationJob', job.id).status, 'cancelled', 'queued work stops');
  assert.deepEqual(
    f.store.db
      .prepare("SELECT action FROM audit WHERE action LIKE 'automation.identity.%' ORDER BY seq")
      .all()
      .map((row) => row.action.split('.').at(-1)),
    ['created', 'revoked', 'deleted'],
  );

  const expired = (
    await f.api('/automation-identities', 'POST', {
      name: 'Short',
      tenantIds: ['local'],
      actions: ['profiles:read'],
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    })
  ).data.identity;
  f.automationIdentities.now = () => Date.now() + 120000;
  assert.equal(
    (await f.api('/automation-identities/' + expired.id + '/entry', 'DELETE')).status,
    200,
  );
});
