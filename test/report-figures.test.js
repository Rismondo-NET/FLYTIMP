// One population: every page counts the same devices of the same applications, and the list or the
// link behind a figure holds exactly the devices that the figure counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { DeviceReporting } from '../server/device-reporting.js';
import { Attention } from '../server/attention.js';
import { classifyFailure } from '../server/update-failure-classes.js';
import { StatusAutomation } from '../server/status-automation.js';
import { Store } from '../server/store.js';
import { browserDeclarations, browserSource, consoleFormatSource } from './browser-source.js';
import { tempDir } from './temp.js';

const now = Date.parse('2026-12-20T12:00:00Z'),
  hour = 3600000,
  iso = (time) => new Date(time).toISOString(),
  parts = [
    'installed',
    'waiting',
    'failed',
    'unknown',
    'notInstalled',
    'notChosen',
    'notApplicable',
  ],
  esc = (value) =>
    String(value ?? '').replace(/[&<>"]/g, (c) => `&#${/** @type {string} */ (c).charCodeAt(0)};`),
  plain = (value) => JSON.parse(JSON.stringify(value));

/** Rows as "device: state" or "device: state code". */
const reported = (devices) =>
  Object.entries(devices).map(([deviceId, result]) => {
    const [state, errorHex = '0x00000000'] = result.split(' ');
    return { deviceId, deviceName: deviceId, state, errorHex, reportedAt: iso(now - hour) };
  });

function fixture(t) {
  const store = new Store(join(tempDir('report-figures-'), 'factory.sqlite'), { now: () => now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
      id: 'lab',
      directoryId: 'directory',
      connectionStatus: 'connected',
    }),
    service = new DeviceReporting(store, {}, { now: () => now }),
    assigned = new Map(),
    app = (
      recipeId,
      appId,
      devices,
      { updatesOnly = false, isAssigned = true, ...values } = {},
    ) => {
      if (recipeId) {
        if (!store.get('recipe', recipeId, 'lab'))
          store.put('recipe', {
            id: recipeId,
            tenantId: 'lab',
            name: 'App ' + recipeId,
            profileName: recipeId,
            isDefaultProfile: false,
          });
        store.put('publication', {
          id: recipeId + appId,
          tenantId: 'lab',
          directoryId: 'directory',
          recipeId,
          appId,
          version: appId,
          updatesOnly,
          createdAt: values.createdAt || iso(now - 48 * hour),
        });
      }
      if (isAssigned === null) assigned.delete(appId);
      else assigned.set(appId, isAssigned);
      store.put('inventory', {
        id: 'lab',
        tenantId: 'lab',
        directoryId: 'directory',
        checkedAt: iso(now),
        startedAt: iso(now),
        complete: true,
        apps: [...assigned].map(([id, value]) => ({ id, assignmentKnown: true, assigned: value })),
      });
      if (devices)
        store.put('deploymentTelemetry', {
          id: JSON.stringify(['lab', appId]),
          tenantId: 'lab',
          directoryId: 'directory',
          appId,
          name: 'Name of ' + appId,
          requiredVersion: '1.0',
          collectedAt: iso(now - hour),
          appStatus: 'available',
          complete: true,
          devices: { complete: true, pages: 1, rows: reported(devices) },
          users: { complete: true, rows: [] },
          ...values,
        });
    };
  return { store, tenant, service, app };
}

/** What Overview, the application pages and App reports show for the stored reports. */
function pages({ store, service }) {
  const apps = service.dashboard('lab').apps,
    deviceStatus = new StatusAutomation(store, {
      deviceReporting: service,
      now: () => now,
    }).summaries('lab', { includeInactive: true }),
    context = vm.createContext({
      esc,
      tenantId: 'lab',
      page: 'reporting',
      currentUser: { role: 'admin' },
      title: () => '',
      date: String,
      button: (label, action, id, style) =>
        `<button class="${style || ''}" data-action="${action}" data-id="${id || ''}">${label}</button>`,
      state: plain({
        tenant: { directoryId: 'directory' },
        publication: store.all('publication', 'lab'),
        recipe: store.all('recipe', 'lab'),
        deviceStatus,
        statusAutomation: null,
      }),
      loaded: plain(apps),
    });
  vm.runInContext(
    browserDeclarations(browserSource('app.js'), ['empty']) +
      consoleFormatSource +
      ['home-ui.js', 'device-reporting-ui.js', 'application-page-ui.js', 'app-library-ui.js']
        .map(browserSource)
        .join('\n'),
    context,
  );
  const run = (code) => plain(vm.runInContext(code, context) ?? null);
  Object.assign(context, dialog(service));
  run(
    `applicationVersionState = () => ({}); consoleFigures = (figures) => figures;
     deviceReportingDashboard = { apps: loaded }; deviceReportingScope = 'lab';
     deviceReportingDirectory = 'directory'`,
  );
  return { apps, deviceStatus, run };
}
/** Enough of a page to press its buttons, open a report and use the filters of the report. */
function dialog(service) {
  const nodes = new Map(),
    shown = { html: '', rows: [], csv: '' },
    $ = (selector) => {
      if (!nodes.has(selector))
        nodes.set(selector, {
          value: '',
          open: true,
          isConnected: true,
          dataset: {},
          classList: { add() {} },
          get firstElementChild() {
            return { isConnected: true };
          },
          setAttribute() {},
          addEventListener() {},
          focus() {},
          scrollIntoView() {},
          add() {},
          contains: () => false,
          querySelectorAll: () => [],
          click() {
            this.onclick?.();
          },
        });
      return nodes.get(selector);
    },
    // Like a browser, the list of reasons takes only a value that one of its options has.
    added = [];
  let reason = '';
  Object.defineProperty(
    Object.assign($('#report-device-reason'), { add: (o) => added.push(o) }),
    'value',
    {
      get: () => reason,
      set(value) {
        const [, options] = shown.html.match(/<select id="report-device-reason">(.*?)<\/select>/s),
          values = [...options.matchAll(/value="([^"]*)"/g)].map(([, own]) => own);
        reason = [...values, ...added.map((option) => option.value)].includes(value) ? value : '';
      },
    },
  );
  return {
    shown,
    $,
    drawReporting() {},
    closeModal() {},
    consoleRowMenu: () => '',
    clearTimeout() {},
    perform: (action) => action(),
    modal(html) {
      shown.html = html;
      shown.rows = [...html.matchAll(/data-device-report-index="(\d+)"/g)].map(([, index]) => ({
        dataset: { deviceReportIndex: index },
        hidden: false,
      }));
    },
    scoped: async (path) => plain(service.detail('lab', decodeURIComponent(path.split('/')[2]))),
    setTimeout() {},
    CSS: { escape: String },
    Option: class {
      constructor(text, value) {
        Object.assign(this, { text, value });
      }
    },
    Blob: class {
      constructor([text]) {
        shown.csv = text;
      }
    },
    URL: { createObjectURL: () => '', revokeObjectURL() {} },
    document: {
      createElement: () => ({ click() {} }),
      querySelector: () => null,
      querySelectorAll: (selector) => (selector === '[data-device-report-index]' ? shown.rows : []),
    },
  };
}
/** What the Devices tab of the open report shows, and what its CSV holds. */
const deviceList = (run) => {
  run("$('#report-device-csv').click()");
  return {
    count: run("$('#report-device-results').textContent"),
    devices: run('shown.csv')
      .split('\r\n')
      .slice(1)
      .filter(Boolean)
      .map((line) => line.split('","')[0].slice(1)),
  };
};
/** Press a button of App reports by its data attributes. */
const press = async (run, markup) => {
  const dataset = Object.fromEntries(
    [...markup.matchAll(/data-([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [
      name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase()),
      value,
    ]),
  );
  run(`handleReportingClick(
    { target: { closest: () => ({ dataset: ${JSON.stringify(dataset)} }) } }, reportingViewState())`);
  await new Promise(setImmediate);
};
const cells = (html) =>
  [...html.matchAll(/<tr data-reporting-row=[\s\S]*?<\/tr>/g)].map(([row]) => [
    row.match(/data-id="([^"]+)"/)[1],
    ...[...row.matchAll(/<td class="report-number">(.*?)<\/td>/g)].map(([, value]) => value),
  ]);

/** An app of every kind that has ever made two pages disagree. */
function everyKind(t) {
  const lab = fixture(t),
    available = {
      complete: true,
      rows: [{ intent: 'available', target: {} }],
    };
  // Install and Update report on the same devices.
  lab.app('pair', 'install', {
    a: 'installed',
    b: 'installed',
    c: 'failed 0x80070643',
    d: 'notInstalled',
  });
  lab.app(
    'pair',
    'update',
    { a: 'installed', b: 'failed 0x80070070', c: 'failed 0x80070642', d: 'notApplicable' },
    { updatesOnly: true },
  );
  lab.app(
    'pair',
    'previous',
    { a: 'failed 0x80070643', z: 'failed 0x80070643' },
    {
      isAssigned: false,
      createdAt: iso(now - 900 * hour),
    },
  );
  // Users choose this one for themselves.
  lab.app(
    'optional',
    'choice',
    { a: 'installed', b: 'notInstalled', c: 'notInstalled', d: 'failed' },
    { assignments: available },
  );
  // Two profiles share one Install app.
  lab.app('first', 'shared', { a: 'installed', e: 'unknown' });
  lab.app('second', 'shared', null);
  lab.app('second', 'shared-update', { e: 'pendingInstall' }, { updatesOnly: true });
  // An app that was taken over has no publication.
  lab.app(null, 'taken-over', { a: 'installed', f: 'failed 0x80070643' });
  // The newest version has no assignment yet, so the version before it counts.
  lab.app('staged', 'assigned', { a: 'installed' });
  lab.app(
    'staged',
    'uploaded',
    { a: 'notInstalled' },
    {
      isAssigned: false,
      createdAt: iso(now - hour),
    },
  );
  lab.app(
    'unread',
    'no-answer',
    {},
    {
      complete: false,
      appStatus: 'unavailable',
      devices: { complete: false, pages: 0, rows: [], error: { message: 'No answer' } },
    },
  );
  return lab;
}

test('Overview, App reports and the application pages show the same numbers', (t) => {
  const lab = everyKind(t),
    { apps, deviceStatus, run } = pages(lab),
    applications = (rows) =>
      rows
        .flatMap((row) => row.applications || [])
        .map(({ id, appIds, collectedAt, figures }) => ({ id, appIds, collectedAt, figures }));
  assert.deepEqual(applications(deviceStatus), applications(apps));
  assert.deepEqual(Object.fromEntries(applications(apps).map(({ id, appIds }) => [id, appIds])), {
    pair: ['install', 'update'],
    optional: ['choice'],
    first: ['shared'],
    second: ['shared', 'shared-update'],
    staged: ['assigned'],
    'taken-over': ['taken-over'],
    unread: ['no-answer'],
  });
  for (const { id, appIds, figures, collectedAt } of applications(apps))
    assert.deepEqual(
      run(`applicationDeviceStatus('${id}')`),
      figures && { ...figures, collectedAt, deployments: appIds.length },
      'application page of ' + id,
    );
  const total = run('figuresTotal(reportRows(reportingData().apps))'),
    [, , note, href] = run('homeFigures()').at(-1);
  assert.match(
    note,
    new RegExp(
      `^${total.installed} of ${total.reporting} reported results installed · ${total.failed} failed · .* · 1 app not counted`,
    ),
  );
  assert.equal(href, '#reporting?overview=installations');
  assert.match(
    run('reportingAnswerMarkup(reportingData())'),
    new RegExp(`<h2>${total.installed} of ${total.reporting} reported results are installed</h2>`),
  );
});

test('Overview and the Applications list count a device with several users like the reports', (t) => {
  const lab = fixture(t),
    rows = (deviceId, ...results) =>
      results.map((result, index) => ({
        ...reported({ [deviceId]: result })[0],
        userId: 'user-' + index,
      })),
    show = (devices) => {
      lab.app('app', 'app', null);
      lab.app('app', 'app', {}, { devices: { complete: true, pages: 1, rows: devices } });
      const automation = new StatusAutomation(lab.store, {
          deviceReporting: lab.service,
          now: () => now,
        }),
        attention = new Attention(lab.store, { statusAutomation: automation, now: () => now });
      return {
        overview: attention.forTenant('lab').find(({ kind }) => kind === 'failures')?.title,
        list: pages(lab).run("applicationDeviceStatus('app')").failed,
      };
    };
  // The update waits for one user and failed for the other: nothing is certain.
  const mixed = rows('mixed', 'failed 0x80070642', 'failed 0x80070070');
  assert.equal(classifyFailure({ errorHex: '0x80070642' }).class, 'waiting');
  assert.deepEqual(show(mixed), { overview: undefined, list: 0 });
  assert.deepEqual(show([...mixed, ...rows('failed', 'failed 0x80070070', 'failed 0x80070070')]), {
    overview: 'Installation failing on 1 device',
    list: 1,
  });
  // The other deployment of the same version has an alert that reads differently.
  lab.app('app', 'update', { failed: 'failed 0x80070070' }, { updatesOnly: true });
  const automation = new StatusAutomation(lab.store, {
      deviceReporting: lab.service,
      now: () => now,
    }),
    attention = new Attention(lab.store, { statusAutomation: automation, now: () => now });
  assert.deepEqual(
    attention
      .forTenant('lab')
      .filter(({ kind }) => kind === 'failures')
      .map(({ title }) => title)
      .sort(),
    ['Installation failing on 1 device', 'Update failing on 1 device'],
  );
});

test('the figure, the rows behind it and the reasons count the same devices', (t) => {
  const { run } = pages(everyKind(t)),
    total = run('figuresTotal(reportRows(reportingData().apps))');
  assert.equal(
    parts.reduce((sum, part) => sum + total[part], 0),
    total.reporting,
    'every reporting device is in exactly one figure',
  );
  assert.equal(total.applications, 6);
  assert.equal(total.unread, 1);
  run('reportingViewState().showPrevious = true');
  const html = run('reportRowsMarkup(reportingData())'),
    [counted, ...left] = html.split('report-section-row'),
    failed = cells(counted).reduce((sum, [, value]) => sum + Number(value), 0);
  assert.equal(failed, total.failed);
  assert.deepEqual(
    left.map((section) => [
      section.match(/>([^<]+) · not counted above</)[1],
      cells(section).map(([id]) => id),
    ]),
    [
      ['The newest report could not be read', ['no-answer']],
      ['Previous versions', ['previous', 'uploaded']],
    ],
  );
  // A result at the top leads to the applications that make up its number, and to no other.
  for (const part of parts) {
    run(`Object.assign(reportingViewState(), { show: '${part}' })`);
    const ids = cells(run('reportRowsMarkup(reportingData())')).map(([id]) => id),
      wanted = run(
        `reportRows(reportingData().apps).filter((row) => row.figures?.${part}).map((row) => row.appIds[0])`,
      );
    assert.deepEqual(ids.toSorted(), wanted.toSorted(), part);
  }
  const problems = run('reportProblems(reportRows(reportingData().apps))');
  assert.equal(
    problems.reduce((sum, { devices }) => sum + devices, 0),
    total.failed,
  );
});

test('a device whose user did not choose an optional app needs no work', (t) => {
  const { apps } = pages(everyKind(t)),
    [optional] = apps.find((app) => app.appId === 'choice').applications;
  assert.deepEqual(
    [optional.figures.notChosen, optional.figures.notInstalled, optional.figures.failed],
    [2, 0, 1],
  );
  assert.deepEqual(
    optional.reasons.map(({ title, devices }) => [title, devices]),
    [['Intune gave no reason', 1]],
  );
  // A group that must have the app, or an assignment list that was not read, makes it a gap again.
  for (const assignments of [
    { complete: true, rows: [{ intent: 'available' }, { intent: 'required' }] },
    { complete: false, rows: [{ intent: 'available' }] },
  ]) {
    const lab = fixture(t);
    lab.app('x', 'x', { a: 'notInstalled' }, { assignments });
    assert.deepEqual(
      parts.filter((part) => lab.service.dashboard('lab').apps[0].figures[part]),
      ['notInstalled'],
    );
  }
});

test('a reason names the cause and one next step, and its list holds exactly its devices', (t) => {
  const lab = fixture(t);
  lab.app('x', 'x', {
    a: 'failed 0x80070070',
    b: 'failed 0x80070070',
    c: 'failed 0x800705B4',
    d: 'failed 0x8000BEEF',
    e: 'failed',
    f: 'pendingInstall',
    g: 'installed',
  });
  const detail = lab.service.detail('lab', 'x');
  assert.deepEqual(
    detail.failureReasons.map(({ waiting, title, devices }) => [waiting, title, devices]),
    [
      [false, classifyFailure({ errorHex: '0x80070070' }).title, 2],
      [false, classifyFailure({ errorHex: '0x800705B4' }).title, 1],
      [false, 'Intune reported code 0x8000BEEF', 1],
      [false, 'Intune gave no reason', 1],
      [true, 'Waiting for the device', 1],
    ],
  );
  for (const { id, title, explanation, nextStep, devices } of detail.failureReasons) {
    assert.ok(explanation && nextStep, title);
    assert.equal(detail.devices.rows.filter((row) => row.reason === id).length, devices, title);
  }
  assert.equal(detail.devices.rows.filter((row) => row.reason).length, 6);
});

test('the number beside a reason is the number of devices or applications behind its button', async (t) => {
  const lab = everyKind(t);
  // Device a counts under the full disk of the installation, although its update also failed.
  lab.app('overlap', 'overlap', { a: 'failed 0x80070070', b: 'installed' });
  lab.app(
    'overlap',
    'overlap-update',
    { a: 'failed 0x800705B4', b: 'failed 0x800705B4' },
    { updatesOnly: true },
  );
  lab.app('disk', 'disk', { a: 'failed 0x80070015', b: 'failed 0x80070015', c: 'installed' });
  const { run } = pages(lab),
    problems = [
      ...run('reportProblemsMarkup(reportingData())').matchAll(/<tr><td>[\s\S]*?<\/tr>/g),
    ].map(([row]) => [
      Number(row.match(/report-number">(\d+)</)[1]),
      row.match(/<button[^>]*(?:data-report-open|data-report-problem)[^>]*>[^<]+/)[0],
    ]);
  assert.ok(problems.some(([, control]) => control.endsWith('Show devices')));
  assert.ok(problems.some(([, control]) => control.endsWith('Show applications')));
  for (const [devices, control] of problems) {
    await press(run, control);
    if (control.endsWith('Show devices')) {
      const list = deviceList(run);
      assert.equal(list.count, `${devices} device${devices === 1 ? '' : 's'}`, control);
      assert.equal(list.devices.length, devices, control);
    } else {
      const counted = run(
        `reportRows(reportingData().apps).filter((row) => reportMatches(row, reportingViewState()))
           .flatMap((row) => row.reasons.filter(({ id }) => id === reportingViewState().reason))`,
      );
      assert.equal(
        counted.reduce((sum, reason) => sum + reason.devices, 0),
        devices,
        control,
      );
      await press(run, control);
    }
  }
  // The report of one of two deployments does not explain the figures of both.
  const actions = Object.fromEntries(
    [
      ...run('reportRowsMarkup(reportingData())').matchAll(
        /<tr data-reporting-row="([^"]+)"[\s\S]*?<\/tr>/g,
      ),
    ].map(([row, id]) => [id, row.match(/data-report-open="([^"]+)"[^>]*>([^<]+)/)?.slice(1)]),
  );
  assert.deepEqual(actions.overlap, ['overlap', 'Open report']);
  assert.deepEqual(actions.disk, ['disk', 'See why']);
});

test('the Devices tab, its filters and its CSV hold the devices that the figures count', async (t) => {
  const lab = fixture(t);
  lab.app(
    'x',
    'x',
    {},
    {
      assignments: { complete: true, rows: [{ intent: 'available', target: {} }] },
      devices: {
        complete: true,
        pages: 1,
        rows: [
          ...reported({
            a: 'installed',
            b: 'failed 0x80070643',
            c: 'uninstallFailed',
            d: 'notInstalled',
            e: 'pendingInstall',
          }),
          // Two users of one device contradict each other, and one result names no device.
          ...reported({ f: 'installed' }),
          ...reported({ f: 'failed 0x80070643' }),
          ...reported({ '': 'failed 0x80070643' }),
        ],
      },
    },
  );
  const { run } = pages(lab),
    figures = lab.service.dashboard('lab').apps[0].figures;
  await press(run, 'data-report-open="x"');
  const html = run('shown.html'),
    options = [
      ...html
        .match(/id="report-device-state">([\s\S]*?)<\/select>/)[1]
        .matchAll(/value="(\w+)">([^<]+)/g),
    ].map(([, value, label]) => [value, label]);
  assert.deepEqual(options, run('figureParts'), 'the filter offers the names of the figures');
  assert.equal(deviceList(run).count, '6 devices in 7 rows and 1 result without a device');
  assert.equal(deviceList(run).devices.length, 8);
  for (const [part] of options) {
    run(`$('#report-device-state').value = '${part}'; $('#report-device-state').onchange()`);
    const { count, devices } = deviceList(run);
    assert.equal(parseInt(count), figures[part], part);
    assert.equal(new Set(devices).size, figures[part], part);
    assert.ok(!devices.includes(''), 'a result without a device is in no figure');
  }
  // Each row shows the result of its device, and beside it what this user reported.
  const own = [...html.matchAll(/<tr data-device-report-index[\s\S]*?<\/tr>/g)].map(([row]) => row);
  assert.match(own[3], />Not chosen by the user<.*Reported: Not installed</);
  assert.match(own[5], />Unknown<.*Reported: Installed</);
  assert.match(own[6], />Unknown<.*Reported: Install failed</);
  assert.match(own[7], />Not counted<.*Reported: Install failed</);
});

test('the catalogue explains a full disk and a timeout', () => {
  const { entries } = JSON.parse(
    readFileSync(new URL('../catalog/update-failure-classes.json', import.meta.url), 'utf8'),
  );
  for (const [id, code] of [
    ['windows-112', '0x80070070'],
    ['windows-1460', '0x800705B4'],
  ]) {
    assert.ok(entries.some((entry) => entry.id === id));
    assert.equal(classifyFailure({ errorHex: code }).entryId, id);
  }
});

test('every state of App reports says what is known and offers at most one main action', (t) => {
  const lab = fixture(t),
    answer = (values = '') => {
      const { run } = pages(lab);
      return run(`${values}; reportingAnswerMarkup(reportingData())`);
    },
    main = (html) => (html.match(/class="(?:button )?primary"/g) || []).length;
  const nothing = answer();
  assert.match(nothing, /Nothing is deployed yet/);
  assert.match(nothing, /Open Catalogue/);
  assert.equal(main(nothing), 1);
  assert.equal(main(answer("currentUser.role = 'viewer'")), 0);

  lab.app('x', 'x', null);
  const off = answer('state.statusAutomation = { enabled: false }');
  assert.match(off, /No device has reported yet<.*Automatic collection is off/);
  assert.match(off, /Turn on automatic collection/);
  assert.equal(main(off), 1);
  const on = answer('state.statusAutomation = { enabled: true }');
  assert.match(on, /reads the first reports automatically/);
  assert.equal(main(on), 0);

  lab.app('x', 'x', {});
  assert.match(answer(), /<h2>No device has reported yet<.*Across 1 application\.</);
  lab.app('x', 'x', { a: 'installed' });
  assert.match(answer(), /<h2>1 of 1 reported result is installed</);
  // An unknown result is not a missing installation.
  lab.app('x', 'x', { a: 'unknown' });
  assert.match(answer(), /<h2>0 of 1 reported result is installed</);
  lab.app(
    'x',
    'x',
    {},
    {
      appStatus: 'unavailable',
      devices: { complete: false, rows: [], error: { message: 'No answer' } },
    },
  );
  const unread = answer();
  assert.match(unread, /<h2>The newest reports could not be read</);
  assert.match(unread, /1 application is not counted, because the newest report could not be read/);
  assert.doesNotMatch(unread, /chart-bar/);
});

test('a customer without a connection is told how to get one', () => {
  const context = vm.createContext({ esc, tenantId: 'local' });
  vm.runInContext(consoleFormatSource + browserSource('device-reporting-ui.js'), context);
  const notice = () => vm.runInContext("reportConnectionNotice('see reports')", context);
  assert.match(notice(), /No connected customer selected.*Open Customers/);
  context.tenantId = 'lab';
  assert.match(notice(), /Intune is not connected.*to see reports.*Connect to Intune/);
});

/** App reports with hand-made apps. Requests to Intune answer when the test says so. */
function collecting(apps, role = 'admin') {
  const id = (n) => `00000000-0000-4000-8000-00000000000${n}`,
    dashboard = {
      apps: apps.map((app, index) => ({
        appId: id(index),
        name: `App ${index}`,
        collectedAt: iso(now - (30 + index) * hour),
        collectionFreshness: 'stale',
        latestRunStatus: 'completed',
        summary: {},
        figures: null,
        applications: [{ id: `app-${index}`, appIds: [id(index)], figures: null, reasons: [] }],
        ...app,
      })),
    },
    requests = [],
    drawn = [],
    context = vm.createContext({
      esc,
      dashboard,
      requests,
      drawn,
      clock: now,
      tenantId: 'lab',
      page: 'reporting',
      currentUser: { role },
      state: { tenant: { directoryId: 'directory' }, publication: [], statusAutomation: null },
      lastFullRefresh: { at: now },
      perform: (action) => action(),
      clearTimeout() {},
      consoleCanReplaceView: () => true,
    });
  vm.runInContext(consoleFormatSource + browserSource('device-reporting-ui.js'), context);
  vm.runInContext(
    `Date.now = () => clock;
     const drawReportingForReal = drawReporting;
     drawReporting = (focus) => drawn.push([reportCollectControl(reportingData().apps, reportingViewState().batch).note, focus]);
     scoped = (path, method, body) => method
       ? new Promise((accept, refuse) => requests.push({ path, method, body, accept, refuse }))
       : Promise.resolve(dashboard);
     deviceReportingDashboard = dashboard; deviceReportingScope = 'lab';
     deviceReportingDirectory = 'directory'; deviceReportingReadAt = clock;
     deviceReportingRefresh = lastFullRefresh`,
    context,
  );
  const run = (code) => vm.runInContext(code, context);
  return {
    id,
    dashboard,
    requests,
    drawn,
    run,
    control: () =>
      plain(run('reportCollectControl(reportingData().apps, reportingViewState().batch)')),
    page: () => run('reportingAnswerMarkup(reportingData())'),
    later: (ms) => (context.clock += ms),
    refreshed: () => (context.lastFullRefresh = { at: context.clock }),
  };
}

test('Collect new reports asks Intune for the two oldest reports and says how far it is', async () => {
  const view = collecting([{}, {}, {}, { reportCollectionPaused: true }]);
  assert.match(view.page(), /id="reporting-collect"[^>]*>Collect new reports<\/button>/);
  assert.doesNotMatch(view.control().action, / disabled/);
  assert.equal(
    view.control().note,
    '3 reports are older than 24 hours. The two oldest are collected first.',
  );

  const work = view.run('collectStaleReports(reportingViewState())');
  assert.deepEqual(
    plain(view.requests.map(({ path, method, body }) => ({ path, method, body }))),
    [2, 1].map((n) => ({
      path: `/deployments/${view.id(n)}/reporting/collect?background=1`,
      method: 'POST',
      body: { expectedDirectoryId: 'directory' },
    })),
  );
  assert.deepEqual(plain(view.drawn), [['Starting 2 collections…', '#reporting-collect-note']]);
  assert.match(view.control().action, / disabled/);
  // A second click while it runs asks for nothing.
  await view.run('collectStaleReports(reportingViewState())');
  assert.equal(view.requests.length, 2);

  view.later(1000);
  for (const n of [1, 2]) view.dashboard.apps[n].latestRunStatus = 'running';
  for (const { accept } of view.requests) accept({});
  await work;
  assert.equal(view.control().note, 'Collecting 2 reports · 0 finished.');
  view.dashboard.apps[2].latestRunStatus = 'completed';
  view.dashboard.apps[2].collectionFreshness = 'fresh';
  assert.equal(view.control().note, 'Collecting 2 reports · 1 finished.');
  assert.match(view.control().action, / disabled/, 'the third report waits for this collection');
  // A run that could read nothing ends as partial. That is not a collected report.
  view.dashboard.apps[1].latestRunStatus = 'partial';
  view.dashboard.apps[1].appStatus = 'unavailable';
  assert.equal(
    view.control().note,
    '1 of 2 reports collected. App 1: The report could not be collected. 1 report is older than 24 hours.',
  );
  assert.doesNotMatch(view.control().action, / disabled/);
});

test('a refused collection and figures from before the request are never called collected', async () => {
  const view = collecting([{}, {}]),
    work = view.run('collectStaleReports(reportingViewState())');
  view.later(1000);
  // Another read is under way, so the page still has the figures from before the request.
  view.run('deviceReportingLoading = true');
  view.requests[0].accept({});
  view.requests[1].refuse(Error('Two report collections are already running.'));
  await work;
  assert.equal(
    view.control().note,
    'Collecting 1 report · 0 finished. App 0: Two report collections are already running.',
  );
  view.run('deviceReportingLoading = false');
  view.dashboard.apps[1].collectionFreshness = 'fresh';
  await view.run('loadDeviceReporting()');
  assert.equal(
    view.control().note,
    '1 of 2 reports collected. App 0: Two report collections are already running. 1 report is older than 24 hours.',
  );
});

test('Collect new reports is off with the reason beside it, and hidden for viewers', async () => {
  for (const [apps, reason] of [
    [[{ collectionFreshness: 'fresh' }], 'No report is older than 24 hours.'],
    [[{ versionStatus: 'superseded' }], 'No report is older than 24 hours.'],
    [[{ latestRunStatus: 'running' }], 'The older reports are being collected.'],
    [[{ reportCollectionPaused: true }], 'Collection is paused for the older reports.'],
    [
      [{ summary: { available: false }, latestRunStatus: 'failed' }],
      'Use Try again for a report that could not be read.',
    ],
  ]) {
    const view = collecting(apps);
    assert.match(view.control().action, / disabled/);
    assert.equal(view.control().note, reason);
    await view.run('collectStaleReports(reportingViewState())');
    assert.equal(view.requests.length, 0);
  }
  const viewer = collecting([{}], 'viewer');
  assert.doesNotMatch(viewer.page(), /reporting-collect|older than/);
  await viewer.run('collectStaleReports(reportingViewState())');
  assert.equal(viewer.requests.length, 0);
});

test('App reports reads its figures again after every refresh of the console', () => {
  const view = collecting([{ collectionFreshness: 'fresh' }]);
  view.run(
    `loads = 0; loadDeviceReporting = () => { loads++; deviceReportingReadAt = clock; deviceReportingRefresh = lastFullRefresh; };
     bindReportingAppRoute = bindReportMenus = () => {}; $ = () => ({ addEventListener() {} });
     bindDeviceReporting()`,
  );
  assert.equal(view.run('loads'), 0);
  // The time of the collection is the same. A failed run or a deleted report still shows.
  view.later(15_000);
  view.refreshed();
  view.run('bindDeviceReporting()');
  assert.equal(view.run('loads'), 1);
  view.run('bindDeviceReporting()');
  assert.equal(view.run('loads'), 1);
  // A clock that went back does not hide a refresh.
  view.later(-60_000);
  view.refreshed();
  view.run('bindDeviceReporting()');
  assert.equal(view.run('loads'), 2);
  // A dialog has shown a newer report.
  view.run('deviceReportingRefresh = null; bindDeviceReporting()');
  assert.equal(view.run('loads'), 3);
});

test('the four results that need no work have looks of their own', () => {
  const css = readFileSync(new URL('../public/report-charts.css', import.meta.url), 'utf8'),
    page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'),
    looks = ['unknown', 'notInstalled', 'notChosen', 'notApplicable'].map(
      (key) => css.match(new RegExp(`\\.chart-${key} \\{([^}]+)\\}`))[1],
    );
  assert.equal(new Set(looks).size, 4);
  for (const [, pattern] of looks.join('').matchAll(/url\('#([\w-]+)'\)/g))
    assert.ok(page.includes(`id="${pattern}"`), pattern);
});

test('the Devices tab of an application lists the deployments behind its figures', (t) => {
  const lab = fixture(t),
    newer = { createdAt: iso(now - hour) };
  // An uploaded version waits for its assignment; its older copy still holds the installations.
  lab.app('staged', 'live', { a: 'installed' });
  lab.app('staged', 'next', { b: 'failed 0x80070643' }, { isAssigned: false, ...newer });
  // A pilot and the version before it are both assigned.
  lab.app('pilot', 'broad', { a: 'failed 0x80070643', b: 'installed' });
  lab.app('pilot', 'first', { c: 'installed' }, newer);
  // An existing Intune app that was linked to a profile has no publication.
  lab.app('linked', 'unused', null);
  lab.store.remove('publication', 'linkedunused');
  lab.store.put('deploymentLink', {
    id: 'link',
    tenantId: 'lab',
    directoryId: 'directory',
    recipeId: 'linked',
    appId: 'own-app',
  });
  lab.app(null, 'own-app', { a: 'installed', d: 'installed' });
  lab.app('gone', 'missing', { a: 'installed' }, { appStatus: 'missing', isAssigned: null });
  lab.app('new', 'no-report', null);
  const { apps, run } = pages(lab);
  run('lastFullRefresh = { at: 0 }');
  const shown = (id) => {
      const html = run(`applicationDevices(state.recipe.find((recipe) => recipe.id === '${id}'))`);
      return {
        deployments: [...html.matchAll(/data-action="device-report" data-id="([^"]+)"/g)]
          .map(([, appId]) => appId)
          .toSorted(),
        headlines: [...html.matchAll(/(\d+) of (\d+) reporting devices? installed/g)].map(
          ([, installed, reporting]) => [Number(installed), Number(reporting)],
        ),
        html,
      };
    },
    counted = new Map(
      apps
        .flatMap((app) => app.applications || [])
        .map((application) => [application.id, application]),
    );
  for (const [id, appIds] of Object.entries({
    staged: ['live'],
    pilot: ['broad', 'first'],
    linked: ['own-app'],
  })) {
    assert.deepEqual(shown(id).deployments, appIds, id);
    assert.deepEqual(counted.get(id).appIds.toSorted(), appIds, id);
  }
  assert.deepEqual(shown('staged').headlines, [[1, 1]]);
  assert.deepEqual(shown('linked').headlines, [[2, 2]]);
  assert.equal(counted.has('gone'), false);
  assert.deepEqual(shown('gone').deployments, []);
  assert.match(shown('gone').html, /No longer in Intune/);
  assert.deepEqual(shown('new').deployments, ['no-report']);
  assert.match(shown('new').html, /No installation report yet/);
});

test('a shared deployment counts only for the profiles in which it is current', (t) => {
  const lab = fixture(t);
  lab.app('a', 'v1', { x: 'failed 0x80070643' }, { isAssigned: false });
  lab.app('b', 'v1', null, { isAssigned: false });
  lab.app('b', 'v2', { y: 'installed' }, { createdAt: iso(now - hour) });
  const { run } = pages(lab),
    figures = (id) => {
      const { installed, failed, reporting } = run(`applicationDeviceStatus('${id}')`);
      return { installed, failed, reporting };
    };
  assert.deepEqual(figures('a'), { installed: 0, failed: 1, reporting: 1 });
  assert.deepEqual(figures('b'), { installed: 1, failed: 0, reporting: 1 });
  assert.match(
    run('reportingAnswerMarkup(reportingData())'),
    /<h2>1 of 2 reported results are installed</,
  );
});

test('an answer for App reports never changes what Overview has read by itself', async (t) => {
  const lab = fixture(t);
  lab.app('pair', 'update', { a: 'failed', b: 'failed' }, { updatesOnly: true });
  const older = pages(lab).apps;
  lab.app('pair', 'install', { a: 'installed', b: 'installed', c: 'installed' });
  const page = pages(lab),
    before = page.run('state.deviceStatus');
  page.run(`scoped = async () => (${JSON.stringify({ apps: older })});
    lastFullRefresh = { at: 0 }; page = 'overview'`);
  await page.run('void loadDeviceReporting()');
  await new Promise(setImmediate);
  assert.deepEqual(page.run('state.deviceStatus'), before);
  assert.equal(page.run("applicationDeviceStatus('pair')").reporting, 3);
});

test('a reason that the newest report no longer has shows no device, not every device', async (t) => {
  const lab = fixture(t);
  lab.app('x', 'x', { a: 'failed 0x80070070', b: 'installed' });
  const { run } = pages(lab),
    [link] = run('reportProblemsMarkup(reportingData())').match(/<button[^>]*report-reason[^>]*>/);
  lab.app('x', 'x', { a: 'installed', b: 'installed' });
  await press(run, link);
  assert.deepEqual(deviceList(run), { count: '0 devices', devices: [] });
  run("$('#report-device-clear').click()");
  assert.equal(deviceList(run).count, '2 devices');
});

test('without their profile, two apps count for themselves', (t) => {
  const lab = fixture(t);
  lab.app('x', 'v1', { a: 'installed' });
  lab.app('x', 'v2', { a: 'failed' }, { isAssigned: false });
  lab.store.remove('recipe', 'x');
  const { apps } = pages(lab);
  assert.deepEqual(
    apps
      .flatMap((app) => app.applications || [])
      .map(({ id, figures }) => [id, figures.installed, figures.failed])
      .toSorted(),
    [
      ['v1', 1, 0],
      ['v2', 0, 1],
    ],
  );
});

test('merged devices are read once for the same reports, and never for another customer', (t) => {
  const lab = fixture(t),
    { store, service } = lab,
    read = [],
    reportColumns = store.reportColumns.bind(store),
    figures = (tenant = 'lab') => {
      read.length = 0;
      const { apps } = service.dashboard(tenant);
      return apps.flatMap((app) => app.applications || []).map(({ figures }) => figures.installed);
    };
  store.reportColumns = (id, tenant) => {
    read.push(id);
    return reportColumns(id, tenant);
  };
  lab.app('pair', 'install', { a: 'installed', b: 'installed' });
  lab.app('pair', 'update', { a: 'installed', c: 'installed' }, { updatesOnly: true });
  assert.deepEqual([figures(), read.length], [[3], 2]);
  assert.deepEqual([figures(), read.length], [[3], 0]);

  // The same report row with a new collection is another report.
  lab.app('pair', 'update', { c: 'failed' }, { updatesOnly: true, collectedAt: iso(now) });
  assert.deepEqual([figures(), read.length], [[2], 2]);
  assert.deepEqual([figures(), read.length], [[2], 0]);

  // So is a corrected row with the times of the one before.
  lab.app('pair', 'update', { d: 'installed' }, { updatesOnly: true, collectedAt: iso(now) });
  assert.deepEqual([figures(), read.length], [[3], 2]);
  lab.app('pair', 'update', { c: 'failed' }, { updatesOnly: true, collectedAt: iso(now) });
  assert.deepEqual(figures(), [2]);

  // Another customer with the same apps, and then another directory of this one.
  store.put('tenant', { id: 'other', directoryId: 'second', connectionStatus: 'connected' });
  for (const kind of ['recipe', 'publication', 'deploymentTelemetry'])
    for (const row of store.all(kind, 'lab'))
      store.put(kind, {
        ...row,
        id: 'other' + row.id,
        tenantId: 'other',
        directoryId: 'second',
        recipeId: 'other' + row.recipeId,
        ...(row.devices ? { devices: { ...row.devices, rows: reported({ z: 'installed' }) } } : {}),
      });
  assert.deepEqual([figures('other'), read.length], [[1], 2]);
  assert.deepEqual([figures(), read.length], [[2], 0]);
  assert.equal(service.mergedParts.size, 2);
  store.put('tenant', { ...store.get('tenant', 'lab'), directoryId: 'moved' });
  assert.deepEqual(figures(), []);
  assert.equal(service.mergedParts.get('lab').size, 0, 'nothing stays from the directory before');
});

test('figures of a report that was replaced while they were merged are not kept', (t) => {
  const lab = fixture(t),
    { store, service } = lab,
    reportColumns = store.reportColumns.bind(store),
    update = (devices, values) =>
      lab.app('pair', 'update', devices, { updatesOnly: true, ...values }),
    figures = () => {
      const [{ figures }] = service.dashboard('lab').apps.flatMap((app) => app.applications || []);
      return [figures.installed, figures.failed];
    };
  lab.app('pair', 'install', { a: 'installed' });
  update({ b: 'failed' });
  let replaced = false;
  store.reportColumns = (id, tenant) => {
    if (!replaced) {
      replaced = true;
      update({}, { devices: { complete: false, pages: 0, rows: [] } });
    }
    return reportColumns(id, tenant);
  };
  assert.deepEqual(figures(), [1, 0], 'one answer can mix two moments');
  update({ b: 'failed' }, { collectedAt: iso(now) });
  assert.deepEqual(figures(), [1, 1]);
});

test('a report that belongs to two profiles names the larger number of deployments', async (t) => {
  const { run } = pages(everyKind(t));
  await press(run, 'data-report-open="shared"');
  assert.match(run('shown.html'), /This is one of 2 deployments of the application/);
});

test('the menu of a row belongs to its application, wherever the row is', (t) => {
  const { run } = pages(everyKind(t)),
    menus = () =>
      Object.fromEntries(
        [
          ...run('reportRowsMarkup(reportingData())').matchAll(
            /<tr data-reporting-row="([^"]+)"[\s\S]*?<\/tr>/g,
          ),
        ].map(([row, id]) => [id, row.match(/popovertarget="([^"]+)"/)[1]]),
      ),
    before = menus(),
    order = Object.keys(before);
  run("reportingViewState().sort = 'name-desc'");
  const after = menus();
  assert.notDeepEqual(Object.keys(after), order);
  assert.deepEqual(after, before);
});

test('an answer that is older than the last refresh of the console is read once more', async () => {
  const view = collecting([{}]);
  view.run(`answers = []; scoped = () => new Promise((accept) => answers.push(accept));
    void loadDeviceReporting()`);
  view.later(1000);
  view.refreshed();
  view.run('void loadDeviceReporting()');
  assert.equal(view.run('answers.length'), 1);
  view.later(1000);
  view.run('answers[0](dashboard)');
  await new Promise(setImmediate);
  assert.equal(view.run('answers.length'), 2);
  view.run('answers[1](dashboard)');
  await new Promise(setImmediate);
  assert.equal(view.run('answers.length'), 2);
  // A clock that goes back is no refresh.
  view.later(-60000);
  view.run('void loadDeviceReporting()');
  view.run('answers[2](dashboard)');
  await new Promise(setImmediate);
  assert.equal(view.run('answers.length'), 3);
});

test('a newer report that a dialog shows while the figures are read has them read once more', async () => {
  const view = collecting([{}]);
  view.run(`answers = []; scoped = () => new Promise((accept) => answers.push(accept));
    void loadDeviceReporting(); deviceReportingRefresh = null; answers[0](dashboard)`);
  await new Promise(setImmediate);
  assert.equal(view.run('answers.length'), 2);
  view.run('answers[1](dashboard)');
  await new Promise(setImmediate);
  assert.equal(view.run('answers.length'), 2);
  assert.equal(view.run('deviceReportingRefresh === lastFullRefresh'), true);
});

test('a read of the figures replaces what dialogs have read before it, not after it', async () => {
  const view = collecting([{}, {}]),
    latest = () => plain(view.run('[...deviceReportingLatest]'));
  view.run(`answers = []; scoped = () => new Promise((accept) => answers.push(accept));
    page = 'overview'; deviceReportingLatest.set('before', { run: 1 }).set('again', { run: 1 });
    void loadDeviceReporting(); deviceReportingRefresh = null;
    deviceReportingLatest.set('again', { run: 2 }); answers[0](dashboard)`);
  await new Promise(setImmediate);
  assert.deepEqual(latest(), [['again', { run: 2 }]]);
  view.run('void loadDeviceReporting(); answers[1](dashboard)');
  await new Promise(setImmediate);
  assert.deepEqual(latest(), []);
});

test('what a dialog has read about an app belongs to its customer and directory', () => {
  const view = collecting([{}]);
  view.run(`appId = dashboard.apps[0].appId;
    deviceReportingLatest.set(latestReportKey(appId), { seen: true })`);
  const seen = () => !!view.run('latestReport(appId).seen');
  assert.equal(seen(), true);
  // Another customer can have an app with the same ID.
  view.run("tenantId = deviceReportingScope = 'other'");
  assert.equal(seen(), false);
  view.run(`tenantId = deviceReportingScope = 'lab';
    state.tenant.directoryId = deviceReportingDirectory = 'new'`);
  assert.equal(seen(), false);
});

test('a repeated read that fails after the page was left is no page error, and is read again', async (t) => {
  const view = collecting([{}]),
    unhandled = [],
    note = (error) => unhandled.push(error);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  view.run(`answers = []; $ = () => null;
    scoped = () => new Promise((accept, refuse) => answers.push({ accept, refuse }));
    void loadDeviceReporting()`);
  view.refreshed();
  view.run('answers[0].accept(dashboard)');
  await new Promise(setImmediate);
  view.run(`page = 'overview'; answers[1].refuse(Error('No answer'))`);
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.deepEqual(unhandled, []);
  assert.equal(view.run('deviceReportingRefresh'), null);
});

test('a failed read stays visible on the page until a later one succeeds', async () => {
  const view = collecting([{}]),
    error = { textContent: '', hidden: true },
    other = {
      querySelectorAll: () => [],
      contains: () => true,
      focus() {},
    };
  view.run('(values) => Object.assign(globalThis, values)')({
    $: (selector) => (selector === '#reporting-error' ? error : other),
    document: { activeElement: null },
    date: String,
    agoPhrase: String,
    replaceConsoleResults() {},
    bindReportMenus() {},
  });
  view.run(
    `scoped = () => Promise.reject(Error('No answer')); drawReporting = () => drawReportingForReal('')`,
  );
  await view.run('loadDeviceReporting()');
  assert.deepEqual(error, {
    textContent: 'The newest figures could not be read. No answer',
    hidden: false,
  });
  view.run('drawReporting()');
  assert.equal(error.hidden, false, 'a filter or an earlier answer draws the page again');
  view.run(`title = () => ''; consoleRowMenu = () => ''; deviceReportingError = '<No answer>'`);
  assert.match(
    view.run('deviceReportingView()'),
    /<p id="reporting-error"[^>]*role="alert">&#60;No answer&#62;<\/p>/,
    'the page is opened again',
  );
  view.run('scoped = () => Promise.resolve(dashboard)');
  await view.run('loadDeviceReporting()');
  assert.equal(error.hidden, true);
});

test('an answer that arrives late waits while somebody uses the page, and keeps the focus', async () => {
  const view = collecting([{}, {}]),
    app = browserSource('app.js'),
    nodes = new Map(),
    timers = [],
    menu = { open: false },
    element = (selector) => {
      if (!nodes.has(selector))
        nodes.set(selector, {
          html: '',
          focused: 0,
          open: false,
          hidden: false,
          matches: () => false,
          querySelector: () => (menu.open ? {} : null),
          querySelectorAll: () => [],
          contains: (control) => selector === '#main' && control !== null,
          focus() {
            this.focused++;
          },
        });
      return nodes.get(selector);
    },
    control = (attributes, field = false) => ({
      id: '',
      getAttributeNames: () => Object.keys(attributes),
      getAttribute: (name) => attributes[name],
      closest: (selector) =>
        selector.startsWith('#reporting-answer') && !field
          ? { id: 'reporting-rows' }
          : selector === '[data-reporting-row]' && !field
            ? { dataset: { reportingRow: 'x' } }
            : field && selector.startsWith('input')
              ? {}
              : null,
    }),
    document = { hidden: false, activeElement: null };
  view.run('(values) => Object.assign(globalThis, values)')({
    document,
    $: element,
    CSS: { escape: String },
    date: String,
    agoPhrase: String,
    workspaceReady: true,
    setTimeout: (action) => timers.push(action),
    replaceConsoleResults: (root, html) => (root.html = html),
    bindReportMenus() {},
  });
  view.run(
    app.slice(
      app.indexOf('function consoleCanReplaceView('),
      app.indexOf('function consoleCanPollRefresh('),
    ) + 'drawReporting = drawReportingForReal; drawReporting()',
  );
  const page = () => element('#reporting-answer').html,
    arrive = async (name) => {
      view.dashboard.apps[0].name = name;
      Object.assign(view.dashboard.apps[0].applications[0], {
        figures: { reporting: name.length, installed: name.length },
      });
      timers.length = 0;
      await view.run('loadDeviceReporting()');
    },
    before = page();
  for (const [use, stop] of [
    [() => (menu.open = true), () => (menu.open = false)],
    [
      () => (document.activeElement = control({ 'data-field': 'search' }, true)),
      () => (document.activeElement = null),
    ],
  ]) {
    use();
    await arrive('New name');
    assert.equal(page(), before, 'nothing changes under the hands of a person');
    timers.shift()();
    assert.equal(page(), before);
    assert.equal(timers.length, 1, 'one timer waits');
    stop();
    timers.shift()();
    assert.match(page(), /8 reported results/);
    element('#reporting-answer').html = before;
  }
  // The control is found again by its part, its application and what it does.
  document.activeElement = control({ class: 'action', 'data-report-open': 'app' });
  await arrive('Another name');
  assert.match(page(), /12 reported results/);
  assert.equal(
    element('#reporting-rows [data-reporting-row="x"] [data-report-open="app"]').focused,
    1,
  );
});

test('29 of 100 installations are 29%, and 100% means every one', (t) => {
  for (const [installed, percent] of [
    [29, '29%'],
    [57, '57%'],
    [99, '99%'],
    [100, '100%'],
  ]) {
    const lab = fixture(t);
    lab.app(
      'x',
      'x',
      Object.fromEntries(
        Array.from({ length: 100 }, (_, n) => ['d' + n, n < installed ? 'installed' : 'unknown']),
      ),
    );
    assert.equal(pages(lab).run('homeFigures()').at(-1)[1], percent);
  }
});

test('a saved report of a removed app says so at the top', async (t) => {
  const lab = fixture(t);
  lab.app('x', 'x', { a: 'installed' }, { appStatus: 'missing', isAssigned: null });
  const { run } = pages(lab);
  await press(run, 'data-report-open="x"');
  const html = run('shown.html');
  assert.match(html.slice(0, html.indexOf('role="tablist"')), /Removed from Intune/);
});

test('the gap in a bar never covers a part of a few pixels', () => {
  const context = vm.createContext({ esc });
  vm.runInContext(consoleFormatSource, context);
  const gaps = (values, height) => {
    const figures = { reporting: Object.values(values).reduce((a, b) => a + b), ...values };
    return [
      ...vm
        .runInContext(`figuresBar(${JSON.stringify(figures)}, 'App', ${height})`, context)
        .matchAll(/chart-gap" x="([\d.]+)%"/g),
    ].map(([, x]) => Number(x));
  };
  // The gap lies on the end of the part before it, so only a wide part gets one.
  assert.deepEqual(gaps({ installed: 998, failed: 1, notInstalled: 1 }, 16), [99.8]);
  assert.deepEqual(gaps({ installed: 97, failed: 2, notInstalled: 1 }, 8), [97]);
  assert.deepEqual(gaps({ installed: 50, failed: 25, notInstalled: 25 }, 8), [50, 75]);
});
