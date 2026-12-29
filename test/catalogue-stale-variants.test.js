import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { Catalogue } from '../server/catalogue.js';
import { SourceFailureError } from '../server/source-failures.js';
import { tempDir } from './temp.js';

const release = {
  type: 'msi',
  version: '1.2.3',
  uri: 'https://example.test/app.msi',
  architecture: 'x64',
};
function fixture() {
  let clock = Date.parse('2026-11-23T12:00:00Z'),
    failure;
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('stale-variants-'), () => clock),
    async () => {
      if (failure) throw failure;
      return { items: [release] };
    },
    { now: () => clock },
  );
  return {
    c,
    later: (ms) => (clock += ms),
    fail: (error) => (failure = error),
    at: () => clock,
  };
}
const timeout = () =>
  new SourceFailureError('The remote server returned an error: (504) Gateway Timeout.', {
    code: 'UPSTREAM_HTTP',
    httpStatus: 504,
  });

test('an interactive read shows the last successful answer while the source is unavailable', async () => {
  const f = fixture();
  const readAt = f.at();
  const first = await f.c.variants('evergreen', '7zip', 'auto', { allowStale: true });
  assert.equal(first.stale, undefined);
  f.later(16 * 60000);
  f.fail(timeout());
  const shown = await f.c.variants('evergreen', '7zip', 'auto', { allowStale: true });
  assert.deepEqual(shown.stale, {
    readAt,
    error: 'The remote server returned an error: (504) Gateway Timeout.',
  });
  assert.deepEqual(
    shown.variants.map((v) => v.uri),
    first.variants.map((v) => v.uri),
  );
  // Recovery replaces the earlier read and drops the notice.
  f.fail(undefined);
  assert.equal(
    (await f.c.variants('evergreen', '7zip', 'auto', { allowStale: true })).stale,
    undefined,
  );
});

test('an earlier read never stands in for discovery, a first read or a lasting failure', async () => {
  const f = fixture();
  f.fail(timeout());
  await assert.rejects(f.c.variants('evergreen', '7zip', 'auto', { allowStale: true }), {
    class: 'transient',
  });
  f.fail(undefined);
  await f.c.variants('evergreen', '7zip');
  f.later(16 * 60000);
  f.fail(timeout());
  await assert.rejects(f.c.variants('evergreen', '7zip'), { httpStatus: 504 });
  f.fail(new SourceFailureError('No installer matches', { code: 'NO_COMPATIBLE_VARIANT' }));
  await assert.rejects(f.c.variants('evergreen', '7zip', 'auto', { allowStale: true }), {
    code: 'NO_COMPATIBLE_VARIANT',
  });
});

test('a failed fresh WinGet check keeps the last inspection available and marks its evidence stale', async () => {
  const f = fixture();
  const id = 'Fixture.Refresh';
  f.c.entries.push({ provider: 'winget', id, name: 'Refresh fixture', version: '1.2.3' });
  f.c.readVariants = async () => ({
    at: f.at(),
    variants: [{ ...release, supported: true }],
    details: {},
  });
  const recipe = { source: 'winget', wingetId: id, architecture: 'x64', filters: {} };
  await f.c.discover(recipe);
  f.c.readVariants = async () => {
    throw timeout();
  };
  await assert.rejects(f.c.discover(recipe, { fresh: true }), { httpStatus: 504 });
  const shown = await f.c.variants('winget', id, 'x64', { allowStale: true });
  assert.equal(shown.stale?.readAt, f.at());
  await assert.rejects(f.c.discover(recipe), { httpStatus: 504 });
});

for (const first of ['manifest', 'index'])
  test(`a concurrent WinGet check follows the new index when the ${first} read finishes first`, async () => {
    const f = fixture();
    const entry = f.c.entries.find((row) => row.provider === 'winget');
    const nextVersion = '999.12.1';
    const indexPath = join(tempDir('variant-index-'), 'index.db');
    const db = new DatabaseSync(indexPath);
    try {
      db.exec('CREATE TABLE packages (id TEXT, name TEXT, latest_version TEXT)');
      db.prepare('INSERT INTO packages VALUES (?, ?, ?)').run(entry.id, entry.name, nextVersion);
    } finally {
      db.close();
    }
    const syncGate = Promise.withResolvers();
    let downloads = 0;
    f.c.runner = async () => {
      downloads++;
      await syncGate.promise;
      return { indexPath };
    };
    const gate = Promise.withResolvers();
    f.c.readVariants = async (_provider, _id, current) => {
      if (current.version !== nextVersion) await gate.promise;
      return {
        at: f.at(),
        details: {},
        variants: [{ ...release, version: current.version, supported: true }],
      };
    };
    const checking = f.c.discover({
      source: 'winget',
      wingetId: entry.id,
      architecture: 'x64',
      filters: {},
    });
    const syncing = f.c.sync();
    const alsoSyncing = f.c.sync();
    assert.equal(downloads, 1);
    if (first === 'manifest') {
      gate.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      syncGate.resolve();
    } else {
      syncGate.resolve();
      await syncing;
      gate.resolve();
    }
    await Promise.all([syncing, alsoSyncing]);
    assert.equal((await checking).version, nextVersion);
    assert.equal((await f.c.variants('winget', entry.id)).variants[0].version, nextVersion);
  });

test('a manifest outage carries its class and no catalogue advice, and a refresh drops earlier reads', async () => {
  const f = fixture();
  const id = 'Fixture.Stale';
  f.c.entries.push({ provider: 'winget', id, name: 'Stale fixture', version: '1.2.3' });
  const { UpstreamError } = await import('../server/upstream.js');
  f.c.upstream = {
    read: async () => {
      throw new UpstreamError('HTTP 504', { code: 'UPSTREAM_HTTP', httpStatus: 504 });
    },
  };
  await assert.rejects(f.c.variants('winget', id, 'auto', { allowStale: true }), (error) => {
    assert.ok(error instanceof SourceFailureError);
    assert.equal(error.class, 'transient');
    assert.equal(error.message, 'Manifest source returned HTTP 504.');
    return true;
  });
  f.c.upstream = {
    read: async () => {
      throw new UpstreamError('HTTP 404', { code: 'UPSTREAM_HTTP', httpStatus: 404 });
    },
  };
  await assert.rejects(f.c.variants('winget', id), {
    message: 'Manifest source returned HTTP 404. Refresh the catalogue if this version moved.',
  });
  // The server reports the class of every source failure, whichever subclass raised it.
  const server = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(server, /error instanceof SourceFailureError && typeof failureClass === 'string'/);
  // sync() clears the cache, so an earlier read never outlives a catalogue refresh.
  await f.c.variants('evergreen', '7zip', 'auto', { allowStale: true });
  f.c.cache.clear();
  f.later(16 * 60000);
  f.fail(timeout());
  await assert.rejects(f.c.variants('evergreen', '7zip', 'auto', { allowStale: true }), {
    httpStatus: 504,
  });
});

test('the inspection dialog offers a retry for a temporary failure only', () => {
  const source = readFileSync(new URL('../public/msp-ui.js', import.meta.url), 'utf8');
  assert.match(
    source,
    /\['transient', 'rate-limited'\]\.includes\(String\(error\.details\?\.failureClass\)\)/,
  );
  assert.match(source, /The source did not answer<\/h2>[^`]*id="inspect-again"/);
  assert.match(source, /result\.stale \?[^:]*last successful read/);
});
