import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { consoleBadgeSource } from './browser-source.js';
const source = readFileSync(new URL('../public/package-list-ui.js', import.meta.url), 'utf8');
const esc = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;');
function setup() {
  const context = {
    Intl,
    tenantId: 'one',
    page: 'builds',
    state: {
      tenant: { directoryId: 'directory' },
      recipe: [{ id: 'r', name: 'Example <app>', publisher: 'Vendor', profileName: 'Pilot' }],
      build: [],
      publication: [],
    },
    esc,
    icon: () => '',
    date: (v) => v,
    currentUser: { role: 'operator' },
    showRemovedPackages: false,
    button: (label, action, id, className = 'small') =>
      `<button class="${esc(className)}" data-action="${esc(action)}" data-id="${esc(id)}">${esc(label)}</button>`,
    publicationActions: () => '<button>Install summary</button>',
  };
  runInNewContext(consoleBadgeSource + '\n' + source, context);
  runInNewContext(
    readFileSync(new URL('../public/app-library-ui.js', import.meta.url), 'utf8'),
    context,
  );
  runInNewContext(
    readFileSync(new URL('../public/intune-bulk-ui.js', import.meta.url), 'utf8'),
    context,
  );
  return context;
}
const view = (extra) => ({
  query: '',
  filter: 'all',
  status: 'all',
  sort: 'created',
  direction: 'desc',
  page: 1,
  size: 10,
  ...extra,
});
function rows(c) {
  return [
    { id: 'a', recipeId: 'r', version: '9.8', createdAt: '2026-09-01', updatesOnly: true },
    { id: 'b', recipeId: 'r', version: '10.2', createdAt: '2026-09-02', updatesOnly: false },
    { id: 'c', recipeId: 'r', version: '10.11', updatesOnly: true, configurationStatus: 'failed' },
    { id: 'd', recipeId: 'r', version: '10.1', deletedAt: '2026-09-03' },
  ].map((r) => c.packageListRecord(r, 'publication'));
}
test('search terms combine with purpose and status; IDs and profiles are searchable', () => {
  const c = setup(),
    data = rows(c);
  assert.deepEqual(
    Array.from(
      c.selectPackageRows(data, view({ query: 'pilot 10', filter: 'update', status: 'attention' }))
        .visible,
      (r) => r.id,
    ),
    ['c'],
  );
  assert.equal(c.selectPackageRows(data, view({ query: 'missing' })).matched.length, 0);
  assert.equal(c.selectPackageRows(data, view({ query: 'Vendor' })).matched.length, 4);
});
test('versions sort numerically and missing dates remain last in either direction', () => {
  const c = setup(),
    data = rows(c);
  assert.deepEqual(
    Array.from(
      c.selectPackageRows(data, view({ sort: 'version', direction: 'asc' })).visible,
      (r) => r.version,
    ),
    ['9.8', '10.1', '10.2', '10.11'],
  );
  for (const direction of ['asc', 'desc'])
    assert.ok(
      c
        .selectPackageRows(data, view({ direction }))
        .visible.slice(-2)
        .every((r) => r.created === null),
    );
});
test('pagination clamps after filtering and preserves all matching records', () => {
  const c = setup(),
    data = rows(c);
  let result = c.selectPackageRows(data, view({ page: 8, size: 2 }));
  assert.equal(result.page, 2);
  assert.equal(result.visible.length, 2);
  result = c.selectPackageRows(data, view({ page: 8, size: 2, status: 'attention' }));
  assert.equal(result.page, 1);
  assert.equal(result.visible[0].id, 'c');
});
test('customer and directory isolate filters while tabs preserve their own state', () => {
  const c = setup(),
    first = c.packageListView('publication');
  first.query = 'Firefox';
  assert.equal(c.packageListView('publication'), first);
  assert.equal(c.packageListView('build').query, '');
  c.tenantId = 'two';
  assert.equal(c.packageListView('publication').query, '');
  c.tenantId = 'one';
  c.state.tenant.directoryId = 'changed';
  assert.equal(c.packageListView('publication').query, '');
});
test('history and pending configuration retain distinct truthful states', () => {
  const c = setup();
  assert.equal(
    c.packageListRecord(
      { id: 'x', deletedAt: 'today', configurationStatus: 'failed' },
      'publication',
    ).status,
    'removed',
  );
  assert.equal(
    c.packageListRecord({ id: 'x', configurationStatus: 'pending' }, 'publication').status,
    'attention',
  );
  assert.equal(c.packageListRecord({ id: 'x' }, 'publication').status, 'published');
  assert.equal(
    c.packageListRecord({ id: 'x', artifactsDeletedAt: 'today' }, 'build').status,
    'removed',
  );
});
test('markup escapes metadata, keeps action IDs and exposes sortable table semantics', () => {
  const c = setup(),
    html = c.packageListMarkup('publication', [
      { id: 'a', recipeId: 'r', appId: 'id"><script>', version: '10' },
    ]);
  assert.ok(html.includes('Example &lt;app>'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('data-package-reference="a"'));
  assert.ok(html.includes('aria-sort="none"'));
  assert.ok(html.includes('Not recorded'));
  assert.ok(html.includes('Install summary'));
});
test('removed profiles use captured build identity', () => {
  const c = setup();
  c.state.build = [
    { id: 'old', recipe: { name: 'Historical application', profileName: 'Legacy' } },
  ];
  assert.equal(
    c.packageListRecord({ id: 'x', recipeId: 'missing', buildId: 'old' }, 'publication')
      .application,
    'Historical application',
  );
});

test('built rows offer Publish only when the package has no active publication', () => {
  const c = setup();
  const build = { id: 'build', recipeId: 'r', release: { version: '1.0' } };
  c.state.build = [build];
  c.state.publication = [{ buildId: build.id, appId: 'app' }];
  const published = c.packageListMarkup('build', [build]);
  assert.doesNotMatch(published, /data-action="publish"/);
  assert.match(published, /data-action="build-detail"/);
  assert.match(published, /data-action="readiness"/);
  c.state.publication[0].deletedAt = '2026-10-02T12:00:00.000Z';
  assert.match(c.packageListMarkup('build', [build]), /data-action="publish"/);
  assert.match(c.packageListMarkup('build', [build]), /builds\/build\/download"/);
  c.currentUser.role = 'viewer';
  assert.doesNotMatch(c.packageListMarkup('build', [build]), /data-action="publish"|\/download"/);
});

test('removed package files take precedence over a previous upload job', () => {
  const c = setup();
  const build = { id: 'build', recipeId: 'r', artifactsDeletedAt: '2026-10-02T12:00:00Z' };
  c.packageUploadJob = () => ({ id: 'upload' });
  c.jobUploadState = () => ({ action: 'Retry upload' });
  const markup = c.packageBuildRowActions(build, 'Example');
  assert.match(markup, /data-action="build"[^>]*>Build again/);
  assert.doesNotMatch(markup, /upload-recovery/);
});

test('built package signature badges normalize classes and keep publisher check labels', () => {
  const c = setup();
  const checks = [
    ['NotSigned', 'Not signed'],
    ['Valid', 'Signed'],
    ['HashMismatch', 'Signature doesn’t match'],
    ['NotTrusted', 'Not trusted'],
    ['UnknownError', 'Couldn’t check'],
  ];
  const records = checks.map(([signature]) => ({ id: signature, recipeId: 'r', signature }));
  const html = c.packageListMarkup('build', records);
  for (const [signature, label] of checks)
    assert.ok(
      html.includes('<span class="badge ' + signature.toLowerCase() + '">' + label + '</span>'),
    );
});
