import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pollIntervalMs, waitForOperation } from '../tools/flytimp-mcp.mjs';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';

const start = Date.parse('2026-03-02T10:00:00Z');

function mcp(t, env) {
  const child = spawn(process.execPath, [resolve('tools/flytimp-mcp.mjs')], {
    env: { ...process.env, FLYTIMP_TOKEN: '', FLYTIMP_CA_FILE: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => (output.stdout += chunk));
  child.stderr.on('data', (chunk) => (output.stderr += chunk));
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  const closed = new Promise((done) => child.once('close', done));
  t.after(async () => {
    child.stdin.end();
    await closed;
  });
  let next = 0;
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  const request = (method, params) => {
    const id = ++next;
    const response = new Promise((done) => waiting.set(id, done));
    send({ jsonrpc: '2.0', id, method, params });
    return response;
  };
  const tool = async (name, args = {}) =>
    (await request('tools/call', { name, arguments: args })).result;
  return { child, output, request, send, tool, closed };
}

async function fixture(t) {
  const f = await profileFixture(undefined, 0, '127.0.0.1', () => start);
  t.after(f.close);
  const created = await f.api('/automation-identities', 'POST', {
    name: 'Release agent',
    tenantIds: ['local'],
    actions: ['platform:read', 'package-jobs:read'],
    expiresAt: new Date(start + 86400000).toISOString(),
  });
  assert.equal(created.status, 201);
  const tokenFile = join(tempDir('flytimp-mcp-'), 'token');
  writeFileSync(tokenFile, created.data.token + '\n');
  return { ...f, token: created.data.token, tokenFile };
}

test('the stdio server lists tools and reads platform status without exposing the token', async (t) => {
  const f = await fixture(t),
    client = mcp(t, { FLYTIMP_URL: f.base, FLYTIMP_TOKEN_FILE: f.tokenFile });
  const initialized = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const listed = await client.request('tools/list', {});
  assert.deepEqual(
    listed.result.tools.map((x) => x.name),
    [
      'platform_status',
      'platform_check',
      'platform_prepare',
      'platform_install',
      'platform_recover',
      'platform_wait',
      'jobs_list',
      'job_get',
    ],
  );
  assert.ok(listed.result.tools.every((x) => x.inputSchema.type === 'object' && !x.run));

  const status = await client.tool('platform_status');
  assert.equal(status.isError, undefined);
  assert.equal(JSON.parse(status.content[0].text).version, f.platformUpdates.version);

  f.store.put('job', { id: 'job-1', tenantId: 'local', kind: 'build', status: 'failed' });
  const jobs = await client.tool('jobs_list', { customerId: 'local', status: 'failed' });
  assert.equal(JSON.parse(jobs.content[0].text).items[0].id, 'job-1');
  const job = await client.tool('job_get', { customerId: 'local', jobId: 'job-1' });
  assert.equal(JSON.parse(job.content[0].text).kind, 'build');

  const refused = await client.tool('platform_check');
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, 'HTTP 403: Credential does not allow this action');
  const idle = await client.tool('platform_wait');
  assert.equal(JSON.parse(idle.content[0].text).operation, null);

  assert.equal((await client.request('tools/call', { name: 'missing' })).error.code, -32602);
  assert.equal((await client.request('resources/list')).error.code, -32601);
  assert.deepEqual((await client.request('ping')).result, {});

  client.child.stdin.end();
  assert.equal(await client.closed, 0);
  assert.ok(!client.output.stdout.includes(f.token));
  assert.ok(!client.output.stderr.includes(f.token));
  assert.equal(client.output.stderr, '');
});

test('configuration mistakes are tool errors that repeat neither token nor setting', async (t) => {
  const token = 'pfa_11111111-1111-4111-8111-111111111111.' + 'A'.repeat(43);
  for (const [env, message] of [
    [{ FLYTIMP_URL: 'http://console.example.invalid', FLYTIMP_TOKEN: token }, /must use HTTPS/],
    [{ FLYTIMP_URL: token, FLYTIMP_TOKEN: token }, /Set FLYTIMP_URL/],
    [{ FLYTIMP_URL: 'http://127.0.0.1:1', FLYTIMP_TOKEN_FILE: token }, /could not be read/],
    [{ FLYTIMP_URL: 'http://127.0.0.1:1', FLYTIMP_TOKEN: token + 'x' }, /automation credential/],
  ]) {
    const client = mcp(t, env),
      result = await client.tool('platform_status');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
    assert.ok(!client.output.stdout.includes(token));
    assert.equal(client.output.stderr, '');
  }
});

function scripted(...steps) {
  const clock = { time: 0, reads: [] };
  return {
    clock,
    options: { now: () => clock.time, sleep: async (ms) => (clock.time += ms) },
    read: async () => {
      clock.reads.push(clock.time);
      const step = steps.length > 1 ? steps.shift() : steps[0];
      if (step instanceof Error) throw step;
      return { version: '1.0.0', blockers: [], operation: { operationId: 'op', ...step } };
    },
  };
}
const refusal = (status, message = 'Refused') => Object.assign(Error(message), { status });

test('waiting polls no faster than every five seconds and survives the restart', async () => {
  const run = scripted(
    { phase: 'installing', taskState: 'running' },
    Object.assign(Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    refusal(404, 'The console is offline for maintenance.'),
    refusal(503),
    refusal(429),
    { phase: 'failed', taskState: 'running' },
    { phase: 'completed' },
  );
  const result = await waitForOperation(run.read, { ...run.options, operationId: 'op' });
  assert.equal(result.operation.phase, 'completed');
  assert.equal(pollIntervalMs, 5000);
  assert.deepEqual(run.clock.reads, [0, 5000, 10000, 15000, 20000, 25000, 30000]);
});

test('waiting stops for phases that need the caller, refusals and the 30 minute limit', async () => {
  for (const operation of [
    { phase: 'prepared' },
    { phase: 'failed' },
    { phase: 'installing', taskState: 'stopped', recoveryAvailable: true },
  ]) {
    const run = scripted(operation);
    assert.equal((await waitForOperation(run.read, run.options)).operation.phase, operation.phase);
    assert.equal(run.clock.reads.length, 1);
  }
  for (const error of [
    refusal(401),
    refusal(403),
    refusal(404, 'Unknown automation API operation'),
    Object.assign(Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
  ]) {
    const run = scripted(error);
    await assert.rejects(waitForOperation(run.read, run.options), (e) => e === error);
  }
  const other = scripted({ phase: 'prepared' });
  await assert.rejects(
    waitForOperation(other.read, { ...other.options, operationId: 'older' }),
    /not the current update operation/,
  );
  const endless = scripted({ phase: 'preparing' });
  await assert.rejects(
    waitForOperation(endless.read, endless.options),
    /Timed out.*Last confirmed phase: preparing/,
  );
  assert.equal(endless.clock.time, 30 * 60 * 1000);
});
