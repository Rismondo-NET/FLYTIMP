import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { mkdirSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bridge } from '../server/bridge.js';
import { tempDir } from './temp.js';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { SourceFailureError } from '../server/source-failures.js';

test('bridge accepts one standalone result and discards evidence from ambiguous frames', async () => {
  const root = tempDir('bridge-frames-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  const invoke = (lines, code = 0) => {
    writeFileSync(
      join(scripts, 'Invoke-Factory.ps1'),
      `param($Action)\n` +
        lines.map((line) => `[Console]::Out.WriteLine('${line}')`).join('\n') +
        `\nexit ${code}`,
    );
    return bridge(root, 'Publish', {});
  };
  const good = 'FACTORY_RESULT:{"ok":true,"result":{"appId":"app"}}';
  const bad = 'FACTORY_RESULT:{"ok":false,"error":"PRIVATE","uploadAttempted":false}';
  assert.deepEqual(await invoke(['ordinary output', good]), { appId: 'app' });
  const duplicate =
    'FACTORY_RESULT:{"ok":false,"error":"PRIVATE","uploadAttempted":true,"upload\\u0041ttempted":false}';
  for (const [code, ...lines] of [
    [0, bad],
    [1, good],
    [2, bad],
    [1, duplicate],
    [0, bad, good],
    [0, good, good],
    [1, 'prefix ' + bad],
    [0, good + ' trailing'],
    [0, 'FACTORY_RESULT:{PRIVATE'],
    [0, 'FACTORY_RESULT:{"ok":"true","result":1}'],
    [0, 'FACTORY_RESULT:{"ok":true}'],
    [1, 'FACTORY_RESULT:{"ok":false,"error":42}'],
  ])
    await assert.rejects(invoke(lines, code), (error) => {
      assert.equal(error.message, 'Invalid or ambiguous worker response');
      assert.equal(error.uploadAttempted, undefined);
      return true;
    });
});

test('R8.3 StageUpdate bridge ignores claimed HTTP write-rejection evidence', async () => {
  const root = tempDir('stage-response-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  writeFileSync(
    join(scripts, 'Invoke-Factory.ps1'),
    `param($Action)
[Console]::Out.WriteLine('FACTORY_RESULT:{"ok":false,"error":"staging stopped","phase":"write","responseReceived":true,"httpStatus":403}'); exit 1`,
  );
  await assert.rejects(bridge(root, 'StageUpdate', {}), (error) => {
    assert.equal(error.message, 'staging stopped');
    assert.equal(error.details, undefined);
    assert.equal(error.httpStatus, undefined);
    return true;
  });
});

for (const [name, script] of [
  [
    'result envelope',
    `[Console]::Out.WriteLine('FACTORY_RESULT:{"ok":false,"error":"Unable to connect to https://store.blob.core.windows.net/c/file.bin?sv=2024-01-01&sp=rw&sig=SECRETSIGNATURE%3D for upload"}'); exit 1`,
  ],
  [
    'worker failure text',
    `[Console]::Error.WriteLine('Exception calling Upload: https://store.blob.core.windows.net/c/file.bin?sv=2024&sig=SECRETSIGNATURE%3D&se=2026 failed; retry sig=SECRETSIGNATURE')
exit 3`,
  ],
])
  test(`item 7: bridge error text never carries a SAS signature (${name})`, async () => {
    const root = tempDir('bridge-sas-'),
      scripts = join(root, 'powershell');
    mkdirSync(scripts);
    writeFileSync(join(scripts, 'Invoke-Factory.ps1'), 'param($Action)\n' + script);
    await assert.rejects(bridge(root, 'StageUpdate', {}), (error) => {
      assert.doesNotMatch(error.message, /SECRETSIGNATURE|sv=|se=2026/);
      assert.match(
        error.message,
        /https:\/\/store\.blob\.core\.windows\.net\/c\/file\.bin\?\[redacted\]/,
      );
      return true;
    });
  });

test('item 7: a worker failure cut at 2500 characters keeps no part of a signature', async () => {
  const root = tempDir('bridge-sas-cut-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  // The last 2500 characters start inside "sig=", so redacting after the cut would miss it.
  writeFileSync(
    join(scripts, 'Invoke-Factory.ps1'),
    `param($Action)
[Console]::Error.WriteLine(('x' * 100) + 'https://store.blob.core.windows.net/c/f?sv=1&s' + 'ig=SECRETSIGNATURE' + ('y' * 2480))
exit 3`,
  );
  await assert.rejects(bridge(root, 'StageUpdate', {}), (error) => {
    assert.doesNotMatch(error.message, /SECRETSIGNATURE/);
    return true;
  });
});

test('worker error output cut at 16000 characters inside a signed URL keeps none of its query', async () => {
  const root = tempDir('bridge-sas-tail-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  // The URL's query is long enough that the kept 16000 characters start inside it, after the
  // "https://" that marks the URL for redaction.
  writeFileSync(
    join(scripts, 'Invoke-Factory.ps1'),
    `param($Action)
[Console]::Error.WriteLine('https://bucket.s3.amazonaws.com/f?A=' + ('a' * 14000) + '&X-Amz-Credential=CREDSECRET&X-Amz-Security-Token=TOKENSECRET&X-Amz-Sig' + 'nature=SIGSECRET ' + ('y' * 2000))
exit 3`,
  );
  await assert.rejects(bridge(root, 'StageUpdate', {}), (error) => {
    assert.doesNotMatch(error.message, /CREDSECRET|TOKENSECRET|SIGSECRET/);
    assert.match(error.message, /Worker failed \(3\)/);
    return true;
  });
});

test('a loose signature parameter is redacted whatever its prefix', async () => {
  const { redactBridgeText } = await import('../server/bridge.js');
  const text = redactBridgeText(
    'Get failed: X-Amz-Signature=AMZSECRET&x-goog-signature=GOOGSECRET; sig=SASSECRET',
  );
  assert.doesNotMatch(text, /AMZSECRET|GOOGSECRET|SASSECRET/);
  assert.match(text, /X-Amz-Signature=\[redacted\]/);
});

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

for (const outputLimit of [false, true])
  test(
    `bridge stops the Windows process tree on ${outputLimit ? 'output limit' : 'timeout'}`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const root = tempDir('bridge-process-tree-'),
        scripts = join(root, 'powershell'),
        pidFile = join(root, 'pids.txt');
      mkdirSync(scripts);
      writeFileSync(
        join(scripts, 'Invoke-Factory.ps1'),
        `
$child = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile', '-NonInteractive', '-Command', 'New-Item -ItemType File $env:FACTORY_ROOT/child-ready | Out-Null; Start-Sleep -Seconds 20' -WindowStyle Hidden -PassThru
[IO.File]::WriteAllText((Join-Path $env:FACTORY_ROOT 'pids.txt'), "$PID,$($child.Id)")
# Windows PowerShell stopped while it starts leaves its own probe files in the temp folder.
while (!(Test-Path (Join-Path $env:FACTORY_ROOT 'child-ready'))) { Start-Sleep -Milliseconds 20 }
${outputLimit ? "[Console]::Out.Write('x' * (9 * 1024 * 1024))" : ''}
Start-Sleep -Seconds 20
`,
      );
      const saved = process.env.FACTORY_POWERSHELL;
      process.env.FACTORY_POWERSHELL = 'powershell.exe';
      t.after(() => {
        if (saved === undefined) delete process.env.FACTORY_POWERSHELL;
        else process.env.FACTORY_POWERSHELL = saved;
        if (existsSync(pidFile))
          for (const pid of readFileSync(pidFile, 'utf8').split(',').map(Number))
            if (processExists(pid)) process.kill(pid);
      });
      await assert.rejects(
        bridge(root, 'Build', {}, outputLimit ? 10000 : 5000),
        outputLimit ? /Worker output limit exceeded/ : /Worker timed out/,
      );
      const pids = readFileSync(pidFile, 'utf8').split(',').map(Number);
      assert.equal(pids.length, 2);
      for (const pid of pids)
        assert.equal(processExists(pid), false, `Process ${pid} is still running`);
    },
  );

test('FIX3 the quota test skips cleanly when PowerShell 7 is unavailable', () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'),
  );
  delete env.NODE_TEST_CONTEXT;
  env.PATH = tempDir('bridge-no-engine-');
  const run = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=tap',
      '--test-name-pattern=S1 review pwsh forwards quota',
      'test/bridge.test.js',
    ],
    { env, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /# skipped 1/);
  assert.match(run.stdout, /# fail 0/);
});

for (const engine of ['powershell.exe', 'pwsh'])
  test(`FIX3 ${engine} preserves the original failure when response headers are non-HTTP`, async (t) => {
    const probe = spawnSync(
      engine,
      ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'],
      { windowsHide: true, encoding: 'utf8' },
    );
    if (probe.error?.code === 'ENOENT') {
      t.skip('PowerShell engine is not installed');
      return;
    }
    assert.equal(probe.status, 0, probe.stderr);
    const root = tempDir('bridge-file-response-'),
      scripts = join(root, 'powershell');
    mkdirSync(scripts);
    copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
    writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
    copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
    writeFileSync(
      join(scripts, 'Factory.Core.ps1'),
      `
Add-Type -TypeDefinition @'
public class FixtureNonHttpResponse : System.Net.WebResponse {
  private readonly System.Net.WebHeaderCollection headers = new System.Net.WebHeaderCollection();
  public FixtureNonHttpResponse() { headers.Add("X-Fixture", "non-http"); }
  public override System.Net.WebHeaderCollection Headers { get { return headers; } }
  public override System.Uri ResponseUri { get { return new System.Uri("file:///fixture"); } }
}
'@
function Invoke-FixtureFileFailure {
  $response=New-Object FixtureNonHttpResponse
  throw [Net.WebException]::new('original non-HTTP failure', $null, [Net.WebExceptionStatus]::ProtocolError, $response)
}
function Get-FactoryRelease($Recipe) { Invoke-FixtureFileFailure }
function Get-FactoryVariants($Name) { Invoke-FixtureFileFailure }
function Sync-FactoryCatalogue($Job) { Invoke-FixtureFileFailure }
`,
    );
    const previous = process.env.FACTORY_POWERSHELL;
    process.env.FACTORY_POWERSHELL = engine;
    try {
      for (const action of ['Discover', 'Variants', 'SyncCatalogue'])
        await assert.rejects(bridge(root, action, { recipe: {} }), (e) => {
          assert.equal(e.message, 'original non-HTTP failure');
          assert.equal(e.code, 'UPSTREAM_NETWORK');
          assert.equal(e.class, 'transient');
          assert.equal(e.httpStatus, undefined);
          return true;
        });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_POWERSHELL;
      else process.env.FACTORY_POWERSHELL = previous;
    }
  });

for (const kind of ['TrustFailure', 'AuthenticationException'])
  test(`F2 PowerShell ${kind} chain emits immediate certificate configuration facts`, async () => {
    const root = tempDir('bridge-tls-'),
      scripts = join(root, 'powershell');
    mkdirSync(scripts);
    copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
    writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
    copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
    const inner =
      kind === 'TrustFailure'
        ? "[Net.WebException]::new('localized certificate error', [Net.WebExceptionStatus]::TrustFailure)"
        : "[Net.WebException]::new('outer transport', [Security.Authentication.AuthenticationException]::new('localized certificate error'))";
    writeFileSync(
      join(scripts, 'Factory.Core.ps1'),
      `
      function Invoke-FixtureTrust { throw [Exception]::new('localized outer', ${inner}) }
      function Get-FactoryRelease($Recipe) { Invoke-FixtureTrust }
      function Get-FactoryVariants($Name) { Invoke-FixtureTrust }
      function Sync-FactoryCatalogue($Job) { Invoke-FixtureTrust }
      function New-FactoryBuild($Job) { Invoke-FixtureTrust }
    `,
    );
    for (const action of ['Discover', 'Variants', 'SyncCatalogue'])
      await assert.rejects(bridge(root, action, { recipe: {} }), (e) => {
        assert.equal(e.code, 'UPSTREAM_TLS_TRUST');
        assert.equal(e.class, 'configuration');
        assert.equal(e.retryable, false);
        assert.equal(e.httpStatus, undefined);
        assert.match(e.summary, /certificate/i);
        return true;
      });
    await assert.rejects(bridge(root, 'Build', {}), (e) => e.code === undefined);
  });

test('PowerShell 7 HTTP response exception subclasses preserve upstream facts', async (t) => {
  const probe = spawnSync(
    'pwsh',
    ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'],
    { windowsHide: true, encoding: 'utf8' },
  );
  if (probe.error?.code === 'ENOENT') {
    t.skip('PowerShell 7 is not installed');
    return;
  }
  assert.equal(probe.status, 0, probe.stderr);
  const root = tempDir('bridge-http-subclass-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
  writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
  copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
  writeFileSync(
    join(scripts, 'Factory.Core.ps1'),
    `
function Get-FactoryRelease($Recipe) {
  $response=[System.Net.Http.HttpResponseMessage]::new([Net.HttpStatusCode]::TooManyRequests)
  $response.RequestMessage=[System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get,'https://metadata.test/fixture')
  $response.Headers.RetryAfter=[System.Net.Http.Headers.RetryConditionHeaderValue]::new([TimeSpan]::FromSeconds(60))
  throw [Exception]::new('wrapped HTTP subclass', [Microsoft.PowerShell.Commands.HttpResponseException]::new('localized response', $response))
}`,
  );
  const previous = process.env.FACTORY_POWERSHELL;
  process.env.FACTORY_POWERSHELL = 'pwsh';
  try {
    await assert.rejects(
      bridge(root, 'Discover', { recipe: {} }),
      (e) =>
        e.code === 'UPSTREAM_HTTP' &&
        e.httpStatus === 429 &&
        e.retryAfterSeconds === 60 &&
        e.upstreamHost === 'metadata.test' &&
        e.class === 'rate-limited',
    );
  } finally {
    if (previous === undefined) delete process.env.FACTORY_POWERSHELL;
    else process.env.FACTORY_POWERSHELL = previous;
  }
});

for (const engine of ['powershell.exe', 'pwsh'])
  test(`S1 review ${engine} forwards quota evidence without inventing limits`, async (t) => {
    const probe = spawnSync(
      engine,
      ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'],
      { windowsHide: true, encoding: 'utf8' },
    );
    if (probe.error?.code === 'ENOENT') {
      t.skip('PowerShell engine is not installed');
      return;
    }
    assert.equal(probe.status, 0, probe.stderr);
    const root = tempDir('bridge-quota-'),
      scripts = join(root, 'powershell');
    mkdirSync(scripts);
    copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
    writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
    copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
    writeFileSync(
      join(scripts, 'Factory.Core.ps1'),
      `function Get-FactoryRelease($Recipe) { Invoke-WebRequest -Uri $Recipe.uri -UseBasicParsing | Out-Null }`,
    );
    // Fixed past/far-future epochs exercise zero and capped delays without wall-clock thresholds.
    const cases = [
      [
        403,
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' },
        'rate-limited',
        21600000,
      ],
      [403, { 'x-ratelimit-remaining': '0' }, 'rate-limited', 0],
      [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'bad' }, 'rate-limited', 0],
      [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '0' }, 'rate-limited', 0],
      [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '-1' }, 'rate-limited', 0],
      [
        403,
        { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': '9999999999' },
        'configuration',
        undefined,
      ],
      [403, { 'x-ratelimit-reset': '9999999999' }, 'configuration', undefined],
      [403, {}, 'configuration', undefined],
      [
        403,
        { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': '9999999999', 'retry-after': '60' },
        'rate-limited',
        60000,
      ],
      [
        403,
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999', 'retry-after': '60' },
        'rate-limited',
        21600000,
      ],
      [
        429,
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' },
        'rate-limited',
        21600000,
      ],
      [
        503,
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' },
        'transient',
        undefined,
      ],
    ];
    const server = createServer((req, res) => {
      const [status, headers] = cases[Number(req.url.slice(1))];
      res.writeHead(status, headers);
      res.end('fixture');
    });
    server.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    t.after(() => new Promise((r) => server.close(r)));
    const previous = process.env.FACTORY_POWERSHELL;
    process.env.FACTORY_POWERSHELL = engine;
    try {
      for (const [i, [status, , classification, delay]] of cases.entries())
        await assert.rejects(
          bridge(root, 'Discover', {
            recipe: { uri: `http://127.0.0.1:${server.address().port}/${i}` },
          }),
          (e) => {
            assert.equal(e.code, 'UPSTREAM_HTTP', e.message);
            assert.equal(e.httpStatus, status);
            assert.equal(e.class, classification);
            assert.equal(e.retryAfterMs, delay);
            assert.equal(e.host, '127.0.0.1');
            return true;
          },
        );
    } finally {
      if (previous === undefined) delete process.env.FACTORY_POWERSHELL;
      else process.env.FACTORY_POWERSHELL = previous;
    }
  });

test('read-only bridge actions walk wrapped HTTP exceptions and classify language-neutral facts', async (t) => {
  const root = tempDir('bridge-http-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
  writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
  copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
  writeFileSync(
    join(scripts, 'Factory.Core.ps1'),
    `
function Invoke-FixtureRead($Uri) {
  try { Invoke-WebRequest -Uri $Uri -UseBasicParsing | Out-Null }
  catch { throw [Exception]::new('localized outer error', $_.Exception) }
}
function Get-FactoryRelease($Recipe) { Invoke-FixtureRead $Recipe.uri }
function Get-FactoryVariants($Name) { Invoke-FixtureRead $Name }
function Sync-FactoryCatalogue($Job) { Invoke-FixtureRead $Job.uri }
function New-FactoryBuild($Job) { Invoke-FixtureRead $Job.uri }
`,
  );
  const server = createServer((_req, res) => {
    res.writeHead(429, { 'retry-after': '60' });
    res.end('scripted');
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const uri = `http://127.0.0.1:${server.address().port}/fixture`;
  for (const action of ['Discover', 'Variants', 'SyncCatalogue'])
    await assert.rejects(bridge(root, action, { recipe: { uri }, name: uri, uri }), (e) => {
      assert.ok(e instanceof SourceFailureError);
      assert.equal(e.message, 'localized outer error');
      assert.equal(e.code, 'UPSTREAM_HTTP');
      assert.equal(e.httpStatus, 429);
      assert.equal(e.retryAfterMs, 60000);
      assert.equal(e.host, '127.0.0.1');
      assert.equal(e.class, 'rate-limited');
      return true;
    });
  await assert.rejects(
    bridge(root, 'Build', { uri }),
    (e) => e.code === undefined && e.httpStatus === undefined,
  );
});

test('bridge accepts only bounded upstream facts for read-only failures and keeps legacy codes', async () => {
  const root = tempDir('bridge-envelope-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  writeFileSync(
    join(scripts, 'Invoke-Factory.ps1'),
    `
param([string]$Action)
$v=[Console]::In.ReadToEnd() | ConvertFrom-Json
[Console]::Out.WriteLine('FACTORY_RESULT:'+($v | ConvertTo-Json -Depth 10 -Compress)); exit 1
`,
  );
  const valid = {
    ok: false,
    error: 'legacy text',
    code: 'UPSTREAM_HTTP',
    httpStatus: 503,
    retryAfterSeconds: 3,
    upstreamHost: 'metadata.test',
    secret: 'excluded',
    details: { secret: 'excluded' },
  };
  await assert.rejects(
    bridge(root, 'Discover', valid),
    (e) =>
      e.class === 'rate-limited' &&
      e.httpStatus === 503 &&
      e.retryAfterMs === 3000 &&
      e.host === 'metadata.test' &&
      e.secret === undefined &&
      e.details === undefined,
  );
  for (const bad of [
    { httpStatus: '429', retryAfterSeconds: '5', upstreamHost: 'https://metadata.test/path' },
    { httpStatus: 999, retryAfterSeconds: -1, upstreamHost: 'user@metadata.test' },
    { httpStatus: null, retryAfterSeconds: Infinity, upstreamHost: 'metadata.test\nsecret' },
  ])
    await assert.rejects(
      bridge(root, 'Variants', { ...valid, ...bad }),
      (e) =>
        e.httpStatus === undefined &&
        e.retryAfterMs === undefined &&
        e.host === undefined &&
        e.message === 'legacy text',
    );
  await assert.rejects(
    bridge(root, 'Publish', { ...valid, uploadAttempted: false }),
    (e) => e.httpStatus === undefined && e.uploadAttempted === false && e.code === 'UPSTREAM_HTTP',
  );
});

test('bridge accepts a bounded candidate count only for read-only failures and classifies it', async () => {
  const root = tempDir('bridge-candidates-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  writeFileSync(
    join(scripts, 'Invoke-Factory.ps1'),
    `
param([string]$Action)
$v=[Console]::In.ReadToEnd() | ConvertFrom-Json
[Console]::Out.WriteLine('FACTORY_RESULT:'+($v | ConvertTo-Json -Depth 10 -Compress)); exit 1
`,
  );
  const base = { ok: false, error: 'no candidate', code: 'NO_COMPATIBLE_VARIANT' };
  await assert.rejects(
    bridge(root, 'Discover', { ...base, candidateCount: 0 }),
    (e) =>
      e.candidateCount === 0 &&
      e.class === 'upstream-content' &&
      e.retryable === true &&
      e.entryId === 'empty-candidates' &&
      e.message === 'no candidate',
  );
  await assert.rejects(
    bridge(root, 'Variants', { ...base, candidateCount: 3 }),
    (e) => e.candidateCount === 3 && e.class === 'decision' && e.retryable === false,
  );
  for (const bad of [-1, 1.5, '2', 1e9, null, true, [1]])
    await assert.rejects(
      bridge(root, 'Discover', { ...base, candidateCount: bad }),
      (e) => e.candidateCount === undefined && e.class === 'unclassified',
    );
  await assert.rejects(
    bridge(root, 'Publish', { ...base, candidateCount: 2 }),
    (e) => e.candidateCount === undefined && e.code === 'NO_COMPATIBLE_VARIANT',
  );
});

test('the real failure envelope carries a typed candidate count from a PowerShell failure', async () => {
  const root = tempDir('bridge-envelope-count-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
  writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
  copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
  writeFileSync(
    join(scripts, 'Factory.Core.ps1'),
    `. '${resolve('powershell/Factory.Core.ps1').replaceAll("'", "''")}'
function Get-FactoryRelease($Recipe) { New-FactoryError 'NO_COMPATIBLE_VARIANT' 'nothing usable' 3 }`,
  );
  await assert.rejects(
    bridge(root, 'Discover', { recipe: {} }),
    (e) => e.code === 'NO_COMPATIBLE_VARIANT' && e.candidateCount === 3 && e.class === 'decision',
  );
});

test('read-only bridge recognizes a nested network error without pretending to know HTTP status', async () => {
  const root = tempDir('bridge-network-'),
    scripts = join(root, 'powershell');
  mkdirSync(scripts);
  copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
  writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
  copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
  writeFileSync(
    join(scripts, 'Factory.Core.ps1'),
    `function Get-FactoryRelease($Recipe) { throw [Exception]::new('wrapped', [Net.WebException]::new('localized network error', [Net.WebExceptionStatus]::ConnectFailure)) }`,
  );
  await assert.rejects(
    bridge(root, 'Discover', { recipe: {} }),
    (e) => e.code === 'UPSTREAM_NETWORK' && e.class === 'transient' && e.httpStatus === undefined,
  );
});

test(
  'the Windows PowerShell bridge preserves Unicode input, results and error details',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = tempDir('factory-bridge-'),
      scripts = join(root, 'powershell');
    mkdirSync(scripts);
    // Exercise the production entry point and pipe protocol with inert worker logic.
    copyFileSync(resolve('powershell/Invoke-Factory.ps1'), join(scripts, 'Invoke-Factory.ps1'));
    writeFileSync(join(scripts, 'Factory.Operations.ps1'), '');
    copyFileSync(resolve('powershell/IntuneCulture.ps1'), join(scripts, 'IntuneCulture.ps1'));
    writeFileSync(
      join(scripts, 'Factory.Core.ps1'),
      'function Test-FactoryCustomScripts($Recipe){if($Recipe.fail){throw $Recipe.name};@{name=$Recipe.name}}\n',
    );
    const name = 'CN=Nextcloud GmbH, O=Nextcloud GmbH, S=Baden-Württemberg, C=DE — 日本語';
    const result = await bridge(root, 'ValidateRecipe', { recipe: { name } });
    assert.equal(result.name, name);
    await assert.rejects(
      bridge(root, 'ValidateRecipe', { recipe: { name, fail: true } }),
      (e) => e.message === name,
    );
    writeFileSync(
      join(scripts, 'Factory.Core.ps1'),
      'function Publish-FactoryBuild($Job){@{culture=[Threading.Thread]::CurrentThread.CurrentCulture.Name;name=$Job.name}}\nfunction Get-FactoryToken($Credentials){@{culture=[Threading.Thread]::CurrentThread.CurrentCulture.Name;name=$Credentials.name}}\n',
    );
    for (const action of ['Publish', 'Token'])
      assert.deepEqual(await bridge(root, action, { name }), { culture: '', name });
  },
);
