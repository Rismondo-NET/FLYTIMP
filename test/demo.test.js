import test from 'node:test';
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { tempDir } from './temp.js';

test(
  'offline demo serves linked customer data and cleans up on shutdown',
  { timeout: 20000 },
  async (t) => {
    const tmp = tempDir('demo-test-');
    // Observe client sockets independently of the demo's own network guards.
    const monitor = `import { subscribe } from 'node:diagnostics_channel';
      subscribe('net.client.socket', () => console.error('Unexpected client socket'));`;
    const child = fork(new URL('../tools/demo.mjs', import.meta.url), [], {
      silent: true,
      execArgv: ['--no-warnings', '--import=data:text/javascript,' + encodeURIComponent(monitor)],
      env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PORT: '0' },
    });
    let errors = '';
    child.stderr.on('data', (data) => (errors += data));
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.connected) child.disconnect();
      await exit;
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function field(label) {
      const { value } = await lines.next();
      assert.ok(value?.startsWith(label), errors || 'Expected ' + label);
      return value.slice(label.length);
    }
    const url = await field('Address: '),
      username = await field('User: '),
      password = await field('Password: ');
    assert.equal((await lines.next()).value, 'Press Ctrl+C to stop');
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const page = await fetch(url);
    assert.match(page.headers.get('content-security-policy'), /img-src 'self' data:;/);
    await page.text();
    const login = await fetch(url + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(login.status, 200);
    const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
    async function read(path) {
      const response = await fetch(url + '/api/tenants' + path, { headers });
      assert.equal(response.status, 200, path);
      return response.json();
    }
    assert.deepEqual(await (await fetch(url + '/api/setup/optional', { headers })).json(), []);
    const customers = await read('');
    const assigned = new Map();
    assert.equal(customers.length, 2);
    for (const { id, name } of customers) {
      assert.match(name, /Demo/);
      const healthy = id === 'fabrikam';
      const readiness = await read('/' + id + '/readiness');
      assert.deepEqual(
        readiness.recipes.flatMap((r) => r.issues),
        [],
      );
      assert.equal(
        readiness.recipes.filter((r) => r.packageSummary.state === 'outdated').length,
        healthy ? 0 : 1,
      );
      const state = await read('/' + id + '/state');
      assert.ok(state.recipe.length >= 8);
      assert.ok(state.build.length > state.publication.length);
      assert.equal(state.runningAppSettings.notice, false);
      assert.equal(
        state.job.some((j) => j.status === 'running'),
        !healthy,
      );
      assert.equal(
        state.job.some((j) => j.status === 'failed'),
        !healthy,
      );
      const rollout = state.rollout[0];
      assert.equal(rollout.rings.length, 2);
      assert.equal(rollout.status, healthy ? 'completed' : 'paused');
      assert.equal(rollout.failureBreaker, true);
      if (!healthy) assert.equal(rollout.breakerEvidence.state, 'monitoring');
      const publication = state.publication.find((p) => p.appId === rollout.appId);
      assert.ok(
        state.build.some((b) => b.id === publication.buildId && b.recipeId === rollout.recipeId),
      );
      const { apps } = await read('/' + id + '/software-discovery');
      const reports = await read('/' + id + '/reporting');
      assert.equal(reports.apps.length, 4);
      assigned.set(id, reports.apps.map((a) => a.name).sort());
      if (!healthy)
        assert.equal(reports.apps.find((a) => a.appId === rollout.appId).name, 'Google Chrome');
      let failures = 0,
        waiting = 0;
      const { summary, findings } = await read('/' + id + '/risk');
      assert.equal(summary.eol > 0, !healthy);
      for (const app of reports.apps) {
        const { installed, failed, pendingInstall } = app.summary.counts;
        assert.equal(installed + failed + pendingInstall, 15);
        assert.ok(installed >= 12);
        assert.equal(apps.find((a) => a.name === app.name).deviceCount, installed);
        assert.equal(
          findings.find((f) => f.application === app.name && f.version === app.requiredVersion)
            ?.deviceCount,
          installed,
        );
        failures += failed;
        waiting += pendingInstall;
      }
      assert.equal(failures, healthy ? 0 : 2);
      assert.equal(waiting, healthy ? 3 : 5);
      const prefix = healthy ? 'FAB' : 'CON';
      const devices = await read('/' + id + '/device-lookup?name=' + prefix);
      assert.equal(devices.matches.length, 15);
      const lookup = await read('/' + id + '/device-lookup?name=' + prefix + '-DEMO-01');
      assert.equal(lookup.appOutcomes.length, 4);
      assert.deepEqual(
        lookup.software.items.map((a) => a.id).sort(),
        lookup.appOutcomes
          .filter((a) => a.rows[0].state === 'installed')
          .map((a) => a.appId)
          .sort(),
      );
      const { history } = await read('/' + id + '/notifications');
      assert.deepEqual(
        history.map((h) => h.status).sort(),
        healthy ? ['accepted'] : ['accepted', 'failed'],
      );
      const attention = await read('/' + id + '/attention');
      assert.equal(attention.summary.critical === 0, healthy);
      if (!healthy) {
        const second = await read('/contoso/device-lookup?name=CON-DEMO-02');
        assert.equal(
          lookup.appOutcomes.find((a) => a.appId === rollout.appId).rows[0].errorHex,
          '0x87D1041C',
        );
        assert.equal(
          second.appOutcomes.find((a) => a.name === 'Mozilla Firefox').rows[0].errorHex,
          '0x80070070',
        );
      }
    }
    assert.notDeepEqual(assigned.get('contoso'), assigned.get('fabrikam'));
    assert.equal(
      (await fetch(url + '/api/tenants/contoso/jobs', { method: 'POST', headers })).status,
      403,
    );
    assert.ok(readdirSync(tmp).length);
    child.disconnect();
    assert.deepEqual(await exit, [0, null]);
    assert.deepEqual(readdirSync(tmp), []);
    assert.equal(errors, '');
  },
);

test('stopping the demo while it loads leaves no data behind', { timeout: 20000 }, async (t) => {
  const tmp = tempDir('demo-stop-');
  const child = fork(new URL('../tools/demo.mjs', import.meta.url), [], {
    silent: true,
    execArgv: ['--no-warnings'],
    env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PORT: '0' },
  });
  const exit = once(child, 'exit');
  let output = '';
  child.stdout.on('data', (data) => (output += data));
  t.after(async () => {
    child.kill();
    await exit;
  });
  const folder = () => readdirSync(tmp)[0];
  while (!folder() || !existsSync(join(tmp, folder(), 'factory.sqlite'))) await sleep(20);
  child.disconnect();
  assert.deepEqual(await exit, [0, null]);
  assert.equal(output, '', 'stopped before the address was printed');
  assert.deepEqual(readdirSync(tmp), []);
});
