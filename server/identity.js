import * as oidc from 'openid-client';
import { SAML, ValidateInResponseTo } from '@node-saml/node-saml';
import { Client } from 'ldapts';
import { DOMParser } from '@xmldom/xmldom';
import { X509Certificate } from 'node:crypto';
import { connect as tlsConnect } from 'node:tls';
import { decrypt, token } from './security.js';

const strings = (value) =>
  (Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string' && v.length > 0);
export const escapeLdapFilter = (value) =>
  value.replace(/[\\*()\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
const attribute = (entry, key) =>
  entry[Object.keys(entry).find((k) => k.toLowerCase() === key.toLowerCase())];
// A display name is shown to operators and never used for access decisions, so it is
// resolved leniently: providers that do not send the configured attribute would otherwise
// leave the account labelled with its opaque subject identifier.
const displayName = (claims, configured, aliases) => {
  for (const key of [configured, ...aliases]) {
    const value = strings(claims?.[key])[0];
    if (value) return value;
  }
};
const oidcNameAliases = ['name', 'preferred_username', 'given_name'];
const samlNameAliases = [
  'http://schemas.microsoft.com/identity/claims/displayname',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname',
  'displayName',
  'name',
];
// Microsoft Entra names its SAML groups claim by URI, and `groups` is this console's default name for
// that claim, so an unchanged default reads Entra's documented claim instead of finding nothing. Entra
// sends group object IDs there, which it documents as safe for access decisions. Any other configured
// attribute is read exactly as configured. A user in more groups than Entra puts in an assertion gets
// an overage link in place of the claim; as for OIDC, that stops the sign-in with a reason instead of
// evaluating rules against an incomplete list.
const samlEntraGroups = 'http://schemas.microsoft.com/ws/2008/06/identity/claims/groups',
  samlEntraOverage = 'http://schemas.microsoft.com/claims/groups.link';
const samlGroups = (attributes, configured) => {
  let groups = strings(attributes?.[configured]),
    from = configured;
  if (!groups.length && configured === 'groups') {
    groups = strings(attributes?.[samlEntraGroups]);
    from = samlEntraGroups;
  }
  if (
    !groups.length &&
    (configured === 'groups' || configured === samlEntraGroups) &&
    attributes?.[samlEntraOverage] !== undefined
  )
    throw new Error(
      'SAML group claim is incomplete. Configure app roles or groups assigned to this application.',
    );
  return { groups, groupsFrom: groups.length ? from : null };
};
// An access rule has to name an exact value the provider sends. A test reports the claim
// and attribute names that arrived, so a wrong claim name is visible instead of guessed.
const names = (source) =>
  Object.keys(source || {})
    .filter((k) => typeof k === 'string')
    .slice(0, 80)
    .map((k) => k.slice(0, 300));
const peerDetail = (socket) => {
  const c = socket.getPeerCertificate?.() || {};
  return c.subject
    ? {
        subject: c.subject.CN || '',
        issuer: c.issuer?.CN || '',
        validTo: c.valid_to || '',
        altNames: c.subjectaltname || '',
      }
    : null;
};

// Protocol libraries validate credentials; this adapter returns identity claims only.
// Roles and customer scope are resolved separately by the console's access policy.
export class IdentityProtocols {
  constructor(store, key, { oidcClient = oidc, LdapClient = Client, now = store?.now } = {}) {
    this.store = store;
    this.now = now;
    this.key = key;
    this.oidc = oidcClient;
    this.LdapClient = LdapClient;
    this.configurations = new Map();
  }
  secret(provider, name) {
    return provider[name + 'Encrypted']
      ? decrypt(provider[name + 'Encrypted'], this.key)
      : undefined;
  }
  async configuration(p) {
    const cache = this.configurations.get(p.id);
    if (cache?.revision === p.revision && cache.expires > this.now()) return cache.config;
    const c = this.oidc,
      secret = this.secret(p, 'clientSecret');
    const auth =
      p.oidc.clientAuth === 'none'
        ? c.None()
        : p.oidc.clientAuth === 'client_secret_basic'
          ? c.ClientSecretBasic(secret)
          : c.ClientSecretPost(secret);
    const config = await c.discovery(new URL(p.oidc.issuer), p.oidc.clientId, undefined, auth, {
      timeout: 15,
      execute: [c.enableNonRepudiationChecks],
    });
    const meta = config.serverMetadata();
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'])
      if (!meta[field] || new URL(/** @type {string} */ (meta[field])).protocol !== 'https:')
        throw new Error(
          'OIDC discovery must provide HTTPS authorization, token and signing-key endpoints',
        );
    this.configurations.set(p.id, { revision: p.revision, expires: this.now() + 300000, config });
    return config;
  }
  saml(p, flow) {
    const store = this.store,
      now = this.now,
      cacheId = (id) => `${p.id}:${flow.id}:${id}`;
    const cacheProvider = {
      async saveAsync(id, value) {
        store.put('samlRequest', { id: cacheId(id), value, expires: flow.expires });
        return { value, createdAt: now() };
      },
      async getAsync(id) {
        const item = store.get('samlRequest', cacheId(id));
        return item?.expires > now() ? item.value : null;
      },
      async removeAsync(id) {
        if (!id) return null;
        const item = store.get('samlRequest', cacheId(id));
        store.remove('samlRequest', cacheId(id));
        return item?.value || null;
      },
    };
    const certificates = p.saml.certificates.filter((value) => {
      const cert = new X509Certificate(value);
      return Date.parse(cert.validFrom) <= this.now() && Date.parse(cert.validTo) > this.now();
    });
    if (!certificates.length) throw new Error('No current SAML signing certificate is configured');
    return new SAML({
      issuer: p.saml.entityId,
      callbackUrl: flow.callbackUrl,
      entryPoint: p.saml.entryPoint,
      idpIssuer: p.saml.issuer,
      idpCert: certificates,
      privateKey: this.secret(p, 'spPrivateKey'),
      publicCert: p.saml.spCertificate || undefined,
      signatureAlgorithm: 'sha256',
      digestAlgorithm: 'sha256',
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: false,
      audience: p.saml.entityId,
      validateInResponseTo: ValidateInResponseTo.always,
      cacheProvider,
      requestIdExpirationPeriodMs: 300000,
      maxAssertionAgeMs: 300000,
      acceptedClockSkewMs: 30000,
      identifierFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
      disableRequestedAuthnContext: true,
    });
  }
  async begin(p, flow) {
    if (p.type === 'oidc') {
      const c = this.oidc,
        config = await this.configuration(p);
      flow.verifier = c.randomPKCECodeVerifier();
      flow.nonce = token();
      return c.buildAuthorizationUrl(config, {
        redirect_uri: flow.callbackUrl,
        response_type: 'code',
        response_mode: 'query',
        scope: p.oidc.scopes,
        state: flow.state,
        nonce: flow.nonce,
        code_challenge: await c.calculatePKCECodeChallenge(flow.verifier),
        code_challenge_method: 'S256',
      }).href;
    }
    return this.saml(p, flow).getAuthorizeUrlAsync(flow.state, undefined, {});
  }
  async complete(p, flow, request) {
    if (p.type === 'oidc') {
      const config = await this.configuration(p),
        tokens = await this.oidc.authorizationCodeGrant(config, new URL(request.url), {
          pkceCodeVerifier: flow.verifier,
          expectedState: flow.state,
          expectedNonce: flow.nonce,
          idTokenExpected: true,
        });
      const claims = tokens.claims();
      if (!claims?.sub || claims.iss !== p.oidc.issuer)
        throw new Error('Unexpected OIDC identity issuer');
      // Group overage requires IdP app roles or smaller group claims; never follow arbitrary claim URLs.
      if (
        p.oidc.groupsClaim === 'groups' &&
        (claims.hasgroups || /** @type {{groups?: unknown}} */ (claims._claim_names)?.groups)
      )
        throw new Error(
          'OIDC group claim is incomplete. Configure app roles or groups assigned to this application.',
        );
      const groups = strings(claims[p.oidc.groupsClaim]);
      return {
        subject: claims.sub,
        name: displayName(claims, p.oidc.nameClaim, oidcNameAliases) || claims.sub,
        groups,
        groupsFrom: groups.length ? p.oidc.groupsClaim : null,
        claimNames: names(claims),
      };
    }
    const xml = Buffer.from(request.body.SAMLResponse || '', 'base64').toString('utf8');
    const document = new DOMParser({
      errorHandler: () => {
        throw new Error('Malformed SAML XML');
      },
    }).parseFromString(xml, 'application/xml');
    if (document.doctype) throw new Error('SAML document types are not supported');
    const namespace = 'http://www.w3.org/2000/09/xmldsig#',
      methods = [
        ...Array.from(document.getElementsByTagNameNS(namespace, 'SignatureMethod')),
        ...Array.from(document.getElementsByTagNameNS(namespace, 'DigestMethod')),
      ];
    if (
      !methods.length ||
      methods.some(
        (node) => !/#(?:rsa-|ecdsa-)?sha(?:256|384|512)$/.test(node.getAttribute('Algorithm')),
      )
    )
      throw new Error('SAML assertions must use SHA-256 or stronger signatures');
    if (document.documentElement.getAttribute('Destination') !== flow.callbackUrl)
      throw new Error('SAML response has the wrong destination');
    const { profile, loggedOut } = await this.saml(p, flow).validatePostResponseAsync(request.body);
    if (loggedOut || !profile) throw new Error('Expected a SAML sign-in assertion');
    // node-saml validates the assertion before exposing its XML tree.
    const assertion = /** @type {import('../types/contracts.js').SamlAssertion} */ (
      profile.getAssertion().Assertion
    );
    const issuer = assertion.Issuer?.[0]?._,
      subject = assertion.Subject?.[0]?.NameID?.[0]?._;
    const confirmation = assertion.Subject?.[0]?.SubjectConfirmation?.find((c) => {
      const data = c.SubjectConfirmationData?.[0]?.$;
      return (
        c.$?.Method === 'urn:oasis:names:tc:SAML:2.0:cm:bearer' &&
        data?.Recipient === flow.callbackUrl &&
        data.InResponseTo === profile.inResponseTo &&
        Date.parse(data.NotOnOrAfter) > this.now() - 30000
      );
    });
    if (issuer !== p.saml.issuer || !subject || !confirmation)
      throw new Error('SAML issuer, subject or recipient did not match this sign-in request');
    if (profile.nameIDFormat === 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient')
      throw new Error('Configure a persistent SAML NameID');
    return {
      subject,
      name: displayName(profile.attributes, p.saml.nameClaim, samlNameAliases) || subject,
      ...samlGroups(profile.attributes, p.saml.groupsClaim),
      claimNames: names(profile.attributes),
    };
  }
  // Sign-in and the directory check must use identical transport settings, or a passing
  // check would not prove anything about a later sign-in.
  /**
   * @returns {import('node:tls').ConnectionOptions}
   */
  directoryTls(l) {
    const url = new URL(l.url);
    return {
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      servername: url.hostname,
      ...(l.caCertificate ? { ca: l.caCertificate } : {}),
    };
  }
  directoryClient(l) {
    return new this.LdapClient({
      url: l.url,
      timeout: 10000,
      connectTimeout: 10000,
      tlsOptions: this.directoryTls(l),
    });
  }
  async ldap(p, username, password) {
    if (!username || !password) throw new Error('Username and password are required');
    const l = p.ldap,
      client = this.directoryClient(l);
    try {
      await client.bind(l.bindDn, this.secret(p, 'bindPassword'));
      const result = await client.search(l.baseDn, {
        scope: 'sub',
        filter: l.userFilter.replaceAll('{username}', () => escapeLdapFilter(username)),
        sizeLimit: 2,
        timeLimit: 10,
        attributes: [l.idAttribute, l.nameAttribute, l.groupAttribute, 'userAccountControl'],
        explicitBufferAttributes:
          l.idAttribute.toLowerCase() === 'objectguid' ? [l.idAttribute] : [],
      });
      if (result.searchEntries.length !== 1 || result.searchReferences.length)
        throw new Error('Directory search must resolve exactly one user without referrals');
      const entry = result.searchEntries[0],
        accountControl = Number(attribute(entry, 'userAccountControl'));
      if (Number.isFinite(accountControl) && accountControl & 2)
        throw new Error('Directory account is disabled');
      const value = attribute(entry, l.idAttribute),
        subject = Buffer.isBuffer(value) ? value.toString('hex') : strings(value)[0];
      if (!subject) throw new Error('Directory user has no stable identity attribute');
      await client.bind(entry.dn, password);
      const groups = strings(attribute(entry, l.groupAttribute));
      return {
        subject,
        name: strings(attribute(entry, l.nameAttribute))[0] || username,
        groups,
        groupsFrom: groups.length ? l.groupAttribute : null,
        claimNames: names(entry),
      };
    } finally {
      await client.unbind().catch(() => {});
    }
  }
  // Diagnostic only. The unverified retry exists to name the reason a trusted connection
  // failed; it is destroyed as soon as the certificate is read and never carries a bind,
  // a password or a search.
  tlsProbe(l, rejectUnauthorized) {
    const url = new URL(l.url),
      port = Number(url.port || 636);
    return new Promise((resolve) => {
      const socket = tlsConnect(
        { ...this.directoryTls(l), host: url.hostname, port, rejectUnauthorized },
        () => {
          const peer = peerDetail(socket);
          socket.destroy();
          resolve({ ok: true, peer });
        },
      );
      socket.setTimeout(10000, () => {
        socket.destroy();
        resolve({
          ok: false,
          error: `No TLS response from ${url.hostname}:${port} within 10 seconds.`,
        });
      });
      socket.on('error', (error) => {
        const peer = peerDetail(socket);
        socket.destroy();
        resolve({ ok: false, error: error.message, peer });
      });
    });
  }
  async probeDirectory(p) {
    const l = p.ldap,
      url = new URL(l.url),
      steps = [],
      add = (name, ok, detail) => {
        steps.push({ name, ok, detail: String(detail).slice(0, 400) });
        return ok;
      };
    const secure = await this.tlsProbe(l, true);
    if (!secure.ok) {
      const unverified = await this.tlsProbe(l, false);
      add(
        'tls',
        false,
        secure.error +
          (unverified.peer
            ? ` The directory presented CN=${unverified.peer.subject}, issued by ${unverified.peer.issuer}, valid to ${unverified.peer.validTo}, names ${unverified.peer.altNames || 'none'}.`
            : ''),
      );
      return { ok: false, steps };
    }
    add(
      'tls',
      true,
      `Connected to ${url.hostname}:${url.port || 636}. Certificate CN=${secure.peer?.subject || 'unknown'}, issued by ${secure.peer?.issuer || 'unknown'}, valid to ${secure.peer?.validTo || 'unknown'}.`,
    );
    const client = this.directoryClient(l);
    try {
      try {
        await client.bind(l.bindDn, this.secret(p, 'bindPassword'));
      } catch (error) {
        add('bind', false, 'The search account could not bind: ' + error.message);
        return { ok: false, steps };
      }
      add('bind', true, 'The search account bound successfully.');
      let base;
      try {
        base = await client.search(l.baseDn, {
          scope: 'base',
          filter: '(objectClass=*)',
          attributes: ['objectClass'],
          sizeLimit: 1,
          timeLimit: 10,
        });
      } catch (error) {
        add('base', false, 'The search base could not be read: ' + error.message);
        return { ok: false, steps };
      }
      if (
        !add(
          'base',
          base.searchEntries.length > 0,
          base.searchEntries.length
            ? 'The search base is readable.'
            : 'The search base returned no entry. Check that it exists and that the search account can read it.',
        )
      )
        return { ok: false, steps };
      let matches;
      try {
        const username = 'probe-' + token().slice(0, 16);
        matches = await client.search(l.baseDn, {
          scope: 'sub',
          filter: l.userFilter.replaceAll('{username}', () => escapeLdapFilter(username)),
          attributes: [l.idAttribute],
          sizeLimit: 2,
          timeLimit: 10,
        });
      } catch (error) {
        add('filter', false, 'The directory rejected the user filter: ' + error.message);
        return { ok: false, steps };
      }
      add(
        'filter',
        true,
        `The user filter was accepted. An unused name matched ${matches.searchEntries.length} ${matches.searchEntries.length === 1 ? 'entry' : 'entries'}.`,
      );
    } finally {
      await client.unbind().catch(() => {});
    }
    return { ok: true, steps };
  }
  metadata(p, callbackUrl) {
    return this.saml(p, {
      id: 'metadata',
      callbackUrl,
      expires: this.now(),
    }).generateServiceProviderMetadata(null, p.saml.spCertificate || null);
  }
}
