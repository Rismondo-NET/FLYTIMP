import { systemNow } from './clock.js';
import { requestIdentity } from './upstream-request-identity.js';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  SourceFailureError,
  classifySourceFailure,
  tlsTrustSourceCodes,
} from './source-failures.js';

const spacingMs = 2000,
  maxHoldMs = 6 * 60 * 60000;

/** Typed metadata-read failure. httpStatus is upstream HTTP; status may be mapped by a caller. */
export class UpstreamError extends SourceFailureError {
  constructor(message, facts = {}, context = {}) {
    super(message, facts, context);
    this.name = 'UpstreamError';
    if (facts.rateLimitEvidence) this.rateLimitEvidence = true;
    if (facts.retryAfterEvidence) this.retryAfterEvidence = true;
    if (facts.credentialSpecific) this.credentialSpecific = true;
    if (facts.upstreamHeld) this.upstreamHeld = true;
    if (facts.requestSent === false) this.requestSent = false;
  }
}

/** Retry-After lower bound; downloads may opt out of the metadata hold cap. */
export function parseRetryAfter(headers, now, includeReset = true, maximumMs = maxHoldMs) {
  const value = headers.get('retry-after'),
    reset = headers.get('x-ratelimit-reset');
  const delays = [];
  if (value !== null) {
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) delays.push(Number(text) * 1000);
    else if (
      /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(
        text,
      )
    ) {
      const date = Date.parse(text.endsWith(' GMT') ? text : text + ' GMT');
      if (Number.isFinite(date)) delays.push(Math.max(0, date - now));
    }
  }
  if (
    includeReset &&
    String(headers.get('x-ratelimit-remaining')) === '0' &&
    reset !== null &&
    /^\d+(?:\.\d+)?$/.test(reset.trim())
  )
    delays.push(Math.max(0, Number(reset) * 1000 - now));
  const valid = delays.filter(Number.isFinite);
  return valid.length ? Math.min(maximumMs, Math.max(...valid)) : undefined;
}

const originKey = (hostOrOrigin) =>
  new URL(String(hostOrOrigin).includes('://') ? hostOrOrigin : `https://${hostOrOrigin}`).origin;

/**
 * @typedef {Object} HoldMetadata
 * @property {string} [scope]
 * @property {string} [code]
 * @property {number} [httpStatus]
 */

/**
 * Shared safe metadata reads. read(url, {headers, representation, credentialIdentity,
 * redirect, maxBytes, timeoutMs, context}) returns frozen {status, headers, body}.
 * body is UTF-8 text, buffered while the origin lock is held. No completed-response cache.
 * Credentials (including token changes), representation and request policy scope coalescing.
 * Defaults: 30 s per attempt, 2 MB, redirects rejected. GitHub uses manual redirects.
 * Inject fetch/now/sleep/random for deterministic tests. State is local to this instance.
 */
export class UpstreamClient {
  constructor(options = {}) {
    this.fetch = options.fetch || ((url, init) => globalThis.fetch(url, init));
    this.now = options.now || systemNow;
    this.sleep = options.sleep || sleep;
    this.random = options.random || Math.random;
    this.origins = new Map();
    this.inflight = new Map();
  }
  state(origin) {
    const key = originKey(origin);
    if (!this.origins.has(key))
      this.origins.set(key, {
        tail: Promise.resolve(),
        lastStart: -Infinity,
        holds: new Map(),
        circuitCause: null,
        failures: 0,
        open: 0,
        openings: 0,
        probing: false,
      });
    return this.origins.get(key);
  }
  pruneHolds() {
    const now = this.now();
    for (const state of this.origins.values())
      for (const [scope, hold] of state.holds) if (hold.until <= now) state.holds.delete(scope);
  }
  activeHold(state, scope) {
    this.pruneHolds();
    const global = state?.holds.get('*'),
      scoped = state?.holds.get(scope);
    return (global?.until || 0) >= (scoped?.until || 0) ? global : scoped;
  }
  /**
   * Active quota-hold or circuit epoch deadline, else null. Accepts a bare HTTPS host, URL or origin.
   * To find a credential hold, pass the read's credentialIdentity and credential headers
   * (Authorization, Proxy-Authorization, Cookie, X-Api-Key, Api-Key). Representation headers
   * are ignored. Without credential headers, finds anonymous and origin-wide holds only.
   * @param {string} originOrUrl
   * @param {{credentialIdentity?: string, headers?: HeadersInit}} [options]
   */
  holdUntil(originOrUrl, options = {}) {
    const state = this.origins.get(originKey(originOrUrl));
    const until = Math.max(
      this.activeHold(state, requestIdentity(options).quotaScope)?.until || 0,
      state?.open || 0,
    );
    return until > this.now() ? until : null;
  }
  /**
   * Record an origin-wide reported host limit; accepts bare HTTPS hosts. S2 owns bridge wiring.
   * @param {string} origin
   * @param {number} retryAfterMs
   * @param {HoldMetadata} [metadata]
   */
  hold(origin, retryAfterMs, { scope = '*', code = 'UPSTREAM_HOLD', httpStatus } = {}) {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) return;
    const state = this.state(origin);
    this.pruneHolds();
    const until = this.now() + Math.min(maxHoldMs, retryAfterMs);
    if (until > this.now() && until >= (state.holds.get(scope)?.until || 0))
      state.holds.set(scope, { code, ...(httpStatus !== undefined ? { httpStatus } : {}), until });
  }
  deferred(origin, state, scope, checkCircuit = true) {
    const host = new URL(origin).hostname;
    const hold = this.activeHold(state, scope);
    if (hold)
      return new UpstreamError(
        `Requests to ${host} are paused until ${new Date(hold.until).toISOString()} after a ${hold.httpStatus ? `source HTTP ${hold.httpStatus} failure` : 'reported source limit'}; no request was sent`,
        {
          code: 'UPSTREAM_ON_HOLD',
          host,
          retryAfterMs: hold.until - this.now(),
          heldBy: { ...hold },
          upstreamHeld: true,
          requestSent: false,
        },
      );
    if (checkCircuit && (state.open > this.now() || state.probing)) {
      const until = Math.max(this.now() + spacingMs, state.open);
      return new UpstreamError(
        `Requests to ${host} are paused until ${new Date(until).toISOString()} after a source transport or outage failure; no request was sent`,
        {
          code: 'UPSTREAM_CIRCUIT_OPEN',
          host,
          retryAfterMs: until - this.now(),
          heldBy: { ...(state.circuitCause || { code: 'UPSTREAM_NETWORK' }), until },
          upstreamHeld: true,
          requestSent: false,
        },
      );
    }
    return null;
  }
  async read(url, options = {}) {
    const origin = new URL(url).origin,
      state = this.state(origin),
      identity = requestIdentity(options);
    const deferred = this.deferred(origin, state, identity.quotaScope);
    if (deferred) throw deferred;
    const key = JSON.stringify([
      String(url),
      options.representation || 'text',
      identity.identity,
      options.redirect || 'error',
      options.maxBytes || 2097152,
      options.timeoutMs || 30000,
      options.context || {},
    ]);
    if (this.inflight.has(key)) return this.inflight.get(key);
    const pending = state.tail.then(() => this.perform(url, state, options, identity));
    state.tail = pending.then(
      () => undefined,
      () => undefined,
    );
    this.inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.inflight.get(key) === pending) this.inflight.delete(key);
    }
  }
  openCircuit(state) {
    state.open = this.now() + Math.min(60 * 60000, 5 * 60000 * 2 ** Math.min(state.openings, 4));
    state.openings++;
  }
  async perform(url, state, options, identity) {
    const origin = new URL(url).origin,
      host = new URL(url).hostname;
    const deferred = this.deferred(origin, state, identity.quotaScope);
    if (deferred) throw deferred;
    const probe = state.open > 0;
    if (probe) state.probing = true;
    try {
      for (let attempt = 0; ; attempt++) {
        const wait = Math.max(0, state.lastStart + spacingMs - this.now());
        if (wait) await this.sleep(wait);
        // A reported hold may have arrived while this request was queued or sleeping.
        const paused = this.deferred(origin, state, identity.quotaScope, !probe);
        if (paused) throw paused;
        state.lastStart = this.now();
        try {
          const result = await this.attempt(url, options);
          state.failures = 0;
          state.open = 0;
          state.openings = 0;
          state.circuitCause = null;
          return result;
        } catch (error) {
          const outage = error.class === 'transient' && error.code !== 'UPSTREAM_CIRCUIT_OPEN';
          if (outage) {
            state.failures++;
            state.circuitCause = {
              code: error.code,
              ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
            };
            if (probe || state.failures >= 5) this.openCircuit(state);
          } else {
            state.failures = 0;
            state.open = 0;
            state.openings = 0;
          }
          if (error.class === 'rate-limited' || error.retryAfterMs !== undefined) {
            // Without a usable date, use a short paced hold, still allowing bounded retries.
            this.hold(origin, error.retryAfterMs ?? spacingMs, {
              scope: identity.credentialed || error.credentialSpecific ? identity.quotaScope : '*',
              code: error.code,
              httpStatus: error.httpStatus,
            });
            error.upstreamHeld = true;
          }
          const retryable = outage || error.class === 'rate-limited';
          const lowerBound = Math.max(
            0,
            (this.activeHold(state, identity.quotaScope)?.until || 0) - this.now(),
            error.retryAfterMs || 0,
          );
          if (!retryable || probe || state.open > this.now() || attempt >= 2 || lowerBound > 10000)
            throw error;
          const jitter = Math.floor(
            Math.max(0, Math.min(1, this.random())) * Math.min(10000, 1000 * 2 ** attempt),
          );
          await this.sleep(Math.max(lowerBound, jitter));
        }
      }
    } finally {
      state.probing = false;
    }
  }
  async attempt(url, options) {
    const host = new URL(url).hostname,
      context = options.context || {};
    const fail = (message, facts) => new UpstreamError(message, { host, ...facts }, context);
    let response, reader;
    try {
      response = await this.fetch(url, {
        headers: options.headers || {},
        // Inspect redirects ourselves: this preserves rejection without parsing fetch wording.
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs || 30000),
      });
      if (response.status >= 300 && response.status < 400)
        throw fail('Upstream redirected the metadata request', {
          code: 'UPSTREAM_REDIRECT',
          httpStatus: response.status,
        });
      if (!response.ok) {
        const retryAfterEvidence = response.headers.get('retry-after') !== null;
        const rateLimitEvidence =
          retryAfterEvidence || response.headers.get('x-ratelimit-remaining') === '0';
        throw fail(`Upstream returned HTTP ${response.status}`, {
          code: 'UPSTREAM_HTTP',
          httpStatus: response.status,
          retryAfterMs:
            response.status === 403 && !rateLimitEvidence
              ? undefined
              : parseRetryAfter(
                  response.headers,
                  this.now(),
                  response.status === 429 ||
                    (response.status === 403 && rateLimitEvidence) ||
                    (response.status === 503 && retryAfterEvidence),
                ),
          rateLimitEvidence,
          retryAfterEvidence,
          credentialSpecific: [...response.headers.keys()].some((name) =>
            name.startsWith('x-ratelimit-'),
          ),
        });
      }
      const limit = options.maxBytes || 2097152;
      if (Number(response.headers.get('content-length')) > limit)
        throw fail('Upstream metadata exceeds the supported response size', {
          code: 'UPSTREAM_TOO_LARGE',
          httpStatus: response.status,
        });
      const chunks = [];
      let size = 0;
      reader = response.body?.getReader();
      if (reader)
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > limit)
            throw fail('Upstream metadata exceeds the supported response size', {
              code: 'UPSTREAM_TOO_LARGE',
              httpStatus: response.status,
            });
          chunks.push(value);
        }
      return Object.freeze({
        status: response.status,
        headers: Object.freeze(Object.fromEntries(response.headers)),
        body: Buffer.concat(chunks).toString('utf8'),
      });
    } catch (cause) {
      if (reader) await reader.cancel().catch(() => {});
      else await response?.body?.cancel().catch(() => {});
      if (cause instanceof UpstreamError) throw cause;
      if (tlsTrustSourceCodes.has(classifySourceFailure(cause).code))
        throw fail('Upstream certificate validation failed', {
          code: 'UPSTREAM_TLS_TRUST',
          cause,
        });
      const timeout =
        ['TimeoutError', 'AbortError'].includes(cause.name) ||
        [
          'ETIMEDOUT',
          'UND_ERR_CONNECT_TIMEOUT',
          'UND_ERR_HEADERS_TIMEOUT',
          'UND_ERR_BODY_TIMEOUT',
        ].includes(cause.code || cause.cause?.code);
      throw fail(timeout ? 'Upstream read timed out' : 'Upstream could not be reached', {
        code: timeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_NETWORK',
        cause,
      });
    } finally {
      reader?.releaseLock();
    }
  }
}
