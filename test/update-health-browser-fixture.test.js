import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

test(
  'browser fixture recognizes connection-bound consent and retains all script states',
  { timeout: 60000 },
  async (t) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../tools/serve-update-health-fixture.mjs', import.meta.url))],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, UPDATE_HEALTH_FIXTURE_PORT: '0' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const lines = createInterface({ input: child.stdout });
    t.after(async () => {
      const timer = setTimeout(() => child.kill(), 30000);
      try {
        if (child.exitCode === null && child.signalCode === null) child.stdin.end('stop\n');
        const result = await exited;
        assert.equal(result.code, 0, 'Fixture must close and clean its disposable data: ' + stderr);
      } finally {
        clearTimeout(timer);
        lines.close();
      }
    });
    const startup = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Fixture startup timed out: ' + stderr)), 30000);
      const cleanup = () => clearTimeout(timer);
      child.once('error', (error) => {
        cleanup();
        reject(error);
      });
      child.once('exit', () => {
        cleanup();
        reject(Error('Fixture exited before startup: ' + stderr));
      });
      lines.on('line', (line) => {
        try {
          const data = JSON.parse(line);
          if (data.url && data.password) {
            cleanup();
            resolve(data);
          }
        } catch {
          // Ignore diagnostic lines before the fixture's startup record.
        }
      });
    });
    assert.ok(startup.port > 0, 'The fixture must report its assigned ephemeral port');
    const request = (path, options = {}) =>
      fetch(startup.url + path, { ...options, signal: AbortSignal.timeout(10000) });
    const login = await request('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: startup.username, password: startup.password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    await login.json();
    const checkResponse = await request('/fixture-check');
    assert.equal(checkResponse.status, 200);
    const check = await checkResponse.json();
    assert.equal(check.networkCalls, 0);
    assert.deepEqual(
      check.states.map(({ state }) => state),
      ['inactive', 'needs-permission', 'blocked', 'pending', 'active', 'error'],
    );
    for (const fixture of check.states) {
      const response = await request(
        '/api/tenants/' + encodeURIComponent(fixture.tenantId) + '/remediations/status',
        { headers: { cookie } },
      );
      assert.equal(response.status, 200);
      const status = await response.json();
      assert.equal(status.state, fixture.state, 'Script state ' + fixture.state);
      assert.equal(
        status.permission.granted,
        fixture.state !== 'needs-permission',
        'Consent for script state ' + fixture.state,
      );
      if (fixture.state === 'active') {
        assert.equal(status.contentVerified, true);
        assert.ok(status.script.id);
        assert.ok(status.assignments.count > 0);
      }
    }
  },
);
