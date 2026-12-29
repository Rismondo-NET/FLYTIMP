import { runtimeSkip } from './runtime.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { bridge } from '../server/bridge.js';
import { JobProgress, guarded, progressReader, readProgressLine } from '../server/job-progress.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

const good = 'FACTORY_RESULT:{"ok":true,"result":{"appId":"app"}}\n';
const line = (value) => `FACTORY_PROGRESS:${JSON.stringify(value)}\n`;

/** Runs bridge() against a child that writes exactly these chunks. */
async function run(t, chunks, { code = 0, onProgress } = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {},
  });
  const mocked = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  const seen = [];
  try {
    const result = bridge('.', 'Publish', {}, 10000, (report) => {
      seen.push(report);
      onProgress?.(report);
    });
    result.catch(() => {});
    for (const chunk of chunks) {
      child.stdout.write(chunk);
      await new Promise((resolve) => setImmediate(resolve));
    }
    child.stdout.end();
    child.stderr.end();
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', code);
    return { result: await result, seen };
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

test('a progress line carries a known step and two numbers, and nothing else leaves the server', () => {
  const read = (value) => readProgressLine('FACTORY_PROGRESS:' + value);
  assert.deepEqual(read('{"step":"upload","done":6,"total":96}'), {
    step: 'upload',
    done: 6,
    total: 96,
  });
  const rich = read(
    '{"step":"download","done":1,"url":"https://store.example/f?sig=SECRET","path":"C:\\\\x"}',
  );
  assert.deepEqual(Object.keys(rich), ['step', 'done', 'total']);
  assert.doesNotMatch(JSON.stringify(rich), /SECRET|store|path/);
  for (const size of ['-1', '1.5', '1e400', '"5"', 'true', 'null', '[1]', '9007199254740993'])
    assert.equal(read(`{"step":"upload","done":${size}}`).done, undefined, size);
  for (const bad of [
    '{"step":"https://store.example/?sig=SECRET"}',
    '{"step":"constructor"}',
    '{"step":["upload"]}',
    '{"done":1}',
    'null',
    '"upload"',
    '[]',
    '{"step":"upload"',
    '',
    `{"step":"upload","note":"${'x'.repeat(300)}"}`,
  ])
    assert.equal(read(bad), null, bad);
});

test('the reader finds the same lines however the output is cut', () => {
  const text =
    'FACTORY_ note\r\n' +
    line({ step: 'prepare' }).replace('\n', '\r\n') +
    'plain\n\nx FACTORY_PROGRESS:{"step":"upload"}\n' +
    line({ step: 'verify' }).replace('\n', '\r') +
    good +
    'FACTORY_PROGRESS:{"step":"check"}';
  for (let length = 1; length <= text.length; length++) {
    const steps = [],
      read = progressReader(({ step }) => steps.push(step));
    for (let at = 0; at < text.length; at += length) read(text.slice(at, at + length));
    assert.deepEqual(steps, ['prepare', 'verify'], `cut every ${length}`);
  }
});

for (const [name, chunks, steps] of [
  ['none at all', [good], []],
  ['well-formed', [line({ step: 'connect' }), good], ['connect']],
  ['split across chunks', ['FACTORY_PRO', 'GRESS:{"step":"con', 'nect"}', '\nFACT', 'ORY_RESULT:', good.slice(15)], ['connect']], // prettier-ignore
  ['malformed', ['FACTORY_PROGRESS:{"step":\nFACTORY_PROGRESS:\n' + good], []],
  ['mixed with other output', ['note\n' + line({ step: 'upload', done: 1, total: 2 }) + 'WARNING: x\n' + good], ['upload']], // prettier-ignore
  ['after the result line', [good + line({ step: 'finish' })], ['finish']],
  ['cut off after the result line', [good + 'FACTORY_PROGRESS:{"st'], []],
])
  test(`progress never changes a result: ${name}`, async (t) => {
    const { result, seen } = await run(t, chunks);
    assert.deepEqual(result, { appId: 'app' });
    assert.deepEqual(
      seen.map(({ step }) => step),
      steps,
    );
  });

test('the check of the result sees the whole output, progress lines included', async (t) => {
  const progress = 'FACTORY_PROGRESS:{"step":"upload","done":1,"total":2}',
    result = good.trimEnd(),
    limit = 8 * 1024 * 1024;
  const verdict = (chunks, onProgress) =>
    run(t, chunks, { onProgress }).then(
      ({ result }) => JSON.stringify(result),
      (error) => error.message,
    );
  for (const [lines, expected] of [
    [[progress, result], /^\{"appId":"app"\}$/],
    [[result, progress], /^\{"appId":"app"\}$/],
    [[progress, result, result], /ambiguous/],
    [[result, progress, result], /ambiguous/],
    [['FACTORY_PROGRESS:{"note":"FACTORY_RESULT:{}"}', result], /ambiguous/],
    [[progress + result], /ambiguous/],
    [[progress, 'note'], /^Worker failed \(0\): note\s*$/],
  ])
    for (const end of ['\r\n', '\r', '\n']) {
      const text = lines.map((value) => value + end).join('');
      for (let at = 0; at < text.length; at++) {
        const chunks = at ? [text.slice(0, at), text.slice(at)] : [text];
        assert.match(await verdict(chunks), expected, JSON.stringify([end, lines.length, at]));
      }
    }
  const full = good + ' '.repeat(limit - good.length);
  assert.equal(await verdict([full]), '{"appId":"app"}');
  for (const more of ['F', 'FACTORY_PROGRESS', 'x' + progress])
    assert.match(await verdict([full, more]), /Worker output limit exceeded/);
  // Progress before a result of the largest size leaves it all its space.
  assert.equal(await verdict([(progress + '\r\n').repeat(5000), full]), '{"appId":"app"}');
  assert.match(
    await verdict([(progress + '\n').repeat(320000)]),
    /Worker output limit exceeded/,
    'a flood ends as well',
  );
});

test('progress never changes a result: a failing listener and a failing job', async (t) => {
  const { result } = await run(t, [line({ step: 'connect' }), good], {
    onProgress() {
      throw Error('listener');
    },
  });
  assert.deepEqual(result, { appId: 'app' });
  await assert.rejects(
    run(
      t,
      [
        line({ step: 'connect' }),
        'FACTORY_RESULT:{"ok":false,"error":"Refused","uploadAttempted":false}\n',
        line({ step: 'upload' }),
      ],
      { code: 1 },
    ),
    (error) => error.message === 'Refused' && error.uploadAttempted === false,
  );
  // Progress alone is no result, and it does not end up in the error text.
  await assert.rejects(run(t, [line({ step: 'connect' })], { code: 3 }), (error) => {
    assert.match(error.message, /^Worker failed \(3\)/);
    assert.doesNotMatch(error.message, /FACTORY_PROGRESS/);
    return true;
  });
  // The output limit still holds for everything else.
  await assert.rejects(
    run(t, [line({ step: 'connect' }), 'x'.repeat(9 * 1024 * 1024)]),
    /Worker output limit exceeded/,
  );
});

const engines = ['powershell.exe', 'pwsh'].map((engine) => ({
  engine,
  skip:
    spawnSync(engine, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      windowsHide: true,
    }).error?.code === 'ENOENT' && 'PowerShell engine is not installed',
}));

/** Runs the real entry point; only the packaging or upload work behind it is replaced. */
async function runScripts(t, engine, action, files, payload, seen = []) {
  const root = tempDir('job-progress-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  for (const file of ['Invoke-Factory.ps1', 'IntuneCulture.ps1'])
    copyFileSync(resolve('powershell', file), join(scripts, file));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(scripts, name), text);
  const saved = process.env.FACTORY_POWERSHELL;
  process.env.FACTORY_POWERSHELL = engine;
  try {
    const result = await bridge(root, action, payload(root), 60000, (report) =>
      seen.push({ ...report, at: performance.now() }),
    );
    return { result, seen, steps: seen.map(({ step }) => step) };
  } finally {
    if (saved === undefined) delete process.env.FACTORY_POWERSHELL;
    else process.env.FACTORY_POWERSHELL = saved;
  }
}
const pinnedUpload =
  'runtime/Modules/IntuneWin32App/1.5.0/Private/Invoke-AzureStorageBlobUpload.ps1';
// Two whole parts of 6 MiB and a smaller one.
const uploadBytes = 13 * 1024 * 1024;
const quoted = (file) => `'${resolve(file).replaceAll("'", "''")}'`;

for (const { engine, skip } of engines) {
  test(
    `${engine}: a build announces its steps around the unchanged packaging functions`,
    { skip },
    async (t) => {
      const size = 3 * 1024 * 1024;
      const server = createServer(async (_request, response) => {
        response.writeHead(200, { 'Content-Length': size });
        for (let part = 0; part < 6; part++) {
          response.write(Buffer.alloc(size / 6, 1));
          await new Promise((done) => setTimeout(done, 450));
        }
        response.end();
      });
      await new Promise((done) => server.listen(0, '127.0.0.1', done));
      t.after(() => server.close());
      const { result, seen, steps } = await runScripts(
        t,
        engine,
        'Build',
        {
          // The real functions run; only the guard for public HTTPS hosts lets the local server pass.
          'Factory.Core.ps1': `. ${quoted('powershell/Factory.Core.ps1')}
function Resolve-FactoryDownloadUri([string]$Url){[uri]$Url}
function Assert-FactoryPublicHost([string]$HostName){}
function Get-FactoryArchitectureEvidence($Recipe,$Release,[string]$Installer,[string]$VerifiedHash='',$Msix=$null){@{hash=$VerifiedHash;msix=$Msix}}
function Set-FactoryCodeSignatures($Profile,[string]$Source,[string[]]$AdditionalFiles){@{enabled=$Profile.enabled;files=$AdditionalFiles}}
function Invoke-FactoryBuild($Job,$InstallerFiles){
    $file=Join-Path $Job.folder 'Installer.exe'
    Receive-FactoryFile $Job.url $file @('127.0.0.1')
    $hash=Get-FactoryLockedInstallerHash $file $InstallerFiles
    $evidence=Get-FactoryArchitectureEvidence 1 2 $file $hash -Msix $null
    $icon=Join-Path $Job.folder 'Icon.png'
    Receive-FactoryFile $Job.url $icon @('127.0.0.1') 9999999 'Icon'
    $signing=Set-FactoryCodeSignatures $Job.signing $Job.folder @('one','two')
    $before=@(Get-FactorySourceManifest $Job.folder $InstallerFiles.hashes)
    $after=@(Get-FactorySourceManifest $Job.folder $InstallerFiles.hashes)
    @{hash=$hash;evidence=$evidence;signing=$signing;before=$before.Count;after=$after.Count}
}`,
        },
        (root) => {
          const folder = join(root, 'package');
          mkdirSync(folder);
          return {
            url: `http://127.0.0.1:${server.address().port}/`,
            folder,
            signing: { enabled: true },
          };
        },
      );
      const hash = createHash('sha256').update(Buffer.alloc(size, 1)).digest('hex').toUpperCase();
      assert.deepEqual(result, {
        hash,
        evidence: { hash, msix: null },
        signing: { enabled: true, files: ['one', 'two'] },
        before: 2,
        after: 2,
      });
      assert.deepEqual(
        steps.filter((step, index) => step !== steps[index - 1]),
        ['prepare', 'download', 'verify', 'assemble', 'sign', 'package', 'check'],
      );
      const sizes = seen.filter(({ step, done }) => step === 'download' && done !== undefined);
      assert.ok(sizes.length >= 1, 'the growing file was read');
      for (const { done, total } of sizes) assert.ok(total === size && done > 0 && done <= size);
      for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i].at - sizes[i - 1].at > 700);
    },
  );

  test(
    `${engine}: an unsigned build skips the signing step and a failure keeps its error`,
    { skip },
    async (t) => {
      const core = (body) => ({
        'Factory.Core.ps1': `function Set-FactoryCodeSignatures($Profile,[string]$Source,[string[]]$AdditionalFiles){if($Profile.fail){$e=[Exception]::new('Signing refused');$e.Data['FactoryCode']='SIGNING_REFUSED';throw $e};@{enabled=$false}}
function New-FactoryBuild($Job){${body}}`,
      });
      const quiet = await runScripts(
        t,
        engine,
        'Build',
        core('Set-FactoryCodeSignatures $Job.signing "x" @()'),
        () => ({ signing: { enabled: false } }),
      );
      assert.deepEqual(quiet.result, { enabled: false });
      assert.deepEqual(quiet.steps, ['prepare']);
      await assert.rejects(
        runScripts(
          t,
          engine,
          'Build',
          core('Set-FactoryCodeSignatures $Job.signing "x" @()'),
          () => ({
            signing: { enabled: true, fail: true },
          }),
        ),
        (error) => error.message === 'Signing refused' && error.code === 'SIGNING_REFUSED',
      );
    },
  );

  test(
    `${engine}: a refused architecture starts neither the next build step nor a new app`,
    { skip },
    async (t) => {
      for (const [action, check, call] of [
        ['Build', 'Get-FactoryArchitectureEvidence', 'New-FactoryBuild($Job)'],
        ['Publish', 'Get-FactoryPublicationArchitecture', 'Publish-FactoryBuild($Job)'],
      ]) {
        const seen = [],
          code = `function ${check}($Value){if($Value){throw 'Architecture refused'};'x64'}
function ${call}{@{architecture=(${check} $Job.refuse)}}`,
          files = { 'Factory.Core.ps1': code, 'Factory.Operations.ps1': code };
        const { result, steps } = await runScripts(t, engine, action, files, () => ({
          refuse: false,
        }));
        assert.deepEqual(result, { architecture: 'x64' });
        assert.equal(steps.at(-1), action === 'Build' ? 'assemble' : 'create');
        await assert.rejects(
          runScripts(t, engine, action, files, () => ({ refuse: true }), seen),
          /Architecture refused/,
        );
        assert.deepEqual(
          seen.map(({ step }) => step),
          action === 'Build' ? ['prepare'] : [],
        );
      }
    },
  );

  test(
    `${engine}: the upload of the pinned Intune module reports its parts and its end`,
    { skip: skip || runtimeSkip(pinnedUpload) },
    async (t) => {
      for (const action of ['Publish', 'StageUpdate']) {
        const { result, seen, steps } = await runScripts(
          t,
          engine,
          action,
          {
            'Factory.Core.ps1': '',
            // The module's own function runs. Only the requests to Azure are replaced.
            'Upload.psm1': `. ${quoted(pinnedUpload)}
$script:sent=0
function Invoke-AzureStorageBlobUploadChunk($StorageUri,$ChunkID,$Bytes){$script:sent+=$Bytes.Length;Start-Sleep -Milliseconds 400}
function Invoke-AzureStorageBlobUploadFinalize($StorageUri,$ChunkID){
    [Console]::Out.WriteLine('finalizing')
    Write-Progress -Activity 'Something else' -Id 7 -Status 'https://store.example/?sig=SECRET' -CurrentOperation x
}
function Send-Upload([string]$Path){
    $Global:AccessToken=@{ExpiresOn='2099-01-01T00:00:00Z'}
    Invoke-AzureStorageBlobUpload -StorageUri 'https://store.example/' -FilePath $Path -Resource 'x'
    $script:sent
}
Export-ModuleMember -Function Send-Upload`,
            'Factory.Operations.ps1': `function Get-FactoryPublicationArchitecture($Build){'x64'}
function Connect-FactoryGraph($Credentials){}
function Publish-FactoryBuild($Job){
    Connect-FactoryGraph 1
    Import-Module (Join-Path $PSScriptRoot 'Upload.psm1') -Force
    @{architecture=(Get-FactoryPublicationArchitecture $Job.build);sent=(Send-Upload $Job.path)}
}`,
            'PackageUpdate.ps1':
              'function Stage-FactoryPackageUpdate($Job){Publish-FactoryBuild $Job}',
          },
          (root) => {
            const path = join(root, 'content.bin');
            writeFileSync(path, Buffer.alloc(uploadBytes));
            return { build: {}, path };
          },
        );
        assert.deepEqual(result, { architecture: 'x64', sent: uploadBytes });
        assert.deepEqual(
          steps,
          // An update also reads the architecture of its package, and creates no app.
          ['connect', 'create', 'upload', 'upload', 'upload', 'finish'].filter(
            (step) => step !== 'create' || action === 'Publish',
          ),
        );
        assert.deepEqual(
          seen.filter(({ step }) => step === 'upload').map(({ done, total }) => [done, total]),
          [
            [0, 3],
            [1, 3],
            [2, 3],
          ],
        );
      }
    },
  );
}

test('the packaging scripts still call the functions that mark a step, in that order', () => {
  const core = readFileSync('powershell/Factory.Core.ps1', 'utf8'),
    build = core.slice(core.indexOf('function Invoke-FactoryBuild'));
  let at = 0;
  for (const call of [
    'Receive-FactoryFile $release.uri $installer $recipe.allowedHosts',
    'Get-FactoryLockedInstallerHash $installer $InstallerFiles',
    'Get-FactoryArchitectureEvidence $recipe',
    "1048576 'Icon'",
    'Set-FactoryCodeSignatures $settings.codeSigning',
    'Get-FactorySourceManifest $source',
    'Start-Process -FilePath $tool',
    'Get-FactorySourceManifest $source',
  ]) {
    at = build.indexOf(call, at) + 1;
    assert.ok(at > 0, call);
  }
  const operations = readFileSync('powershell/Factory.Operations.ps1', 'utf8');
  assert.ok(
    operations.indexOf('=Get-FactoryPublicationArchitecture $build') <
      operations.indexOf('$app=Add-IntuneWin32App @params'),
  );
});

test(
  'the pinned Intune module still announces its upload in the words the entry point reads',
  { skip: runtimeSkip(pinnedUpload) },
  () => {
    const upload = readFileSync(pinnedUpload, 'utf8');
    assert.match(
      upload,
      /Write-Progress -Activity "Uploading file to Azure Storage blob" -Status "Uploading chunk \$\(\$CurrentChunk\) of \$\(\$ChunkCount\)"/,
    );
    assert.match(
      upload,
      /Write-Progress -Completed -Activity "Uploading file to Azure Storage blob"/i,
    );
  },
);

const ran = (store, id, minutes, fields = {}) =>
  store.put('job', {
    id,
    tenantId: 'customer',
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: 'app' },
    startedAt: at(0),
    finishedAt: at(minutes * 60),
    ...fields,
  });
const now = Date.parse('2026-12-27T12:00:00Z');
const at = (seconds) => new Date(now + seconds * 1000).toISOString();
function live(t) {
  const store = new Store(join(tempDir('job-progress-'), 'store.sqlite'), { now: () => now });
  t.after(() => store.close());
  let clock = now;
  const progress = new JobProgress(store, () => clock);
  const job = {
    id: 'job',
    attemptId: 'one',
    tenantId: 'customer',
    kind: 'build',
    status: 'running',
    startedAt: at(0),
    payload: { recipeId: 'app', recipe: { source: 'winget' }, settings: {} },
  };
  return { store, progress, job, advance: (seconds) => (clock += seconds * 1000) };
}

const seen = (progress, job) => JSON.parse(JSON.stringify(progress.view(job)));

test('progress moves forward only, belongs to one attempt and ends with the job', (t) => {
  const { progress, job, advance } = live(t);
  assert.deepEqual(progress.view(job), {}, 'nothing is known before the job starts');
  progress.start(job);
  const first = { steps: ['prepare'], step: 'prepare', since: at(0) };
  assert.deepEqual(seen(progress, job), { progress: first });
  progress.expectBuild(job);
  const steps = ['prepare', 'download', 'verify', 'assemble', 'package', 'check'];
  assert.deepEqual(seen(progress, job), { progress: { ...first, steps } });
  const show = progress.reporter(job);
  advance(5);
  show({ step: 'download', done: 10, total: 100 });
  advance(5);
  show({ step: 'download', done: 60, total: 100 });
  const shown = { steps, step: 'download', done: 60, total: 100, since: at(5) };
  assert.deepEqual(seen(progress, job).progress, shown);
  show({ step: 'prepare' });
  show({ step: 'upload', done: 1, total: 2 });
  progress.report({ ...job, attemptId: 'two' }, { step: 'check' });
  progress.end({ ...job, attemptId: 'two' });
  assert.deepEqual(seen(progress, job).progress, shown);
  assert.deepEqual(progress.view({ ...job, attemptId: 'two' }), {});
  assert.deepEqual(progress.view({ ...job, status: 'succeeded' }), {});
  show({ step: 'download', done: 120, total: 100 });
  assert.equal(progress.view(job).progress.total, undefined, 'a wrong total makes no full bar');
  progress.end(job);
  assert.deepEqual(progress.view(job), {});
  show({ step: 'check' });
  assert.deepEqual(progress.view(job), {}, 'a late line does not bring it back');
});

test('a dependency that is downloaded later leaves the current step without an amount', (t) => {
  const { progress, job } = live(t),
    show = progress.reporter(job);
  progress.start(job);
  progress.expectBuild(job);
  show({ step: 'download', done: 100, total: 100 });
  show({ step: 'verify' });
  const shown = seen(progress, job);
  assert.deepEqual(Object.keys(shown.progress), ['steps', 'step', 'since']);
  show({ step: 'download', done: 5, total: 30 });
  assert.deepEqual(seen(progress, job), shown);
});

test('a failure in showing progress stays there and leaves the earlier step as it was', (t) => {
  const { progress, job } = live(t),
    clock = progress.now;
  const broken = () => {
    throw Error('clock');
  };
  progress.now = broken;
  progress.start(job);
  assert.deepEqual(progress.view(job), {});
  progress.now = clock;
  progress.start(job);
  progress.report(job, { step: 'download', done: 90, total: 100 });
  const before = seen(progress, job);
  progress.now = broken;
  progress.report(job, { step: 'verify' });
  progress.reporter(job)({ step: 'verify' });
  assert.deepEqual(seen(progress, job), before);
  progress.store = null;
  assert.deepEqual(seen(progress, { ...job, startedAt: at(1) }), before, 'no usual duration');
  guarded(() => {
    throw Error('listener');
  })();
  guarded(undefined)();
});

test('only a build names steps ahead, and only those that it can have', (t) => {
  const { progress, job } = live(t);
  const steps = (fields) => {
    const one = { ...job, ...fields };
    progress.start(one);
    if (one.kind === 'build') progress.expectBuild(one);
    if (one.kind === 'publish') progress.report(one, { step: 'connect' });
    return progress.view(one).progress?.steps;
  };
  assert.deepEqual(
    steps({
      payload: { recipe: { source: 'custom' }, settings: { codeSigning: { enabled: true } } },
    }),
    ['prepare', 'verify', 'assemble', 'sign', 'package', 'check'],
  );
  assert.deepEqual(steps({ kind: 'publish' }), ['connect']);
  progress.end(job);
  assert.equal(steps({ kind: 'assign' }), undefined);
});

test('the usual duration is the median of the last five real runs and needs two', (t) => {
  const { store, progress, job } = live(t);
  const usual = (id) => progress.view({ ...job, id }).usualMs;
  ran(store, 'first', 4);
  assert.equal(usual('a'), undefined);
  ran(store, 'reused', 1, { result: { reused: true } });
  ran(store, 'current', 1, { result: { alreadyUpToDate: true } });
  ran(store, 'failed', 1, { status: 'failed' });
  ran(store, 'upload', 1, { kind: 'publish' });
  ran(store, 'other-app', 1, { payload: { recipeId: 'other' } });
  ran(store, 'other-customer', 1, { tenantId: 'other' });
  assert.equal(usual('b'), undefined, 'none of these is a run of this job');
  ran(store, 'second', 6);
  assert.equal(usual('c'), 5 * 60000);
  assert.equal(usual('a'), undefined, 'one run of a job keeps one answer');
  for (const [id, minutes] of [
    ['third', 7],
    ['fourth', 8],
    ['fifth', 9],
    ['sixth', 60],
  ])
    ran(store, id, minutes);
  // The oldest run (4) is the sixth and no longer counts: 6, 7, 8, 9, 60.
  assert.equal(usual('d'), 8 * 60000);
});
