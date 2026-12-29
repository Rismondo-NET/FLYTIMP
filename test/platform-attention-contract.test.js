import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { profileFixture } from './profile-fixture.js';

const phases = [
  ['failed', true],
  ['unknown', true],
  ['prepared', false],
  ['preparing', false],
  ['installing', false],
  ['completed', false],
  ['cancelled', false],
];

async function attentionFixture() {
  const now = () => Date.parse('2026-10-10T12:00:00.000Z'),
    f = await profileFixture(undefined, undefined, undefined, now);
  for (const [phase] of phases)
    f.store.put('platformUpdateHistory', {
      id: phase,
      operationId: phase,
      release: { version: '0.45.1' },
      phase,
      createdAt: new Date(now()).toISOString(),
    });
  f.worker.busy = true;
  f.worker.queueActivity = {
    activityId: 'storage-cleanup',
    startedAt: new Date(now()).toISOString(),
  };
  return f;
}

function assertAttention(jobs) {
  for (const [phase, expected] of phases) {
    const job = jobs.find((row) => row.operationId === phase);
    assert.ok(job, `missing ${phase} platform job`);
    assert.equal(job.needsAttention, expected, `${phase} needsAttention`);
  }
  const work = jobs.find((job) => job.kind === 'platform-work');
  assert.ok(work, 'live platform work is included');
  assert.equal(work.needsAttention, false, 'running platform work needs no attention');
  assert.equal(work.activityId, 'storage-cleanup');
  assert.match(work.detail, /local disk space/);
}

for (const endpoint of [
  '/tenants/local/state',
  '/platform-updates',
  '/tenants/local/jobs/activity',
])
  test(`${endpoint} returns platform failure attention and excludes approvals and active work`, async () => {
    const f = await attentionFixture();
    try {
      const response = await f.api(endpoint);
      assert.equal(response.status, 200);
      assertAttention(response.data.job || response.data.jobs);
    } finally {
      await f.close();
    }
  });

test('platform status synchronization preserves attention in state and same-customer activity', async () => {
  const f = await attentionFixture();
  try {
    const response = await f.api('/platform-updates');
    assert.equal(response.status, 200);
    const context = vm.createContext({
      currentUser: { role: 'admin' },
      document: { querySelector: () => ({ content: '0.45.1' }) },
      state: { job: [{ id: 'source-check', kind: 'discover', needsAttention: false }] },
      tenantId: 'local',
      fixtureData: response.data,
      activityJobs: [{ id: 'source-check', kind: 'discover', needsAttention: false }],
      activityScope: 'local',
    });
    vm.runInContext(
      consoleFormatSource +
        readFileSync(new URL('../public/platform-updates-ui.js', import.meta.url), 'utf8') +
        '\nplatformUpdateData = fixtureData; syncPlatformUpdateJobs();',
      context,
    );
    assertAttention(context.state.job);
    assertAttention(context.activityJobs);
    assert.equal(context.state.job[0].id, 'source-check');
    context.activityScope = 'other';
    context.activityJobs = [{ id: 'other-customer-work' }];
    vm.runInContext('syncPlatformUpdateJobs()', context);
    assert.equal(context.activityJobs.length, 1);
    assert.equal(context.activityJobs[0].id, 'other-customer-work');
  } finally {
    await f.close();
  }
});

test('source guide distinguishes Applications bulk checks from MSP workflow discovery', () => {
  const guide = readFileSync(new URL('../docs/APPLICATION-SOURCES.md', import.meta.url), 'utf8');
  assert.match(guide, /Applications[^\n]*bulk[^\n]*Check[^\n]*retr(?:y|ies)[^\n]*automatically/i);
  assert.match(
    guide,
    /Guided deployments, campaigns and MSP bulk discovery targets keep their reviewed workflow recovery/,
  );
  assert.doesNotMatch(guide, /campaigns and bulk discovery keep/);
});

test('Jobs guide includes pending platform approvals in the badge and history attention filter', () => {
  const guide = readFileSync(new URL('../docs/MANAGEMENT-AND-UPDATES.md', import.meta.url), 'utf8');
  assert.match(guide, /badge[^\n]*pending platform approvals/i);
  assert.match(guide, /Job history[^\n]*Needs attention[^\n]*pending platform approvals/i);
  assert.match(guide, /Awaiting approval[^\n]*separately from failed jobs/i);
});
