import test from 'node:test';
import assert from 'node:assert/strict';
import { classifySourceFailure, tlsTrustSourceCodes } from '../server/source-failures.js';
import { UpstreamClient } from '../server/upstream.js';
import { upstreamFixture } from './upstream-fixture.js';

const certificateCodes = [
  'ERR_TLS_CERT_ALTNAME_INVALID',
  // Node 24's 27 certificate-related X509 codes; OUT_OF_MEM is a resource failure.
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_CRL',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CRL_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
];
test('TLS normalization covers exactly the certificate codes and bridge trust fact', () => {
  assert.deepEqual(
    [...tlsTrustSourceCodes].sort(),
    [...certificateCodes, 'UPSTREAM_TLS_TRUST'].sort(),
  );
});

for (const wrapped of [false, true])
  test(`OUT_OF_MEM ${wrapped ? 'wrapped' : 'unwrapped'} is transient verifier exhaustion`, () => {
    const cause = Object.assign(new Error('localized resource failure'), { code: 'OUT_OF_MEM' });
    const error = wrapped
      ? Object.assign(new Error('generic', { cause }), { code: 'UPSTREAM_NETWORK' })
      : cause;
    const result = classifySourceFailure(error);
    assert.equal(result.entryId, 'out-of-mem');
    assert.equal(result.code, 'OUT_OF_MEM');
    assert.equal(result.class, 'transient');
    assert.equal(result.retryable, true);
    assert.equal(tlsTrustSourceCodes.has(result.code), false);
    assert.doesNotMatch(result.summary, /certificate|trust/i);
  });

for (const origin of ['fetch', 'body'])
  test(`caught OUT_OF_MEM from ${origin} receives transient retries without becoming a trust failure`, async () => {
    const cause = new TypeError('fetch failed', {
      cause: Object.assign(new Error('localized resource failure'), { code: 'OUT_OF_MEM' }),
    });
    const f = upstreamFixture(
        Array.from({ length: 3 }, () =>
          origin === 'fetch'
            ? cause
            : new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(cause);
                  },
                }),
              ),
        ),
      ),
      c = new UpstreamClient(f);
    await assert.rejects(c.read('https://metadata.test/'), (e) => {
      assert.equal(e.code, 'OUT_OF_MEM');
      assert.equal(e.class, 'transient');
      assert.equal(e.retryable, true);
      assert.notEqual(e.code, 'UPSTREAM_TLS_TRUST');
      return true;
    });
    assert.equal(f.starts.length, 3);
    assert.equal(c.holdUntil('https://metadata.test/'), null);
  });

for (const code of certificateCodes) {
  for (const wrapped of [false, true])
    test(`F2 ${code} ${wrapped ? 'wrapped' : 'unwrapped'} is a certificate configuration failure`, () => {
      const cause = Object.assign(new Error('localized'), { code });
      const error = wrapped
        ? Object.assign(new Error('generic', { cause }), { code: 'UPSTREAM_NETWORK' })
        : cause;
      const result = classifySourceFailure(error);
      assert.equal(result.class, 'configuration');
      assert.equal(result.code, code);
      assert.equal(result.retryable, false);
      assert.match(result.summary, /certificate/i);
      assert.doesNotMatch(result.summary, /proxy|FLYTIMP.*knows/i);
    });

  test(`F2 caught ${code} is stable TLS trust failure with one attempt and no circuit contribution`, async () => {
    const cause = new TypeError('fetch failed', {
      cause: new Error('nested', { cause: Object.assign(new Error('localized'), { code }) }),
    });
    const f = upstreamFixture(Array.from({ length: 6 }, () => cause)),
      c = new UpstreamClient(f);
    for (let i = 0; i < 6; i++)
      await assert.rejects(c.read('https://metadata.test/'), (e) => {
        assert.equal(e.code, 'UPSTREAM_TLS_TRUST');
        assert.equal(e.class, 'configuration');
        assert.equal(e.retryable, false);
        assert.match(e.message, /certificate/i);
        return true;
      });
    assert.equal(f.starts.length, 6);
    assert.equal(c.holdUntil('https://metadata.test/'), null);
  });
}

test('F2 specific cause wins over a generic wrapper; ordinary resets and timeouts stay transient', () => {
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT']) {
    const result = classifySourceFailure({ code: 'UPSTREAM_NETWORK', cause: { code } });
    assert.equal(result.class, 'transient');
    assert.equal(result.code, code);
    assert.equal(result.retryable, true);
  }
});

test('F6 repository 404 needs explicit GitHub source context', () => {
  const error = { code: 'UPSTREAM_HTTP', httpStatus: 404 };
  for (const context of [{}, { source: 'evergreen' }, { operation: 'repository' }])
    assert.equal(classifySourceFailure(error, context).class, 'unclassified');
  assert.equal(classifySourceFailure(error, { source: 'github' }).class, 'configuration');
  assert.equal(classifySourceFailure(error, { source: 'winget' }).class, 'upstream-content');
});

test('F7 the unclassified fixture reaches its entry and unknown typed codes remain honest', () => {
  assert.equal(classifySourceFailure(new Error('unbekannte Ursache')).entryId, 'unclassified');
  const unknown = classifySourceFailure({ code: 'UNCATALOGUED_CODE', message: 'timeout' });
  assert.equal(unknown.class, 'unclassified');
  assert.equal(unknown.code, 'UNCATALOGUED_CODE');
  assert.equal(unknown.entryId, undefined);
});
