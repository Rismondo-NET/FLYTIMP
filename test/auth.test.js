import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApplication } from '../server/index.js';
import { resolveAccess } from '../server/auth.js';
import { IdentityProtocols, escapeLdapFilter } from '../server/identity.js';
import { passwordHash, passwordMatches, encrypt } from '../server/security.js';
import {
  certificate,
  privateKey,
  trustTestCertificate,
  listenHttps,
  httpsRequest,
  fakeIdentityProvider,
  signedSamlResponse,
  fakeLdapDirectory,
} from './fake-identity-provider.js';
import { tempDir } from './temp.js';

trustTestCertificate();
async function consoleFixture() {
  const application = createApplication({
      dataDir: tempDir('factory-auth-'),
      password: 'local-admin-password',
    }),
    host = await listenHttps(application.app);
  const agent = () => {
    const jar = new Map();
    let csrf = '';
    return {
      jar,
      get cookie() {
        return [...jar].map(([k, v]) => k + '=' + v).join('; ');
      },
      async request(path, method = 'GET', body, headers = {}) {
        const result = await httpsRequest(host.url + path, {
          method,
          body,
          cookie: this.cookie,
          csrf,
          headers,
        });
        for (const item of result.headers['set-cookie'] || []) {
          const part = item.split(';')[0],
            index = part.indexOf('=');
          jar.set(part.slice(0, index), part.slice(index + 1));
        }
        if (result.data.csrf) csrf = result.data.csrf;
        return result;
      },
    };
  };
  const admin = agent();
  assert.equal(
    (
      await admin.request('/api/login', 'POST', {
        username: 'admin',
        password: 'local-admin-password',
      })
    ).status,
    200,
  );
  const policy = (await admin.request('/api/auth/settings')).data.policy;
  assert.equal(
    (
      await admin.request('/api/auth/settings', 'PUT', {
        ...policy,
        revision: 0,
        publicUrl: host.url,
      })
    ).status,
    200,
  );
  application.store.put('tenant', { id: 'customer-a', name: 'Customer A' });
  application.store.put('tenant', { id: 'customer-b', name: 'Customer B' });
  return {
    ...application,
    ...host,
    agent,
    admin,
    async close() {
      await host.close();
      application.store.close();
    },
  };
}
async function save(f, value, id) {
  const result = await f.admin.request(
    '/api/tenants/customer-a/auth-providers' + (id ? '/' + id : ''),
    id ? 'PUT' : 'POST',
    value,
  );
  assert.ok([200, 201].includes(result.status), JSON.stringify(result.data));
  return result.data;
}
async function enable(f, p) {
  const result = await f.admin.request('/api/auth/providers/' + p.id + '/enabled', 'PUT', {
    enabled: true,
    revision: p.revision,
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data;
}
const oidcInput = (issuer) => ({
  name: 'Workforce',
  type: 'oidc',
  accessTenantIds: ['customer-a'],
  defaultRole: 'none',
  rules: [{ kind: 'group', value: 'technicians', role: 'operator' }],
  oidc: {
    issuer,
    clientId: 'test-client',
    clientAuth: 'client_secret_post',
    scopes: 'openid profile email',
    nameClaim: 'name',
    groupsClaim: 'groups',
  },
  clientSecret: 'test-client-secret',
});
async function oidcFlow(f, p, agent = f.admin, isTest = true) {
  const start = await agent.request(
    isTest ? '/api/auth/providers/' + p.id + '/test' : '/auth/p/' + p.id + '/start',
    isTest ? 'POST' : 'GET',
    isTest ? {} : undefined,
  );
  assert.ok([200, 302].includes(start.status), JSON.stringify(start.data));
  const authUrl = isTest ? start.data.url : start.headers.location,
    authorization = await httpsRequest(authUrl);
  return { callback: new URL(authorization.headers.location), authUrl };
}
async function completeOidc(agent, flow) {
  return agent.request(flow.callback.pathname + flow.callback.search);
}

test('thirty signed SSO logins behind one NAT succeed and refund their starts; abandoned starts stay bounded', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    let p = await save(f, oidcInput(idp.issuer));
    await completeOidc(f.admin, await oidcFlow(f, p));
    p = await enable(f, p);
    for (let i = 0; i < 30; i++) {
      const user = f.agent();
      assert.equal(
        (await completeOidc(user, await oidcFlow(f, p, user, false))).headers.location,
        '/',
      );
      assert.equal((await user.request('/api/session')).data.role, 'operator');
    }
    assert.equal(f.store.all('authFlow').length, 0);
    assert.equal(
      [...f.authentication.attempts.keys()].filter((key) => key.startsWith('start:')).length,
      0,
    );
    idp.fixture.mode = 'wrong-nonce';
    const denied = f.agent();
    assert.equal(
      (await completeOidc(denied, await oidcFlow(f, p, denied, false))).headers.location,
      '/?auth_error=failed',
    );
    assert.equal(
      [...f.authentication.attempts].find(([key]) => key.startsWith('start:'))[1].count,
      1,
    );
    for (let i = 0; i < 50; i++)
      assert.equal((await f.agent().request('/auth/p/' + p.id + '/start')).status, 302);
    assert.equal((await f.agent().request('/auth/p/' + p.id + '/start')).status, 429);
    assert.equal(f.store.all('authFlow').length, 50);
  } finally {
    await idp.close();
    await f.close();
  }
});

test('fresh installs expose only local login; settings require administrator and secrets remain encrypted', async () => {
  const f = await consoleFixture();
  try {
    assert.deepEqual((await f.agent().request('/api/auth/options')).data, {
      local: true,
      firstPasswordAvailable: true,
      providers: [],
      mode: 'multiple',
    });
    const p = await save(f, oidcInput('https://idp.example/issuer'));
    assert.equal(p.clientSecret, undefined);
    assert.equal(p.clientSecretEncrypted, undefined);
    assert.equal(p.clientSecretConfigured, true);
    assert.ok(f.store.get('authProvider', p.id).clientSecretEncrypted);
    assert.ok(!JSON.stringify(f.store.get('authProvider', p.id)).includes('test-client-secret'));
    assert.equal(
      (
        await f.admin.request('/api/auth/providers/' + p.id + '/enabled', 'PUT', {
          enabled: true,
          revision: 1,
        })
      ).status,
      400,
    );
    assert.equal((await f.agent().request('/auth/p/' + p.id + '/start')).status, 403);
    assert.equal((await f.agent().request('/api/auth/settings')).status, 401);
    f.store.put('user', {
      id: 'operator',
      name: 'Operator',
      role: 'operator',
      tenantIds: ['customer-a'],
      passwordHash: passwordHash('operator-password'),
    });
    const operator = f.agent();
    await operator.request('/api/login', 'POST', {
      username: 'operator',
      password: 'operator-password',
    });
    assert.equal((await operator.request('/api/auth/settings')).status, 403);
    assert.equal(
      (
        await operator.request(
          '/api/tenants/customer-a/auth-providers',
          'POST',
          oidcInput('https://idp.example'),
        )
      ).status,
      403,
    );
    assert.equal(
      (await f.admin.request('/api/tenants/customer-b/auth-providers/' + p.id, 'PUT', { ...p }))
        .status,
      404,
    );
    assert.equal(
      (
        await f.admin.request('/api/auth/settings', 'PUT', {
          ...f.authentication.policy(),
          mode: 'single',
          providerId: p.id,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.admin.request('/api/tenants/customer-a/auth-providers', 'POST', {
          ...oidcInput('https://idp.example'),
          defaultRole: 'admin',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.admin.request(
          '/api/tenants/customer-a/auth-providers',
          'POST',
          oidcInput('https://login.microsoftonline.com/common/v2.0'),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await f.admin.request('/api/auth/settings', 'PUT', {
          ...f.authentication.policy(),
          publicUrl: 'https://console.example/subpath',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.admin.request(
          '/api/login',
          'POST',
          { password: 'local-admin-password' },
          { origin: 'https://attacker.example' },
        )
      ).status,
      403,
    );
  } finally {
    await f.close();
  }
});

test('OIDC validates real signed tokens, preserves the admin during testing and scopes federated accounts', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    let p = await save(f, oidcInput(idp.issuer));
    const initialAdmin = f.admin.jar.get('factory_session');
    const testFlow = await oidcFlow(f, p);
    const params = new URL(testFlow.authUrl).searchParams;
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.ok(params.get('nonce'));
    assert.ok(params.get('state'));
    assert.equal(
      (await completeOidc(f.admin, testFlow)).headers.location,
      '/?auth_test=success&auth_provider=' + p.id + '#settings',
    );
    assert.equal(f.admin.jar.get('factory_session'), initialAdmin);
    assert.equal(f.store.all('user').length, 1);
    p = await enable(f, p);
    assert.equal((await f.agent().request('/api/auth/options')).data.providers.length, 1);
    const user = f.agent(),
      flow = await oidcFlow(f, p, user, false),
      binding = user.cookie;
    assert.equal((await completeOidc(user, flow)).headers.location, '/');
    const session = (await user.request('/api/session')).data;
    assert.equal(session.role, 'operator');
    assert.deepEqual(session.tenantIds, ['customer-a']);
    assert.equal(session.providerId, p.id);
    assert.equal((await user.request('/api/tenants/customer-b/state')).status, 404);
    assert.equal((await user.request('/api/auth/settings')).status, 403);
    assert.equal(
      (
        await user.request('/api/password', 'PUT', {
          current: 'anything',
          password: 'new-password-12345',
        })
      ).status,
      403,
    );
    const replay = await httpsRequest(flow.callback, { cookie: binding });
    assert.equal(replay.headers.location, '/?auth_error=failed');
    assert.equal(
      (
        await f
          .agent()
          .request('/api/login', 'POST', { username: session.user, password: 'some-password' })
      ).status,
      401,
    );
    assert.equal(
      (
        await f.admin.request('/api/users/' + session.user, 'PUT', {
          username: session.user,
          name: 'Alice',
          role: 'admin',
          tenantIds: ['*'],
          disabled: false,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.admin.request('/api/users/' + session.user, 'PUT', {
          username: session.user,
          name: 'Alice',
          role: 'operator',
          tenantIds: ['customer-a'],
          disabled: true,
        })
      ).status,
      200,
    );
    assert.equal((await user.request('/api/session')).status, 401);
    const blocked = f.agent(),
      denied = await oidcFlow(f, p, blocked, false);
    assert.equal((await completeOidc(blocked, denied)).headers.location, '/?auth_error=failed');
    assert.equal((await blocked.request('/api/session')).status, 401);
    const events = f.store.db.prepare('SELECT detail FROM audit').all();
    assert.ok(!JSON.stringify(events).includes('test-client-secret'));
    assert.ok(!JSON.stringify(events).includes('test-access-token'));
  } finally {
    await idp.close();
    await f.close();
  }
});

test('OIDC rejects issuer, audience, nonce, signature, expiry, group overage and another browser callback', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    const p = await save(f, oidcInput(idp.issuer));
    for (const mode of [
      'wrong-issuer',
      'wrong-audience',
      'wrong-nonce',
      'bad-signature',
      'expired',
      'group-overage',
    ]) {
      f.authentication.attempts.clear();
      idp.fixture.mode = mode;
      const flow = await oidcFlow(f, p);
      assert.equal(
        (await completeOidc(f.admin, flow)).headers.location,
        '/?auth_test=failed&auth_provider=' + p.id + '#settings',
        mode,
      );
      assert.equal(f.store.get('authProvider', p.id).verifiedAt, undefined, mode);
    }
    idp.fixture.mode = 'valid';
    f.authentication.attempts.clear();
    const flow = await oidcFlow(f, p);
    const before = idp.fixture.tokenRequests;
    assert.equal((await completeOidc(f.agent(), flow)).headers.location, '/?auth_error=failed');
    assert.equal(idp.fixture.tokenRequests, before);
    const original = flow.callback.searchParams.get('state');
    flow.callback.searchParams.set('state', 'wrong-state');
    assert.equal((await completeOidc(f.admin, flow)).headers.location, '/?auth_error=failed');
    flow.callback.searchParams.set('state', original);
    assert.equal(
      (await completeOidc(f.admin, flow)).headers.location,
      '/?auth_test=success&auth_provider=' + p.id + '#settings',
    );
  } finally {
    await idp.close();
    await f.close();
  }
});

test('single-provider policy blocks local and other providers at the API; host recovery restores local login', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    let p = await save(f, {
      ...oidcInput(idp.issuer),
      accessTenantIds: ['*'],
      rules: [{ kind: 'group', value: 'technicians', role: 'admin' }],
    });
    await completeOidc(f.admin, await oidcFlow(f, p));
    p = await enable(f, p);
    assert.equal(
      (
        await f.admin.request('/api/auth/settings', 'PUT', {
          ...f.authentication.policy(),
          mode: 'single',
          providerId: p.id,
        })
      ).status,
      200,
    );
    assert.equal((await f.admin.request('/api/session')).status, 401);
    assert.equal(
      (await f.agent().request('/api/login', 'POST', { password: 'local-admin-password' })).status,
      403,
    );
    const options = (await f.agent().request('/api/auth/options')).data;
    assert.equal(options.local, false);
    assert.equal(options.providers.length, 1);
    const admin = f.agent();
    await completeOidc(admin, await oidcFlow(f, p, admin, false));
    assert.equal((await admin.request('/api/session')).data.role, 'admin');
    assert.equal(
      (
        await admin.request('/api/auth/providers/' + p.id + '/enabled', 'PUT', {
          enabled: false,
          revision: p.revision,
        })
      ).status,
      400,
    );
    assert.equal(
      (await admin.request('/api/tenants/customer-a/auth-providers/' + p.id, 'PUT', p)).status,
      400,
    );
    const output = execFileSync(
      process.execPath,
      ['tools/recover-auth.mjs', '--data', f.dataDir, '--confirm-local-recovery'],
      { encoding: 'utf8' },
    );
    assert.match(output, /Local-only/);
    assert.equal((await admin.request('/api/session')).status, 401);
    assert.equal((await f.agent().request('/api/auth/options')).data.providers.length, 0);
    assert.equal(
      (await f.admin.request('/api/login', 'POST', { password: 'local-admin-password' })).status,
      200,
    );
    assert.equal((await f.agent().request('/auth/p/' + p.id + '/start')).status, 403);
  } finally {
    await idp.close();
    await f.close();
  }
});

test('provider revision changes revoke sessions and force retesting; idle timeout and disabled users are enforced', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    let p = await save(f, oidcInput(idp.issuer));
    await completeOidc(f.admin, await oidcFlow(f, p));
    p = await enable(f, p);
    const user = f.agent();
    await completeOidc(user, await oidcFlow(f, p, user, false));
    assert.equal((await user.request('/api/session')).status, 200);
    const revised = await save(f, { ...p, defaultRole: 'viewer', rules: [] }, p.id);
    assert.equal(revised.revision, 2);
    assert.equal(revised.enabled, false);
    assert.equal(revised.verifiedAt, undefined);
    assert.equal(revised.clientSecretConfigured, true);
    assert.equal((await user.request('/api/session')).status, 401);
    assert.equal(
      (await f.admin.request('/api/tenants/customer-a/auth-providers/' + p.id, 'PUT', p)).status,
      409,
    );
    const adminSession = f.store.all('session').find((s) => s.userId === 'admin');
    f.store.put('session', { ...adminSession, idleExpires: Date.now() - 1 });
    assert.equal((await f.admin.request('/api/session')).status, 401);
    assert.equal(passwordMatches('password', undefined), false);
    assert.equal(passwordMatches('password', 'bad:hash'), false);
  } finally {
    await idp.close();
    await f.close();
  }
});

test('SAML uses signed assertions and browser-bound one-use requests, with strict issuer, audience, recipient and expiry', async () => {
  const f = await consoleFixture();
  try {
    const p = await save(f, {
      name: 'SAML staff',
      type: 'saml',
      accessTenantIds: ['customer-a'],
      defaultRole: 'none',
      rules: [{ kind: 'group', value: 'technicians', role: 'operator' }],
      saml: {
        issuer: 'https://saml.test/idp',
        entityId: f.url + '/saml/staff',
        entryPoint: 'https://saml.test/sso',
        certificates: [certificate],
        nameClaim: 'name',
        groupsClaim: 'groups',
        spCertificate: certificate,
      },
      spPrivateKey: privateKey,
    });
    assert.equal(p.spPrivateKeyConfigured, true);
    assert.equal(p.spPrivateKeyEncrypted, undefined);
    const metadata = await f.admin.request('/api/auth/providers/' + p.id + '/metadata');
    assert.equal(metadata.status, 200);
    assert.match(metadata.data, /WantAssertionsSigned="true"/);
    assert.match(metadata.data, /AssertionConsumerService/);
    for (const mode of [
      'tampered',
      'unsigned',
      'wrong-issuer',
      'wrong-audience',
      'wrong-recipient',
      'expired',
      'valid',
    ]) {
      f.authentication.attempts.clear();
      const started = await f.admin.request('/api/auth/providers/' + p.id + '/test', 'POST', {});
      assert.equal(started.status, 200, JSON.stringify(started.data));
      assert.match(started.headers['set-cookie'][0], /SameSite=None/);
      assert.match(started.headers['set-cookie'][0], /Secure/);
      if (mode === 'valid')
        f.authentication.protocols = new IdentityProtocols(
          f.store,
          readFileSync(join(f.dataDir, 'private', 'master.key')),
        );
      const response = signedSamlResponse(started.data.url, { mode }),
        before = f.admin.jar.get('factory_session');
      // A cross-site SAML POST carries the transaction cookie, but not the Strict app session cookie.
      const callback = await httpsRequest(response.callback, {
        method: 'POST',
        body: response.body,
        cookie: 'factory_auth=' + f.admin.jar.get('factory_auth'),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      assert.equal(
        callback.headers.location,
        (mode === 'valid'
          ? '/?auth_test=success&auth_provider='
          : '/?auth_test=failed&auth_provider=') +
          p.id +
          '#settings',
        mode,
      );
      assert.equal(f.admin.jar.get('factory_session'), before);
      if (mode === 'valid') {
        assert.ok(f.store.get('authProvider', p.id).verifiedAt);
        const replay = await httpsRequest(response.callback, {
          method: 'POST',
          body: response.body,
          cookie: f.admin.cookie,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        });
        assert.equal(replay.headers.location, '/?auth_error=failed');
      }
    }
    await enable(f, p);
    const user = f.agent(),
      started = await user.request('/auth/p/' + p.id + '/start'),
      response = signedSamlResponse(started.headers.location);
    assert.equal(
      (
        await user.request(new URL(response.callback).pathname, 'POST', response.body, {
          'content-type': 'application/x-www-form-urlencoded',
        })
      ).headers.location,
      '/',
    );
    assert.equal((await user.request('/api/session')).data.role, 'operator');
    assert.equal((await user.request('/api/tenants/customer-b/state')).status, 404);
  } finally {
    await f.close();
  }
});

// The production shape behind this test: a Microsoft Entra SAML provider left at the default Groups
// attribute. Entra names the claim by URI, so the console read nothing and reported that no groups were
// sent while the assertion carried the very group the access rule named.
test('SAML reads Microsoft Entra groups under the default attribute, stops on a group overage, and reads a named attribute exactly', async () => {
  const f = await consoleFixture();
  try {
    const entraGroups = 'http://schemas.microsoft.com/ws/2008/06/identity/claims/groups',
      group = 'dd381192-44bd-4545-b9d0-a3719e54ae5d';
    const input = (name, groupsClaim) => ({
      name,
      type: 'saml',
      accessTenantIds: ['customer-a'],
      defaultRole: 'none',
      rules: [{ kind: 'group', value: group, role: 'operator' }],
      saml: {
        issuer: 'https://saml.test/idp',
        entityId: f.url + '/saml/' + encodeURIComponent(name),
        entryPoint: 'https://saml.test/sso',
        certificates: [certificate],
        nameClaim: 'name',
        groupsClaim,
        spCertificate: certificate,
      },
      spPrivateKey: privateKey,
    });
    const signIn = async (provider, options) => {
      f.authentication.attempts.clear();
      f.authentication.protocols = new IdentityProtocols(
        f.store,
        readFileSync(join(f.dataDir, 'private', 'master.key')),
      );
      const started = await f.admin.request(
        '/api/auth/providers/' + provider.id + '/test',
        'POST',
        {},
      );
      assert.equal(started.status, 200, JSON.stringify(started.data));
      const response = signedSamlResponse(started.data.url, options);
      return (
        await httpsRequest(response.callback, {
          method: 'POST',
          body: response.body,
          cookie: 'factory_auth=' + f.admin.jar.get('factory_auth'),
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        })
      ).headers.location;
    };
    const entra = await save(f, input('Entra', 'groups'));
    assert.match(
      await signIn(entra, { group, groupsAttribute: entraGroups }),
      /auth_test=success/,
      'the rule matches the group Entra sent under its own claim name',
    );
    const tested = f.store.get('authProvider', entra.id).testIdentity;
    assert.deepEqual(
      [tested.role, tested.groups, tested.groupsFrom],
      ['operator', [group], entraGroups],
      'the test records where the groups were read from',
    );
    assert.match(
      await signIn(entra, { group }),
      /auth_test=success/,
      'a provider that sends a plain groups attribute still works',
    );
    assert.equal(f.store.get('authProvider', entra.id).testIdentity.groupsFrom, 'groups');
    // A user in more groups than Entra puts in an assertion is stopped with a reason, never matched against a partial list.
    assert.match(await signIn(entra, { mode: 'group-overage' }), /auth_test=failed/);
    assert.equal(f.store.get('authProvider', entra.id).lastFailure?.code, 'GROUP_CLAIM_INCOMPLETE');
    // An attribute the administrator named is read exactly as named: no fallback to another claim.
    const adfs = await save(f, input('ADFS', 'http://schemas.xmlsoap.org/claims/Group'));
    assert.match(await signIn(adfs, { group, groupsAttribute: entraGroups }), /auth_test=failed/);
    const rejected = f.store.get('authProvider', adfs.id).rejectedIdentity;
    assert.deepEqual(
      [rejected.groups, rejected.groupsFrom, rejected.claimNames.includes(entraGroups)],
      [[], null, true],
      'the claim it did send is listed for the administrator',
    );
  } finally {
    await f.close();
  }
});

test('LDAPS performs real TLS search and user binds, escapes filters and rejects failed, disabled or ambiguous identities', async () => {
  const f = await consoleFixture(),
    directory = await fakeLdapDirectory();
  try {
    let p = await save(f, {
      name: 'Active Directory',
      type: 'ldap',
      accessTenantIds: ['customer-a'],
      defaultRole: 'none',
      rules: [{ kind: 'group', value: 'cn=technicians,dc=test', role: 'operator' }],
      bindPassword: 'search-password',
      ldap: {
        url: directory.url,
        bindDn: 'cn=search',
        baseDn: 'dc=test',
        userFilter: '(&(objectClass=user)(sAMAccountName={username}))',
        idAttribute: 'objectGUID',
        nameAttribute: 'displayName',
        groupAttribute: 'memberOf',
        caCertificate: certificate,
      },
    });
    const testLogin = await f.admin.request('/api/auth/providers/' + p.id + '/test', 'POST', {
      username: 'alice',
      password: 'alice-password',
    });
    assert.equal(testLogin.status, 200, JSON.stringify(testLogin.data));
    assert.equal(testLogin.data.identity.subject, '00112233445566778899aabbccddeeff');
    assert.equal(testLogin.data.identity.role, 'operator');
    p = await enable(f, p);
    const user = f.agent();
    assert.equal(
      (
        await user.request('/api/auth/ldap/' + p.id, 'POST', {
          username: 'alice',
          password: 'alice-password',
        })
      ).status,
      200,
    );
    assert.equal((await user.request('/api/tenants/customer-b/state')).status, 404);
    assert.equal(
      (
        await f
          .agent()
          .request('/api/auth/ldap/' + p.id, 'POST', { username: 'alice', password: 'wrong' })
      ).status,
      401,
    );
    for (const mode of ['empty', 'duplicate', 'disabled', 'missing-id']) {
      directory.fixture.mode = mode;
      assert.equal(
        (
          await f.agent().request('/api/auth/ldap/' + p.id, 'POST', {
            username: 'alice',
            password: 'alice-password',
          })
        ).status,
        401,
        mode,
      );
    }
    directory.fixture.mode = 'valid';
    await f.agent().request('/api/auth/ldap/' + p.id, 'POST', {
      username: '*)(uid=*)',
      password: 'alice-password',
    });
    assert.match(directory.fixture.searchFilter, /\\2a/);
    assert.equal(escapeLdapFilter('a*()\\\0'), 'a\\2a\\28\\29\\5c\\00');
    const protocols = new IdentityProtocols(
      f.store,
      readFileSync(join(f.dataDir, 'private', 'master.key')),
    );
    await assert.rejects(() =>
      protocols.ldap(
        { ...f.store.get('authProvider', p.id), ldap: { ...p.ldap, caCertificate: 'invalid CA' } },
        'alice',
        'alice-password',
      ),
    );
    assert.equal(
      (
        await f.admin.request('/api/tenants/customer-a/auth-providers', 'POST', {
          ...p,
          ldap: { ...p.ldap, url: 'ldap://localhost:389' },
        })
      ).status,
      400,
    );
  } finally {
    await directory.close();
    await f.close();
  }
});

test('the directory check reports each step and a failed administrator test never ends the administrator session', async () => {
  const f = await consoleFixture(),
    directory = await fakeLdapDirectory();
  try {
    const input = (bindPassword) => ({
      name: 'Active Directory',
      type: 'ldap',
      accessTenantIds: ['customer-a'],
      defaultRole: 'none',
      rules: [{ kind: 'group', value: 'cn=technicians,dc=test', role: 'operator' }],
      bindPassword,
      ldap: {
        url: directory.url,
        bindDn: 'cn=search',
        baseDn: 'dc=test',
        userFilter: '(&(objectClass=user)(sAMAccountName={username}))',
        idAttribute: 'objectGUID',
        nameAttribute: 'displayName',
        groupAttribute: 'memberOf',
        caCertificate: certificate,
      },
    });
    const p = await save(f, input('search-password'));

    const check = await f.admin.request(
      '/api/auth/providers/' + p.id + '/directory-check',
      'POST',
      {},
    );
    assert.equal(check.status, 200, JSON.stringify(check.data));
    assert.equal(check.data.ok, true, JSON.stringify(check.data.steps));
    assert.deepEqual(
      check.data.steps.map((step) => step.name),
      ['tls', 'bind', 'base', 'filter'],
    );
    assert.match(check.data.steps[0].detail, /Certificate CN=/);

    // A failed administrator test must not answer 401. The console treats its own 401 as an
    // expired session and would sign the administrator out of a session that is still valid.
    const failed = await f.admin.request('/api/auth/providers/' + p.id + '/test', 'POST', {
      username: 'alice',
      password: 'wrong',
    });
    assert.equal(failed.status, 400, JSON.stringify(failed.data));
    assert.match(failed.data.error, /Directory test sign-in failed/);
    assert.equal((await f.admin.request('/api/session')).status, 200);
    assert.ok(
      (await f.admin.request('/api/auth/settings')).data.providers.find((x) => x.id === p.id)
        .lastFailure.code,
    );
    assert.equal((await f.store.get('authProvider', p.id)).verifiedAt, undefined);

    // Anonymous directory sign-in keeps answering 401, and only the session middleware
    // marks the response that the browser may act on by returning to the login page.
    assert.equal((await f.agent().request('/api/session')).data.code, 'SESSION_INVALID');

    const wrongSecret = await save(
      f,
      { ...input('not-the-search-password'), revision: p.revision },
      p.id,
    );
    const rejected = await f.admin.request(
      '/api/auth/providers/' + p.id + '/directory-check',
      'POST',
      {},
    );
    assert.equal(rejected.data.ok, false);
    assert.deepEqual(
      rejected.data.steps.map((step) => [step.name, step.ok]),
      [
        ['tls', true],
        ['bind', false],
      ],
    );
    assert.equal(
      (await f.admin.request('/api/auth/settings')).data.providers.find((x) => x.id === p.id)
        .lastFailure.code,
      'DIRECTORY_CHECK_BIND',
    );

    const unreachable = {
      ...input(''),
      revision: wrongSecret.revision,
      ldap: { ...input('').ldap, url: 'ldaps://localhost:1' },
    };
    await save(f, unreachable, p.id);
    const offline = await f.admin.request(
      '/api/auth/providers/' + p.id + '/directory-check',
      'POST',
      {},
    );
    assert.equal(offline.data.ok, false);
    assert.deepEqual(
      offline.data.steps.map((step) => step.name),
      ['tls'],
    );
    assert.equal(offline.data.steps[0].ok, false);

    assert.equal(
      (await f.agent().request('/api/auth/providers/' + p.id + '/directory-check', 'POST', {}))
        .status,
      401,
    );
  } finally {
    await directory.close();
    await f.close();
  }
});

test('a provider can reserve its callback identifier before saving, but never adopt an existing one', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    const chosen = '6f1c2d64-6a55-4a6e-9a9e-6a3f9b0c5d21';
    const p = await save(f, { ...oidcInput(idp.issuer), id: chosen });
    assert.equal(p.id, chosen);

    // The callback URL the dialog showed before saving must be the one the console uses.
    const start = await f.admin.request('/api/auth/providers/' + chosen + '/test', 'POST', {});
    assert.equal(start.status, 200, JSON.stringify(start.data));
    assert.equal(
      new URL(start.data.url).searchParams.get('redirect_uri'),
      f.url + '/auth/p/' + chosen + '/callback',
    );

    // Creating with an identifier already in use would overwrite that provider without its
    // revision or customer check, so it is refused.
    const collision = await f.admin.request('/api/tenants/customer-b/auth-providers', 'POST', {
      ...oidcInput(idp.issuer),
      id: chosen,
    });
    assert.equal(collision.status, 409, JSON.stringify(collision.data));
    assert.equal(f.store.get('authProvider', chosen).tenantId, 'customer-a');
    assert.equal(
      (
        await f.admin.request('/api/tenants/customer-a/auth-providers', 'POST', {
          ...oidcInput(idp.issuer),
          id: 'not-a-uuid',
        })
      ).status,
      400,
    );
  } finally {
    await idp.close();
    await f.close();
  }
});

test('a display name falls back to standard claims so an account is never labelled with its subject', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    // The configured claim is absent, as with Entra, which sends URI claim names.
    const input = oidcInput(idp.issuer);
    let p = await save(f, {
      ...input,
      oidc: { ...input.oidc, nameClaim: 'urn:absent:claim' },
      defaultRole: 'viewer',
    });
    const test = await oidcFlow(f, p);
    assert.equal(
      (await completeOidc(f.admin, test)).headers.location,
      '/?auth_test=success&auth_provider=' + p.id + '#settings',
    );
    p = await enable(f, f.store.get('authProvider', p.id));

    const user = f.agent(),
      flow = await oidcFlow(f, p, user, false);
    assert.equal((await completeOidc(user, flow)).headers.location, '/');
    const account = f.store.all('user').find((x) => x.providerId === p.id);
    assert.ok(account, 'external account was created');
    assert.notEqual(account.name, account.subject, 'display name must not be the raw subject');
    assert.equal(account.name, 'Alice Technician');
  } finally {
    await idp.close();
    await f.close();
  }
});

test('a test sign-in records the values the provider sent, so a rule can name one that exists', async () => {
  const f = await consoleFixture(),
    idp = await fakeIdentityProvider();
  try {
    // An administrator cannot know what the provider sends, so the first rule is usually a
    // guess. The refusal has to answer the question the guess was trying to answer.
    const input = oidcInput(idp.issuer);
    let p = await save(f, {
      ...input,
      rules: [{ kind: 'group', value: '11111111-2222-3333-4444-555555555555', role: 'operator' }],
    });
    const refused = await oidcFlow(f, p);
    assert.equal(
      (await completeOidc(f.admin, refused)).headers.location,
      '/?auth_test=failed&auth_provider=' + p.id + '#settings',
    );
    let stored = f.store.get('authProvider', p.id);
    assert.equal(stored.verifiedAt, undefined, 'a refused test never verifies the provider');
    assert.equal(stored.lastFailure.code, 'ACCESS_RULE_MISSING');
    assert.deepEqual(
      stored.rejectedIdentity.groups,
      ['technicians'],
      'the groups it sent are recorded',
    );
    assert.equal(stored.rejectedIdentity.subject, 'alice-subject');
    assert.ok(
      stored.rejectedIdentity.claimNames.includes('groups'),
      'the claim names it sent are recorded',
    );
    const published = (await f.admin.request('/api/auth/settings')).data.providers.find(
      (x) => x.id === p.id,
    );
    assert.deepEqual(
      published.rejectedIdentity.groups,
      ['technicians'],
      'an administrator can read it back',
    );

    // Correcting the rule keeps that evidence; the provider still has to be tested again.
    p = await save(
      f,
      {
        ...input,
        revision: stored.revision,
        rules: [{ kind: 'group', value: 'technicians', role: 'operator' }],
      },
      p.id,
    );
    assert.deepEqual(f.store.get('authProvider', p.id).rejectedIdentity.groups, ['technicians']);
    f.authentication.attempts.clear();
    const accepted = await oidcFlow(f, f.store.get('authProvider', p.id));
    assert.equal(
      (await completeOidc(f.admin, accepted)).headers.location,
      '/?auth_test=success&auth_provider=' + p.id + '#settings',
    );
    stored = f.store.get('authProvider', p.id);
    assert.equal(stored.rejectedIdentity, undefined, 'a successful test clears the refusal');
    assert.equal(stored.testIdentity.role, 'operator');
    assert.deepEqual(stored.testIdentity.groups, ['technicians']);
    assert.ok(stored.testIdentity.claimNames.includes('groups'));
    assert.ok(
      !JSON.stringify(f.store.db.prepare('SELECT detail FROM audit').all()).includes(
        'alice-subject',
      ),
      'the audit trail keeps identifiers out of its detail',
    );
  } finally {
    await idp.close();
    await f.close();
  }
});

test('access mappings deny unmatched subjects, never infer tenants from names and choose only explicit grants', () => {
  const p = {
    type: 'oidc',
    defaultRole: 'none',
    accessTenantIds: ['customer-a'],
    rules: [
      { kind: 'subject', value: 'one', role: 'viewer' },
      { kind: 'group', value: 'operators', role: 'operator' },
    ],
  };
  assert.throws(
    () => resolveAccess(p, { subject: 'admin@example.com', groups: [] }),
    /no console access/,
  );
  assert.deepEqual(resolveAccess(p, { subject: 'one', groups: ['operators'] }), {
    role: 'operator',
    tenantIds: ['customer-a'],
  });
});

test('login rate limits, CSRF and callback address validation cannot be bypassed', async () => {
  const f = await consoleFixture();
  try {
    const denied = await httpsRequest(f.url + '/api/auth/settings', {
      method: 'PUT',
      cookie: f.admin.cookie,
      body: f.authentication.policy(),
    });
    assert.equal(denied.status, 403);
    const anonymous = f.agent();
    for (let i = 0; i < 10; i++)
      assert.equal(
        (await anonymous.request('/api/login', 'POST', { username: 'missing', password: 'wrong' }))
          .status,
        401,
      );
    assert.equal(
      (await anonymous.request('/api/login', 'POST', { username: 'missing', password: 'wrong' }))
        .status,
      429,
    );
    const p = await save(f, oidcInput('https://idp.example/issuer'));
    const result = await f.admin.request(
      '/api/auth/providers/' + p.id + '/test',
      'POST',
      {},
      { host: 'wrong.example' },
    );
    assert.equal(result.status, 400);
    assert.match(result.data.error, /configured console address/);
    assert.equal(
      (
        await f.admin.request('/api/auth/settings', 'PUT', {
          ...f.authentication.policy(),
          idleMinutes: 400,
          absoluteMinutes: 30,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.admin.request('/api/auth/settings', 'PUT', {
          ...f.authentication.policy(),
          publicUrl: 'https://user:password@console.example',
        })
      ).status,
      400,
    );
  } finally {
    await f.close();
  }
});
