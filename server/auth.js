import express from 'express';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  createHmac,
  timingSafeEqual,
  X509Certificate,
  createPrivateKey,
  createPublicKey,
  randomUUID,
} from 'node:crypto';
import { token, digest, passwordHash, passwordMatches, encrypt } from './security.js';
import { IdentityProtocols } from './identity.js';
import { adminOnly } from './msp.js';
import { isEntraIssuer, resolveEntraIssuer } from './entra-directory.js';
import { temporaryPassword } from './passwords.js';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const dummyPasswordHash = passwordHash(token());
function rateIp(ip = '') {
  ip = ip.split('%')[0];
  if (isIP(ip) !== 6) return ip;
  ip = ip.replace(
    /(\d+)\.(\d+)\.(\d+)\.(\d+)$/,
    (_, a, b, c, d) => ((+a << 8) + +b).toString(16) + ':' + ((+c << 8) + +d).toString(16),
  );
  const [left, right] = ip.toLowerCase().split('::'),
    a = left ? left.split(':') : [],
    b = right ? right.split(':') : [],
    parts = right === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b],
    words = parts.map((v) => parseInt(v, 16));
  if (words.slice(0, 5).every((v) => v === 0) && words[5] === 65535)
    return [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join('.');
  return (
    words
      .slice(0, 4)
      .map((v) => v.toString(16))
      .join(':') + '::/64'
  );
}
const role = z.enum(['none', 'viewer', 'operator', 'admin']);
const text = z.string().trim().min(1).max(2000);
const httpsUrl = text.refine((value) => {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}, 'Use an HTTPS URL without credentials or a fragment');
const attribute = z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]{0,79}$/);
const providerSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  type: z.enum(['oidc', 'saml', 'ldap']),
  revision: z.number().int().optional(),
  id: z.string().uuid().optional(),
  // The console address the form derived the redirect address from, and the login policy revision it
  // was built from. The address is stored when none is saved in that revision.
  publicUrl: httpsUrl.optional(),
  policyRevision: z.number().int().optional(),
  accessTenantIds: z.array(z.string().min(1)).min(1).max(200),
  defaultRole: role.default('none'),
  rules: z
    .array(
      z.object({ kind: z.enum(['group', 'subject']), value: text, role: role.exclude(['none']) }),
    )
    .max(100)
    .default([]),
  clientSecret: z.string().max(8000).optional(),
  bindPassword: z.string().max(8000).optional(),
  spPrivateKey: z.string().max(20000).optional(),
  oidc: z
    .object({
      issuer: httpsUrl,
      clientId: text,
      clientAuth: z
        .enum(['client_secret_post', 'client_secret_basic', 'none'])
        .default('client_secret_post'),
      scopes: z
        .string()
        .max(500)
        .default('openid profile email')
        .refine(
          (v) => v.split(/\s+/).includes('openid') && !v.split(/\s+/).includes('offline_access'),
          'Include openid; offline_access is not needed for console login',
        ),
      nameClaim: text.default('name'),
      groupsClaim: text.default('groups'),
    })
    .optional(),
  saml: z
    .object({
      issuer: text,
      entityId: text,
      entryPoint: httpsUrl,
      certificates: z.array(z.string().min(50).max(12000)).min(1).max(5),
      spCertificate: z.string().max(12000).default(''),
      nameClaim: text.default('name'),
      groupsClaim: text.default('groups'),
    })
    .optional(),
  ldap: z
    .object({
      url: text.refine((value) => {
        try {
          const u = new URL(value);
          return (
            u.protocol === 'ldaps:' &&
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash &&
            (!u.pathname || u.pathname === '/')
          );
        } catch {
          return false;
        }
      }, 'Use ldaps://directory.example:636'),
      bindDn: text,
      baseDn: text,
      userFilter: z
        .string()
        .min(1)
        .max(2000)
        .default('(&(objectClass=user)(sAMAccountName={username}))')
        .refine((v) => v.includes('{username}'), 'Include {username} in the user filter'),
      idAttribute: attribute.default('objectGUID'),
      nameAttribute: attribute.default('displayName'),
      groupAttribute: attribute.default('memberOf'),
      caCertificate: z.string().max(40000).default(''),
    })
    .optional(),
});
export const defaultAuthPolicy = {
  id: 'console',
  mode: 'multiple',
  localEnabled: true,
  providerId: 'local',
  publicUrl: '',
  absoluteMinutes: 480,
  idleMinutes: 480,
};
const policySchema = z.object({
  mode: z.enum(['multiple', 'single']),
  localEnabled: z.boolean(),
  providerId: z.string().min(1),
  publicUrl: z.union([z.literal(''), httpsUrl]),
  absoluteMinutes: z.number().int().min(15).max(1440),
  idleMinutes: z.number().int().min(5).max(480),
  revision: z.number().int().optional(),
});
const cookie = (req, name) =>
  (req.headers.cookie || '')
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + '='))
    ?.slice(name.length + 1);
const providerPublic = (p) => {
  const { clientSecretEncrypted, bindPasswordEncrypted, spPrivateKeyEncrypted, ...rest } = p;
  return {
    ...rest,
    clientSecretConfigured: !!clientSecretEncrypted,
    bindPasswordConfigured: !!bindPasswordEncrypted,
    spPrivateKeyConfigured: !!spPrivateKeyEncrypted,
  };
};
const ranks = { none: 0, viewer: 1, operator: 2, admin: 3 };
const bounded = (values, max) =>
  [...new Set((values || []).filter((v) => typeof v === 'string' && v))]
    .slice(0, max)
    .map((v) => v.slice(0, 300));
// What a test sign-in returned is the only reliable source for an access rule value, so it
// is recorded on the provider and shown to the administrator who has to write the rule.
const testClaims = (identity) => ({
  groups: bounded(identity.groups, 60),
  groupsFrom:
    identity.groups?.length && identity.groupsFrom
      ? String(identity.groupsFrom).slice(0, 300)
      : null,
  claimNames: bounded(identity.claimNames, 80),
});
export function identityFailure(error) {
  const message = String(error.message || '');
  /**
   * @type {[RegExp, string][]}
   */
  const categories = [
    [/no console access/i, 'ACCESS_RULE_MISSING'],
    [/operator account is disabled/i, 'ACCOUNT_DISABLED'],
    [/group claim is incomplete/i, 'GROUP_CLAIM_INCOMPLETE'],
    [/nonce/i, 'NONCE_MISMATCH'],
    [/audience|\baud\b/i, 'AUDIENCE_MISMATCH'],
    [/issuer|\biss\b/i, 'ISSUER_MISMATCH'],
    [/recipient|destination/i, 'CALLBACK_MISMATCH'],
    [/certificate|self.signed|unable to verify/i, 'CERTIFICATE_INVALID'],
    [/signature|digest/i, 'SIGNATURE_INVALID'],
    [/expired|timestamp|\bexp\b/i, 'RESPONSE_EXPIRED'],
    [/invalid_client|client authentication/i, 'CLIENT_CREDENTIAL_REJECTED'],
    [/provider changed/i, 'PROVIDER_CHANGED'],
  ];
  return (
    categories.find(([pattern]) => pattern.test(message))?.[1] ||
    (typeof error.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
      ? error.code
      : 'IDENTITY_VALIDATION_FAILED')
  );
}
export function resolveAccess(provider, identity) {
  if (typeof identity.subject !== 'string' || !identity.subject || identity.subject.length > 2000)
    throw fail('Provider returned no stable user identity', 403);
  let result = provider.defaultRole;
  for (const rule of provider.rules) {
    const values = rule.kind === 'subject' ? [identity.subject] : identity.groups || [];
    const matches = values.some(
      (value) =>
        typeof value === 'string' &&
        (provider.type === 'ldap' && rule.kind === 'group'
          ? value.toLowerCase() === rule.value.toLowerCase()
          : value === rule.value),
    );
    if (matches && ranks[rule.role] > ranks[result]) result = rule.role;
  }
  // The identity travels with the refusal: an administrator testing a provider needs the
  // groups it actually sent, which is the value a working rule has to name.
  if (result === 'none')
    throw Object.assign(fail('This identity has no console access rule', 403), { identity });
  return { role: result, tenantIds: [...provider.accessTenantIds] };
}

export class Authentication {
  constructor({
    store,
    key,
    protocols,
    verifyPassword = passwordMatches,
    now = store.now,
    firstPasswordAvailable = () => false,
  }) {
    this.store = store;
    this.now = now;
    this.key = key;
    this.deviceKey = createHmac('sha256', key).update('flytimp-device-cookie-v1').digest();
    this.protocols = protocols || new IdentityProtocols(store, key, { now });
    this.verifyPassword = verifyPassword;
    this.firstPasswordAvailable = firstPasswordAvailable;
    this.attempts = new Map();
    this.attemptSweepAt = 0;
    this.recoveryEpoch = this.store.get('authRecovery', 'console')?.epoch;
  }
  policy() {
    return { ...defaultAuthPolicy, ...this.store.get('authPolicy', 'console') };
  }
  provider(id) {
    const p = this.store.get('authProvider', id);
    if (!p) throw fail('Identity provider not found', 404);
    return p;
  }
  identityId(p, subject) {
    return 'idp-' + digest(p.id + '\0' + subject).slice(0, 40);
  }
  testedAdministrator(p) {
    return (
      !!p.verifiedAdmin &&
      !this.store.get('user', this.identityId(p, p.testIdentity?.subject))?.disabled
    );
  }
  allowed(id) {
    const policy = this.policy();
    return policy.mode === 'single'
      ? policy.providerId === id
      : id !== 'local' || policy.localEnabled;
  }
  options() {
    return {
      local: this.allowed('local'),
      firstPasswordAvailable: this.allowed('local') && this.firstPasswordAvailable(),
      providers: this.store
        .all('authProvider')
        .filter((p) => p.enabled && this.allowed(p.id))
        .map((p) => ({ id: p.id, name: p.name, type: p.type })),
      mode: this.policy().mode,
    };
  }
  audit(actor, tenant, action, detail = {}) {
    this.store.audit(actor, tenant, 'auth.' + action, detail);
  }
  attempt(id, increment = false, disposable = false) {
    const epoch = this.store.get('authRecovery', 'console')?.epoch;
    if (epoch !== this.recoveryEpoch) {
      this.attempts.clear();
      this.attemptSweepAt = 0;
      this.recoveryEpoch = epoch;
    }
    const now = this.now();
    if (now >= this.attemptSweepAt) {
      for (const [key, item] of this.attempts) if (item.until <= now) this.attempts.delete(key);
      this.attemptSweepAt = now + 60000;
    }
    let item = this.attempts.get(id);
    if (item?.until <= now) {
      this.attempts.delete(id);
      item = undefined;
    }
    if (increment) {
      if (!item) {
        // Prefer the oldest attacker-controlled budget; capacity must never refuse a sign-in.
        if (this.attempts.size >= 10000) {
          let victim = this.attempts.keys().next().value;
          for (const [key, value] of this.attempts.entries())
            if (value.disposable) {
              victim = key;
              break;
            }
          this.attempts.delete(victim);
        }
        item = { count: 0, until: now + 900000, disposable };
      }
      item.disposable = disposable;
      item.count++;
      this.attempts.set(id, item);
    }
    return item;
  }
  device(req, key) {
    const value = cookie(req, 'factory_device');
    if (!value || value.length > 300) return null;
    const [account, issued, signature, ...extra] = value.split('.'),
      at = Number(issued),
      now = this.now();
    if (
      extra.length ||
      account !== digest(key.toLowerCase()) ||
      !/^\d+$/.test(issued) ||
      !Number.isSafeInteger(at) ||
      at > now ||
      now - at >= 90 * 86400000 ||
      !/^[a-f0-9]{64}$/.test(signature || '')
    )
      return null;
    const expected = createHmac('sha256', this.deviceKey)
      .update(account + '.' + issued)
      .digest();
    return timingSafeEqual(expected, Buffer.from(signature, 'hex')) ? value : null;
  }
  trustDevice(res, key) {
    const value = digest(key.toLowerCase()) + '.' + this.now(),
      signature = createHmac('sha256', this.deviceKey).update(value).digest('hex');
    res.cookie('factory_device', value + '.' + signature, {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      maxAge: 90 * 86400000,
      path: '/',
    });
  }
  accountKey(req, key) {
    const device = this.device(req, key);
    return device ? 'device:' + digest(device) : 'account:' + digest(key.toLowerCase());
  }
  delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  async rate(req, key) {
    const account = this.accountKey(req, key),
      known = key.startsWith('local:')
        ? !!this.store.get('user', key.slice(6).toLowerCase())
        : this.store.all('user').some((u) => u.loginAccount === key.toLowerCase()),
      keys = /** @type {[string, number, boolean][]} */ ([
        ['ip:' + rateIp(req.ip), 100, true],
        ...(account.startsWith('device:')
          ? [[account, 10, false]]
          : [
              [account, 100, !known],
              ['source:' + digest(key.toLowerCase() + '\0' + rateIp(req.ip)), 10, true],
            ]),
      ]);
    if (keys.some(([id, max]) => (this.attempt(id)?.count || 0) >= max))
      throw fail('Too many sign-in attempts. Try again in 15 minutes.', 429);
    // Reserve before any await, so parallel requests share the same ten-attempt budget.
    return keys.map(([id, , disposable]) => ({ id, item: this.attempt(id, true, disposable) }));
  }
  signInSucceeded(reservations) {
    for (const { id, item } of reservations) {
      // A delayed LDAP response must not refund a replacement/expired reservation.
      if (this.attempts.get(id) !== item) continue;
      if (id.startsWith('source:') || id.startsWith('device:') || item.count <= 1)
        this.attempts.delete(id);
      else item.count--;
    }
  }
  refundStart(flow) {
    const item = this.attempt(flow.startKey);
    if (item && item.until === flow.startUntil && item.generation === flow.startGeneration) {
      if (item.count <= 1) this.attempts.delete(flow.startKey);
      else item.count--;
    }
  }
  origin(req) {
    if (req.headers.origin && req.headers.origin !== `${req.protocol}://${req.get('host')}`)
      throw fail('Sign-in must start from this console', 403);
  }
  session(req) {
    const value = cookie(req, 'factory_session');
    return value && this.store.get('session', digest(value));
  }
  sessionValid(session) {
    if (
      !session ||
      session.expires < this.now() ||
      (session.idleExpires && session.idleExpires < this.now())
    )
      return false;
    const user = this.store.get('user', session.userId || 'admin');
    if (!user || user.disabled) return false;
    const id = session.providerId || 'local';
    if (!this.allowed(id)) return false;
    if (id !== 'local') {
      const p = this.store.get('authProvider', id);
      if (!p?.enabled || p.revision !== session.providerRevision) return false;
    }
    return true;
  }
  // A password change ends the other sessions, so a local session of an account that still has its
  // first password was opened with that password. For a short time it need not be typed again.
  firstPasswordProven(session, user) {
    return (
      (session.providerId || 'local') === 'local' &&
      temporaryPassword(user) === true &&
      !user.passwordChangedAt &&
      this.now() - session.createdAt <= 15 * 60000
    );
  }
  issue(req, res, user, provider) {
    const previous = this.session(req);
    if (previous) this.store.remove('session', previous.id);
    const value = token(),
      csrf = token(),
      policy = this.policy(),
      now = this.now();
    this.store.put('session', {
      id: digest(value),
      userId: user.id,
      csrf,
      providerId: provider?.id || 'local',
      providerRevision: provider?.revision,
      createdAt: now,
      lastSeen: now,
      expires: now + policy.absoluteMinutes * 60000,
      idleExpires: now + policy.idleMinutes * 60000,
    });
    for (const id of this.store.expiredSessionIds(now)) this.store.remove('session', id);
    res.cookie('factory_session', value, {
      httpOnly: true,
      secure: req.secure,
      sameSite: 'strict',
      maxAge: policy.absoluteMinutes * 60000,
      path: '/',
    });
    res.cookie('factory_update_status', '', {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      expires: new Date(0),
      path: '/api/platform-updates',
    });
    this.audit(user.id, provider?.tenantId, 'login.succeeded', {
      providerId: provider?.id || 'local',
    });
    return { csrf };
  }
  touch(session) {
    const now = this.now();
    if (!session.lastSeen || now - session.lastSeen >= 60000)
      this.store.put('session', {
        ...session,
        lastSeen: now,
        idleExpires: Math.min(session.expires, now + this.policy().idleMinutes * 60000),
      });
  }
  revoke(providerId) {
    for (const session of this.store.all('session'))
      if (!providerId || (session.providerId || 'local') === providerId)
        this.store.remove('session', session.id);
  }
  async local(req, res) {
    this.origin(req);
    if (!this.allowed('local'))
      throw fail('Local sign-in is disabled by the console login policy', 403);
    const username =
        typeof req.body.username === 'string' ? req.body.username.toLowerCase() : 'admin',
      key = 'local:' + username;
    const reservations = await this.rate(req, key);
    if (!this.allowed('local'))
      throw fail('Local sign-in is disabled by the console login policy', 403);
    const user = this.store.get('user', username),
      eligible = !!user && !user.disabled && !user.providerId;
    const matches = this.verifyPassword(
      req.body.password,
      eligible ? user.passwordHash : dummyPasswordHash,
    );
    if (!eligible || !matches) {
      this.audit('anonymous', '', 'login.failed', { providerId: 'local' });
      throw fail('Incorrect username or password', 401);
    }
    const session = this.issue(req, res, user);
    this.signInSucceeded(reservations);
    this.trustDevice(res, key);
    res.json(session);
  }
  canonical(req) {
    const base = this.policy().publicUrl;
    if (!base) throw fail('Save the console HTTPS address in Authentication settings first');
    if (!req.secure || `${req.protocol}://${req.get('host')}` !== base)
      throw fail('Open the configured console address: ' + base, 400);
    return base;
  }
  // Two buttons with the same label cannot be told apart on the sign-in page.
  entraName(input) {
    if (!isEntraIssuer(input.oidc?.issuer)) throw fail('Enter the login button label.');
    const names = new Set(this.store.all('authProvider').map((p) => p.name.toLowerCase()));
    let name = 'Microsoft Entra';
    for (let n = 2; names.has(name.toLowerCase()); n++) name = 'Microsoft Entra ' + n;
    return name;
  }
  saveProvider(body, tenantId, id, actor) {
    if (!this.store.get('tenant', tenantId)) throw fail('Customer not found', 404);
    const input = providerSchema.parse(body),
      old = id ? this.provider(id) : null;
    if (old?.tenantId !== tenantId && old)
      throw fail('Identity provider not found in this customer', 404);
    if (old && input.revision !== old.revision)
      throw fail('Provider changed. Reload its settings before saving.', 409);
    if (old && old.type !== input.type) throw fail('Create a new provider to change its protocol');
    if (old && this.policy().mode === 'single' && this.policy().providerId === id)
      throw fail('Restore multiple-provider or local sign-in before editing the sole provider');
    if (
      old?.enabled &&
      !this.allowed('local') &&
      this.store.all('authProvider').filter((p) => p.enabled && p.id !== id && this.allowed(p.id))
        .length === 0
    )
      throw fail('Enable another sign-in method before editing the last enabled provider');
    const { publicUrl, revision: policyRevision = 0 } = this.policy();
    if (!publicUrl && !input.publicUrl)
      throw Object.assign(fail('Enter the console HTTPS address.'), {
        details: { publicUrl, policyRevision, field: 'publicUrl' },
      });
    if (!publicUrl && input.policyRevision !== policyRevision)
      throw Object.assign(
        fail(
          'The login policy changed and no console address is saved. Check the address, then save again.',
          409,
        ),
        { details: { publicUrl, policyRevision, field: 'publicUrl' } },
      );
    // The administrator registered the redirect address the form showed, so it must still be right.
    if (publicUrl && input.publicUrl && new URL(input.publicUrl).origin !== publicUrl)
      throw Object.assign(
        fail(
          `The console address is ${publicUrl}. Check the redirect address, then save again.`,
          409,
        ),
        { details: { publicUrl, policyRevision } },
      );
    if (input.accessTenantIds.some((t) => t !== '*' && !this.store.get('tenant', t)))
      throw fail('Unknown customer access scope');
    if (input.accessTenantIds.includes('*') && input.accessTenantIds.length !== 1)
      throw fail('Choose all customers or individual customers');
    if (
      (input.defaultRole === 'admin' || input.rules.some((r) => r.role === 'admin')) &&
      !input.accessTenantIds.includes('*')
    )
      throw fail('Administrator is a platform-wide role and requires all-customer scope');
    if (!input[input.type]) throw fail('Configure the selected identity protocol');
    if (
      input.type === 'oidc' &&
      /^https:\/\/login\.microsoftonline\.com\/(common|organizations|consumers)(\/|$)/i.test(
        input.oidc.issuer,
      )
    )
      throw fail('Use a tenant-specific Entra issuer URL');
    if (!old && input.id && this.store.get('authProvider', input.id))
      throw fail('Identity provider already exists. Reload settings and edit it instead.', 409);
    const {
      clientSecret,
      bindPassword,
      spPrivateKey,
      revision,
      id: proposedId,
      publicUrl: newAddress,
      policyRevision: _policyRevision,
      ...fields
    } = input;
    for (const type of ['oidc', 'saml', 'ldap']) if (type !== input.type) delete fields[type];
    // Saving clears the verification and forces a retest, but what the provider returned last
    // time still describes the provider, and it is what the administrator writes rules from.
    /**
     * @type {import('zod').output<typeof providerSchema> & { tenantId: string, revision: number, enabled: boolean, clientSecretEncrypted?: string, bindPasswordEncrypted?: string, spPrivateKeyEncrypted?: string, testIdentity?: object, rejectedIdentity?: object }}
     */
    const p = {
      ...fields,
      name: input.name || old?.name || this.entraName(input),
      id: old?.id || proposedId || randomUUID(),
      tenantId,
      revision: (old?.revision || 0) + 1,
      enabled: false,
      ...(old?.testIdentity ? { testIdentity: old.testIdentity } : {}),
      ...(old?.rejectedIdentity ? { rejectedIdentity: old.rejectedIdentity } : {}),
    };
    for (const [field, value] of Object.entries({ clientSecret, bindPassword, spPrivateKey })) {
      if (
        (field === 'clientSecret' && p.type !== 'oidc') ||
        (field === 'bindPassword' && p.type !== 'ldap') ||
        (field === 'spPrivateKey' && p.type !== 'saml')
      )
        continue;
      const previous = old?.[field + 'Encrypted'];
      if (value) p[field + 'Encrypted'] = encrypt(value, this.key);
      else if (previous) p[field + 'Encrypted'] = previous;
    }
    if (p.type === 'oidc' && p.oidc.clientAuth !== 'none' && !p.clientSecretEncrypted)
      throw fail('Enter the OIDC client secret');
    if (p.type === 'ldap' && !p.bindPasswordEncrypted)
      throw fail('Enter the directory search account password');
    if (p.type === 'ldap' && p.ldap.caCertificate) {
      const certs = p.ldap.caCertificate.match(
        /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
      );
      if (!certs?.length) throw fail('Enter the CA certificate chain in PEM format');
      for (const cert of certs) new X509Certificate(cert);
    }
    if (p.type === 'saml') {
      for (const value of p.saml.certificates) {
        const cert = new X509Certificate(value);
        if (Date.parse(cert.validTo) <= this.now())
          throw fail('SAML signing certificate has expired');
      }
      if (!!p.spPrivateKeyEncrypted !== !!p.saml.spCertificate)
        throw fail('Provide both the optional SP signing key and its certificate');
      if (p.spPrivateKeyEncrypted) {
        const cert = new X509Certificate(p.saml.spCertificate),
          key = createPrivateKey(this.protocols.secret(p, 'spPrivateKey'));
        if (
          !cert.checkPrivateKey(key) ||
          !['rsa', 'rsa-pss'].includes(createPublicKey(key).asymmetricKeyType)
        )
          throw fail('SAML SP certificate must match its RSA private key');
      }
    }
    return this.store.transaction(() => {
      if (!publicUrl)
        this.savePolicy(
          { ...this.policy(), publicUrl: newAddress, revision: policyRevision },
          actor,
        );
      const result = this.store.put('authProvider', p);
      this.revoke(p.id);
      this.audit(actor, tenantId, 'provider.saved', {
        providerId: p.id,
        type: p.type,
        revision: p.revision,
      });
      return { ...providerPublic(result), policy: this.policy() };
    });
  }
  savePolicy(body, actor) {
    const input = policySchema.parse(body),
      old = this.policy();
    if (input.revision !== (old.revision || 0))
      throw fail('Login policy changed. Reload settings before saving.', 409);
    if (input.idleMinutes > input.absoluteMinutes)
      throw fail('Idle timeout cannot exceed the maximum session duration');
    if (input.publicUrl) {
      const url = new URL(input.publicUrl);
      if (url.pathname !== '/' || url.search)
        throw fail('Console address must be an HTTPS origin without a path or query');
      input.publicUrl = url.origin;
    }
    if (input.publicUrl !== old.publicUrl && this.store.all('authProvider').some((p) => p.enabled))
      throw fail('Disable identity providers before changing the callback address');
    const selected = this.store
      .all('authProvider')
      .filter((p) => p.enabled && (input.mode === 'multiple' || p.id === input.providerId));
    const local = input.mode === 'single' ? input.providerId === 'local' : input.localEnabled;
    if (!local && !selected.length)
      throw fail('Enable and test an identity provider before disabling local login');
    if (!local && !selected.some((p) => this.testedAdministrator(p)))
      throw fail(
        'Test a provider identity with Administrator access before removing local sign-in',
      );
    const result = this.store.put('authPolicy', {
      ...input,
      id: 'console',
      revision: (old.revision || 0) + 1,
    });
    if (input.publicUrl !== old.publicUrl)
      for (const p of this.store.all('authProvider'))
        this.store.put('authProvider', { ...p, verifiedAt: undefined, verifiedAdmin: false });
    for (const session of this.store.all('session')) {
      if (!this.sessionValid(session)) this.store.remove('session', session.id);
      else
        this.store.put('session', {
          ...session,
          expires: Math.min(session.expires, this.now() + input.absoluteMinutes * 60000),
          idleExpires: Math.min(
            session.idleExpires || session.expires,
            this.now() + input.idleMinutes * 60000,
          ),
        });
    }
    this.audit(actor, '', 'policy.updated', {
      mode: input.mode,
      localEnabled: local,
      providerId: input.mode === 'single' ? input.providerId : undefined,
    });
    return result;
  }
  enabled(id, enabled, revision, actor) {
    const p = this.provider(id);
    if (p.revision !== revision) throw fail('Provider changed. Reload settings.', 409);
    if (enabled && !p.verifiedAt)
      throw fail('Complete a successful test sign-in before enabling this provider');
    if (
      !enabled &&
      !this.allowed('local') &&
      !this.store
        .all('authProvider')
        .some((x) => x.id !== id && x.enabled && this.allowed(x.id) && this.testedAdministrator(x))
    )
      throw fail('Enable another administrator sign-in method first');
    const value = this.store.put('authProvider', { ...p, enabled });
    if (!enabled) this.revoke(id);
    this.audit(actor, p.tenantId, enabled ? 'provider.enabled' : 'provider.disabled', {
      providerId: id,
    });
    return providerPublic(value);
  }
  authorizedProvider(id) {
    const p = this.provider(id);
    if (!p.enabled || !this.allowed(id))
      throw fail('This identity provider is not enabled for sign-in', 403);
    return p;
  }
  cleanFlows() {
    for (const kind of ['authFlow', 'samlRequest'])
      for (const item of this.store.all(kind))
        if (item.expires < this.now()) this.store.remove(kind, item.id);
  }
  async begin(req, res, p, test = false) {
    const base = this.canonical(req);
    this.cleanFlows();
    if (p.type === 'ldap') throw fail('Use the directory username and password form');
    const startKey = 'start:' + digest(rateIp(req.ip)),
      start = this.attempt(startKey);
    if (
      (start?.count || 0) >= 100 ||
      this.store.all('authFlow').filter((flow) => flow.startKey === startKey).length >= 50
    )
      throw fail('Too many sign-in attempts. Try again in 15 minutes.', 429);
    const budget = this.attempt(startKey, true, true);
    budget.generation ??= token();
    const binding = token(),
      state = token(),
      flow = {
        id: digest(state),
        state,
        binding: digest(binding),
        providerId: p.id,
        revision: p.revision,
        startKey,
        startUntil: budget.until,
        startGeneration: budget.generation,
        expires: this.now() + 300000,
        callbackUrl: base + `/auth/p/${p.id}/callback`,
        test,
        adminSessionId: test ? req.session.id : undefined,
      };
    // Reserve before discovery/signing awaits so concurrent starts cannot exceed the flow bound.
    this.store.put('authFlow', { ...flow, pending: true });
    let url;
    try {
      url = await this.protocols.begin(p, flow);
      if (flow.expires <= this.now() || !this.store.get('authFlow', flow.id))
        throw fail('Sign-in expired. Start again.');
      this.store.put('authFlow', flow);
    } catch (error) {
      this.store.remove('authFlow', flow.id);
      throw error;
    }
    res.cookie('factory_auth', binding, {
      httpOnly: true,
      secure: true,
      sameSite: p.type === 'saml' ? 'none' : 'lax',
      path: '/auth/',
      maxAge: 300000,
    });
    return url;
  }
  markTest(p, identity, access, actor) {
    const current = this.provider(p.id);
    if (current.revision !== p.revision)
      throw fail('Provider changed during test sign-in. Test again.', 409);
    if (this.store.get('user', this.identityId(p, identity.subject))?.disabled)
      throw fail('Operator account is disabled', 403);
    this.store.put('authProvider', {
      ...current,
      verifiedAt: new Date(this.now()).toISOString(),
      verifiedAdmin: access.role === 'admin',
      testIdentity: {
        at: new Date(this.now()).toISOString(),
        subject: identity.subject,
        name: identity.name,
        role: access.role,
        tenantIds: access.tenantIds,
        ...testClaims(identity),
      },
      rejectedIdentity: undefined,
      lastFailure: undefined,
    });
    this.audit(actor, p.tenantId, 'provider.tested', { providerId: p.id, role: access.role });
  }
  // A test that authenticated but matched no rule is the ordinary first result. Record the
  // identity so the configuration screen can list the values a rule could name.
  markTestRejection(id, identity, actor) {
    const current = this.store.get('authProvider', id);
    if (!current) return;
    this.store.put('authProvider', {
      ...current,
      rejectedIdentity: {
        at: new Date(this.now()).toISOString(),
        subject: String(identity.subject || '').slice(0, 300),
        name: String(identity.name || '').slice(0, 100),
        ...testClaims(identity),
      },
    });
    this.audit(actor, current.tenantId, 'provider.test-rejected', {
      providerId: id,
      groups: bounded(identity.groups, 60).length,
    });
  }
  testReturn(id, outcome) {
    return `/?auth_test=${outcome}&auth_provider=${encodeURIComponent(id)}#settings`;
  }
  externalUser(p, identity, access) {
    const id = this.identityId(p, identity.subject),
      old = this.store.get('user', id);
    if (old?.disabled) throw fail('Operator account is disabled', 403);
    if (old?.portalOnly && (access.role !== 'viewer' || access.tenantIds.includes('*')))
      throw fail('Customer portal accounts require Viewer access and explicit customers', 403);
    return this.store.put('user', {
      id,
      name: String(identity.name || identity.subject).slice(0, 100),
      ...access,
      ...(old?.portalOnly ? { portalOnly: true } : {}),
      providerId: p.id,
      subject: identity.subject,
      disabled: false,
    });
  }
  async callback(req, res) {
    const state = req.method === 'POST' ? req.body.RelayState : req.query.state;
    let validatedFlow = false,
      testActor = '';
    try {
      if (typeof state !== 'string' || state.length > 200) throw fail('Sign-in state is invalid');
      const flow = this.store.get('authFlow', digest(state)),
        binding = cookie(req, 'factory_auth');
      if (
        !flow ||
        flow.pending ||
        flow.providerId !== req.params.id ||
        flow.expires < this.now() ||
        !binding ||
        digest(binding) !== flow.binding
      )
        throw fail('Sign-in expired or did not start in this browser');
      validatedFlow = true;
      this.store.remove('authFlow', flow.id);
      res.clearCookie('factory_auth', { path: '/auth/', secure: true, sameSite: 'none' });
      const p = this.provider(flow.providerId);
      this.canonical(req);
      if (
        p.revision !== flow.revision ||
        p.type === 'ldap' ||
        (p.type === 'oidc' && req.method !== 'GET') ||
        (p.type === 'saml' && req.method !== 'POST')
      )
        throw fail('Sign-in provider changed or callback method is incorrect');
      const adminSession = flow.test && this.store.get('session', flow.adminSessionId);
      if (flow.test) {
        if (
          !this.sessionValid(adminSession) ||
          this.store.get('user', adminSession.userId)?.role !== 'admin'
        )
          throw fail('Administrator test session expired');
        testActor = adminSession.userId;
      } else this.authorizedProvider(p.id);
      const identity = await this.protocols.complete(p, flow, {
        url:
          flow.callbackUrl +
          (req.method === 'GET' ? new URL(req.originalUrl, this.policy().publicUrl).search : ''),
        body: req.body,
      });
      const current = this.provider(p.id);
      if (current.revision !== p.revision) throw fail('Provider changed while validating sign-in');
      const access = resolveAccess(current, identity);
      if (flow.test) {
        this.markTest(current, identity, access, adminSession.userId);
        this.refundStart(flow);
        res.redirect(303, this.testReturn(p.id, 'success'));
      } else {
        this.authorizedProvider(p.id);
        this.issue(req, res, this.externalUser(current, identity, access), current);
        this.refundStart(flow);
        res.redirect(303, '/');
      }
    } catch (error) {
      const p = validatedFlow && this.store.get('authProvider', req.params.id),
        code = identityFailure(error);
      if (p)
        this.store.put('authProvider', {
          ...p,
          lastFailure: { at: new Date(this.now()).toISOString(), code },
        });
      if (p && testActor && error.identity) this.markTestRejection(p.id, error.identity, testActor);
      if (validatedFlow)
        this.audit(
          testActor || 'anonymous',
          p?.tenantId,
          testActor ? 'provider.test-failed' : 'login.failed',
          { providerId: req.params.id, code },
        );
      res.redirect(
        303,
        testActor ? this.testReturn(req.params.id, 'failed') : '/?auth_error=failed',
      );
    }
  }
  async ldap(req, res, p, test = false) {
    this.origin(req);
    this.canonical(req);
    const input = z
      .object({
        username: z.string().trim().min(1).max(200),
        password: z.string().min(1).max(1000),
      })
      .parse(req.body);
    const key = p.id + ':' + input.username;
    const reservations = await this.rate(req, key);
    try {
      const identity = await this.protocols.ldap(p, input.username, input.password),
        current = this.provider(p.id);
      if (current.revision !== p.revision) throw fail('Provider changed during sign-in');
      const access = resolveAccess(current, identity);
      if (test) {
        if (
          !this.sessionValid(req.session) ||
          this.store.get('user', req.user.id)?.role !== 'admin'
        )
          throw fail('Administrator test session expired');
        this.markTest(current, identity, access, req.user.id);
        res.json({
          ok: true,
          identity: {
            name: identity.name,
            subject: identity.subject,
            ...testClaims(identity),
            ...access,
          },
        });
      } else {
        this.authorizedProvider(p.id);
        const user = this.store.put('user', {
            ...this.externalUser(current, identity, access),
            loginAccount: key.toLowerCase(),
          }),
          session = this.issue(req, res, user, current);
        this.trustDevice(res, key);
        res.json(session);
      }
      this.signInSucceeded(reservations);
    } catch (error) {
      const code = identityFailure(error);
      // An administrator's test must never answer 401: the console treats that as its own
      // session ending and would sign the administrator out of a working session.
      if (!test) {
        this.audit('anonymous', p.tenantId, 'login.failed', { providerId: p.id, code });
        throw fail(
          'Directory sign-in failed. Check credentials, TLS trust, the search filter and console access rules.',
          401,
        );
      }
      this.recordFailure(p.id, code);
      if (error.identity) this.markTestRejection(p.id, error.identity, req.user.id);
      this.audit(req.user.id, p.tenantId, 'provider.test-failed', { providerId: p.id, code });
      throw fail(
        `Directory test sign-in failed (${code}). Check the directory credentials, TLS trust, the search filter and this provider's console access rules.`,
        400,
      );
    }
  }
  recordFailure(id, code) {
    const p = this.store.get('authProvider', id);
    if (p)
      this.store.put('authProvider', {
        ...p,
        lastFailure: { at: new Date(this.now()).toISOString(), code },
      });
  }
  async checkDirectory(req, p) {
    if (p.type !== 'ldap') throw fail('Expected an LDAPS provider');
    const key = 'directory-check:' + p.id;
    if ((this.attempt(key)?.count || 0) >= 10)
      throw fail('Too many directory checks. Try again in 15 minutes.', 429);
    this.attempt(key, true);
    const result = await this.protocols.probeDirectory(p);
    const code = result.steps.find((step) => !step.ok)?.name;
    if (code) this.recordFailure(p.id, 'DIRECTORY_CHECK_' + code.toUpperCase());
    this.audit(req.user.id, p.tenantId, 'provider.checked', {
      providerId: p.id,
      ok: result.ok,
      failed: code,
    });
    return result;
  }
}

export function registerPublicAuth(app, auth) {
  app.get('/api/auth/options', (_req, res) => res.json(auth.options()));
  app.post('/api/login', (req, res) => auth.local(req, res));
  app.post('/api/auth/ldap/:id', async (req, res) => {
    const p = auth.authorizedProvider(req.params.id);
    if (p.type !== 'ldap') throw fail('Expected an LDAPS provider');
    await auth.ldap(req, res, p);
  });
  app.get('/auth/p/:id/start', async (req, res) =>
    res.redirect(await auth.begin(req, res, auth.authorizedProvider(req.params.id))),
  );
  app.get('/auth/p/:id/callback', (req, res) => auth.callback(req, res));
  app.post(
    '/auth/p/:id/callback',
    express.urlencoded({ extended: false, limit: '1mb', parameterLimit: 4, inflate: false }),
    (req, res) => auth.callback(req, res),
  );
}
/** @param {typeof fetch} [directoryRequest] Reads Microsoft's public metadata for a directory domain. */
export function registerAuthSettings(app, auth, directoryRequest) {
  // An edit that leaves the stored issuer alone needs no lookup and must not rewrite it.
  const providerInput = async (body, storedIssuer) =>
    body?.oidc && body.oidc.issuer !== storedIssuer
      ? {
          ...body,
          oidc: {
            ...body.oidc,
            issuer: await resolveEntraIssuer(body.oidc.issuer, directoryRequest),
          },
        }
      : body;
  app.get('/api/auth/settings', adminOnly, (_req, res) =>
    res.json({
      policy: auth.policy(),
      providers: auth.store.all('authProvider').map(providerPublic),
    }),
  );
  app.put('/api/auth/settings', adminOnly, (req, res) =>
    res.json(auth.savePolicy(req.body, req.user.id)),
  );
  app.post('/api/tenants/:tenantId/auth-providers', adminOnly, async (req, res) => {
    const input = await providerInput(req.body);
    res.status(201).json(auth.saveProvider(input, req.params.tenantId, undefined, req.user.id));
  });
  app.put('/api/tenants/:tenantId/auth-providers/:id', adminOnly, async (req, res) => {
    const { oidc } = auth.provider(req.params.id),
      input = await providerInput(req.body, oidc?.issuer);
    res.json(auth.saveProvider(input, req.params.tenantId, req.params.id, req.user.id));
  });
  app.put('/api/auth/providers/:id/enabled', adminOnly, (req, res) => {
    const body = z.object({ enabled: z.boolean(), revision: z.number().int() }).parse(req.body);
    res.json(auth.enabled(req.params.id, body.enabled, body.revision, req.user.id));
  });
  app.post('/api/auth/providers/:id/test', adminOnly, async (req, res) => {
    const p = auth.provider(req.params.id);
    if (p.type === 'ldap') return auth.ldap(req, res, p, true);
    res.json({ url: await auth.begin(req, res, p, true) });
  });
  app.post('/api/auth/providers/:id/directory-check', adminOnly, async (req, res) =>
    res.json(await auth.checkDirectory(req, auth.provider(req.params.id))),
  );
  app.get('/api/auth/providers/:id/metadata', adminOnly, (req, res) => {
    const p = auth.provider(req.params.id);
    if (p.type !== 'saml') throw fail('Expected a SAML provider');
    res
      .type('application/samlmetadata+xml')
      .send(auth.protocols.metadata(p, auth.policy().publicUrl + `/auth/p/${p.id}/callback`));
  });
  app.delete('/api/auth/providers/:id', adminOnly, (req, res) => {
    const p = auth.provider(req.params.id);
    if (p.enabled) throw fail('Disable the provider before removing it');
    auth.store.remove('authProvider', p.id);
    auth.revoke(p.id);
    auth.audit(req.user.id, p.tenantId, 'provider.removed', { providerId: p.id });
    res.json({ ok: true });
  });
}
