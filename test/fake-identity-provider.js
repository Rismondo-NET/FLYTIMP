// Isolated protocol fixtures. The key pair is generated per test process and
// must never be used by an installation or a real identity provider.
import https from 'node:https';
import tls from 'node:tls';
import { randomUUID, sign, createPublicKey, createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import { BerReader, BerWriter, BindRequest, SearchRequest } from 'ldapts';
import { certificate, privateKey } from './test-certificate.js';

export { certificate, privateKey };
export const trustTestCertificate = () =>
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), certificate]);
export async function listenHttps(handler) {
  const server = https.createServer({ key: privateKey, cert: certificate }, handler);
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    server,
    url: `https://localhost:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  };
}
/**
 * @param {string} url
 * @param {{method?: string, cookie?: string, csrf?: string, headers?: Record<string, string>, body?: object | string}} [options]
 */
export async function httpsRequest(
  url,
  { method = 'GET', body, cookie = '', csrf = '', headers = {} } = {},
) {
  const data =
    body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        ca: certificate,
        servername: new URL(url).hostname,
        headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', ...headers },
      },
      (res) => {
        let raw = '';
        res.on('data', (x) => (raw += x));
        res.on('end', () => {
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            data = raw;
          }
          resolve({ status: res.statusCode, headers: res.headers, data });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const xml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c],
  );
const encoded = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
export async function fakeIdentityProvider() {
  const codes = new Map(),
    fixture = {
      mode: 'valid',
      subject: 'alice-subject',
      groups: ['technicians'],
      name: 'Alice Technician',
      tokenRequests: 0,
    };
  const host = await listenHttps(async (req, res) => {
    const u = new URL(req.url, host.url);
    if (u.pathname === '/issuer/.well-known/openid-configuration')
      return res.end(
        JSON.stringify({
          issuer: host.url + '/issuer',
          authorization_endpoint: host.url + '/authorize',
          token_endpoint: host.url + '/token',
          jwks_uri: host.url + '/jwks',
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
        }),
      );
    if (u.pathname === '/jwks')
      return res.end(
        JSON.stringify({
          keys: [
            {
              ...createPublicKey(privateKey).export({ format: 'jwk' }),
              use: 'sig',
              alg: 'RS256',
              kid: 'test-key',
            },
          ],
        }),
      );
    if (u.pathname === '/authorize') {
      const code = randomUUID();
      codes.set(code, Object.fromEntries(u.searchParams));
      const redirect = new URL(u.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', code);
      redirect.searchParams.set('state', u.searchParams.get('state'));
      res.writeHead(302, { location: redirect.href });
      return res.end();
    }
    if (u.pathname === '/token') {
      fixture.tokenRequests++;
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const data = new URLSearchParams(raw),
        request = codes.get(data.get('code'));
      codes.delete(data.get('code'));
      if (
        !request ||
        data.get('client_secret') !== 'test-client-secret' ||
        data.get('client_id') !== 'test-client' ||
        data.get('redirect_uri') !== request.redirect_uri ||
        createHash('sha256')
          .update(data.get('code_verifier') || '')
          .digest('base64url') !== request.code_challenge
      ) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid_grant' }));
      }
      const now = Math.floor(Date.now() / 1000),
        claims = {
          iss: host.url + '/issuer',
          sub: fixture.subject,
          aud: 'test-client',
          iat: now,
          exp: now + 300,
          nonce: request.nonce,
          name: fixture.name,
          groups: fixture.groups,
        };
      if (fixture.mode === 'wrong-issuer') claims.iss = 'https://wrong.example';
      if (fixture.mode === 'wrong-audience') claims.aud = 'another-client';
      if (fixture.mode === 'wrong-nonce') claims.nonce = 'not-the-request';
      if (fixture.mode === 'expired') claims.exp = now - 500;
      if (fixture.mode === 'group-overage') claims.hasgroups = true;
      const content = encoded({ alg: 'RS256', kid: 'test-key' }) + '.' + encoded(claims);
      let signature = sign('RSA-SHA256', Buffer.from(content), privateKey);
      if (fixture.mode === 'bad-signature') signature[0] ^= 1;
      res.setHeader('content-type', 'application/json');
      return res.end(
        JSON.stringify({
          access_token: 'test-access-token',
          token_type: 'Bearer',
          expires_in: 300,
          id_token: content + '.' + signature.toString('base64url'),
        }),
      );
    }
    res.statusCode = 404;
    res.end('Not found');
  });
  return { ...host, fixture, issuer: host.url + '/issuer' };
}
export function signedSamlResponse(
  authorizeUrl,
  {
    mode = 'valid',
    subject = 'alice-persistent',
    group = 'technicians',
    groupsAttribute = 'groups',
  } = {},
) {
  const url = new URL(authorizeUrl),
    request = inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest'), 'base64')).toString(),
    requestId = request.match(/ID="([^"]+)"/)[1];
  const callback = request.match(/AssertionConsumerServiceURL="([^"]+)"/)[1],
    entityId = request.match(/<saml:Issuer[^>]*>([^<]+)<\/saml:Issuer>/)[1],
    now = new Date(),
    expiry = new Date(now.getTime() + (mode === 'expired' ? -600000 : 300000)).toISOString();
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${now.toISOString()}"><saml:Issuer>${mode === 'wrong-issuer' ? 'https://wrong.example' : 'https://saml.test/idp'}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${xml(subject)}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${requestId}" Recipient="${mode === 'wrong-recipient' ? 'https://wrong.example/callback' : xml(callback)}" NotOnOrAfter="${expiry}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${new Date(now.getTime() - 60000).toISOString()}" NotOnOrAfter="${expiry}"><saml:AudienceRestriction><saml:Audience>${mode === 'wrong-audience' ? 'another-app' : xml(entityId)}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="_test"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="name"><saml:AttributeValue>Alice SAML</saml:AttributeValue></saml:Attribute>${mode === 'group-overage' ? '<saml:Attribute Name="http://schemas.microsoft.com/claims/groups.link"><saml:AttributeValue>https://graph.windows.net/tenant/users/user/getMemberObjects</saml:AttributeValue></saml:Attribute>' : `<saml:Attribute Name="${xml(groupsAttribute)}"><saml:AttributeValue>${xml(group)}</saml:AttributeValue></saml:Attribute>`}</saml:AttributeStatement></saml:Assertion>`;
  const sig = new SignedXml({
    privateKey,
    publicCert: certificate,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/2001/10/xml-exc-c14n#',
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });
  sig.computeSignature(assertion, {
    location: { reference: "//*[local-name(.)='Issuer']", action: 'after' },
  });
  let signed = sig.getSignedXml();
  if (mode === 'tampered') signed = signed.replace('Alice SAML', 'Mallory SAML');
  if (mode === 'unsigned') signed = assertion;
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_${randomUUID()}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${xml(callback)}" InResponseTo="${requestId}"><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signed}</samlp:Response>`;
  return {
    callback,
    body: new URLSearchParams({
      SAMLResponse: Buffer.from(response).toString('base64'),
      RelayState: url.searchParams.get('RelayState'),
    }).toString(),
  };
}
export async function fakeLdapDirectory() {
  const fixture = { mode: 'valid', requests: [], searchFilter: '' },
    sockets = new Set();
  const server = tls.createServer({ key: privateKey, cert: certificate }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    const send = (id, operation, fill) => {
      const w = new BerWriter();
      w.startSequence();
      w.writeInt(id);
      w.startSequence(operation);
      fill(w);
      w.endSequence();
      w.endSequence();
      socket.write(w.buffer);
    };
    const status = (id, op, code) =>
      send(id, op, (w) => {
        w.writeEnumeration(code);
        w.writeString('');
        w.writeString('');
      });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length) {
        const reader = new BerReader(buffer);
        if (reader.readSequence() === null || reader.remain < reader.length) return;
        const length = reader.offset + reader.length;
        buffer = buffer.subarray(length);
        const id = reader.readInt(),
          operation = reader.readSequence();
        if (operation === 0x60) {
          const request = new BindRequest({ messageId: id });
          request.parseMessage(reader);
          fixture.requests.push({ operation: 'bind', dn: request.dn });
          status(
            id,
            0x61,
            (request.dn === 'cn=search' && request.password === 'search-password') ||
              (request.dn === 'cn=alice,dc=test' && request.password === 'alice-password')
              ? 0
              : 49,
          );
        } else if (operation === 0x63) {
          const request = new SearchRequest(
            /** @type {import('ldapts').SearchRequestMessageOptions} */ ({ messageId: id }),
          );
          request.parseMessage(reader);
          fixture.searchFilter = request.filter.toString();
          fixture.requests.push({ operation: 'search' });
          if (fixture.mode !== 'empty')
            for (let i = 0; i < (fixture.mode === 'duplicate' ? 2 : 1); i++)
              send(id, 0x64, (w) => {
                w.writeString('cn=alice,dc=test');
                w.startSequence();
                const attrs = {
                  objectGUID: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
                  displayName: 'Alice Directory',
                  memberOf: 'CN=Technicians,DC=test',
                  userAccountControl: fixture.mode === 'disabled' ? '514' : '512',
                };
                if (fixture.mode === 'missing-id') delete attrs.objectGUID;
                for (const [name, value] of Object.entries(attrs)) {
                  w.startSequence();
                  w.writeString(name);
                  w.startSequence(0x31);
                  if (Buffer.isBuffer(value)) w.writeBuffer(value, 0x04);
                  else w.writeString(value);
                  w.endSequence();
                  w.endSequence();
                }
                w.endSequence();
              });
          status(id, 0x65, 0);
        } else if (operation === 0x42) socket.end();
      }
    });
  });
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    fixture,
    url: `ldaps://localhost:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    close: () =>
      new Promise((r) => {
        for (const socket of sockets) socket.destroy();
        server.close(r);
      }),
  };
}
