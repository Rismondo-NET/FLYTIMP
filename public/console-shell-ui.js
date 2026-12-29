// The session gives us the local provider explicitly. Other provider IDs are opaque.
function updateConsoleAccount() {
  const name = currentUser.name || currentUser.user,
    role = mspDisplayLabel(currentUser.role),
    local = currentUser.providerId === 'local';
  $('.operator').textContent = name;
  $('#operator-access').textContent = role + (local ? ' · Local account' : '');
  $('#account').setAttribute('aria-label', `Account, ${name}, ${role}`);
  $('#account-password').hidden = !local;
  $('#console-search-label').textContent =
    currentUser.role === 'viewer' ? 'Search' : 'Search or run an action';
}

function setWorkspaceMenu(open) {
  const drawer = /** @type {HTMLDialogElement} */ ($('#nav-drawer')),
    nav = $('#workspace-navigation');
  // Also restore the controls if session shutdown has already closed the native dialog.
  if ((nav.parentElement === drawer) === open) return;
  const phone = window.matchMedia('(max-width: 700px)').matches,
    toggle = $(phone ? '.ux-nav-toggle' : '#sidebar-toggle'),
    account = $('#menu-account'),
    footer = $('.sidebar-footer');
  $('.shell > aside').classList.toggle('ux-nav-open', open);
  if (open) {
    toggle.setAttribute('aria-expanded', 'true');
    drawer.append(nav, account, footer);
    drawer.showModal();
    drawer.scrollTop = 0;
  } else {
    drawer.close();
    $('.ux-nav-toggle').setAttribute('aria-expanded', 'false');
    if (window.matchMedia('(max-width: 900px)').matches)
      $('#sidebar-toggle').setAttribute('aria-expanded', 'false');
    drawer.after(nav, account, footer);
    toggle.focus({ preventScroll: true });
    // The sidebar lost its scroll position with its rows; in a short window it ends below the edge.
    if (!phone) toggle.scrollIntoView({ block: 'nearest' });
  }
}

function bindSidebar() {
  const key = 'flytimp-sidebar',
    control = $('#sidebar-toggle'),
    compact = window.matchMedia('(max-width: 900px)'),
    drawer = /** @type {HTMLDialogElement} */ ($('#nav-drawer'));
  let collapsed = false;
  try {
    collapsed = localStorage.getItem(key) === 'rail';
  } catch {
    // The preference remains usable in this tab.
  }
  function apply() {
    const rail = compact.matches || collapsed;
    $('#shell').classList.toggle('nav-rail', rail);
    control.setAttribute('aria-label', rail ? 'Expand sidebar' : 'Collapse sidebar');
    control.setAttribute('aria-controls', compact.matches ? 'nav-drawer' : 'workspace-navigation');
    control.setAttribute('aria-expanded', String(compact.matches ? drawer.open : !rail));
  }
  // The shell is still hidden until the asynchronous session check completes.
  apply();
  compact.addEventListener('change', () => {
    setWorkspaceMenu(false);
    apply();
  });
  window.addEventListener('storage', (event) => {
    if (event.key !== key && event.key !== null) return;
    collapsed = event.newValue === 'rail';
    apply();
  });
  control.onclick = () => {
    if (compact.matches) return setWorkspaceMenu(true);
    collapsed = !collapsed;
    apply();
    try {
      localStorage.setItem(key, collapsed ? 'rail' : 'expanded');
    } catch {
      // Storage can be disabled.
    }
  };
  $('#nav-close').onclick = () => setWorkspaceMenu(false);
  drawer.onclose = () => {
    if (!drawer.open) setWorkspaceMenu(false);
  };
  drawer.oncancel = (event) => {
    event.preventDefault();
    setWorkspaceMenu(false);
  };
  drawer.onclick = (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    if (
      target.closest('a, #logout') ||
      (target === drawer && event.clientX >= drawer.getBoundingClientRect().right)
    )
      setWorkspaceMenu(false);
  };
  // Keep keyboard cycling inside the drawer even at the browser chrome boundary.
  drawer.onkeydown = (event) => {
    if (event.key !== 'Tab') return;
    const first = $('#nav-close'),
      end = $('#menu-account').hidden
        ? [...drawer.querySelectorAll('#workspace-navigation a')].at(-1)
        : $('#logout');
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      /** @type {HTMLElement | undefined} */ (end)?.focus();
    } else if (!event.shiftKey && document.activeElement === end) {
      event.preventDefault();
      first.focus();
    }
  };
}

/** Whether the Overview on screen spans every customer. */
function showsAllCustomers() {
  return page === 'overview' && homeAttentionScope().showAll;
}

// What the picker shows. The active customer (tenantId) changes before the page does, so the
// picker never reads it: the name follows the page, the ID is the selection marked in the list.
let pickerCustomer = { id: '', name: 'Loading workspace…' };
/** @param {{id?: string, name?: string}} shown A part left out stays as it is. */
function showPickerCustomer({ id = pickerCustomer.id, name = pickerCustomer.name }) {
  // An open list marks the earlier selection, and cannot be used during a switch.
  if (id !== pickerCustomer.id || $('#shell').inert) closeCustomerMenu();
  pickerCustomer = { id, name };
  drawCustomerPicker();
}

/** Draws the picker button. Its list is drawn each time it opens. */
function drawCustomerPicker() {
  const name = $('#customer-name');
  name.textContent = name.title = showsAllCustomers() ? 'All customers' : pickerCustomer.name;
  $('#customer-picker').setAttribute('aria-label', 'Change customer, ' + name.textContent);
}

function drawCustomerList() {
  const text = $('#customer-query').value.trim().toLowerCase(),
    list = $('#customer-options'),
    found = tenants.filter((customer) =>
      [customer.name, customer.directoryId || ''].some((value) =>
        value.toLowerCase().includes(text),
      ),
    ),
    // Tab enters the list at the selected customer.
    entry = found.find((customer) => customer.id === pickerCustomer.id) || found[0],
    // Enter in the search opens the first match.
    choice = text ? found[0] : null,
    marked = (/** @type {string} */ value) => {
      const from = text ? value.toLowerCase().indexOf(text) : -1,
        to = from + text.length;
      return from < 0
        ? esc(value)
        : `${esc(value.slice(0, from))}<mark>${esc(value.slice(from, to))}</mark>${esc(value.slice(to))}`;
    };
  list.innerHTML = found
    .map((customer) => {
      const active = customer.id === pickerCustomer.id,
        directory = customer.directoryId,
        status = customer.connectionStatus || 'unknown';
      return `<button type="button" role="option" aria-selected="${active}" tabindex="${customer === entry ? 0 : -1}" data-customer="${esc(customer.id)}"${customer === choice ? ' data-default' : ''}>${navigationIcon('building')}<span><strong>${marked(customer.name)}</strong>${directory ? `<small class="mono">${marked(directory)}</small>` : '<small>No tenant</small>'}</span>${directory && status !== 'connected' ? badge(status, consoleLabel(status)) : ''}${active ? navigationIcon('check') : ''}</button>`;
    })
    .join('');
  list.scrollTop = 0;
  $('#customer-clear').hidden = !$('#customer-query').value;
  $('#customer-choice').textContent = choice ? 'Press Enter for ' + choice.name + '.' : '';
  $('#customer-none').textContent = found.length
    ? ''
    : 'No customers match your search. Try another name or tenant ID.';
}

function placeCustomerMenu() {
  const menu = $('#customer-menu');
  if (!menu.matches(':popover-open')) return;
  const { left, bottom } = $('#customer-picker').getBoundingClientRect();
  menu.style.setProperty('--picker-left', left + 'px');
  menu.style.setProperty('--picker-bottom', bottom + 'px');
}

function openCustomerMenu() {
  const menu = $('#customer-menu'),
    query = $('#customer-query'),
    searchable = tenants.length > 6;
  query.value = '';
  $('#customer-search').hidden = !searchable;
  menu.showPopover();
  // Only a list on screen can be scrolled back to its top.
  drawCustomerList();
  placeCustomerMenu();
  (searchable
    ? query
    : /** @type {HTMLElement} */ (menu.querySelector('[role=option][tabindex="0"]'))
  ).focus();
}

function closeCustomerMenu() {
  const menu = $('#customer-menu');
  if (!menu.matches(':popover-open')) return;
  menu.hidePopover();
  $('#customer-picker').focus({ preventScroll: true });
}

/** @param {string} id */
async function chooseCustomer(id) {
  const customerHome = showsAllCustomers(),
    picker = $('#customer-picker');
  closeCustomerMenu();
  if (id !== pickerCustomer.id) {
    closeModal();
    await selectWorkspace(id, { fromPicker: true, customerHome });
    // The shell was inert during the switch, and the button lost the focus.
    if ([document.body, picker].includes(/** @type {HTMLElement} */ (document.activeElement)))
      picker.focus({ preventScroll: true });
  } else if (customerHome) {
    homeScope = 'customer';
    render();
  }
}

/** @param {KeyboardEvent} event */
function customerPickerKeys(event) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  const menu = $('#customer-menu'),
    open = menu.matches(':popover-open'),
    target = /** @type {HTMLElement} */ (event.target),
    searching = target === $('#customer-query'),
    options = /** @type {HTMLElement[]} */ ([...menu.querySelectorAll('[role=option]')]),
    index = options.indexOf(target),
    last = options.length - 1;
  if (event.key === 'Escape' && open) closeCustomerMenu();
  else if (!open && ['ArrowDown', 'ArrowUp'].includes(event.key)) openCustomerMenu();
  else if (!open || $('#customer-actions').contains(target)) return;
  else if (event.key === 'Enter' && searching) {
    // Without a search text, or with the key still held down on the button, nobody has chosen yet.
    // Somebody who scrolled the first match away sees it before Enter opens it.
    const list = $('#customer-options');
    if (list.scrollTop) list.scrollTop = 0;
    else if (!event.repeat && $('#customer-query').value.trim()) options[0]?.click();
  } else if (event.key === 'ArrowDown') options[index === last ? 0 : index + 1]?.focus();
  else if (event.key === 'ArrowUp') options[index <= 0 ? last : index - 1]?.focus();
  else if (event.key === 'Home' && !searching) options[0]?.focus();
  else if (event.key === 'End' && !searching) options[last]?.focus();
  else return;
  event.preventDefault();
}

function bindCustomerPicker() {
  const menu = $('#customer-menu'),
    picker = $('#customer-picker');
  picker.onclick = (event) => {
    event.preventDefault();
    if (menu.matches(':popover-open')) closeCustomerMenu();
    else openCustomerMenu();
  };
  picker.onkeydown = menu.onkeydown = customerPickerKeys;
  const query = $('#customer-query'),
    clear = $('#customer-clear');
  query.oninput = drawCustomerList;
  // The press leaves the focus, and with it a phone's keyboard, in the search.
  clear.onmousedown = (event) => event.preventDefault();
  clear.onclick = () => {
    query.value = '';
    query.focus();
    drawCustomerList();
  };
  menu.onclick = (event) => {
    const option = /** @type {HTMLElement} */ (event.target).closest('[data-customer]');
    if (option) chooseCustomer(option.getAttribute('data-customer'));
  };
  menu.addEventListener('beforetoggle', (event) =>
    picker.setAttribute('aria-expanded', String(event.newState === 'open')),
  );
  menu.addEventListener('toggle', (event) => {
    if (event.newState === 'closed' && allAttentionUndrawn) drawAllAttention();
  });
  menu.addEventListener('focusin', (event) => {
    const option = /** @type {HTMLElement} */ (event.target);
    // Back in the search, Enter means the first match again.
    if (option === query) $('#customer-options').scrollTop = 0;
    if (!option.matches('[role=option]')) return;
    menu.querySelector('[role=option][tabindex="0"]')?.setAttribute('tabindex', '-1');
    option.tabIndex = 0;
  });
  menu.addEventListener('focusout', (event) => {
    const next = /** @type {Node | null} */ (event.relatedTarget);
    if (next && next !== picker && !menu.contains(next) && menu.matches(':popover-open'))
      menu.hidePopover();
  });
  window.addEventListener('resize', placeCustomerMenu);
  window.addEventListener('scroll', placeCustomerMenu, true);
}

function bindConsoleShell() {
  bindSidebar();
  bindCustomerPicker();
  const search = $('#console-search'),
    jobs = $('#activity-toggle'),
    toggle = $('.ux-nav-toggle'),
    account = $('#account'),
    menu = $('#account-menu'),
    parts = $('#account-parts'),
    narrow = window.matchMedia('(max-width: 700px)');
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $('#console-search kbd').textContent = '⌘K';
  toggle.onclick = () => setWorkspaceMenu(toggle.getAttribute('aria-expanded') !== 'true');
  menu.addEventListener('toggle', () => {
    if (
      !menu.matches(':popover-open') &&
      document.activeElement === document.body &&
      !narrow.matches
    )
      account.focus({ preventScroll: true });
  });
  $('#account-password').onclick = () => {
    if (menu.matches(':popover-open')) menu.hidePopover();
    setWorkspaceMenu(false);
    if (location.hash === $('#account-password').getAttribute('href'))
      $('#password-form:not([hidden]) [name=current]')?.focus();
  };
  // Move the actual controls so their listeners, values and keyboard order stay together.
  function placeControls() {
    const focused = /** @type {HTMLElement} */ (document.activeElement),
      collapse = $('#sidebar-toggle'),
      open = menu.matches(':popover-open'),
      inAccount = parts.contains(focused);
    if (narrow.matches) {
      if (open) menu.hidePopover();
      toggle.before(search, jobs);
      search.before($('.workspace-breadcrumb'));
      $('#menu-account').append(parts);
      if (open || inAccount) setWorkspaceMenu(true);
    } else {
      $('.workspace > header').prepend(search, $('.workspace-breadcrumb'));
      account.before(jobs);
      menu.append(parts);
      setWorkspaceMenu(false);
      if (inAccount) menu.showPopover();
    }
    $('#menu-account').hidden = !narrow.matches;
    if (focused === toggle || focused === account || (narrow.matches && focused === collapse))
      (narrow.matches ? toggle : account).focus({ preventScroll: true });
    else if (focused !== document.activeElement) focused?.focus({ preventScroll: !inAccount });
    // The resize event came before the picker moved.
    placeCustomerMenu();
  }
  narrow.addEventListener('change', () => {
    setWorkspaceMenu(false);
    placeControls();
  });
  if (narrow.matches) placeControls();
  search.onclick = openConsoleSearch;
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.altKey) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === 'k' &&
      consoleSearchAvailable()
    ) {
      event.preventDefault();
      openConsoleSearch();
    }
  });
}
window.addEventListener('DOMContentLoaded', bindConsoleShell);

function consoleSearchAvailable() {
  return (
    workspaceReady &&
    !sessionEnding &&
    !$('#shell').hidden &&
    !$('#shell').inert &&
    state.tenant?.id === tenantId &&
    (!$('dialog[open]') ||
      ($('dialog[open]') === $('#nav-drawer') && !$('dialog[open]:not(#nav-drawer)')))
  );
}

const consoleSearchHints = {
  https: 'certificate tls ssl',
  notifications: 'webhooks email alerts smtp mail server',
  'platform-updates': 'update flytimp upgrade',
  catalog: 'deployment deploy profiles',
  operators: 'users roles permissions',
  settings: 'preferences account password',
  'storage-retention': 'backup',
};

function consoleSearchGroups() {
  const actions = [];
  if (currentUser.role === 'admin')
    actions.push({
      name: 'Connect customer',
      icon: 'customers',
      action: 'connect',
    });
  if (['admin', 'operator'].includes(currentUser.role))
    actions.push({
      name: 'Add a custom source',
      words: 'new',
      icon: 'catalogue',
      action: 'source',
    });
  actions.push(
    { name: 'Open jobs', icon: 'jobs', action: 'jobs' },
    { name: 'Sign out', icon: 'logout', action: 'logout', requireFullName: true },
  );
  const pages = navigationSections.flatMap((section) =>
    sectionPages(section).map(([key, name, , path], index) => ({
      initial: index === 0,
      name,
      hint: section.label === name ? section.group : section.label,
      icon: section.key,
      href: '#' + (path || key),
      words: consoleSearchHints[String(key)],
    })),
  );
  const applications = state.recipe.map((recipe) => {
    const name = profileLabel(recipe);
    return {
      name,
      icon: 'applications',
      href: applicationHref(recipe.id),
      hint: [name !== recipe.name && recipe.name, recipe.publisher, recipe.architecture]
        .filter(Boolean)
        .join(' · '),
    };
  });
  const customers = tenants.map((customer) => ({
    name: customer.name,
    hint: customer.id === tenantId ? 'Active customer' : '',
    icon: 'customers',
    href: '#overview',
    customer: customer.id,
  }));
  return [
    { label: 'Actions', rows: actions },
    { label: 'Pages', rows: pages },
    { label: 'Applications', rows: applications },
    { label: 'Customers', rows: customers },
  ];
}

// Rank the visible name before supporting details. Aliases match from three letters.
function consoleSearchRank(row, text, words) {
  if (!text) return row.initial || row.action ? 0 : -1;
  const name = row.name.toLowerCase();
  if (name === text) return 0;
  // Enter needs the full name of this row, so partial matches of other rows come first.
  if (row.requireFullName) return words.every((word) => name.includes(word)) ? 4 : -1;
  if (name.startsWith(text)) return 1;
  if (words.every((word) => name.includes(word))) {
    const parts = name.split(/[^\p{L}\p{N}]+/u);
    return words.every((word) => parts.some((part) => part.startsWith(word))) ? 2 : 3;
  }
  const detail = (row.hint || '').toLowerCase(),
    aliases = row.words?.split(' ');
  return words.every(
    (word) =>
      name.includes(word) ||
      detail.includes(word) ||
      (word.length > 2 && aliases?.some((alias) => alias.startsWith(word))),
  )
    ? 4
    : -1;
}

function openConsoleSearch() {
  if (!consoleSearchAvailable()) return;
  setWorkspaceMenu(false);
  if ($('#account-menu').matches(':popover-open')) $('#account-menu').hidePopover();
  // Native dialog dismissal returns focus to the control that opened it, including for Ctrl+K.
  $('#console-search').focus({ preventScroll: true });
  modal(`<div id="console-finder"><h2 class="visually-hidden">Search</h2>
    <div class="console-query"><svg class="activity-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#nav-icon-search"></use></svg>
    <input id="console-query" type="search" aria-label="Search" aria-controls="console-results" aria-describedby="console-scope console-choice" placeholder="Page, app or customer" autocomplete="off" spellcheck="false" maxlength="256" autofocus></div>
    <span class="visually-hidden" role="status"><span id="console-matches"></span> <span id="console-choice"></span></span>
    <div id="console-results"></div>
    <div class="console-search-foot"><div><span id="console-search-status" role="status"></span> <button type="button" id="console-retry" hidden>Try again</button></div>
    <span id="console-scope">Applications in ${esc(state.tenant.name)}</span>
    <span class="console-keys" aria-hidden="true"><kbd>↑</kbd> <kbd>↓</kbd> choose <kbd>Enter</kbd> open <kbd>Esc</kbd> close</span></div></div>`);
  const query = /** @type {HTMLInputElement} */ ($('#console-query')),
    results = $('#console-results'),
    status = $('#console-search-status'),
    retry = $('#console-retry'),
    groups = consoleSearchGroups(),
    limit = 8,
    session = currentUser,
    scope = customSourceScope(),
    active = () =>
      query.isConnected && $('#modal').open && !$('#shell').hidden && session === currentUser,
    current = () => active() && scope === customSourceScope();
  let shown = [],
    choice;
  function filter() {
    const text = query.value.trim().toLowerCase(),
      words = text.split(/\s+/);
    shown = [];
    let total = 0;
    retry.hidden = true;
    const ranked = groups
      .map(({ label, rows }) => ({
        label,
        found: rows
          .map((row) => ({ row, rank: consoleSearchRank(row, text, words) }))
          .filter((match) => match.rank >= 0)
          .sort((a, b) => a.rank - b.rank),
      }))
      .filter((group) => group.found.length)
      .sort((a, b) => a.found[0].rank - b.found[0].rank);
    const rows = ranked.flatMap(({ found }) => found.map(({ row }) => row)),
      first = rows[0];
    choice = rows.find((row) => !row.requireFullName || text === row.name.toLowerCase());
    results.innerHTML = ranked
      .map(({ label, found }) => {
        total += found.length;
        const links = found
          .slice(0, limit)
          .map(({ row }) => {
            const i = shown.push(row) - 1,
              target = 'data-result="' + i + '"' + (row === choice ? ' data-default' : ''),
              body = `${navigationIcon(row.icon)}<strong>${esc(row.name)}</strong><span>${esc(row.hint)}</span>`;
            // Modified clicks use the link itself. Keep the originating workspace even if a different tab changed the picker.
            return row.href
              ? `<a ${target} href="${esc(row.href)}?workspace=${encodeURIComponent(row.customer || tenantId)}">${body}</a>`
              : `<button type="button" ${target}>${body}</button>`;
          })
          .join('');
        return `<section aria-label="${label}"><h3>${label}${found.length > limit ? ` · ${found.length - limit} more` : ''}</h3>${links}</section>`;
      })
      .join('');
    results.scrollTop = 0;
    $('#console-matches').textContent =
      text && total ? consoleCount(total, 'result', 'results') : '';
    $('#console-choice').textContent = choice ? 'Press Enter for ' + choice.name + '.' : '';
    status.textContent = !first
      ? 'No results found.'
      : choice
        ? ''
        : 'Choose ' + first.name + ' or type its full name.';
  }
  async function activate(row) {
    if (!current() || !row || results.inert) return;
    if (row.customer || (row.action === 'source' && !customSourcesCache.has(scope))) {
      results.inert = query.readOnly = true;
      status.textContent = row.customer ? 'Opening ' + row.name + '…' : 'Loading custom sources…';
      retry.hidden = true;
      try {
        if (row.customer) {
          const switched = await loadCustomerWorkspace(row.customer, {
            destination: 'overview',
            customerHome: true,
          });
          if (switched && active()) closeModal();
          return;
        }
        await loadCustomSources();
      } catch (caughtError) {
        if (current()) {
          status.textContent = row.customer
            ? 'Could not open ' + row.name + '.'
            : 'Could not load custom sources for ' + state.tenant.name + '.';
          retry.hidden = false;
          retry.onclick = () => activate(row);
          query.focus();
        } else if (row.customer && session === currentUser && !$('#shell').hidden) {
          toast(/** @type {BrowserServiceError} */ (caughtError).message, true);
        }
        return;
      } finally {
        results.inert = query.readOnly = false;
        // During a switch the inert shell cannot accept native dialog focus restoration.
        if (
          row.customer &&
          !$('#modal').open &&
          document.activeElement === document.body &&
          consoleSearchAvailable()
        )
          $('#console-search').focus({ preventScroll: true });
      }
      if (!current()) return;
    }
    closeModal();
    if (row.href) location.hash = row.href;
    else if (row.action === 'connect' && currentUser.role === 'admin') $('#add-customer').click();
    else if (row.action === 'source' && ['admin', 'operator'].includes(currentUser.role)) {
      location.hash = 'custom-sources';
      customSourceForm();
    } else if (row.action === 'jobs') setActivityExpanded(true, true);
    else if (row.action === 'logout') $('#logout').click();
  }
  results.onclick = (event) => {
    const link = /** @type {HTMLElement} */ (event.target).closest('[data-result]');
    if (!link || (link.matches('a') && (event.ctrlKey || event.metaKey || event.shiftKey))) return;
    event.preventDefault();
    activate(shown[link.getAttribute('data-result')]);
  };
  $('#console-finder').onkeydown = (event) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    } else if (event.key === 'Enter' && event.target === query) {
      event.preventDefault();
      activate(choice);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const links = [
          .../** @type {NodeListOf<HTMLElement>} */ (results.querySelectorAll('[data-result]')),
        ],
        index = links.indexOf(/** @type {HTMLElement} */ (event.target)),
        next = event.key === 'ArrowDown' ? index + 1 : (index < 0 ? links.length : index) - 1;
      (links[next] || query).focus();
    }
  };
  query.oninput = filter;
  filter();
  query.focus();
}
