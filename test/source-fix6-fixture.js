import { seedWinget } from './winget-fixture.js';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Catalogue } from '../server/catalogue.js';
import { UpstreamClient } from '../server/upstream.js';
import { healSourceFailures } from '../server/source-issues.js';
import { tempDir } from './temp.js';

export const day = 86400000;
export function lifecycleFixture(t) {
  let time = Date.parse('2026-10-08T22:54:00Z');
  const now = () => time;
  const dir = tempDir('source-fix6-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const modes = new Map();
  const calls = [];
  const upstream = new UpstreamClient({
    now,
    random: () => 0,
    sleep: async (ms) => {
      time += ms;
    },
    fetch: async (url) => {
      calls.push(String(url));
      const recipe = [...modes.keys()].find((id) => String(url).includes(id));
      const mode = modes.get(recipe);
      if (mode === 'network')
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(Error('socket hang up'), { code: 'ECONNRESET' }),
        });
      if (mode === 'limited')
        return new Response('{}', { status: 429, headers: { 'retry-after': '60' } });
      if (String(url).includes('.locale.')) return new Response('', { status: 404 });
      return Response.json({
        PackageIdentifier: recipe,
        PackageVersion: '1.0.0',
        Installers: [
          {
            Architecture: 'x64',
            InstallerType: 'nullsoft',
            Scope: 'machine',
            InstallerUrl: 'https://example.test/setup.exe',
            InstallerSha256: 'A'.repeat(64),
          },
        ],
      });
    },
  });
  const worker = new Worker(store, {}, resolve('.'), dir, async () => /** @type {any} */ ({}), {
    now,
    random: () => 0,
    upstream,
  });
  worker.catalogue = new Catalogue(
    resolve('.'),
    seedWinget(dir, now),
    async () => /** @type {any} */ ({}),
    {
      now,
      upstream,
    },
  );
  worker.catalogue.sync = async () => {};
  store.put('tenant', { id: 'customer', name: 'Customer' });
  store.put('inventory', { id: 'customer', tenantId: 'customer', catalogApps: [], apps: [] });
  const add = (id) => {
    const recipe = store.put('recipe', {
      id,
      tenantId: 'customer',
      name: id,
      source: 'winget',
      wingetId: 'Fixture.' + id,
      architecture: 'x64',
      filters: {},
    });
    modes.set(recipe.wingetId, 'ok');
    worker.catalogue.entries.push({
      provider: 'winget',
      id: recipe.wingetId,
      name: id,
      version: '1.0.0',
    });
    return recipe;
  };
  worker.catalogue.entries = [];
  const setMode = (id, mode) => modes.set(store.get('recipe', id).wingetId, mode);
  const heal = async () => {
    time += 300001;
    return healSourceFailures(store, { now, state: worker.sourceHealState });
  };
  return {
    store,
    worker,
    upstream,
    now,
    dir,
    add,
    setMode,
    calls,
    heal,
    advance: (ms) => {
      time += ms;
    },
    setTime: (at) => {
      time = at;
    },
  };
}

// Same due/deadline selection as Worker.tick and review6 s3/s5/s7; sourceChecks are last.
export function pick(f) {
  return (
    f.store
      .all('job')
      .find(
        (job) =>
          job.status === 'queued' && (!job.notBefore || Date.parse(job.notBefore) <= f.now()),
      ) || f.worker.sourceChecks.shift()
  );
}
export async function drain(f, beforeRun = (_job) => {}) {
  for (let i = 0; i < 100; i++) {
    const job = pick(f);
    if (job) {
      beforeRun(job);
      await f.worker.run(job);
      continue;
    }
    const due = f.store
      .all('job')
      .filter((job) => job.status === 'queued')
      .map((job) => Date.parse(job.notBefore));
    if (!due.length) return;
    f.advance(Math.max(1, Math.min(...due) - f.now() + 1));
  }
  throw Error('Checks did not terminate');
}
