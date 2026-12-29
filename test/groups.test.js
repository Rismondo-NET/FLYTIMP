import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Graph } from '../server/graph.js';
import { GroupDirectory } from '../server/groups.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
test('group snapshots follow every page, deduplicate IDs and preserve complete data on refresh failure', async () => {
  const store = new Store(join(tempDir('factory-groups-'), 'db.sqlite')),
    graph = new Graph('.', null);
  let calls = 0,
    broken = false,
    now = Date.now();
  graph.request = async (_t, path) => {
    calls++;
    if (path === 'https://graph.microsoft.com/v1.0/groups?next') {
      if (broken) throw Error('Graph unavailable on page two');
      return {
        value: [
          { id: '2', displayName: 'Second' },
          { id: '1', displayName: 'First' },
        ],
      };
    }
    return {
      value: [{ id: '1', displayName: 'First' }],
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/groups?next',
    };
  };
  const directory = new GroupDirectory(store, graph, { now: () => now, ttlMs: 1000 }),
    tenant = { id: 'a', directoryId: 'connected' };
  try {
    const [a, b] = await Promise.all([directory.refresh(tenant), directory.refresh(tenant)]);
    assert.equal(calls, 2);
    assert.equal(a.groups.length, 2);
    assert.equal(b.sync.pages, 2);
    assert.equal(a.sync.complete, true);
    assert.equal(directory.status('a').syncing, false);
    await directory.refresh(tenant);
    assert.equal(calls, 2);
    assert.equal(directory.items('other').length, 0);
    now += 2000;
    broken = true;
    const failure = await directory.refresh(tenant);
    assert.equal(failure.groups.length, 2);
    assert.equal(failure.sync.stale, true);
    assert.match(failure.sync.error, /page two/);
    broken = false;
    const recovered = await directory.refresh(tenant, { force: true });
    assert.equal(recovered.sync.error, undefined);
    assert.equal(recovered.sync.stale, false);
    graph.request = async () => ({ value: [], '@odata.nextLink': 'repeat' });
    await assert.rejects(graph.list({}, 'repeat'), /repeated page/);
  } finally {
    store.close();
  }
});
