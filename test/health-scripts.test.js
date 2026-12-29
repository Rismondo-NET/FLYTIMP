import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

const ps = (file, args = [], executable = 'powershell.exe') =>
  spawnSync(
    executable,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
  );
const scripts = ['Detect', 'Remediate'].map((name) =>
  resolve(`powershell/HealthScripts/${name}-FlytimpUpdateHealth.ps1`),
);
const windows = { skip: process.platform !== 'win32' };

test('health scripts are ASCII, CRLF and standalone with an executed-only main', async () => {
  const sources = await Promise.all(scripts.map((file) => readFile(file, 'utf8')));
  for (const source of sources) {
    assert.doesNotMatch(source, /[^\x00-\x7f]/);
    assert.doesNotMatch(source, /(?<!\r)\n/);
    assert.match(source, /if \(\$MyInvocation.InvocationName -ne '\.'\)/);
    assert.doesNotMatch(source, /\$env\b/i);
    assert.match(source, /Set-StrictMode -Version Latest/);
  }
  assert.equal(
    sources[0].split('# END SHARED READER')[0],
    sources[1].split('# END SHARED READER')[0],
  );
});

test('C2 value names match both scripts and parsed safety scan passes', windows, async () => {
  const run = ps(resolve('test/health-scripts-scan.ps1'), ['-Workspace', resolve('.')]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const scans = JSON.parse(run.stdout);
  const plan = await readFile('docs/UPDATE-SELF-REPAIR.md', 'utf8');
  const c2 = plan.split('### C2. Update-health marker')[1].split('### C3.')[0];
  const names = [...c2.matchAll(/^\| (`[^|]+`) \|/gm)].flatMap((match) =>
    [...match[1].matchAll(/`([^`]+)`/g)].map((value) => value[1]),
  );
  assert.equal(names.length, 11, 'C2 marker contract no longer has eleven values');
  for (const scan of scans) {
    assert.deepEqual([...scan.values].sort(), [...names].sort());
    assert.deepEqual([...scan.cooldownValues].sort(), [
      'AttemptsAtLastReeval',
      'LastReevalUtc',
      'ReevalCount',
    ]);
    assert.equal(scan.parseErrors, 0);
    assert.ok(scan.tokenCount > 100);
  }
});

test(
  'safety scan rejects aliases, renamed commands, downloads and escaped log deletion',
  windows,
  async (t) => {
    const scratch = tempDir('factory-health-safety-');
    try {
      const folder = join(scratch, 'powershell', 'HealthScripts');
      await mkdir(folder, { recursive: true });
      const sources = await Promise.all(scripts.map((file) => readFile(file, 'utf8')));
      for (const [name, mutation, error] of [
        [
          'download command',
          'Invoke-WebRequest https://invalid.example',
          'Forbidden command: Invoke-WebRequest',
        ],
        ['alias', 'iwr https://invalid.example', 'Unreviewed command: iwr'],
        ['renamed wrapper', 'Renamed-Download', 'Unreviewed command: Renamed-Download'],
        ['dynamic command', '& $renamedCommand', 'Unreviewed dynamic command'],
        [
          'download API',
          "[Net.WebClient]::new().DownloadString('https://invalid.example')",
          'Forbidden download or decoding API',
        ],
        [
          'executable decoding',
          "[Convert]::FromBase64String('AA==')",
          'Forbidden download or decoding API',
        ],
      ])
        await t.test(name, async () => {
          await writeFile(
            join(folder, 'Detect-FlytimpUpdateHealth.ps1'),
            mutation + '\r\n' + sources[0],
          );
          await writeFile(join(folder, 'Remediate-FlytimpUpdateHealth.ps1'), sources[1]);
          const run = ps(resolve('test/health-scripts-scan.ps1'), ['-Workspace', scratch]);
          assert.equal(run.status, 1);
          assert.ok(run.stderr.includes(error), run.stderr);
        });
      await t.test('log deletion target', async () => {
        await writeFile(join(folder, 'Detect-FlytimpUpdateHealth.ps1'), sources[0]);
        await writeFile(
          join(folder, 'Remediate-FlytimpUpdateHealth.ps1'),
          sources[1].replace(
            "Join-Path $Folder 'remediation.log.2'",
            "Join-Path $Folder '..\\elsewhere'",
          ),
        );
        const run = ps(resolve('test/health-scripts-scan.ps1'), ['-Workspace', scratch]);
        assert.equal(run.status, 1);
        assert.ok(run.stderr.includes('Delete target escaped log folder'), run.stderr);
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
);

test('injected HKCU device scenarios', windows, async (t) => {
  const scratch = tempDir('factory-health-');
  try {
    const linkFolder = join(scratch, 'reparse-log-folder');
    const linkTarget = join(scratch, 'reparse-log-target.txt');
    await mkdir(linkFolder);
    await writeFile(linkTarget, 'preserve-target');
    await symlink(linkTarget, join(linkFolder, 'remediation.log'), 'file');
    const run = ps(resolve('test/health-scripts-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stderr, '');
    const report = JSON.parse(run.stdout);
    for (const item of report.cases)
      await t.test(item.name, () => assert.equal(item.passed, true, item.error));
    console.log('EMPTY_DETECTION=' + report.outputs.empty);
    console.log('REEVALUATION_DETECTION=' + report.outputs.reevaluation);
    console.log('200_MARKER_DETECTION=' + report.outputs.large);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test(
  'no-argument main entry points output JSON and documented exits under Windows PowerShell 5.1',
  windows,
  async (t) => {
    const scratch = tempDir('factory-health-main-');
    try {
      for (const [mode, status, expected] of [
        ['main-detect-empty', 0, { n: 0, x: 0 }],
        ['main-detect-failed', 1, { n: 1, x: 0 }],
        ['main-remediate', 0, { r: 'skipped', why: 'no-markers' }],
      ])
        await t.test(mode, () => {
          const run = ps(resolve('test/health-scripts-fixture.ps1'), [
            '-Workspace',
            resolve('.'),
            '-Scratch',
            scratch,
            '-Mode',
            mode,
          ]);
          assert.equal(run.status, status, run.stdout + run.stderr);
          assert.equal(run.stderr, '');
          assert.equal(run.stdout.trim().split(/\r?\n/).length, 1);
          const wire = JSON.parse(run.stdout);
          for (const [name, value] of Object.entries(expected)) assert.equal(wire[name], value);
        });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
);

test('PowerShell 7 parser and no-argument mains when installed', windows, async (t) => {
  const probe = spawnSync(
    'pwsh.exe',
    ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    },
  );
  if (probe.error?.code === 'ENOENT') return t.skip('PowerShell 7 is not installed');
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  assert.equal(probe.stdout.trim(), '7');
  const scan = ps(
    resolve('test/health-scripts-scan.ps1'),
    ['-Workspace', resolve('.')],
    'pwsh.exe',
  );
  assert.equal(scan.status, 0, scan.stdout + scan.stderr);
  const scratch = tempDir('factory-health-ps7-');
  try {
    for (const mode of ['main-detect-empty', 'main-remediate', 'owner']) {
      const run = ps(
        resolve('test/health-scripts-fixture.ps1'),
        ['-Workspace', resolve('.'), '-Scratch', scratch, '-Mode', mode],
        'pwsh.exe',
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(run.stderr, '');
      const wire = JSON.parse(run.stdout);
      assert.equal(wire.v, 1);
      if (mode === 'owner') assert.equal(wire.ownerIsSid, true);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
