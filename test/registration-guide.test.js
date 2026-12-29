import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
import {
  registrationPermissionGuide,
  graphPermissions,
  evaluatePermissions,
} from '../server/permissions.js';
const guide = registrationPermissionGuide();
const context = {
  esc: (v) =>
    String(v ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;'),
  setupData: { permissionGuide: guide },
};
runInNewContext(
  consoleFormatSource + readFileSync(new URL('../public/customer-ui.js', import.meta.url), 'utf8'),
  context,
);
test('the onboarding checklist covers every capability in the live permission checker', () => {
  assert.equal(guide.delivery.length, 8);
  assert.deepEqual(
    guide.email.map((r) => r.permission),
    ['Mail.Send'],
  );
  assert.deepEqual(
    new Set(
      [...guide.delivery, ...guide.email]
        .map((r) => r.permission)
        .concat(guide.coveredReadPermission),
    ),
    new Set(graphPermissions.map((r) => r.permission)),
  );
  assert.ok(
    evaluatePermissions(
      guide.delivery.map((r) => r.permission),
      {},
    ).find((r) => r.permission === guide.coveredReadPermission).granted,
  );
  const html = context.customerConnectionMarkup();
  for (const row of graphPermissions) assert.ok(html.includes(row.permission));
  assert.match(
    html,
    /<details class="technical-evidence customer-prerequisites"><summary>App registration checklist/,
  );
  assert.match(html, /Application permissions/);
  assert.match(html, new RegExp('Add the ' + guide.delivery.length + ' permissions below'));
  assert.match(html, /Grant admin consent/);
});
test('full coverage reports absent grants even for features that are not in use', () => {
  const results = evaluatePermissions(['DeviceManagementApps.ReadWrite.All', 'Group.Read.All'], {});
  assert.equal(results.find((r) => r.permission === 'Device.Read.All').status, 'optional');
  const html = context.customerPermissionCoverageMarkup({
    checkedAt: new Date().toISOString(),
    results,
  });
  for (const row of guide.delivery.slice(2)) assert.ok(html.includes(row.permission));
  assert.match(html, /Mail.Send is not granted/);
  assert.doesNotMatch(html, /All application-delivery permissions granted/);
});
test('failed and unknown checks never present cached granted roles as verified', () => {
  const results = evaluatePermissions(
    graphPermissions.map((r) => r.permission),
    {},
  );
  const view = { checkedAt: new Date().toISOString(), results };
  assert.match(
    context.customerPermissionCoverageMarkup(view),
    /All application-delivery permissions granted/,
  );
  assert.match(
    context.customerPermissionCoverageMarkup({ ...view, error: '<failed>' }),
    /not verified/,
  );
  assert.match(
    context.customerPermissionCoverageMarkup({ ...view, error: '<failed>' }),
    /&lt;failed>/,
  );
  assert.match(
    context.customerPermissionCoverageMarkup({ ...view, checkedAt: null }),
    /not verified/,
  );
  assert.match(context.customerPermissionCoverageMarkup(null), /not verified/);
});
