import test from 'node:test';
import { stopped } from '../server/stage-check.js';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { AutomationIdentities } from '../server/automation-identities.js';
import {
  exportProfile,
  parsePortable,
  resolveProfile,
  serializePortable,
} from '../server/portable-profiles.js';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { automationCli } from '../tools/automation-cli.mjs';
import { defaults } from '../server/domain.js';
import { passwordHash } from '../server/security.js';

const now = () => Date.parse('2026-11-25T12:00:00Z');

test('MSP tag scopes are rechecked and survive only the reviewed directory binding', (t) => {
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const service = new AutomationIdentities(store, { now });
  const tenant = store.put('tenant', {
    id: 'one',
    directoryId: 'dir',
    tags: ['managed'],
    automationScopeTags: ['managed'],
  });
  const { identity, token } = service.create(
    {
      name: 'Fixture',
      tenantIds: ['*'],
      customerTags: ['managed'],
      actions: ['risk:read'],
      expiresAt: new Date(now() + 60000).toISOString(),
    },
    'admin',
  );
  const context = service.authenticate({
    secure: true,
    ip: '127.0.0.1',
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(identity.customerScope, 'tags');
  assert.equal(service.authorize(context, 'one', 'risk:read').id, 'one');
  assert.throws(() => service.authorize(context, 'one', 'inventory:read'), { status: 403 });
  store.put('tenant', { ...tenant, tags: [] });
  assert.equal(service.authorize(context, 'one', 'risk:read').id, 'one');
  store.put('tenant', { ...tenant, automationScopeTags: [] });
  assert.throws(() => service.authorize(context, 'one', 'risk:read'), { status: 404 });
  store.put('tenant', { ...tenant, directoryId: 'new' });
  assert.throws(() => service.authorize(context, 'one', 'risk:read'), { status: 409 });
});

test('portable profiles keep ordinary commands inline and reject explicit credentials inline', () => {
  const recipe = {
    source: 'evergreen',
    evergreenName: 'Test',
    name: 'Test',
    publisher: 'Fixture',
    architecture: 'x64',
    allowedHosts: ['example.com'],
    signerPattern: 'CN=Fixture,O=Fixture',
    iconSource: 'installer',
    installArgs: '/quiet /norestart',
    postInstallScript: 'Write-Output "installed"',
    uninstallArgs: '--password="fixture-secret"',
    companyPortal: { informationUrl: 'https://example.com/help?token=fixture-secret' },
  };
  const defaultDoc = exportProfile(recipe);
  assert.equal(defaultDoc.spec.references.installArgs, 'binding-installArgs');
  assert.equal(defaultDoc.spec.references.postInstallScript, 'binding-postInstallScript');
  const doc = exportProfile(recipe, { inline: ['installArgs', 'postInstallScript'] });
  assert.equal(doc.spec.recipe.installArgs, recipe.installArgs);
  assert.equal(doc.spec.recipe.postInstallScript, recipe.postInstallScript);
  assert.equal(doc.spec.references.uninstallArgs, 'binding-uninstallArgs');
  assert.equal(doc.spec.references.companyPortal, 'binding-companyPortal');
  assert.ok(!JSON.stringify(doc).includes('fixture-secret'));
  assert.throws(
    () =>
      parsePortable({
        ...doc,
        spec: {
          ...doc.spec,
          recipe: { ...doc.spec.recipe, installArgs: '--api-key fixture-secret' },
        },
      }),
    /secret|binding/i,
  );
});

const credentialFixtures = [
  [
    'MSI administrative and service passwords',
    'installArgs',
    '/qn ADMINPASSWORD=Hunter2secret SQLSVCPASSWORD="Pw0rd!"',
  ],
  [
    'PowerShell pipeline and header',
    'postInstallScript',
    '$sec = "Hunter2secret" | ConvertTo-SecureString -AsPlainText -Force; Invoke-RestMethod -Headers @{"X-Api-Token"="abc123secret"}',
  ],
  ['SQL service password', 'installArgs', 'SQLSVCPASSWORD="Pw0rd!"'],
  [
    'Quoted header without a conversion',
    'postInstallScript',
    'Invoke-RestMethod -Headers @{"X-Api-Token"="abc123secret"}',
  ],
  ['Environment-style password', 'installArgs', 'DB_PASSWORD=abc123'],
  ['Compound token name', 'installArgs', 'x_token=abc'],
  ['Installer product key', 'installArgs', 'PIDKEY=fixture-key'],
  ['License key', 'installArgs', 'LICENSEKEY=fixture-key'],
  ['Pass switch', 'uninstallArgs', '/pass Hunter2'],
  ['Pass switch after an unrelated flag', 'uninstallArgs', '/qn /pass Hunter2'],
  ['Assigned pass switch', 'uninstallArgs', '/pass=Hunter2'],
  ['Personal token URL', 'manualUrl', 'https://example.com/x?pat=abc'],
  ['SSH-style URL user information', 'manualUrl', 'https://user:fixture@sample.invalid/x'],
  ['URL signature', 'iconUrl', 'https://sample.invalid/logo.png?sig=fixture'],
  [
    'PowerShell credential constructor',
    'preInstallScript',
    'New-Object PSCredential("u", ("pw" | ConvertTo-SecureString -AsPlainText -Force))',
  ],
  [
    'PowerShell pipeline without a secret-named variable',
    'preInstallScript',
    '"fixture" |\n  ConvertTo-SecureString -AsPlainText -Force',
  ],
  ['Short HTTP user credentials', 'installArgs', '-u user:fixture'],
  ['Long HTTP user credentials', 'installArgs', '--user "user:fixture"'],
  ['Assigned HTTP user credentials', 'installArgs', '--user=user:fixture'],
  ['sqlcmd password', 'installArgs', 'sqlcmd -S demo -U test -P fixture'],
  ['osql password', 'uninstallScript', 'osql.exe -P "fixture"'],
  ['bcp password', 'installArgs', 'bcp table out data.txt -P fixture'],
  ['PowerShell typed password variable', 'postInstallScript', '[string]$dbPassword = "fixture"'],
  ['PowerShell bare pass key', 'postInstallScript', "@{pass='fixture'}"],
  ['JSON bare pass key', 'postInstallScript', `'{"pass":"fixture"}'`],
  ['Password suffix', 'installArgs', 'SERVICEPASS=fixture'],
  ['Passphrase', 'installArgs', '--passphrase fixture'],
  ['Userpass', 'installArgs', 'userpass=fixture'],
  [
    'PowerShell indirect variable assignment',
    'postInstallScript',
    'Set-Variable -Name password -Value "fixture"',
  ],
  [
    'JSON web token',
    'postInstallScript',
    'Write-Output eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.Zml4dHVyZQ',
  ],
  ['AWS credential identifier', 'installArgs', 'AKIA0000000000000000'],
  ['Slack token', 'uninstallScript', 'Write-Output xoxb-test-fixture-token'],
  ['Slack webhook path', 'manualUrl', 'https://hooks.slack.com/services/T000/B000/fixture'],
  [
    'Teams webhook path',
    'manualUrl',
    'https://fixture.webhook.office.com/webhookb2/fixture/IncomingWebhook/fixture',
  ],
  [
    'Classic Office webhook path',
    'manualUrl',
    'https://outlook.office.com/webhook/fixture/IncomingWebhook/fixture',
  ],
  ['Access token fragment', 'manualUrl', 'https://example.com/help#access_token=fixture'],
  ['Singular token path', 'manualUrl', 'https://example.com/token/fixture'],
  ['Plural token path', 'manualUrl', 'https://example.com/api/tokens/fixture'],
  ['Short password name', 'installArgs', 'pw=fixture'],
  ['Compound short password name', 'detectionScript', "$dbPw = 'fixture'"],
  ['Explicit key prefix', 'detectionScript', "$apiKey = 'fixture'"],
  ['MySQL attached password', 'installArgs', 'mysql -u fixture -pfixture-password'],
  ['MySQL quoted attached password', 'postInstallScript', 'mysql.exe -p"fixture password"'],
  ['MySQL dump attached password', 'installArgs', 'mysqldump -u fixture -pfixture-password'],
  ['HMAC key variable', 'detectionScript', "$hmacKey = 'fixture'"],
  ['AES key variable', 'detectionScript', "$aesKey = 'fixture'"],
  ['App key variable', 'detectionScript', "$appKey = 'fixture'"],
  ['Webhook key variable', 'detectionScript', "$webhookKey = 'fixture'"],
  ['Key vault key variable', 'detectionScript', "$keyVaultKey = 'fixture'"],
  ['Generic camel-case key variable', 'detectionScript', "$myKey = 'fixture'"],
  ['App key switch', 'installArgs', '-AppKey fixture'],
  ['Upper-case install key', 'installArgs', 'INSTALLKEY=fixture'],
  ['Upper-case app key', 'installArgs', 'APPKEY=fixture'],
  ['Serial number', 'installArgs', 'SERIAL=fixture'],
  ['Long serial number', 'installArgs', 'SERIALNUMBER=fixture'],
  ['Serial number switch', 'installArgs', '/SN=fixture'],
  ['License value', 'installArgs', 'LICENSE=fixture'],
  ['Activation code', 'installArgs', 'ACTIVATIONCODE=fixture'],
  ['Activation key', 'installArgs', 'ACTIVATIONKEY=fixture'],
  ['Product key', 'installArgs', 'PRODUCTKEY=fixture'],
  ['Short registration code', 'installArgs', 'REGCODE=fixture'],
  ['Long registration code', 'installArgs', 'REGISTRATIONCODE=fixture'],
  ['Unlock code', 'installArgs', 'UNLOCKCODE=fixture'],
  ['Separated activation code', 'installArgs', '--activation-code fixture'],
];

test('the 0.51.1 portable v1 fixture keeps benign legacy URLs inline on import and export', () => {
  const fixture = readFileSync(
    new URL('./golden/portable-profile-v1-legacy.json', import.meta.url),
    'utf8',
  );
  const legacy = JSON.parse(fixture);
  const recipe = resolveProfile(parsePortable(fixture));
  assert.deepEqual(recipe.companyPortal, legacy.spec.recipe.companyPortal);
  assert.deepEqual(recipe.msixDependencies, legacy.spec.recipe.msixDependencies);
  assert.deepEqual(
    exportProfile(recipe).spec.recipe.companyPortal,
    legacy.spec.recipe.companyPortal,
  );
  assert.deepEqual(
    exportProfile(recipe).spec.recipe.msixDependencies,
    legacy.spec.recipe.msixDependencies,
  );
  recipe.companyPortal.description = 'The documentation uses password=example in commands.';
  const labelOnly = exportProfile(recipe);
  assert.equal(labelOnly.spec.recipe.companyPortal.description, recipe.companyPortal.description);
  assert.equal(
    resolveProfile(labelOnly).companyPortal.description,
    recipe.companyPortal.description,
  );
});

test('offline CLI validates legacy URLs with warnings and diffs their changes without echoing values', async () => {
  const directory = tempDir('factory-portable-legacy-urls-');
  const fixture = new URL('./golden/portable-profile-v1-legacy.json', import.meta.url);
  const document = JSON.parse(readFileSync(fixture, 'utf8'));
  document.spec.references.installArgs = 'installer-arguments';
  const before = join(directory, 'before.json'),
    after = join(directory, 'after.json');
  document.spec.recipe.companyPortal.informationUrl = 'https://h/tokens/fixture-before';
  writeFileSync(before, JSON.stringify(document));
  document.spec.recipe.companyPortal.informationUrl = 'https://h/tokens/fixture-after';
  writeFileSync(after, JSON.stringify(document));
  const options = { output() {} };
  const expectedWarnings = [{ field: 'companyPortal', reason: 'credential-like-content' }];
  const validated = await automationCli(['validate', '--file', before], options);
  assert.deepEqual(validated.inlineWarnings, expectedWarnings);
  assert.deepEqual(validated.requiredBindings, ['installer-arguments']);
  assert.deepEqual(validated.redactedFields, ['companyPortal']);
  const changed = await automationCli(['diff', '--before', before, '--after', after], options);
  assert.deepEqual(changed.inlineWarnings, expectedWarnings);
  assert.deepEqual(
    changed.changes.map(({ field }) => field),
    ['companyPortal'],
  );
  assert.ok(!/fixture-(?:before|after)/.test(JSON.stringify(changed)));
});

test('opt-in export and import accept harmless key-like settings and registry reads', () => {
  const fixture = new URL('./golden/portable-profile-v1-legacy.json', import.meta.url);
  const recipe = resolveProfile(parsePortable(readFileSync(fixture, 'utf8')));
  const cases = [
    ['installArgs', 'KEYBOARD=us'],
    ['installArgs', '-KeyboardLayout us'],
    ['installArgs', 'LicenseFile=fixture.lic'],
    ['installArgs', 'LicenseKeyFile=fixture.lic'],
    ['installArgs', '/LicenseKeyFile=fixture.lic'],
    ['installArgs', 'LICENSE=%INSTALLER_LICENSE%'],
    ['postInstallScript', '$key = Get-Item HKLM:\\Software\\Fixture'],
    ['detectionScript', "$regKey = 'HKLM:\\Software\\Fixture'"],
    ['detectionScript', '$RegistryKey = "HKLM:\\Software\\Fixture"'],
    ['detectionScript', "$key = 'HKCU:\\Software\\Fixture'"],
    ['detectionScript', "$registry_key = 'HKEY_LOCAL_MACHINE\\Software\\Fixture'"],
    ['detectionScript', 'Get-Settings -HotKey F12'],
    ['detectionScript', 'Get-Settings -SortKey name'],
    ['installArgs', 'mysql -P3306 -p'],
    ['installArgs', 'example-tool -pfixture'],
    ['postInstallScript', 'cmake -P fixture.cmake'],
    ['manualUrl', 'https://h/help?keyword=install#keyboard=us'],
  ];
  for (const [field, value] of cases) {
    const warn = [];
    const exported = exportProfile(
      { ...recipe, [field]: value },
      { inline: [field], warnings: warn },
    );
    assert.equal(exported.spec.recipe[field], value);
    assert.deepEqual(warn, []);
    assert.equal(resolveProfile(parsePortable(serializePortable(exported, 'yaml')))[field], value);
  }
});

test('credential fixtures remain bindings with or without explicit inline export and can import as bindings', () => {
  const recipe = {
    name: 'Fixture',
    publisher: 'Fixture',
    evergreenName: 'Fixture',
    architecture: 'x64',
    signerPattern: 'CN=Fixture,O=Fixture',
    allowedHosts: ['example.com'],
    iconSource: 'installer',
  };
  for (const [label, field, value] of credentialFixtures) {
    const warnings = [];
    const standard = exportProfile({ ...recipe, [field]: value });
    const optedIn = exportProfile({ ...recipe, [field]: value }, { inline: [field], warnings });
    assert.equal(standard.spec.references[field], 'binding-' + field, label);
    assert.deepEqual(optedIn, standard, label);
    assert.ok(!JSON.stringify(optedIn).includes(value), label);
    assert.deepEqual(warnings, [{ field, reason: 'credential-like-content' }], label);
    assert.ok(!JSON.stringify(warnings).includes(value), label);
    const refs = { ...optedIn.spec.references };
    delete refs[field];
    const inline = {
      ...optedIn,
      spec: { recipe: { ...optedIn.spec.recipe, [field]: value }, references: refs },
    };
    assert.throws(() => parsePortable(inline), /credential/i, label);
    assert.ok(resolveProfile(optedIn, { ['binding-' + field]: value })[field] === value, label);
  }
});

test('automation scope tags require an admin and audit grants and new wildcard bindings', async (t) => {
  const f = await profileFixture(tempDir('factory-automation-tags-'), 0, '127.0.0.1', now);
  t.after(f.close);
  const identity = async (customerTags) => {
    const result = await f.api('/automation-identities', 'POST', {
      name: 'Test',
      tenantIds: ['*'],
      customerTags,
      actions: ['risk:read'],
      expiresAt: new Date(now() + 60000).toISOString(),
    });
    assert.equal(result.status, 201);
    return result.data;
  };
  const tagged = await identity(['managed']);
  const wildcard = await identity([]);
  assert.equal(
    (
      await f.api('/msp/notifications/customers/local/tags', 'PUT', {
        expectedDirectoryId: null,
        tags: ['managed'],
      })
    ).status,
    200,
  );
  const access = (identity, id) =>
    fetch(`${f.base}/api/automation/v1/customers/${id}/risk`, {
      headers: { Authorization: 'Bearer ' + identity.token },
    });
  assert.equal((await access(tagged, 'local')).status, 404);
  const route = '/automation/scope/customers/local/tags';
  const body = { expectedDirectoryId: null, automationScopeTags: [' Managed '] };
  assert.equal((await f.api(route, 'PUT', { ...body, expectedDirectoryId: 'stale' })).status, 409);
  f.store.put('user', {
    id: 'limited',
    username: 'limited',
    role: 'operator',
    tenantIds: ['local'],
    passwordHash: passwordHash('Fixture account passphrase'),
  });
  await f.login('limited', 'Fixture account passphrase');
  assert.equal((await f.api(route, 'PUT', body)).status, 403);
  assert.equal((await f.api(route)).status, 403);
  await f.login();
  const updated = await f.api(route, 'PUT', body);
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.data.automationScopeTags, ['managed']);
  assert.deepEqual((await f.api(route)).data, updated.data);
  assert.equal((await access(tagged, 'local')).status, 200);
  const scopedEvent = f.store
    .events('local')
    .find(({ action }) => action === 'automation.scope.changed');
  assert.deepEqual(scopedEvent.detail.affectedIdentityIds, [tagged.identity.id]);
  const createdEvent = f.store
    .events('')
    .find(
      ({ action, detail }) =>
        action === 'automation.identity.created' && detail.identityId === tagged.identity.id,
    );
  assert.equal(createdEvent.detail.customerScope, 'tags');
  assert.deepEqual(createdEvent.detail.customerTags, ['managed']);
  f.store.put('tenant', { id: 'new-customer', directoryId: null });
  assert.equal((await access(wildcard, 'new-customer')).status, 200);
  assert.equal((await access(wildcard, 'new-customer')).status, 200);
  const bindings = f.store
    .events('new-customer')
    .filter(({ action }) => action === 'automation.identity.bound');
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].detail.identityId, wildcard.identity.id);
  assert.equal((await f.api(route, 'PUT', { ...body, automationScopeTags: [] })).status, 200);
  assert.equal((await access(tagged, 'local')).status, 404);
  assert.equal((await access(wildcard, 'local')).status, 200);
  assert.deepEqual(f.store.get('tenant', 'local').tags, ['managed']);
});

async function createIdentity(fixture, actions, tenantIds = ['local']) {
  const created = await fixture.api('/automation-identities', 'POST', {
    name: 'Phase fixture',
    tenantIds,
    actions,
    expiresAt: new Date(now() + 3600000).toISOString(),
    requestsPerMinute: 100,
  });
  assert.equal(created.status, 201);
  return async (path, method = 'GET', body, key) => {
    const response = await fetch(fixture.base + '/api/automation/v1' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + created.data.token,
        'Content-Type': 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
}

test('each automation read needs its own scope and customer grant', async (t) => {
  const f = await profileFixture(tempDir('factory-automation-v2-'), 0, '127.0.0.1', now);
  t.after(f.close);
  f.store.put('tenant', { id: 'other', name: 'Other customer', directoryId: null });
  const endpoints = ['reporting', 'risk', 'update-health', 'inventory'];
  for (const endpoint of endpoints) {
    const request = await createIdentity(f, [endpoint + ':read']);
    assert.deepEqual(
      (await request('/customers')).data.items.map(({ id }) => id),
      ['local'],
    );
    assert.equal((await request('/customers/local/' + endpoint)).status, 200, endpoint);
    assert.equal((await request('/customers/other/' + endpoint)).status, 404, endpoint);
    for (const other of endpoints.filter((value) => value !== endpoint))
      assert.equal((await request('/customers/local/' + other)).status, 403, other);
  }
});

test('reviewed operation routes enforce scope, approval, customer boundaries and exact retry', async (t) => {
  const f = await profileFixture(tempDir('factory-operation-'), 0, '127.0.0.1', now);
  t.after(f.close);
  f.store.put('tenant', { id: 'other', name: 'Other customer', directoryId: null });
  const profile = f.store.all('recipe', 'local')[0];
  const readOnly = await createIdentity(f, ['profiles:read']);
  const request = await createIdentity(f, [
    'builds:write',
    'publishes:write',
    'rings:write',
    'campaigns:write',
  ]);
  const body = { resourceId: profile.id, expectedDirectoryId: null, request: {} };
  for (const kind of ['builds', 'publishes', 'rings', 'campaigns']) {
    const path = `/operations/${kind}/plans`;
    assert.equal(
      (await readOnly('/customers/local' + path, 'POST', body, 'scope')).status,
      403,
      kind,
    );
    assert.equal(
      (await request('/customers/other' + path, 'POST', body, 'tenant')).status,
      404,
      kind,
    );
    assert.equal((await request('/customers/local' + path + '/missing', 'GET')).status, 404, kind);
    assert.equal(
      (
        await request(
          '/customers/local' + path + '/missing/execute',
          'POST',
          { reviewDigest: '0'.repeat(64) },
          'missing',
        )
      ).status,
      404,
      kind,
    );
  }
  const previewPath = '/operations/campaigns/preview';
  assert.equal((await readOnly('/customers/local' + previewPath, 'POST', {})).status, 403);
  assert.equal((await request('/customers/other' + previewPath, 'POST', {})).status, 404);
  assert.equal(
    (
      await request('/customers/local' + previewPath, 'POST', {
        expectedDirectoryId: null,
        tenantIds: ['other'],
      })
    ).status,
    400,
  );
  const base = '/customers/local/operations/builds/plans';
  const created = await request(base, 'POST', body, 'build-plan');
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const { id, reviewDigest } = created.data;
  const execute = (key = 'build-dispatch') =>
    request(base + '/' + id + '/execute', 'POST', { reviewDigest }, key);
  const review = '/tenants/local/automation/operations/builds/plans/' + id;
  assert.equal((await execute()).status, 409);
  const waiting = async () => (await f.api('/automation-requests')).data.items;
  const identity = f.store
    .all('automationIdentity')
    .find((row) => row.actions.includes('builds:write'));
  assert.deepEqual(await waiting(), [
    {
      id,
      tenantId: 'local',
      operation: 'builds',
      resourceName: created.data.resourceName,
      requestedBy: identity.name,
      createdAt: created.data.createdAt,
      expiresAt: created.data.expiresAt,
    },
  ]);
  assert.equal((await f.api(review.replace('/local/', '/other/'))).status, 404);
  assert.equal(
    (await f.api(review + '/approve', 'POST', { reviewDigest: '0'.repeat(64) })).status,
    409,
  );
  const approved = (await f.api(review + '/approve', 'POST', { reviewDigest })).data;
  assert.deepEqual([approved.status, approved.requestedBy], ['approved', identity.name]);
  assert.equal((await f.api(review)).data.status, 'approved');
  assert.deepEqual(await waiting(), [], 'a decided request is not listed');
  const applied = await execute();
  assert.equal(applied.status, 202, JSON.stringify(applied.data));
  assert.equal(applied.data.status, 'applied');
  assert.equal(applied.data.result.kind, 'discover');
  assert.deepEqual((await execute()).data, applied.data);
  assert.equal((await execute('attempt-to-run-again')).status, 409);
  assert.equal(f.store.all('job', 'local').filter((job) => job.kind === 'discover').length, 1);
  assert.equal(f.counts().publishCalls, 0);

  assert.equal((await request(base, 'POST', body, 'next-plan')).status, 201);
  for (const [name, role, tenant, count] of [
    ['reviewer', 'operator', 'local', 1],
    ['stranger', 'operator', 'other', 0],
    ['reader', 'viewer', 'local', 0],
  ]) {
    f.store.put('user', {
      id: name,
      name,
      role,
      tenantIds: [tenant],
      passwordHash: passwordHash('Fixture password 2026'),
    });
    await f.login(name, 'Fixture password 2026');
    assert.equal((await waiting()).length, count, name);
  }
});

test('a request whose credential no longer works is not offered for approval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: now() });
  const f = await profileFixture(tempDir('factory-automation-requester-'), 0, '127.0.0.1', now);
  t.after(f.close);
  const profile = f.store.all('recipe', 'local')[0],
    request = await createIdentity(f, ['builds:write']),
    base = '/customers/local/operations/builds/plans',
    body = { resourceId: profile.id, expectedDirectoryId: null, request: {} };
  const created = await request(base, 'POST', body, 'orphan-plan');
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const { id, reviewDigest } = created.data,
    review = '/tenants/local/automation/operations/builds/plans/' + id,
    waiting = async () => (await f.api('/automation-requests')).data.items.length,
    [identity] = f.store.all('automationIdentity'),
    tenant = f.store.get('tenant', 'local');
  assert.equal(await waiting(), 1);
  assert.equal((await f.api(review)).data.requestedBy, identity.name);
  assert.equal((await f.api(review)).data.blocked, undefined);
  for (const [name, change, restore] of /** @type {[string, () => unknown, () => unknown][]} */ ([
    [
      'expired',
      () =>
        f.store.put('automationIdentity', {
          ...identity,
          expiresAt: new Date(now() - 1).toISOString(),
        }),
      () => f.store.put('automationIdentity', identity),
    ],
    [
      'another customer',
      () => f.store.put('automationIdentity', { ...identity, customers: [] }),
      () => f.store.put('automationIdentity', identity),
    ],
    [
      'another directory',
      () => f.store.put('tenant', { ...tenant, directoryId: 'changed' }),
      () => f.store.put('tenant', tenant),
    ],
    ['revoked', () => f.api('/automation-identities/' + identity.id, 'DELETE'), () => {}],
    [
      'deleted',
      () => f.api('/automation-identities/' + identity.id + '/entry', 'DELETE'),
      () => {},
    ],
  ])) {
    await change();
    assert.equal(await waiting(), 0, name);
    assert.match((await f.api(review)).data.blocked, /no longer works/, name);
    const refused = await f.api(review + '/approve', 'POST', { reviewDigest });
    assert.equal(refused.status, 409, name);
    assert.match(refused.data.error, /no longer works/, name);
    await restore();
  }
  assert.equal(f.store.get('automationPlan', id, 'local').status, 'planned');
});

test('reviewed ring and campaign actions share their console state transitions', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: now() });
  const f = await profileFixture(tempDir('factory-reviewed-operation-'), 0, '127.0.0.1', now);
  t.after(f.close);
  const profile = f.store.all('recipe', 'local')[0];
  const rollout = f.store.put('rollout', {
    tenantId: 'local',
    recipeId: profile.id,
    status: 'active',
    rings: [],
  });
  const request = await createIdentity(f, ['rings:write', 'campaigns:write']);
  const apply = async (kind, resourceId, input) => {
    const base = `/customers/local/operations/${kind}/plans`;
    const planned = await request(
      base,
      'POST',
      { resourceId, expectedDirectoryId: null, request: input },
      `${kind}-plan`,
    );
    assert.equal(planned.status, 201, JSON.stringify(planned.data));
    const { id, reviewDigest } = planned.data;
    const execution = () =>
      request(base + '/' + id + '/execute', 'POST', { reviewDigest }, `${kind}-execute`);
    assert.equal((await execution()).status, 409);
    const review = `/tenants/local/automation/operations/${kind}/plans/${id}`;
    assert.equal((await f.api(review + '/approve', 'POST', { reviewDigest })).status, 200);
    const applied = await execution();
    assert.equal(applied.status, 202, JSON.stringify(applied.data));
    return applied.data;
  };
  assert.equal((await apply('rings', rollout.id, { action: 'pause' })).result.status, 'paused');
  assert.equal(f.store.get('rollout', rollout.id, 'local').status, 'paused');
  // A stopped update is decided in the console, where its failures are shown.
  const held = f.store.put(
    'rollout',
    stopped(
      { ...rollout, id: 'stopped', version: '2.0', rings: [{ status: 'pending' }] },
      { index: 0, title: 'Fails' },
    ),
  );
  for (const action of ['pause', 'resume', 'cancel']) {
    const refused = await request(
      '/customers/local/operations/rings/plans',
      'POST',
      { resourceId: held.id, expectedDirectoryId: null, request: { action } },
      `stopped-${action}`,
    );
    assert.equal(refused.status, 409, action);
    assert.match(refused.data.error, /Review update/);
  }
  const library = f.store.all('library')[0];
  const set = f.worker.mspManagement.saveSet(
    { name: 'Review fixture', libraryIds: [library.id] },
    'admin',
  );
  const preview = await request('/customers/local/operations/campaigns/preview', 'POST', {
    appSetId: set.id,
    stage: 'configure',
    expectedDirectoryId: null,
  });
  assert.equal(preview.status, 201, JSON.stringify(preview.data));
  assert.deepEqual(
    preview.data.targets.map(({ ready }) => ready),
    [true],
  );
  const campaign = await apply('campaigns', preview.data.id, {
    revision: preview.data.revision,
    targetIds: preview.data.targets.map(({ id }) => id),
  });
  assert.equal(campaign.result.status, 'completed');
  assert.equal(f.store.all('campaignTarget', 'local')[0].status, 'completed');
  assert.equal(f.counts().publishCalls, 0);
});

test('directory CLI requires every reviewed digest before writes and bounds wait polling', async () => {
  const root = tempDir('factory-automation-directory-');
  const directory = join(root, 'profiles');
  mkdirSync(directory);
  const digest = 'a'.repeat(64);
  const recipe = {
    name: 'Fixture',
    publisher: 'Fixture',
    evergreenName: 'Fixture',
    architecture: 'x64',
    signerPattern: 'CN=Fixture,O=Fixture',
    allowedHosts: ['example.com'],
    iconSource: 'installer',
  };
  const document = JSON.stringify(exportProfile(recipe));
  for (const file of ['z.json', 'a.json']) writeFileSync(join(directory, file), document);
  const mapping = join(root, 'mapping.json'),
    bundle = join(root, 'bundle.json'),
    approvals = join(root, 'approvals.json');
  const input = { expectedDirectoryId: null, expectedRevision: 'absent', bindings: {} };
  writeFileSync(mapping, JSON.stringify({ 'a.json': input, 'z.json': input }));
  const calls = [];
  let clock = 0,
    status = 'completed';
  const options = {
    env: {
      FACTORY_URL: 'http://localhost:9000',
      FACTORY_AUTOMATION_TOKEN: randomBytes(32).toString('hex'),
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    output() {},
    request: async (url, options) => {
      const pathname = new URL(url).pathname;
      calls.push({ pathname, key: options.headers['Idempotency-Key'] });
      const id = pathname.split('/').at(-1);
      return {
        ok: true,
        json: async () =>
          pathname.endsWith('/profile-plans')
            ? {
                id: `plan-${calls.length}`,
                expectedDirectoryId: null,
                expectedRevision: 'absent',
                reviewDigest: digest,
              }
            : pathname.endsWith('/execute')
              ? { id: 'job-' + calls.length, status: 'queued' }
              : { id, status },
      };
    },
  };
  const args = ['--customer', 'local', '--key', 'stable'];
  const planned = await automationCli(
    ['plan', '--dir', directory, '--mapping', mapping, '--out', bundle, ...args],
    options,
  );
  assert.deepEqual(
    planned.items.map(({ file }) => file),
    ['a.json', 'z.json'],
  );
  assert.notEqual(calls[0].key, calls[1].key);
  writeFileSync(approvals, JSON.stringify({ 'a.json': digest }));
  const apply = ['apply', '--plan', bundle, '--review-digests', approvals, ...args];
  await assert.rejects(automationCli(apply, options), /every plan/);
  assert.equal(calls.length, 2);
  writeFileSync(approvals, JSON.stringify({ 'a.json': digest, 'z.json': digest }));
  const applied = await automationCli([...apply, '--wait', '--timeout', '5'], options);
  assert.deepEqual(
    applied.items.map(({ job }) => job.status),
    ['completed', 'completed'],
  );
  status = 'running';
  await assert.rejects(
    automationCli(
      ['status', '--job', 'job', '--customer', 'local', '--wait', '--timeout', '1'],
      options,
    ),
    { exitCode: 2 },
  );
  status = 'failed';
  await assert.rejects(
    automationCli(['status', '--job', 'job', '--customer', 'local', '--wait'], options),
    { exitCode: 3 },
  );
});

test('reviewed publication rechecks credential revocation after inventory reads', async (t) => {
  const f = await profileFixture(tempDir('factory-reviewed-publication-'), 0, '127.0.0.1', now);
  t.after(f.close);
  const directoryId = randomUUID();
  const tenant = f.store.put('tenant', {
    id: 'customer',
    name: 'Customer fixture',
    directoryId,
    settings: defaults,
  });
  const seed = f.store.all('recipe', 'local')[0];
  const created = await f.api('/tenants/customer/recipes', 'POST', seed);
  assert.equal(created.status, 201);
  const build = await f.api(`/tenants/customer/recipes/${created.data.id}/build`, 'POST', {});
  assert.equal(build.status, 202);
  await f.worker.run(f.store.get('job', build.data.id, tenant.id));
  await f.worker.run(f.store.all('job', tenant.id).find((row) => row.kind === 'build'));
  const packageBuild = f.store.all('build', tenant.id)[0];
  assert.ok(packageBuild);
  const request = await createIdentity(f, ['publishes:write'], [tenant.id]);
  const base = '/customers/customer/operations/publishes/plans';
  const planned = await request(
    base,
    'POST',
    {
      resourceId: packageBuild.id,
      expectedDirectoryId: directoryId,
      request: { updatesOnly: true },
    },
    'plan',
  );
  assert.equal(planned.status, 201, JSON.stringify(planned.data));
  const { id, reviewDigest } = planned.data;
  const execute = (key) => request(base + '/' + id + '/execute', 'POST', { reviewDigest }, key);
  assert.equal((await execute('preapproval')).status, 409);
  const review = '/tenants/customer/automation/operations/publishes/plans/' + id;
  assert.equal((await f.api(review + '/approve', 'POST', { reviewDigest })).status, 200);
  const identity = f.store.all('automationIdentity')[0];
  const list = f.graph.list.bind(f.graph);
  f.graph.list = async (...args) => {
    f.automationIdentities.revoke(identity.id, 'admin');
    return list(...args);
  };
  assert.equal((await execute('after-approval')).status, 401);
  assert.equal((await f.api(review)).data.status, 'failed');
  assert.equal(
    f.store.all('job', tenant.id).some(({ kind }) => kind === 'publish'),
    false,
  );
  assert.equal(f.counts().publishCalls, 0);
});
