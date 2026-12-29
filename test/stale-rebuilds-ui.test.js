import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserSource, consoleFormatSource } from './browser-source.js';

const row = (id, rebuild, extra = {}) => ({
  recipeId: id,
  application: 'Application ' + id,
  version: '1.0',
  publicationId: 'publication-' + id,
  kind: 'Install',
  state: 'behind',
  reasons: ['detection'],
  changed: 'Detection changed.',
  unknown: [],
  since: '2026-12-01T12:00:00Z',
  delivering: true,
  expectedBuildId: rebuild === 'ready' ? 'build-' + id : null,
  rebuild,
  ...extra,
});
function page(
  rows,
  {
    role = 'admin',
    mode = 'approve-first',
    results = [],
    boxes = [],
    answer = undefined,
    current = false,
    former = [],
  } = {},
) {
  const requests = [],
    dialogs = [];
  const nodes = new Map();
  const context = vm.createContext({
    tenantId: 'customer',
    currentUser: { role },
    state: {
      tenant: { directoryId: 'directory' },
      recipe: rows.map(({ recipeId: id }) => ({ id, architecture: 'x64' })),
      publication: rows.map(({ publicationId: id, recipeId: buildId }) => ({ id, buildId })),
      build: rows.map(({ recipeId: id }) => ({
        id,
        recipe: { architecture: former.includes(id) ? 'x86' : 'x64' },
      })),
      contentRefresh: {
        rows,
        mode,
        coverage: rows.map(({ recipeId }) => ({
          recipeId,
          publications: 1,
          assessed: 1,
          awaitingAssessment: 0,
        })),
      },
    },
    location: { hash: '#overview' },
    crypto: { randomUUID: () => 'request' },
    esc: (value) =>
      String(value ?? '')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    applicationHref: (id) => '#application/' + id,
    date: (at) => at,
    replacementNotice: () => '',
    failureText: (text) => text,
    document: { querySelectorAll: () => boxes },
    $: (id) => {
      if (!nodes.has(id)) nodes.set(id, { isConnected: true, open: true });
      return nodes.get(id);
    },
    modalCheckpoint: () => () => true,
    modal: (html) => dialogs.push(html),
    closeModal() {},
    api: async (path, method = 'GET', body) => {
      requests.push({ path, method, body });
      if (path.endsWith('/content-refresh')) return context.state.contentRefresh;
      if (path.includes('/rebuild-preview'))
        return { revision: 'r', changed: ['Detection'], current };
      return answer || { results };
    },
  });
  vm.runInContext(
    consoleFormatSource +
      browserSource('update-health-ui.js') +
      browserSource('package-revisions-ui.js'),
    context,
  );
  return {
    requests,
    dialogs,
    submit: () => nodes.get('#content-bulk-submit'),
    submitOne: () => nodes.get('#content-refresh-submit'),
    reviewOne: (id) => vm.runInContext(`reviewContentRefresh(${JSON.stringify(id)})`, context),
    html: () => vm.runInContext('contentRefreshMarkup()', context),
    open: (dialog) =>
      vm.runInContext(`openContentRefreshDialog(${JSON.stringify(dialog)})`, context),
  };
}

test('each row says what happens to its package and offers one action', () => {
  const html = page([
    row('a', 'scheduled'),
    row('b', 'scheduled', { rebuildJobId: 'job-b' }),
    row('c', 'ready'),
    row('d', 'manual', { rebuildJobId: 'job-d' }),
    row('e', 'manual'),
    row('f', 'ready'),
  ]).html();
  const cells = (id) => {
    const text = html.split('#application/' + id + '"')[1].split('</tr>')[0];
    return text.split('<td').slice(-2);
  };
  for (const [id, text, action] of [
    ['a', 'Rebuilds at the next scheduled update check', 'Build package'],
    ['b', 'Being rebuilt', 'Open job'],
    ['c', 'Rebuilt, ready for review', 'Review refresh'],
    ['d', 'The last build failed', 'Build package'],
    ['e', 'Rebuild needed', 'Build package'],
  ]) {
    const [fact, actions] = cells(id);
    assert.ok(fact.includes('>' + text + '<'), id);
    assert.deepEqual(
      [...actions.matchAll(/<button[^>]*>([^<]+)</g)].map((match) => match[1]),
      [action],
      id,
    );
    assert.equal(fact.includes(`data-rebuild-job="job-${id}"`), id === 'd', id);
  }
  assert.match(html, /data-stale-rebuilds=""/);
  assert.match(html, /id="content-refresh-bulk" class="primary">Review and publish</);
  const viewer = page([row('c', 'ready'), row('f', 'ready')], { role: 'viewer' }).html();
  assert.ok(!viewer.includes('content-refresh-bulk'));
  assert.ok(!viewer.includes('Review refresh'));
});

test('nothing is offered for the whole list while the update checks do the work', () => {
  assert.ok(
    !page([row('a', 'scheduled')])
      .html()
      .includes('data-stale-rebuilds'),
  );
});

test('the Overview action opens the review with every ready package', async () => {
  const c = page([row('a', 'ready'), row('b', 'ready'), row('c', 'scheduled')]);
  await c.open('publish-rebuilt');
  const review = c.requests.find((request) => request.method === 'POST');
  assert.match(review.path, /bulk-preview$/);
  assert.deepEqual([...review.body.buildIds], ['build-a', 'build-b']);
  assert.match(c.dialogs.at(-1), /<h2>Publish rebuilt packages<\/h2>/);
});

test('"Queue rebuilds" opens the dialog with the packages that only a person rebuilds', async () => {
  const c = page([row('a', 'manual'), row('b', 'scheduled')]);
  await c.open('stale-rebuilds');
  assert.match(c.dialogs.at(-1), /<h2>Queue stale rebuilds<\/h2>/);
  assert.match(c.dialogs.at(-1), /Application a/);
  assert.ok(!c.dialogs.at(-1).includes('Application b'));
});

test('an app of the former architecture is in no review and does not hold back the others', async () => {
  const rows = [
    row('a', 'ready'),
    row('b', undefined, { expectedBuildId: 'build-b' }),
    row('c', 'manual'),
    row('d', undefined),
  ];
  const c = page(rows, {
    former: ['b', 'd'],
    results: [
      {
        buildId: 'build-a',
        error: null,
        preview: {
          application: 'Application a',
          version: '1.0',
          fingerprint: 'f',
          publications: [
            { publicationId: 'old', kind: 'Install', reasons: [], error: 'x86', needsOwnApp: true },
            { publicationId: 'publication-a', kind: 'Install', reasons: ['detection'] },
          ],
        },
      },
    ],
  });
  await c.open('publish-rebuilt');
  assert.deepEqual([...c.requests.at(-1).body.buildIds], ['build-a']);
  assert.match(c.dialogs.at(-1), /data-content-refresh-build="build-a"[^>]* checked>/);
  await c.open('stale-rebuilds');
  assert.match(c.dialogs.at(-1), /Application c/);
  assert.doesNotMatch(c.dialogs.at(-1), /Application d/);
  // Alone, they offer nothing for the whole list.
  const html = page([rows[1], rows[3], row('e', undefined)], { former: ['b', 'd', 'e'] }).html();
  assert.doesNotMatch(html, /data-stale-rebuilds|content-refresh-bulk/);
  assert.match(html, /This app is x86\. The profile now builds x64/);
});

test('a current package can be queued again only when its files were removed', async () => {
  for (const filesRemoved of [true, false]) {
    const c = page([row('a', 'manual', { filesRemoved })], { current: true });
    await c.open('stale-rebuilds');
    const dialog = c.dialogs.at(-1);
    assert.match(
      dialog,
      filesRemoved ? /name="rebuild"[^>]* checked>/ : /name="rebuild"[^>]* disabled>/,
    );
    assert.equal(dialog.includes('A current rebuilt package already exists.'), !filesRemoved);
  }
});

test('the Overview opens the dialog for people who can act and the page for viewers', async () => {
  const opened = [];
  const context = vm.createContext({
    currentUser: { role: 'admin' },
    location: { hash: '#overview' },
    openContentRefreshDialog: (dialog) => opened.push(dialog),
  });
  vm.runInContext(consoleFormatSource + browserSource('home-ui.js'), context);
  const item = {
    kind: 'contentRefresh',
    action: {
      type: 'page',
      page: 'update-health',
      tab: 'content',
      dialog: 'publish-rebuilt',
      label: 'Review and publish',
    },
  };
  assert.equal(context.attentionActionLabel(item), 'Review and publish');
  await context.runAttentionAction(item);
  assert.equal(context.location.hash, 'update-health/content');
  assert.deepEqual(opened, ['publish-rebuilt']);
  context.currentUser.role = 'viewer';
  assert.equal(context.attentionActionLabel(item), 'Review content');
  await context.runAttentionAction(item);
  assert.equal(opened.length, 1);
});

test('the review offers only what can be published, says why not, and never an empty selection', async () => {
  const review = (id, publications) => ({
    buildId: 'build-' + id,
    error: null,
    preview: {
      application: 'Application ' + id,
      version: '1.0',
      fingerprint: 'f',
      publications: publications.map((extra) => ({
        publicationId: 'publication-' + id,
        kind: 'Install',
        reasons: ['detection'],
        ...extra,
      })),
    },
  });
  const box = { checked: true, dataset: { contentRefreshBuild: 'build-a' }, onchange: null };
  const c = page([row('a', 'ready')], {
    results: [
      review('a', [{}]),
      review('b', [{ error: 'Evidence is missing.' }]),
      review('c', [{ delivering: false }]),
      review('d', [{ error: 'The live version differs.', needsReview: true }]),
      review('e', [{}, { error: 'The live version differs.', needsReview: true }]),
    ],
    boxes: [box],
  });
  await c.open('publish-rebuilt');
  const dialog = c.dialogs.at(-1);
  assert.match(dialog, /data-content-refresh-build="build-a"[^>]* checked>/);
  assert.match(dialog, /data-content-refresh-build="build-b"[^>]* disabled>/);
  assert.match(dialog, /Evidence is missing\./);
  assert.match(dialog, /data-content-refresh-build="build-c"[^>]* disabled>/);
  assert.match(dialog, /No publication that reaches devices uses/);
  // Refused publications alone would start a refresh that changes nothing.
  assert.match(dialog, /data-content-refresh-build="build-d"[^>]* disabled>/);
  assert.match(dialog, /data-content-refresh-build="build-e"[^>]* checked>/);
  assert.equal(c.submit().disabled, false);
  box.checked = false;
  box.onchange();
  assert.equal(c.submit().disabled, true);
});

test('one refused publication alone cannot be submitted in the review of a package', async () => {
  const review = (errors) => ({
    application: 'Application a',
    version: '1.0',
    fingerprint: 'f',
    publications: errors.map((error, index) => ({
      publicationId: 'publication-' + index,
      kind: 'Install',
      appId: 'app-' + index,
      assignments: 1,
      reasons: ['detection'],
      changed: 'Detection changed.',
      error,
      needsReview: !!error,
    })),
  });
  for (const [errors, disabled] of [
    [['The live version differs.'], true],
    [['The live version differs.', null], false],
  ]) {
    const c = page([row('a', 'ready')], {
      answer: review(errors),
      boxes: errors.map((_, index) => ({
        checked: true,
        dataset: { refreshPublication: 'publication-' + index },
        addEventListener() {},
      })),
    });
    await c.reviewOne('build-a');
    assert.equal(c.submitOne().disabled, disabled);
  }
});
