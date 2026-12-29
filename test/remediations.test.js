import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import {
  Remediations,
  remediationScriptPackage,
  remediationSchedule,
  normalizedAssignments,
  remediationPermission,
} from '../server/remediations.js';
import { PermissionCheck, featureUsage } from '../server/permissions.js';
import { saveUpdateHealthSettings } from '../server/update-health-settings.js';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { FakeRemediationsGraph } from './fake-remediations-graph.js';
import { tempDir } from './temp.js';

import { fixture } from './remediations-fixture.js';
import { Graph } from '../server/graph.js';

test('non-JSON 403 is a remediations error rather than a permission denial', async (t) => {
  const f = fixture(t);
  const transport = new Graph('', '');
  transport.accessToken = async () => 'fixture-token';
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('<html>Forbidden</html>', { status: 403 }),
  );
  t.mock.method(f.graph, 'request', (...args) => transport.request(...args));
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'error');
  assert.equal(result.blockedReason, null);
  assert.match(result.detail, /non-JSON/);
});

const type = (name) => '#microsoft.graph.' + name + 'AssignmentTarget';
const groupId = (n) => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const appAssignment = (name, intent = 'required', extra = {}) => ({
  intent,
  target: { '@odata.type': type(name), ...extra },
});

test('fixed script hashes are pinned, content is base64 UTF-8, and ownership survives releases', () => {
  const pack = remediationScriptPackage();
  assert.equal(
    pack.contentHash,
    'f94b24d5765f78fa3d23e115b948ae51a4cf9d0e3d867d9b09786ce20f8f49af',
  );
  assert.deepEqual(
    pack.scripts.map((s) => s.sha256),
    [
      '48e41575b26bd7d0acabe743f72e2a236e57f77a7b896847ef1faa8425dc51e0',
      '87d1861ce5fe6bdc070982027452aa16a95f72e3bfa4b8ffbc610106bd8499bb',
    ],
  );
  for (const s of pack.scripts)
    assert.equal(Buffer.from(s.content, 'base64').toString('utf8'), s.text);
  assert.equal(recordKinds.has('remediationState'), true);
  assert.equal(volatileRecordKinds.has('remediationState'), false);
});
test('create, verified assign and identical reconcile are idempotent and guarded', async (t) => {
  const f = fixture(t);
  assert.equal(f.service.status(f.tenant).state, 'pending');
  const first = await f.service.reconcile(f.tenant, { actor: 'admin' });
  assert.equal(first.state, 'active');
  assert.equal(first.contentVerified, true);
  assert.equal(first.assignments.count, 1);
  assert.deepEqual(
    f.graph.writes.map((w) => w.method),
    ['POST', 'POST'],
  );
  assert.equal(f.graph.writes[0].body.version, undefined);
  assert.equal(f.graph.writes[0].body.runAsAccount, 'system');
  assert.equal(f.graph.writes[1].body.deviceHealthScriptAssignments[0].runRemediationScript, true);
  await f.service.reconcile(f.tenant);
  assert.equal(f.graph.writes.length, 2);
  const reads = f.graph.reads.length;
  f.service.status(f.tenant);
  assert.equal(f.graph.reads.length, reads);
  assert.ok(f.store.events(f.tenant.id).some((e) => e.action === 'remediation.published'));
  assert.equal(
    f.graph.reads.some((path) => path.endsWith('/' + first.script.id)),
    true,
  );
});
test('content changes update only the fixed package; scripts are read once per folder', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  const folder = tempDir('remediation-scripts-');
  for (const s of f.service.package.scripts)
    writeFileSync(join(folder, s.name), s.text + '\n# reviewed fixture change\n');
  const newer = new Remediations(f.store, f.graph, {
    permissions: f.permissions,
    now: f.now,
    scriptFolder: folder,
  });
  await newer.reconcile(f.tenant);
  assert.equal(
    f.store.events(f.tenant.id).find((e) => e.action === 'remediation.updated').detail.reason,
    'package-changed',
  );
  assert.deepEqual(
    f.graph.writes.slice(2).map((w) => w.method),
    ['POST', 'PATCH', 'POST'],
  );
  assert.notEqual(newer.package.contentHash, f.service.package.contentHash);
  writeFileSync(join(folder, newer.package.scripts[0].name), 'changed on disk');
  assert.equal(remediationScriptPackage(folder), newer.package);
});

test('Graph empty filter IDs do not prevent verification or cause repeated assignments', async (t) => {
  const f = fixture(t);
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[1].endsWith('/assignments'))
      for (const row of result.value) {
        row.target.deviceAndAppManagementAssignmentFilterId = groupId(0);
        row.target.deviceAndAppManagementAssignmentFilterType = 'none';
      }
    return result;
  };
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  const writes = f.graph.writes.length;
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.graph.writes.length, writes);
});

for (const mode of ['repair', 'report'])
  test(
    mode + ' verifies pinned content when Graph always reads the repair flag as false',
    async (t) => {
      const f = fixture(t, mode);
      const request = f.graph.request.bind(f.graph);
      f.graph.request = async (...args) => {
        const result = await request(...args);
        if (args[1].endsWith('/assignments'))
          for (const row of result.value) row.runRemediationScript = false;
        return result;
      };
      assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
      const writes = f.graph.writes.length;
      assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
      assert.equal(f.graph.writes.length, writes);
    },
  );

test('Report only publishes inert remediation and restores the pinned repair script when enabled', async (t) => {
  const f = fixture(t, 'report');
  const result = await f.service.reconcile(f.tenant);
  const script = f.graph.scripts.get(f.tenant.id + ':' + result.script.id);
  assert.ok(script.remediationScriptContent !== f.service.package.scripts[1].content);
  assert.notEqual(result.script.contentHash, f.service.package.contentHash);
  assert.equal(
    f.service.scripts(f.tenant)[1].text,
    Buffer.from(script.remediationScriptContent, 'base64').toString('utf8'),
  );
  if (process.platform === 'win32') {
    const file = join(tempDir('report-only-script-'), 'report.ps1');
    writeFileSync(file, Buffer.from(script.remediationScriptContent, 'base64'));
    const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', file], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      v: 1,
      a: 'reeval',
      r: 'skipped',
      why: 'report-only',
    });
  }
  f.settings('repair');
  const repaired = await f.service.reconcile(f.tenant);
  assert.equal(repaired.state, 'active');
  assert.equal(script.remediationScriptContent, f.service.package.scripts[1].content);
  assert.equal(repaired.script.contentHash, f.service.package.contentHash);
});

test('Report-only status hashes match its published bytes and ticks honor the normal cadence', async (t) => {
  const f = fixture(t, 'report');
  await f.service.tick();
  const status = f.service.status(f.tenant);
  const script = f.graph.scripts.get(f.tenant.id + ':' + status.script.id);
  assert.equal(
    status.script.scripts[1].sha256,
    createHash('sha256')
      .update(Buffer.from(script.remediationScriptContent, 'base64'))
      .digest('hex'),
  );
  const reads = f.graph.reads.length;
  f.advance(5000);
  await f.service.tick();
  assert.equal(f.graph.reads.length, reads);
});

test('turning Report off retains its published hashes and inert source until removal', async (t) => {
  const f = fixture(t, 'report');
  const initial = await f.service.reconcile(f.tenant);
  const source = f.service.scripts(f.tenant);
  f.settings('off');
  const off = await f.service.reconcile(f.tenant);
  assert.equal(off.state, 'inactive');
  assert.equal(off.script.contentHash, initial.script.contentHash);
  assert.deepEqual(off.script.scripts, initial.script.scripts);
  assert.deepEqual(f.service.scripts(f.tenant), source);
});

for (const failurePoint of ['assignment read', 'assignment write'])
  test('Repair mode retries assignment after a failed ' + failurePoint, async (t) => {
    const f = fixture(t, 'report');
    const original = await f.service.reconcile(f.tenant);
    const key = f.tenant.id + ':' + original.script.id;
    let failOnce = true;
    f.graph.hook = async ({ method, path }) => {
      if (
        failOnce &&
        ((failurePoint === 'assignment read' &&
          method === 'GET' &&
          path.endsWith('/assignments')) ||
          (failurePoint === 'assignment write' && method === 'POST' && path.endsWith('/assign')))
      ) {
        failOnce = false;
        throw Object.assign(Error('Assignment transport failed'), { status: 503 });
      }
    };
    f.settings('repair');
    const failed = await f.service.reconcile(f.tenant);
    assert.equal(failed.state, 'error');
    assert.equal(f.graph.assignments.get(key)[0].runRemediationScript, false);
    f.advance(Date.parse(failed.backoffUntil) - f.now());
    assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
    assert.equal(f.graph.assignments.get(key)[0].runRemediationScript, true);
    assert.equal(f.store.get('remediationState', f.tenant.id).assignmentPending, false);
  });

test('legacy assignments without a verified mode are submitted once before accepting false readback', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const row = f.store.get('remediationState', f.tenant.id);
  delete row.executionMode;
  delete row.assignmentMode;
  f.store.put('remediationState', row);
  f.graph.assignments.get(key)[0].runRemediationScript = false;
  const writes = f.graph.writes.length;
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.graph.writes.length, writes + 1);
  assert.equal(f.graph.assignments.get(key)[0].runRemediationScript, true);
});

test('replacement packages cannot inherit the previous script assignment verification', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const original = f.graph.scripts.get(key);
  f.graph.scripts.delete(key);
  const replacement = f.graph.add(f.tenant, { ...original, id: groupId(9) });
  const newKey = f.tenant.id + ':' + replacement.id;
  const assignment = structuredClone(f.graph.assignments.get(key)[0]);
  assignment.runRemediationScript = false;
  f.graph.assignments.set(newKey, [assignment]);
  const writes = f.graph.writes.filter((w) => w.path.endsWith('/assign')).length;
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'active');
  assert.equal(f.graph.writes.filter((w) => w.path.endsWith('/assign')).length, writes + 1);
  assert.equal(f.graph.assignments.get(newKey)[0].runRemediationScript, true);
});

test('Report only cannot activate when its inert remediation bytes cannot be verified', async (t) => {
  const f = fixture(t, 'report');
  f.graph.omitListContent = true;
  f.graph.omitItemContent = true;
  assert.equal((await f.service.reconcile(f.tenant)).state, 'error');
  assert.equal(f.service.status(f.tenant).contentVerified, false);
  assert.equal(
    f.graph.writes.some((w) => w.path.endsWith('/assign')),
    false,
  );
});

for (const difference of ['target', 'filter', 'schedule', 'count'])
  test('unreliable repair readback still rejects a changed ' + difference, async (t) => {
    const f = fixture(t);
    const request = f.graph.request.bind(f.graph);
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (args[1].endsWith('/assignments'))
        for (const row of result.value) {
          row.runRemediationScript = false;
          if (difference === 'target')
            row.target = { '@odata.type': type('group'), groupId: groupId(1) };
          if (difference === 'filter')
            Object.assign(row.target, {
              deviceAndAppManagementAssignmentFilterId: groupId(1),
              deviceAndAppManagementAssignmentFilterType: 'include',
            });
          if (difference === 'schedule') row.runSchedule.interval = 2;
        }
      if (args[1].endsWith('/assignments') && difference === 'count' && result.value.length)
        result.value.push(structuredClone(result.value[0]));
      return result;
    };
    const result = await f.service.reconcile(f.tenant);
    assert.equal(result.state, 'error');
    assert.equal(
      result.detail,
      'The script assignments read back from Graph do not match the requested set',
    );
    assert.equal(f.store.get('remediationState', f.tenant.id).assignmentPending, true);
  });

const falseRepairReadback = (f) => {
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[1].endsWith('/assignments'))
      for (const row of result.value) {
        row.runRemediationScript = false;
        Object.assign(row.target, {
          deviceAndAppManagementAssignmentFilterId: '00000000-0000-0000-0000-000000000000',
          deviceAndAppManagementAssignmentFilterType: 'none',
        });
      }
    return result;
  };
};
const productionRow = (f) => {
  // This ID gives the incident's daily 02:22 local schedule.
  const { contentHash } = f.service.package;
  const script = f.graph.add(f.tenant, {
    description: `Managed by FLYTIMP. Content ${contentHash.slice(0, 16)}. Changes made here are overwritten.`,
    detectionScriptContent: f.service.package.scripts[0].content,
    remediationScriptContent: f.service.package.scripts[1].content,
  });
  const assignment = {
    id: groupId(5),
    target: {
      '@odata.type': type('allDevices'),
      deviceAndAppManagementAssignmentFilterId: '00000000-0000-0000-0000-000000000000',
      deviceAndAppManagementAssignmentFilterType: 'none',
    },
    runRemediationScript: false,
    runSchedule: {
      '@odata.type': '#microsoft.graph.deviceHealthScriptDailySchedule',
      interval: 1,
      time: '02:22:00.0000000',
      useUtc: false,
    },
  };
  f.graph.assignments.set(f.tenant.id + ':' + script.id, [assignment]);
  f.store.put('remediationState', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    settingsRevision: f.service.context(f.tenant).settingsRevision,
    scriptId: script.id,
    contentHash,
    contentVerified: true,
    state: 'error',
    detail: 'The script assignments read back from Graph do not match the requested set',
    failureCount: 14,
    assignmentPending: true,
    assignmentSnapshot: [assignment],
    applicationSignature: createHash('sha256').update('[]').digest('hex'),
    lastExposureReductionKey: createHash('sha256')
      .update(JSON.stringify([f.service.context(f.tenant).settingsRevision, []]))
      .digest('hex'),
    backoffUntil: new Date(f.now() + 21600000).toISOString(),
    nextReconcileAt: new Date(f.now() + 21600000).toISOString(),
  });
  return script;
};

test('production-shaped legacy error recovers from false repair readback without assignment churn', async (t) => {
  const f = fixture(t, 'repair', 'production-409');
  const script = productionRow(f);
  falseRepairReadback(f);
  assert.equal(f.store.get('remediationState', f.tenant.id).executionMode, undefined);
  assert.equal((await f.service.reconcile(f.tenant)).state, 'error');
  assert.equal(f.graph.writes.length, 0, 'repair writes respect the persisted backoff');
  f.advance(21600000);
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'active');
  assert.equal(result.contentVerified, true);
  const row = f.store.get('remediationState', f.tenant.id);
  assert.equal(row.failureCount, 0);
  assert.equal(row.backoffUntil, null);
  assert.equal(row.assignmentPending, false);
  assert.equal(row.executionMode, 'repair');
  assert.equal(row.assignmentMode, 'repair');
  assert.equal(row.assignmentScriptId, script.id);
  assert.equal(f.graph.writes.length, 1, 'legacy assignment is requested once');
  assert.equal(f.graph.writes[0].body.deviceHealthScriptAssignments[0].runRemediationScript, true);
  assert.equal(
    f.graph.writes[0].body.deviceHealthScriptAssignments[0].runSchedule.time,
    '02:22:00.0000000',
  );
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  await f.service.tick();
  f.advance(21600000);
  await f.service.tick();
  assert.equal(f.service.status(f.tenant).state, 'active');
  assert.equal(f.graph.writes.length, 1);
});

test('production-shaped legacy Report row replaces repair bytes during future backoff', async (t) => {
  const f = fixture(t, 'report', 'production-409');
  const script = productionRow(f);
  falseRepairReadback(f);
  assert.equal(
    f.service.scripts(f.tenant)[1].text,
    f.service.package.scripts[1].text,
    'legacy hashes describe the published repair body even when Report is configured',
  );
  await f.service.tick();
  assert.equal(
    Buffer.from(script.remediationScriptContent, 'base64').toString('utf8'),
    `Write-Output '{"v":1,"a":"reeval","r":"skipped","why":"report-only"}'\r\nexit 0\r\n`,
  );
  assert.equal(f.service.status(f.tenant).contentVerified, true);
  assert.equal(f.store.get('remediationState', f.tenant.id).executionMode, 'report');
  assert.equal(f.service.status(f.tenant).state, 'error', 'full verification waits for backoff');
  f.advance(21600000);
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.store.get('remediationState', f.tenant.id).failureCount, 0);
});

test('unverified replacement content cannot inherit tolerant repair flag comparison', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const original = f.graph.scripts.get(key);
  f.graph.scripts.delete(key);
  f.graph.add(f.tenant, { ...original, id: groupId(8) });
  f.graph.omitListContent = true;
  f.graph.omitItemContent = true;
  falseRepairReadback(f);
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'error');
  assert.equal(result.contentVerified, false);
  assert.equal(
    result.detail,
    'The script assignments read back from Graph do not match the requested set',
  );
});

test('a failed replacement item read exposes no stale content hash or verification', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const original = f.graph.scripts.get(key);
  f.graph.scripts.delete(key);
  f.graph.add(f.tenant, { ...original, id: groupId(7) });
  f.graph.omitListContent = true;
  f.graph.hook = async ({ method, path }) => {
    if (method === 'GET' && path.endsWith('/' + groupId(7)))
      throw Object.assign(Error('Replacement verification unavailable'), { status: 503 });
  };
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'error');
  assert.equal(result.script.id, groupId(7));
  assert.equal(result.script.contentHash, null);
  assert.equal(result.contentVerified, false);
  assert.equal(f.store.get('remediationState', f.tenant.id).executionMode, null);
});

for (const failure of ['patch', 'readback'])
  test('Report switch unassigns repair before content ' + failure + ' fails', async (t) => {
    const f = fixture(t);
    const initial = await f.service.reconcile(f.tenant);
    const key = f.tenant.id + ':' + initial.script.id;
    const original = f.graph.scripts.get(key).remediationScriptContent;
    let patched = false;
    f.graph.hook = async ({ method, path }) => {
      if (method === 'PATCH') {
        assert.deepEqual(f.graph.assignments.get(key), [], 'unassign before replacing repair');
        if (failure === 'patch') throw Object.assign(Error('Patch unavailable'), { status: 503 });
        patched = true;
      }
      if (
        failure === 'readback' &&
        patched &&
        method === 'GET' &&
        path.endsWith('/' + initial.script.id)
      )
        throw Object.assign(Error('Verification unavailable'), { status: 503 });
    };
    f.settings('report');
    const result = await f.service.reconcile(f.tenant);
    assert.equal(result.state, 'error');
    assert.deepEqual(f.graph.assignments.get(key), []);
    assert.equal(result.contentVerified, false);
    const text = Buffer.from(f.graph.scripts.get(key).remediationScriptContent, 'base64').toString(
      'utf8',
    );
    assert.equal(
      f.service.scripts(f.tenant)[1].text,
      text,
      'show the last accepted published body',
    );
    assert.equal(
      f.store.get('remediationState', f.tenant.id).executionMode,
      failure === 'patch' ? 'repair' : 'report',
    );
    assert.equal(
      f.graph.scripts.get(key).remediationScriptContent === original,
      failure === 'patch',
    );
    assert.equal(result.script.scripts[1].sha256, createHash('sha256').update(text).digest('hex'));
  });

test('saving Repair during backoff keeps the Report script view until its body is replaced', async (t) => {
  const f = fixture(t, 'report');
  const initial = await f.service.reconcile(f.tenant);
  f.graph.failure = Object.assign(Error('Graph unavailable'), { status: 503 });
  await f.service.reconcile(f.tenant);
  f.graph.failure = null;
  f.settings('repair');
  const delayed = await f.service.reconcile(f.tenant);
  assert.equal(delayed.script.contentHash, initial.script.contentHash);
  assert.match(f.service.scripts(f.tenant)[1].text, /report-only/);
  f.advance(Date.parse(delayed.backoffUntil) - f.now());
  const repaired = await f.service.reconcile(f.tenant);
  assert.equal(repaired.state, 'active');
  assert.equal(repaired.script.contentHash, f.service.package.contentHash);
  assert.equal(f.service.scripts(f.tenant)[1].text, f.service.package.scripts[1].text);
});

test('Report switch stays unassigned when Graph omits the inert bytes', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  f.settings('report');
  f.graph.omitListContent = true;
  f.graph.omitItemContent = true;
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'error');
  assert.equal(result.contentVerified, false);
  assert.deepEqual(f.graph.assignments.get(f.tenant.id + ':' + initial.script.id), []);
});

test('verified Report bytes tolerate a true repair flag readback without churn', async (t) => {
  const f = fixture(t, 'report');
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[1].endsWith('/assignments'))
      for (const row of result.value) row.runRemediationScript = true;
    return result;
  };
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  const writes = f.graph.writes.length;
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.graph.writes.length, writes);
});

for (const nextMode of ['report', 'off'])
  test(
    'settings saved after an accepted repair PATCH reconcile ' + nextMode + ' under the same lease',
    async (t) => {
      const f = fixture(t, 'report');
      const initial = await f.service.reconcile(f.tenant);
      const key = f.tenant.id + ':' + initial.script.id;
      // The flag cannot serve as a Report safety boundary; the inert body can.
      f.graph.assignments.get(key)[0].runRemediationScript = true;
      const request = f.graph.request.bind(f.graph);
      let superseded = false;
      f.graph.request = async (...args) => {
        const result = await request(...args);
        if (!superseded && args[2] === 'PATCH') {
          superseded = true;
          assert.deepEqual(f.graph.assignments.get(key), [], 'body activation must be unassigned');
          f.settings(nextMode);
        }
        return result;
      };
      f.settings('repair');
      const result = await f.service.reconcile(f.tenant);
      assert.equal(superseded, true);
      assert.equal(result.state, nextMode === 'report' ? 'active' : 'inactive');
      assert.equal(result.mode, nextMode);
      const text = Buffer.from(
        f.graph.scripts.get(key).remediationScriptContent,
        'base64',
      ).toString('utf8');
      assert.equal(
        f.service.scripts(f.tenant)[1].text,
        text,
        'accepted mode facts survive superseding settings',
      );
      if (nextMode === 'report') {
        assert.match(text, /report-only/);
        assert.equal(result.contentVerified, true);
        assert.equal(f.graph.assignments.get(key)[0].runRemediationScript, false);
      } else {
        assert.equal(text, f.service.package.scripts[1].text);
        assert.deepEqual(f.graph.assignments.get(key), []);
      }
      assert.equal(
        f.graph.writes.filter(
          (w) =>
            w.path.endsWith('/assign') &&
            w.body.deviceHealthScriptAssignments.some((a) => a.runRemediationScript),
        ).length,
        0,
      );
    },
  );

test('removing a Report package clears mode metadata before a new Repair publication', async (t) => {
  const f = fixture(t, 'report');
  await f.service.reconcile(f.tenant);
  f.settings('off');
  await f.service.remove(f.tenant, f.tenant.name);
  f.settings('repair');
  assert.equal(f.service.scripts(f.tenant)[1].text, f.service.package.scripts[1].text);
  const row = f.store.get('remediationState', f.tenant.id);
  assert.equal(row.executionMode, null);
  assert.equal(row.assignmentMode, null);
  assert.equal(row.assignmentScriptId, null);
});

test('exhausted superseding settings remove an accepted repair assignment before releasing the lease', async (t) => {
  const f = fixture(t);
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const request = f.graph.request.bind(f.graph);
  let changedAfterReport = false,
    changedAfterAssign = false;
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (!changedAfterReport && args[2] === 'PATCH') {
      changedAfterReport = true;
      f.settings('repair');
    } else if (
      !changedAfterAssign &&
      args[2] === 'POST' &&
      args[1].endsWith('/assign') &&
      args[3].deviceHealthScriptAssignments.some((a) => a.runRemediationScript)
    ) {
      changedAfterAssign = true;
      f.settings('report');
    }
    return result;
  };
  f.settings('report');
  const result = await f.service.reconcile(f.tenant);
  assert.equal(changedAfterReport, true);
  assert.equal(changedAfterAssign, true);
  assert.equal(result.mode, 'report');
  assert.equal(result.state, 'pending');
  assert.deepEqual(f.graph.assignments.get(key), []);
  assert.equal(f.store.get('remediationState', f.tenant.id).assignmentPending, false);
  assert.equal(f.service.pending.size, 0);
  const active = await f.service.reconcile(f.tenant);
  assert.equal(active.state, 'active');
  assert.match(f.service.scripts(f.tenant)[1].text, /report-only/);
});

test('verified flag tolerance preserves multiset comparison regardless of sorting', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  const context = f.service.context(f.tenant);
  const assignment = (await f.service.desiredAssignments(f.tenant, context.settings))
    .assignments[0];
  const desired = [
    assignment,
    { ...assignment, runSchedule: { ...assignment.runSchedule, interval: 2 } },
  ];
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (args[1].endsWith('/assignments') && result.value.length > 1)
      result.value[1].runRemediationScript = false;
    return result;
  };
  await f.service.assign(f.tenant, context, f.service.status(f.tenant).script.id, desired);
  assert.equal(f.store.get('remediationState', f.tenant.id).assignmentPending, false);
});

test('assignment updates retain live Graph IDs but do not reuse IDs after body replacement', async (t) => {
  const f = fixture(t, 'report');
  const initial = await f.service.reconcile(f.tenant);
  const key = f.tenant.id + ':' + initial.script.id;
  const assignment = f.graph.assignments.get(key)[0];
  const id = initial.script.id + ':all-devices';
  assignment.id = id;
  assignment.target.deviceAndAppManagementAssignmentFilterId = groupId(0);
  assignment.target.deviceAndAppManagementAssignmentFilterType = 'none';
  f.graph.hook = async ({ method, path, body }) => {
    if (method !== 'POST' || !path.endsWith('/assign')) return;
    assert.equal(body.deviceHealthScriptAssignments[0].id, id);
  };
  f.settings('report', 'all', { schedule: { kind: 'hourly', interval: 2 } });
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  for (const mode of ['repair', 'report']) {
    f.graph.hook = async ({ method, path, body }) => {
      if (method !== 'POST' || !path.endsWith('/assign')) return;
      const row = body.deviceHealthScriptAssignments[0];
      if (!row) return; // Body replacements first remove assignments.
      assert.equal(row.id, undefined);
      assert.equal(row['@odata.type'], '#microsoft.graph.deviceHealthScriptAssignment');
    };
    f.settings(mode);
    assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
    assert.equal(f.graph.assignments.get(key)[0].runRemediationScript, mode === 'repair');
  }
});

test('assignment comparison preserves real filters and repair differences', () => {
  const row = {
    target: { '@odata.type': type('allDevices') },
    runRemediationScript: true,
    runSchedule: remediationSchedule('customer', { kind: 'daily' }),
  };
  const emptyFilter = {
    ...row,
    target: { ...row.target, deviceAndAppManagementAssignmentFilterId: groupId(0) },
  };
  assert.deepEqual(normalizedAssignments([row]), normalizedAssignments([emptyFilter]));
  for (const filterType of ['include', 'exclude'])
    assert.notDeepEqual(
      normalizedAssignments([row]),
      normalizedAssignments([
        {
          ...emptyFilter,
          target: {
            ...emptyFilter.target,
            deviceAndAppManagementAssignmentFilterType: filterType,
          },
        },
      ]),
    );
  assert.notDeepEqual(
    normalizedAssignments([row]),
    normalizedAssignments([{ ...row, runRemediationScript: false }]),
  );
});

for (const field of ['detectionScriptContent', 'remediationScriptContent'])
  test(
    'reconciliation overwrites tampered ' + field + ' with an unchanged description',
    async (t) => {
      const f = fixture(t);
      const original = await f.service.reconcile(f.tenant);
      const script = f.graph.scripts.get(f.tenant.id + ':' + original.script.id);
      const description = script.description;
      const expected = script[field];
      const changedWrites = field === 'remediationScriptContent' ? 3 : 1;
      script[field] = Buffer.from('Portal-edited script').toString('base64');
      const count = f.graph.writes.length;
      const result = await f.service.reconcile(f.tenant);
      assert.equal(result.state, 'active');
      assert.equal(result.contentVerified, true);
      assert.equal(f.graph.writes.length, count + changedWrites);
      assert.equal(f.graph.writes.filter((w) => w.method === 'PATCH').length, 1);
      assert.equal(script.description, description);
      assert.equal(script[field], expected);
      const audit = f.store.events(f.tenant.id).find((e) => e.action === 'remediation.updated');
      assert.equal(audit.detail.reason, 'content-drift');
      assert.equal(JSON.stringify(audit).includes('Portal-edited script'), false);
      await f.service.reconcile(f.tenant);
      assert.equal(f.graph.writes.length, count + changedWrites);
    },
  );

test('base64 whitespace and padding variants compare decoded bytes without a write', async (t) => {
  const f = fixture(t);
  const original = await f.service.reconcile(f.tenant);
  const script = f.graph.scripts.get(f.tenant.id + ':' + original.script.id);
  for (const field of ['detectionScriptContent', 'remediationScriptContent'])
    script[field] =
      ' \t' +
      script[field]
        .replace(/=+$/, '')
        .match(/.{1,71}/g)
        .join('\r\n') +
      '\n';
  const count = f.graph.writes.length;
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'active');
  assert.equal(result.contentVerified, true);
  assert.equal(f.graph.writes.length, count);
});

test('invalid base64 cannot compare equal through the decoder ignoring hostile characters', async (t) => {
  const f = fixture(t);
  const original = await f.service.reconcile(f.tenant);
  const script = f.graph.scripts.get(f.tenant.id + ':' + original.script.id);
  script.detectionScriptContent += '%';
  const count = f.graph.writes.length;
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.graph.writes.length, count + 1);
  assert.equal(f.graph.writes.at(-1).method, 'PATCH');
});

test('omitted list content is read from the item once per reconcile and drift is corrected', async (t) => {
  const f = fixture(t);
  const original = await f.service.reconcile(f.tenant);
  const itemPath = '/' + original.script.id;
  f.graph.omitListContent = true;
  const count = f.graph.writes.length;
  assert.equal((await f.service.reconcile(f.tenant)).contentVerified, true);
  assert.equal(f.graph.writes.length, count);
  assert.equal(f.graph.reads.filter((path) => path.endsWith(itemPath)).length, 2);
  f.graph.scripts.get(f.tenant.id + ':' + original.script.id).remediationScriptContent = '';
  assert.equal((await f.service.reconcile(f.tenant)).contentVerified, true);
  assert.equal(f.graph.reads.filter((path) => path.endsWith(itemPath)).length, 4);
  assert.equal(f.graph.writes.length, count + 3);
});

test('unreadable script bodies keep description-only behavior without an error or content PATCH', async (t) => {
  const f = fixture(t);
  const original = await f.service.reconcile(f.tenant);
  f.graph.omitListContent = true;
  f.graph.omitItemContent = true;
  const count = f.graph.writes.length;
  const result = await f.service.reconcile(f.tenant);
  assert.equal(result.state, 'active');
  assert.equal(result.contentVerified, false);
  assert.equal(f.store.get('remediationState', f.tenant.id).contentVerified, false);
  assert.equal(f.graph.writes.length, count);
  assert.equal(f.graph.reads.filter((path) => path.endsWith('/' + original.script.id)).length, 2);
  f.graph.omitItemContent = false;
  assert.equal((await f.service.reconcile(f.tenant)).contentVerified, true);
});
test('duplicate packages block, unrelated and global packages are ignored', async (t) => {
  const f = fixture(t);
  f.graph.add(f.tenant);
  f.graph.add(f.tenant);
  assert.equal((await f.service.reconcile(f.tenant)).blockedReason, 'duplicate-script-packages');
  assert.equal(f.graph.writes.length, 0);
  f.graph.scripts.clear();
  f.graph.add(f.tenant, { publisher: 'Other' });
  f.graph.add(f.tenant, { isGlobalScript: true });
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
});
test('lost response after create rediscovers the package without a second create', async (t) => {
  const f = fixture(t);
  f.graph.lostCreate = true;
  assert.equal((await f.service.reconcile(f.tenant)).state, 'active');
  assert.equal(f.graph.scripts.size, 1);
  assert.equal(f.graph.writes.filter((w) => w.path.endsWith('deviceHealthScripts')).length, 1);
});
test('off, report, repair and off preserve the package and replace assignment flags', async (t) => {
  const f = fixture(t, 'off');
  assert.equal((await f.service.reconcile(f.tenant)).state, 'inactive');
  assert.equal(f.graph.writes.length, 0);
  for (const mode of ['report', 'repair', 'off']) {
    f.settings(mode);
    const status = await f.service.reconcile(f.tenant);
    assert.equal(status.state, mode === 'off' ? 'inactive' : 'active');
    const rows = f.graph.writes.at(-1).body.deviceHealthScriptAssignments;
    if (mode === 'off') assert.deepEqual(rows, []);
    else assert.equal(rows[0].runRemediationScript, mode === 'repair');
  }
  assert.equal(f.graph.scripts.size, 1);
});
test('groups are validated and schedules map deterministically', async (t) => {
  const f = fixture(t);
  f.settings('repair', 'groups', {
    groupIds: [groupId(1)],
    schedule: { kind: 'hourly', interval: 23 },
  });
  await f.service.reconcile(f.tenant);
  assert.deepEqual(f.graph.validatedGroups, [groupId(1)]);
  const a = f.graph.writes.at(-1).body.deviceHealthScriptAssignments[0];
  assert.equal(a.target.groupId, groupId(1));
  assert.equal(a.runSchedule.interval, 23);
  const daily = remediationSchedule(f.tenant.id, { kind: 'daily' });
  assert.deepEqual(daily, remediationSchedule(f.tenant.id, { kind: 'daily' }));
  assert.match(daily.time, /^0[1-5]:[0-5]\d:00\.0000000$/);
  assert.equal(daily.useUtc, false);
  assert.ok(
    new Set(
      Array.from(
        { length: 20 },
        (_, i) => remediationSchedule('customer-' + i, { kind: 'daily' }).time,
      ),
    ).size > 1,
  );
  assert.deepEqual(normalizedAssignments([a, a]), normalizedAssignments([a, a].reverse()));
});
test('targeted includes required device, user and group targets, ignores exclusions and available intent', async (t) => {
  const f = fixture(t);
  f.settings('report', 'targeted');
  f.store.put('publication', {
    id: 'pub',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: 'app',
  });
  f.graph.appAssignments.set('app', [
    appAssignment('group', 'required', {
      groupId: groupId(1),
      deviceAndAppManagementAssignmentFilterId: 'filter',
    }),
    appAssignment('allLicensedUsers'),
    appAssignment('exclusionGroup', 'required', { groupId: groupId(2) }),
    appAssignment('group', 'available', { groupId: groupId(3) }),
  ]);
  await f.service.reconcile(f.tenant);
  let rows = f.graph.writes.at(-1).body.deviceHealthScriptAssignments;
  assert.equal(rows.length, 2);
  assert.equal(rows.find((a) => a.target.groupId)?.target.groupId, groupId(1));
  assert.equal(
    rows.find((a) => a.target.groupId).target.deviceAndAppManagementAssignmentFilterId,
    undefined,
  );
  f.graph.appAssignments.get('app').push(appAssignment('allDevices'));
  await f.service.reconcile(f.tenant);
  rows = f.graph.writes.at(-1).body.deviceHealthScriptAssignments;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target['@odata.type'], type('allDevices'));
});
test('targeted collapses over 100 groups and reports empty required assignments; app count is bounded', async (t) => {
  const f = fixture(t);
  f.settings('repair', 'targeted');
  assert.match((await f.service.reconcile(f.tenant)).detail, /No application is assigned/);
  f.store.put('publication', { id: 'pub', tenantId: f.tenant.id, appId: 'app' });
  f.graph.appAssignments.set(
    'app',
    Array.from({ length: 101 }, (_, i) =>
      appAssignment('group', 'required', { groupId: groupId(i) }),
    ),
  );
  assert.equal((await f.service.reconcile(f.tenant)).assignments.count, 1);
  for (let i = 0; i < 201; i++)
    f.store.put('publication', { id: 'p' + i, tenantId: f.tenant.id, appId: 'a' + i });
  assert.equal((await f.service.reconcile(f.tenant)).blockedReason, 'application-limit');
});
test('no verified permission, failed token check or stale directory means no writes', async (t) => {
  const f = fixture(t);
  f.grant([]);
  assert.equal((await f.service.reconcile(f.tenant)).state, 'needs-permission');
  assert.equal(f.graph.writes.length, 0);
  f.advance(86400000);
  f.graph.accessToken = async () => {
    throw Error('Token failed');
  };
  await f.service.reconcile(f.tenant);
  assert.equal(f.graph.writes.length, 0);
  f.store.put('tenant', { ...f.tenant, directoryId: groupId(2) });
  assert.equal(f.service.status(f.tenant).script, null);
});
for (const [code, message, state, reason] of [
  [403, 'Forbidden', 'needs-permission', null],
  [400, 'Licence required', 'blocked', 'license-required'],
  [403, 'Licensing restriction', 'blocked', 'license-required'],
  [400, 'Multi-admin approval required', 'blocked', 'approval-required'],
  [404, 'Endpoint missing', 'blocked', 'endpoint-unavailable'],
  [400, 'Invalid field', 'blocked', 'invalid-request'],
  ...[409, 412, 429, 500, 503].map((s) => [s, 'Temporary failure', 'error', null]),
  [undefined, 'Network failed', 'error', null],
]) {
  test(`error mapping ${code}: ${message}`, async (t) => {
    const f = fixture(t);
    f.graph.failure = Object.assign(Error(message + ' Bearer secret'), { status: code });
    const result = await f.service.reconcile(f.tenant);
    assert.equal(result.state, state);
    assert.equal(result.blockedReason, reason);
    assert.ok(!result.detail.includes('secret'));
  });
}
test('backoff doubles, caps and survives restart', async (t) => {
  const f = fixture(t);
  f.graph.failure = Error('Network unavailable');
  for (let i = 0; i < 9; i++) {
    const result = await f.service.reconcile(f.tenant);
    assert.equal(Date.parse(result.backoffUntil) - f.now(), Math.min(21600000, 300000 * 2 ** i));
    const reads = f.graph.reads.length;
    const restarted = new Remediations(f.store, f.graph, {
      permissions: f.permissions,
      now: f.now,
    });
    await restarted.reconcile(f.tenant);
    assert.equal(f.graph.reads.length, reads);
    f.advance(Date.parse(result.backoffUntil) - f.now());
    f.grant();
  }
});
for (const mode of ['repair', 'report'])
  for (const [status, message, state] of [
    [400, 'Licence required', 'blocked'],
    [400, 'Multi-admin approval required', 'blocked'],
    [400, 'Invalid request', 'blocked'],
    [404, 'Endpoint unavailable', 'blocked'],
    [403, 'Forbidden', 'needs-permission'],
    [500, 'Service failed', 'error'],
  ])
    test(`first ${mode} assignment refusal ${status} (${message}) honors tick cadence`, async (t) => {
      const f = fixture(t, mode);
      f.graph.hook = async ({ method, path }) => {
        f.graph.failure =
          method === 'POST' && path.endsWith('/assign')
            ? Object.assign(Error(message), { status })
            : null;
      };
      await f.service.tick();
      const failed = f.store.get('remediationState', f.tenant.id),
        deadline = Date.parse(failed.nextReconcileAt),
        posts = () => f.graph.writes.filter((w) => w.path.endsWith('/assign')).length,
        reads = f.graph.reads.length;
      assert.equal(failed.state, state);
      assert.equal(failed.assignmentMode, undefined);
      assert.equal(posts(), 1);
      assert.equal(deadline - f.now(), status === 500 ? 300000 : 21600000);
      const restarted = new Remediations(f.store, f.graph, {
        permissions: f.permissions,
        now: f.now,
      });
      for (let n = 0; n < 12; n++) {
        f.advance(10000);
        f.grant();
        await restarted.tick();
        assert.equal(posts(), 1, 'no new assignment while the refusal is paced');
        assert.equal(f.graph.reads.length, reads, 'missing mode metadata does not trigger reads');
        assert.equal(
          f.store.get('remediationState', f.tenant.id).nextReconcileAt,
          failed.nextReconcileAt,
        );
      }
      f.advance(deadline - f.now() - 1);
      await restarted.tick();
      assert.equal(posts(), 1);
      f.advance(1);
      f.grant();
      await restarted.tick();
      assert.equal(posts(), 2, 'retry at the saved deadline');
    });

test('legacy blocked rows without mode metadata wait for their deadline but settings and apps still trigger reconciliation', async (t) => {
  for (const change of ['deadline', 'settings', 'apps']) {
    const f = fixture(t);
    await f.service.reconcile(f.tenant);
    const row = f.store.get('remediationState', f.tenant.id);
    delete row.executionMode;
    delete row.assignmentMode;
    delete row.assignmentScriptId;
    f.store.put('remediationState', {
      ...row,
      state: 'blocked',
      blockedReason: 'package-identity-changed',
    });
    f.graph.scripts.get(f.tenant.id + ':' + row.scriptId).displayName = 'Renamed health package';
    const reads = f.graph.reads.length;
    for (let n = 0; n < 6; n++) {
      f.advance(10000);
      await f.service.tick();
      assert.equal(f.graph.reads.length, reads, 'legacy blocked row stays paced');
    }
    if (change === 'deadline') f.advance(Date.parse(row.nextReconcileAt) - f.now());
    if (change === 'settings') f.settings('report');
    if (change === 'apps')
      f.store.put('publication', { id: 'new', tenantId: f.tenant.id, appId: 'new-app' });
    await f.service.tick();
    assert.ok(f.graph.reads.length > reads, change + ' triggers another attempt');
    assert.equal(f.graph.writes.filter((w) => w.path.endsWith('/assign')).length, 1);
  }
});
for (const change of ['directory', 'settings', 'shutdown', 'permission'])
  test(`${change} change aborts before next write`, async (t) => {
    const f = fixture(t);
    f.graph.hook = async ({ method, path }) => {
      if (method !== 'POST' || !path.endsWith('/assign')) return;
      if (change === 'directory') f.store.put('tenant', { ...f.tenant, directoryId: groupId(2) });
      if (change === 'settings') f.settings('off');
      if (change === 'shutdown') f.service.stop();
      if (change === 'permission') f.grant([]);
    };
    await f.service.reconcile(f.tenant);
    assert.equal(f.graph.writes.length, change === 'settings' ? 2 : 1);
    if (change === 'settings')
      assert.deepEqual(f.graph.writes.at(-1).body.deviceHealthScriptAssignments, []);
  });
test('assignment mismatch is an error and concurrent reconciliation is single-flight', async (t) => {
  const f = fixture(t);
  f.graph.assignmentMismatch = true;
  const a = f.service.reconcile(f.tenant),
    b = f.service.reconcile(f.tenant);
  assert.equal(a, b);
  assert.equal((await a).state, 'error');
});
test('feature usage follows effective defaults, customer overrides and directory rebinding', (t) => {
  const f = fixture(t);
  assert.equal(featureUsage(f.store, f.tenant.id).remediations, true);
  f.settings('off');
  assert.equal(featureUsage(f.store, f.tenant.id).remediations, false);
  f.store.put('tenant', { ...f.tenant, directoryId: groupId(2) });
  assert.equal(featureUsage(f.store, f.tenant.id).remediations, true);
});
