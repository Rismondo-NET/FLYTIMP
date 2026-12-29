import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import {
  rollbackPremiseReason,
  requireRollbackPremises,
  rollbackPremiseScript,
  readRollbackPremises,
  parseRollbackPremiseResult,
  requireRollbackStockPremises,
  rollbackStockPremiseScript,
  readRollbackStockPremises,
} from './running-app-rollback-premises.js';
import { rollbackTempDir } from './running-app-rollback-temp.js';
import { tmpdir } from 'node:os';
import { relative, isAbsolute, join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { spawnSync } from 'node:child_process';

const ordinary = {
  platform: 'win32',
  sid: 'S-1-5-21-10-20-30-1001',
  interactive: true,
  stockAcl: true,
  tempWritable: true,
  tempAcl: true,
};
test('ordinary local/domain interactive identity with all premises is supported', () => {
  assert.equal(rollbackPremiseReason(ordinary), '');
});
test('unsupported token identities and service sessions explicitly skip', () => {
  for (const sid of [
    'S-1-5-18',
    'S-1-5-20',
    'S-1-5-19',
    'S-1-5-21-10-20-30-500',
    'S-1-5-21-10-20-30-999',
    'invalid',
  ])
    assert.match(rollbackPremiseReason({ ...ordinary, sid }), /ordinary interactive/);
  assert.match(rollbackPremiseReason({ ...ordinary, interactive: false }), /service identities/);
  assert.equal(rollbackPremiseReason({ ...ordinary, sid: 'S-1-5-21-10-20-30-1000' }), '');
});
test('hermetic fixtures accept permissive temp ancestors and require writable temp storage', () => {
  assert.equal(rollbackPremiseReason({ ...ordinary, stockAcl: false, tempAcl: false }), '');
  assert.match(rollbackPremiseReason({ ...ordinary, tempWritable: false }), /not writable/);
});
test('rollbackTempDir allocates only below ordinary TEMP', () => {
  const path = relative(tmpdir(), rollbackTempDir('rollback-premise-allocation-'));
  assert.ok(path && !path.startsWith('..') && !isAbsolute(path));
});

test('failed injected identity and writable-temp premises become explicit TAP skips before fixture work', () => {
  for (const patch of [{ sid: 'S-1-5-18' }, { sid: 'S-1-5-20' }, { tempWritable: false }]) {
    const reasons = [];
    let fixtureRan = false;
    if (
      requireRollbackPremises(
        { skip: (reason) => reasons.push(reason) },
        { ...ordinary, ...patch },
        false,
      )
    )
      fixtureRan = true;
    assert.equal(fixtureRan, false);
    assert.equal(reasons.length, 1);
    assert.ok(reasons[0].length > 20);
  }
  const reasons = [];
  assert.equal(requireRollbackPremises({ skip: (reason) => reasons.push(reason) }, ordinary), true);
  assert.deepEqual(reasons, []);
});

test('FULL mutation tier fails missing premises instead of silently skipping coverage', () => {
  for (const patch of [{ sid: 'S-1-5-18' }, { tempWritable: false }]) {
    const reasons = [];
    assert.throws(
      () =>
        requireRollbackPremises(
          { skip: (reason) => reasons.push(reason) },
          { ...ordinary, ...patch },
          true,
        ),
      /FULL mutation tier requires rollback premises: /,
    );
    assert.deepEqual(reasons, []);
  }
});

test('missing stock ACL premises skip only stock-folder checks and fail the FULL tier', () => {
  const reasons = [];
  const context = { skip: (reason) => reasons.push(reason) };
  assert.equal(requireRollbackStockPremises(context, { stockAcl: false }, false), false);
  assert.match(reasons[0], /stock Windows\/Program Files\/ProgramData ACL premises/);
  assert.equal(requireRollbackPremises(context, ordinary, false), true);
  assert.equal(reasons.length, 1, 'Stock skip must leave hermetic core coverage available');
  assert.equal(requireRollbackStockPremises(context, { stockAcl: true }, false), true);
  assert.throws(
    () => requireRollbackStockPremises(context, { stockAcl: false }, true),
    /FULL mutation tier requires rollback premises: .*stock/,
  );
});

test(
  'normal-account premise probe passes under a deliberately permissive temp parent',
  { skip: process.platform !== 'win32' },
  () => {
    const parent = tempDir('rollback-permissive-parent-');
    const scratch = join(parent, 'scratch');
    mkdirSync(scratch);
    const script = join(parent, 'permissive-parent.ps1');
    writeFileSync(
      script,
      `param([string]$Parent)
$ErrorActionPreference='Stop'
$acl=[IO.Directory]::GetAccessControl($Parent)
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-1-0')),'Modify','ContainerInherit,ObjectInherit','None','Allow')))
[IO.Directory]::SetAccessControl($Parent,$acl)
if(-not @([IO.Directory]::GetAccessControl($Parent).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {$_.IdentityReference.Value -eq 'S-1-1-0' -and ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::Modify)}).Count){throw 'PERMISSIVE_PARENT_NOT_CREATED'}
`,
    );
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-File', script, '-Parent', parent],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const premises = readRollbackPremises(scratch);
    if (
      premises.sid.startsWith('S-1-5-21-') &&
      Number(premises.sid.split('-').at(-1)) >= 1000 &&
      premises.interactive
    )
      assert.equal(rollbackPremiseReason(premises), '');
    else assert.match(rollbackPremiseReason(premises), /ordinary interactive/);
  },
);

test('every rollback fixture wrapper checks supported premises before launching its fixture', () => {
  const fixtureNames = [
    'running-app-rollback-fixture.ps1',
    'running-app-rollback-security-fixture.ps1',
  ];
  const callers = readdirSync('test')
    .filter((name) => name.endsWith('.test.js') && name !== 'running-app-rollback-premises.test.js')
    .map((name) => ({ name, source: readFileSync('test/' + name, 'utf8') }))
    .filter(({ source }) => fixtureNames.some((fixture) => source.includes(fixture)));
  assert.ok(callers.length > 0, 'rollback fixture callers must be discovered');
  for (const { name, source } of callers) {
    assert.ok(
      source.includes("from './running-app-rollback-premises.js'"),
      name + ': premise import missing',
    );
    assert.match(
      source,
      /if\s*\([^;{}]*!requireRollbackPremises\(t\)\)\s*return;/,
      name + ': premise guard missing',
    );
  }
});

test(
  'premise probe does not import or call shipped rollback/discovery guards',
  { skip: process.platform !== 'win32' },
  () => {
    for (const script of [rollbackPremiseScript, rollbackStockPremiseScript])
      assert.doesNotMatch(
        script,
        /RunningApp(?:Rollback|Discovery)\.ps1|(?:Test|Get|New)-Factory|FactoryRollbackTestTrustedOwnerSids|\.\s*\(Join-Path/,
      );
    const scratch = tempDir('independent-rollback-premise-');
    const fakeWorkspace = join(scratch, 'workspace');
    mkdirSync(join(fakeWorkspace, 'powershell'), { recursive: true });
    for (const file of ['RunningAppRollback.ps1', 'RunningAppDiscovery.ps1'])
      writeFileSync(
        join(fakeWorkspace, 'powershell', file),
        "throw 'PREMISE_IMPORTED_SHIPPED_GUARD'",
      );
    assert.deepEqual(
      readRollbackPremises(scratch, fakeWorkspace),
      readRollbackPremises(scratch, resolve('.')),
    );
    assert.deepEqual(
      readRollbackStockPremises(scratch, fakeWorkspace),
      readRollbackStockPremises(scratch, resolve('.')),
    );
  },
);

test('probe execution errors, malformed output and invalid result fields fail rather than skip', () => {
  const valid = { status: 0, stdout: JSON.stringify(ordinary), stderr: '' };
  assert.deepEqual(parseRollbackPremiseResult(valid), ordinary);
  for (const result of [
    { ...valid, error: new Error('cannot start probe') },
    { ...valid, status: 1, stderr: 'probe failed' },
    { ...valid, stdout: 'not JSON' },
    { ...valid, stdout: '{}' },
    { ...valid, stdout: JSON.stringify({ ...ordinary, sid: '' }) },
    { ...valid, stdout: JSON.stringify({ ...ordinary, tempWritable: 'false' }) },
  ])
    assert.throws(() => parseRollbackPremiseResult(result));
});
