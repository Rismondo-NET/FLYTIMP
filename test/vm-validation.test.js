import test from 'node:test';
import assert from 'node:assert/strict';
import { VmValidation } from '../server/vm-validation.js';
import { buildIdentity } from '../server/readiness.js';
import { vmValidationFixture, finishVmRun } from './vm-validation-fixture.js';

test('VM candidate search only decodes the newest 200 retained builds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const f = await vmValidationFixture();
  t.after(() => f.store.close());
  for (let i = 0; i < 205; i++) f.store.put('build', { ...f.build, id: 'candidate-' + i });
  const decode = f.store.decode.bind(f.store);
  let decoded = 0;
  f.store.decode = (kind, ...args) => {
    if (kind === 'build') decoded++;
    return decode(kind, ...args);
  };
  const { builds } = f.service.buildCandidates(f.store.get('tenant', 'local'), {});
  assert.equal(decoded, 200);
  assert.equal(builds.length, 200);
  assert.equal(builds[0].id, 'candidate-204');
  assert.equal(builds.at(-1).id, 'candidate-5');
});

test('VM candidate search fills the page past more recent builds without provenance', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const f = await vmValidationFixture();
  t.after(() => f.store.close());
  for (let i = 0; i < 200; i++) f.store.put('build', { ...f.build, id: 'eligible-' + i });
  for (let i = 0; i < 205; i++)
    f.store.put('build', { ...f.build, id: 'ineligible-' + i, installerSha256: undefined });
  const { builds } = f.service.buildCandidates(f.store.get('tenant', 'local'), {});
  assert.equal(builds.length, 200);
  assert.equal(builds[0].id, 'eligible-199');
  assert.equal(builds.at(-1).id, 'eligible-0');
});

test('VM comparison filters apply before loading the newest eligible builds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const f = await vmValidationFixture();
  t.after(() => f.store.close());
  const add = (id, version, extra = {}) =>
    f.store.put('build', {
      ...f.build,
      id,
      release: { ...f.build.release, version },
      ...extra,
    });
  add(f.build.id, '2.0');
  add('older-eligible', '1.12');
  add('newer-eligible', '2.10');
  add('another-profile', '1.9', { recipeId: 'another-profile' });
  for (let i = 0; i < 205; i++) {
    if (i % 3 === 0) add('comparison-' + i, '2.0.0');
    else
      add('comparison-' + i, i % 3 === 1 ? '1.5' : '2.2', {
        recipe: { ...f.build.recipe, architecture: 'arm64' },
      });
  }
  const decode = f.store.decode.bind(f.store);
  let decoded = 0;
  f.store.decode = (kind, ...args) => {
    if (kind === 'build') decoded++;
    return decode(kind, ...args);
  };
  const tenant = f.store.get('tenant', 'local');
  for (const [purpose, id] of [
    ['previous', 'older-eligible'],
    ['newer', 'newer-eligible'],
  ]) {
    const { builds } = f.service.buildCandidates(tenant, { buildId: f.build.id, purpose });
    assert.deepEqual(
      builds.map((build) => build.id),
      [id],
    );
  }
  assert.equal(decoded, 4, 'only the references and matching snapshots are decoded');
});

test('concrete Proxmox guest flow clones, transfers, attests, attaches simulated evidence and removes only owned clones', async () => {
  const c = await vmValidationFixture();
  try {
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install', 'uninstall', 'update-absent'],
        confirmDisposable: true,
      },
      'operator',
    );
    const completed = await finishVmRun(c, run.id);
    assert.equal(completed.status, 'completed', completed.error);
    assert.equal(c.store.all('validationEvidence', 'local').length, 3);
    assert.ok(
      c.store
        .all('validationEvidence', 'local')
        .every(
          (e) => e.level === 'simulated' && e.identityDigest === buildIdentity(c.build).digest,
        ),
    );
    assert.equal(c.readiness.status(c.build).endpointLifecycleTested, false);
    assert.deepEqual([...c.transport.vms.keys()], [8000]);
    assert.equal(c.transport.calls.filter((x) => x.method === 'DELETE').length, 3);
    assert.ok(c.transport.calls.every((x) => x.method === 'GET' || !x.path.includes('/qemu/114')));
    assert.ok(
      c.transport.calls.filter((x) => x.path.endsWith('/clone')).every((x) => x.body.full === 1),
    );
    assert.equal(JSON.stringify(c.service.configView()).includes('fixture-secret-only'), false);
  } finally {
    c.store.close();
  }
});
test('ownership mismatch blocks guest commands and cleanup instead of deleting an unrelated VM', async () => {
  const c = await vmValidationFixture();
  try {
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install'],
        confirmDisposable: true,
      },
      'operator',
    );
    await c.service.tick();
    const state = c.store.get('vmValidationRun', run.id),
      vmid = state.scenarios[0].vmid;
    c.transport.vms.get(vmid).description = 'external VM now owns this id';
    c.service.cancel(c.store.get('tenant', 'local'), run.id, 'operator');
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'cleanup-blocked');
    assert.ok(c.transport.vms.has(vmid));
    assert.equal(c.transport.calls.filter((x) => x.method === 'DELETE').length, 0);
    assert.equal(c.transport.calls.filter((x) => x.path.includes('/agent/')).length, 0);
  } finally {
    c.store.close();
  }
});
test('restart waits for the actual clone task before cleanup and never reruns an interrupted installer', async () => {
  const c = await vmValidationFixture();
  try {
    c.transport.cloneDelay = true;
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install'],
        confirmDisposable: true,
      },
      'operator',
    );
    await c.service.tick();
    const state = c.store.get('vmValidationRun', run.id);
    c.service = new VmValidation(
      c.store,
      c.readiness,
      c.service.root,
      c.dataDir,
      Buffer.alloc(32, 7),
      { transport: c.transport },
    );
    c.service.recover();
    await c.service.tick();
    assert.equal(c.transport.calls.filter((x) => x.method === 'DELETE').length, 0);
    c.transport.tasks.get(state.scenarios[0].cloneTask).status = 'stopped';
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'failed');
    assert.deepEqual([...c.transport.vms.keys()], [8000]);
    assert.equal(c.store.all('validationEvidence').length, 0);
  } finally {
    c.store.close();
  }
});
test('cancellation during transfer prevents later guest writes and cleans the disposable clone', async () => {
  const c = await vmValidationFixture();
  try {
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install'],
        confirmDisposable: true,
      },
      'operator',
    );
    let cancelled = false;
    c.transport.afterRequest = ({ path }) => {
      if (path.endsWith('/file-write') && !cancelled) {
        cancelled = true;
        c.service.cancel(c.store.get('tenant', 'local'), run.id, 'operator');
      }
    };
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'cancelled');
    assert.equal(c.transport.calls.filter((x) => x.path.endsWith('/file-write')).length, 1);
    assert.equal(c.store.all('validationEvidence').length, 0);
  } finally {
    c.store.close();
  }
});
test('template/tenant/build constraints prevent production or unknown payload execution', async () => {
  const c = await vmValidationFixture();
  try {
    const tenant = c.store.get('tenant', 'local'),
      request = {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install'],
        confirmDisposable: true,
      };
    await assert.rejects(
      () => c.service.requestRun({ id: 'other' }, request, 'operator'),
      /customer/,
    );
    await assert.rejects(() => c.service.registerTemplate({ ...c.template, vmid: 114 }, 'admin'));
    await assert.rejects(
      () => c.service.requestRun(tenant, { ...request, scenarios: ['upgrade'] }, 'operator'),
      /previous/,
    );
    await assert.rejects(
      () => c.service.requestRun(tenant, { ...request, scenarios: ['repair'] }, 'operator'),
      /repair/,
    );
    c.store.put('build', { ...c.build, sourceManifest: undefined });
    await assert.rejects(() => c.service.requestRun(tenant, request, 'operator'), /manifest/);
    assert.equal(
      c.transport.calls.filter((x) => x.method === 'POST' && x.path.endsWith('/clone')).length,
      0,
    );
  } finally {
    c.store.close();
  }
});
test('reboot-required result is resumed and only final result is attached', async () => {
  const c = await vmValidationFixture();
  try {
    c.transport.rebootOnce = true;
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['reboot'],
        confirmDisposable: true,
      },
      'operator',
    );
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(c.transport.calls.filter((x) => x.path.endsWith('/status/reboot')).length, 1);
    assert.equal(c.store.all('validationEvidence').length, 1);
  } finally {
    c.store.close();
  }
});
test('timeout cleans the clone and active cleanup prevents disabling or replacing credentials', async () => {
  const c = await vmValidationFixture();
  try {
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install'],
        confirmDisposable: true,
      },
      'operator',
    );
    await c.service.tick();
    await assert.rejects(
      () =>
        c.service.configure(
          { enabled: false, url: 'https://pve.invalid:8006', tokenId: 'lab@pve!validation' },
          'admin',
        ),
      /clean up/,
    );
    c.service.now = () => Date.now() + 7 * 3600000;
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /timed out/);
    assert.deepEqual([...c.transport.vms.keys()], [8000]);
    assert.equal(c.store.all('validationEvidence').length, 0);
  } finally {
    c.store.close();
  }
});
test('lost clone response is reconciled by ownership and no duplicate VM is created', async () => {
  const c = await vmValidationFixture();
  try {
    let lost = false;
    c.transport.afterRequest = ({ path }) => {
      if (path.endsWith('/clone') && !lost) {
        lost = true;
        throw Error('Lost accepted clone response');
      }
    };
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install'],
        confirmDisposable: true,
      },
      'operator',
    );
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'failed');
    assert.equal(c.transport.calls.filter((x) => x.path.endsWith('/clone')).length, 1);
    assert.deepEqual([...c.transport.vms.keys()], [8000]);
  } finally {
    c.store.close();
  }
});
test('cancellation arriving during ownership recheck prevents the next guest mutation', async () => {
  const c = await vmValidationFixture();
  try {
    const run = await c.service.requestRun(
      c.store.get('tenant', 'local'),
      {
        buildId: c.build.id,
        templateId: c.template.id,
        scenarios: ['clean-install'],
        confirmDisposable: true,
      },
      'operator',
    );
    await c.service.tick();
    await c.service.tick();
    const state = c.store.get('vmValidationRun', run.id);
    assert.equal(state.scenarios[0].phase, 'booting');
    let cancelled = false;
    c.transport.afterRequest = ({ path }) => {
      if (path.endsWith('/config') && !cancelled) {
        cancelled = true;
        c.service.cancel(c.store.get('tenant', 'local'), run.id, 'operator');
      }
    };
    await c.service.tick();
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'cancelled');
    assert.equal(c.transport.calls.filter((x) => x.path.includes('/agent/')).length, 0);
  } finally {
    c.store.close();
  }
});
