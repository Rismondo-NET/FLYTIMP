import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source =
  readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
  '\n' +
  readFileSync(new URL('../public/delivery-ui.js', import.meta.url), 'utf8');
function setup(api = async () => ({})) {
  const submit = {},
    cancel = {},
    error = {
      focus() {
        this.focused = true;
      },
    };
  const form = {
    isConnected: true,
    elements: {
      purpose: { value: 'install' },
      allowDuplicate: { checked: true },
      overrideId: { value: '  override-1  ' },
    },
    querySelector: () => submit,
  };
  const nodes = { '#publish-form': form, '#publish-cancel': cancel, '#publish-error': error };
  const calls = [];
  const context = {
    tenantId: 'lab',
    state: {
      tenant: { name: 'Customer <A>' },
      build: [
        {
          id: 'b1',
          recipe: { name: 'Example' },
          release: { version: '1.0', type: 'msi', architecture: 'x64' },
          createdAt: 'today',
        },
      ],
    },
    readinessSummary: { policy: { enabled: false } },
    esc: (v) =>
      String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;'),
    date: (v) => v,
    profileLabel: (r) => r.name,
    $: (s) => nodes[s],
    modalCheckpoint: () => () => true,
    modal: (html) => calls.push(['modal', html]),
    closeModal: () => {
      form.isConnected = false;
      calls.push(['close']);
    },
    api,
    currentUser: { role: 'admin' },
    showJobDetails: (id) => calls.push(['job', id]),
    refresh: async () => calls.push(['refresh']),
    toast: (message) => calls.push(['toast', message]),
    packageSection: 0,
    page: 'builds',
    location: { hash: 'builds' },
  };
  runInNewContext(source, context);
  return {
    context,
    form,
    submit,
    cancel,
    error,
    calls,
    send: () => form.onsubmit({ preventDefault() {} }),
  };
}

test('publish retains API meaning for both purposes and optional advanced settings', () => {
  const c = setup();
  assert.deepEqual(JSON.parse(JSON.stringify(c.context.publicationRequest(c.form))), {
    updatesOnly: false,
    allowDuplicate: true,
    overrideId: 'override-1',
  });
  c.form.elements.purpose.value = 'update';
  c.form.elements.allowDuplicate.checked = false;
  c.form.elements.overrideId.value = ' ';
  assert.deepEqual(JSON.parse(JSON.stringify(c.context.publicationRequest(c.form))), {
    updatesOnly: true,
    allowDuplicate: false,
  });
});

test('manual upload defaults to installation unless the package is an update patch', () => {
  const { context } = setup();
  const build = context.state.build[0];
  assert.match(context.publishFormMarkup(build), /value="install" checked/);
  const patchMarkup = context.publishFormMarkup({ ...build, patchOnly: true });
  assert.match(patchMarkup, /value="update" checked/);
  assert.match(patchMarkup, /value="install" disabled/);
});

test('override review preserves the prior purpose and opens an empty override selector', () => {
  const { context } = setup();
  const markup = context.publishFormMarkup(context.state.build[0], {
    updatesOnly: true,
    reviewOverride: true,
  });
  assert.match(markup, /value="update" checked/);
  assert.match(markup, /id="publish-advanced" open/);
  assert.match(
    markup,
    /<select name="overrideId"[^>]*><option value="">No override<\/option><\/select>/,
  );
});

test('the override picker loads only the current purpose and discards late options', async () => {
  const requests = [],
    c = setup((path) => new Promise((resolve) => requests.push({ path, resolve })));
  const advanced = { open: true },
    status = {};
  const select = c.form.elements.overrideId;
  const nodes = c.context.$;
  c.context.$ = (selector) =>
    ({ '#publish-advanced': advanced, '#publish-overrides-status': status })[selector] ||
    nodes(selector);
  c.context.showPublishForm('b1');
  assert.match(c.calls[0][1], /<select name="overrideId"/);
  const install = advanced.ontoggle();
  c.form.elements.purpose.value = 'update';
  const update = c.form.onchange({ target: { name: 'purpose' } });
  assert.deepEqual(
    requests.map((r) => r.path),
    [
      '/tenants/lab/builds/b1/validation-overrides?purpose=install',
      '/tenants/lab/builds/b1/validation-overrides?purpose=update',
    ],
  );
  requests[1].resolve({
    overrides: [{ id: 'update-id', reason: '<reviewed>', createdAt: 'today', updatesOnly: true }],
  });
  await update;
  requests[0].resolve({ overrides: [{ id: 'old-id' }] });
  await install;
  assert.match(select.innerHTML, /value="update-id".*&lt;reviewed>/);
  assert.doesNotMatch(select.innerHTML, /old-id/);
});

test('package details show feedback immediately and read only the selected build', async () => {
  let resolve;
  const requests = [],
    c = setup();
  c.context.scoped = () => {
    throw Error('Use the captured customer scope');
  };
  c.context.api = (path) => {
    requests.push(path);
    return new Promise((r) => (resolve = r));
  };
  const nodes = {
    '#modal': { open: true },
    '#modal-body h2': { isConnected: true },
    '#job-done': {},
    '#build-evidence': {},
    '#build-details-close': {},
  };
  c.context.$ = (selector) => nodes[selector];
  c.context.buildDetailMarkup = (b) => 'Build ' + b.id;
  const pending = c.context.showBuildDetails('build/id');
  assert.match(c.calls[0][1], /role="status"/);
  assert.deepEqual(requests, ['/tenants/lab/builds/build%2Fid']);
  resolve({ id: 'build/id' });
  await pending;
  assert.equal(c.calls[1][1], 'Build build/id');
});

for (const stale of ['customer switch', 'closed dialog', 'hidden shell'])
  test(`a package read ignores a ${stale}`, async () => {
    let resolve;
    const c = setup(),
      heading = { isConnected: true },
      dialog = { open: true },
      shell = {};
    const nodes = { '#modal-body h2': heading, '#modal': dialog, '#shell': shell, '#job-done': {} };
    c.context.$ = (selector) => nodes[selector];
    c.context.scoped = c.context.api = () => new Promise((r) => (resolve = r));
    const pending = c.context.showBuildDetails('b1');
    if (stale === 'customer switch') c.context.tenantId = 'other';
    if (stale === 'closed dialog') dialog.open = false;
    if (stale === 'hidden shell') shell.hidden = true;
    resolve({ id: 'b1' });
    await pending;
    assert.equal(c.calls.length, 1);
    assert.match(c.calls[0][1], /role="status"/);
  });

test('double submission queues only once and then opens Job history', async () => {
  let resolve;
  const requests = [];
  const c = setup((...args) => {
    requests.push(args);
    return new Promise((r) => (resolve = r));
  });
  c.context.showPublishForm('b1');
  const pending = c.send();
  await c.send();
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], '/tenants/lab/builds/b1/publish');
  assert.equal(c.submit.disabled, true);
  assert.equal(c.cancel.disabled, true);
  resolve({ id: 'job1' });
  await pending;
  assert.equal(c.context.packageSection, 2);
  assert.equal(c.calls.filter((x) => x[0] === 'close').length, 1);
  assert.deepEqual(
    c.calls.find((x) => x[0] === 'job'),
    ['job', 'job1'],
  );
});

test('a server rejection preserves choices and focuses an inline error for retry', async () => {
  let attempt = 0;
  const c = setup(async () => {
    if (!attempt++) throw Error('Version already exists');
    return { reused: true };
  });
  c.context.showPublishForm('b1');
  await c.send();
  assert.equal(c.form.isConnected, true);
  assert.equal(c.error.textContent, 'Version already exists');
  assert.equal(c.error.focused, true);
  assert.equal(c.form.elements.purpose.value, 'install');
  assert.equal(c.form.elements.allowDuplicate.checked, true);
  assert.equal(c.submit.disabled, false);
  assert.equal(c.cancel.disabled, false);
  await c.send();
  assert.equal(c.context.packageSection, 1);
  assert.equal(c.form.isConnected, false);
});

test('late upload responses do not close a replacement dialog or change customers', async () => {
  for (const replacement of ['dialog', 'customer']) {
    let resolve;
    const c = setup(() => new Promise((r) => (resolve = r)));
    c.context.showPublishForm('b1');
    const pending = c.send();
    if (replacement === 'dialog') c.form.isConnected = false;
    else c.context.tenantId = 'other';
    resolve({ id: 'job1' });
    await pending;
    assert.equal(c.calls.filter((x) => x[0] === 'close').length, 0);
    assert.equal(c.context.packageSection, 0);
  }
});

test('local packaging cannot publish and summaries tolerate missing evidence safely', () => {
  const c = setup();
  c.context.tenantId = 'local';
  assert.throws(() => c.context.showPublishForm('b1'), /connected customer/);
  const b = c.context.state.build[0];
  b.recipe.name = '<script>example';
  b.artifactsDeletedAt = 'today';
  const html = c.context.buildDetailMarkup(b);
  assert.ok(html.includes('&lt;script>example'));
  assert.ok(html.includes('Not recorded'));
  assert.ok(html.includes('Removed'));
  assert.ok(!html.includes('Download package'));
  assert.ok(!html.includes('undefined'));
});

test('build diagnostics distinguish requested native logs from unsupported and historical packages', () => {
  const c = setup(),
    b = c.context.state.build[0];
  assert.match(c.context.buildDetailMarkup(b), /Not recorded; rebuild to assess/);
  b.installerLogging = { engine: 'inno', source: 'payload-header', status: 'automatic' };
  assert.match(c.context.buildDetailMarkup(b), /Native log requested for each installation/);
  assert.match(c.context.buildDetailMarkup(b), /whether a file was created/);
  b.installerLogging = { engine: 'unknown', status: 'unsupported' };
  assert.match(c.context.buildDetailMarkup(b), /No verified native logging support/);
  assert.doesNotMatch(c.context.buildDetailMarkup(b), /Native log requested/);
});
