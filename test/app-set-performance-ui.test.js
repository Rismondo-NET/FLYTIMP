import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { browserStatement } from './browser-source.js';

const source = readFileSync(new URL('../public/msp-management-ui.js', import.meta.url), 'utf8');
function fixture({ fail = false } = {}) {
  let resolve;
  const gate = new Promise((done) => {
    resolve = done;
  });
  const requests = [],
    nodes = new Map();
  let html = '';
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { isConnected: true, open: true, hidden: false });
    return nodes.get(id);
  };
  const c = {
    applicationSets: [
      { id: 'set', name: 'Baseline', entries: [{ libraryId: 'a', libraryRevision: 1 }] },
    ],
    sharedLibrary: ['a', 'b'].map((id) => ({
      id,
      name: id,
      revision: 2,
      recipe: { profileName: 'Default' },
    })),
    tenantId: 'customer',
    $: node,
    esc: (v) => String(v ?? ''),
    closeModal() {},
    modal: (value) => {
      html = value;
    },
    api: async (path) => {
      requests.push(path);
      await gate;
      if (fail) throw Error('Connection interrupted');
      return [
        { libraryId: 'a', revision: 1, profileName: 'Reviewed' },
        { libraryId: 'a', revision: 2, profileName: 'New' },
        { libraryId: 'b', revision: 2, profileName: 'Default' },
      ];
    },
  };
  const formSource = source.slice(0, source.indexOf('async function managedCampaignPreview')) + ';';
  runInNewContext(browserStatement(formSource, /^async function managedAppSetForm\(/m), c);
  return {
    c,
    requests,
    node,
    resolve,
    get html() {
      return html;
    },
  };
}

test('Edit set opens immediately, makes one metadata request and retains its pinned revision', async () => {
  const f = fixture();
  const pending = f.c.managedAppSetForm('set');
  assert.match(f.html, /role="status"/);
  assert.deepEqual(f.requests, ['/library/revision-options']);
  f.resolve();
  await pending;
  assert.match(f.html, /value="1" selected>Revision 1 — Reviewed/);
  assert.match(f.html, /value="2" >Revision 2 — New/);
  assert.ok(f.node('#managed-set').onsubmit);
});

test('a dismissed Edit set request cannot reopen the dialog', async () => {
  const f = fixture();
  const pending = f.c.managedAppSetForm('set');
  f.node('#managed-set-loading').isConnected = false;
  f.resolve();
  await pending;
  assert.doesNotMatch(f.html, /id="managed-set"/);
});

test('Edit set shows a failed request with a retry and drops old-customer responses', async () => {
  const failed = fixture({ fail: true });
  const pending = failed.c.managedAppSetForm('set');
  failed.resolve();
  await pending;
  assert.match(failed.html, /role="alert"[^>]*>Connection interrupted/);
  assert.ok(failed.node('#managed-set-retry').onclick);
  const switched = fixture();
  const old = switched.c.managedAppSetForm('set');
  switched.c.tenantId = 'different';
  switched.resolve();
  await old;
  assert.doesNotMatch(switched.html, /id="managed-set"/);
});
