import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sourceFailureCatalogue,
  sourceFailureCatalogueSchema,
  classifySourceFailure,
  SourceFailureError,
  tlsTrustSourceCodes,
} from '../server/source-failures.js';
import { deterministicSourceCodes } from '../server/source-issues.js';

function assertConformance(catalogue) {
  for (const entry of catalogue.entries) {
    const { error, context, expected } = entry.fixture;
    const result = classifySourceFailure(error, context, catalogue);
    assert.equal(result.entryId, entry.id, `${entry.id}: matched entry`);
    for (const [key, value] of Object.entries(expected))
      assert.deepEqual(result[key], value, `${entry.id}: ${key}`);
    assert.equal(typeof result.summary, 'string');
    assert.ok(result.summary.length > 0);
  }
}

test('every source-failure catalogue entry conforms to its own independent fixture', () => {
  assertConformance(sourceFailureCatalogue);
  assert.equal(
    tlsTrustSourceCodes.size,
    29,
    '27 X509 certificate codes, hostname error and bridge fact',
  );
  assert.equal(tlsTrustSourceCodes.has('OUT_OF_MEM'), false);
  const verifierExhaustion = sourceFailureCatalogue.entries.find((e) => e.id === 'out-of-mem');
  assert.equal(verifierExhaustion.class, 'transient');
  assert.equal(verifierExhaustion.retryable, true);
  assert.equal(verifierExhaustion.upstreamCode, undefined);
  assert.deepEqual(verifierExhaustion.fixture.expected, {
    class: 'transient',
    code: 'OUT_OF_MEM',
    retryable: true,
  });
  assert.deepEqual([...deterministicSourceCodes].sort(), [
    'INSTALL_CONTEXT_CONTRADICTION',
    'NO_COMPATIBLE_VARIANT',
    'PACKAGE_FORMAT_CHANGED',
  ]);
});

test('F7 fixture conformance rejects a deliberately shadowed catalogue entry', () => {
  assertConformance(sourceFailureCatalogue);
  const catalogue = structuredClone(sourceFailureCatalogue);
  const entry = catalogue.entries.find((e) => e.id === 'http-outage');
  catalogue.entries.unshift({
    ...structuredClone(entry),
    id: 'shadow',
    match: { minHttpStatus: 500, maxHttpStatus: 598 },
  });
  assert.throws(() => assertConformance(catalogue), /matched entry/);
});

test('catalogue validation rejects unknown fields, duplicates and missing fixtures', () => {
  const clone = () => structuredClone(sourceFailureCatalogue);
  for (const mutate of [
    (v) => (v.extra = true),
    (v) => (v.entries[0].extra = true),
    (v) => v.entries.push(v.entries[0]),
    (v) => delete v.entries[0].fixture,
    (v) => (v.entries[0].class = 'temporary'),
    (v) => (v.entries[0].fixture.error.extra = true),
    (v) => (v.entries[0].match = {}),
  ]) {
    const value = clone();
    mutate(value);
    assert.equal(sourceFailureCatalogueSchema.safeParse(value).success, false);
  }
});

test('neutral transport causes classify identically regardless of localized messages', () => {
  for (const code of ['ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']) {
    const e = new Error('Verbindung geschlossen', {
      cause: Object.assign(new Error('閉じられた'), { code }),
    });
    assert.equal(classifySourceFailure(e).class, 'transient');
  }
  assert.equal(classifySourceFailure(new Error('connection closed')).class, 'unclassified');
});

test('403 requires rate evidence; 503 with Retry-After differs from an outage', () => {
  for (const [error, expected] of [
    [{ code: 'UPSTREAM_HTTP', httpStatus: 403 }, 'configuration'],
    [
      { code: 'UPSTREAM_HTTP', httpStatus: 403, headers: { 'x-ratelimit-remaining': '0' } },
      'rate-limited',
    ],
    [{ code: 'UPSTREAM_HTTP', httpStatus: 403, retryAfterSeconds: 0 }, 'rate-limited'],
    [{ code: 'UPSTREAM_HTTP', httpStatus: 503 }, 'transient'],
    [
      { code: 'UPSTREAM_HTTP', httpStatus: 503, headers: { 'x-ratelimit-remaining': '0' } },
      'transient',
    ],
    [{ code: 'UPSTREAM_HTTP', httpStatus: 503, retryAfterMs: 2000 }, 'rate-limited'],
  ])
    assert.equal(classifySourceFailure(error).class, expected);
});

test('candidate evidence distinguishes empty upstream content from a review decision', () => {
  assert.equal(
    classifySourceFailure({ code: 'NO_COMPATIBLE_VARIANT', sourceEvidence: { variants: [] } })
      .class,
    'upstream-content',
  );
  assert.equal(
    classifySourceFailure({ code: 'NO_COMPATIBLE_VARIANT', sourceEvidence: { variants: [{}] } })
      .class,
    'decision',
  );
  assert.equal(classifySourceFailure({ code: 'NO_COMPATIBLE_VARIANT' }).class, 'unclassified');
});

test('reclassifying a live typed error object keeps its candidate count (stored-job paths are covered in discovery-candidate-count)', () => {
  const empty = new SourceFailureError('none', {
      code: 'NO_COMPATIBLE_VARIANT',
      candidateCount: 0,
    }),
    rejected = new SourceFailureError('filtered', {
      code: 'NO_COMPATIBLE_VARIANT',
      candidateCount: 4,
    });
  assert.equal(classifySourceFailure(empty, { source: 'evergreen' }).entryId, 'empty-candidates');
  assert.equal(classifySourceFailure(empty, { source: 'evergreen' }).retryable, true);
  assert.equal(
    classifySourceFailure(rejected, { source: 'evergreen' }).entryId,
    'rejected-candidates',
  );
  assert.equal(classifySourceFailure(rejected, { source: 'evergreen' }).retryable, false);
  assert.equal(
    classifySourceFailure({ code: 'NO_COMPATIBLE_VARIANT', candidateCount: -1 }).class,
    'unclassified',
  );
});

test('typed failures preserve messages and facts without importing arbitrary error fields', () => {
  const e = new SourceFailureError('compatible text', {
    code: 'UPSTREAM_HTTP',
    httpStatus: 429,
    retryAfterSeconds: 2,
    upstreamHost: 'metadata.test',
    secret: 'never copy',
  });
  assert.ok(e instanceof Error);
  assert.equal(e.message, 'compatible text');
  assert.equal(e.class, 'rate-limited');
  assert.equal(e.retryAfterMs, 2000);
  assert.equal(e.host, 'metadata.test');
  assert.equal(e.secret, undefined);
});
