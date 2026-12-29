import {
  assertRecoveryRemovalDelta,
  scopeGoldenFailureSignatures,
} from './system-golden-confinement.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { generationFixture, powershell } from './installation-generation-fixture.js';

function compiled() {
  const scratch = tempDir('factory-static-');
  const p = powershell('test/static-installer-checks-fixture.ps1', [
    '-Workspace',
    resolve('.'),
    '-Scratch',
    scratch,
  ]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  return scratch;
}
async function inspect(scratch, paths) {
  const payload = join(scratch, 'paths.json');
  await writeFile(payload, JSON.stringify(paths));
  const p = powershell('test/static-installer-checks-fixture.ps1', [
    '-Workspace',
    resolve('.'),
    '-Mode',
    'inspect',
    '-PayloadPath',
    payload,
  ]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  return JSON.parse(p.stdout);
}
function peOffsets(bytes) {
  const pe = bytes.readUInt32LE(60),
    optional = pe + 24,
    table = optional + bytes.readUInt16LE(pe + 20),
    rva = bytes.readUInt32LE(optional + 128);
  const offset = (address) => {
    for (let i = 0; i < bytes.readUInt16LE(pe + 6); i++) {
      const section = table + i * 40,
        start = bytes.readUInt32LE(section + 12),
        size = bytes.readUInt32LE(section + 16);
      if (address >= start && address < start + size)
        return bytes.readUInt32LE(section + 20) + address - start;
    }
    throw new Error('Fixture RVA missing');
  };
  const resource = offset(rva),
    count = bytes.readUInt16LE(resource + 12) + bytes.readUInt16LE(resource + 14);
  let type;
  for (let i = 0; i < count; i++)
    if (bytes.readUInt32LE(resource + 16 + i * 8) === 24) type = resource + 16 + i * 8;
  assert.ok(type);
  const names = resource + (bytes.readUInt32LE(type + 4) & 0x7fffffff),
    languages = resource + (bytes.readUInt32LE(names + 20) & 0x7fffffff),
    data = resource + bytes.readUInt32LE(languages + 20),
    manifest = offset(bytes.readUInt32LE(data));
  return { pe, optional, table, resource, type, names, languages, data, manifest };
}

test(
  'bounded static PE inspection reads manifests and fails safe on malformed input',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = compiled(),
      paths = [],
      expected = [];
    const add = async (
      name,
      bytes,
      level,
      source = level === 'unknown' ? 'unreadable' : 'manifest',
      uiAccess = false,
    ) => {
      const path = join(scratch, name + '.exe');
      await writeFile(path, bytes);
      paths.push(path);
      expected.push({ name, level, source, uiAccess });
    };
    for (const name of [
      'asInvoker',
      'highestAvailable',
      'requireAdministrator',
      'none',
      'utf16le',
      'utf16be',
      'utf8bom',
      'x86',
    ]) {
      paths.push(join(scratch, name + '.exe'));
      expected.push({
        name,
        level: name.startsWith('utf') || name === 'x86' ? 'asInvoker' : name,
        source: name === 'none' ? 'none' : 'manifest',
        uiAccess: false,
      });
    }
    const bytes = await readFile(join(scratch, 'asInvoker.exe')),
      o = peOffsets(bytes);
    for (const end of new Set([
      0,
      1,
      2,
      60,
      63,
      64,
      o.pe,
      o.pe + 23,
      o.optional,
      o.optional + 1,
      o.optional + 111,
      o.table,
      o.table + 39,
      o.resource,
      o.resource + 15,
      o.names,
      o.languages,
      o.data,
      o.manifest,
      o.manifest + 1,
      bytes.length - 1,
    ]))
      await add('truncated-' + end, bytes.subarray(0, end), 'unknown');
    await add('text', Buffer.from('This is not an executable'), 'unknown');
    const corrupt = async (name, mutate) => {
      const b = Buffer.from(bytes);
      mutate(b);
      await add(name, b, 'unknown');
    };
    await corrupt('bad-lfanew', (b) => b.writeUInt32LE(0xffffffff, 60));
    await corrupt('bad-pe-signature', (b) => b.writeUInt32LE(0, o.pe));
    await corrupt('bad-optional-magic', (b) => b.writeUInt16LE(0, o.optional));
    await corrupt('bad-section-count', (b) => b.writeUInt16LE(0xffff, o.pe + 6));
    await corrupt('section-overflow', (b) => b.writeUInt32LE(0xffffffff, o.table + 16));
    await corrupt('oversized-directory', (b) => b.writeUInt16LE(4097, o.resource + 14));
    await corrupt('cycle', (b) => b.writeUInt32LE(0x80000000, o.type + 4));
    await corrupt('oversized-resource-offset', (b) => b.writeUInt32LE(0xffffffff, o.type + 4));
    await corrupt('fourth-tree-level', (b) => b.writeUInt32LE(0x80000000, o.languages + 20));
    await corrupt('oversized-manifest', (b) => b.writeUInt32LE(1024 * 1024 + 1, o.data + 4));
    await corrupt('manifest-rva-overflow', (b) => b.writeUInt32LE(0xffffffff, o.data));
    const manifest = async (name, xml, level, uiAccess = false) => {
      const b = Buffer.from(bytes),
        m = Buffer.from(xml);
      assert.ok(m.length <= b.readUInt32LE(o.data + 4));
      m.copy(b, o.manifest);
      b.writeUInt32LE(m.length, o.data + 4);
      await add(name, b, level, level === 'unknown' ? 'unreadable' : 'manifest', uiAccess);
    };
    await manifest(
      'case-insensitive',
      '<a><requestedExecutionLevel level="ASINVOKER" uiAccess="true" /></a>',
      'asInvoker',
      true,
    );
    await manifest('no-execution-level', '<a/>', 'none');
    await manifest(
      'dtd-prohibited',
      '<!DOCTYPE a [<!ENTITY x "asInvoker">]><a><requestedExecutionLevel level="&x;"/></a>',
      'unknown',
    );
    await manifest('invalid-xml', '<a><requestedExecutionLevel level="asInvoker"/></b>', 'unknown');
    await manifest('invalid-level', '<a><requestedExecutionLevel level="other"/></a>', 'unknown');
    const fallback = Buffer.from(bytes);
    fallback.writeUInt32LE(7, o.names + 16);
    await add('fallback-id', fallback, 'asInvoker');
    const arm64 = Buffer.from(bytes);
    arm64.writeUInt16LE(0xaa64, o.pe + 4);
    await add('arm64-header', arm64, 'asInvoker');
    const results = await inspect(scratch, paths);
    assert.equal(results.length, expected.length);
    for (let i = 0; i < results.length; i++)
      await t.test(expected[i].name, () => {
        const { level, source, uiAccess } = expected[i];
        assert.deepEqual(
          { level: results[i].level, source: results[i].source, uiAccess: results[i].uiAccess },
          { level, source, uiAccess },
        );
        assert.ok(results[i].reason);
        if (source === 'none')
          assert.equal(
            results[i].reason,
            'No manifest: Windows installer-detection heuristics can still elevate.',
          );
      });
  },
);

test(
  'EXE build preflight refuses required elevation only for user context',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = compiled(),
      f = await generationFixture(t),
      installerBytes = await readFile(join(scratch, 'requireAdministrator.exe'));
    const user = await f.build('Admin manifest user', {
      type: 'exe',
      installerBytes,
      recipe: { installContext: 'user' },
      release: { scope: 'user' },
    });
    assert.equal(user.failure?.code, 'USER_CONTEXT_EXE_REQUIRES_ADMIN');
    assert.match(
      user.failure.error,
      /manifest requires administrator rights.*Intune.*local administrators.*standard user.*All users \(SYSTEM\)/,
    );
    const system = await f.build('Admin manifest system', { type: 'exe', installerBytes });
    assert.equal(system.process.status, 0, system.process.stdout + system.process.stderr);
    assert.deepEqual(
      system.result.installationPlan.evidence.find((e) => e.kind === 'peManifest'),
      { kind: 'peManifest', level: 'requireAdministrator', source: 'manifest', uiAccess: false },
    );
    const stub = await f.build('Stub manifest user', {
      type: 'exe',
      recipe: { installContext: 'user' },
      release: { scope: 'user' },
    });
    assert.equal(stub.process.status, 0, stub.process.stdout + stub.process.stderr);
    assert.equal(
      stub.result.installationPlan.evidence.find((e) => e.kind === 'peManifest').level,
      'unknown',
    );
  },
);

test(
  'static MSI inspection checks all six ICE105 rules and releases every handle',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = tempDir('factory-static-msi-'),
      p = powershell('test/static-installer-checks-fixture.ps1', [
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
        '-Mode',
        'msi',
      ]);
    assert.equal(p.status, 0, p.stdout + p.stderr);
    const results = JSON.parse(p.stdout),
      rules = [
        'elevated-custom-action',
        'system-folder',
        'gac-assembly',
        'odbc-data-source',
        'service',
        'hklm-registry',
      ];
    for (const { name, result, deleted } of results)
      await t.test(name, () => {
        if (name === 'text') {
          assert.equal(result.eligible, 'unknown');
          return;
        }
        assert.equal(deleted, true);
        assert.deepEqual(result.rulesChecked, rules);
        if (name === 'clean' || name === 'missing') {
          assert.equal(result.eligible, 'plausible');
          assert.deepEqual(result.blockers, []);
        } else {
          assert.equal(result.eligible, 'blocked');
          assert.equal(result.blockers.length, 1);
          assert.equal(result.blockers[0].rule, name === 'multiple' ? 'service' : name);
          assert.equal(result.blockers[0].count, name === 'multiple' ? 5 : 1);
          assert.equal(result.blockers[0].sample.length, name === 'multiple' ? 3 : 1);
        }
      });
  },
);

test(
  'MSI structural refusals apply only to resolved user builds, preserving scope mismatch',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t),
      blockers = [{ rule: 'service', count: 2, sample: ['One', 'Two'] }];
    for (const context of ['user', 'system'])
      for (const eligible of ['blocked', 'plausible', 'unknown']) {
        const b = await f.build(context + ' ' + eligible, {
          recipe: { installContext: context },
          payload: {
            testMsiEligibility: {
              eligible,
              blockers: eligible === 'blocked' ? blockers : [],
              rulesChecked: [],
            },
          },
        });
        if (context === 'user' && eligible === 'blocked') {
          assert.equal(b.failure?.code, 'USER_CONTEXT_MSI_NOT_PER_USER');
          assert.match(b.failure.error, /service \(2\).*standard user cannot complete/);
        } else {
          assert.equal(b.process.status, 0, b.process.stdout + b.process.stderr);
          assert.deepEqual(
            b.result.installationPlan.evidence.find((e) => e.kind === 'msiStaticChecks').perUser,
            { eligible, blockers: eligible === 'blocked' ? blockers : [] },
          );
        }
      }
    const machine = await f.build('Machine with blockers', {
      recipe: { installContext: 'user' },
      msi: { ALLUSERS: '1' },
      payload: { testMsiEligibility: { eligible: 'blocked', blockers, rulesChecked: [] } },
    });
    assert.equal(machine.failure?.code, 'MSI_SCOPE_MISMATCH');
    const text = await f.build('Text MSI unknown', { recipe: { installContext: 'user' } });
    assert.equal(text.process.status, 0, text.process.stdout + text.process.stderr);
    assert.equal(
      text.result.installationPlan.evidence.find((e) => e.kind === 'msiStaticChecks').perUser
        .eligible,
      'unknown',
    );
  },
);

function advanced() {
  const scratch = tempDir('factory-static-advanced-'),
    p = powershell('test/static-installer-checks-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
      '-Mode',
      'advanced',
    ]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  return { scratch, result: JSON.parse(p.stdout) };
}
test(
  'public MSI transforms deploy from package Files when the MSI is nested',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { scratch } = advanced(),
      f = await generationFixture(t),
      built = await f.build('Public transform', {
        installerBytes: await readFile(join(scratch, 'Files/base.msi')),
        files: { 'argument.mst': await readFile(join(scratch, 'Files/scope-machine.mst')) },
        recipe: {
          installArgs: 'ALLUSERS=1 TRANSFORMS=argument.mst NOTE="run TRANSFORMS=other.mst"',
        },
      });
    assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
    const script = (await built.files())['Invoke-AppDeployToolkit.ps1'],
      command = script
        .toString('utf8')
        .split(/\r?\n/)
        .find((s) => /^\s+Start-ADTMsiProcess -Action Install /.test(s));
    assert.match(command, /-Transforms .*Join-Path \$adtSession.DirFiles/);
    assert.doesNotMatch(command, /TRANSFORMS=argument\.mst/);
    assert.match(command, /NOTE="run TRANSFORMS=other\.mst"/);
    assert.ok(!script.includes(Buffer.from(f.dataDir)), 'No build-host path is deployed');
    assert.equal(
      built.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').scope,
      'machine',
    );
    const golden =
      'test/golden/installation-context-system/msi-public-transform/Invoke-AppDeployToolkit.ps1';
    if (process.env.FACTORY_WRITE_SYSTEM_GOLDENS === '1') {
      const { mkdir } = await import('node:fs/promises');
      assertRecoveryRemovalDelta(script, await readFile(golden), golden);
      await mkdir(join(golden, '..'), { recursive: true });
      await writeFile(golden, script);
    }
    assert.deepEqual(script, scopeGoldenFailureSignatures(await readFile(golden), 'msi'));
  },
);
test(
  'MSI transforms resolve scope in memory and property classification covers each kind',
  { skip: process.platform !== 'win32' },
  () => {
    const { result: r } = advanced();
    assert.equal(r.machine.status, 'applied');
    assert.equal(r.machine.properties.ALLUSERS, '1');
    assert.equal(r.user.properties.ALLUSERS, '2');
    assert.equal(r.user.properties.MSIINSTALLPERUSER, '1');
    assert.equal(r.machineScope.scope, 'machine');
    assert.equal(r.userScope.scope, 'user');
    assert.equal(r.userScope.resolved.ALLUSERS.provenance, 'transform-applied');
    assert.equal(r.overrideScope.scope, 'machine');
    assert.equal(r.overrideScope.resolved.ALLUSERS.provenance, 'command-line');
    assert.equal(r.privateOverrideScope.scope, 'user');
    assert.equal(r.privateOverrideScope.resolved.ALLUSERS.provenance, 'transform-applied');
    assert.equal(r.privateTransform.paths.length, 0);
    assert.equal(r.invalid.status, 'unresolved');
    assert.equal(r.invalidScope.scope, 'unresolved');
    assert.equal(r.accepted.status, 'accepted');
    assert.equal(r.accepted.paths.length, 2);
    assert.deepEqual(r.accepted.names, ['scope-machine.mst', 'scope-user.mst']);
    assert.equal(r.absoluteInside.status, 'accepted');
    assert.deepEqual(r.absoluteInside.names, ['scope-user.mst']);
    for (const key of ['refused', 'refusedAbsolute', 'missing', 'tooMany'])
      assert.equal(r[key].status, 'unresolved', key);
    assert.equal(r.baseUnchanged, true);
    assert.equal(r.blocker.eligible, 'blocked');
    assert.equal(r.blocker.blockers[0].rule, 'service');
    assert.equal(r.caseAssignments.lowerName, '1');
    assert.equal(r.caseAssignments.LOWERNAME, undefined);
    assert.equal(r.usage.scanTruncated, false);
    assert.equal(r.usage.readable, true);
    const props = Object.fromEntries(r.usage.properties.map((p) => [p.name, p]));
    for (const [name, kind] of Object.entries({
      ADDLOCAL: 'engine',
      ALLUSERS: 'engine',
      ARPSYSTEMCOMPONENT: 'engine',
      CUSTOMDEFINED: 'defined',
      INSTALLDIR: 'defined',
      TRANSFORMDEFINED: 'defined',
      FORMATTED: 'referenced',
      CONDITIONFLAG: 'referenced',
      UNUSED: 'unrecognized',
      PREFIX: 'unrecognized',
      QUOTED: 'unrecognized',
      ARPUNKNOWN: 'unrecognized',
      lowerName: 'private',
    })) {
      assert.equal(props[name].kind, kind, name);
      assert.equal(props[name].private, kind === 'private');
      assert.ok(props[name].evidence.length);
    }
    assert.equal(r.truncated.scanTruncated, true);
    assert.equal(r.truncated.readable, true);
    assert.equal(r.unknown.readable, false);
    assert.equal(r.unknown.properties.find((p) => p.name === 'UNUSED').kind, 'unknown');
  },
);

test(
  'MSI classification stops after properties are known while validating databases and transforms',
  { skip: process.platform !== 'win32' },
  () => {
    const { result: r } = advanced();
    assert.equal(r.knownUsage.readable, true);
    assert.equal(r.knownUsage.scanTruncated, false);
    assert.deepEqual(
      r.knownUsage.properties.map((p) => p.kind),
      ['engine', 'private'],
    );
    assert.deepEqual(r.knownQueries, ['SELECT `Name` FROM `_Tables`']);
    assert.equal(r.definedUsage.readable, true);
    assert.equal(r.definedUsage.scanTruncated, false);
    assert.ok(r.definedUsage.properties.every((p) => p.kind === 'defined'));
    assert.ok(r.definedQueries.some((q) => q.includes('FROM `Property`')));
    assert.ok(r.definedQueries.some((q) => q.includes('FROM `Directory`')));
    assert.ok(r.definedQueries.every((q) => !q.includes('FROM `VendorText`')));
    assert.equal(r.negativeUsage.properties[0].kind, 'unrecognized');
    assert.equal(r.negativeUsage.scanTruncated, false);
    assert.ok(r.negativeQueries.some((q) => q.includes('FROM `VendorText`')));
    assert.ok(r.negativeQueries.some((q) => q.includes('FROM `ZTail`')));
    assert.equal(r.referencedUsage.readable, true);
    assert.equal(r.referencedUsage.scanTruncated, false);
    assert.ok(r.referencedUsage.properties.every((p) => p.kind === 'referenced'));
    assert.ok(r.referencedQueries.some((q) => q.includes('FROM `VendorText`')));
    assert.ok(r.referencedQueries.every((q) => !q.includes('FROM `ZTail`')));
    for (const key of ['knownInvalid', 'knownUnresolved', 'knownUnreadable']) {
      assert.equal(r[key].readable, false, key);
      assert.equal(r[key].scanTruncated, true, key);
    }
    assert.equal(r.baseUnchanged, true);
  },
);

test(
  'MSI build evidence uses transforms and emits at most ten advisory property notes',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { scratch } = advanced(),
      f = await generationFixture(t),
      installerBytes = await readFile(join(scratch, 'Files/base.msi')),
      files = {
        'scope-user.mst': await readFile(join(scratch, 'Files/scope-user.mst')),
        'scope-machine.mst': await readFile(join(scratch, 'Files/scope-machine.mst')),
        'scope-blocker.mst': await readFile(join(scratch, 'Files/scope-blocker.mst')),
      };
    const user = await f.build('Transformed user', {
      installerBytes,
      files,
      msi: { ALLUSERS: '2', MSIINSTALLPERUSER: '0' },
      recipe: {
        installContext: 'user',
        installArgs: 'ALLUSERS=2 TRANSFORMS=scope-user.mst UNUSED=1 lowerName=1 INSTALLDIR=x',
      },
    });
    assert.equal(user.process.status, 0, user.process.stdout + user.process.stderr);
    const evidence = user.result.installationPlan.evidence.find(
      (e) => e.kind === 'msiStaticChecks',
    );
    assert.equal(evidence.perUser.eligible, 'plausible');
    assert.equal(evidence.properties.find((p) => p.name === 'INSTALLDIR').kind, 'defined');
    assert.equal(
      user.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').resolved
        .MSIINSTALLPERUSER.provenance,
      'transform-applied',
    );
    assert.ok(
      user.result.buildNotes.includes(
        "MSI property UNUSED is not found in the MSI's tables; it has no effect unless a custom action reads it.",
      ),
    );
    assert.ok(
      user.result.buildNotes.includes(
        'MSI property lowerName is private and cannot be set from the command line.',
      ),
    );
    const system = await f.build('Transformed system', {
      installerBytes,
      files,
      recipe: { installArgs: 'TRANSFORMS=scope-machine.mst' },
    });
    assert.equal(system.process.status, 0, system.process.stdout + system.process.stderr);
    assert.equal(
      system.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').scope,
      'machine',
    );
    const blocked = await f.build('Transformed blocker', {
      installerBytes,
      files,
      recipe: { installContext: 'user', installArgs: 'ALLUSERS=2 TRANSFORMS=scope-blocker.mst' },
      msi: { ALLUSERS: '2', MSIINSTALLPERUSER: '0' },
    });
    assert.equal(blocked.failure?.code, 'USER_CONTEXT_MSI_NOT_PER_USER');
    const refused = await f.build('Outside transform', {
      installerBytes,
      recipe: { installArgs: 'TRANSFORMS=../outside.mst' },
    });
    assert.equal(refused.process.status, 0, refused.process.stdout + refused.process.stderr);
    assert.match(refused.result.buildNotes.join('\n'), /MSI transforms unresolved/);
    assert.equal(
      refused.result.installationPlan.evidence.find((e) => e.kind === 'msiStaticChecks').perUser
        .eligible,
      'unknown',
    );
    const invalid = await f.build('Invalid transform', {
      installerBytes,
      files: { 'invalid.mst': 'Invalid transform' },
      recipe: { installArgs: 'TRANSFORMS=invalid.mst' },
    });
    assert.equal(invalid.process.status, 0, invalid.process.stdout + invalid.process.stderr);
    assert.match(invalid.result.buildNotes.join('\n'), /could not be inspected or applied/);
    const many = await f.build('Many properties', {
      installerBytes,
      recipe: {
        installArgs:
          'lowerName=1 ' + Array.from({ length: 15 }, (_, i) => `UNUSED${i}=1`).join(' '),
      },
    });
    assert.equal(many.process.status, 0, many.process.stdout + many.process.stderr);
    assert.equal(many.result.buildNotes.filter((n) => n.startsWith('MSI property ')).length, 10);
  },
);
