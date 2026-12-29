import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  browserDeclarations,
  browserSource as read,
  consoleBadgeSource,
  consoleFormatSource,
} from './browser-source.js';

const hostile = '"><img src=x onerror=alert(1)>',
  directory = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
const customers = (count) => [
  { id: 'local', name: 'Local packaging', directoryId: null, connectionStatus: 'offline' },
  ...Array.from({ length: count - 1 }, (_, i) => ({
    id: 'c' + (i + 1),
    name: 'Customer ' + (i + 1),
    directoryId: directory(i + 1),
    connectionStatus: 'connected',
  })),
];

// The real picker with small elements in place of the page.
function picker(tenants, { homeScope = 'customer', page = 'overview' } = {}) {
  const elements = new Map(),
    calls = [];
  const element = (selector) => {
    if (!elements.has(selector))
      elements.set(selector, {
        selector,
        hidden: false,
        disabled: false,
        value: '',
        innerHTML: '',
        textContent: '',
        isOpen: false,
        style: { setProperty() {} },
        setAttribute(name, value) {
          this[name] = value;
        },
        addEventListener(name, handler) {
          this['on' + name] = handler;
        },
        matches(selector) {
          return selector === ':popover-open' && this.isOpen;
        },
        showPopover() {
          this.isOpen = true;
          this.onbeforetoggle?.({ newState: 'open' });
        },
        hidePopover() {
          this.isOpen = false;
          this.onbeforetoggle?.({ newState: 'closed' });
          this.ontoggle?.({ newState: 'closed' });
        },
        contains: (node) => !!node && node.within === selector,
        getBoundingClientRect: () => ({ left: 300, bottom: 48 }),
        querySelector: () => element('entry option'),
        querySelectorAll: () => c.options,
        focus() {
          c.document.activeElement = this;
        },
      });
    return elements.get(selector);
  };
  const c = vm.createContext({
    $: element,
    options: [],
    document: { body: {}, activeElement: null },
    window: { addEventListener() {} },
    tenants,
    page,
    homeScope,
    allAttentionUndrawn: false,
    homeAttentionScope: () => ({ showAll: c.homeScope === 'all' }),
    closeModal: () => calls.push(['closeModal']),
    render: () => calls.push(['render']),
    selectWorkspace: async (id, options) => {
      calls.push(['select', id, { ...options }]);
      return true;
    },
  });
  vm.runInContext(
    [
      consoleFormatSource,
      browserDeclarations(read('app.js'), ['esc']),
      consoleBadgeSource,
      /^function navigationIcon[^]*?^}/m.exec(read('workspace-ui.js'))[0],
      read('console-shell-ui.js'),
    ].join('\n'),
    c,
  );
  c.bindCustomerPicker();
  const show = (id) => c.showPickerCustomer(tenants.find((customer) => customer.id === id));
  show('local');
  const rows = () => element('#customer-options').innerHTML.match(/<button[^]*?<\/button>/g) || [];
  const search = (text) => {
    element('#customer-query').value = text;
    element('#customer-query').oninput();
    return rows();
  };
  const key = (name, target, extra = {}) => {
    const event = { key: name, target, preventDefault: () => (event.prevented = true), ...extra };
    c.customerPickerKeys(event);
    return !!event.prevented;
  };
  return { c, $: element, calls, rows, search, key, show, open: () => c.openCustomerMenu() };
}

test('the list shows name, directory ID, the active customer and only an unhealthy connection', () => {
  const list = customers(4);
  list[2].connectionStatus = 'error';
  list[3].connectionStatus = 'untested';
  const { $, rows, open, show } = picker(list);
  show('c1');
  assert.equal($('#customer-name').textContent, 'Customer 1');
  assert.equal($('#customer-picker')['aria-label'], 'Change customer, Customer 1');
  open();
  assert.equal($('#customer-picker')['aria-expanded'], 'true');
  assert.equal($('#customer-search').hidden, true, 'six customers or fewer need no search');
  const [local, active, failed, untested] = rows();
  assert.match(local, /aria-selected="false"[^]*Local packaging[^]*<small>No tenant<\/small>/);
  assert.doesNotMatch(local, /badge/);
  assert.match(active, /aria-selected="true" tabindex="0"[^]*#nav-icon-check/);
  assert.ok(active.includes(`<small class="mono">${directory(1)}</small>`));
  assert.doesNotMatch(active, /badge/);
  assert.match(failed, /class="badge error">Error</);
  assert.match(untested, /class="badge untested">Untested</);
  assert.equal(rows().filter((row) => row.includes('nav-icon-check')).length, 1);
});

test('names, IDs and matches are escaped', () => {
  const list = customers(8);
  Object.assign(list[1], { id: hostile, name: hostile, directoryId: hostile });
  const { $, open, search } = picker(list);
  open();
  assert.doesNotMatch($('#customer-options').innerHTML, /<img/);
  assert.match($('#customer-options').innerHTML, /&lt;img src=x/);
  assert.equal(search('<IMG').length, 1);
  assert.doesNotMatch($('#customer-options').innerHTML, /<img/i);
  assert.match($('#customer-options').innerHTML, /<mark>&lt;img<\/mark>/);
});

test('the search finds a name or directory ID and says when nothing matches', () => {
  const { c, $, open, rows, search, key } = picker(customers(40));
  open();
  assert.equal($('#customer-search').hidden, false);
  assert.equal(c.document.activeElement, $('#customer-query'));
  assert.equal(rows().length, 40);
  assert.equal(search('  CUSTOMER 39 ').length, 1);
  assert.equal(search(directory(17)).length, 1);
  assert.match(rows()[0], /<strong>Customer 17<\/strong><small class="mono"><mark>00000017-/);
  assert.equal(search('nobody').length, 0);
  assert.equal(
    $('#customer-none').textContent,
    'No customers match your search. Try another name or tenant ID.',
  );
  assert.ok(key('Enter', $('#customer-query')), 'Enter without a match does nothing');
  search('');
  assert.equal($('#customer-none').textContent, '');
  search('Customer 5');
  c.closeCustomerMenu();
  open();
  assert.equal($('#customer-query').value, '', 'each opening starts with the whole list');
});

test('the list starts at its top, and a search marks and announces what Enter opens', () => {
  const { $, open, rows, search, show } = picker(customers(40));
  const list = $('#customer-options');
  show('c5');
  // Like in a browser, the offset of a list that is not on screen cannot be changed.
  let offset = 900;
  Object.defineProperty(list, 'scrollTop', {
    get: () => offset,
    set: (value) => $('#customer-menu').isOpen && (offset = value),
  });
  open();
  assert.equal(list.scrollTop, 0, 'opening');
  assert.doesNotMatch(list.innerHTML, /data-default/, 'without a text Enter chooses nothing');
  assert.equal($('#customer-choice').textContent, '');
  list.scrollTop = 900;
  search('Customer');
  assert.equal(list.scrollTop, 0, 'searching');
  assert.deepEqual(
    rows().map((row) => row.includes(' data-default')),
    rows().map((_, i) => i === 0),
  );
  assert.equal($('#customer-choice').textContent, 'Press Enter for Customer 1.');
  assert.match(rows()[4], /aria-selected="true"[^]*nav-icon-check/);
  assert.doesNotMatch(rows()[0], /nav-icon-check/, 'the check stays with the active customer');
  search('nobody');
  assert.equal($('#customer-choice').textContent, '');
  search('  ');
  assert.equal($('#customer-choice').textContent, '');
});

test('Enter in the search opens the first match only when it is in view', () => {
  const { c, $, open, search, key } = picker(customers(40));
  const list = $('#customer-options'),
    query = $('#customer-query');
  let opened = 0;
  c.options = [{ click: () => opened++ }];
  open();
  search('Customer');
  list.scrollTop = 900;
  key('Enter', query);
  assert.deepEqual([opened, list.scrollTop], [0, 0], 'scrolled away: only shown again');
  key('Enter', query);
  assert.equal(opened, 1);
  list.scrollTop = 900;
  $('#customer-menu').onfocusin({ target: query });
  assert.equal(list.scrollTop, 0, 'returning to the search shows the first match');
});

test('the clear button empties the search and keeps the focus there', () => {
  const { c, $, open, rows, search } = picker(customers(40));
  const clear = $('#customer-clear');
  open();
  assert.equal(clear.hidden, true, 'nothing to clear');
  assert.equal(search('Customer 39').length, 1);
  assert.equal(clear.hidden, false);
  let kept = false;
  clear.onmousedown({ preventDefault: () => (kept = true) });
  assert.ok(kept, 'pressing it takes no focus from the search');
  c.document.activeElement = clear;
  clear.onclick();
  assert.equal($('#customer-query').value, '');
  assert.equal(rows().length, 40);
  assert.equal(clear.hidden, true);
  assert.equal(c.document.activeElement, $('#customer-query'));
  assert.match(
    read('index.html'),
    /id="customer-clear"\s+type="button"\s+aria-label="Clear search"/,
  );
});

test('on phones the clear button is large enough and the picker fits its bar', () => {
  const css = read('console-components.css'),
    phone = css.slice(css.indexOf('  .shell > aside .workspace-breadcrumb {'));
  const size = (rule) =>
    Number(
      new RegExp(rule.replace(/[#.]/g, '\\$&') + ' \\{[^}]*?(?:width|min-height): (\\d+)px').exec(
        phone,
      )[1],
    );
  assert.ok(size('#customer-menu #customer-clear') >= 44);
  // It is as high as the field.
  assert.ok(size('#customer-query') >= 44);
  assert.match(css, /#customer-query::-webkit-search-cancel-button \{\s*display: none;/);
  assert.match(/^#customer-picker \{[^}]*\}/m.exec(css)[0], /min-width: min\(8rem, 100%\);/);
});

test('the keys move through the list only, and Escape returns to the button', () => {
  const { c, $, key } = picker(customers(8));
  const clicked = [],
    options = [0, 1, 2].map((i) => ({
      focus: () => (c.document.activeElement = options[i]),
      click: () => clicked.push(i),
    }));
  c.options = options;
  const query = $('#customer-query');
  assert.ok(key('ArrowDown', $('#customer-picker')));
  assert.equal($('#customer-menu').isOpen, true);
  for (const [name, from, to] of [
    ['ArrowDown', query, options[0]],
    ['ArrowDown', options[2], options[0]],
    ['ArrowUp', query, options[2]],
    ['ArrowUp', options[0], options[2]],
    ['End', options[0], options[2]],
    ['Home', options[2], options[0]],
  ]) {
    assert.ok(key(name, from));
    assert.equal(c.document.activeElement, to, name);
  }
  assert.equal(key('Home', query), false, 'Home moves the caret in the search field');
  assert.equal(key('ArrowDown', { within: '#customer-actions' }), false);
  assert.equal(key('Tab', options[0]), false);
  key('Enter', query);
  assert.deepEqual(clicked, [], 'Enter without a search text chooses nothing');
  query.value = 'Customer';
  key('Enter', query, { repeat: true });
  assert.deepEqual(clicked, [], 'a held key chooses nothing');
  key('Enter', query);
  assert.deepEqual(clicked, [0], 'Enter chooses the first match');
  assert.ok(key('Escape', query));
  assert.equal($('#customer-menu').isOpen, false);
  assert.equal($('#customer-picker')['aria-expanded'], 'false');
  assert.equal(c.document.activeElement, $('#customer-picker'));
});

test('choosing a customer switches like before, and choosing the active one only closes the list', async () => {
  const { c, $, calls, open } = picker(customers(3));
  open();
  $('#customer-menu').onclick({ target: { closest: () => ({ getAttribute: () => 'c2' }) } });
  assert.equal($('#customer-menu').isOpen, false);
  assert.deepEqual(calls, [
    ['closeModal'],
    ['select', 'c2', { fromPicker: true, customerHome: false }],
  ]);
  c.document.activeElement = c.document.body;
  await new Promise(setImmediate);
  assert.equal(c.document.activeElement, $('#customer-picker'), 'focus returns after the switch');
  calls.length = 0;
  open();
  await c.chooseCustomer('local');
  assert.deepEqual(calls, []);
  assert.equal($('#customer-menu').isOpen, false);
});

test('what the picker shows changes only when it is told, and any other customer can be chosen', async () => {
  const { c, $, calls, open, rows, show } = picker(customers(3));
  const shown = () => {
    open();
    const marked = rows().filter((row) => /aria-selected="true" tabindex="0"[^]*check/.test(row));
    c.closeCustomerMenu();
    return [
      $('#customer-name').textContent,
      $('#customer-picker')['aria-label'],
      ...marked.map((row) => /data-customer="(\w+)"/.exec(row)[1]),
    ];
  };
  // Saving a customer makes it the active one while the earlier page is still there.
  c.tenantId = 'c1';
  c.drawCustomerPicker();
  assert.deepEqual(shown(), ['Local packaging', 'Change customer, Local packaging', 'local']);
  await c.chooseCustomer('c1');
  assert.deepEqual(calls.at(-1), ['select', 'c1', { fromPicker: true, customerHome: false }]);
  c.showPickerCustomer({ id: 'c2' });
  assert.deepEqual(shown(), ['Local packaging', 'Change customer, Local packaging', 'c2']);
  show('c2');
  assert.deepEqual(shown(), ['Customer 2', 'Change customer, Customer 2', 'c2']);
  calls.length = 0;
  for (const id of ['local', 'c1']) await c.chooseCustomer(id);
  assert.deepEqual(
    calls.filter(([name]) => name === 'select').map(([, id]) => id),
    ['local', 'c1'],
  );
});

test('across all customers the button says so, and any choice shows that customer', async () => {
  const { c, $, calls } = picker(customers(3), { homeScope: 'all' });
  assert.equal($('#customer-name').textContent, 'All customers');
  await c.chooseCustomer('c1');
  assert.deepEqual(calls.at(-1), ['select', 'c1', { fromPicker: true, customerHome: true }]);
  calls.length = 0;
  await c.chooseCustomer('local');
  assert.deepEqual(calls, [['render']]);
  assert.equal(c.homeScope, 'customer');
  c.homeScope = 'all';
  c.page = 'catalog';
  c.drawCustomerPicker();
  assert.equal($('#customer-name').textContent, 'Local packaging', 'other pages show one customer');
});

test('an open list closes when a switch starts or another customer is shown', () => {
  const { $, open, show } = picker(customers(3));
  open();
  show('local');
  assert.equal($('#customer-menu').isOpen, true, 'the same customer read again');
  show('c1');
  assert.equal($('#customer-menu').isOpen, false);
  open();
  $('#shell').inert = true;
  show('c1');
  assert.equal($('#customer-menu').isOpen, false, 'a link to the customer already shown');
});
