import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { Store } from '../server/store.js';
import {
  SoftwareDiscovery,
  softwareNames,
  registerSoftwareDiscovery,
} from '../server/software-discovery.js';
import {
  FakeSoftwareDiscoveryGraph,
  softwareDiscoveryCatalogue,
  seedSoftwareDiscovery,
} from './software-discovery-fixture.js';
import { tempDir } from './temp.js';

function fixture(t) {
  let clock = Date.parse('2026-09-11T12:00:00Z');
  const now = () => clock;
  const store = new Store(join(tempDir('software-discovery-'), 'test.sqlite'), { now });
  t.after(() => store.close());
  const { tenant, recipe } = seedSoftwareDiscovery(store),
    graph = new FakeSoftwareDiscoveryGraph();
  const discovery = new SoftwareDiscovery(store, graph, softwareDiscoveryCatalogue, {
    now,
  });
  return { store, tenant, recipe, graph, discovery, advance: (ms) => (clock += ms) };
}

for (const legacy of [false, true])
  test(`reviewed ${legacy ? 'legacy ' : ''}software identity survives a version and observation ID change`, async (t) => {
    const f = fixture(t);
    await f.discovery.refresh(f.tenant);
    const old = f.discovery.app(f.tenant, 'custom');
    const reason = 'Confirmed unsupported by the vendor';
    if (legacy) {
      f.store.put('softwareDiscoveryResolution', {
        id: f.tenant.id + ':' + old.fingerprint,
        fingerprint: old.fingerprint,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        unsupported: true,
        reason,
        actor: 'reviewer',
        at: new Date(Date.parse('2026-09-11T12:00:00Z')).toISOString(),
      });
      assert.equal(
        f.discovery.view(f.tenant.id).apps.find((a) => a.id === 'custom').confidence,
        'manual',
      );
    } else {
      const review = f.discovery.resolve(
        f.tenant,
        'custom',
        {
          fingerprint: old.fingerprint,
          unsupported: true,
          reason,
        },
        'reviewer',
      );
      assert.equal(review.lastSeenVersion, '4.0');
    }
    const original = f.graph.apps.find((a) => a.id === 'custom');
    Object.assign(original, {
      id: 'custom-v2',
      version: '4.1',
      displayName: 'CUSTOM--TOOL',
      publisher: 'INTERNAL',
    });
    f.graph.apps.push({ ...original, id: 'other-publisher', publisher: 'Other' });
    f.advance(2000);
    const { apps } = await f.discovery.refresh(f.tenant, { force: true });
    const updated = apps.find((a) => a.id === 'custom-v2');
    assert.equal(updated.status, 'unsupported');
    assert.equal(updated.confidence, 'manual');
    assert.equal(updated.resolution.lastSeenVersion, '4.1');
    assert.equal(updated.resolution.actor, 'reviewer');
    assert.equal(apps.find((a) => a.id === 'other-publisher').resolution, undefined);
  });

test('complete paginated snapshots deduplicate IDs, retain versions and conservatively match catalogue/customer recipes', async (t) => {
  const f = fixture(t),
    result = await f.discovery.refresh(f.tenant);
  assert.equal(result.apps.length, 5);
  assert.equal(result.sync.pages, 2);
  assert.equal(result.sync.permissionStatus, 'granted');
  assert.equal(result.apps.find((a) => a.id === 'editor-1').status, 'unmanaged');
  assert.equal(result.apps.find((a) => a.id === 'editor-2').version, '2.0');
  assert.equal(result.apps.find((a) => a.id === 'ambiguous').status, 'ambiguous');
  assert.equal(result.apps.find((a) => a.id === 'unsupported').status, 'unsupported');
  assert.equal(result.apps.find((a) => a.id === 'custom').status, 'managed');
  assert.deepEqual(softwareNames({ name: 'Example Editor 1.0 (x64)', version: '1.0' }), [
    'example editor 1 0 x64',
    'example editor',
  ]);
  assert.match(result.sync.coverage, /Personal devices/);
  assert.equal(
    f.graph.calls.every((c) => c.method === 'GET'),
    true,
  );
});
test('unreviewed Windows apps wait for WinGet before suggesting a source or reporting no match', async (t) => {
  const f = fixture(t);
  const saved = f.discovery.catalogue;
  f.discovery.catalogue = {
    wingetPending: true,
    entries: [
      { provider: 'evergreen', id: 'Editor', name: 'Example Editor', publisher: 'Example Inc.' },
    ],
  };
  const { apps } = await f.discovery.refresh(f.tenant);
  assert.equal(apps.find((a) => a.id === 'custom').status, 'managed');
  for (const id of ['editor-1', 'ambiguous']) {
    const app = apps.find((a) => a.id === id);
    assert.equal(app.status, 'waiting');
    assert.match(app.evidence[0], /WinGet list/);
    assert.equal(app.selected, null);
    assert.deepEqual(app.candidates, []);
  }
  f.discovery.catalogue = saved;
  const ready = f.discovery.view(f.tenant.id).apps;
  assert.equal(ready.find((a) => a.id === 'editor-1').status, 'unmanaged');
  assert.equal(ready.find((a) => a.id === 'ambiguous').status, 'ambiguous');
});
test('partial failures retain the last complete snapshot and consent failures are explicit', async (t) => {
  const f = fixture(t),
    first = await f.discovery.refresh(f.tenant);
  f.advance(2000);
  f.graph.failPage = true;
  const failed = await f.discovery.refresh(f.tenant, { force: true });
  assert.equal(failed.snapshotRevision, first.snapshotRevision);
  assert.deepEqual(failed.apps, first.apps);
  assert.equal(failed.sync.checkedAt, first.sync.checkedAt);
  assert.equal(failed.sync.lastAttemptComplete, false);
  assert.match(failed.sync.error, /503/);
  f.advance(2000);
  f.graph.forbidden = true;
  const denied = await f.discovery.refresh(f.tenant, { force: true });
  assert.equal(denied.sync.permissionStatus, 'denied');
  assert.match(denied.sync.permission, /Read.All/);
  f.advance(86400001);
  assert.equal(f.discovery.status(f.tenant.id).stale, true);
});
test('manual and scheduled refresh deduplicate, scheduling is opt in and failed attempts back off', async (t) => {
  const f = fixture(t);
  f.discovery.schedule();
  assert.equal(f.graph.calls.length, 0);
  await Promise.all([f.discovery.refresh(f.tenant), f.discovery.refresh(f.tenant)]);
  assert.equal(f.graph.calls.length, 2);
  f.discovery.configure(f.tenant, { enabled: true, intervalHours: 1 }, 'operator');
  f.advance(3600001);
  f.graph.forbidden = true;
  await f.discovery.refresh(f.tenant, { force: true });
  const count = f.graph.calls.length;
  f.discovery.schedule();
  assert.equal(f.graph.calls.length, count);
  f.advance(300001);
  await f.discovery.refresh(f.tenant);
  assert.equal(f.graph.calls.length, count + 1);
});
test('manual resolution rejects other-customer recipes and stale identity, preview never enrolls or publishes', async (t) => {
  const f = fixture(t);
  await f.discovery.refresh(f.tenant);
  const app = f.discovery.view(f.tenant.id).apps.find((a) => a.id === 'ambiguous');
  seedSoftwareDiscovery(f.store, 'other');
  assert.throws(
    () =>
      f.discovery.resolve(
        f.tenant,
        app.id,
        {
          fingerprint: app.fingerprint,
          target: { kind: 'recipe', id: 'other-custom' },
          reason: 'Reviewed publisher',
        },
        'operator',
      ),
    /not found/,
  );
  assert.throws(
    () =>
      f.discovery.resolve(
        f.tenant,
        app.id,
        {
          fingerprint: '0'.repeat(64),
          target: { kind: 'recipe', id: f.recipe.id },
          reason: 'Reviewed publisher',
        },
        'operator',
      ),
    /changed/,
  );
  const target = { kind: 'catalogue', provider: 'winget', id: 'Two.SharedName' };
  f.discovery.resolve(
    f.tenant,
    app.id,
    { fingerprint: app.fingerprint, target, reason: 'Verified vendor identity with device owner' },
    'operator',
  );
  assert.equal(
    f.discovery.view(f.tenant.id).apps.find((a) => a.id === app.id).confidence,
    'manual',
  );
  const count = f.store.all('recipe').length,
    preview = f.discovery.preview(f.tenant, app.id, { fingerprint: app.fingerprint, target });
  assert.equal(preview.catalogueKey, 'winget:Two.SharedName');
  f.discovery.catalogue = {
    wingetPending: true,
    entries: softwareDiscoveryCatalogue.entries.filter((e) => e.provider !== 'winget'),
  };
  const pending = f.discovery.view(f.tenant.id).apps.find((a) => a.id === app.id);
  assert.equal(pending.status, 'ambiguous');
  assert.equal(pending.waitingForWinget, true);
  assert.equal(pending.selected, null);
  assert.deepEqual(pending.resolution.target, target);
  assert.match(pending.evidence[0], /WinGet list/);
  assert.throws(() => f.discovery.target(f.tenant, target), /WinGet list/);
  f.discovery.catalogue = softwareDiscoveryCatalogue;
  assert.equal(
    f.discovery.view(f.tenant.id).apps.find((a) => a.id === app.id).selected.id,
    target.id,
  );
  assert.equal(f.store.all('recipe').length, count);
  assert.equal(f.store.all('job').length, 0);
  assert.equal(f.store.all('publication').length, 0);
  assert.equal(f.discovery.view('other').apps.length, 0);
});
test('duplicate profile identities, publisher mismatch and architecture conflict are never silently selected', async (t) => {
  const f = fixture(t);
  f.store.put('recipe', {
    ...f.recipe,
    id: 'other-profile',
    profileName: 'Restricted',
    isDefaultProfile: false,
  });
  f.graph.apps.push(
    {
      id: 'wrong-publisher',
      displayName: 'Custom Tool',
      publisher: 'Different Vendor',
      version: '1',
      platform: 'windows',
    },
    {
      id: 'wrong-architecture',
      displayName: 'Custom Tool (arm64)',
      publisher: 'Internal',
      version: '1',
      platform: 'windows',
    },
  );
  const result = await f.discovery.refresh(f.tenant);
  assert.equal(result.apps.find((a) => a.id === 'custom').status, 'ambiguous');
  assert.equal(result.apps.find((a) => a.id === 'wrong-publisher').candidates.length, 0);
  assert.equal(result.apps.find((a) => a.id === 'wrong-architecture').candidates.length, 0);
});
test('invalid/repeated/untrusted pagination fails closed without replacing a complete snapshot', async (t) => {
  const f = fixture(t);
  const first = await f.discovery.refresh(f.tenant);
  f.advance(2000);
  f.graph.request = async () => ({
    value: [],
    '@odata.nextLink': 'https://example.invalid/exfiltrate',
  });
  const rejected = await f.discovery.refresh(f.tenant, { force: true });
  assert.equal(rejected.snapshotRevision, first.snapshotRevision);
  assert.match(rejected.sync.error, /unexpected endpoint/);
  f.advance(2000);
  f.graph.request = async () => ({
    value: [],
    '@odata.nextLink':
      'https://graph.microsoft.com/v1.0/deviceManagement/detectedApps?$skiptoken=loop',
  });
  assert.match((await f.discovery.refresh(f.tenant, { force: true })).sync.error, /repeated/);
});
test('device drilldown caches a complete collection and never leaks snapshots after directory changes', async (t) => {
  const f = fixture(t);
  await f.discovery.refresh(f.tenant);
  const first = await f.discovery.devices(f.tenant, 'editor-1');
  assert.equal(first.devices.length, 2);
  f.advance(900001);
  f.graph.forbidden = true;
  const stale = await f.discovery.devices(f.tenant, 'editor-1');
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.devices, first.devices);
  const changed = f.store.put('tenant', {
    ...f.tenant,
    directoryId: '22222222-2222-4222-8222-222222222222',
  });
  assert.equal(f.discovery.view(changed.id).apps.length, 0);
  await assert.rejects(() => f.discovery.devices(changed, 'editor-1'), /not found/);
});
test('registered endpoints enforce viewer mutations and expose only scoped snapshots', async (t) => {
  const f = fixture(t);
  await f.discovery.refresh(f.tenant);
  const app = express();
  app.use(express.json());
  const scoped = express.Router();
  scoped.use((req, res, next) => {
    req.user = { id: 'viewer', role: 'viewer' };
    req.tenant = f.tenant;
    next();
  });
  registerSoftwareDiscovery(scoped, { softwareDiscovery: f.discovery });
  app.use(scoped);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/software-discovery')).status, 200);
  for (const path of [
    '/software-discovery/refresh',
    '/software-discovery/custom/resolve',
    '/software-discovery/custom/preview',
  ])
    assert.equal(
      (
        await fetch(base + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      403,
    );
  assert.equal(
    (
      await fetch(base + '/software-discovery/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
    403,
  );
});
test('isolated UI renders hostile metadata escaped and hides write controls for viewers', async (t) => {
  const f = fixture(t),
    data = await f.discovery.refresh(f.tenant),
    context = vm.createContext({
      Map,
      Number,
      tenantId: f.tenant.id,
      state: { tenant: f.tenant },
      currentUser: { role: 'viewer' },
      esc: (value) =>
        String(value ?? '').replace(
          /[&<>"']/g,
          (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
        ),
      title: (...args) => args.join(''),
      date: () => '',
      empty: () => '',
      fixtureData: data,
    });
  vm.runInContext(
    consoleBadgeSource +
      '\n' +
      consoleFormatSource +
      readFileSync(new URL('../public/device-reporting-ui.js', import.meta.url), 'utf8') +
      readFileSync(new URL('../public/software-discovery-ui.js', import.meta.url), 'utf8'),
    context,
  );
  const html = vm.runInContext(
    'softwareDiscoveryCache.set(tenantId,fixtureData);installedSoftware()',
    context,
  );
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /id="software-refresh"|id="software-schedule"|data-software-review=/);
  assert.match(html, /data-software-devices=/);
  const pending = structuredClone(data);
  pending.apps[0].status = 'waiting';
  let check,
    renders = 0;
  Object.assign(context, {
    page: 'software',
    setTimeout: (fn) => {
      check = fn;
    },
    clearTimeout() {},
    render() {
      renders++;
    },
    api: async (path) => (path.startsWith('/catalogue?') ? {} : data),
    pending,
  });
  const waiting = vm.runInContext(
    'softwareDiscoveryCache.set(tenantId,pending);watchSoftwareWinget();installedSoftware()',
    context,
  );
  assert.match(waiting, /Waiting for the WinGet list/);
  assert.match(
    waiting.split('id="software-filter">')[1].split('</select>')[0],
    /<option value="waiting"/,
  );
  check = undefined;
  pending.apps[0].status = 'ambiguous';
  pending.apps[0].waitingForWinget = true;
  vm.runInContext('watchSoftwareWinget()', context);
  assert.equal(typeof check, 'function');
  await check();
  assert.equal(renders, 1);
  assert.doesNotMatch(
    vm.runInContext('installedSoftware()', context),
    /Waiting for the WinGet list/,
  );
  context.currentUser.role = 'operator';
  assert.match(vm.runInContext('installedSoftware()', context), /id="software-refresh"/);
});

test('a missing reviewed target waits for WinGet and is matched again after loading', async (t) => {
  const f = fixture(t);
  await f.discovery.refresh(f.tenant);
  const app = () => f.discovery.view(f.tenant.id).apps.find((a) => a.id === 'editor-1');
  f.discovery.resolve(
    f.tenant,
    app().id,
    {
      fingerprint: app().fingerprint,
      target: { kind: 'catalogue', provider: 'evergreen', id: 'SharedName' },
      reason: 'Reviewed previous identity',
    },
    'operator',
  );
  assert.equal(app().confidence, 'manual');
  f.discovery.catalogue = { wingetPending: true, entries: [] };
  assert.equal(app().status, 'waiting');
  assert.equal(app().waitingForWinget, true);
  assert.equal(app().selected, null);
  f.discovery.catalogue = {
    entries: softwareDiscoveryCatalogue.entries.filter((e) => e.provider === 'winget'),
  };
  assert.equal(app().selected.id, 'Example.Editor');
});
