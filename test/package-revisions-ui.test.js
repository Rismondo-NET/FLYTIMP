import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('R5 refresh progress explains a publication waiting before queueing', () => {
  let html;
  const c = vm.createContext({
    tenantId: 'lab',
    esc: String,
    currentUser: { role: 'operator' },
    $: () => ({}),
    closeModal() {},
    document: { querySelectorAll: () => [] },
    modalCheckpoint: () => () => true,
    modal: (value) => {
      html = value;
    },
  });
  vm.runInContext(consoleFormatSource + readFileSync('public/package-revisions-ui.js', 'utf8'), c);
  c.showContentRefreshProgress({
    application: 'Application',
    version: '1',
    status: 'running',
    publications: [{ kind: 'Installation', appId: 'app', status: 'waiting' }],
  });
  assert.match(html, /Waiting to queue this publication/);
  assert.doesNotMatch(html, / · waiting</);
});

test('bulk content refresh announces queued items separately from failures', async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { isConnected: true });
    return nodes.get(id);
  };
  const renders = [];
  const c = vm.createContext({
    tenantId: 'lab',
    esc: String,
    $: node,
    crypto: { randomUUID: () => 'request' },
    modalCheckpoint: () => () => true,
    modal: (html) => renders.push(html),
    closeModal() {},
    refresh: async () => {},
    document: {
      querySelectorAll: () => [{ checked: true, dataset: { contentRefreshBuild: 'build' } }],
    },
    api: async (path) =>
      path.endsWith('/bulk-preview')
        ? {
            results: [
              {
                buildId: 'build',
                preview: {
                  application: 'Application',
                  version: '1',
                  publications: [{ publicationId: 'pub', reasons: [] }],
                },
              },
            ],
          }
        : {
            results: [
              { operation: { application: 'Application', publications: ['pub'] } },
              { error: 'Another application could not queue.' },
            ],
          },
  });
  vm.runInContext(consoleFormatSource + readFileSync('public/package-revisions-ui.js', 'utf8'), c);
  await c.reviewBulkContentRefresh(['build']);
  await node('#content-bulk-submit').onclick();
  assert.match(renders[0], /Custom requirement rules are kept/);
  assert.match(renders[0], /current Intune installer settings are kept/);
  assert.match(renders[0], /available uninstall is disabled for update-only apps/);
  assert.match(renders[0], /id="content-bulk-status" role="status"/);
  assert.match(node('#content-bulk-status').textContent, /Application: 1 publication queued/);
  assert.equal(node('#content-bulk-error').textContent, 'Another application could not queue.');
});

test('M8 application status excludes inactive unknown rows just like the Content tab', () => {
  const rows = [
    {
      recipeId: 'r',
      state: 'unknown',
      delivering: false,
      reasons: [],
      unknown: [],
      application: 'Fixture',
      kind: 'Install',
      changed: 'Unknown',
      since: '2026-10-10T12:00:00Z',
    },
  ];
  const c = vm.createContext({
    state: {
      contentRefresh: {
        rows,
        coverage: [{ recipeId: 'r', publications: 1, assessed: 1, awaitingAssessment: 0 }],
      },
    },
    currentUser: { role: 'reader' },
    esc: (s) => String(s ?? ''),
    applicationHref: () => '#application/r',
    date: (s) => s,
  });
  vm.runInContext(consoleFormatSource + readFileSync('public/update-health-ui.js', 'utf8'), c);
  assert.match(c.contentRefreshMarkup('r'), /0 publications across 0 applications behind<\/p>/);
  assert.doesNotMatch(c.applicationContentStatus('r'), /comparison is unknown/);
  assert.match(c.applicationContentStatus('r'), /No stale delivering publications/);
  rows[0].delivering = true;
  assert.match(
    c.applicationContentStatus('r'),
    /1 published version has content that could not be compared with the current catalogue/,
  );
});

test('F9 single-review defaults leave non-delivering rows unchecked and select delivering stale rows', () => {
  const c = vm.createContext({ esc: (s) => String(s ?? '') });
  vm.runInContext(consoleFormatSource + readFileSync('public/package-revisions-ui.js', 'utf8'), c);
  const html = c.contentRefreshReviewMarkup({
    publications: [
      {
        publicationId: 'inactive',
        kind: 'Install',
        appId: 'old',
        reasons: ['detection'],
        assignments: 0,
        delivering: false,
        changed: 'Detection changed',
      },
      {
        publicationId: 'active',
        kind: 'Install',
        appId: 'head',
        reasons: ['detection'],
        assignments: 1,
        delivering: true,
        changed: 'Detection changed',
      },
    ],
  });
  assert.match(html, /data-refresh-publication="inactive"\s*>/);
  assert.doesNotMatch(html, /data-refresh-publication="inactive"[^>]*checked/);
  assert.match(html, /data-refresh-publication="active"[^>]*checked/);
  assert.match(html, /Not delivered to devices; no refresh needed/);
});
