import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

test(
  'running-app visual fixture serves production modules, confirmation and waiting evidence then stops cleanly',
  { timeout: 90000 },
  async (t) => {
    const child = spawn(process.execPath, ['tools/serve-running-app-fixture.mjs'], {
      env: { ...process.env, RUNNING_APP_FIXTURE_PORT: '0' },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const lines = createInterface({ input: child.stdout });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    t.after(async () => {
      const kill = setTimeout(() => child.kill(), 30000);
      try {
        child.stdin.end('stop\n');
        assert.equal(await exited, 0, stderr);
      } finally {
        clearTimeout(kill);
        lines.close();
      }
    });
    const { url } = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(Error('Preview exited before startup: ' + stderr)));
      lines.on('line', (line) => {
        try {
          const data = JSON.parse(line);
          if (data.url) resolve(data);
        } catch {}
      });
    });
    const html = await (await fetch(url)).text();
    assert.match(html, /running-app-ui\.js/);
    assert.match(html, /update-health-ui\.js/);
    const data = await (await fetch(url + '/fixture-data')).json();
    assert.equal(data.issue.class, 'waiting');
    assert.equal(data.issue.deviceCount, 3);
    const body = {
      revision: data.setting.revision,
      expectedDirectoryId: data.tenant.directoryId,
      setting: { ...data.setting.setting, mode: 'prompt-close' },
    };
    const save = (payload) =>
      fetch(url + '/tenants/preview/running-app/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    assert.equal((await save(body)).status, 400, 'fixture exercises actual consent service');
    const saved = await (await save({ ...body, confirmClose: true })).json();
    assert.equal(saved.closeChosenName, 'Preview administrator');
    const preview = await (
      await fetch(url + '/running-app/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipe: data.recipe, settings: { deployMode: 'Silent' } }),
      })
    ).json();
    assert.equal(preview.settings.deployMode, 'Auto');
    assert.equal(preview.recipe.runningApp.update.timeoutAction, 'close');
  },
);
