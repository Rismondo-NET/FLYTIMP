import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('rebuilt-package review preselects both publication kinds and submits their shared operation', async () => {
  const source = consoleFormatSource + readFileSync('public/package-revisions-ui.js', 'utf8');
  const nodes = new Map(),
    requests = [],
    markup = [];
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(id, { isConnected: true, disabled: false, onclick: null, textContent: '' });
    return nodes.get(id);
  };
  const publications = [
    {
      publicationId: 'install',
      appId: 'app-install',
      kind: 'Install',
      revision: 'a'.repeat(64),
      reasons: ['detection'],
      changed: 'Detection changed.',
      assignments: 2,
      error: null,
    },
    {
      publicationId: 'update',
      appId: 'app-update',
      kind: 'Update-only',
      revision: 'b'.repeat(64),
      reasons: ['requirement'],
      changed: 'Eligibility changed.',
      assignments: 3,
      error: null,
    },
  ];
  const boxes = publications.map((row) => ({
    checked: true,
    dataset: { refreshPublication: row.publicationId },
    addEventListener: () => {},
  }));
  const preview = {
    application: JSON.parse(readFileSync('catalog/registered-products.json', 'utf8'))[0].name,
    version: '5.7',
    fingerprint: 'f'.repeat(64),
    publications,
  };
  const context = vm.createContext({
    tenantId: 'customer',
    state: {},
    currentUser: { role: 'operator' },
    crypto: { randomUUID: () => 'request' },
    esc: (v) => String(v),
    $: node,
    modalCheckpoint: () => () => true,
    modal: (html) => markup.push(html),
    closeModal: () => {},
    refresh: async () => {},
    document: { querySelectorAll: () => boxes },
    captured: null,
    api: async (path, method, body) => {
      requests.push({ path, method, body });
      return method === 'POST' ? { id: 'operation' } : preview;
    },
  });
  vm.runInContext(
    source + '\nshowContentRefreshProgress = (operation) => { captured = operation; };',
    context,
  );
  await vm.runInContext('reviewContentRefresh("build")', context);
  assert.match(markup[0], /Delivering stale same-version publications are selected by default/);
  assert.equal((markup[0].match(/checked/g) || []).length, 2);
  assert.match(markup[0], /Install/);
  assert.match(markup[0], /Update-only/);
  await node('#content-refresh-submit').onclick();
  assert.equal(requests[1].body.fingerprint, preview.fingerprint);
  assert.deepEqual(Array.from(requests[1].body.publicationIds), ['install', 'update']);
  assert.equal(context.captured.id, 'operation');
});

test('published content visibility escapes catalogue and publication text and counts unknown separately', () => {
  const source = consoleFormatSource + readFileSync('public/update-health-ui.js', 'utf8');
  const esc = (v) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const context = {
    currentUser: { role: 'viewer' },
    state: {
      contentRefresh: {
        rows: [
          {
            recipeId: 'r',
            application: '<script>fixture</script>',
            version: '5.7',
            kind: 'Update-only',
            state: 'behind',
            reasons: ['detection'],
            changed: '<img src=x onerror=alert(1)>',
            unknown: [],
            since: '2026-10-02T12:00:00Z',
          },
          {
            recipeId: 'r',
            application: 'Missing build',
            version: '5.7',
            kind: 'Install',
            state: 'unknown',
            reasons: [],
            changed: 'Evidence unavailable',
            unknown: ['payload'],
            since: '2026-10-02T12:00:00Z',
          },
        ],
      },
    },
    esc,
    applicationHref: (id) => '#application/' + encodeURIComponent(id),
    date: (at) => at,
  };
  const result = vm.runInNewContext(
    source + '\n({list:contentRefreshMarkup(), line:applicationContentStatus("r")})',
    context,
  );
  assert.match(result.list, /1 publication across 1 application behind · 1 unknown/);
  assert.match(result.list, /&lt;script&gt;/);
  assert.match(result.list, /&lt;img/);
  assert.ok(!result.list.includes('<script>'));
  assert.ok(!result.list.includes('<img'));
  assert.match(result.line, /packaged with earlier rules: installation detection changed/);
  assert.match(result.line, /Rebuild to deliver the current package/);
  const rebuilt = structuredClone(context.state);
  rebuilt.contentRefresh.rows[0].expectedBuildId = 'rebuilt';
  const reviewed = vm.runInNewContext(source + '\napplicationContentStatus("r")', {
    ...context,
    state: rebuilt,
  });
  assert.match(reviewed, /Review the refresh to deliver the current package/);
});

test('the application overview lists only unfinished content refreshes; Update health dates finished ones', () => {
  const source = consoleFormatSource + readFileSync('public/update-health-ui.js', 'utf8');
  const operation = (id, status, finishedAt) => ({
    id,
    recipeId: 'r',
    application: 'App',
    version: '2.5',
    status,
    ...(finishedAt ? { finishedAt } : {}),
    publications: [{ status: 'succeeded' }],
  });
  const context = {
    state: {
      contentRefreshOperations: [
        operation('done', 'completed', '2026-11-30T10:00:00Z'),
        operation('stopped', 'cancelled', '2026-11-30T11:00:00Z'),
        operation('decide', 'partial'),
        operation('busy', 'running'),
      ],
    },
    esc: (v) => String(v ?? ''),
    workspaceRelativeTime: (at) => 'at ' + at,
  };
  const result = vm.runInNewContext(
    source +
      '\n({compact:contentRefreshOperationsMarkup("r", true), full:contentRefreshOperationsMarkup("r")})',
    context,
  );
  assert.doesNotMatch(result.compact, /"done"|"stopped"/);
  assert.match(result.compact, /"decide"/);
  assert.match(result.compact, /"busy"/);
  assert.match(result.full, /"done"/);
  assert.match(result.full, /at 2026-11-30T10:00:00Z/);
});
