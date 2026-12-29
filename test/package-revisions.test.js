import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { discoveryKey } from '../server/domain.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';
test(
  'PowerShell stages content with real Intune rule validation and resumes committed checkpoints',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('factory-update-ps-'),
      r = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/package-update-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PACKAGE_UPDATE_PASSED/);
  },
);

test('rebuilt content replaces one publication, retaining app ID, assignments, relationships and metadata', async () => {
  const f = await packageRevisionFixture();
  try {
    const assignments = structuredClone(f.graph.assignments),
      relations = structuredClone(f.graph.relations),
      job = await f.queue();
    await f.worker.run(job);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(f.graph.appsByTenant.size, 1);
    assert.deepEqual(f.graph.assignments, assignments);
    assert.deepEqual(f.graph.relations, relations);
    assert.equal(f.app.notes, 'Keep these notes');
    assert.equal(f.app.committedContentVersion, '2');
    assert.equal(
      Buffer.from(f.app.detectionRules[0].scriptContent, 'base64').toString(),
      'detection',
    );
    assert.equal(
      Buffer.from(f.app.requirementRules[0].scriptContent, 'base64').toString(),
      'new-requirement',
    );
    const pub = f.store.get('publication', f.publication.id);
    assert.equal(pub.appId, f.app.id);
    assert.equal(pub.buildId, f.build.id);
    assert.equal(pub.buildHistory[0].buildId, f.old.id);
    assert.equal(pub.publishedDetectionSha256, f.build.detectionSha256.toLowerCase());
    assert.ok(done.stagedUpdate);
    assert.equal(f.calls[0].action, 'StageUpdate');
  } finally {
    f.store.close();
  }
});
for (const legacy of [false, true])
  test(`installation content refresh preserves external applicability rules with ${legacy ? 'previously staged' : 'fresh'} content`, async (t) => {
    const now = () => Date.UTC(2026, 11, 12);
    const f = await packageRevisionFixture({ now });
    t.after(() => f.store.close());
    f.store.put('publication', { ...f.publication, updatesOnly: false });
    f.app.requirementRules = [
      {
        '@odata.type': '#microsoft.graph.win32LobAppRegistryRequirement',
        keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Fixture',
        detectionType: 'exists',
      },
    ];
    const originalRules = structuredClone(f.app.requirementRules);
    let job = await f.queue();
    if (legacy) {
      // A prior worker has staged the bytes and saved its old activation body.
      const staged = await f.runner(null, 'StageUpdate', {});
      staged.patch.requirementRules = [];
      job = f.store.put('job', {
        ...job,
        stagedUpdate: staged,
        stagingCompletedAt: new Date(now()).toISOString(),
        uploadAttempted: true,
      });
    }
    await f.worker.run(job);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(f.app.committedContentVersion, '2');
    assert.deepEqual(f.app.requirementRules, originalRules);
    assert.equal(Object.hasOwn(done.stagedUpdate.patch, 'requirementRules'), false);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(Object.hasOwn(f.graph.writes[0].body, 'requirementRules'), false);
  });

for (const mode of ['preserve', 'ambiguous', 'dropped']) {
  test(`update-only content refresh accounts for every Intune requirement (${mode})`, async (t) => {
    const f = await packageRevisionFixture({ now: () => Date.UTC(2026, 11, 12) });
    t.after(() => f.store.close());
    const staged = await f.runner(null, 'StageUpdate', { updatesOnly: true });
    const newRule = staged.patch.requirementRules[0];
    const oldRule = { ...newRule, scriptContent: Buffer.from('requirement').toString('base64') };
    const custom = {
      ...newRule,
      displayName: 'Device readiness',
      scriptContent: Buffer.from('fixture-only external script').toString('base64'),
    };
    const file = {
      '@odata.type': '#microsoft.graph.win32LobAppFileSystemRequirement',
      path: 'C:/Fixture',
      fileOrFolderName: 'config.xml',
      detectionType: 'exists',
    };
    oldRule.detectionValue = 'True';
    if (mode === 'ambiguous') oldRule.runAs32Bit = true;
    f.app.requirementRules = [custom, oldRule, file];
    const request = f.graph.request;
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[2] === 'PATCH') {
        // The service can return a different order than the activation body.
        f.app.requirementRules.reverse();
        for (const r of f.app.requirementRules)
          if (r.detectionType === 'boolean') r.detectionValue = 'True';
        if (mode === 'dropped')
          f.app.requirementRules = f.app.requirementRules.filter(
            (rule) => rule.displayName !== custom.displayName,
          );
      }
      return result;
    };
    const job = await f.queue();
    await f.worker.run(job);
    const done = f.store.get('job', job.id);
    assert.ok(!JSON.stringify(done.stagedUpdate).includes(custom.scriptContent));
    if (mode === 'preserve') {
      assert.equal(done.status, 'succeeded', done.error);
      assert.equal(f.app.requirementRules.length, 3);
      for (const required of [custom, file, newRule])
        assert.deepEqual(
          f.app.requirementRules.find((rule) => rule.displayName === required.displayName),
          required.detectionType === 'boolean' ? { ...required, detectionValue: 'True' } : required,
        );
    } else {
      assert.notEqual(done.status, 'succeeded');
      assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
      if (mode === 'ambiguous') {
        assert.match(done.error, /requirement.*review/i);
        assert.equal(f.graph.writes.length, 0);
      } else {
        assert.equal(f.graph.writes.length, 1);
      }
    }
  });
}

test('updates reject changed assignments before upload and retain original content', async () => {
  const f = await packageRevisionFixture();
  try {
    const job = await f.queue();
    f.graph.assignments.get(f.tenant.id + ':' + f.app.id)[0].intent = 'available';
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /changed after review/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.app.committedContentVersion, '1');
    await f.service.cancel(f.tenant, job.id);
    assert.equal(f.store.get('job', job.id).status, 'cancelled');
  } finally {
    f.store.close();
  }
});
test('updates recheck changes during staging and preserve old active package', async () => {
  const f = await packageRevisionFixture();
  try {
    const runner = f.worker.runner;
    f.worker.runner = async (...args) => {
      const result = await runner(...args);
      f.app.installCommandLine = 'edited externally';
      return result;
    };
    const job = await f.queue();
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.match(failed.error, /changed during upload/);
    assert.equal(f.app.committedContentVersion, '1');
    assert.ok(failed.stagedUpdate);
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
  } finally {
    f.store.close();
  }
});
test('a disconnected replacement waits without activating and resumes from its staged content', async () => {
  let now = Date.UTC(2026, 10, 27);
  const f = await packageRevisionFixture({ now: () => now });
  try {
    const runner = f.worker.runner;
    f.worker.runner = async (...args) => {
      const result = await runner(...args);
      f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
      return result;
    };
    const job = await f.queue();
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.status, 'queued', waiting.error);
    assert.equal(waiting.code, 'WRITE_CONNECTION_WAIT');
    assert.ok(waiting.stagedUpdate);
    assert.equal(f.graph.writes.length, 0);
    assert.equal(f.app.committedContentVersion, '1');
    now = Date.parse(waiting.notBefore);
    await f.service.recovery.sweep();
    assert.equal(f.store.get('job', job.id).status, 'queued');
    f.store.put('tenant', { ...f.tenant, connectionStatus: 'untested' });
    await f.worker.run(waiting);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.calls.length, 1);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.app.committedContentVersion, '2');
  } finally {
    f.store.close();
  }
});
test('lost activation response resumes by verifying same content without reuploading or duplicating history', async () => {
  const f = await packageRevisionFixture({ now: () => Date.UTC(2026, 11, 12) });
  try {
    const extra = {
      '@odata.type': '#microsoft.graph.win32LobAppRegistryRequirement',
      keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Fixture',
      detectionType: 'exists',
    };
    f.app.requirementRules = [extra];
    const request = f.graph.request;
    let lose = true;
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[2] === 'PATCH' && lose) {
        lose = false;
        throw Error('Connection lost after activation');
      }
      return result;
    };
    const job = await f.queue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'failed');
    assert.equal(f.app.committedContentVersion, '2');
    await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'recovered', done.error);
    assert.ok(f.app.requirementRules.some((rule) => rule.keyPath === extra.keyPath));
    assert.equal(f.calls.length, 1);
    assert.equal(f.graph.writes.length, 1);
    assert.equal(f.store.get('publication', f.publication.id).buildHistory.length, 1);
  } finally {
    f.store.close();
  }
});
test('update review is tenant scoped, idempotent, and prevents concurrent tasks', async () => {
  const f = await packageRevisionFixture();
  try {
    await assert.rejects(
      f.service.preview({ ...f.tenant, id: randomUUID() }, f.build.id, f.publication.id),
      /not found/,
    );
    const preview = await f.service.preview(f.tenant, f.build.id, f.publication.id),
      input = {
        publicationId: f.publication.id,
        revision: preview.revision,
        requestId: randomUUID(),
      };
    const job = await f.service.queue(f.tenant, f.build.id, input, 'operator', 'operator');
    assert.equal(
      (await f.service.queue(f.tenant, f.build.id, input, 'operator', 'operator')).id,
      job.id,
    );
    await assert.rejects(
      f.service.queue(
        f.tenant,
        f.build.id,
        { ...input, revision: '0'.repeat(64) },
        'operator',
        'operator',
      ),
      /already used/,
    );
    assert.throws(() => f.service.assertAvailable(f.tenant.id, f.app.id), /Finish/);
    await assert.rejects(f.queue(), /Another task/);
  } finally {
    f.store.close();
  }
});
test('build corruption and changed customer connections cannot activate content', async () => {
  for (const mode of ['corrupt', 'connection']) {
    const f = await packageRevisionFixture();
    try {
      const job = await f.queue();
      if (mode === 'corrupt') writeFileSync(f.build.packagePath, 'tampered');
      else f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
      await f.worker.run(job);
      const outcome = f.store.get('job', job.id);
      assert.equal(outcome.status, 'failed');
      if (mode === 'connection') {
        assert.equal(outcome.code, 'WRITE_DIRECTORY_REVIEW');
        assert.match(outcome.error, /review the deployment again/i);
      }
      assert.equal(f.app.committedContentVersion, '1');
      assert.equal(f.calls.length, 0);
    } finally {
      f.store.close();
    }
  }
});
test('rebuild uses saved inputs, rejects stale review, and force bypasses valid reuse', async () => {
  const f = await packageRevisionFixture();
  try {
    const { all } = f.store;
    f.store.all = (kind, ...scope) => {
      // The scheduler asks for each open issue. Reading every build each time held up the server.
      assert.notEqual(kind, 'build', 'a preview reads only the builds of its own profile');
      return all.call(f.store, kind, ...scope);
    };
    const preview = f.service.rebuildPreview(f.tenant, f.recipe.id);
    f.store.all = all;
    assert.equal(preview.current, true);
    const job = f.service.rebuild(
      f.tenant,
      f.recipe.id,
      { revision: preview.revision, force: true },
      'operator',
      'operator',
    );
    await f.worker.run(job);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result.reused, undefined);
    assert.equal(f.calls[0].action, 'Build');
    assert.equal(
      f.store.get('build', done.result.buildId).settings.companyName,
      'Current branding',
    );
    assert.equal(f.app.committedContentVersion, '1');
    f.store.put('recipe', { ...f.recipe, installArgs: '/different' });
    assert.throws(
      () =>
        f.service.rebuild(
          f.tenant,
          f.recipe.id,
          { revision: preview.revision },
          'operator',
          'operator',
        ),
      /changed/,
    );
  } finally {
    f.store.close();
  }
});
test('C8 retry routes cannot merge replacements sharing a historical empty publication key', async (t) => {
  const now = () => Date.UTC(2026, 11, 7, 21, 20);
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  const original = await f.queue();
  const requested = f.store.put('job', {
    ...original,
    status: 'failed',
    payload: { ...original.payload, publicationKey: undefined },
  });
  const unrelated = f.store.put('job', {
    ...requested,
    id: randomUUID(),
    status: 'queued',
    payload: {
      ...requested.payload,
      recipeId: randomUUID(),
      replacement: {
        ...requested.payload.replacement,
        appId: randomUUID(),
        requestId: randomUUID(),
      },
    },
  });
  const c = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    password: 'Fixture password 2026!',
    now,
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Fixture password 2026!' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const session = await (await fetch(base + '/session', { headers: { cookie } })).json();
  const send = (route) =>
    fetch(`${base}/tenants/${f.tenant.id}/jobs/${requested.id}/${route}`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
      body: '{}',
    });
  assert.equal((await send('retry')).status, 409);
  const continued = await send('continue-update');
  assert.equal(continued.status, 202);
  assert.equal((await continued.json()).id, requested.id);
  assert.equal(f.store.get('job', unrelated.id).status, 'queued');
  assert.equal(f.store.all('job', f.tenant.id).length, 2);
});

test('package revision endpoints enforce sign-in, CSRF and read-only operator permissions', async () => {
  const f = await packageRevisionFixture(),
    c = createApplication({
      store: f.store,
      dataDir: f.data,
      graph: f.graph,
      runner: f.runner,
      password: 'Fixture password 2026!',
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`,
      path = `/tenants/${f.tenant.id}/recipes/${f.recipe.id}/rebuild`;
    assert.equal(
      (
        await fetch(base + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      401,
    );
    f.store.put('user', {
      id: 'reader',
      name: 'Reader',
      role: 'viewer',
      tenantIds: [f.tenant.id],
      passwordHash: passwordHash('Fixture password 2026!'),
    });
    const login = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'reader', password: 'Fixture password 2026!' }),
      }),
      cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.equal(login.status, 200);
    const session = await (await fetch(base + '/session', { headers: { cookie } })).json();
    assert.equal((await fetch(base + path + '-preview', { headers: { cookie } })).status, 200);
    assert.equal(
      (
        await fetch(base + path, {
          method: 'POST',
          headers: { cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
          body: '{}',
        })
      ).status,
      403,
    );
  } finally {
    await new Promise((r) => server.close(r));
    f.store.close();
  }
});
test('validation policy is checked again after upload, before activation', async () => {
  const f = await packageRevisionFixture();
  try {
    const job = await f.queue(),
      runner = f.worker.runner;
    f.worker.runner = async (...args) => {
      const result = await runner(...args);
      f.worker.readiness.assertPublish = () => {
        throw Error('Validation now required');
      };
      return result;
    };
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'failed');
    assert.equal(f.app.committedContentVersion, '1');
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});
test('content verification accepts Graph architecture flag ordering and preserved custom script references block preview', async () => {
  const f = await packageRevisionFixture();
  try {
    f.app.activeInstallScript = { id: randomUUID() };
    await assert.rejects(f.queue(), /Intune-hosted/);
    delete f.app.activeInstallScript;
    const runner = f.worker.runner;
    f.worker.runner = async (...args) => {
      const value = await runner(...args);
      value.patch.allowedArchitectures = 'x64,x86';
      return value;
    };
    const request = f.graph.request;
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (result.allowedArchitectures) result.allowedArchitectures = 'x86, x64';
      return result;
    };
    const job = await f.queue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'succeeded', f.store.get('job', job.id).error);
  } finally {
    f.store.close();
  }
});

test('a same-version legacy Appx rebuild carries its published format and blocks missing evidence', async () => {
  const f = await packageRevisionFixture({ now: () => Date.UTC(2026, 10, 30) });
  try {
    const recipe = f.store.put('recipe', {
      ...f.recipe,
      source: 'manual',
      manualType: 'msix',
      manualVersion: f.release.version,
      manualUrl: 'https://example.com/download',
      manualSha256: 'A'.repeat(64),
    });
    const release = f.store.put('release', {
      ...f.release,
      type: 'msix',
      uri: recipe.manualUrl,
      discoveryKey: discoveryKey(recipe),
    });
    f.store.put('build', { ...f.old, recipe, release });
    const preview = f.service.rebuildPreview(f.tenant, recipe.id);
    const job = f.service.rebuild(
      f.tenant,
      recipe.id,
      { revision: preview.revision, force: true },
      'fixture',
      'operator',
    );
    assert.equal(job.payload.release.expectedPackageFormat, 'standalone');
    f.store.remove('build', f.old.id);
    assert.throws(() => f.service.rebuildPreview(f.tenant, recipe.id), {
      code: 'PACKAGE_FORMAT_CHANGED',
    });
  } finally {
    f.store.close();
  }
});
