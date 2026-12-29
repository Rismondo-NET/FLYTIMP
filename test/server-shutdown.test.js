import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as application from '../server/index.js';

async function fixture(t, options = {}) {
  assert.equal(typeof application.startServerRuntime, 'function');
  const server = createServer((_req, res) => res.end('ok')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const tick = Promise.withResolvers(),
    exited = Promise.withResolvers(),
    calls = [];
  const worker = {
    tick: () => tick.promise,
    waitForBackground: async () => calls.push('background'),
    stop: () => calls.push('worker stopped'),
  };
  application.startServerRuntime(server, {
    worker,
    store: { close: () => calls.push('store closed') },
    platformUpdates: { refreshMonitorGrants: () => calls.push('grants pruned') },
    exit: (code) => exited.resolve(code),
    ...options,
  });
  t.after(async () => {
    tick.resolve();
    if (server.listening) process.emit('SIGTERM');
    await exited.promise;
  });
  return { server, tick, exited, calls };
}

test('shutdown stops listening, drains current work, and closes the store before exiting', async (t) => {
  const f = await fixture(t);
  process.emit('SIGTERM');
  assert.equal(f.server.listening, false);
  assert.deepEqual(f.calls, ['worker stopped']);
  f.tick.resolve();
  assert.equal(await f.exited.promise, 0);
  assert.deepEqual(f.calls, ['worker stopped', 'background', 'store closed']);
});

test('shutdown closes the store after its deadline even if a tick is stuck', async (t) => {
  const f = await fixture(t, { shutdownTimeoutMs: 20 });
  process.emit('SIGINT');
  assert.equal(await f.exited.promise, 1);
  assert.deepEqual(f.calls, ['worker stopped', 'store closed']);
});

test('a second copy of the same signal forces exit while a tick is pending', async (t) => {
  const f = await fixture(t);
  process.emit('SIGTERM');
  process.emit('SIGTERM');
  assert.equal(await f.exited.promise, 1);
  assert.deepEqual(f.calls, ['worker stopped', 'store closed']);
});

test('the grant timer runs independently of the worker and stops on shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture(t, { workerEnabled: false });
  t.mock.timers.tick(59999);
  assert.deepEqual(f.calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(f.calls, ['grants pruned']);
  process.emit('SIGTERM');
  assert.equal(await f.exited.promise, 0);
  t.mock.timers.tick(60000);
  assert.deepEqual(f.calls, ['grants pruned', 'worker stopped', 'background', 'store closed']);
});
