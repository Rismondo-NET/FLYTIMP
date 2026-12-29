import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  browserSource as read,
  browserDeclarations,
  consoleFormatSource,
} from './browser-source.js';

function shell(role = 'admin') {
  const elements = new Map(),
    events = {};
  const $ = (key) => {
    if (key === 'dialog[open]') return $('#modal').open ? $('#modal') : null;
    if (!elements.has(key))
      elements.set(key, {
        isConnected: true,
        hidden: false,
        textContent: '',
        value: '',
        dataset: {},
        setAttribute(name, value) {
          this[name] = value;
        },
        matches() {
          return false;
        },
        getAttribute(name) {
          return this[name];
        },
        classList: { toggle() {} },
        focus() {
          c.document.activeElement = this;
        },
        scrollIntoView() {},
        click() {
          this.clicked = true;
        },
        addEventListener(name, callback) {
          this['on' + name] = callback;
        },
      });
    return elements.get(key);
  };
  const c = vm.createContext({
    $,
    navigator: { platform: 'MacIntel' },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener(name, callback) {
        events[name] = callback;
      },
    },
    document: { querySelector: () => null },
    location: { hash: '#overview' },
    tenantId: 'north',
    currentUser: { name: 'A <Name>', role, providerId: 'local' },
    workspaceReady: true,
    sessionEnding: false,
    state: {
      tenant: { id: 'north', name: 'North & Co', directoryId: 'directory' },
      recipe: [
        { id: 'x/a', name: '<Editor>', publisher: 'A & B', architecture: 'x64' },
        ...Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: 'Tool ' + i })),
      ],
    },
    tenants: [
      { id: 'north', name: 'North & Co' },
      { id: 'south', name: 'South <script>' },
    ],
    attentionData: { scope: 'north', summary: { critical: 1, warning: 1 } },
    isMsp: () => role === 'admin',
    canViewMspFleet: () => role !== 'viewer',
    customSourceScope: () => c.tenantId + ':' + c.state.tenant.directoryId,
    customSourcesCache: new Map(),
    modal(html) {
      $('#modal').open = true;
      $('#modal-body').innerHTML = html;
    },
    closeModal() {
      $('#modal').open = false;
    },
    setActivityExpanded(open, focus) {
      c.jobs = [open, focus];
    },
    loadCustomerWorkspace(...args) {
      c.switch = args;
      return true;
    },
    customSourceForm() {
      c.created = true;
    },
  });
  vm.runInContext(
    [
      browserDeclarations(read('app.js'), ['esc']),
      browserDeclarations(read('profile-ui.js'), ['profileLabel']),
      read('msp-ui.js').slice(
        read('msp-ui.js').indexOf('function mspDisplayLabel'),
        read('msp-ui.js').indexOf('const customerName'),
      ),
      read('application-page-ui.js').split('/** @typedef')[0],
      consoleFormatSource,
      read('workspace-ui.js'),
      read('console-shell-ui.js'),
    ].join('\n'),
    c,
  );
  const search = (value) => {
    const input = $('#console-query');
    input.value = value;
    input.oninput();
    return $('#console-results').innerHTML;
  };
  return { c, $, search, events };
}

test('the current section, attention count and group visibility follow the available tabs', () => {
  const { c } = shell();
  const menu = () => vm.runInContext("workspaceMenu(workspaceSection('application/x'))", c);
  assert.match(menu(), /data-section="applications" class="active" aria-current="page"/);
  assert.match(menu(), /aria-label="2 items need attention">2</);
  assert.equal((menu().match(/role="group"/g) || []).length, 3);
  vm.runInContext("for (const s of navigationSections) if (s.group === 'Software') s.pages=[]", c);
  assert.doesNotMatch(menu(), /Software|data-section="applications"/);
});

test('search starts with actions and pages, matches aliases and respects role and customer scope', () => {
  for (const role of ['admin', 'operator', 'viewer']) {
    const { c, $, search } = shell(role);
    c.updateConsoleAccount();
    assert.equal(
      $('#console-search-label').textContent,
      role === 'viewer' ? 'Search' : 'Search or run an action',
    );
    c.openConsoleSearch();
    const initial = $('#console-results').innerHTML;
    assert.match(initial, /Actions[^]*?Open jobs[^]*?Sign out[^]*?Pages[^]*?Overview/);
    assert.doesNotMatch(initial, /Tool 1|South/);
    assert.equal(initial.includes('Connect customer'), role === 'admin');
    assert.equal(initial.includes('Add a custom source'), role !== 'viewer');
    assert.equal(search('New source').includes('Add a custom source'), role !== 'viewer');
    assert.equal(search('certificate').includes('>HTTPS<'), role === 'admin');
    assert.equal(search('FLYTIMP Update').includes('Platform updates'), role === 'admin');
    assert.equal(search('API access').includes('API access'), role !== 'viewer');
    for (const word of ['webhook', 'webhooks']) assert.match(search(word), /Notifications/);
    for (const word of ['certif', 'permissions'])
      assert.equal(/data-result/.test(search(word)), role === 'admin', word);
    assert.match(search('lookup'), /#reporting\/device-lookup/);
    assert.doesNotMatch(search('no such match'), /data-result/);
    assert.match($('#console-search-status').textContent, /No results/);
    assert.match(search('editor'), /#application\/x%2Fa[^]*?&lt;Editor&gt;[^]*?A &amp; B/);
    assert.match(search('south'), /South &lt;script&gt;/);
    assert.doesNotMatch(search('south'), /<script>/);
    const many = search('Tool');
    assert.equal((many.match(/#application\//g) || []).length, 8);
    assert.match(many, /492 more/);
    assert.equal($('#console-matches').textContent, '500 results');
  }
});

test('account reports the known role and only offers the local password form for a local session', () => {
  const { c, $ } = shell('viewer');
  c.updateConsoleAccount();
  assert.equal($('#operator-access').textContent, 'Viewer · Local account');
  assert.match($('#account')['aria-label'], /A <Name>.*Viewer/);
  assert.equal($('#account-password').hidden, false);
  c.currentUser.providerId = 'unidentified';
  c.updateConsoleAccount();
  assert.equal($('#operator-access').textContent, 'Viewer');
  assert.equal($('#account-password').hidden, true);
});

function key($, key, target = $('#console-query'), options = {}) {
  let prevented = false;
  $('#console-finder').onkeydown({
    key,
    target,
    preventDefault() {
      prevented = true;
    },
    ...options,
  });
  return prevented;
}

test('search guards other dialogs and sign-out, cycles through the keyboard stops and opens the first match', () => {
  const { c, $, search } = shell('viewer');
  $('#shell').hidden = true;
  c.openConsoleSearch();
  assert.equal($('#modal-body').innerHTML, undefined);
  $('#shell').hidden = false;
  $('#modal').open = true;
  c.openConsoleSearch();
  assert.equal($('#modal-body').innerHTML, undefined);
  $('#modal').open = false;
  c.openConsoleSearch();
  const input = $('#console-query'),
    first = $('first'),
    last = $('last');
  $('#console-results').querySelectorAll = () => [first, last];
  for (const [name, from, to] of [
    ['ArrowDown', input, first],
    ['ArrowDown', first, last],
    ['ArrowDown', last, input],
    ['ArrowUp', input, last],
    ['ArrowUp', last, first],
    ['ArrowUp', first, input],
  ]) {
    assert.ok(key($, name, from));
    assert.equal(c.document.activeElement, to);
  }
  search('webhook');
  assert.equal(key($, 'Enter', input, { isComposing: true }), false);
  assert.equal(c.location.hash, '#overview');
  assert.ok(key($, 'Enter'));
  assert.equal(c.location.hash, '#notifications');
  c.openConsoleSearch();
  key($, 'Escape');
  assert.equal($('#modal').open, false);
});

test('modified links stay native and the existing job, customer and sign-out controls do the work', async () => {
  const { c, $, search } = shell();
  c.openConsoleSearch();
  assert.match(search('south'), /#overview\?workspace=south/);
  const target = { closest: () => ({ matches: () => true, getAttribute: () => 0 }) };
  for (const modifier of ['ctrlKey', 'metaKey'])
    $('#console-results').onclick({
      target,
      [modifier]: true,
      preventDefault() {
        assert.fail('native link prevented');
      },
    });
  assert.equal(c.switch, undefined);
  key($, 'Enter');
  assert.equal(c.switch[0], 'south');
  assert.equal(c.switch[1].customerHome, true);
  await new Promise((resolve) => setImmediate(resolve));
  for (const action of ['connect customer', 'open jobs', 'sign out']) {
    c.openConsoleSearch();
    search(action);
    key($, 'Enter');
    assert.equal($('#modal').open, false);
  }
  assert.equal($('#add-customer').clicked, true);
  assert.deepEqual(c.jobs, [true, true]);
  assert.equal($('#logout').clicked, true);
});

test('a failed source read offers a retry without exposing the server error', async () => {
  const { c, $, search } = shell();
  let calls = 0;
  c.loadCustomSources = async () => {
    if (!calls++) throw Error('private identifier');
  };
  c.openConsoleSearch();
  search('add a custom source');
  key($, 'Enter');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal($('#console-retry').hidden, false);
  assert.equal(
    $('#console-search-status').textContent,
    'Could not load custom sources for North & Co.',
  );
  await $('#console-retry').onclick();
  assert.equal(c.created, true);
  assert.equal($('#modal').open, false);
});
for (const reason of ['close', 'replace', 'switch', 'change directory'])
  test('a late source read is discarded after ' + reason, async () => {
    const { c, $, search } = shell();
    const pending = Promise.withResolvers();
    c.loadCustomSources = () => pending.promise;
    c.openConsoleSearch();
    search('add a custom source');
    key($, 'Enter');
    if (reason === 'close') key($, 'Escape');
    if (reason === 'replace') $('#console-query').isConnected = false;
    if (reason === 'switch') c.tenantId = 'south';
    if (reason === 'change directory') c.state.tenant.directoryId = 'new';
    pending.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(c.created, undefined);
    assert.equal(c.location.hash, '#overview');
  });

test('customer load failures leave search in place with a working retry', async () => {
  const { c, $, search } = shell();
  let attempts = 0;
  c.loadCustomerWorkspace = async () => {
    if (!attempts++) throw Error('internal ID');
    return true;
  };
  c.openConsoleSearch();
  search('South');
  key($, 'Enter');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal($('#modal').open, true);
  assert.equal($('#console-search-status').textContent, 'Could not open South <script>.');
  assert.equal($('#console-retry').hidden, false);
  await $('#console-retry').onclick();
  assert.equal(attempts, 2);
  assert.equal($('#modal').open, false);
});

test('Ctrl+K and Cmd+K open search only in the ready workspace, and the account popover returns focus', () => {
  const { c, $, events } = shell();
  events.DOMContentLoaded();
  assert.equal($('#console-search kbd').textContent, '⌘K');
  for (const modifier of ['ctrlKey', 'metaKey']) {
    let prevented = 0;
    const event = {
      key: 'K',
      [modifier]: true,
      preventDefault() {
        prevented++;
      },
    };
    c.workspaceReady = false;
    events.keydown(event);
    assert.equal(prevented, 0);
    c.workspaceReady = true;
    events.keydown(event);
    events.keydown(event);
    assert.equal(prevented, 1);
    assert.equal(c.document.activeElement, $('#console-query'));
    key($, 'Escape');
  }
  c.document.activeElement = c.document.body = {};
  $('#account-menu').ontoggle();
  assert.equal(c.document.activeElement, $('#account'));
});

test('the highlighted and announced result is the best name across groups and Enter opens it', () => {
  const { c, $, search } = shell();
  c.state.recipe = [
    { id: 'inner', name: 'Microsource' },
    { id: 'word', name: 'My source app' },
    { id: 'prefix', name: 'Source tools' },
    { id: 'office', name: 'Office' },
    { id: 'signal', name: 'Signal' },
  ];
  c.openConsoleSearch();
  for (const [text, expected] of [
    ['source', 'Source tools'],
    ['off', 'Office'],
    ['reports', 'App reports'],
    ['editor', ''],
    ['sig', 'Signal'],
  ]) {
    const html = search(text);
    const chosen = html.match(/<[^>]+data-default[^>]*>[^]*?<strong>([^<]+)<\/strong>/)?.[1] || '';
    assert.equal(chosen, expected, text);
    assert.equal((html.match(/data-default/g) || []).length, expected ? 1 : 0);
    assert.ok($('#console-choice').textContent.includes(expected));
  }
  const ranked = search('source');
  assert.ok(ranked.indexOf('Source tools') < ranked.indexOf('My source app'));
  assert.ok(ranked.indexOf('My source app') < ranked.indexOf('Microsource'));
  key($, 'Enter');
  assert.equal(c.location.hash, '#application/prefix');
  assert.match($('#modal-body').innerHTML, /aria-describedby="[^"]*console-choice/);
  assert.match(read('console-components.css'), /:has\(#console-query:focus\)[^{]*\[data-default\]/);
});
test('a customer name prefix outranks a contained page name and a word prefix outranks a substring', () => {
  const { c, $, search } = shell();
  c.state.recipe = [
    { id: 'inner', name: 'Miniport' },
    { id: 'word', name: 'New port' },
  ];
  c.tenants.push({ id: 'port', name: 'Portland' });
  c.openConsoleSearch();
  search('port');
  key($, 'Enter');
  assert.equal(c.switch[0], 'port');
});
test('field Enter never signs out for a partial name or hidden synonym, but still accepts the full name and explicit selection', async () => {
  const { c, $, search } = shell();
  for (const word of ['sig', 'out', 'log', 'off', 'logout', 'sign o']) {
    c.openConsoleSearch();
    const html = search(word);
    if (['log', 'off', 'logout'].includes(word)) assert.doesNotMatch(html, />Sign out</);
    key($, 'Enter');
    assert.equal($('#logout').clicked, undefined, word);
    await new Promise((resolve) => setImmediate(resolve));
    if ($('#modal').open) key($, 'Escape');
  }
  c.openConsoleSearch();
  assert.match(search('sign'), />Sign out</);
  assert.doesNotMatch($('#console-results').innerHTML, /data-default/);
  $('#console-results').onclick({
    target: { closest: () => ({ matches: () => false, getAttribute: () => 0 }) },
    preventDefault() {},
  });
  assert.equal($('#logout').clicked, true);
  $('#logout').clicked = false;
  c.openConsoleSearch();
  search('  SIGN OUT ');
  key($, 'Enter');
  assert.equal($('#logout').clicked, true);
});
for (const fails of [false, true])
  test(
    'Escape during a customer switch restores search focus and reports picker errors after ' +
      (fails ? 'failure' : 'success'),
    async () => {
      const { c, $, search } = shell();
      const switching = Promise.withResolvers(),
        notices = [];
      c.toast = (...args) => notices.push(args);
      c.loadCustomerWorkspace = () => switching.promise;
      c.openConsoleSearch();
      search('south');
      key($, 'Enter');
      key($, 'Escape');
      c.document.activeElement = c.document.body = {};
      if (fails) switching.reject(Error('Customer unavailable'));
      else switching.resolve(true);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(notices, fails ? [['Customer unavailable', true]] : []);
      assert.equal(c.document.activeElement, $('#console-search'));
      assert.equal($('#modal').open, false);
    },
  );
test('the phone bar keeps the current customer, and the breadcrumb truncates the name before the page', () => {
  const style = read('console-components.css'),
    nav = read('ux-finish.css');
  assert.match(nav, /aside:not\(\.ux-nav-open\)\s*> :not\([^)]*\.workspace-breadcrumb/);
  assert.match(nav, /\.workspace-breadcrumb\s*> :not\(#customer-picker\)\s*\{\s*display: none/);
  assert.match(style, /#customer-name\s*\{[^}]*text-overflow: ellipsis/);
  assert.match(style, /#customer-picker\s*\{[^}]*flex: 0 9999 auto/);
  assert.match(style, /\.workspace-breadcrumb\s*\{[^}]*display: flex/);
});
test('narrow styles keep the focused account control visible until the header controls move', () => {
  assert.match(
    read('workspace.css'),
    /\.workspace > header:not\(:has\(#console-search\)\)\s*\{\s*display: none/,
  );
});

test('desktop rail follows saved and cross-tab choices and works with storage blocked', () => {
  const { c, $, events } = shell();
  const writes = [];
  c.localStorage = {
    getItem: (key) => (key === 'flytimp-sidebar' ? 'rail' : null),
    setItem: (...args) => writes.push(args),
  };
  events.DOMContentLoaded();
  const control = $('#sidebar-toggle');
  assert.equal(control['aria-expanded'], 'false');
  control.onclick();
  assert.equal(control['aria-expanded'], 'true');
  assert.deepEqual(writes, [['flytimp-sidebar', 'expanded']]);
  events.storage({ key: 'flytimp-sidebar', newValue: 'rail' });
  assert.equal(control['aria-expanded'], 'false');
  events.storage({ key: null, newValue: null });
  assert.equal(control['aria-expanded'], 'true');
  const blocked = shell();
  blocked.events.DOMContentLoaded();
  blocked.$('#sidebar-toggle').onclick();
  assert.equal(blocked.$('#sidebar-toggle')['aria-expanded'], 'false');
});

test('navigation keeps its row floor, labelled rail, drawer and forced colour marker', () => {
  const css = read('workspace.css');
  assert.match(css, /grid-template-columns: 88px minmax\(0, 1fr\)/);
  assert.doesNotMatch(css, /nav\[aria-label='Main navigation'\] a\s*\{[^}]*min-height: 34px/);
  assert.match(css, /nav\[aria-label='Main navigation'\] a\s*\{[^}]*min-height: 40px/);
  assert.match(css, /#nav-drawer[^{}]* a\s*\{[^}]*min-height: 44px/);
  assert.match(css, /forced-colors: active[^}]*border-inline-start: 3px solid Highlight/);
  assert.match(css, /:has\(#nav-drawer\[open\]\)[^{]*\{[^}]*overflow: hidden/);
  assert.match(read('index.html'), /<dialog\s+id="nav-drawer"/);
});

/** The shell at 701 to 900 px with a working drawer. `cross` crosses a breakpoint. */
function drawerShell() {
  const { c, $, events } = shell();
  const queries = { 900: true, 700: false },
    listeners = { 900: [], 700: [] };
  c.window.matchMedia = (query) => {
    const width = query.includes('900px') ? 900 : 700;
    return {
      get matches() {
        return queries[width];
      },
      addEventListener: (_name, listener) => listeners[width].push(listener),
    };
  };
  const cross = (width, matches) => {
    queries[width] = matches;
    for (const listener of listeners[width]) listener();
  };
  const drawer = $('#nav-drawer'),
    nav = $('#workspace-navigation'),
    control = $('#sidebar-toggle');
  const writes = [];
  c.localStorage = { getItem: () => 'expanded', setItem: (...args) => writes.push(args) };
  Object.assign(drawer, {
    open: false,
    append(item) {
      item.parentElement = this;
    },
    after(item) {
      item.parentElement = $('.shell > aside');
    },
    showModal() {
      this.open = true;
      $('#nav-close').focus();
    },
    close() {
      this.open = false;
    },
    getBoundingClientRect: () => ({ right: 320 }),
    closest: () => null,
  });
  return { c, $, events, drawer, nav, control, writes, cross };
}
test('compact expansion is temporary and dismissal restores navigation, focus and scroll access', () => {
  const { c, $, events, drawer, nav, control, writes } = drawerShell();
  events.DOMContentLoaded();
  assert.equal(control['aria-expanded'], 'false');
  for (const dismiss of [
    () => drawer.oncancel({ preventDefault() {} }),
    () => drawer.onclick({ target: drawer, clientX: 322 }),
    () => drawer.onclick({ target: { closest: () => true } }),
    () => $('#nav-close').onclick(),
  ]) {
    control.onclick();
    assert.equal(drawer.open, true);
    assert.equal(nav.parentElement, drawer);
    assert.equal(control['aria-expanded'], 'true');
    dismiss();
    assert.equal(drawer.open, false);
    assert.equal(nav.parentElement, $('.shell > aside'));
    assert.equal(c.document.activeElement, control);
    assert.equal(control['aria-expanded'], 'false');
  }
  assert.deepEqual(writes, []);
});

test('the drawer keeps Tab inside, closes at a breakpoint and allows Search', () => {
  const { c, $, events, drawer, control, cross } = drawerShell();
  const last = {
    focus() {
      c.document.activeElement = this;
    },
  };
  drawer.querySelectorAll = () => [{}, last];
  events.DOMContentLoaded();
  $('#menu-account').hidden = true;
  const tab = (shiftKey) => {
    let kept = false;
    drawer.onkeydown({ key: 'Tab', shiftKey, preventDefault: () => (kept = true) });
    return kept;
  };
  control.onclick();
  assert.equal(c.document.activeElement, $('#nav-close'));
  assert.equal(tab(true), true);
  assert.equal(c.document.activeElement, last);
  assert.equal(tab(false), true);
  assert.equal(c.document.activeElement, $('#nav-close'));
  assert.equal(tab(false), false);

  const other = {};
  let open = [drawer];
  c.$ = (key) =>
    key === 'dialog[open]'
      ? open[0]
      : key === 'dialog[open]:not(#nav-drawer)'
        ? open.find((dialog) => dialog !== drawer)
        : $(key);
  $('#shell').hidden = $('#shell').inert = false;
  assert.equal(c.consoleSearchAvailable(), true);
  open = [drawer, other];
  assert.equal(c.consoleSearchAvailable(), false);
  open = [other];
  assert.equal(c.consoleSearchAvailable(), false);
  c.$ = $;

  cross(900, false);
  assert.equal(drawer.open, false);
});

test('the rail shows a caption for every shortened label and rows keep 40 px in short windows', () => {
  const css = read('workspace.css');
  for (const [section, caption] of [
    ['applications', 'Apps'],
    ['rollouts', 'Rings'],
    ['reports', 'Reports'],
    ['automation', 'Automate'],
  ])
    assert.match(
      css,
      new RegExp(`data-section='${section}'\\]::after \\{\\s*content: '${caption}'`),
    );
  const heights = [...css.matchAll(/nav\[aria-label='Main navigation'\] a\s*\{([^}]*)\}/g)]
    .map((rule) => /min-height: (\d+)px/.exec(rule[1])?.[1])
    .filter(Boolean);
  assert.ok(heights.length && heights.every((height) => +height >= 40));
  assert.match(css, /forced-colors: active[\s\S]*?\n\s*\.brand-symbol \{\s*color: CanvasText/);
});

test('sign-in and console use the same appearance symbols', () => {
  const html = read('index.html'),
    symbols = [...html.matchAll(/class="appearance-icon"\s*><svg[^>]*>([\s\S]*?)<\/svg>/g)].map(
      (match) => match[1].replace(/\s+/g, ' ').trim(),
    );
  assert.equal(symbols.length, 6);
  assert.deepEqual(symbols.slice(0, 3), symbols.slice(3));
});

test('a link to another customer closes the drawer before it looks for open questions', () => {
  const source = read('app.js'),
    route = source.slice(source.indexOf("window.addEventListener('hashchange'"));
  assert.ok(route.indexOf('setWorkspaceMenu(false)') < route.indexOf('confirming ='));
  assert.ok(route.indexOf('setWorkspaceMenu(false)') > 0);
});
