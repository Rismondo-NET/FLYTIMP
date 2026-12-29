import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
import { updateMarkerId } from '../server/reuse.js';
import { classifyFailure, failureCatalogue } from '../server/update-failure-classes.js';
import { UpdateHealth } from '../server/update-health.js';
import { fixture, now, at } from './content-delivery-fixture.js';

test('Access denied matches the HRESULT only; raw installer exit 5 remains uncatalogued', () => {
  const result = classifyFailure({ errorHex: '0x80070005' });
  assert.equal(result.class, 'unknown');
  assert.equal(result.title, 'Access denied (0x80070005)');
  assert.equal(result.remedy, 'investigate');
  assert.equal(result.basis, 'official');
  assert.equal(result.confidence, 'unknown');
  assert.match(result.explanation, /code alone cannot/i);
  assert.match(result.explanation, /permissions.*in-use file.*security block/i);
  const entry = failureCatalogue.entries.find((e) => e.id === result.entryId);
  assert.deepEqual(entry.match.exitCodes, []);
  for (const errorCode of [5, '5']) assert.equal(classifyFailure({ errorCode }).class, 'unknown');
  assert.equal(classifyFailure({ errorCode: 5, errorHex: '0x00000005' }).class, 'unknown');
});

test('uncatalogued HRESULT wording decodes only the standard Win32 facility', () => {
  assert.equal(
    classifyFailure({ errorHex: '0x80070020' }).title,
    '0x80070020 (not yet catalogued) - reported as Windows error 32; Intune also uses this form for an installer exit code of 32',
  );
  assert.equal(
    classifyFailure({ errorCode: -2147024864 }).title,
    '0x80070020 (not yet catalogued) - reported as Windows error 32; Intune also uses this form for an installer exit code of 32',
  );
  for (const code of ['0x87D01234', '0xA0070020', '0x80040020', '0x00000020']) {
    const result = classifyFailure({ errorHex: code });
    assert.match(result.title, /not yet catalogued/);
    assert.doesNotMatch(result.title, /Windows error/);
  }
  assert.doesNotMatch(classifyFailure({ errorCode: 'bad' }).title, /Windows error/);
  assert.equal(
    classifyFailure({ errorHex: '0x87D1041C', errorCode: 1603 }).title,
    'Conflicting reported codes',
  );
});

const ui = readFileSync('public/update-health-ui.js', 'utf8');
const escape = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;');
test('unknown evidence drawer names reporting coverage, dates, context, marker exits and scoped support request', (t) => {
  const f = fixture(t),
    recipe = f.recipe('r');
  const pub = f.pub('unknown', 'r', 2);
  f.store.put('remediationEvidence', {
    id: 'customer:a',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    markersAt: at,
    markers: [{ markerId: updateMarkerId(recipe), state: 'failed', version: '2', exitCode: 5 }],
  });
  const health = new UpdateHealth(f.store, {
    deviceReporting: { detail: () => ({ devices: { rows: [] } }) },
    now,
  });
  const issue = f.store.put('updateHealthIssue', {
    id: 'unknown',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    publicationId: pub.id,
    appId: pub.appId,
    recipeId: recipe.id,
    application: recipe.name,
    version: '2',
    class: 'unknown',
    classTitle: 'Unknown code',
    status: 'open',
    codes: ['0x80070020'],
    sampleDevices: ['a', 'b'],
    deviceCount: 2,
    reportingDeviceCount: 2,
    firstSeenAt: at,
    lastSeenAt: at,
    evidenceAt: at,
    recommendation: 'investigate',
    classification: classifyFailure({ errorHex: '0x80070020' }),
  });
  const detail = health.issue(f.tenant, issue.id, true);
  assert.equal(detail.installContext, 'system');
  assert.deepEqual(detail.packageMarkerExitCodes, [5]);
  f.store.put('recipe', { ...recipe, filters: { Language: 'en-US' } });
  assert.deepEqual(health.issue(f.tenant, issue.id).packageMarkerExitCodes, [5]);
  const c = vm.createContext({
    esc: escape,
    date: (v) => v,
    currentUser: { role: 'operator' },
    URL,
    state: { tenant: { name: 'Example customer' } },
    Date,
    applicationHref: () => '#application/r',
  });
  vm.runInContext(consoleFormatSource + ui + '\nupdateHealthFixMarkup = () => "";', c);
  const html = c.updateHealthDrawerMarkup(detail);
  assert.match(html, /<p class="muted">Example customer · Update health · /);
  assert.match(html, /2 of 2 reporting devices/);
  assert.match(html, /does not mean every assigned device/i);
  assert.match(html, /First seen/);
  assert.match(html, /Last seen/);
  assert.match(html, /Install context.*System/s);
  assert.match(html, /Package marker exit codes.*5/s);
  assert.match(html, /structured.*support.*evidence.*request/i);
  assert.match(html, /data-uh-support="a"/);
  assert.match(html, /0x80070020 \(not yet catalogued\) - reported as Windows error 32/);
});
