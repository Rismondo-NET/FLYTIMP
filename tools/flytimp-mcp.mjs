// Stdio MCP server for the FLYTIMP automation API. Node built-ins only.
// Messages are newline-delimited JSON-RPC 2.0; nothing but MCP messages reaches stdout.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const pollIntervalMs = 5000;
export const maxWaitSeconds = 1800;
const responseLimit = 16 * 1024 ** 2;
const tokenPattern = /^pfa_[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/;
export const redact = (text) => text.replace(/pfa_[A-Za-z0-9._-]{20,}/g, '[redacted]');

const fatal = (message) => Object.assign(Error(message), { fatal: true });
function readSecretFile(path, name) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    // The configured value is not repeated: it could be a token pasted into the wrong variable.
    throw fatal(name + ' could not be read');
  }
}

/** Read the connection settings at call time, so a replaced token file needs no restart. */
function connection(env) {
  let url;
  try {
    url = new URL(env.FLYTIMP_URL);
  } catch {
    throw fatal('Set FLYTIMP_URL to the console HTTPS address');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw fatal('FLYTIMP_URL must use HTTPS');
  if (url.username || url.password) throw fatal('FLYTIMP_URL must not contain credentials');
  const token = (
    env.FLYTIMP_TOKEN ||
    (env.FLYTIMP_TOKEN_FILE ? readSecretFile(env.FLYTIMP_TOKEN_FILE, 'FLYTIMP_TOKEN_FILE') : '')
  ).trim();
  if (!tokenPattern.test(token))
    throw fatal('Set FLYTIMP_TOKEN or FLYTIMP_TOKEN_FILE to an automation credential');
  const ca = env.FLYTIMP_CA_FILE
    ? readSecretFile(env.FLYTIMP_CA_FILE, 'FLYTIMP_CA_FILE')
    : undefined;
  return { url, token, ca };
}

/** One request to the automation API. Redirects are never followed. */
function call(env, method, path, body) {
  const { url, token, ca } = connection(env),
    target = new URL('/api/automation/v1' + path, url),
    payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((done, reject) => {
    const request = (target.protocol === 'https:' ? https : http).request(
      target,
      {
        method,
        ca,
        timeout: 120000,
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/json',
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > responseLimit)
            request.destroy(Error('The console response exceeded the size limit'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          const status = response.statusCode;
          let data;
          try {
            data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {}
          if (status >= 200 && status < 300 && data !== undefined) return done(data);
          reject(
            Object.assign(Error(data?.error || `The console returned HTTP ${status}`), { status }),
          );
        });
      },
    );
    request.on('timeout', () => request.destroy(Error('The console did not answer in time')));
    request.on('error', reject);
    request.end(payload);
  });
}

function settled(operation) {
  if (['prepared', 'completed', 'cancelled'].includes(operation.phase)) return true;
  // Automatic recovery can still be running after a failure was recorded.
  if (operation.phase === 'failed') return operation.taskState !== 'running';
  return operation.taskState === 'stopped' && !!operation.recoveryAvailable;
}
// The service restarts during installation. Outages and maintenance responses are expected.
function transient(error, seen) {
  if (error.fatal || error.message === 'Unknown automation API operation') return false;
  if (!seen && /CERT|TLS|SIGNATURE|ENOTFOUND/.test(error.code || '')) return false;
  return !error.status || [404, 408, 429].includes(error.status) || error.status >= 500;
}

/**
 * Poll until the current update operation reaches a phase that needs the caller.
 * @param {() => Promise<any>} read
 * @param {{operationId?: string, timeoutMs?: number, now?: () => number,
 *   sleep?: (ms: number) => Promise<unknown>, report?: (message: string) => void}} [options]
 */
export async function waitForOperation(
  read,
  {
    operationId,
    timeoutMs = maxWaitSeconds * 1000,
    now = () => performance.now(),
    sleep = (ms) => delay(ms),
    report = () => {},
  } = {},
) {
  const deadline = now() + timeoutMs;
  let last, outage;
  for (;;) {
    try {
      const status = await read(),
        operation = status.operation;
      if (operationId && operation?.operationId !== operationId)
        throw fatal(
          'That operation is not the current update operation. Review the history in platform_status.',
        );
      last = status;
      outage = undefined;
      if (!operation || settled(operation))
        return { version: status.version, operation, blockers: status.blockers };
      report([operation.phase, operation.step].filter(Boolean).join(' · '));
    } catch (error) {
      if (!transient(error, last)) throw error;
      outage = error.message;
      report('Waiting for the console to answer');
    }
    if (now() + pollIntervalMs > deadline)
      throw Error(
        'Timed out waiting for the update operation. Last confirmed phase: ' +
          (last?.operation?.phase || 'none') +
          (outage ? '. Last error: ' + outage : '') +
          '. The operation continues on the server; call platform_wait again.',
      );
    await sleep(pollIntervalMs);
  }
}

const text = (description) => ({ type: 'string', description });
const input = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const operationId = text('operation.operationId from platform_status'),
  version = text('operation.version from platform_status'),
  customerId = text('Customer ID covered by this credential');
const segment = (value, name) => {
  if (typeof value !== 'string' || !value || value === '.' || value === '..')
    throw Error(name + ' is required');
  return encodeURIComponent(value);
};
const readOnly = { readOnlyHint: true },
  destructive = { readOnlyHint: false, destructiveHint: true };

const tools = [
  {
    name: 'platform_status',
    description:
      'Installed version, last release check and available release, current update operation, failure details, blockers and update history. Needs platform:read.',
    inputSchema: input(),
    annotations: readOnly,
    run: (api) => api('GET', '/platform-updates'),
  },
  {
    name: 'platform_check',
    description: 'Check for a newer platform release. Needs platform-updates:write.',
    inputSchema: input(),
    run: (api) => api('POST', '/platform-updates/check', {}),
  },
  {
    name: 'platform_prepare',
    description:
      'Download and verify the release found by the last check. Installs nothing. Needs platform-updates:write.',
    inputSchema: input({ key: text('check.candidate.key from platform_check') }, ['key']),
    run: (api, args) => api('POST', '/platform-updates/prepare', { key: args.key }),
  },
  {
    name: 'platform_install',
    description:
      'Install the prepared release. The console restarts. Refused while blockers are listed. Needs platform-updates:write.',
    inputSchema: input({ operationId, version }, ['operationId', 'version']),
    annotations: destructive,
    run: (api, args) =>
      api('POST', '/platform-updates/install', {
        operationId: args.operationId,
        version: args.version,
      }),
  },
  {
    name: 'platform_recover',
    description:
      'Recover a failed or interrupted installation when operation.recoveryAvailable is true. Can restart the service and roll back the database. Needs platform-updates:write.',
    inputSchema: input(
      {
        operationId,
        version,
        confirm: { type: 'boolean', description: 'true confirms interruption and rollback' },
      },
      ['operationId', 'version', 'confirm'],
    ),
    annotations: destructive,
    run: (api, args) =>
      api('POST', '/platform-updates/recover', {
        operationId: args.operationId,
        version: args.version,
        confirm: args.confirm,
      }),
  },
  {
    name: 'platform_wait',
    description:
      'Wait until the update operation is prepared, completed, failed or needs recovery. Tolerates the restart during installation. Needs platform:read.',
    inputSchema: input({
      operationId,
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: maxWaitSeconds },
    }),
    annotations: readOnly,
    run: (api, args, { signal, report }) => {
      const seconds = args.timeoutSeconds ?? maxWaitSeconds;
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > maxWaitSeconds)
        throw Error(`timeoutSeconds must be between 1 and ${maxWaitSeconds}`);
      return waitForOperation(() => api('GET', '/platform-updates'), {
        operationId: args.operationId,
        timeoutMs: seconds * 1000,
        sleep: (ms) => delay(ms, undefined, { signal }),
        report,
      });
    },
  },
  {
    name: 'jobs_list',
    description:
      'Package and deployment jobs of one customer, newest first. Pass nextCursor as after for the next page. Needs package-jobs:read.',
    inputSchema: input(
      {
        customerId,
        status: text('For example queued, running, succeeded, failed or interrupted'),
        kind: text('For example discover, build or publish'),
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        after: text('nextCursor from the previous page'),
      },
      ['customerId'],
    ),
    annotations: readOnly,
    run: (api, args) => {
      const query = new URLSearchParams();
      for (const name of ['status', 'kind', 'limit', 'after'])
        if (args[name] !== undefined) query.set(name, String(args[name]));
      return api(
        'GET',
        `/customers/${segment(args.customerId, 'customerId')}/package-jobs` +
          (query.size ? '?' + query : ''),
      );
    },
  },
  {
    name: 'job_get',
    description: 'One package or deployment job of a customer. Needs package-jobs:read.',
    inputSchema: input({ customerId, jobId: text('Job ID from jobs_list') }, [
      'customerId',
      'jobId',
    ]),
    annotations: readOnly,
    run: (api, args) =>
      api(
        'GET',
        `/customers/${segment(args.customerId, 'customerId')}/package-jobs/${segment(args.jobId, 'jobId')}`,
      ),
  },
];

/**
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream,
 *   env?: NodeJS.ProcessEnv}} [streams]
 */
export function serve({
  input: source = process.stdin,
  output = process.stdout,
  env = process.env,
} = {}) {
  const active = new Map();
  const send = (message) =>
    output.write(redact(JSON.stringify({ jsonrpc: '2.0', ...message })) + '\n');
  const failure = (id, code, message) => send({ id, error: { code, message } });
  const api = (method, path, body) => call(env, method, path, body);

  async function callTool(id, params) {
    const tool = tools.find((t) => t.name === params?.name);
    if (!tool) return failure(id, -32602, 'Unknown tool');
    const controller = new AbortController(),
      progressToken = params._meta?.progressToken;
    let progress = 0;
    const report = (message) => {
      if (progressToken !== undefined && !controller.signal.aborted)
        send({
          method: 'notifications/progress',
          params: { progressToken, progress: ++progress, message },
        });
    };
    active.set(id, controller);
    let result;
    try {
      const data = await tool.run(api, params.arguments || {}, {
        signal: controller.signal,
        report,
      });
      result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch (error) {
      result = {
        content: [
          {
            type: 'text',
            text: (error.status ? `HTTP ${error.status}: ` : '') + (error.message || error.code),
          },
        ],
        isError: true,
      };
    }
    active.delete(id);
    // A cancelled request receives no response.
    if (!controller.signal.aborted) send({ id, result });
  }

  function receive(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return failure(null, -32700, 'Parse error');
    }
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      // Responses to the server are ignored: it sends no requests.
      if (message && ('result' in message || 'error' in message)) return;
      return failure(null, -32600, 'Invalid request');
    }
    const { id, method, params } = message;
    if (id === undefined) {
      if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort();
      return;
    }
    if (method === 'initialize')
      return send({
        id,
        result: {
          protocolVersion: protocolVersions.includes(params?.protocolVersion)
            ? params.protocolVersion
            : protocolVersions[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'flytimp', version: '1.0.0' },
          instructions:
            'To install a platform release: platform_check, platform_prepare, platform_wait, platform_install, platform_wait. Install and recover restart the production server.',
        },
      });
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list')
      return send({ id, result: { tools: tools.map(({ run, ...tool }) => tool) } });
    if (method === 'tools/call') return callTool(id, params);
    return failure(id, -32601, 'Method not found');
  }

  const lines = createInterface({ input: source, crlfDelay: Infinity });
  lines.on('line', receive);
  // The client has gone: stop polling. Requests already sent to the console finish on their own.
  lines.on('close', () => {
    for (const controller of active.values()) controller.abort();
  });
  return lines;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.stdout.on('error', () => process.exit(0));
  serve();
}
