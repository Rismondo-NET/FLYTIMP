import { readFileSync } from 'node:fs';
import { z } from 'zod';

const className = z.enum([
  'transient',
  'rate-limited',
  'upstream-content',
  'decision',
  'configuration',
  'unclassified',
]);
const code = z.string().regex(/^[A-Z0-9_]{1,80}$/);
const status = z.number().int().min(100).max(599);
const duration = z.number().finite().nonnegative();
const contextSchema = z
  .object({
    source: z.string().optional(),
    operation: z.string().optional(),
    candidateCount: z.number().int().nonnegative().optional(),
  })
  .strict();
const fixtureError = z
  .object({
    code: code.optional(),
    name: z.string().optional(),
    message: z.string().optional(),
    status: status.optional(),
    httpStatus: status.optional(),
    retryAfterMs: duration.optional(),
    retryAfterSeconds: duration.optional(),
    host: z.string().optional(),
    upstreamHost: z.string().optional(),
    headers: z.record(z.string()).optional(),
    sourceEvidence: z
      .object({ variants: z.array(z.record(z.unknown())) })
      .strict()
      .optional(),
    cause: z.object({ code: code.optional(), name: z.string().optional() }).strict().optional(),
  })
  .strict();
const meaning = z.object({ title: z.string().min(1), meaning: z.string().min(1) }).strict();
export const sourceFailureCatalogueSchema = z
  .object({
    schemaVersion: z.literal(1),
    classes: z
      .object({
        transient: meaning,
        'rate-limited': meaning,
        'upstream-content': meaning,
        decision: meaning,
        configuration: meaning,
        unclassified: meaning,
      })
      .strict(),
    entries: z
      .array(
        z
          .object({
            id: z.string().min(1),
            match: z
              .object({
                codes: z.array(code).nonempty().optional(),
                httpStatuses: z.array(status).nonempty().optional(),
                minHttpStatus: status.optional(),
                maxHttpStatus: status.optional(),
                rateLimitEvidence: z.boolean().optional(),
                retryAfterEvidence: z.boolean().optional(),
                operation: z.string().min(1).optional(),
                source: z.string().min(1).optional(),
                candidateCount: z.enum(['zero', 'positive']).optional(),
              })
              .strict()
              .refine(
                (m) => !!(m.codes || m.httpStatuses || m.minHttpStatus),
                'Entry needs a match',
              ),
            class: className,
            retryable: z.boolean(),
            upstreamCode: z.literal('UPSTREAM_TLS_TRUST').optional(),
            deterministic: z.boolean().optional(),
            summary: z.string().min(1),
            fixture: z
              .object({
                error: fixtureError,
                context: contextSchema,
                expected: z
                  .object({
                    class: className,
                    code,
                    retryable: z.boolean(),
                    httpStatus: status.optional(),
                    retryAfterMs: duration.optional(),
                    host: z.string().optional(),
                  })
                  .strict(),
              })
              .strict(),
          })
          .strict(),
      )
      .nonempty(),
  })
  .strict()
  .superRefine((catalogue, ctx) => {
    const ids = new Set(),
      matches = new Set();
    for (const entry of catalogue.entries) {
      if (ids.has(entry.id)) ctx.addIssue({ code: 'custom', message: 'Duplicate entry id' });
      ids.add(entry.id);
      const key = JSON.stringify(entry.match);
      if (matches.has(key)) ctx.addIssue({ code: 'custom', message: 'Duplicate match' });
      matches.add(key);
      for (const list of [entry.match.codes, entry.match.httpStatuses])
        if (list && new Set(/** @type {(string | number)[]} */ (list)).size !== list.length)
          ctx.addIssue({ code: 'custom', message: 'Duplicate match within entry' });
      if (
        (entry.match.minHttpStatus === undefined) !== (entry.match.maxHttpStatus === undefined) ||
        entry.match.minHttpStatus > entry.match.maxHttpStatus
      )
        ctx.addIssue({ code: 'custom', message: 'Invalid HTTP range' });
      if (entry.deterministic && !entry.match.codes)
        ctx.addIssue({ code: 'custom', message: 'Deterministic entries need codes' });
      if (
        entry.upstreamCode &&
        (!entry.match.codes || entry.class !== 'configuration' || entry.retryable)
      )
        ctx.addIssue({
          code: 'custom',
          message: 'TLS trust entries need nonretryable configuration codes',
        });
      if (
        entry.fixture.expected.class !== entry.class ||
        entry.fixture.expected.retryable !== entry.retryable
      )
        ctx.addIssue({ code: 'custom', message: 'Fixture must assert its entry classification' });
    }
  });
export const sourceFailureCatalogue = sourceFailureCatalogueSchema.parse(
  JSON.parse(
    readFileSync(new URL('../catalog/source-failure-classes.json', import.meta.url), 'utf8'),
  ),
);

/** Existing issue ownership only; adding a class does not opt it into the S1 lifecycle. */
export const deterministicSourceCodes = new Set(
  sourceFailureCatalogue.entries.filter((e) => e.deterministic).flatMap((e) => e.match.codes),
);

/** Verified certificate codes that the metadata client normalizes to one trust failure. */
export const tlsTrustSourceCodes = new Set(
  sourceFailureCatalogue.entries
    .filter((e) => e.upstreamCode === 'UPSTREAM_TLS_TRUST')
    .flatMap((e) => e.match.codes),
);

const validCode = (value) => typeof value === 'string' && /^[A-Z0-9_]{1,80}$/.test(value);
const validDuration = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function header(headers, name) {
  if (typeof headers?.get === 'function') return headers.get(name);
  const key = Object.keys(headers || {}).find((key) => key.toLowerCase() === name);
  return key === undefined ? null : headers[key];
}

/**
 * Classify structured facts, including nested transport causes, never message language.
 * Precedence: specific typed code > generic outer wrapper > uncatalogued fallback.
 * Within the same specificity, the outermost code wins. Messages never infer a class.
 * entryId identifies the matched rule; absent for uncatalogued typed codes.
 * context.operation='manifest' distinguishes an indexed manifest 404 from a repository 404.
 * NO_COMPATIBLE_VARIANT needs context.candidateCount or sourceEvidence.variants.
 * Unknown codes retain their code; missing codes become SOURCE_UNCLASSIFIED.
 */
export function classifySourceFailure(error, context = {}, catalogue = sourceFailureCatalogue) {
  if (
    ['UPSTREAM_ON_HOLD', 'UPSTREAM_CIRCUIT_OPEN'].includes(error?.code) &&
    validCode(error.heldBy?.code)
  ) {
    const cause = classifySourceFailure(
      {
        code: error.heldBy.code,
        httpStatus: error.heldBy.httpStatus,
        ...(error.code === 'UPSTREAM_ON_HOLD' ? { retryAfterMs: error.retryAfterMs } : {}),
        host: error.host,
      },
      context,
      catalogue,
    );
    const { httpStatus: _upstreamStatus, ...facts } = cause;
    return {
      ...facts,
      code: error.code,
      ...(validDuration(error.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }
  const chain = [],
    seen = new Set();
  for (
    let e = error;
    e && typeof e === 'object' && !seen.has(e) && chain.length < 16;
    e = e.cause
  ) {
    seen.add(e);
    chain.push(e);
  }
  const first = (field, valid) => chain.map((e) => e[field]).find(valid);
  const codes = chain.map((e) => e.code).filter(validCode);
  if (chain.some((e) => ['TimeoutError', 'AbortError'].includes(e.name)))
    codes.push('UPSTREAM_TIMEOUT');
  if (!codes.length) codes.push('SOURCE_UNCLASSIFIED');
  const wrappers = new Set(['UPSTREAM_HTTP', 'UPSTREAM_NETWORK', 'UPSTREAM_TIMEOUT']);
  const orderedCodes = [
    ...codes.filter((c) => !wrappers.has(c)),
    ...codes.filter((c) => wrappers.has(c)),
  ];
  const failureCode = orderedCodes[0];
  // Graph diagnostics are not evidence of an upstream source/download failure.
  const httpStatus = codes.includes('GRAPH_NON_JSON')
    ? undefined
    : (first('httpStatus', (v) => Number.isInteger(v) && v >= 100 && v <= 599) ??
      (codes.includes('UPSTREAM_HTTP')
        ? first('status', (v) => Number.isInteger(v) && v >= 400 && v <= 599)
        : undefined));
  const retryAfterMs =
    first('retryAfterMs', validDuration) ??
    (validDuration(first('retryAfterSeconds', validDuration))
      ? first('retryAfterSeconds', validDuration) * 1000
      : undefined);
  const host =
    first('host', (v) => typeof v === 'string' && v.length > 0) ??
    first('upstreamHost', (v) => typeof v === 'string' && v.length > 0);
  const retryAfterEvidence =
    retryAfterMs !== undefined ||
    chain.some((e) => e.retryAfterEvidence === true || header(e.headers, 'retry-after') !== null);
  const rateLimitEvidence =
    retryAfterEvidence ||
    chain.some(
      (e) => e.rateLimitEvidence === true || header(e.headers, 'x-ratelimit-remaining') === '0',
    );
  const candidateCount =
    context.candidateCount ??
    first('candidateCount', (v) => Number.isInteger(v) && v >= 0) ??
    chain.find((e) => Array.isArray(e.sourceEvidence?.variants))?.sourceEvidence.variants.length;
  const operation =
    context.operation ||
    (['winget', 'vendor'].includes(context.source)
      ? 'manifest'
      : context.source === 'github'
        ? 'repository'
        : undefined);
  const matches = (m) =>
    (!m.httpStatuses || m.httpStatuses.includes(httpStatus)) &&
    (m.minHttpStatus === undefined ||
      (httpStatus >= m.minHttpStatus && httpStatus <= m.maxHttpStatus)) &&
    (m.rateLimitEvidence === undefined || m.rateLimitEvidence === rateLimitEvidence) &&
    (m.retryAfterEvidence === undefined || m.retryAfterEvidence === retryAfterEvidence) &&
    (!m.operation || m.operation === operation) &&
    (!m.source || m.source === context.source) &&
    (!m.candidateCount ||
      (m.candidateCount === 'zero' ? candidateCount === 0 : candidateCount > 0));
  // Select specific code rules before status-only catch-alls, independent of table order.
  let entry;
  for (const c of orderedCodes) {
    entry = catalogue.entries.find(({ match: m }) => m.codes?.includes(c) && matches(m));
    if (entry) break;
  }
  entry ||= catalogue.entries.find(({ match: m }) => !m.codes && matches(m));
  return {
    class: entry?.class || 'unclassified',
    code: failureCode,
    retryable: entry?.retryable || false,
    ...(entry ? { entryId: entry.id } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(host ? { host } : {}),
    summary: entry?.summary || catalogue.classes.unclassified.meaning,
  };
}

/** A typed source failure preserving caller wording and only explicit structured facts. */
export class SourceFailureError extends Error {
  constructor(message, facts = {}, context = {}) {
    super(message, facts.cause ? { cause: facts.cause } : undefined);
    this.name = 'SourceFailureError';
    Object.assign(this, classifySourceFailure(facts, context));
    if (Number.isInteger(facts.status)) this.status = facts.status;
    if (typeof facts.upstreamHost === 'string') this.upstreamHost = facts.upstreamHost;
    if (validDuration(facts.retryAfterSeconds)) this.retryAfterSeconds = facts.retryAfterSeconds;
    if (Number.isInteger(facts.candidateCount) && facts.candidateCount >= 0)
      this.candidateCount = facts.candidateCount;
    if (facts.sourceEvidence) this.sourceEvidence = facts.sourceEvidence;
    if (facts.details) this.details = facts.details;
    if (facts.heldBy && validCode(facts.heldBy.code) && Number.isFinite(facts.heldBy.until))
      this.heldBy = {
        code: facts.heldBy.code,
        ...(Number.isInteger(facts.heldBy.httpStatus)
          ? { httpStatus: facts.heldBy.httpStatus }
          : {}),
        until: facts.heldBy.until,
      };
  }
}
