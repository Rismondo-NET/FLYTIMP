import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DOMParser } from '@xmldom/xmldom';
import { describePolicy } from '../server/update-policy.js';
const source =
  readFileSync(new URL('../public/app-library-ui.js', import.meta.url), 'utf8') +
  '\n' +
  readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
  '\n' +
  (consoleBadgeSource +
    '\n' +
    consoleFormatSource +
    readFileSync(new URL('../public/application-page-ui.js', import.meta.url), 'utf8'));
const gate = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const flush = () => new Promise((r) => setImmediate(r));
const parseMarkup = (markup) =>
  new DOMParser().parseFromString(
    markup.replace(/<[^>]+>/g, (tag) =>
      tag.replace(/\s(hidden|checked|disabled)(?=[\s>])/g, ' $1=""'),
    ),
    'text/html',
  );
function fixture() {
  const nodes = new Map(),
    messages = [],
    requests = [],
    html = [],
    view = {
      policy: { mode: 'check' },
      sources: [],
      lines: [],
      rings: { configured: false },
      connected: false,
      intervalHours: 6,
      updatedAt: 'revision',
    };
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        isConnected: true,
        hidden: false,
        disabled: false,
        setAttribute(name, value) {
          this[name] = value;
        },
        querySelectorAll: () => [],
        querySelector: () => ({ open: false, addEventListener() {}, scrollIntoView() {} }),
        scrollIntoView() {},
        addEventListener(name, handler) {
          this[name] = handler;
        },
      });
    return nodes.get(id);
  };
  const context = {
    tenantId: 'customer',
    state: { recipe: [{ id: 'app', name: 'Example app' }] },
    esc: String,
    $: node,
    modal(markup) {
      html.push(markup);
      for (const n of nodes.values()) n.isConnected = false;
      nodes.clear();
      node('#modal').open = true;
      const form = node('#update-policy-form');
      form.elements = {
        mode: { value: 'check' },
        uploadAs: { value: 'follow' },
        allDeployments: { checked: true },
        source: { value: '' },
        behavior: { value: 'preserve' },
        keepTiming: { checked: false },
        retirePrevious: { checked: false },
        supersedePrevious: { checked: false },
      };
    },
    markModalEdited() {
      context.modalDirty = true;
    },
    closeModal() {
      node('#modal').open = false;
    },
    toast: (...args) => messages.push(args),
    api: async (path, method = 'GET', body) => {
      requests.push({ path, method, body });
      return method === 'GET' ? view : context.save();
    },
    save: async () => ({}),
    refresh: async () => {},
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return { context, node, nodes, messages, requests, view, html };
}
test('an open deployment is explained before policy editing and disables saving', async () => {
  const f = fixture();
  f.view.deploymentBlocker = {
    flowId: 'active-companion',
    message:
      'Finish Add update-only companion in Deployment progress before changing the update policy.',
  };
  await f.context.updatePolicyForm('app');
  assert.match(f.html.at(-1), /Finish Add update-only companion in Deployment progress/);
  assert.match(f.html.at(-1), /id="policy-options-body" hidden/);
  assert.equal(f.node('#policy-save').disabled, true);
  await f.node('#update-policy-form').onsubmit({ preventDefault() {} });
  assert.equal(f.requests.filter((request) => request.method === 'PUT').length, 0);
});

test('a workflow opened during policy editing scrolls the refusal into view and disables further saves', async () => {
  const f = fixture();
  f.context.save = async () => {
    throw Object.assign(
      Error('Finish Deploy to Intune in Deployment progress before changing the update policy.'),
      {
        code: 'DEPLOYMENT_IN_PROGRESS',
      },
    );
  };
  await f.context.updatePolicyForm('app');
  const submit = () => f.node('#update-policy-form').onsubmit({ preventDefault() {} }),
    scrolled = [];
  f.node('#policy-error').scrollIntoView = (options) => scrolled.push(options);
  await submit();
  assert.match(
    f.node('#policy-error').textContent,
    /Finish Deploy to Intune in Deployment progress/,
  );
  // The message sits in the scrolling body, so it is brought into view when it appears.
  assert.equal(f.node('#policy-error').hidden, false);
  assert.equal(scrolled.length, 1);
  assert.equal(scrolled[0].block, 'nearest');
  assert.equal(f.node('#policy-save').disabled, true);
  await submit();
  assert.equal(f.requests.filter((request) => request.method === 'PUT').length, 1);
});

test('policy save is single-flight, confirms before refresh and reports a post-save refresh failure accurately', async () => {
  const f = fixture(),
    saved = gate(),
    refresh = gate();
  f.context.save = () => saved.promise;
  let options;
  f.context.refresh = async (value) => {
    options = value;
    await refresh.promise;
    throw Error('Workspace unavailable');
  };
  await f.context.updatePolicyForm('app');
  const form = f.node('#update-policy-form'),
    button = f.node('#policy-save');
  const first = form.onsubmit({ preventDefault() {} });
  await form.onsubmit({ preventDefault() {} });
  form.change({ target: { name: 'mode' } });
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 1);
  assert.equal(button.disabled, true);
  assert.equal(form.inert, true);
  saved.resolve();
  await flush();
  assert.equal(f.node('#modal').open, false);
  assert.equal(f.messages[0][0], 'Update policy saved.');
  assert.equal(options.workspaceOnly, true);
  refresh.resolve();
  await first;
  assert.match(f.messages[1][0], /Policy saved, but the workspace could not refresh/);
});
test('a delayed policy response cannot replace a newer dialog', async () => {
  const f = fixture(),
    pending = gate();
  f.context.api = () => pending.promise;
  const opening = f.context.updatePolicyForm('app');
  const loading = f.node('#policy-loading');
  f.context.modal('another dialog');
  const current = f.node('#modal');
  assert.equal(loading.isConnected, false);
  pending.resolve({ policy: { mode: 'check' } });
  await opening;
  assert.equal(f.node('#modal'), current);
});

test('policy actions remain outside the scrollable configuration body and save errors sit inside it', async () => {
  const f = fixture();
  await f.context.updatePolicyForm('app');
  const document = parseMarkup(f.html.at(-1)),
    elements = Array.from(document.getElementsByTagName('*')),
    byId = (id) => elements.find((el) => el.getAttribute('id') === id),
    byClass = (name) =>
      elements.find((el) => (el.getAttribute('class') || '').split(/\s+/).includes(name)),
    form = byId('update-policy-form'),
    body = byClass('policy-dialog-body'),
    footer = byClass('policy-dialog-footer');
  assert.ok(body?.parentNode === form, 'Configuration is one scrollable form region');
  assert.ok(footer?.parentNode === form, 'Save actions remain a sibling of the scrolling body');
  assert.ok(byId('policy-error')?.parentNode === body, 'Save errors sit in the scrolling body');
  assert.ok(byId('policy-save')?.parentNode === footer);
  assert.ok(byId('policy-cancel')?.parentNode === footer);
  assert.equal(f.node('#modal')['aria-labelledby'], 'policy-title');
});

test('a preview failure is visible outside closed assignment details and keeps a new inheritance policy unsavable', async () => {
  const f = fixture();
  f.context.api = async (path) => {
    if (path.includes('/inheritance-preview')) throw Error('Reconnect Intune to read assignments.');
    return f.view;
  };
  await f.context.updatePolicyForm('app');
  const form = f.node('#update-policy-form');
  form.elements.mode.value = 'current';
  form.change({ target: { name: 'mode' } });
  await flush();
  assert.equal(f.node('#policy-preview-status').hidden, false);
  assert.equal(
    f.node('#policy-preview-status').textContent,
    'Reconnect Intune to read assignments.',
  );
  assert.equal(f.node('#policy-save').disabled, true);
  const document = parseMarkup(f.html.at(-1)),
    elements = Array.from(document.getElementsByTagName('*')),
    status = elements.find((el) => el.getAttribute('id') === 'policy-preview-status'),
    preview = elements.find((el) => el.getAttribute('id') === 'policy-preview');
  assert.ok(status, 'Preview status is present in the rendered dialog');
  assert.equal(preview?.parentNode.tagName, 'details');
  assert.equal(preview.parentNode.hasAttribute('open'), false);
  for (let ancestor = status?.parentNode; ancestor; ancestor = ancestor.parentNode)
    assert.notEqual(
      ancestor.tagName,
      'details',
      'Failure status is reachable without opening Details',
    );
});

test('retrying a failed preview for the same source enables Save policy on success', async () => {
  const f = fixture();
  let previews = 0;
  f.context.api = async (path) => {
    if (!path.includes('/inheritance-preview')) return f.view;
    if (++previews === 1) throw Error('Intune temporarily unavailable.');
    return { sources: [{ version: '2', assignments: [] }], revision: 'reviewed' };
  };
  await f.context.updatePolicyForm('app');
  const form = f.node('#update-policy-form');
  form.elements.mode.value = 'current';
  form.change({ target: { name: 'mode' } });
  await flush();
  assert.equal(previews, 1);
  assert.equal(f.node('#policy-save').disabled, true);
  const retry = f.node('#policy-preview-retry');
  assert.equal(retry.hidden, false);
  await retry.onclick();
  assert.equal(previews, 2);
  assert.equal(retry.hidden, true);
  assert.equal(f.node('#policy-save').disabled, false);
});

test('unconfigured Required rings can be set up from the unavailable policy option', async () => {
  const f = fixture();
  const opened = [];
  f.view.connected = true;
  f.context.perform = (run) => run();
  f.context.ringForm = (...args) => opened.push(args);
  await f.context.updatePolicyForm('app');
  assert.match(f.html.at(-1), /value="rings"[^>]*disabled/);
  assert.match(f.html.at(-1), /id="policy-setup-rings"/);
  f.node('#policy-setup-rings').click();
  assert.deepEqual(opened[0].slice(0, 2), [null, 'app']);
  f.view.rings = { configured: true, requiredOnly: true, count: 2, profileRings: true };
  await opened[0][2](true);
  assert.equal(f.node('#update-policy-form').elements.mode.value, 'rings');
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 0);
  await f.node('#update-policy-form').onsubmit({ preventDefault() {} });
  assert.equal(f.requests.find((r) => r.method === 'PUT').body.mode, 'rings');
});

test('closing a related editor restores pending policy choices without saving them', async () => {
  const f = fixture();
  f.view.connected = true;
  f.context.perform = (run) => run();
  let back;
  f.context.intuneRetentionForm = (_recipe, _status, done) => {
    back = done;
    f.context.modal('retention');
  };
  await f.context.updatePolicyForm('app');
  const form = f.node('#update-policy-form');
  form.elements.mode.value = 'upload';
  form.elements.uploadAs.value = 'update';
  await f.node('#policy-intune-retention').onclick();
  await back();
  const restored = f.node('#update-policy-form');
  assert.equal(restored.elements.mode.value, 'upload');
  assert.equal(restored.elements.uploadAs.value, 'update');
  assert.equal(f.context.modalDirty, true);
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 0);
});

test('returning to policy after a chosen source disappears requires a fresh review', async () => {
  const f = fixture();
  f.view.connected = true;
  f.view.sources = ['old', 'new'].map((publicationId) => ({
    publicationId,
    configurationComplete: true,
  }));
  f.context.perform = (run) => run();
  let back;
  f.context.intuneRetentionForm = (_recipe, _status, done) => {
    back = done;
  };
  await f.context.updatePolicyForm('app');
  const controls = f.node('#update-policy-form').elements;
  controls.mode.value = 'current';
  controls.allDeployments.checked = false;
  controls.source.value = 'old';
  await f.node('#policy-intune-retention').onclick();
  f.view.sources = f.view.sources.filter((s) => s.publicationId !== 'old');
  await back();
  assert.equal(f.node('#update-policy-form').elements.mode.value, 'check');
  assert.match(f.node('#policy-error').textContent, /Review the current choices/);
  assert.equal(f.requests.filter((r) => r.method === 'PUT').length, 0);
});

test('policy read and stale save errors can be recovered in place', async () => {
  const f = fixture();
  f.context.perform = (run) => run();
  const original = f.context.api;
  f.context.api = async () => {
    throw Error('Temporary read failure');
  };
  await f.context.updatePolicyForm('app');
  assert.match(f.node('#policy-loading').innerHTML, /Try again/);
  f.context.api = original;
  await f.node('#policy-load-retry').onclick();
  f.context.save = async () => {
    throw Object.assign(Error('Changed'), { code: 'UPDATE_POLICY_CHANGED' });
  };
  await f.node('#update-policy-form').onsubmit({ preventDefault() {} });
  assert.equal(f.node('#policy-save').disabled, true);
  assert.equal(f.node('#policy-recover').textContent, 'Review current policy');
  f.view.updatedAt = 'new revision';
  await f.node('#policy-recover').onclick();
  f.context.save = async () => ({});
  await f.node('#update-policy-form').onsubmit({ preventDefault() {} });
  assert.equal(
    f.requests.filter((r) => r.method === 'PUT').at(-1).body.expectedUpdatedAt,
    'new revision',
  );
});

test('upload policy opens transitions for this application and deployment purpose', async () => {
  const f = fixture();
  const visits = [];
  f.context.state.updatePolicies = { app: { mode: 'upload', uploadsUpdateOnly: true } };
  f.context.transitionPolicyForm = (...args) => visits.push(args);
  await f.context.handleApplicationActions('profile-transition-policy', 'app');
  assert.deepEqual(visits, [['app', 'update']]);
});

test('all-deployment inheritance saves the reviewed source revision and assignment settings', async () => {
  const f = fixture();
  f.context.api = async (path, method = 'GET', body) => {
    f.requests.push({ path, method, body });
    if (path.includes('/inheritance-preview'))
      return { sources: [{ version: '2.0', assignments: [] }], revision: 'reviewed-sources' };
    return method === 'GET' ? f.view : {};
  };
  await f.context.updatePolicyForm('app');
  const form = f.node('#update-policy-form');
  form.elements.mode.value = 'current';
  form.elements.retirePrevious.checked = true;
  form.elements.supersedePrevious.checked = true;
  form.elements.keepTiming.checked = true;
  form.change({ target: { name: 'mode' } });
  await flush();
  assert.equal(f.node('#policy-preview-count').textContent, '· 0');
  assert.equal(f.node('#policy-preview-status').hidden, true);
  assert.equal(f.node('#policy-save').disabled, false);
  await form.onsubmit({ preventDefault() {} });
  const saved = f.requests.find((request) => request.method === 'PUT').body;
  assert.equal(saved.expectedUpdatedAt, 'revision');
  assert.equal(saved.deploymentScope, 'all');
  assert.equal(saved.sourcesRevision, 'reviewed-sources');
  assert.equal(saved.retirePrevious, true);
  assert.equal(saved.supersedePrevious, true);
  assert.equal(saved.keepTiming, true);
});

test('an unchanged selected-source policy remains savable when its preview cannot be read', async () => {
  const f = fixture();
  f.view.policy = { mode: 'current', sourcePublicationId: 'existing', behavior: 'preserve' };
  f.context.api = async (path) => {
    if (path.includes('/inheritance-preview')) throw Error('Intune unavailable.');
    return f.view;
  };
  await f.context.updatePolicyForm('app');
  const form = f.node('#update-policy-form');
  form.elements.mode.value = 'current';
  form.elements.allDeployments.checked = false;
  form.elements.source.value = 'existing';
  form.change({ target: { name: 'source' } });
  await flush();
  assert.equal(f.node('#policy-preview-status').textContent, 'Intune unavailable.');
  assert.equal(f.node('#policy-save').disabled, false);
});

for (const { retirePrevious, state, reason, text } of [
  {
    retirePrevious: true,
    state: 'pending',
    text: '2 older versions still have assignments. They are being removed.',
  },
  {
    retirePrevious: false,
    state: 'kept',
    text: '2 older versions still have assignments. Turn on the option above to remove them.',
  },
  {
    retirePrevious: true,
    state: 'differs',
    reason: 'The current version does not cover all groups.',
    text: 'Kept: the current version does not cover all groups, filters and assignment intents',
  },
  {
    retirePrevious: true,
    state: 'referenced',
    reason: 'An Enrollment Status Page still waits for an older version.',
    text: 'Kept: An Enrollment Status Page still waits for an older version.',
  },
])
  test(`update-policy panel explains older assigned versions: ${state}`, async () => {
    const f = fixture();
    f.view.policy = { mode: 'current', retirePrevious };
    f.view.olderAssigned = ['1.0', '2.0'].map((version) => ({
      publicationId: version,
      version,
      kind: 'Install',
      state,
      reason,
    }));
    await f.context.updatePolicyForm('app');
    assert.ok(f.html.at(-1).includes(text));
    assert.match(f.html.at(-1), /1\.0 · Install/);
    assert.match(f.html.at(-1), /2\.0 · Install/);
  });

test('the older-assignment sentence has singular grammar and escapes version and reason text', () => {
  const f = fixture();
  f.context.esc = (s) => String(s).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const pending = f.context.olderAssignmentsMarkup(
    [{ version: '1', kind: 'Update-only', state: 'pending' }],
    true,
  );
  assert.match(pending, /1 older version still has assignments\. They are being removed\./);
  const kept = f.context.olderAssignmentsMarkup(
    [{ version: '<version>', kind: 'Install', state: 'referenced', reason: '<reason>' }],
    true,
  );
  assert.ok(kept.includes('&lt;version&gt;'));
  assert.ok(kept.includes('&lt;reason&gt;'));
  assert.equal(f.context.olderAssignmentsMarkup([], true), '');
});

test('a paused policy says removal continues when updates resume instead of claiming it is happening', async () => {
  const f = fixture();
  f.view.policy = { mode: 'current', retirePrevious: true, paused: true };
  f.view.olderAssigned = [
    { publicationId: 'a', version: '1.0', kind: 'Install', state: 'pending' },
  ];
  await f.context.updatePolicyForm('app');
  assert.match(
    f.html.at(-1),
    /1 older version still has assignments\. Removal continues when updates are resumed\./,
  );
  assert.match(f.html.at(-1), /1\.0 · Install — Waiting for updates to resume/);
  assert.doesNotMatch(f.html.at(-1), /They are being removed/);
});

test('mixed pending and kept versions show the total and the count being removed', () => {
  const f = fixture();
  const html = f.context.olderAssignmentsMarkup(
    [
      { version: '1', kind: 'Install', state: 'differs' },
      { version: '2', kind: 'Install', state: 'pending' },
    ],
    true,
  );
  assert.match(
    html,
    /2 older versions still have assignments\. Assignments are being removed from 1 of them\./,
  );
  assert.match(html, /1 · Install — Kept:/);
  assert.match(html, /2 · Install — Waiting/);
});

test('the overview exposes the excluded Update app and the per-deployment assignment sources', () => {
  const f = fixture(),
    publications = [
      {
        id: 'install',
        appId: 'install-app',
        version: '1.1.26',
        updatesOnly: false,
        createdAt: '2026-09-03',
      },
      {
        id: 'update',
        appId: 'update-app',
        version: '1.1.23',
        updatesOnly: true,
        createdAt: '2026-09-01',
      },
    ],
    sub = {
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: 'install',
    },
    policy = describePolicy(sub, { publications });
  f.context.state.tenant = { directoryId: 'directory' };
  f.context.state.updatePolicies = { app: policy };
  f.context.assignmentBadge = (_ids, appIds) => `<span>${appIds[0]} assignment status</span>`;
  const markup = f.context.policyDeploymentsMarkup('app', policy);
  assert.match(f.context.policyMarkup('app', { compact: true }), /Install only/);
  assert.match(
    markup,
    /<p class="muted policy-coverage-link">Update-only app outside this policy\.<\/p>/,
  );
  assert.match(markup, /Update only<\/th><td><strong>1\.1\.23<\/strong>/);
  assert.match(
    markup,
    /Installation<\/th>.*1\.1\.26.*Included.*1\.1\.26.*install-app assignment status/,
  );
  assert.match(markup, /Update only<\/th>.*1\.1\.23.*Not updated.*<td>—<\/td>/);
  assert.match(markup, /href="#application\/app\/assignments"/);

  const all = describePolicy(
    { ...sub, inheritanceSources: { install: 'install', update: 'update' } },
    { publications },
  );
  const allMarkup = f.context.policyDeploymentsMarkup('app', all);
  assert.doesNotMatch(allMarkup, /outside this policy/);
  assert.match(
    allMarkup,
    /Update only<\/th>.*1\.1\.23.*Included.*1\.1\.23.*update-app assignment status/,
  );
  assert.match(
    f.context.policyDeploymentsMarkup('app', { ...all, paused: true }),
    /Included · paused/,
  );
  const offMarkup = f.context.policyDeploymentsMarkup(
    'app',
    describePolicy({ ...sub, enabled: false }, { publications }),
  );
  assert.match(offMarkup, /No automatic deployment/);
  assert.doesNotMatch(offMarkup, /outside this policy|Not updated/);
  const missing = describePolicy(sub, {
    publications: publications
      .map((p) => (p.id === 'install' ? { ...p, deletedAt: '2026-09-04' } : p))
      .concat({ id: 'earlier', appId: 'earlier-app', version: '1.1.25', createdAt: '2026-09-02' }),
  });
  assert.match(f.context.policyDeploymentsMarkup('app', missing), /Source unavailable/);
});

test('the entries of Copy assignments from and the preview headings are told apart', async () => {
  const f = fixture(),
    app = (publicationId) => ({
      publicationId,
      version: '3.0',
      updatesOnly: true,
      configurationComplete: true,
      createdAt: '2026-12-01T10:00:00Z',
    }),
    recipe = (architecture) => ({ recipe: { architecture } });
  Object.assign(f.context.state, {
    publication: [
      { id: 'old', buildId: 'x86' },
      { id: 'new', buildId: 'x64' },
    ],
    build: [
      { id: 'x86', ...recipe('x86') },
      { id: 'x64', ...recipe('x64') },
    ],
  });
  Object.assign(f.view, {
    connected: true,
    sources: [app('new'), app('old')],
    policy: { mode: 'current', deploymentScope: 'selected', sourcePublicationId: 'old' },
  });
  await f.context.updatePolicyForm('app');
  const options = [...f.html.at(-1).matchAll(/<option value="(new|old)" (selected)?>([^<]+)</g)];
  assert.deepEqual(
    options.map(([, id, selected, label]) => [id, !!selected, label]),
    [
      ['new', false, '3.0 · Update only · x64'],
      ['old', true, '3.0 · Update only · x86 · current source'],
    ],
  );
  const { api } = f.context;
  f.context.api = async (path, ...rest) =>
    path.endsWith('/inheritance-preview')
      ? { sources: [{ ...app('new'), assignments: [] }] }
      : api(path, ...rest);
  const form = f.node('#update-policy-form');
  form.elements.mode.value = 'current';
  form.elements.allDeployments.checked = true;
  form.change({ target: { name: 'allDeployments' } });
  await flush();
  assert.match(f.node('#policy-preview').innerHTML, /<h4>3\.0 · Update only · x64<\/h4>/);
});
