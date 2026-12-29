import { systemNow } from './clock.js';
import { decrypt } from './security.js';
import { bridge, redactCredentials } from './bridge.js';
import { graphPathTemplate } from './graph-errors.js';
import { signInRefusal } from './sign-in-refusal.js';
import { setTimeout as delay } from 'node:timers/promises';

const tokenErrorCodes = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
]);

// How long a token that met a 403 is kept before a new one is requested to pick up
// administrator consent granted after it was issued.
const consentRecheckMs = 5 * 60 * 1000;
// A read gets four attempts and a 120-second combined wait/transport budget.
// Retry-After is honoured up to 90 seconds and each HTTP attempt gets at most 45 seconds.
const graphBudgetMs = 120_000;
const maxThrottleHoldMs = 90_000;
const attemptTimeoutMs = 45_000;
const readAttempts = 4;
const assignmentWritePath =
  /^\/(?:v1\.0|beta)\/deviceAppManagement\/mobileApps\/([^/]+)\/(?:assign|assignments(?:\/[^/]+)?)$/i;
// Graph can return explicit defaults for an omitted filter. Normalize comparison
// targets only, keeping the reviewed body used for writes intact.
export function comparableAssignmentTarget(target) {
  if (!target) return target;
  const {
    '@odata.type': type,
    groupId,
    deviceAndAppManagementAssignmentFilterId: filterId,
    deviceAndAppManagementAssignmentFilterType: filterType,
    ...remaining
  } = target;
  return {
    ...remaining,
    ...(type ? { '@odata.type': '#' + type.replace(/^#/, '') } : {}),
    ...(groupId != null ? { groupId: groupId.toLowerCase() } : {}),
    ...(filterId
      ? { deviceAndAppManagementAssignmentFilterId: String(filterId).toLowerCase() }
      : {}),
    ...(filterType && filterType !== 'none'
      ? { deviceAndAppManagementAssignmentFilterType: String(filterType) }
      : {}),
  };
}
const sameAssignmentGroup = (left, right) => {
  const a = comparableAssignmentTarget(left.target);
  const b = comparableAssignmentTarget(right.target);
  return (
    left.intent === right.intent &&
    a?.groupId === b?.groupId &&
    a?.['@odata.type'] === b?.['@odata.type']
  );
};
const sameAssignmentFilter = (left, right) => {
  const a = comparableAssignmentTarget(left.target);
  const b = comparableAssignmentTarget(right.target);
  return (
    a?.deviceAndAppManagementAssignmentFilterId === b?.deviceAndAppManagementAssignmentFilterId &&
    a?.deviceAndAppManagementAssignmentFilterType === b?.deviceAndAppManagementAssignmentFilterType
  );
};
export const sameAssignmentTarget = (left, right) =>
  sameAssignmentGroup(left, right) && sameAssignmentFilter(left, right);
const throttled = (status) => status === 429 || status === 503;
const transientStatus = (status) =>
  status === 408 || status === 429 || (status >= 500 && status <= 599);
export const definitiveWriteRejection = (status) =>
  status >= 400 && status < 500 && !transientStatus(status);
const transientCodes = new Set([
  'GRAPH_TIMEOUT',
  'GRAPH_HTTP_TRANSIENT',
  'GRAPH_NETWORK',
  'GRAPH_THROTTLE_TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
export const isTransientGraphError = (error) =>
  transientStatus(error?.status ?? error?.httpStatus) ||
  transientCodes.has(error?.code) ||
  transientCodes.has(error?.cause?.code) ||
  ['TimeoutError', 'AbortError'].includes(error?.name);

/**
 * Read after a write. Successful reads can be stale, and a new resource may briefly return 404.
 * Callers still decide whether the last observation confirms their particular write.
 * @template T
 * @param {() => Promise<T>} read
 * @param {(value: T) => boolean} verified
 * @returns {Promise<T>}
 */
export async function verifyWithBackoff(
  read,
  verified,
  { sleep = (ms) => delay(ms), random = Math.random, retryNotFound = false } = {},
) {
  for (let attempt = 0; ; attempt++) {
    try {
      const value = await read();
      if (verified(value) || attempt === 4) return value;
    } catch (error) {
      if (
        attempt === 4 ||
        !(isTransientGraphError(error) || (retryNotFound && error?.status === 404))
      )
        throw error;
    }
    const backoff = 250 * 2 ** attempt;
    await sleep(backoff + Math.floor((random() * backoff) / 2));
  }
}

const throttleKey = (tenant) => tenant.directoryId?.toLowerCase() || tenant.id;
const graphError = (status, data) =>
  Object.assign(
    new Error(
      redactCredentials(
        `Graph ${status}: ${data?.error?.code || 'request failed'} — ${data?.error?.message || ''}`,
      ),
    ),
    { status },
  );

/** @param {string | null | undefined} value
 * @param {number} attempt
 * @param {number} now
 * @returns {number} */
export function retryDelay(value, attempt, now) {
  const seconds = value?.trim() ? Number(value) : NaN,
    date = Number.isNaN(seconds) && value ? Date.parse(value) : NaN;
  return Math.min(
    maxThrottleHoldMs,
    Math.max(
      0,
      Number.isFinite(seconds)
        ? seconds * 1000
        : Number.isFinite(date)
          ? date - now
          : 2 ** attempt * 1000,
    ),
  );
}

/**
 * Keep preview reads bounded and the result and error order deterministic.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} read
 * @returns {Promise<R[]>}
 */
export async function mapGraphReads(items, read) {
  const results = [];
  for (let start = 0; start < items.length; start += 8) {
    const wave = await Promise.allSettled(
      items.slice(start, start + 8).map(async (item) => read(item)),
    );
    for (const item of wave) {
      if (item.status === 'rejected') throw item.reason;
      results.push(item.value);
    }
  }
  return results;
}

/** @typedef {{until: number, status: number, probe?: Promise<void>}} GraphThrottle */
export class Graph {
  /** @param {string} root
   * @param {Buffer} key */
  constructor(
    root,
    key,
    {
      now = systemNow,
      random = Math.random,
      sleep = (ms, signal) => delay(ms, undefined, { signal }),
      maxThrottleWaitMs = graphBudgetMs,
    } = {},
  ) {
    this.root = root;
    this.key = key;
    this.now = now;
    this.random = random;
    /** @type {((tenant: any, appId: string, versionTransitionId?: string) => Promise<void>) | undefined} */
    this.assignmentWriteGuard = undefined;
    this.sleep = sleep;
    this.maxThrottleWaitMs = maxThrottleWaitMs;
    /** @type {Map<string, {token: string, expires: number, issued?: number, revision?: string}>} */
    this.tokens = new Map();
    this.pendingTokens = new Map();
    /** @type {Map<string, GraphThrottle>} */
    this.throttles = new Map();
  }
  /** @returns {import('../types/contracts.js').GraphCredentials} */
  credentials(tenant) {
    return {
      directoryId: tenant.directoryId,
      clientId: tenant.clientId,
      authType: tenant.authType,
      certificateThumbprint: tenant.certificateThumbprint,
      clientSecret: tenant.secretEncrypted ? decrypt(tenant.secretEncrypted, this.key) : undefined,
    };
  }
  /** @param {import('../types/contracts.js').Tenant} tenant
   * @param {number} [timeoutMs]
   * @returns {Promise<string>} */
  async accessToken(tenant, timeoutMs = 60000) {
    if (!tenant.directoryId)
      throw new Error(
        'Connect a customer tenant to use Intune. Local packaging is for offline builds.',
      );
    const old = this.tokens.get(tenant.id);
    if (old && old.expires > this.now() + 120000 && old.revision === tenant.updatedAt)
      return old.token;
    const revision = tenant.updatedAt,
      pending = this.pendingTokens.get(tenant.id);
    if (pending && pending.revision === revision) return pending.promise;
    const entry = { revision };
    entry.promise = (async () => {
      /** @type {import('../types/contracts.js').BridgeResults['Token']} */
      let data;
      if (tenant.authType === 'certificate')
        data = await bridge(
          this.root,
          'Token',
          this.credentials(tenant),
          Math.min(timeoutMs, 60000),
        );
      else {
        const body = new URLSearchParams({
          client_id: tenant.clientId,
          client_secret: decrypt(tenant.secretEncrypted, this.key),
          grant_type: 'client_credentials',
          scope: 'https://graph.microsoft.com/.default',
        });
        let response, text;
        try {
          response = await fetch(
            `https://login.microsoftonline.com/${tenant.directoryId}/oauth2/v2.0/token`,
            {
              method: 'POST',
              body,
              signal: AbortSignal.timeout(Math.ceil(Math.min(timeoutMs, 30000))),
            },
          );
          text = await response.text();
        } catch (cause) {
          const timeout = cause?.name === 'TimeoutError';
          throw Object.assign(
            new Error(
              timeout
                ? 'The Microsoft identity platform did not answer in time.'
                : 'Could not reach the Microsoft identity platform because the network request failed.',
            ),
            { code: timeout ? 'GRAPH_TIMEOUT' : 'GRAPH_NETWORK' },
          );
        }
        try {
          data = JSON.parse(text);
        } catch {
          throw Object.assign(
            new Error(`Microsoft identity platform returned non-JSON (${response.status}).`),
            { httpStatus: response.status, code: 'GRAPH_NON_JSON' },
          );
        }
        if (!response.ok)
          // Not enumerable: what work stores, logs or compares of this error stays as it is.
          throw Object.defineProperty(
            Object.assign(
              new Error(
                `Tenant authentication failed: ${tokenErrorCodes.has(data?.error) ? data.error : response.status}`,
              ),
              { httpStatus: response.status },
            ),
            'signInRefusal',
            { value: signInRefusal(response.status, data) },
          );
        if (typeof data?.access_token !== 'string' || !data.access_token)
          throw new Error('Microsoft identity platform returned an invalid token response.');
      }
      if (this.pendingTokens.get(tenant.id) === entry)
        this.tokens.set(tenant.id, {
          token: data.access_token,
          expires: this.now() + data.expires_in * 1000,
          issued: this.now(),
          revision,
        });
      return data.access_token;
    })().finally(() => {
      if (this.pendingTokens.get(tenant.id) === entry) this.pendingTokens.delete(tenant.id);
    });
    this.pendingTokens.set(tenant.id, entry);
    return entry.promise;
  }
  observeTokenRejection(tenantId, token, status) {
    if (status !== 401 && status !== 403) return;
    // A new token picks up recently granted consent. Keep fresh tokens after a
    // 403 so a permission that remains missing cannot trigger a refresh on every call.
    const cached = this.tokens.get(tenantId);
    if (
      cached?.token === token &&
      (status === 401 || this.now() - (cached.issued ?? 0) >= consentRecheckMs)
    )
      this.tokens.delete(tenantId);
  }
  holdThrottle(key, status, retryAfter, attempt) {
    const now = this.now(),
      wait = retryDelay(retryAfter, attempt, now),
      jitter = Math.ceil(this.random() * Math.min(1000, Math.max(10, wait / 10))),
      until = now + Math.min(maxThrottleHoldMs, wait + jitter);
    const gate = this.throttles.get(key);
    if (!gate) this.throttles.set(key, { until, status });
    else if (until >= gate.until) Object.assign(gate, { until, status });
  }
  async waitForThrottle(key, budget) {
    for (let gate = this.throttles.get(key); gate; gate = this.throttles.get(key)) {
      const before = this.now(),
        remaining = gate.until - before;
      if (remaining <= 0 && !gate.probe) return;
      if (budget.remaining <= 0 || remaining > budget.remaining)
        throw Object.assign(Error('Microsoft Graph throttling exceeded the request wait budget.'), {
          status: gate.status,
          code: 'GRAPH_THROTTLE_TIMEOUT',
        });
      if (remaining > 0) await this.sleep(remaining);
      else {
        const timeout = new AbortController();
        try {
          await Promise.race([gate.probe, this.sleep(budget.remaining, timeout.signal)]);
        } finally {
          timeout.abort();
        }
      }
      budget.remaining -= Math.max(0, this.now() - before);
    }
  }
  /**
   * Raw Graph transport. Service code validates the endpoint-specific JSON result.
   * @param {import('../types/contracts.js').Tenant} tenant
   * @param {string} path
   * @param {string} [method]
   * @param {unknown} [body]
   * @param {{beforeWrite?: () => void | Promise<void>, afterAssignmentGuard?: () => void | Promise<void>, finalGuard?: () => void, onDispatch?: () => void | ((status: number) => void), unguarded?: string, readOnlyBatch?: boolean, headers?: Record<string, string>, throttleBudget?: {remaining: number}, versionTransitionId?: string}} [options]
   */
  async request(tenant, path, method = 'GET', body, options = {}) {
    const write = method.toUpperCase() !== 'GET';
    if (
      write &&
      typeof options.beforeWrite !== 'function' &&
      !(typeof options.unguarded === 'string' && options.unguarded.trim())
    )
      throw Error('Graph writes require a beforeWrite guard or an explicit unguarded reason');
    const url = new URL(
      path.startsWith('https:') ? path : `https://graph.microsoft.com/v1.0${path}`,
    );
    if (url.origin !== 'https://graph.microsoft.com')
      throw new Error('Graph pagination returned an unexpected origin');
    const canRetry =
      !write ||
      (options.readOnlyBatch === true &&
        /^\/(v1\.0|beta)\/\$batch$/i.test(url.pathname) &&
        Array.isArray(/** @type {any} */ (body)?.requests) &&
        /** @type {any} */ (body).requests.every((request) => request?.method === 'GET'));
    const key = throttleKey(tenant),
      budget = options.throttleBudget ?? { remaining: this.maxThrottleWaitMs };
    const waitAfterFailure = async (error, attempt) => {
      const base = 250 * 2 ** attempt,
        wait = base + Math.floor((this.random() * base) / 2);
      if (wait >= budget.remaining) throw error;
      const started = this.now();
      await this.sleep(wait);
      budget.remaining -= Math.max(wait, this.now() - started);
    };
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const retry = canRetry && attempt + 1 < readAttempts;
      const started = this.now();
      /** @type {string} */
      let token;
      const timeout = new AbortController();
      try {
        if (budget.remaining <= 0)
          throw Object.assign(Error('Microsoft Graph exceeded the request budget.'), {
            code: 'GRAPH_TIMEOUT',
          });
        const tokenTimeout = delay(Math.ceil(budget.remaining), undefined, {
          signal: timeout.signal,
        }).then(() => {
          throw Object.assign(
            Error('Microsoft Graph token acquisition exceeded the request budget.'),
            { code: 'GRAPH_TIMEOUT' },
          );
        });
        token = await Promise.race([this.accessToken(tenant, budget.remaining), tokenTimeout]);
      } catch (error) {
        budget.remaining -= Math.max(0, this.now() - started);
        if (!retry || !isTransientGraphError(error)) throw error;
        await waitAfterFailure(error, attempt);
        continue;
      } finally {
        timeout.abort();
      }
      budget.remaining -= Math.max(0, this.now() - started);
      let gate;
      let finishProbe = () => {};
      while (true) {
        await this.waitForThrottle(key, budget);
        // Recheck authorization after token acquisition and every throttle wait.
        // A guard can make its own Graph reads, so reserve the probe after it returns.
        if (write) {
          const check = options.beforeWrite?.();
          if (check && check.then) await check;
          const assignmentCheck = this.guardAssignmentWrite(
            tenant,
            url.pathname,
            method,
            options.versionTransitionId,
          );
          if (assignmentCheck) await assignmentCheck;
          if (options.afterAssignmentGuard) await options.afterAssignmentGuard();
        }
        gate = this.throttles.get(key);
        if (gate?.probe || (gate && gate.until > this.now())) continue;
        if (budget.remaining <= 0)
          throw Object.assign(Error('Microsoft Graph exceeded the request budget.'), {
            code: 'GRAPH_TIMEOUT',
          });
        if (gate) {
          gate.probe = new Promise((resolve) => {
            finishProbe = resolve;
          });
        }
        break;
      }
      const sent = this.now();
      let response,
        data,
        parseError,
        transportError,
        rejected,
        held = false,
        dispatched = false;
      try {
        const request = {
          method,
          headers: {
            ...options.headers,
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(Math.ceil(Math.min(attemptTimeoutMs, budget.remaining))),
        };
        if (write) options.finalGuard?.();
        rejected = options.onDispatch?.();
        dispatched = true;
        response = await fetch(url, request);
        const retryAfter = response.headers.get('retry-after');
        held =
          throttled(response.status) || (transientStatus(response.status) && retryAfter !== null);
        if (held) this.holdThrottle(key, response.status, retryAfter, attempt);
        this.observeTokenRejection(tenant.id, token, response.status);
        const text = await response.text();
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          parseError = Object.assign(Error(`Graph returned non-JSON (${response.status})`), {
            httpStatus: response.status,
            code: 'GRAPH_NON_JSON',
          });
        }
      } catch (cause) {
        if (!dispatched) throw cause;
        const timeout = cause.name === 'TimeoutError';
        transportError = Object.assign(
          new Error(
            timeout
              ? 'Microsoft Graph did not answer in time.'
              : 'Could not reach Microsoft Graph because the network request failed.',
            { cause },
          ),
          {
            code: timeout ? 'GRAPH_TIMEOUT' : 'GRAPH_NETWORK',
            details: { method: method.toUpperCase(), path: graphPathTemplate(url) },
          },
        );
      } finally {
        budget.remaining -= Math.max(0, this.now() - sent);
        if (gate) {
          delete gate.probe;
          if (response?.ok && !transportError && !parseError && gate.until <= this.now())
            this.throttles.delete(key);
          else if (transportError || (transientStatus(response?.status) && !held))
            this.holdThrottle(key, gate.status, undefined, attempt);
          finishProbe();
        }
      }
      if (transportError) {
        if (!retry) throw transportError;
        if (!gate && !held) await waitAfterFailure(transportError, attempt);
        continue;
      }
      // Only a fully read response can reject a dispatch checkpoint.
      if (
        typeof rejected === 'function' &&
        response?.status >= 400 &&
        response.status < 500 &&
        response.status !== 408
      )
        rejected(response.status);
      if (canRetry && response.status === 401 && !refreshed && budget.remaining > 0) {
        refreshed = true;
        attempt--;
        continue;
      }
      if (retry && held) continue;
      if (retry && transientStatus(response.status)) {
        if (!gate) await waitAfterFailure(graphError(response.status, undefined), attempt);
        continue;
      }
      if (canRetry && response.status === 401)
        throw Object.assign(
          Error('Microsoft Graph rejected the customer credentials. Review the Intune connection.'),
          {
            status: 401,
            code: 'GRAPH_AUTHENTICATION_FAILED',
          },
        );
      if (parseError) throw parseError;
      if (!response.ok) throw graphError(response.status, data);
      if (/^\/(v1\.0|beta)\/\$batch$/i.test(url.pathname) && Array.isArray(data?.responses))
        for (const item of data.responses)
          this.observeTokenRejection(tenant.id, token, item?.status);
      return data;
    }
  }
  async listPages(tenant, path) {
    const items = [],
      seen = new Set();
    let pages = 0;
    while (path && pages < 1000) {
      if (seen.has(path)) throw Error('Graph returned a repeated page');
      seen.add(path);
      const data = await this.request(tenant, path);
      if (!Array.isArray(data.value)) throw Error('Graph returned an invalid collection');
      items.push(...data.value);
      path = data['@odata.nextLink'];
      pages++;
    }
    if (path) throw Error('Graph pagination limit exceeded');
    return { items, pages };
  }
  async list(tenant, path) {
    return (await this.listPages(tenant, path)).items;
  }
  /** @param {string} [versionTransitionId] */
  guardAssignmentWrite(tenant, pathname, method, versionTransitionId = undefined) {
    const app =
      this.assignmentWriteGuard &&
      ['POST', 'PATCH'].includes(method.toUpperCase()) &&
      assignmentWritePath.exec(pathname);
    if (app)
      return this.assignmentWriteGuard(tenant, decodeURIComponent(app[1]), versionTransitionId);
  }
  async groupSnapshot(tenant) {
    return this.listPages(
      tenant,
      '/groups?$select=id,displayName,securityEnabled,groupTypes&$top=999',
    );
  }
  async groups(tenant) {
    return (await this.groupSnapshot(tenant)).items;
  }
  async validateGroups(tenant, ids) {
    const unique = [...new Set(ids)],
      url = (id) => `/groups/${encodeURIComponent(id)}?$select=id`,
      key = throttleKey(tenant),
      throttleBudget = { remaining: this.maxThrottleWaitMs };
    if (unique.length === 1) {
      await this.request(tenant, url(unique[0]));
      return;
    }
    for (let start = 0; start < unique.length; start += 20) {
      let requests = unique.slice(start, start + 20).map((id, index) => ({
        id: String(index + 1),
        method: 'GET',
        url: url(id),
      }));
      let refreshed = false;
      for (let attempt = 0; requests.length; attempt++) {
        const data = await this.request(
          tenant,
          '/$batch',
          'POST',
          { requests },
          { unguarded: 'Read-only group identity validation', readOnlyBatch: true, throttleBudget },
        );
        if (!Array.isArray(data?.responses))
          throw Error('Graph returned an invalid group validation batch.');
        const responses = new Map(data.responses.map((item) => [item?.id, item]));
        if (responses.size !== requests.length || responses.size !== data.responses.length)
          throw Error('Graph returned an invalid group validation batch.');
        const retry = [];
        let error,
          refresh = false;
        for (const request of requests) {
          const item = responses.get(request.id);
          if (!Number.isInteger(item?.status)) {
            error ??= Error('Graph returned an invalid group validation batch item.');
            continue;
          }
          if (item.status >= 200 && item.status < 300) continue;
          if (item.status === 401 && !refreshed && attempt < 3) {
            refresh = true;
            retry.push(request);
            continue;
          }
          if (transientStatus(item.status)) {
            this.holdThrottle(
              key,
              item.status,
              new Headers(item.headers ?? undefined).get('retry-after'),
              attempt,
            );
            if (attempt < 3) {
              retry.push(request);
              continue;
            }
          }
          error ??=
            item.status === 401
              ? Object.assign(
                  Error(
                    'Microsoft Graph rejected the customer credentials. Review the Intune connection.',
                  ),
                  {
                    status: 401,
                    code: 'GRAPH_AUTHENTICATION_FAILED',
                  },
                )
              : graphError(item.status, item.body);
        }
        if (error) throw error;
        refreshed ||= refresh;
        requests = retry;
      }
    }
  }
  async ensureAssignment(
    tenant,
    appId,
    body,
    beforeWrite,
    checkExisting = undefined,
    onDispatch = undefined,
    onAcknowledged = undefined,
  ) {
    const path = `/deviceAppManagement/mobileApps/${appId}/assignments`;
    const matching = (rows) => rows.filter((row) => sameAssignmentGroup(row, body));
    let dispatchRows;
    const readCurrent = async () => {
      const startedAt = checkExisting ? this.now() : undefined;
      const rows = await this.list(tenant, path);
      if (checkExisting)
        await checkExisting(
          rows,
          startedAt,
          rows.some((row) => sameAssignmentTarget(row, body)),
        );
      return rows;
    };
    const existingAssignment = (rows) => {
      const matches = matching(rows);
      if (matches.length > 1)
        throw Object.assign(
          Error(
            'This target has duplicate assignments. Resolve the ambiguity in Intune before retrying.',
          ),
          { status: 409 },
        );
      const found = matches[0];
      if (found && !sameAssignmentFilter(found, body))
        throw Object.assign(
          Error(
            'This target already has a different assignment filter. Edit the existing assignment before adding it again.',
          ),
          { status: 409 },
        );
      if (found) {
        const currentSettings = {
          notifications: 'showAll',
          deliveryOptimizationPriority: 'notConfigured',
          ...found.settings,
        };
        const contains = (actual, wanted) =>
          Object.entries(wanted || {}).every(
            ([k, v]) =>
              k === '@odata.type' ||
              (v && typeof v === 'object'
                ? contains(actual?.[k], v)
                : k.endsWith('DateTime') && v && actual?.[k]
                  ? Date.parse(actual[k]) === Date.parse(v)
                  : actual?.[k] === v),
          );
        if (!contains(currentSettings, body.settings))
          throw Object.assign(
            Error(
              'This target already has different assignment settings. Edit the existing assignment before adding it again.',
            ),
            { status: 409 },
          );
        return found;
      }
    };
    const existing = existingAssignment(await readCurrent());
    if (existing) return existing;
    await beforeWrite?.();
    // Rollout checks must see live assignments after token acquisition and on
    // every transport retry. Recheck local authorization after the awaited read.
    const guard = checkExisting
      ? async () => {
          const latest = await readCurrent();
          await beforeWrite?.();
          const found = existingAssignment(latest);
          if (found)
            throw Object.assign(Error('The assignment already exists.'), { assignment: found });
          dispatchRows = latest;
        }
      : undefined;
    try {
      const result = await this.request(tenant, path, 'POST', body, {
        beforeWrite,
        afterAssignmentGuard: guard,
        onDispatch: onDispatch && (() => onDispatch(dispatchRows)),
      });
      onAcknowledged?.(result);
      return result;
    } catch (error) {
      if (error.assignment) return error.assignment;
      const status = error.status ?? error.httpStatus;
      if (!isTransientGraphError(error) || (status >= 400 && status < 500 && status !== 408))
        throw error;
      const rows = await verifyWithBackoff(
        () => this.list(tenant, path),
        (rows) => matching(rows).length > 0,
        { sleep: this.sleep, random: this.random },
      );
      const found = existingAssignment(rows);
      if (found) return found;
      throw error;
    }
  }
}
