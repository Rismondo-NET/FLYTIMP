import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Catalogue } from '../server/catalogue.js';
import { recipeSchema } from '../server/domain.js';
import { tempDir } from './temp.js';
import { UpstreamClient, UpstreamError } from '../server/upstream.js';
import { upstreamFixture } from './upstream-fixture.js';
import { join } from 'node:path';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { recipeIdentity, updateMarkerId } from '../server/reuse.js';
import {
  proposedSignerPattern,
  signerAttributes,
  validSignerPattern,
} from '../server/signer-trust.js';
import { discoveryEvidence } from '../server/source-issues.js';
import { evergreenFixture, liveDefinitions, now, writeJson } from './evergreen-renames-fixture.js';

test('every publisher proposal maps a catalogue display name to an established exact identity', () => {
  const read = (file) =>
    JSON.parse(readFileSync(new URL(`../catalog/${file}.json`, import.meta.url)));
  const map = Object.entries(read('publisher-identities'));
  const verified = [
    ...read('recipes'),
    ...Object.values(read('overrides')).map((entry) => entry.recipe),
  ].filter((recipe) => recipe?.requireSignature && recipe.signerPattern);
  assert.ok(map.length > 0);
  for (const [publisher, pattern] of map) {
    assert.ok(validSignerPattern(pattern), publisher);
    assert.doesNotMatch(pattern, /[*?\[\]]/);
    assert.deepEqual(Object.keys(signerAttributes(pattern)).sort(), ['CN', 'O']);
    assert.ok(
      verified.some((recipe) => recipe.publisher === publisher && recipe.signerPattern === pattern),
      publisher,
    );
    assert.equal(proposedSignerPattern(publisher), pattern);
  }
});

function upstreamCatalogue(t, script) {
  const f = upstreamFixture(script),
    upstream = new UpstreamClient(f);
  t.mock.method(globalThis, 'fetch', f.fetch);
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('catalogue-upstream-'), f.now),
    undefined,
    {
      upstream,
      now: f.now,
    },
  );
  const entry = c.entries.find((e) => e.provider === 'winget');
  return { c, f, entry, upstream };
}

test('WinGet discovery preserves an unquoted manifest version exactly, including its trailing zero', async (t) => {
  const version = '1.20';
  const installer = (text) =>
    new Response(
      [
        'PackageIdentifier: Fixture.Decimal',
        'PackageVersion: ' + text,
        'InstallerType: msi',
        'Installers:',
        '  - Architecture: x64',
        '    Scope: machine',
        '    InstallerUrl: https://example.test/fixture.msi',
        '    InstallerSha256: ' + 'A'.repeat(64),
      ].join('\n'),
    );
  const { c } = upstreamCatalogue(t, [
    installer(version),
    new Response('Publisher: Fixture'),
    installer('1.2'),
  ]);
  const id = 'Fixture.Decimal';
  c.entries.push({ provider: 'winget', id, version, name: 'Fixture' });
  const recipe = { source: 'winget', wingetId: id, architecture: 'x64', filters: {} };
  const release = await c.discover(recipe);
  assert.equal(release.version, version);
  await assert.rejects(c.discover(recipe, { fresh: true }), { code: 'MANIFEST_IDENTITY_MISMATCH' });
});

test('WinGet reports a different available architecture as a choice and never offers an incompatible family switch', async () => {
  const now = () => Date.parse('2026-10-12T09:00:00Z');
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('catalogue-choice-'), now, 'Fixture.Architecture', 'Fixture', '2.0'),
    undefined,
    { now },
  );
  const id = 'Fixture.Architecture';
  const manifest = {
    PackageIdentifier: id,
    PackageVersion: '2.0',
    Installers: [
      {
        Architecture: 'x86',
        InstallerType: 'exe',
        InstallerLocale: 'de-DE',
        Scope: 'machine',
        InstallerUrl: 'https://example.test/fixture.exe',
        InstallerSha256: 'A'.repeat(64),
      },
    ],
  };
  c.yaml = async () => manifest;
  const recipe = {
    source: 'winget',
    wingetId: id,
    architecture: 'x64',
    filters: { installerType: 'msi', locale: 'en-US' },
  };
  await assert.rejects(c.discover(recipe), (error) => {
    assert.equal(error.class, 'decision');
    assert.equal(error.candidateCount, 1);
    assert.match(error.message, /x86.*x64/);
    assert.deepEqual(error.details.alternatives, []);
    return true;
  });
  await assert.rejects(c.discover({ ...recipe, architecture: 'x86' }), (error) => {
    assert.equal(error.class, 'decision');
    assert.deepEqual(error.details.alternatives, []);
    return true;
  });
});

test('Evergreen source inspections show their own provenance without a bundled template', async () => {
  const now = () => Date.parse('2026-10-12T09:00:00Z');
  const c = new Catalogue(
    resolve('.'),
    tempDir('evergreen-provenance-'),
    async () => ({ items: [] }),
    { now },
  );
  const plain = c.entries.find((entry) => entry.provider === 'evergreen' && !entry.provenance);
  assert.equal((await c.variants('evergreen', plain.id)).provenance, c.sources.evergreen.source);
});

test('FIX3 the default catalogue client uses the injected clock for active holds', async () => {
  const f = upstreamFixture();
  f.advance(123456);
  const c = new Catalogue(resolve('.'), tempDir('catalogue-clock-'), undefined, { now: f.now }),
    start = f.now();
  c.upstream.hold('metadata.test', 60000);
  assert.equal(c.upstream.holdUntil('metadata.test'), start + 60000);
  f.advance(60000);
  assert.equal(c.upstream.holdUntil('metadata.test'), null);
});
test('manifest alternate filename is attempted only after a genuine 404', async (t) => {
  for (const status of [429, 503]) {
    const script = Array.from(
      { length: 3 },
      () => new Response('', { status, headers: status === 429 ? { 'retry-after': '60' } : {} }),
    );
    const { c, f, entry } = upstreamCatalogue(t, script);
    await assert.rejects(
      c.variants('winget', entry.id),
      (e) => e instanceof UpstreamError && e.httpStatus === status && e.retryable,
    );
    assert.ok(f.starts.every((s) => s.url.endsWith('.installer.yaml')));
    assert.equal(f.starts.length, status === 429 ? 1 : 3);
  }
  for (const cause of [
    Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    new DOMException('timeout', 'TimeoutError'),
  ]) {
    const { c, f, entry } = upstreamCatalogue(t, [cause, cause, cause]);
    await assert.rejects(c.variants('winget', entry.id), (e) => e.class === 'transient');
    assert.equal(f.starts.length, 3);
    assert.ok(f.starts.every((s) => s.url.endsWith('.installer.yaml')));
  }
});
test('404 singleton fallback preserves success and reports a secondary outage with its facts', async (t) => {
  const { c, f, entry } = upstreamCatalogue(t, [new Response('', { status: 404 })]);
  const manifest = { PackageIdentifier: entry.id, PackageVersion: entry.version, Installers: [] };
  const original = f.fetch;
  c.upstream.fetch = async (url, options) =>
    f.starts.length === 0
      ? original(url, options)
      : (f.starts.push({ url: String(url), at: f.now(), options }), Response.json(manifest));
  const result = await c.variants('winget', entry.id);
  assert.equal(result.entry.id, entry.id);
  assert.ok(f.starts[1].url.endsWith(entry.id + '.yaml'));
  const failed = upstreamCatalogue(t, [
    new Response('', { status: 404 }),
    ...Array.from({ length: 3 }, () => new Response('', { status: 503 })),
  ]);
  await assert.rejects(
    failed.c.variants('winget', failed.entry.id),
    (e) => e.httpStatus === 503 && e.class === 'transient',
  );
});
test('manifest identity, YAML syntax and size errors keep compatible wording and stable facts', async (t) => {
  for (const [body, code, text] of [
    [
      'PackageIdentifier: wrong\nPackageVersion: 1\n',
      'MANIFEST_IDENTITY_MISMATCH',
      /identity\/version/,
    ],
    ['Installers: [', 'MANIFEST_INVALID', /flow sequence/i],
    ['x'.repeat(2097153), 'UPSTREAM_TOO_LARGE', /Manifest exceeds 2 MB/],
  ]) {
    const { c, f, entry } = upstreamCatalogue(t, [new Response(body)]);
    await assert.rejects(
      c.variants('winget', entry.id),
      (e) => e.code === code && e.class === 'upstream-content' && text.test(e.message),
    );
    assert.equal(f.starts.length, 1);
  }
});

test('Adobe Reader defaults follow the selected architecture and language without leaking product codes', async () => {
  const c = new Catalogue(resolve('.'), tempDir('factory-adobe-'), async () => ({
    items: ['x64', 'x86', 'arm64'].flatMap((architecture) =>
      ['English', 'MUI', 'German'].map((Language) => ({
        version: '26.002.21901',
        type: 'exe',
        architecture,
        uri: 'https://ardownload3.adobe.com/setup.exe',
        metadata: { Language, Type: 'exe' },
      })),
    ),
  }));
  for (const architecture of ['x64', 'x86', 'arm64']) {
    const result = await c.variants('evergreen', 'AdobeAcrobatReaderDC', architecture);
    assert.equal(result.draft.signerPattern, proposedSignerPattern('Adobe'));
    assert.match(result.notes, /Unverified publisher certificate proposal/);
    for (const variant of result.variants) {
      const draft = {
        ...result.draft,
        ...variant.recipeDefaults,
        filters: { ...variant.metadata },
      };
      assert.equal(recipeSchema.safeParse(draft).success, true);
      if (architecture !== 'x64' || variant.metadata.Language === 'German') {
        assert.equal(draft.installArgs, '');
        assert.equal(draft.uninstallFile, '');
        assert.equal(draft.uninstallArgs, '');
        continue;
      }
      assert.match(draft.installArgs, /\/sAll \/rs \/msi \/qn \/norestart/);
      assert.match(draft.uninstallFile, /msiexec.exe$/);
      const languageCode = variant.metadata.Language === 'MUI' ? 'FF00' : '1033';
      assert.equal(
        draft.uninstallArgs,
        `/x {AC76BA86-1033-${languageCode}-7760-BC15014EA700} /qn /norestart`,
      );
      assert.equal(draft.uninstallRegistryKey, undefined);
      assert.equal(draft.requireSignature, true);
    }
  }
});

test('Nextcloud uses its verified legal publisher for both catalogue sources', async () => {
  const variant = {
    version: '34.0.3',
    type: 'msi',
    architecture: 'x64',
    uri: 'https://github.com/nextcloud-releases/desktop/releases/download/v34.0.3/Nextcloud-34.0.3-x64.msi',
    sha256: 'a'.repeat(64),
    supported: true,
  };
  const { root, dataDir } = evergreenFixture();
  const c = new Catalogue(
    root,
    seedWinget(dataDir, now, 'Nextcloud.NextcloudDesktop', 'Nextcloud'),
    async () => ({ items: [variant] }),
    { now },
  );
  c.cache.set('winget:Nextcloud.NextcloudDesktop', {
    at: now(),
    variants: [variant],
    details: { Publisher: 'Nextcloud' },
  });
  for (const [provider, id] of [
    ['evergreen', 'NextcloudDesktop'],
    ['winget', 'Nextcloud.NextcloudDesktop'],
  ]) {
    const { draft } = await c.variants(provider, id);
    assert.equal(draft.publisher, 'Nextcloud GmbH');
    assert.equal(draft.signerPattern, 'CN="Nextcloud GmbH", O="Nextcloud GmbH"');
    assert.equal(draft.requireSignature, true);
    assert.equal(recipeSchema.safeParse(draft).success, true);
  }
});

test('Evergreen display names never become signer identities when publisher metadata is absent', async () => {
  const c = new Catalogue(resolve('.'), tempDir('factory-signer-'), async () => ({
    items: [
      { version: '1.2.3', type: 'msi', architecture: 'x64', uri: 'https://example.com/app.msi' },
    ],
  }));
  c.entries.push({
    provider: 'evergreen',
    id: 'UnknownCertificateFixture',
    name: 'A product name',
  });
  const { draft, notes } = await c.variants('evergreen', 'UnknownCertificateFixture');
  assert.equal(draft.signerPattern, '');
  assert.equal(draft.requireSignature, true);
  assert.match(notes, /verified signer pattern/);
  assert.ok(recipeSchema.safeParse(draft).error.issues.some((i) => i.path[0] === 'signerPattern'));
});
test('catalogue chooses an available architecture and corrects known bad/missing logos and unsigned recipe defaults', async () => {
  const c = new Catalogue(
    resolve('.'),
    seedWinget(
      tempDir('factory-catalogue-'),
      now,
      'Microsoft.DotNet.CodeContracts',
      'CodeContracts',
    ),
    async (_r, _a, { name }) => ({
      items: [
        {
          version: '1.2.3',
          type: name === '7zip' ? 'msi' : 'exe',
          architecture: name === 'Greenshot' ? 'x86' : 'ARM64',
          uri: 'https://example.com/setup.exe',
          sha256: 'A'.repeat(64),
        },
      ],
    }),
    { now },
  );
  const greenshot = await c.variants('evergreen', 'Greenshot');
  assert.equal(greenshot.architecture, 'x86');
  assert.deepEqual(greenshot.availableArchitectures, ['x86']);
  assert.equal(greenshot.variants.length, 1);
  assert.equal((await c.variants('evergreen', 'Greenshot', 'x64')).variants.length, 0);
  assert.equal(greenshot.draft.requireSignature, true);
  assert.match(greenshot.draft.signerPattern, /Thomas Braun/);
  assert.match(greenshot.draft.installArgs, /\/ALLUSERS/);
  assert.match(greenshot.draft.installArgs, /\/NORUN/);
  assert.match(greenshot.draft.uninstallRegistryKey, /Greenshot_is1$/);
  assert.match(greenshot.draft.uninstallArgs, /\/VERYSILENT/);
  assert.equal(greenshot.draft.detectionRegistryKey, greenshot.draft.uninstallRegistryKey);
  const seven = await c.variants('evergreen', '7zip', 'arm64');
  assert.equal(seven.variants.length, 1);
  assert.equal(seven.draft.requireSignature, false);
  assert.match(c.get('evergreen', 'PuTTY').iconUrl, /putty.png$/);
  assert.doesNotMatch(c.get('evergreen', 'PuTTY').iconUrl, /Notepad/);
  assert.match(
    c.get('winget', 'Microsoft.DotNet.CodeContracts').iconUrl,
    /microsoft\/CodeContracts/,
  );
});
test('a pinned vendor URL is substituted only when both sources agree on version, type, architecture and checksum', async () => {
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('factory-pinned-'), now),
    async () => ({
      version: '11.0.1.0',
      type: 'msi',
      architecture: 'x64',
      sha256: 'A'.repeat(64),
      uri: 'https://downloads.pdf-xchange.com/EditorV11.x64.msi',
    }),
    { now },
  );
  const original = c.variants.bind(c);
  let candidate = {
    version: '11.0.1.0',
    type: 'msi',
    architecture: 'x64',
    sha256: 'a'.repeat(64),
    uri: 'https://downloads.pdf-xchange.com/11.0.1.0/EditorV11.x64.msi',
    supported: true,
  };
  c.variants = async (p, id, a) =>
    p === 'winget' ? { variants: [candidate] } : original(p, id, a);
  const recipe = { source: 'evergreen', evergreenName: 'TrackerSoftwarePDFXChangeEditor' };
  const pinned = await c.discover(recipe);
  assert.match(pinned.uri, /11.0.1.0\//);
  assert.equal(pinned.sha256, 'A'.repeat(64));
  assert.ok(pinned.originalUri);
  for (const change of [
    { sha256: 'B'.repeat(64) },
    { version: '11.0.0.0' },
    { uri: 'https://different.example/app.msi' },
    { type: 'exe' },
    { architecture: 'x86' },
  ]) {
    const before = candidate;
    candidate = { ...candidate, ...change };
    const result = await c.discover(recipe);
    assert.equal(result.originalUri, undefined);
    candidate = before;
  }
});

test('Evergreen browsing uses maintained publishers and source websites without inventing signer identities', async () => {
  const { root, dataDir } = evergreenFixture();
  const c = new Catalogue(
    root,
    dataDir,
    async () => ({
      items: [
        { version: '1.2.3', type: 'msi', architecture: 'x64', uri: 'https://example.com/app.msi' },
      ],
    }),
    { now },
  );
  assert.equal(c.get('evergreen', '7zip').displayPublisher, 'Igor Pavlov');
  assert.equal(c.get('evergreen', 'NextcloudDesktop').displayPublisher, 'Nextcloud GmbH');
  assert.equal(c.get('evergreen', '1Password').websiteLabel, '1password.com');
  assert.equal(c.get('evergreen', '1Password').displayPublisher, '');
  assert.ok(
    c.search({ provider: 'evergreen', q: 'Igor Pavlov' }).items.some((x) => x.id === '7zip'),
  );
  assert.ok(
    c.search({ provider: 'evergreen', q: '1password.com' }).items.some((x) => x.id === '1Password'),
  );
  assert.ok(
    c.entries
      .filter((x) => x.provider === 'evergreen')
      .every((x) => x.displayPublisher || x.websiteLabel),
  );
  const entry = c.get('evergreen', '1Password');
  entry.displayPublisher = 'Display-only publisher';
  const { draft } = await c.variants('evergreen', '1Password');
  assert.equal(draft.signerPattern, '');
  assert.equal(draft.requireSignature, true);
  const before = c.search({ provider: 'evergreen', q: 'Igor Pavlov' }).items.map((x) => x.id);
  c.load();
  assert.deepEqual(
    c.search({ provider: 'evergreen', q: 'Igor Pavlov' }).items.map((x) => x.id),
    before,
  );
});

for (const mode of ['successor', 'former', 'both', 'bundled', 'cached'])
  test(`Evergreen ${mode} definitions preserve stored identities at discovery boundaries`, async () => {
    const { root, dataDir, rename, definitions, overrides } = evergreenFixture();
    const original = definitions.items.find((item) => item.id === rename.from);
    // Distinct metadata proves that live successors inherit the stored identity's template.
    Object.assign(original, {
      provenance: 'https://example.test/template',
      iconUrl: 'https://example.test/icon.png',
      detectionPath: '%ProgramFiles%\\Fixture',
      detectionFile: 'fixture.exe',
    });
    writeJson(join(root, 'catalog/evergreen.json'), definitions);
    const upstream = ['successor', 'cached'].includes(mode) ? rename.to : rename.from;
    if (['successor', 'former', 'both'].includes(mode))
      liveDefinitions(root, mode === 'both' ? [rename.from, rename.to] : [upstream]);
    if (mode === 'cached') {
      mkdirSync(join(dataDir, 'catalogue'), { recursive: true });
      writeJson(join(dataDir, 'catalogue/evergreen.json'), {
        ...definitions,
        items: [{ ...original, id: rename.to }],
      });
    }
    const calls = [];
    const candidate = {
      version: '1.2.3',
      type: 'msi',
      architecture: 'x64',
      uri: 'https://example.test/setup.msi',
      sha256: 'a'.repeat(64),
    };
    const c = new Catalogue(
      root,
      dataDir,
      async (_root, action, payload) => {
        calls.push({ action, payload });
        return action === 'Variants'
          ? { items: [candidate] }
          : { ...candidate, candidates: [candidate] };
      },
      { now },
    );
    const entry = c.get('evergreen', rename.from);
    assert.equal(entry.id, rename.from);
    assert.equal(entry.upstreamId, upstream === rename.from ? undefined : upstream);
    assert.equal(entry.displayPublisher, overrides['evergreen:' + rename.from].recipe.publisher);
    assert.equal(entry.iconUrl, original.iconUrl);
    assert.equal(entry.provenance, original.provenance);
    assert.equal(entry.detectionPath, original.detectionPath);
    assert.equal(entry.template, true);
    assert.ok(
      c.search({ provider: 'evergreen', q: rename.from }).items.some((i) => i.id === rename.from),
    );
    // The bundled template of the stored identity keeps supplying the display name, as before.
    assert.equal(entry.name, original.name);
    if (mode === 'both') {
      assert.equal(c.get('evergreen', rename.to).upstreamId, undefined);
      assert.equal(c.get('evergreen', rename.to).name, 'Live fixture display name');
    }
    const { draft, variants } = await c.variants('evergreen', rename.from, 'x64');
    assert.equal(calls[0].payload.name, upstream);
    for (const key of ['publisher', 'signerPattern', 'requireSignature'])
      assert.equal(draft[key], overrides['evergreen:' + rename.from].recipe[key]);
    assert.ok(variants.every((v) => v.evergreenName === rename.from));
    const recipe = { ...draft, id: 'fixture-profile' };
    const bytes = JSON.stringify(recipe),
      identity = recipeIdentity(recipe),
      marker = updateMarkerId(recipe);
    const release = await c.discover(recipe);
    const sent = calls.find((call) => call.action === 'Discover').payload.recipe;
    assert.equal(sent.evergreenName, upstream);
    assert.notEqual(sent, recipe);
    assert.equal(release.evergreenName, rename.from);
    assert.equal(JSON.stringify(recipe), bytes);
    assert.equal(recipeIdentity(recipe), identity);
    assert.equal(updateMarkerId(recipe), marker);
    assert.equal(discoveryEvidence(recipe, release.version, [release]).sourceIdentity, identity);
  });

test('former, intermediate and successor ids of a rename chain all reach the one listed entry', async () => {
  const { root, dataDir, rename, overrides } = evergreenFixture();
  writeJson(join(root, 'catalog/evergreen-renames.json'), [
    rename,
    { from: rename.to, to: 'FixtureLaterSuccessor' },
  ]);
  liveDefinitions(root, ['FixtureLaterSuccessor']);
  const calls = [];
  const candidate = {
    version: '1.2.3',
    type: 'msi',
    architecture: 'x64',
    uri: 'https://example.test/setup.msi',
    sha256: 'a'.repeat(64),
  };
  const c = new Catalogue(
    root,
    dataDir,
    async (_root, action, payload) => {
      calls.push({ action, payload });
      return action === 'Variants'
        ? { items: [candidate] }
        : { ...candidate, candidates: [candidate] };
    },
    { now },
  );
  for (const stored of [rename.from, rename.to, 'FixtureLaterSuccessor']) {
    const entry = c.get('evergreen', stored);
    assert.equal(entry.id, rename.from);
    assert.equal(entry.upstreamId, 'FixtureLaterSuccessor');
    assert.equal(c.upstreamId(stored), 'FixtureLaterSuccessor');
    // A profile browsed under any of the ids is proposed under the identity and its reviewed rules.
    const { draft } = await c.variants('evergreen', stored, 'x64');
    assert.equal(draft.evergreenName, rename.from);
    assert.equal(draft.signerPattern, overrides['evergreen:' + rename.from].recipe.signerPattern);
    // A stored profile keeps its own id; only the request to upstream is translated.
    calls.length = 0;
    const recipe = { ...draft, evergreenName: stored };
    const release = await c.discover(recipe);
    assert.equal(calls[0].payload.recipe.evergreenName, 'FixtureLaterSuccessor');
    assert.equal(release.evergreenName, stored);
    assert.equal(recipe.evergreenName, stored);
  }
  assert.throws(() => c.get('evergreen', 'FixtureUnknown'), /not present/);
});

test('an invalid rename file fails catalogue loading instead of falling back to a snapshot', () => {
  const { root, dataDir, rename } = evergreenFixture();
  const file = join(root, 'catalog/evergreen-renames.json');
  for (const entries of [[rename, rename], [{ ...rename, to: rename.from }]]) {
    writeJson(file, entries);
    assert.throws(() => new Catalogue(root, dataDir, undefined, { now }), /Evergreen rename/i);
  }
  writeFileSync(file, '{invalid\n');
  assert.throws(() => new Catalogue(root, dataDir, undefined, { now }), SyntaxError);
});

test('a reload reads runtime manifests again when a file changes or is replaced', () => {
  const { root, dataDir } = evergreenFixture();
  liveDefinitions(root, ['FixtureReloadedProduct']);
  const file = join(root, 'runtime/EvergreenApps/Manifests/FixtureReloadedProduct.json'),
    manifest = (Name, Publisher) => ({ Name, Source: 'https://example.test/product', Publisher }),
    // Manifests of this age are kept between loads; only then can a stale value be served.
    settled = new Date('2026-01-01T00:00:00Z'),
    c = new Catalogue(root, dataDir, async () => ({ items: [] }), { now }),
    seen = () => {
      c.load();
      const entry = c.get('evergreen', 'FixtureReloadedProduct');
      return [entry.name, entry.manifestPublisher];
    };
  utimesSync(file, settled, settled);
  assert.deepEqual(seen(), ['Live fixture display name', 'Unreviewed fixture publisher']);
  assert.deepEqual(seen(), ['Live fixture display name', 'Unreviewed fixture publisher']);
  // Changed in place: same file, new modification time.
  // File times are wall-clock times, so a file written "just now" needs the real clock.
  const fresh = new Date();
  writeJson(file, manifest('First changed name', 'First publisher'));
  utimesSync(file, fresh, fresh);
  assert.deepEqual(seen(), ['First changed name', 'First publisher']);
  // Changed in place again with the same size and the same time: a fresh file is never kept.
  const first = statSync(file);
  writeJson(file, manifest('Other changed name', 'Other publisher'));
  utimesSync(file, fresh, fresh);
  assert.equal(statSync(file).size, first.size);
  assert.equal(statSync(file).mtimeMs, first.mtimeMs);
  assert.deepEqual(seen(), ['Other changed name', 'Other publisher']);
  // Replaced by another file of the same size and modification time.
  utimesSync(file, settled, settled);
  assert.deepEqual(seen(), ['Other changed name', 'Other publisher']);
  const before = statSync(file);
  writeJson(file + '.new', manifest('Third changed name', 'Third publisher'));
  utimesSync(file + '.new', settled, settled);
  rmSync(file);
  renameSync(file + '.new', file);
  assert.equal(statSync(file).size, before.size);
  assert.equal(statSync(file).mtimeMs, before.mtimeMs);
  assert.deepEqual(seen(), ['Third changed name', 'Third publisher']);
});
