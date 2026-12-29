import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cancelFixture } from './job-cancel-fixture.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

// A step is ticked only when this attempt reported it. Every path that ends in a build or an
// upload shows the steps it took and no other.

const at = Date.parse('2026-12-27T12:00:00Z');
const buildLines = ['prepare', 'verify', 'assemble', 'package', 'check'];

/** What a reader sees after each report, as "done, done > current > ahead, ahead". */
function watch(worker, id) {
  const seen = [],
    report = worker.progress.report.bind(worker.progress);
  worker.progress.report = (job, value) => {
    report(job, value);
    if (job.id === id && shown(worker, id) !== seen.at(-1)) seen.push(shown(worker, id));
  };
  return seen;
}
function shown(worker, id) {
  const job = worker.store.all('job').find((job) => job.id === id),
    { progress } = worker.progress.view(job);
  if (!progress) return 'nothing';
  const { steps, step } = progress,
    current = steps.indexOf(step);
  return [steps.slice(0, current), [step], steps.slice(current + 1)]
    .map((part) => part.join(', '))
    .join(' > ');
}
/** @param {any} f @param {string[]} lines @param {(input: any) => any} result */
const scripted = (f, lines, result) => {
  const actions = [];
  f.worker.runner = async (_root, action, input, _timeout, onProgress) => {
    actions.push(action);
    for (const step of lines) onProgress({ step });
    return result(input);
  };
  return actions;
};
async function finish(f, id) {
  await f.worker.dispatch();
  await f.worker.waitForBackground();
  assert.equal(f.worker.progress.running.size, 0, 'nothing is left when the job ends');
  return f.store.get('job', id);
}

/** An upload that Intune confirms; only the calls behind it are replaced. */
async function uploadFixture(t) {
  const f = await cancelFixture(t),
    app = f.graph.add(f.tenant.id, randomUUID(), 'Uploaded app'),
    configured = [];
  Object.assign(app, {
    '@odata.type': '#microsoft.graph.win32LobApp',
    committedContentVersion: '1',
    publishingState: 'published',
    displayVersion: f.release.version,
    installExperience: { runAsAccount: 'system' },
  });
  f.worker.publishedScripts = async () => undefined;
  f.worker.configurePublication = async (_tenant, publication) => {
    configured.push(shown(f.worker, job.id));
    return f.store.put('publication', { ...publication, configurationStatus: 'completed' });
  };
  const job = await f.upload();
  return { f, app, job, configured, seen: watch(f.worker, job.id) };
}

test('an upload names each step when it begins', async (t) => {
  const { f, app, job, configured, seen } = await uploadFixture(t);
  scripted(f, ['connect', 'create', 'upload', 'finish'], () => ({ appId: app.id }));
  const ended = await finish(f, job.id);
  assert.equal(ended.status, 'succeeded', ended.error);
  assert.deepEqual(seen, [
    ' > connect > ',
    'connect > create > ',
    'connect, create > upload > ',
    'connect, create, upload > finish > ',
    'connect, create, upload, finish > confirm > ',
    'connect, create, upload, finish, confirm > configure > ',
  ]);
  assert.deepEqual(configured, [seen.at(-1)]);
});

test('an upload that Intune already holds shows neither a new app nor a transfer', async (t) => {
  const { f, app, job, seen } = await uploadFixture(t);
  // The script connects, finds the app of an earlier attempt and returns it.
  scripted(f, ['connect'], () => ({ appId: app.id, detectionTransport: 'recover' }));
  const ended = await finish(f, job.id);
  assert.equal(ended.status, 'succeeded', ended.error);
  assert.deepEqual(seen, [
    ' > connect > ',
    'connect > confirm > ',
    'connect, confirm > configure > ',
  ]);
});

test('a reused publication is only confirmed', async (t) => {
  const { f, app, job, configured, seen } = await uploadFixture(t),
    actions = scripted(f, [], () => assert.fail('nothing is uploaded'));
  f.worker.inventory.publication = async () =>
    f.store.put('publication', {
      ...f.publication,
      appId: app.id,
      buildId: f.build.id,
      updatesOnly: false,
      directoryId: f.tenant.directoryId,
      configurationStatus: 'completed',
    });
  const ended = await finish(f, job.id);
  assert.equal(ended.status, 'succeeded', ended.error);
  assert.deepEqual(actions, []);
  assert.equal(seen[0], ' > confirm > ');
  assert.ok(
    [...seen, ...configured].every((view) => !/connect|create|upload|finish/.test(view)),
    seen.join('; '),
  );
});

test('a resumed configuration shows only itself', async (t) => {
  const { f, job, configured, seen } = await uploadFixture(t),
    actions = scripted(f, [], () => assert.fail('nothing is uploaded'));
  f.store.put('publication', {
    ...f.publication,
    createdAt: new Date(f.now() - 60000).toISOString(),
    directoryId: f.tenant.directoryId,
    updatesOnly: false,
    buildId: f.build.id,
    configurationStatus: 'pending',
  });
  f.store.put('job', {
    ...f.store.get('job', job.id),
    result: { publicationId: f.publication.id, appId: f.publication.appId },
    uploadAttempted: true,
    uploadDirectoryId: f.tenant.directoryId,
  });
  await finish(f, job.id);
  assert.deepEqual(actions, []);
  assert.deepEqual(configured, [' > configure > ']);
  assert.deepEqual(seen, configured);
});

/** Runs the job without the dispatcher, as an update of the content of an existing app. */
async function replacementFixture(t) {
  const f = await packageRevisionFixture({ now: () => at });
  t.after(() => f.store.close());
  const job = await f.queue();
  return {
    f,
    job,
    seen: watch(f.worker, job.id),
    run: async () => {
      await f.worker.run(f.store.get('job', job.id));
      assert.equal(f.worker.progress.running.size, 0, 'also without the dispatcher');
      return f.store.get('job', job.id);
    },
  };
}

test('a package update creates no app', async (t) => {
  const { f, seen, run } = await replacementFixture(t);
  scripted(f, ['connect', 'upload', 'finish'], (input) => f.runner('.', 'StageUpdate', input));
  assert.equal((await run()).status, 'succeeded');
  assert.deepEqual(seen, [
    ' > connect > ',
    'connect > upload > ',
    'connect, upload > finish > ',
    'connect, upload, finish > confirm > ',
  ]);
});

test('a package update whose content is already in Intune shows no transfer', async (t) => {
  const { f, seen, run } = await replacementFixture(t);
  scripted(f, ['connect'], (input) => f.runner('.', 'StageUpdate', input));
  assert.equal((await run()).status, 'succeeded');
  assert.deepEqual(seen, [' > connect > ', 'connect > confirm > ']);
});

test('a package update that continues after a restart shows only what is left', async (t) => {
  const { f, job, seen, run } = await replacementFixture(t),
    staged = await f.runner('.', 'StageUpdate', {}),
    actions = scripted(f, [], () => assert.fail('nothing is uploaded again'));
  f.store.put('job', {
    ...f.store.get('job', job.id),
    uploadAttempted: true,
    stagedUpdate: staged,
    stagingCompletedAt: new Date(at).toISOString(),
  });
  const ended = await run();
  assert.equal(ended.status, 'succeeded', ended.error);
  assert.deepEqual(actions, []);
  assert.deepEqual(seen, [' > confirm > ']);
});

test('a package update that only waits for its activation shows only that', async (t) => {
  const { f, job, seen, run } = await replacementFixture(t),
    staged = await f.runner('.', 'StageUpdate', {}),
    actions = scripted(f, [], () => assert.fail('nothing is uploaded again'));
  f.store.put('job', {
    ...f.store.get('job', job.id),
    uploadAttempted: true,
    stagedUpdate: staged,
    activationAttemptedAt: new Date(at).toISOString(),
  });
  await run();
  assert.deepEqual(actions, []);
  assert.deepEqual(seen, [' > confirm > ']);
});

test('a build names the steps ahead once no existing package fits', async (t) => {
  const f = await cancelFixture(t);
  f.recipe.source = 'evergreen';
  const job = f.worker.enqueue(
      'build',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        recipe: f.recipe,
        release: f.release,
        settings: f.tenant.settings,
        forceBuild: true,
      },
      'operator',
    ),
    seen = watch(f.worker, job.id),
    actions = scripted(f, ['prepare', 'download', ...buildLines.slice(1)], (input) =>
      f.runner('.', 'Build', input),
    );
  const ended = await finish(f, job.id);
  assert.equal(ended.status, 'succeeded', ended.error);
  assert.deepEqual(actions, ['Build']);
  assert.deepEqual(seen, [
    ' > prepare > ',
    ' > prepare > download, verify, assemble, package, check',
    'prepare > download > verify, assemble, package, check',
    'prepare, download > verify > assemble, package, check',
    'prepare, download, verify > assemble > package, check',
    'prepare, download, verify, assemble > package > check',
    'prepare, download, verify, assemble, package > check > ',
  ]);
});

test('a reused package shows no build', async (t) => {
  const f = await cancelFixture(t),
    sha256 = 'A'.repeat(64),
    payload = {
      recipeId: f.recipe.id,
      recipe: f.recipe,
      release: { ...f.release, sha256 },
      settings: f.tenant.settings,
    };
  scripted(f, buildLines, async (input) => ({
    ...(await f.runner('.', 'Build', input)),
    installerSha256: sha256,
    installerBytes: 1,
    installerFacts: { type: 'msi', modules: ['powershell/Architecture.ps1'] },
  }));
  const first = await finish(f, f.worker.enqueue('build', f.tenant.id, payload, 'operator').id);
  assert.equal(first.status, 'succeeded', first.error);
  const actions = scripted(f, [], () => assert.fail('nothing is built')),
    job = f.worker.enqueue('build', f.tenant.id, payload, 'operator'),
    seen = watch(f.worker, job.id);
  let inspected;
  const check = f.worker.installerVersionGate.check.bind(f.worker.installerVersionGate);
  f.worker.installerVersionGate.check = (...args) => {
    inspected = shown(f.worker, job.id);
    return check(...args);
  };
  const ended = await finish(f, job.id);
  assert.equal(ended.result?.reused, true, ended.error);
  assert.deepEqual(actions, []);
  assert.deepEqual([...seen, inspected], [' > prepare > ', ' > prepare > ']);
});

test('a build that is tried again starts its list from the beginning', async (t) => {
  const f = await cancelFixture(t),
    job = f.worker.enqueue(
      'build',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        recipe: f.recipe,
        release: f.release,
        settings: f.tenant.settings,
        forceBuild: true,
      },
      'operator',
    ),
    seen = watch(f.worker, job.id);
  scripted(f, ['prepare', 'download'], () => {
    throw Error('The first attempt stopped.');
  });
  const first = await finish(f, job.id);
  f.store.put('job', {
    ...first,
    status: 'queued',
    startedAt: undefined,
    finishedAt: undefined,
    notBefore: undefined,
    retry: first.retry && { ...first.retry, state: undefined },
  });
  seen.length = 0;
  scripted(f, buildLines, (input) => f.runner('.', 'Build', input));
  const ended = await finish(f, job.id);
  assert.equal(ended.status, 'succeeded', ended.error);
  // This attempt got its installer without a download, so none is ticked.
  assert.equal(seen.at(-1), 'prepare, verify, assemble, package > check > ');
});
