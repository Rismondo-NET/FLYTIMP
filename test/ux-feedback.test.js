import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
const read = (file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const node = () => ({
  textContent: '',
  innerHTML: '',
  role: 'status',
  setAttribute(k, v) {
    this[k] = v;
  },
});
for (const [file, fn, page, selector, message = /Unable to load/, recovery = /try again/] of [
  [
    'device-reporting-ui.js',
    'loadDeviceReporting',
    'reporting',
    '#reporting-answer',
    /<h2>The saved reports could not be read<\/h2><p role="alert">Permission denied/,
    /data-report-retry>Try again/,
  ],
  [
    'version-transitions-ui.js',
    'loadVersionTransitions',
    'transitions',
    '#transition-dashboard-status',
  ],
  [
    'intune-configuration-ui.js',
    'loadIntuneConfiguration',
    'intune-configuration',
    '#intune-configuration-status',
  ],
]) {
  test(
    page + ' load failure replaces loading status with a persistent recovery message',
    async () => {
      const status = node(),
        c = {
          tenantId: 'lab',
          state: { tenant: { id: 'lab', directoryId: 'directory' } },
          page,
          lastFullRefresh: { at: 0 },
          esc: String,
          $: (s) => (s === selector ? status : null),
          api: async () => {
            throw Error('Permission denied');
          },
          scoped: async () => {
            throw Error('Permission denied');
          },
          perform: () => {},
          render() {},
        };
      runInNewContext(consoleFormatSource + read(file), c);
      if (page === 'reporting') {
        // This page replaces the place of its answer, with a button that reads again.
        status.querySelector = () => (status.retry = {});
        await c[fn]();
        status.textContent = status.innerHTML;
        status.role = 'alert';
        assert.equal(typeof status.retry.onclick, 'function');
      } else if (page === 'transitions') {
        await c[fn]();
        assert.match(status.textContent, /Permission denied/);
      } else await assert.rejects(c[fn](), /Permission denied/);
      assert.match(status.textContent, message);
      assert.match(status.textContent, recovery);
      assert.equal(status.role, 'alert');
    },
  );
  test(page + ' ignores errors returned after switching customer', async () => {
    let fail;
    const status = node(),
      pending = new Promise((_, reject) => (fail = reject)),
      c = {
        tenantId: 'lab',
        state: { tenant: { id: 'lab', directoryId: 'directory' } },
        page,
        lastFullRefresh: { at: 0 },
        $: () => status,
        api: () => pending,
        scoped: () => pending,
        perform: () => {},
        render() {},
      };
    runInNewContext(consoleFormatSource + read(file), c);
    const loading = c[fn]();
    if (page === 'transitions') assert.match(status.textContent, /Reading transitions/);
    c.tenantId = 'other';
    if (page === 'transitions') status.textContent = 'Other customer';
    else c.page = 'catalog';
    fail(Error('Late error'));
    if (page === 'transitions') await loading;
    else await assert.rejects(loading);
    assert.equal(status.role, 'status');
    assert.equal(status.textContent, page === 'transitions' ? 'Other customer' : '');
  });
}
test('transition retry waits for the selected customer workspace', async () => {
  let fail, followUp;
  const requests = [],
    renders = [];
  const c = {
    tenantId: 'first',
    page: 'transitions',
    state: { tenant: { id: 'first', directoryId: 'directory' } },
    $: () => null,
    scoped() {
      requests.push(c.tenantId);
      if (c.tenantId === 'first') return new Promise((_, reject) => (fail = reject));
      return Promise.resolve({ transitions: [] });
    },
    perform(fn) {
      followUp = fn();
    },
    render() {
      renders.push(c.state.tenant.id);
    },
  };
  runInNewContext(consoleFormatSource + read('version-transitions-ui.js'), c);
  const loading = c.loadVersionTransitions();
  c.tenantId = 'second';
  fail(Error('Late error'));
  await loading;
  await followUp;
  assert.deepEqual(requests, ['first']);
  assert.deepEqual(renders, []);
  c.state.tenant = { id: 'second', directoryId: 'directory' };
  await c.loadVersionTransitions();
  assert.deepEqual(requests, ['first', 'second']);
  assert.deepEqual(renders, ['second']);
});
test('closed report dialogs do not reopen after a late successful load', async () => {
  let resolve;
  const loading = { isConnected: true },
    modalNode = { open: true },
    c = {
      tenantId: 'lab',
      currentUser: { role: 'admin' },
      state: { tenant: { directoryId: 'directory' } },
      $: (s) => (s === '#modal-body' ? { firstElementChild: loading } : modalNode),
      modal() {},
      scoped: () => new Promise((r) => (resolve = r)),
    };
  runInNewContext(read('device-reporting-ui.js'), c);
  const pending = c.deviceReportingForm('app');
  loading.isConnected = false;
  modalNode.open = false;
  resolve({});
  await pending;
  assert.equal(modalNode.open, false);
});
test('report failure offers an escaped error and a retry in the open dialog', async () => {
  const loading = { isConnected: true },
    retry = {},
    c = {
      tenantId: 'lab',
      currentUser: { role: 'admin' },
      state: { tenant: { directoryId: 'directory' } },
      $: (s) =>
        s === '#modal-body'
          ? { firstElementChild: loading }
          : s === '#modal'
            ? { open: true }
            : retry,
      esc: (v) => v.replaceAll('<', '&lt;'),
      modal(s) {
        this.markup = s;
      },
      scoped: async () => {
        throw Error('<unsafe> request failed');
      },
      perform() {},
    };
  c.modal = (s) => (c.markup = s);
  runInNewContext(read('device-reporting-ui.js'), c);
  await c.deviceReportingForm('app');
  assert.match(c.markup, /&lt;unsafe>/);
  assert.doesNotMatch(c.markup, /<unsafe>/);
  assert.equal(typeof retry.onclick, 'function');
});
