import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { UpdateHealth } from '../server/update-health.js';
import { DeviceReporting } from '../server/device-reporting.js';
import {
  classifyFailure,
  failureGroupTitle,
  failureGroupClassification,
} from '../server/update-failure-classes.js';
import { Attention } from '../server/attention.js';
import { notificationEmailContext, renderNotificationEmail } from '../server/notification-email.js';
import { fixture, now, at } from './content-delivery-fixture.js';

test('F4 all group codes supply the read-time issue list, Home and email even when device classes disagree', (t) => {
  const f = fixture(t);
  f.recipe('r');
  const pub = f.pub('hex', 'r', 2);
  const codes = ['0x87D1041C', '0x80070643', '0x80070020', '0x80070021'];
  f.store.put('deploymentTelemetry', {
    id: JSON.stringify([f.tenant.id, pub.appId]),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: pub.appId,
    requiredVersion: '2',
    appStatus: 'available',
    collectedAt: at,
    devices: {
      complete: true,
      rows: codes.map((errorCode, i) => ({
        deviceId: i < 2 ? 'a' : 'b',
        state: 'failed',
        errorCode,
        reportedAt: at,
      })),
    },
    users: { complete: true, rows: [] },
    assignments: { complete: true, rows: [] },
  });
  const reporting = new DeviceReporting(
    f.store,
    {
      request() {
        throw Error('No Graph');
      },
    },
    { now },
  );
  const health = new UpdateHealth(f.store, { deviceReporting: reporting, now });
  health.evaluate(f.tenant);
  const saved = f.store.all('updateHealthIssue')[0];
  const list = health.issues(f.tenant, true)[0];
  const home = new Attention(f.store, { now })
    .forTenant(f.tenant.id)
    .find((r) => r.kind === 'updateHealth');
  const event = {
    id: 'event',
    type: 'update-health.issue',
    tenantId: f.tenant.id,
    resourceId: saved.id,
    occurredAt: at,
  };
  const context = notificationEmailContext(f.store, f.tenant, event);
  const emailTitle = context.facts.find(([key]) => key === 'Failure class')[1];
  for (const title of [failureGroupTitle(saved), list.classTitle, emailTitle]) {
    for (const code of codes) assert.ok(title.includes(code), `${code} missing from ${title}`);
    assert.ok(title.length <= 200);
    assert.doesNotMatch(title, /Code unavailable/);
    assert.equal(title, list.classTitle);
  }
  for (const code of codes) assert.ok(home.detail.includes(code));
  assert.ok(home.detail.length <= 240);
  const email = renderNotificationEmail(event, context);
  for (const code of codes) {
    assert.ok(email.text.includes(code));
    assert.ok(email.html.includes(code));
  }
  // Older records can still carry the wrong stored title: each read surface must repair its display.
  f.store.put('updateHealthIssue', {
    ...saved,
    classTitle: 'Code unavailable (not yet catalogued)',
  });
  assert.equal(
    new Attention(f.store, { now }).forTenant(f.tenant.id).find((r) => r.kind === 'updateHealth')
      .detail,
    list.classTitle,
  );
  assert.equal(
    notificationEmailContext(f.store, f.tenant, event).facts.find(
      ([key]) => key === 'Failure class',
    )[1],
    list.classTitle,
  );
});

const persistedUnknown = {
  class: 'unknown',
  confidence: 'unknown',
  entryId: null,
  title: 'Unknown code',
  explanation: null,
  remedy: 'investigate',
  basis: null,
  sources: [],
  rawValue: null,
};

for (const surface of ['list', 'Home', 'email'])
  test(`FIX7 F2 a long single-word code keeps a useful prefix on ${surface}`, (t) => {
    const f = fixture(t);
    const code = 'E'.repeat(250);
    const issue = f.store.put('updateHealthIssue', {
      id: 'single-word',
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      class: 'unknown',
      codes: [code],
      classTitle: 'Unknown code',
      status: 'open',
      deviceCount: 1,
      reportingDeviceCount: 1,
      evidenceAt: at,
    });
    let text;
    if (surface === 'list') {
      const health = new UpdateHealth(f.store, { now });
      text = health.issues(f.tenant, true)[0].classTitle;
    } else if (surface === 'Home') {
      text = new Attention(f.store, { now })
        .forTenant(f.tenant.id)
        .find((row) => row.kind === 'updateHealth').detail;
    } else {
      const event = { type: 'update-health.issue', resourceId: issue.id };
      const context = notificationEmailContext(f.store, { ...f.tenant, name: code }, event);
      text = context.facts.find(([key]) => key === 'Failure class')[1];
      assert.equal(context.customer, 'E'.repeat(199) + '…');
      const email = renderNotificationEmail(event, context);
      assert.ok(email.text.includes('E'.repeat(199) + '…'));
      assert.ok(email.html.includes('E'.repeat(199) + '…'));
    }
    assert.equal(text, 'E'.repeat(199) + '…');
    assert.equal(failureGroupTitle(issue), text);
  });

test('read-time unknown meaning overlays only title and explanation without changing persisted facts', () => {
  const classification = { ...persistedUnknown, rawValue: '0x80070005' };
  const before = structuredClone(classification);
  const single = failureGroupClassification({
    class: 'unknown',
    codes: ['0x80070005', '-2147024891'],
    classification,
  });
  assert.equal(single.title, 'Access denied (0x80070005)');
  assert.match(single.explanation, /Intune also reports an installer exit code/i);
  assert.deepEqual({ ...single, title: before.title, explanation: before.explanation }, before);
  assert.deepEqual(classification, before, 'read-time meaning never mutates the saved facts');
});

test('read-time mixed, conflicting and unmatched codes keep the saved unknown classification', () => {
  for (const codes of [
    ['0x00000643', '0x00000652'], // Different classes.
    ['0x80070DB1', '0x80070DBA'], // Different entries in the same class.
    ['0x80070005', '0x80070020'], // One explained unknown and one uncatalogued code.
    ['0x80070020'],
    [],
  ]) {
    const classification = { ...persistedUnknown };
    assert.deepEqual(
      failureGroupClassification({ class: 'unknown', codes, classification }),
      classification,
    );
  }
});

test('marker-confirmed detection with an uncatalogued code keeps all saved classification facts', () => {
  const classification = {
    class: 'detection',
    confidence: 'confirmed',
    entryId: 'factory-verification',
    title: 'Post-install verification failed',
    explanation: 'The package reported completed negative detection.',
    remedy: 'refresh-detection',
    basis: 'factory',
    sources: [],
    rawValue: 69050,
  };
  assert.deepEqual(
    failureGroupClassification({
      class: 'detection',
      codes: ['0x00003039'],
      classification,
      deviceReported: { devices: 1, classes: { detection: 1 }, latestAt: at },
    }),
    classification,
  );
});

test('read-time code meaning never changes persisted probable or confirmed evidence', () => {
  for (const confidence of ['probable', 'confirmed']) {
    const classification = {
      ...persistedUnknown,
      confidence,
      basis: 'support-answer',
      title: 'Saved evidence title',
      explanation: 'Saved evidence explanation',
    };
    assert.deepEqual(
      failureGroupClassification({ class: 'unknown', codes: ['0x80070005'], classification }),
      classification,
    );
  }
  for (const evidence of [
    { deviceReported: { devices: 1, classes: { unknown: 1 }, latestAt: at } },
    { evidenceLabels: ['intune-reported', 'device-reported'] },
  ]) {
    const classification = { ...persistedUnknown };
    assert.deepEqual(
      failureGroupClassification({
        class: 'unknown',
        codes: ['0x80070005'],
        classification,
        ...evidence,
      }),
      classification,
    );
  }
});

test('read-time unknown entry never replaces saved environment or installer classifications', () => {
  for (const className of ['environment', 'installer']) {
    const classification = {
      ...persistedUnknown,
      class: className,
      title: 'Saved class title',
      explanation: 'Saved class explanation',
      basis: 'official',
    };
    assert.deepEqual(
      failureGroupClassification({ class: className, codes: ['0x80070005'], classification }),
      classification,
    );
  }
  const classification = { ...persistedUnknown, title: 'Saved unknown title' };
  assert.deepEqual(
    failureGroupClassification({
      class: 'unknown',
      codes: ['0x00000643', '0x80070643'],
      classification,
    }),
    classification,
    'even one matching installer entry cannot explain a saved unknown cause',
  );
});

test('M6 many codes have a bounded shared title with an accurate more tail on every surface', (t) => {
  const f = fixture(t);
  const codes = Array.from(
    { length: 40 },
    (_, i) => '0x8007' + (0x100 + i).toString(16).toUpperCase().padStart(4, '0'),
  );
  const issue = f.store.put('updateHealthIssue', {
    id: 'many',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    class: 'unknown',
    codes,
    classTitle: 'old',
    status: 'open',
    deviceCount: 40,
    reportingDeviceCount: 40,
    evidenceAt: at,
    firstSeenAt: at,
  });
  const title = failureGroupTitle(issue);
  const displayed = codes.filter((code) => title.includes(code)).length;
  assert.ok(displayed > 0 && displayed < codes.length);
  assert.match(title, new RegExp(`\\+${codes.length - displayed} more$`));
  assert.ok(title.length <= 200);
  const health = new UpdateHealth(f.store, {
    deviceReporting: new DeviceReporting(f.store, {}, { now }),
    now,
  });
  const home = new Attention(f.store, { now })
    .forTenant(f.tenant.id)
    .find((row) => row.kind === 'updateHealth');
  const email = notificationEmailContext(f.store, f.tenant, {
    type: 'update-health.issue',
    resourceId: issue.id,
  });
  assert.equal(health.issues(f.tenant, true)[0].classTitle, title);
  assert.equal(home.detail, title);
  assert.equal(email.facts.find(([key]) => key === 'Failure class')[1], title);
  assert.ok(home.detail.length <= 240);
  assert.ok(email.facts.find(([key]) => key === 'Failure class')[1].length <= 200);
});

test('M6 explained unknown code keeps the Home detail and email meaning independently bounded', (t) => {
  const f = fixture(t);
  const issue = f.store.put('updateHealthIssue', {
    id: 'explained',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    class: 'unknown',
    codes: ['0x80070005'],
    classification: { ...persistedUnknown },
    status: 'open',
    deviceCount: 2,
    reportingDeviceCount: 2,
    evidenceAt: at,
  });
  const home = new Attention(f.store, { now })
    .forTenant(f.tenant.id)
    .find((row) => row.kind === 'updateHealth');
  const email = notificationEmailContext(f.store, f.tenant, {
    type: 'update-health.issue',
    resourceId: issue.id,
  });
  assert.match(home.detail, /Access denied.*Intune also reports/);
  assert.ok(home.detail.length <= 240, 'Home title plus explanation stays within 240');
  const meaning = email.facts.find(([key]) => key === 'Code meaning')[1];
  assert.match(meaning, /Intune also reports/);
  assert.ok(meaning.length <= 200, 'email code meaning stays within 200');
  for (const [surface, text, full] of [
    [
      'Home',
      home.detail,
      failureGroupTitle(issue) + ' · ' + failureGroupClassification(issue).explanation,
    ],
    ['email', meaning, failureGroupClassification(issue).explanation],
  ]) {
    assert.ok(text.endsWith('…'), surface + ' marks omitted text');
    const prefix = text.slice(0, -1);
    assert.ok(full.startsWith(prefix));
    assert.match(full.slice(prefix.length), /^\s/, surface + ' clips at a word boundary');
  }
});

test('M6 raw non-numeric codes and legacy titles cannot inject control characters into title, Home or email', (t) => {
  const f = fixture(t);
  const issue = f.store.put('updateHealthIssue', {
    id: 'malformed',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    class: 'unknown',
    codes: ['bad\u0000code\u0007\r\nforged\u007f'],
    status: 'open',
    deviceCount: 1,
    reportingDeviceCount: 1,
    evidenceAt: at,
  });
  const event = { id: 'event', type: 'update-health.issue', resourceId: issue.id, occurredAt: at };
  const context = notificationEmailContext(f.store, f.tenant, event);
  const email = renderNotificationEmail(event, context);
  const home = new Attention(f.store, { now })
    .forTenant(f.tenant.id)
    .find((row) => row.kind === 'updateHealth');
  for (const value of [
    failureGroupTitle(issue),
    home.detail,
    context.facts.find(([key]) => key === 'Failure class')[1],
  ])
    assert.doesNotMatch(value, /[\x00-\x1f\x7f]/);
  assert.doesNotMatch(email.text, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.ok(!email.text.includes('\nforged'));
});

test('F3 every free-text surface clips complete words and marks omitted text', (t) => {
  const f = fixture(t);
  const code = Array.from({ length: 50 }, (_, i) => 'word' + i).join(' ');
  const issue = f.store.put('updateHealthIssue', {
    id: 'long-text',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    class: 'unknown',
    classTitle: 'Unknown code',
    codes: [code],
    status: 'open',
    deviceCount: 1,
    reportingDeviceCount: 1,
    evidenceAt: at,
  });
  const fullTitle = classifyFailure({ errorHex: code }).title;
  const title = failureGroupTitle(issue);
  const context = notificationEmailContext(
    f.store,
    { ...f.tenant, name: code },
    { type: 'update-health.issue', resourceId: issue.id },
  );
  const home = new Attention(f.store, { now })
    .forTenant(f.tenant.id)
    .find((r) => r.kind === 'updateHealth');
  for (const [text, full, max] of [
    [title, fullTitle, 200],
    [context.customer, code, 200],
    [home.detail, fullTitle, 240],
  ]) {
    assert.ok(text.length <= max);
    assert.ok(text.endsWith('…'));
    assert.ok(full.startsWith(text.slice(0, -1)));
    assert.match(
      full.slice(text.length - 1),
      /^\s/,
      'the next character belongs to a word separator',
    );
  }
});

test('F4 multiple unknown devices include every code regardless of device order', (t) => {
  const f = fixture(t);
  f.recipe('r');
  const pub = f.pub('unknown', 'r', 2);
  const reporting = new DeviceReporting(f.store, {}, { now });
  const health = new UpdateHealth(f.store, { deviceReporting: reporting, now });
  let title;
  for (const codes of [
    ['0x80070020', '0x80070021'],
    ['0x80070021', '0x80070020'],
  ]) {
    f.store.put('deploymentTelemetry', {
      id: JSON.stringify([f.tenant.id, pub.appId]),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: pub.appId,
      requiredVersion: '2',
      appStatus: 'available',
      collectedAt: at,
      devices: {
        complete: true,
        rows: codes.map((errorCode, i) => ({
          deviceId: String(i),
          state: 'failed',
          errorCode,
          reportedAt: at,
        })),
      },
      users: { complete: true, rows: [] },
      assignments: { complete: true, rows: [] },
    });
    health.evaluate(f.tenant);
    const saved = f.store.all('updateHealthIssue')[0];
    const presented = health.issues(f.tenant, true)[0].classTitle;
    for (const code of codes) assert.ok(presented.includes(code));
    if (title) assert.equal(presented, title);
    title = presented;
  }
});

test('F5/F6 Win32 boundary decoding excludes success and hedges Intune installer exits', () => {
  assert.doesNotMatch(classifyFailure({ errorHex: '0x80070000' }).title, /Windows error|exit code/);
  for (const [code, exit] of [
    ['0x80070004', 4],
    ['0x8007FFFF', 65535],
    ['0x80070020', 32],
  ]) {
    const title = classifyFailure({ errorHex: code }).title;
    assert.match(title, new RegExp(`reported as Windows error ${exit}`));
    assert.match(
      title,
      new RegExp(`Intune also uses this form for an installer exit code of ${exit}`),
    );
  }
});

test('F6/F7 Access denied has an honest explanation and a catalogue heading with class secondary', (t) => {
  const classification = classifyFailure({ errorHex: '0x80070005' });
  assert.equal(classification.title, 'Access denied (0x80070005)');
  assert.match(
    classification.explanation,
    /Intune also reports an installer exit code of 5 in this form/,
  );
  assert.match(
    classification.explanation,
    /code alone cannot establish whether this was a permissions problem, an in-use file, a security block or a user cancellation/i,
  );
  assert.match(
    classification.explanation,
    /Inno Setup uses 5 when the user cancels during installation or chooses Abort/,
  );
  assert.match(classification.explanation, /files in use can lead to such an abort/);
  assert.equal(classification.remedy, 'investigate');
  assert.equal(classifyFailure({ errorCode: 5 }).class, 'unknown');
  const f = fixture(t);
  f.recipe('r');
  const pub = f.pub('hex', 'r', 2);
  f.store.put('updateHealthIssue', {
    id: 'old',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: pub.appId,
    publicationId: pub.id,
    recipeId: 'r',
    version: '2',
    class: 'unknown',
    classTitle: 'Unknown code',
    codes: ['0x80070005'],
    classification: classifyFailure({}),
    sampleDevices: [],
    deviceCount: 0,
    status: 'dismissed',
    evidenceAt: at,
  });
  const health = new UpdateHealth(f.store, {
    deviceReporting: new DeviceReporting(f.store, {}, { now }),
    now,
  });
  const issue = health.issue(f.tenant, 'old', true);
  assert.equal(issue.classTitle, classification.title);
  const c = vm.createContext({
    esc: (s) => String(s ?? ''),
    date: (s) => s,
    currentUser: { role: 'viewer' },
    URL,
    state: { tenant: { name: 'Example customer' } },
    Date,
  });
  vm.runInContext(
    consoleFormatSource +
      readFileSync('public/update-health-ui.js', 'utf8') +
      '\nupdateHealthFixMarkup = () => "";',
    c,
  );
  const html = c.updateHealthDrawerMarkup(issue);
  assert.match(html, /<h2[^>]*>Access denied \(0x80070005\)<\/h2>/);
  assert.match(html, /<dt>Failure class<\/dt><dd>Unknown code/);
});
