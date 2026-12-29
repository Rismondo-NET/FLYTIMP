import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { resolveEntraDirectory, resolveEntraIssuer } from '../server/entra-directory.js';
import { tempDir } from './temp.js';

const start = Date.parse('2026-12-23T12:00:00Z');
const directoryId = '11111111-1111-4111-8111-111111111111';
const clientId = '22222222-2222-4222-8222-222222222222';
const address = 'https://console.example:8443';
const issuer = (directory) => `https://login.microsoftonline.com/${directory}/v2.0`;
const metadata = async () => ({ ok: true, json: async () => ({ issuer: issuer(directoryId) }) });
const entra = (directory = directoryId) => ({
  name: 'Microsoft Entra',
  type: 'oidc',
  accessTenantIds: ['customer-a'],
  defaultRole: 'none',
  rules: [],
  oidc: { issuer: issuer(directory), clientId },
  clientSecret: 'fixture-secret-value',
});

async function signedInConsole(t, entraMetadataFetch = metadata) {
  const { app, store, authentication } = createApplication({
    now: () => start,
    password: 'Fixture administrator password',
    dataDir: tempDir('entra-sign-in-'),
    platformUpdateOptions: { supported: false },
    entraMetadataFetch,
  });
  store.put('tenant', { id: 'customer-a', name: 'Customer A' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const headers = { 'Content-Type': 'application/json' };
  async function call(path, method = 'GET', body) {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
    if (response.headers.getSetCookie().length)
      headers.Cookie = response.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
    return { status: response.status, data: await response.json() };
  }
  const session = await call('/login', 'POST', {
    username: 'admin',
    password: 'Fixture administrator password',
  });
  headers['x-csrf-token'] = session.data.csrf;
  return {
    store,
    authentication,
    call,
    save: (body, id = '') =>
      call('/tenants/customer-a/auth-providers' + (id && '/' + id), id ? 'PUT' : 'POST', body),
  };
}
const stored = (f) => ({
  address: f.authentication.policy().publicUrl,
  providers: f.store.all('authProvider').length,
});

test('a directory domain resolves through Microsoft only and other issuers stay unchanged', async () => {
  const requests = [];
  const request = async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, 'error');
    return metadata();
  };
  assert.equal(await resolveEntraIssuer(issuer('Fixture.Example'), request), issuer(directoryId));
  assert.deepEqual(requests, [issuer('fixture.example') + '/.well-known/openid-configuration']);
  assert.equal(
    await resolveEntraIssuer(issuer(directoryId.toUpperCase()) + '/', request),
    issuer(directoryId),
  );
  for (const other of ['https://idp.example/issuer', undefined, 7])
    assert.equal(await resolveEntraIssuer(other, request), other);
  assert.equal(requests.length, 1);
  for (const directory of ['common', 'organizations', 'fixture.example?x', 'a@b.example'])
    await assert.rejects(resolveEntraIssuer(issuer(directory), request), {
      status: 400,
      details: { field: 'directoryId' },
    });
  assert.equal(requests.length, 1);
  await assert.rejects(
    resolveEntraDirectory('fixture.example', async () => ({
      ok: true,
      json: async () => ({ issuer: 'https://evil.example/' + directoryId + '/v2.0' }),
    })),
    /could not resolve/,
  );
});

test('one save stores the provider and a missing console address together', async (t) => {
  const f = await signedInConsole(t);
  const missing = await f.save(entra());
  assert.equal(missing.status, 400);
  assert.equal(missing.data.error, 'Enter the console HTTPS address.');
  assert.deepEqual(missing.data.details, {
    publicUrl: '',
    policyRevision: 0,
    field: 'publicUrl',
  });
  const saved = await f.save({
    ...entra('fixture.example'),
    publicUrl: address + '/',
    policyRevision: 0,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.oidc.issuer, issuer(directoryId));
  assert.equal(saved.data.enabled, false);
  assert.equal('publicUrl' in saved.data, false);
  assert.deepEqual(saved.data.policy, (await f.call('/auth/settings')).data.policy);
  assert.equal('policy' in f.store.get('authProvider', saved.data.id), false);
  assert.doesNotMatch(JSON.stringify(saved.data), /fixture-secret-value/);
  const settings = (await f.call('/auth/settings')).data;
  assert.equal(settings.policy.publicUrl, address);
  assert.equal(settings.policy.revision, 1);
  assert.deepEqual(
    [settings.policy.mode, settings.policy.localEnabled, settings.policy.absoluteMinutes],
    ['multiple', true, 480],
  );
  // The activation rule is unchanged: no enabling without a tested identity.
  const enabled = await f.call(`/auth/providers/${saved.data.id}/enabled`, 'PUT', {
    enabled: true,
    revision: saved.data.revision,
  });
  assert.equal(enabled.status, 400);
});

test('a refused provider does not store the console address', async (t) => {
  const f = await signedInConsole(t, async () => ({ ok: false }));
  const refused = [
    entra('unknown.example'),
    entra('common'),
    { ...entra(), clientSecret: undefined },
    { ...entra(), accessTenantIds: ['absent'] },
    { ...entra(), defaultRole: 'admin' },
  ];
  for (const body of refused)
    assert.equal((await f.save({ ...body, publicUrl: address, policyRevision: 0 })).status, 400);
  for (const publicUrl of ['http://console.example', address + '/path', 'https://a:b@c.example'])
    assert.equal((await f.save({ ...entra(), publicUrl, policyRevision: 0 })).status, 400);
  // The provider write fails after the address was written: both are rolled back.
  const put = f.store.put;
  f.store.put = function (kind, ...rest) {
    if (kind === 'authProvider') throw Object.assign(Error('disk full'), { status: 507 });
    return put.call(this, kind, ...rest);
  };
  assert.equal((await f.save({ ...entra(), publicUrl: address, policyRevision: 0 })).status, 507);
  f.store.put = put;
  assert.deepEqual(stored(f), { address: '', providers: 0 });
});

test('an address saved meanwhile is reported instead of overwritten', async (t) => {
  const f = await signedInConsole(t);
  const { policy } = (await f.call('/auth/settings')).data;
  const other = 'https://other.example';
  assert.equal(
    (await f.call('/auth/settings', 'PUT', { ...policy, revision: 0, publicUrl: other })).status,
    200,
  );
  const conflict = await f.save({ ...entra(), publicUrl: address });
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /^The console address is https:\/\/other\.example\. /);
  assert.deepEqual(conflict.data.details, { publicUrl: other, policyRevision: 1 });
  assert.deepEqual(stored(f), { address: other, providers: 0 });
  const saved = await f.save({ ...entra(), publicUrl: other });
  assert.equal(saved.status, 201);
  // Saving a provider with the address already stored leaves the login policy untouched.
  assert.equal(f.authentication.policy().revision, 1);
  assert.equal((await f.save({ ...entra(), revision: 1 }, saved.data.id)).status, 200);
});

test('an address somebody cleared is not stored again by an older form', async (t) => {
  const f = await signedInConsole(t);
  const { policy } = (await f.call('/auth/settings')).data;
  await f.call('/auth/settings', 'PUT', { ...policy, revision: 0, publicUrl: address });
  await f.call('/auth/settings', 'PUT', { ...policy, revision: 1, publicUrl: '' });
  for (const policyRevision of [0, 1, undefined]) {
    const stale = await f.save({ ...entra(), publicUrl: address, policyRevision });
    assert.equal(stale.status, 409, JSON.stringify(stale.data));
    assert.deepEqual(stale.data.details, {
      publicUrl: '',
      policyRevision: 2,
      field: 'publicUrl',
    });
    assert.deepEqual(stored(f), { address: '', providers: 0 });
  }
  const saved = await f.save({ ...entra(), publicUrl: address, policyRevision: 2 });
  assert.equal(saved.status, 201);
  assert.deepEqual(stored(f), { address, providers: 1 });
});

test('renaming a provider neither looks up nor changes its issuer', async (t) => {
  let lookups = 0;
  const f = await signedInConsole(t, async () => {
    lookups++;
    throw Error('offline');
  });
  const saved = (await f.save({ ...entra(), publicUrl: address, policyRevision: 0 })).data;
  // Older providers can hold an issuer that the lookup would write differently or cannot resolve.
  for (const kept of [
    issuer(directoryId.toUpperCase()) + '/',
    issuer('fixture.example'),
    issuer(directoryId),
  ]) {
    const record = f.store.get('authProvider', saved.id);
    f.store.put('authProvider', { ...record, oidc: { ...record.oidc, issuer: kept } });
    const renamed = await f.save(
      {
        ...entra(),
        name: 'Renamed',
        oidc: { ...record.oidc, issuer: kept },
        revision: record.revision,
      },
      saved.id,
    );
    assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
    assert.equal(renamed.data.oidc.issuer, kept);
  }
  assert.equal(lookups, 0);
  const record = f.store.get('authProvider', saved.id);
  const moved = await f.save({ ...entra('new.example'), revision: record.revision }, saved.id);
  assert.equal(moved.status, 400);
  assert.equal(lookups, 1);
});

test('the server names unnamed Microsoft Entra providers, once each', async (t) => {
  const f = await signedInConsole(t);
  const unnamed = { ...entra(), name: undefined };
  await f.save({ ...unnamed, publicUrl: address, policyRevision: 0 });
  const answers = await Promise.all([f.save(unnamed), f.save(unnamed)]);
  assert.deepEqual(answers.map((x) => x.data.name).sort(), [
    'Microsoft Entra 2',
    'Microsoft Entra 3',
  ]);
  const [{ data }] = answers;
  assert.equal((await f.save({ ...unnamed, revision: 1 }, data.id)).data.name, data.name);
  const other = await f.save({ ...unnamed, oidc: { issuer: 'https://idp.example', clientId } });
  assert.equal(other.status, 400);
  assert.equal(other.data.error, 'Enter the login button label.');
});
