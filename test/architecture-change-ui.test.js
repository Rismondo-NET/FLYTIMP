import test from 'node:test';
import assert from 'node:assert/strict';
import { detectionRefreshAssessment } from '../server/content-refresh-policy.js';
import vm from 'node:vm';
import { browserSource, consoleBadgeSource, consoleFormatSource } from './browser-source.js';

/** Publications as the page knows them, each with a package of its architecture. */
const pageState = (publications, extra = {}) => ({
  tenant: { id: 'customer', name: 'Customer', directoryId: 'directory' },
  recipe: [{ id: 'app', name: 'Example app', architecture: 'x64' }],
  publication: publications.map(({ architecture: _architecture, ...pub }) => pub),
  build: [
    { id: 'package', recipeId: 'app', recipe: { architecture: 'x64' } },
    ...publications.map(({ id, architecture }) => ({
      id: 'build-' + id,
      recipeId: 'app',
      recipe: { architecture },
    })),
  ],
  ...extra,
});
const publication = (id, architecture, fields = {}) => ({
  id,
  recipeId: 'app',
  buildId: 'build-' + id,
  appId: 'app-' + id,
  directoryId: 'directory',
  architecture,
  version: '3.0',
  updatesOnly: true,
  createdAt: '2026-12-01T10:00:00Z',
  ...fields,
});
function page(source, state, extra = {}) {
  const context = vm.createContext({
    tenantId: 'customer',
    currentUser: { role: 'operator' },
    esc: (value) => String(value ?? ''),
    date: String,
    applicationHref: (id) => '#application/' + id,
    crypto: { randomUUID: () => 'request' },
    document: { querySelectorAll: () => [] },
    state,
    ...extra,
  });
  vm.runInContext(consoleBadgeSource + '\n' + consoleFormatSource + browserSource(source), context);
  return context;
}

test('assignment sources show what tells them apart, and never read the same', () => {
  const labels = (...publications) => [
    ...page('application-page-ui.js', pageState(publications))
      .policySourceLabels(
        publications.map(({ id, version, updatesOnly, createdAt }) => ({
          publicationId: id,
          version,
          updatesOnly,
          createdAt,
        })),
        'one',
      )
      .values(),
  ];
  const one = publication('one', 'x86');
  assert.deepEqual(labels(one, publication('two', 'x64')), [
    '3.0 · Update only · x86 · current source',
    '3.0 · Update only · x64',
  ]);
  assert.deepEqual(
    labels(one, publication('two', 'x86', { version: '3.1' })),
    ['3.0 · Update only · current source', '3.1 · Update only'],
    'one architecture is not named',
  );
  const [first, second, other] = labels(
    publication('one', 'x64'),
    publication('two', 'x64', { createdAt: '2026-12-01T10:00:01Z' }),
    publication('three', 'x86'),
  );
  const local = (at) =>
    new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  assert.equal(
    first,
    `3.0 · Update only · x64 · uploaded ${local('2026-12-01T10:00:00Z')} · current source`,
  );
  assert.equal(second, `3.0 · Update only · x64 · uploaded ${local('2026-12-01T10:00:01Z')}`);
  assert.equal(other, '3.0 · Update only · x86', 'only entries that read the same need a time');
  const same = labels(one, publication('two', 'x86'), publication('three', 'x86'));
  assert.match(same[0], /uploaded .* · copy 1 · current source$/);
  assert.match(same[1], /uploaded .* · copy 2$/);
  assert.match(same[2], /uploaded .* · copy 3$/);
  assert.deepEqual(
    labels(
      publication('one', 'x86', { createdAt: undefined }),
      publication('two', 'x86', { createdAt: undefined }),
    ),
    ['3.0 · Update only · copy 1 · current source', '3.0 · Update only · copy 2'],
  );
  assert.deepEqual(
    labels(one, publication('two', undefined)),
    ['3.0 · Update only · x86 · current source', '3.0 · Update only'],
    'an unknown architecture is a difference',
  );
});

const reviewRow = (publicationId) => ({
  publicationId,
  kind: 'Install',
  appId: 'app-' + publicationId,
  reasons: ['detection'],
  assignments: 1,
  changed: 'Detection changed',
  delivering: true,
});
async function refreshDialog(rows, publications) {
  const nodes = new Map(),
    calls = [],
    location = { hash: '' };
  let html = '';
  const context = page('package-revisions-ui.js', pageState(publications), {
    $: (id) => {
      if (!html.includes(`id="${id.slice(1)}"`)) return null;
      if (!nodes.has(id)) nodes.set(id, { isConnected: true });
      return nodes.get(id);
    },
    modalCheckpoint: () => () => true,
    modal: (markup) => (html = markup),
    closeModal: () => calls.push('closed'),
    perform: (work) => work(),
    location,
    showPublishForm: (id) => calls.push('publish ' + id),
    api: async () => ({
      application: 'Example app',
      version: '3.0',
      recipeId: 'app',
      publications: rows,
    }),
  });
  await context.reviewContentRefresh('package');
  return { html, nodes, calls, location };
}
const needsOwnApp =
  'This Intune app is x86 and the package is x64. The x64 package needs its own Intune app, through Deploy to Intune.';

const refused = (id) => ({ ...reviewRow(id), needsOwnApp: true, error: needsOwnApp });

test('a refresh lists an app that needs its own Intune app, but it cannot be selected', async () => {
  const { html } = await refreshDialog(
    [reviewRow('new'), refused('old'), { ...reviewRow('later'), error: 'Another reason' }],
    [],
  );
  assert.match(html, /data-refresh-publication="new" checked>/);
  assert.match(html, /data-refresh-publication="old" disabled>/);
  assert.match(html, /data-refresh-publication="later" checked>/);
  assert.equal(html.split(needsOwnApp).length, 2);
  assert.match(html, /Refresh selected publications/);
});

test('when every app needs its own Intune app, the chosen package can be published separately', async () => {
  const context = needsOwnApp.replace(/^.*?\. /, 'The installation contexts differ. ');
  const { html, nodes, calls, location } = await refreshDialog(
    [refused('old'), refused('older'), { ...refused('user'), error: context }],
    // What the page knows about the apps does not matter; the server decided.
    [publication('old', 'x64')],
  );
  assert.equal(html.split(needsOwnApp).length, 2, 'the same reason is said once');
  assert.ok(html.includes(context));
  assert.doesNotMatch(html, /Refresh selected publications|data-refresh-publication/);
  nodes.get('#revision-separate').onclick();
  assert.deepEqual(
    calls.splice(0),
    ['publish package'],
    'the chosen package, not the newest release',
  );
  nodes.get('#revision-application').onclick();
  assert.deepEqual(calls, ['closed']);
  assert.equal(location.hash, '#application/app');
});

test('published content offers no rebuild for an app that keeps its former architecture', () => {
  const row = (id) => ({
    publicationId: id,
    recipeId: 'app',
    application: 'Example app',
    version: '3.0',
    kind: 'update',
    state: 'behind',
    delivering: true,
    reasons: ['detection'],
    unknown: [],
    changed: 'Detection changed',
  });
  const view = (...ids) =>
    page(
      'update-health-ui.js',
      pageState([publication('old', 'x86'), publication('new', 'x64')], {
        contentRefresh: {
          mode: 'approve-first',
          rows: ids.map(row),
          policy: [{ recipeId: 'app', version: '3.0', status: 'review' }],
          coverage: [
            {
              recipeId: 'app',
              publications: ids.length,
              assessed: ids.length,
              awaitingAssessment: 0,
            },
          ],
        },
      }),
    );
  const note = 'This app is x86. The profile now builds x64, which needs its own Intune app.';
  const button = /data-content-refresh-rebuild="app"/g;

  let c = view('old');
  assert.ok(c.contentRefreshMarkup().includes(`<small>${note}</small>`));
  assert.doesNotMatch(c.contentRefreshMarkup(), button);
  assert.match(c.contentRefreshMarkup(), /1 publication across 1 application behind/);
  assert.doesNotMatch(c.contentRefreshMarkup(), /Review and approve/);
  assert.ok(c.applicationContentStatus('app').includes('installation detection changed. ' + note));
  assert.doesNotMatch(c.applicationContentStatus('app'), /Rebuild/);

  c = view('old', 'new');
  assert.equal(c.contentRefreshMarkup().match(button).length, 1, 'the x64 app keeps its button');
  assert.match(c.contentRefreshMarkup(), /2 publications across 1 application behind/);
  assert.equal(c.applicationContentStatus('app').match(button).length, 1);

  c = view('new');
  assert.match(c.contentRefreshMarkup(), /Review and approve/);
  assert.doesNotMatch(c.contentRefreshMarkup() + c.applicationContentStatus('app'), /own Intune/);
});

test('a warning about content of another architecture leads to the application page', () => {
  const issue = {
    id: 'issue',
    publicationId: 'old',
    recipeId: 'app',
    application: 'Example app',
    status: 'open',
    class: 'detection',
    codes: [],
    samples: [],
    classification: { title: 'Detection', sources: [] },
    contentRefresh: { publicationId: 'old', recipeId: 'app', version: '3.0', kind: 'update' },
  };
  const drawer = (role, publicationId, fields = {}) =>
    page('update-health-ui.js', pageState([publication('old', 'x86'), publication('new', 'x64')]), {
      currentUser: { role },
    }).updateHealthDrawerMarkup({
      ...issue,
      contentRefresh: { ...issue.contentRefresh, publicationId },
      ...fields,
    });
  for (const role of ['operator', 'viewer']) {
    const html = drawer(role, 'old');
    assert.match(
      html,
      /detection of this app predates .* That app is x86\. The profile now builds x64/,
    );
    assert.match(html, /id="uh-open-application"/);
    assert.doesNotMatch(html, /expected to fix this|data-content-refresh-|uh-edit-profile/);
  }
  assert.doesNotMatch(drawer('operator', 'old', { status: 'resolved' }), /uh-open-application/);
  const sibling = drawer('viewer', 'old', { publicationId: 'new' });
  assert.match(
    sibling,
    /detection of another app of this version \(update\) predates .* That app is/,
  );
  assert.doesNotMatch(sibling, /[Tt]his app/);
  assert.match(drawer('operator', 'new'), /expected to fix this/);
  assert.doesNotMatch(drawer('operator', 'new'), /uh-open-application/);
});

test('a failing app keeps its own stale assessment, whatever the order of the apps', () => {
  const row = (publicationId, version = '3.0') => ({
    publicationId,
    recipeId: 'app',
    version,
    state: 'behind',
    reasons: ['detection'],
  });
  const assess = (...rows) =>
    detectionRefreshAssessment(
      { get: () => ({ version: '3.0' }) },
      { rows: () => rows },
      { id: 'lab' },
      { class: 'detection', publicationId: 'x64', recipeId: 'app' },
    )?.publicationId;
  assert.equal(assess(row('x86'), row('x64')), 'x64');
  assert.equal(assess(row('x64'), row('x86')), 'x64');
  assert.equal(assess(row('other', '2.0'), row('x86')), 'x86', 'another app of the version');
  assert.equal(assess(row('x86'), { ...row('x64'), state: 'current' }), 'x86');
  assert.equal(assess(row('other', '2.0')), undefined);
});
