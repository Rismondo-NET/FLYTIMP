import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { tempDir } from './temp.js';

const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
  windowsHide: true,
  timeout: 60000,
});
const windowsOnly =
  process.platform !== 'win32'
    ? 'Requires Windows PowerShell 5.1 and taskkill process-tree termination'
    : probe.error?.code === 'ENOENT'
      ? 'powershell.exe is unavailable'
      : false;
const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};

function fixture(t, body, parameters = '') {
  const root = tempDir('retry timeout '),
    stub = join(root, 'stub script.ps1'),
    pids = join(root, 'pids.txt');
  writeFileSync(
    stub,
    `${parameters}\nAdd-Content -LiteralPath ${quote(pids)} -Value $PID\n${body}\n`,
  );
  const recordedPids = () =>
    existsSync(pids) ? readFileSync(pids, 'utf8').trim().split(/\s+/).map(Number) : [];
  t.after(() => {
    for (const pid of recordedPids())
      if (alive(pid))
        spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 60000,
          stdio: 'ignore',
        });
    for (const pid of recordedPids())
      assert.equal(alive(pid), false, `fixture PID ${pid} survived`);
  });
  return { root, stub, pids, recordedPids };
}

function run(t, f, { attempts = 3, timeout = 60, delay = 0, argumentsText = '@{}' } = {}) {
  assert.equal(probe.status, 0, 'Windows PowerShell probe must succeed');
  const log = join(f.root, 'console.txt'),
    fd = openSync(log, 'w'),
    command = `& ${quote(resolve('tools/Invoke-WithRetryTimeout.ps1'))} -ScriptPath ${quote(f.stub)} -ScriptArguments ${argumentsText} -Attempts ${attempts} -TimeoutSeconds ${timeout} -DelaySeconds ${delay}`;
  let result;
  const start = performance.now();
  try {
    // File handles let us inspect orphaned children even if a mutation leaves them holding stdout.
    result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-OutputFormat',
        'Text',
        '-EncodedCommand',
        Buffer.from(command, 'utf16le').toString('base64'),
      ],
      { windowsHide: true, stdio: ['ignore', fd, fd], timeout: 240000 },
    );
  } finally {
    closeSync(fd);
  }
  t.after(() => {
    if (result.error && alive(result.pid))
      spawnSync('taskkill.exe', ['/PID', String(result.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 60000,
        stdio: 'ignore',
      });
  });
  return { ...result, output: readFileSync(log, 'utf8'), elapsed: performance.now() - start };
}

test(
  'retry timeout succeeds on the first attempt and forwards output',
  { skip: windowsOnly },
  (t) => {
    const f = fixture(t, "Write-Output 'stub download progress'"),
      result = run(t, f);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /stub download progress/);
    assert.equal(f.recordedPids().length, 1);
  },
);

test(
  'retry timeout retries nonzero exits and thrown errors before succeeding',
  { skip: windowsOnly },
  (t) => {
    const root = tempDir('retry-counter-'),
      counter = join(root, 'counter.txt'),
      f = fixture(
        t,
        `
$count = 0
if (Test-Path -LiteralPath ${quote(counter)}) { $count = [int](Get-Content -LiteralPath ${quote(counter)}) }
$count++
Set-Content -LiteralPath ${quote(counter)} -Value $count
if ($count -eq 1) { exit 7 }
if ($count -eq 2) { throw 'stub thrown failure' }
Write-Output 'third attempt succeeded'
`,
      ),
      result = run(t, f);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.output);
    assert.equal(readFileSync(counter, 'utf8').trim(), '3');
    assert.match(result.output, /exit code 7/);
    assert.match(result.output, /stub thrown failure/);
    assert.match(result.output, /third attempt succeeded/);
  },
);

test(
  'retry timeout kills a hung attempt and its descendant then succeeds',
  { skip: windowsOnly },
  (t) => {
    const f = fixture(t, ''),
      marker = join(f.root, 'first.txt');
    writeFileSync(
      f.stub,
      `
Add-Content -LiteralPath ${quote(f.pids)} -Value $PID
if (-not (Test-Path -LiteralPath ${quote(marker)})) {
  Set-Content -LiteralPath ${quote(marker)} -Value 'started'
  $child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile -NonInteractive -Command "Start-Sleep -Seconds 120"' -WindowStyle Hidden -PassThru
  Add-Content -LiteralPath ${quote(f.pids)} -Value $child.Id
  Start-Sleep -Seconds 120
}
Write-Output 'second attempt succeeded'
`,
    );
    const result = run(t, f, { attempts: 2, timeout: 30 });
    assert.equal(result.error, undefined);
    for (const pid of f.recordedPids())
      assert.equal(alive(pid), false, `hung child PID ${pid} survived`);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Attempt 1 timed out after 30 seconds; terminating it/);
    assert.match(result.output, /second attempt succeeded/);
    assert.equal(f.recordedPids().length, 3, 'two attempts and one descendant must have run');
  },
);

test(
  'retry timeout exhausts hanging attempts with a bounded failure and last reason',
  { skip: windowsOnly },
  (t) => {
    const lives = tempDir('retry-lives-'),
      f = fixture(
        t,
        `$file = Join-Path ${quote(lives)} "$PID.txt"
$born = (Get-Process -Id $PID).StartTime
$end = (Get-Date).AddSeconds(120)
while ((Get-Date) -lt $end) {
  [IO.File]::AppendAllText($file, [string][int]((Get-Date) - $born).TotalMilliseconds + "\`n")
  Start-Sleep -Milliseconds 200
}`,
      ),
      result = run(t, f, { attempts: 2, timeout: 20, delay: 1 });
    assert.equal(result.error, undefined);
    for (const pid of f.recordedPids())
      assert.equal(alive(pid), false, `hung child PID ${pid} survived`);
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /Failed after 2 attempts/);
    assert.match(result.output, /Attempt 2 timed out after 20 seconds; terminating it/);
    assert.ok(f.recordedPids().length >= 1, 'at least one hanging attempt must have started');
    // Every attempt writes down how long it has lived, so a late end shows, not only a missing one.
    const lived = readdirSync(lives).map((name) =>
      Number(readFileSync(join(lives, name), 'utf8').trim().split(/\s+/).at(-1)),
    );
    assert.ok(lived.length >= 1, 'at least one attempt must have recorded its life');
    for (const ms of lived) {
      assert.ok(ms > 15000, `an attempt ended early, after ${ms} ms`);
      assert.ok(ms < 30000, `an attempt with 20 seconds lived for ${ms} ms`);
    }
    // Without the limit, the two attempts would run for 240 seconds.
    assert.ok(result.elapsed < 90000, `hanging attempts took ${result.elapsed} ms`);
  },
);

test(
  'retry timeout preserves named arguments including spaces and PowerShell metacharacters',
  { skip: windowsOnly },
  (t) => {
    const expected = 'C:\\path with spaces\\O\'Brien\\"$literal; & [x]\\\u00fc\nnext line\\',
      f = fixture(
        t,
        '[Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Root)))\nWrite-Output "Count=$Count; Enabled=$Enabled"',
        'param([string]$Root, [int]$Count, [bool]$Enabled)',
      ),
      result = run(t, f, {
        argumentsText: `@{ Root = ${quote(expected)}; Count = 42; Enabled = $true }`,
      });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.output);
    assert.ok(result.output.includes(Buffer.from(expected).toString('base64')), result.output);
    assert.match(result.output, /Count=42; Enabled=True/);
  },
);

test(
  'retry timeout clears a stale native exit code before the Actions runner tail',
  { skip: windowsOnly },
  (t) => {
    assert.equal(probe.status, 0, 'Windows PowerShell probe must succeed');
    const f = fixture(t, "Write-Output 'successful attempt'"),
      command = `$global:LASTEXITCODE = 128; & ${quote(resolve('tools/Invoke-WithRetryTimeout.ps1'))} -ScriptPath ${quote(f.stub)} -TimeoutSeconds 20; if ((Test-Path variable:\\LASTEXITCODE)) { exit $LASTEXITCODE }`,
      result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 60000,
      });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /successful attempt/);
  },
);
