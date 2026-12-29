import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { generationFixture, powershell } from './installation-generation-fixture.js';
import { effectiveRunningApp } from '../server/running-app-defaults.js';
import { classifyFailure } from '../server/update-failure-classes.js';
import { defaults } from '../server/domain.js';

const expectedReasons = {
  'configuration-deferral': 'configuration',
  'configuration-timeout': 'configuration',
  'prompt-deferral': 'user-deferral-or-prompt-timeout',
  'prompt-timeout': 'user-deferral-or-prompt-timeout',
  'unattended-skip': 'unattended-or-multiple-sessions',
  'outside-session': 'conflict-outside-user-session',
  'interactive-user-changed': 'interactive-user-changed',
  'silent-window': 'silent-window',
  'defer-interval': 'defer-interval',
  'busy-user': 'user-busy',
  'remaining-conflict': 'remaining-conflict',
  'relaunch-without-admin': 'relaunch-blocking-requires-administrator',
  'discovery-unavailable': 'discovery-unavailable',
  'conflict-recheck-unavailable': 'conflict-recheck-unavailable',
  'native-log-in-use': 'application-in-use',
  'source-reported-in-use': 'application-in-use',
  'learned-root-conflict': 'learned-remaining-conflict',
  'learned-root-uncertain': 'learned-discovery-unavailable',
};

function assertWaiting(evidence) {
  const [concurrent, ...duplicateConcurrentSites] = evidence.literalExitSites.filter(
    (row) =>
      row.file === 'InstallerLogging.ps1' &&
      row.functionName === 'Complete-FactoryNativeInstallerFailure' &&
      row.code === 1618,
  );
  assert.ok(concurrent, 'native concurrency has a literal 1618 exit');
  assert.equal(duplicateConcurrentSites.length, 0, 'only one native concurrency exit');
  assert.equal(evidence.concurrencyExitCode, 1618, 'source-reported concurrency exits 1618');
  for (const row of [
    ...evidence.outcomes,
    ...evidence.literalExitSites.filter((row) => row !== concurrent),
  ]) {
    for (const errorCode of [row.code, '0x' + (0x80070000 + row.code).toString(16)])
      assert.equal(
        classifyFailure({ errorCode }).class,
        'waiting',
        `WAITING_CONFORMANCE: ${row.name || `${row.file}:${row.line}`} (${errorCode})`,
      );
    assert.equal(row.code, 1602, 'the waiting contract uses 1602 / 0x80070642');
  }
  assert.deepEqual(
    Object.fromEntries(evidence.outcomes.map((row) => [row.name, row.reason])),
    expectedReasons,
    'all generated waiting paths must execute with their own reason',
  );
  assert.equal(evidence.literalExitSites.length, 9, 'enumerate every literal endpoint exit site');
  for (const errorCode of [5, '0x80070005'])
    assert.notEqual(classifyFailure({ errorCode }).class, 'waiting');
  for (const errorCode of [1618, '0x80070652'])
    assert.equal(classifyFailure({ errorCode }).class, 'transient');
}

test('generated waiting exits conform to Update health, and a changed endpoint exit is rejected', async (t) => {
  const f = await generationFixture(t);
  const [product] = JSON.parse(await readFile('catalog/registered-products.json', 'utf8'));
  const resolved = effectiveRunningApp({ name: product.name }, undefined, defaults);
  const built = await f.build(product.name, {
    type: 'exe',
    release: { installerType: 'inno' },
    recipe: {
      publisher: product.publisher,
      runningApp: { ...resolved.recipe.runningApp, language: 'de' },
    },
    payload: {
      settings: resolved.settings,
      markerId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    },
  });
  assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
  const source = join(built.outputRoot, 'Source');
  const run = () => {
    const result = powershell('test/running-app-waiting-conformance-fixture.ps1', [
      '-Root',
      resolve('.'),
      '-Output',
      f.dataDir,
      '-Source',
      source,
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout.trim());
  };
  assertWaiting(run());
  const helper = join(source, 'SupportFiles/FactoryScripts/RunningAppPolicy.ps1');
  const original = await readFile(helper);
  const from = "'remaining-conflict';Close-ADTSession -ExitCode 1602";
  assert.ok(original.includes(Buffer.from(from)), 'mutation target must exist');
  try {
    await writeFile(helper, original.toString().replace(from, from.replace('1602', '1618')));
    assert.throws(() => assertWaiting(run()), /WAITING_CONFORMANCE: remaining-conflict.*1618/);
    t.diagnostic(
      'remaining-conflict 1602 -> 1618: KILLED by real generated-artifact classification',
    );
  } finally {
    await writeFile(helper, original);
  }
});
