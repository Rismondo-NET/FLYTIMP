// Presentation-only organization. Move existing nodes so handlers and form values survive.
let workspaceLocation = '',
  uxMenuId = 0;

/** Append a keyboard-accessible More actions popover, moving the supplied buttons or links as-is.
 * @param {Element} actions @param {string} label @param {HTMLElement[]} items */
function appendActionMenu(actions, label, items) {
  if (!items.length) return;
  // Keep a lone action visible unless its group explicitly asks for overflow.
  if (items.length === 1 && !actions.hasAttribute('data-force-overflow')) {
    actions.append(items[0]);
    return;
  }
  const trigger = document.createElement('button'),
    symbol = document.createElement('span'),
    menu = document.createElement('div');
  menu.id = 'console-action-menu-' + ++uxMenuId;
  menu.className = 'row-menu';
  menu.setAttribute('popover', 'auto');
  trigger.id = menu.id + '-button';
  trigger.type = 'button';
  trigger.className = 'row-menu-trigger';
  trigger.setAttribute('popovertarget', menu.id);
  trigger.setAttribute('aria-label', label);
  symbol.textContent = '⋯';
  symbol.setAttribute('aria-hidden', 'true');
  trigger.append(symbol);
  for (const [index, item] of items.entries()) {
    if (index && item.hasAttribute('data-menu-destructive')) {
      const separator = document.createElement('hr');
      separator.setAttribute('role', 'separator');
      menu.append(separator);
    }
    menu.append(item);
  }
  actions.append(trigger, menu);
  bindActionMenu(trigger, menu, items);
}
/** Give an existing popover menu the full menu pattern: roles, aria-expanded, arrow keys, Escape and focus return.
 * Used by appendActionMenu() and by markup-rendered menus (consoleRowMenu()).
 * @param {HTMLElement} trigger @param {HTMLElement} menu @param {HTMLElement[]} items */
const boundActionMenus = new WeakSet();
function bindActionMenu(trigger, menu, items) {
  if (boundActionMenus.has(trigger)) return;
  boundActionMenus.add(trigger);
  trigger.id ||= menu.id + '-button';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-controls', menu.id);
  trigger.setAttribute('aria-expanded', 'false');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-labelledby', trigger.id);
  menu.tabIndex = -1;
  for (const item of items) {
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
  }
  const available = () =>
    items.filter((item) => !item.matches('[hidden],:disabled,[aria-disabled=true]'));
  const close = () => {
    menu.hidePopover();
    trigger.focus();
  };
  const open = (last = false) => {
    menu.showPopover();
    const rect = trigger.getBoundingClientRect(),
      below = rect.bottom + 6,
      above = rect.top - menu.offsetHeight - 6;
    menu.style.left = `${Math.max(8, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${below + menu.offsetHeight <= innerHeight - 8 ? below : Math.max(8, above)}px`;
    (available().at(last ? -1 : 0) || menu).focus();
  };
  menu.addEventListener('beforetoggle', (event) =>
    trigger.setAttribute('aria-expanded', String(event.newState === 'open')),
  );
  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    if (menu.matches(':popover-open')) close();
    else open();
  });
  trigger.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open(event.key === 'ArrowUp');
  });
  menu.addEventListener('keydown', (event) => {
    const enabled = available(),
      current = enabled.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        close();
        break;
      case 'Tab':
        close();
        break;
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End': {
        event.preventDefault();
        const last = enabled.length - 1;
        const next = {
          ArrowDown: current === last ? 0 : current + 1,
          ArrowUp: current <= 0 ? last : current - 1,
          Home: 0,
          End: last,
        };
        enabled[next[event.key]]?.focus();
        break;
      }
      case ' ':
        if (enabled[current]?.matches('a')) {
          event.preventDefault();
          enabled[current].click();
        }
        break;
    }
  });
  menu.addEventListener(
    'click',
    (event) => {
      if (
        /** @type {Element} */ (event.target).closest(
          '[role=menuitem]:not(:disabled,[aria-disabled=true])',
        )
      )
        close();
    },
    { capture: true },
  );
}

/** A row menu in markup connects itself on first use (app.js). A page that draws its rows later cannot
 * forget it, which would leave the menu in the corner of the window, without its keys. */
function connectRowMenu(event) {
  const trigger = /** @type {HTMLElement | null} */ (event.target.closest?.('[popovertarget]')),
    menu = trigger && document.getElementById(trigger.getAttribute('popovertarget'));
  // A menu whose markup already has the role brings its own handlers.
  if (menu?.matches('.row-menu:not([role])'))
    bindActionMenu(trigger, menu, [...menu.querySelectorAll('button,a')]);
}

function uxPageActions(root) {
  const actions = /** @type {HTMLElement | null} */ (root.querySelector('.page-title-actions'));
  if (!actions || actions.dataset.overflowReady) return;
  actions.dataset.overflowReady = 'true';
  const controls = [
    .../** @type {NodeListOf<HTMLElement>} */ (
      actions.querySelectorAll(':scope > :is(button, a[href]):not([hidden], [popovertarget])')
    ),
  ];
  const primaries = controls.filter((control) => control.classList.contains('primary'));
  const secondary = controls.filter((control) => !primaries.includes(control));
  const visibleSecondaries = actions.querySelector(':scope > [popovertarget]') ? 1 : 2;
  const overflow = controls.filter(
    (control) =>
      primaries.slice(1).includes(control) || secondary.slice(visibleSecondaries).includes(control),
  );
  overflow.forEach((control) => control.classList.remove('primary'));
  appendActionMenu(actions, 'More page actions', overflow);
}

function uxPanelActions(root) {
  for (const header of root.querySelectorAll('.panel-title, .panel-heading')) {
    const controls = [...header.querySelectorAll(':scope > button, :scope > a')];
    if (!controls.length) continue;
    const actions = header.querySelector(':scope > .actions') || document.createElement('div');
    actions.classList.add('actions');
    actions.append(...controls);
    header.append(actions);
  }
}

function uxDetails(label, nodes, open = false) {
  const details = document.createElement('details'),
    summary = document.createElement('summary');
  details.className = 'ux-details';
  summary.textContent = label;
  details.open = open;
  details.append(summary, ...nodes.filter(Boolean));
  return details;
}
function uxTabs(key, route, entries, anchor) {
  const items = entries.filter((e) => e.nodes.length);
  if (!items.length) return;
  const tabs = document.createElement('div');
  tabs.className = 'package-tabs ux-section-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', key);
  const panels = items.map((entry, i) => {
    const panel = document.createElement('section'),
      tab = document.createElement('button');
    panel.id = 'ux-' + key.replaceAll(' ', '-') + '-' + i;
    panel.className = 'ux-section';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', panel.id + '-tab');
    tab.id = panel.id + '-tab';
    tab.type = 'button';
    tab.textContent = entry.label;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    const open = (index) => {
      setConsoleTab(route + '/' + items[index].key);
      select(index);
      loadVisibleConsoleData(tabs.children[index].id);
    };
    tab.onclick = () => open(i);
    tab.onkeydown = (e) => {
      const next =
        e.key === 'ArrowRight'
          ? (i + 1) % items.length
          : e.key === 'ArrowLeft'
            ? (i + items.length - 1) % items.length
            : e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? items.length - 1
                : null;
      if (next !== null) {
        e.preventDefault();
        open(next);
        /** @type {HTMLElement} */ (tabs.children[next]).focus();
      }
    };
    tabs.append(tab);
    panel.append(...entry.nodes);
    return panel;
  });
  anchor.after(tabs, ...panels);
  function select(index) {
    panels.forEach((p, i) => (p.hidden = i !== index));
    [...tabs.children].forEach((t, i) => {
      t.setAttribute('aria-selected', String(i === index));
      /** @type {HTMLElement} */ (t).tabIndex = i === index ? 0 : -1;
    });
  }
  select(
    Math.max(
      0,
      items.findIndex((entry) => entry.key === readConsoleRoute().tab),
    ),
  );
}
function uxSettings() {
  const form = $('#settings-form');
  if (!form) return;
  $('#main .page-title h1').textContent = 'Workspace settings';
  if (form.classList.contains('settings-form-layout')) return;
  const grid = /** @type {HTMLElement} */ (form.closest('.settings-grid')),
    others = [...grid.lastElementChild.children],
    auth = $('.authentication-panel');
  const heading = (node) => /** @type {HTMLElement} */ (node.querySelector('h2'))?.textContent;
  const security = others.filter((n) =>
    ['Installation context', 'Publication validation', 'Code signing'].includes(heading(n)),
  );
  const account = others.filter((n) => heading(n) === 'Operator password');
  const runningApps = others.filter((n) => n.id === 'running-app-summary');
  const storage = others.filter((n) => heading(n) === 'Where files live');
  uxTabs(
    'Workspace preferences',
    'settings',
    [
      { key: 'package-defaults', label: 'Package defaults', nodes: [form, ...runningApps] },
      { key: 'signing', label: 'Policies & signing', nodes: security },
      { key: 'access', label: 'Access & account', nodes: [auth, ...account].filter(Boolean) },
      { key: 'locations', label: 'File locations', nodes: storage },
    ],
    $('#main .page-title'),
  );
  grid.remove();
  const route = readConsoleRoute();
  if (route.tab === 'access' && new URLSearchParams(route.query).get('focus') === 'password')
    focusConsoleOperation($('#password-form:not([hidden]) [name=current]'));
  // Keep the original form and its controls: grouping must not reset values or handlers.
  form.classList.remove('panel');
  form.classList.add('settings-form-layout');
  const headingNode = /** @type {HTMLElement} */ (form.querySelector('h2'));
  headingNode.textContent = 'Package defaults';
  const intro = document.createElement('div');
  intro.className = 'settings-intro';
  intro.append(
    headingNode,
    /** @type {HTMLElement} */ (form.querySelector('.settings-build-impact')),
  );
  form.prepend(intro);
  const fields = /** @type {HTMLElement} */ (form.querySelector('.field-grid')),
    branding = /** @type {HTMLElement} */ (form.querySelector('.psadt-branding'));
  const columns = document.createElement('div');
  columns.className = 'settings-columns';
  const defaults = document.createElement('div');
  defaults.className = 'settings-stack';
  const group = (title, names) => {
    const section = document.createElement('fieldset');
    section.className = 'settings-card';
    const legend = document.createElement('legend');
    legend.textContent = title;
    section.append(legend);
    const grid = document.createElement('div');
    grid.className = 'field-grid';
    for (const name of names) {
      const input = fields.querySelector('[name="' + name + '"]');
      if (input) grid.append(/** @type {HTMLElement} */ (input.closest('label')));
    }
    section.append(grid);
    return section;
  };
  defaults.append(
    group('Identity & discovery', ['companyName', 'minimumWindowsRelease', 'catalogIntervalHours']),
    group('Installation behavior', ['deployMode', 'uninstallDeployMode']),
  );
  const logging = group('Log settings', [
    'logPath',
    'msiLogPath',
    'cachePath',
    'logMaxHistory',
    'logMaxSize',
    'compressLogs',
  ]);
  for (const input of /** @type {NodeListOf<HTMLElement>} */ (
    logging.querySelectorAll('[name$="Path"]')
  ))
    /** @type {HTMLElement} */ (input.closest('label')).classList.add('full-width');
  const advanced = uxDetails('Paths & logging', [logging]);
  advanced.classList.add('settings-card');
  defaults.append(advanced);
  columns.append(defaults);
  if (branding) {
    branding.classList.add('settings-card');
    columns.append(branding);
  }
  fields.replaceWith(columns);
  const save = /** @type {HTMLButtonElement} */ (form.querySelector(':scope > button'));
  if (save) {
    const footer = document.createElement('div');
    footer.className = 'settings-save actions';
    footer.append(save);
    form.append(footer);
  }
  const friendly = {
    W10_22H2: 'Windows 10 · 22H2',
    W11_21H2: 'Windows 11 · 21H2',
    W11_22H2: 'Windows 11 · 22H2',
  };
  /** @type {NodeListOf<HTMLElement>} */ (
    form.querySelectorAll('[name=minimumWindowsRelease] option')
  ).forEach((o) => {
    const value = /** @type {HTMLInputElement} */ (o).value;
    /** @type {HTMLInputElement} */ (o).value = value;
    o.textContent = friendly[value] || value;
  });
}
function uxSoftware() {
  const status = $('#software-status');
  if (!status || status.dataset.organized) return;
  status.dataset.organized = 'true';
  const panel = /** @type {HTMLElement} */ (status.closest('.panel'));
  const notes = [
    .../** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll(':scope > p')),
  ].filter((p) => p !== status && !p.matches('.error-text,[role=alert]'));
  notes.forEach((p) =>
    /** @type {HTMLAnchorElement} */ (p.querySelector('a[href="#software"]'))?.remove(),
  );
  const schedule = $('#software-schedule');
  if (schedule) {
    const enabled = schedule.elements.enabled.checked;
    const details = uxDetails('Refresh schedule' + (enabled ? ' · enabled' : ' · off'), [schedule]);
    panel.append(details);
  }
  if (notes.length) panel.append(uxDetails('Inventory coverage & permissions', notes));
  const summary = document.createElement('p');
  summary.className = 'muted';
  summary.textContent =
    'Reported software may be delayed. A managed match means a recipe exists, not that installation succeeded.';
  status.after(summary);
  /** @type {NodeListOf<HTMLTableRowElement>} */ (
    document.querySelectorAll('[data-software-search]')
  ).forEach((row) => {
    const cell = row.cells[3],
      notes = [.../** @type {NodeListOf<HTMLElement>} */ (cell.querySelectorAll('small'))];
    if (notes.length) cell.append(uxDetails('Match evidence', notes));
  });
}
function uxNotifications() {
  const nodes = (tab) => [
    ...$('#main').querySelectorAll(`:scope > [data-notification-tab=${tab}]`),
  ];
  uxTabs(
    'Notifications',
    'notifications',
    [
      { key: 'settings', label: 'Settings & destinations', nodes: nodes('settings') },
      { key: 'history', label: 'Delivery history', nodes: nodes('history') },
    ],
    $('#main .page-title'),
  );
}
function uxIntuneConfiguration() {
  const status = $('#intune-configuration-status');
  if (!status || status.dataset.organized) return;
  status.dataset.organized = 'true';
  const panel = /** @type {HTMLElement} */ (status.closest('.panel')),
    notes = [
      .../** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll(':scope > p')),
    ].filter(
      (n) =>
        n !== status &&
        !n.matches('[role=alert],.error-text') &&
        n.textContent !== 'No configuration applied yet.',
    );
  if (notes.length)
    panel.append(uxDetails('How configuration applies & required permissions', notes));
}
function uxTableActions(root) {
  /** @type {NodeListOf<HTMLTableCellElement>} */ (root.querySelectorAll('td')).forEach((cell) => {
    const buttons = [
      .../** @type {NodeListOf<HTMLButtonElement>} */ (cell.querySelectorAll(':scope > button')),
    ];
    if (!buttons.length) return;
    const actions = document.createElement('div');
    actions.className = 'actions ux-row-actions';
    cell.append(actions);
    actions.append(...buttons);
    if (!buttons.some((b) => b.hasAttribute('data-retention-policy'))) return;
    const secondary = buttons.filter((b) => !b.hasAttribute('data-retention-policy'));
    if (!secondary.length) return;
    const name = /** @type {HTMLTableRowElement} */ (cell.closest('tr')).cells[0].innerText
      .replace(/\s+/g, ' ')
      .trim();
    appendActionMenu(actions, 'More actions for ' + name, secondary);
  });
}
const uxTableSorts = /** @type {Map<string, {index: number; desc: boolean}>} */ (new Map());
function uxSortValue(cell) {
  if (cell.dataset.sortValue !== undefined) {
    const value = cell.dataset.sortValue;
    return value !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
  }
  const time = /** @type {HTMLElement} */ (cell.querySelector('time[datetime]'));
  if (time) return Date.parse(/** @type {HTMLTimeElement} */ (time).dateTime);
  const value = cell.textContent.trim(),
    size = value.match(/^([\d.]+)\s*(B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i);
  if (size)
    return (
      Number(size[1]) *
      1024 ** ['b', 'kb', 'mb', 'gb', 'tb'].indexOf(size[2].toLowerCase().replace('i', ''))
    );
  return value;
}
function uxSortableTable(table, key) {
  if (table.dataset.uxSortable || table.matches('[data-managed-sort],.package-data-table')) return;
  const headers = [...(table.tHead?.rows[0]?.cells || [])],
    body = table.tBodies[0];
  if (
    !body ||
    body.rows.length < 6 ||
    !table.tHead ||
    table.tHead.rows.length !== 1 ||
    headers.some((h) => h.colSpan !== 1)
  )
    return;
  table.dataset.uxSortable = 'true';
  const buttons = new Map(),
    collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const sort = () => {
    const current = uxTableSorts.get(key);
    if (!current || !buttons.has(current.index)) return;
    const rows = [...body.rows];
    if (
      rows.some(
        (r) => r.cells.length !== headers.length || [...r.cells].some((c) => c.colSpan !== 1),
      )
    )
      return;
    rows.sort((a, b) => {
      const x = uxSortValue(a.cells[current.index]),
        y = uxSortValue(b.cells[current.index]);
      return (
        (typeof x === 'number' && typeof y === 'number'
          ? x - y
          : collator.compare(String(x), String(y))) * (current.desc ? -1 : 1)
      );
    });
    body.append(...rows);
    buttons.forEach((button, index) =>
      headers[index].setAttribute(
        'aria-sort',
        index === current.index ? (current.desc ? 'descending' : 'ascending') : 'none',
      ),
    );
  };
  headers.forEach((header, index) => {
    const label = header.textContent.trim();
    if (
      !label ||
      /^(actions?|select|review)$/i.test(label) ||
      [...header.childNodes].every((node) =>
        node instanceof Element
          ? node.classList.contains('visually-hidden')
          : !node.textContent.trim(),
      ) ||
      /** @type {HTMLElement} */ (header.querySelector('button,input,select')) ||
      header.dataset.sortable === 'false' ||
      [...body.rows].some(
        (r) => /** @type {HTMLElement} */ (r.cells[index]?.querySelector('input,select,textarea')),
      )
    )
      return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'table-sort';
    button.textContent = label;
    button.title = 'Sort by ' + label;
    header.replaceChildren(button);
    header.scope = 'col';
    header.setAttribute('aria-sort', 'none');
    buttons.set(index, button);
    button.onclick = () => {
      const previous = uxTableSorts.get(key);
      uxTableSorts.set(key, { index, desc: previous?.index === index && !previous.desc });
      sort();
    };
  });
  sort();
}
const uxTableRegions = /** @type {Map<HTMLElement, {table: HTMLTableElement, label: string}>} */ (
  new Map()
);
let uxTableResize = /** @type {ResizeObserver | undefined} */ (undefined);
/** @param {HTMLElement} wrap @param {string} label */
function uxTableRegion(wrap, label) {
  if (wrap.clientWidth && wrap.scrollWidth > wrap.clientWidth) {
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', label + ' · scroll for more columns');
  } else {
    for (const attr of ['tabindex', 'role', 'aria-label']) wrap.removeAttribute(attr);
  }
}
/** @param {HTMLTableElement} table @param {HTMLElement} wrap */
function uxObserveTable(table, wrap) {
  if (uxTableRegions.has(wrap)) return;
  const caption = /** @type {HTMLTableCaptionElement | null} */ (table.caption?.cloneNode(true));
  caption?.querySelectorAll('[hidden],[aria-hidden=true]').forEach((node) => node.remove());
  const label =
    [caption?.textContent, table.getAttribute('aria-label'), wrap.getAttribute('aria-label')]
      .map((text) => text?.replace(/[↕↑↓]/g, '').replace(/\s+/g, ' ').trim())
      .find(Boolean) || 'Results table';
  uxTableResize ||= new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const wrap = /** @type {HTMLElement} */ (
        target instanceof HTMLTableElement ? target.parentElement : target
      );
      const entry = uxTableRegions.get(wrap);
      if (entry) uxTableRegion(wrap, entry.label);
    }
  });
  uxTableRegions.set(wrap, { table, label });
  uxTableResize.observe(wrap);
  uxTableResize.observe(table);
}

function uxTables(root) {
  for (const [wrap, { table }] of uxTableRegions) {
    if (wrap.isConnected && table.parentElement === wrap) continue;
    uxTableResize?.unobserve(wrap);
    uxTableResize?.unobserve(table);
    uxTableRegions.delete(wrap);
  }
  /** @type {NodeListOf<HTMLTableElement>} */ (root.querySelectorAll('table')).forEach(
    (table, index) => {
      let wrap = table.parentElement;
      if (!wrap.matches('.table-scroll,.table-wrap')) {
        wrap = document.createElement('div');
        wrap.className = 'table-scroll';
        table.before(wrap);
        wrap.append(table);
      }
      wrap.classList.add('ux-table-scroll');
      uxSortableTable(
        table,
        [
          tenantId,
          state.tenant?.directoryId || '',
          page,
          root.id,
          index,
          table.tHead?.textContent,
        ].join(':'),
      );
      uxObserveTable(table, wrap);
    },
  );
  uxTableActions(root);
}
function uxFilteredRows(root, selector, controls, label) {
  const rows = [...root.querySelectorAll(selector)],
    inputs = controls.map((s) => root.querySelector(s)).filter(Boolean);
  if (!rows.length || !inputs.length || inputs[0].dataset.uxResults) return;
  inputs[0].dataset.uxResults = 'true';
  const result = document.createElement('p');
  result.className = 'ux-result-status muted';
  result.setAttribute('role', 'status');
  /** @type {HTMLElement} */ (rows[0].closest('.table-scroll,.table-wrap,table')).after(result);
  const update = () => {
    const visible = rows.filter((r) => !r.hidden).length;
    result.textContent = visible
      ? `${visible.toLocaleString('en-US')} ${visible === 1 ? label.replace(/s$/, '') : label}`
      : 'No matching results. Clear the search or change the filters.';
  };
  inputs.forEach((input) => {
    input.addEventListener('input', () => queueMicrotask(update));
    input.addEventListener('change', () => queueMicrotask(update));
  });
  update();
}
function uxFormValidation(root) {
  /** @type {NodeListOf<BrowserForm>} */ (root.querySelectorAll('form')).forEach((form) => {
    if (form.dataset.uxInvalid) return;
    form.dataset.uxInvalid = 'true';
    form.addEventListener(
      'invalid',
      (e) => {
        for (
          let p = /** @type {HTMLElement} */ (e.target).parentElement;
          p && p !== form;
          p = p.parentElement
        )
          if (p.tagName === 'DETAILS') /** @type {HTMLDetailsElement} */ (p).open = true;
      },
      { capture: true },
    );
  });
}
function finishWorkspace() {
  const main = $('#main');
  main.dataset.workspacePage = page;
  main.dataset.workspaceSection = workspaceSection().key;
  const aside = /** @type {HTMLElement} */ (document.querySelector('.shell>aside'));
  const headings = {
    settings: 'Settings',
    operators: 'Operators',
    appsets: 'App sets & campaigns',
    'intune-configuration': 'Intune settings',
    'custom-sources': 'Custom sources',
    curated: 'Maintained recipes',
    msp: 'All customers',
    'vm-validation': 'Test machines',
    'automation-api': 'API access & reviews',
  };
  if (headings[page] && /** @type {HTMLElement} */ (main.querySelector('h1')))
    /** @type {HTMLElement} */ (main.querySelector('h1')).textContent = headings[page];
  if (page === 'settings') uxSettings();
  if (page === 'software') uxSoftware();
  if (page === 'notifications') uxNotifications();
  if (page === 'intune-configuration') uxIntuneConfiguration();
  if (page === 'recovery' && !(/** @type {HTMLElement} */ (main.querySelector('h1')))) {
    const head = /** @type {HTMLElement} */ (main.querySelector('.section-head'));
    if (head) {
      const h = /** @type {HTMLElement} */ (head.querySelector('h2')),
        title = document.createElement('h1');
      title.textContent = h.textContent;
      h.replaceWith(title);
      head.className = 'page-title';
      main.prepend(head);
    }
  }
  if (
    page === 'reporting' &&
    !(/** @type {HTMLElement} */ (main.querySelector('[data-ux-deployments]')))
  ) {
    const link = document.createElement('a');
    link.href = '#deployments';
    link.textContent = 'Open Intune apps';
    link.dataset.uxDeployments = 'true';
    link.className = 'button-link';
    /** @type {HTMLElement} */ (main.querySelector('.page-title .actions'))?.prepend(link);
  }
  uxPageActions(main);
  uxPanelActions(main);
  uxTables(main);
  uxFormValidation(main);
  const emptyCopy = {
    reporting:
      'No installation reports yet. They are collected automatically, or open an app’s device report to collect one now.',
    'custom-sources':
      'No custom sources yet. Create a source, then upload and verify its first version.',
    'intune-configuration':
      'No profile configuration saved. Choose Configure profile to select ESP membership, tags or categories.',
  };
  if (
    emptyCopy[page] &&
    !(page === 'reporting' && main.querySelector('#reporting-empty')) &&
    !/Loading/.test(
      /** @type {HTMLElement} */ (main.querySelector('[role=status]'))?.textContent || '',
    )
  )
    /** @type {NodeListOf<HTMLTableElement>} */ (main.querySelectorAll('table')).forEach(
      (table) => {
        if (!table.tBodies[0] || table.tBodies[0].rows.length) return;
        const row = table.tBodies[0].insertRow(),
          cell = row.insertCell();
        cell.colSpan = table.tHead?.rows[0]?.cells.length || 1;
        cell.className = 'ux-empty';
        cell.textContent = emptyCopy[page];
      },
    );
  uxFilteredRows(
    main,
    '[data-software-search]',
    ['#software-search', '#software-filter'],
    'software records',
  );
  const key = tenantId + ':' + page;
  if (key !== workspaceLocation) {
    workspaceLocation = key;
    if (aside) setWorkspaceMenu(false);
    // A deep link may already have focused its repair control during binding.
    if (
      !$('#modal')?.open &&
      (!document.activeElement ||
        document.activeElement === main ||
        !main.contains(document.activeElement))
    ) {
      main.focus({ preventScroll: true });
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    }
  }
}
function finishModal() {
  const root = $('#modal-body');
  $('#modal').scrollTop = 0;
  root.scrollTop = 0;
  uxPanelActions(root);
  uxTables(root);
  uxFormValidation(root);
  const conflict = /** @type {HTMLDetailsElement} */ (
    /** @type {HTMLElement} */ (root.querySelector('[name=runningAppEnabled]'))?.closest('details')
  );
  if (conflict && !conflict.dataset.uxOrganized) {
    conflict.dataset.uxOrganized = 'true';
    for (const fieldset of [
      .../** @type {NodeListOf<HTMLFieldSetElement>} */ (
        conflict.querySelectorAll(':scope > fieldset')
      ),
    ]) {
      const name = /** @type {HTMLElement} */ (fieldset.querySelector('legend')).textContent;
      const details = uxDetails(name + ' behavior', [fieldset]);
      conflict.insertBefore(
        details,
        /** @type {HTMLElement} */ (conflict.querySelector('[role=note]')),
      );
    }
  }
}
