// Shared controls for a single inventory on the current console page.
const inventoryDensities = new Map();
function inventoryDensity(table, user) {
  const key = `factory-density:${encodeURIComponent(user || '')}:${table}`;
  function read() {
    try {
      return inventoryDensities.get(key) || localStorage.getItem(key);
    } catch {
      return inventoryDensities.get(key);
    }
  }
  const value = Number(read());
  return {
    height: [48, 64].includes(value) ? value : 56,
    write(height) {
      inventoryDensities.set(key, height);
      try {
        localStorage.setItem(key, String(height));
      } catch {
        // Keep the session choice when storage is blocked.
      }
    },
  };
}

function inventorySelect(id, label, values, value) {
  return `<label>${esc(label)}<select id="${esc(id)}">${values.map(([v, t]) => `<option value="${esc(v)}" ${value === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
}
function inventoryDensityMenu(height) {
  return inventorySelect(
    'inventory-density',
    'Row height',
    [
      [48, 'Compact · 48 px'],
      [56, 'Standard · 56 px'],
      [64, 'Spacious · 64 px'],
    ],
    height,
  );
}

function inventoryToolbar({ categories, category, counts, filters, query, hint, controls }) {
  const active = filters.filter((f) => f.value !== 'all');
  return `<div class="inventory-toolbar"><div class="inventory-categories" role="group" aria-label="Categories">${categories.map(([id, label]) => `<button type="button" data-category="${esc(id)}" aria-pressed="${category === id}">${esc(label)} <span>${counts[id]}</span></button>`).join('')}</div>
  <div class="inventory-tools"><label class="inventory-search"><svg aria-hidden="true" class="shell-icon" viewBox="0 0 24 24"><use href="#nav-icon-search"></use></svg><input id="library-search" type="search" aria-label="${esc(hint)}" placeholder="${esc(hint)}" value="${esc(query)}"></label>
  <button type="button" id="inventory-filter-button" popovertarget="inventory-filters">${columnIcon('M3 5h18M6 12h12M9 19h6')}Add filter</button><div class="row-menu inventory-filters" popover="auto" id="inventory-filters">${filters.map(({ id, label, options }) => `<div role="group" aria-label="${esc(label)}"><strong>${esc(label)}</strong>${options.map(([value, name]) => `<button type="button" data-filter="${esc(id)}" value="${esc(value)}">${esc(name)}</button>`).join('')}</div>`).join('')}</div>${controls}</div></div>
  <div class="inventory-labels">${inventoryLabels(active, query)}</div>`;
}
function inventoryLabels(active, query) {
  return `${active
    .map(({ id, label, options, value }) => {
      const text = label + ' · ' + options.find(([v]) => v === value)?.[1];
      return `<button type="button" data-filter="${esc(id)}" value="all" aria-label="Remove ${esc(text)} filter">${esc(text)} ×</button>`;
    })
    .join(
      '',
    )}<button id="library-clear" type="button" class="quiet-action"${active.length > 1 || query ? '' : ' hidden'}>Clear filters</button>`;
}
function bindInventoryToolbar(root, { category, filter, density }) {
  const menu = $('#inventory-filters');
  bindActionMenu($('#inventory-filter-button'), menu, [...menu.querySelectorAll('button')]);
  root
    .querySelectorAll('[data-category]')
    .forEach((b) => (b.onclick = () => category(b.dataset.category)));
  root.addEventListener('click', (event) => {
    const button = event.target.closest('[data-filter]');
    if (button) filter(button.dataset.filter, button.value);
  });
  $('#inventory-density').onchange = (e) =>
    density(Number(/** @type {HTMLSelectElement} */ (e.target).value));
}

function inventoryLimit(previous, total) {
  return typeof IntersectionObserver === 'function'
    ? Math.min(total, Math.max(50, previous))
    : total;
}
function inventoryCount(loaded, total, noun) {
  return `${loaded} of ${total} ${noun}${loaded === total ? ' · End of list' : ''}`;
}
function observeInventory(target, loaded, total, noun, append) {
  if (loaded >= total) return;
  const observer = new IntersectionObserver(
    (events) => {
      if (!target.isConnected) {
        observer.disconnect();
        return;
      }
      if (!events.some((entry) => entry.isIntersecting)) return;
      const end = Math.min(total, loaded + 50);
      observer.unobserve(target);
      append(loaded, end);
      loaded = end;
      target.firstElementChild.textContent = inventoryCount(loaded, total, noun);
      if (loaded === total) {
        observer.disconnect();
        target.lastElementChild.textContent = target.firstElementChild.textContent;
      } else observer.observe(target);
    },
    { rootMargin: '0px 0px 400px 0px' },
  );
  observer.observe(target);
  return observer;
}

// Keep the table in document flow. Move the actual contents of surplus cells so
// links, their handlers and accessible names survive a change of available width.
function inventoryLayout(table, columns, chooser, identity) {
  const heads = [...table.tHead.rows[0].cells];
  let previousWidth = 0,
    previousOrder = '';
  const positions = new Map(columns.map((column, i) => [column.id, i]));
  function fit(rows) {
    for (const row of rows) {
      if (row.cells.length !== heads.length || row.parentElement === table.tHead) continue;
      const name = row.cells[identity];
      for (let i = identity + 1; i < heads.length; i++) {
        const cell = row.cells[i],
          fold = heads[i].hidden;
        if (cell.hidden === fold) continue;
        cell.hidden = fold;
        if (fold) {
          const field = document.createElement('div'),
            label = document.createElement('span');
          field.className = 'inventory-field';
          field.dataset.overflowColumn = columns[i - identity].id;
          label.textContent = heads[i].textContent;
          field.append(label, ...cell.childNodes);
          let fields = name.querySelector('.inventory-extras');
          if (!fields) {
            fields = document.createElement('div');
            fields.className = 'inventory-extras';
            name.append(fields);
          }
          const next = [...fields.children].find(
            (el) => positions.get(el.dataset.overflowColumn) > i - identity,
          );
          fields.insertBefore(field, next || null);
        } else {
          const field = name.querySelector(
            '[data-overflow-column="' + columns[i - identity].id + '"]',
          );
          field.firstChild.remove();
          cell.append(...field.childNodes);
          const fields = field.parentElement;
          field.remove();
          if (!fields.childElementCount) fields.remove();
        }
      }
    }
  }
  function resize(width, force = false, preview = null) {
    if (!width || (!force && width === previousWidth)) return;
    previousWidth = width;
    const reserved = identity ? 44 : 0,
      preferences = preview || chooser.widths();
    // Below the single-column breakpoint even fixed trailing actions belong
    // under the name. The identity itself can wrap on the narrowest screens.
    const { inline, widths } = columnLayout({
      columns: width < 580 ? columns.slice(0, 1) : columns,
      widths: preferences,
      available: Math.max(width, reserved + columns[0].minWidth),
      reserved,
    });
    const spare = Math.max(
      0,
      Math.floor(width - reserved) - inline.reduce((sum, c) => sum + columnLimits(c).min, 0),
    );
    const tracks = identity ? ['44px'] : [];
    const flexible =
      inline.find((c) => preferences[c.id] == null && c.id !== 'actions') || inline.at(-1);
    columns.forEach((column, i) => {
      const head = heads[i + identity];
      head.hidden = !inline.includes(column);
      if (head.hidden) return;
      const grip = head.querySelector('.column-resizer');
      if (grip) {
        grip.hidden = inline.length === 1 || inline.at(-1) === column;
        const { min, max } = columnLimits(column);
        grip.setAttribute('aria-valuemax', String(Math.min(max, min + spare)));
      }
      tracks.push(column === flexible ? `minmax(0,1fr)` : `${widths[column.id]}px`);
    });
    table.style.setProperty('--inventory-columns', tracks.join(' '));
    const order = inline.map((c) => c.id).join(',');
    if (order !== previousOrder) {
      previousOrder = order;
      fit(table.rows);
    }
  }
  table.style.setProperty('--inventory-reserved', identity ? '44px' : '0px');
  const observer = new ResizeObserver(([entry]) => resize(entry.contentRect.width));
  observer.observe(table.parentElement);
  return { fit, observer, refresh: (preview) => resize(previousWidth, true, preview) };
}

let closeInventoryDrawer = null;
// Keep the modal outside the replaceable workspace. Repaint only changed regions
// so a refresh doesn't disturb a menu or a control in another part of the drawer.
function openInventoryDrawer({
  className,
  label,
  trigger,
  list,
  current,
  content,
  removed,
  bind,
  navigate,
  closed,
}) {
  closeInventoryDrawer?.(false);
  const dialog = document.createElement('dialog'),
    events = new AbortController(),
    { signal } = events;
  dialog.className = 'inventory-drawer ' + className;
  dialog.setAttribute('aria-label', label);
  dialog.innerHTML = `<header><div class="inventory-drawer-heading"></div><button type="button" aria-label="Close" autofocus>${columnIcon('M6 6l12 12M18 6 6 18')}</button></header><div class="inventory-drawer-body"></div><footer class="actions"></footer>`;
  const header = dialog.querySelector('.inventory-drawer-heading'),
    body = dialog.querySelector('.inventory-drawer-body'),
    footer = dialog.querySelector('footer'),
    exit = dialog.querySelector('button');
  let previous, focused, backdropPress;
  function controls() {
    return [
      .../** @type {NodeListOf<HTMLElement>} */ (dialog.querySelectorAll('button,a[href],summary')),
    ];
  }
  function key(node) {
    return (
      node.id ||
      // Two links can lead to the same address, and several attention items can carry the
      // same label.
      (node.hasAttribute('href') && node.getAttribute('href') + ' ' + node.textContent) ||
      node.dataset.action ||
      (node.dataset.attentionId && 'attention ' + node.dataset.attentionId) ||
      node.getAttribute('aria-label') ||
      node.textContent
    );
  }
  dialog.addEventListener('focusin', () => {
    focused = key(document.activeElement);
  });
  function restore() {
    if (dialog.open && document.activeElement === document.body)
      (controls().find((node) => key(node) === focused && node.checkVisibility()) || exit).focus({
        preventScroll: true,
      });
  }
  document.addEventListener('close', restore, { capture: true, signal });
  function close(returnFocus = true) {
    if (signal.aborted) return;
    events.abort();
    closeInventoryDrawer = null;
    dialog.close();
    if (dialog.querySelector('#toast')) placeToast();
    dialog.remove();
    closed();
    if (returnFocus && current()) {
      const target = trigger() || list();
      if (target) {
        if (target.tabIndex < 0) target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    }
  }
  function update() {
    if (!current()) return close(false);
    const next = content();
    if (!next) {
      close();
      toast(removed);
      return;
    }
    const scroll = body.scrollTop,
      menu = dialog.querySelector('[role=menu]:popover-open')?.id,
      active = focused;
    if (previous?.header !== next.header) header.innerHTML = next.header;
    if (previous?.body !== next.body) body.innerHTML = next.body;
    if (previous?.footer !== next.footer) footer.innerHTML = next.footer;
    previous = next;
    bind(dialog);
    if (menu && !dialog.querySelector('[role=menu]:popover-open')) {
      controls()
        .find((node) => node.getAttribute('popovertarget') === menu)
        ?.click();
      focused = active;
      controls()
        .find((node) => key(node) === active)
        ?.focus({ preventScroll: true });
    }
    restore();
    body.scrollTop = scroll;
  }
  exit.onclick = () => close();
  dialog.oncancel = (event) => {
    event.preventDefault();
    close();
  };
  // A session ending can close all dialogs and replace the document.
  dialog.onclose = () => close(false);
  const outside = (event) =>
    event.target === dialog && event.clientX < dialog.getBoundingClientRect().left;
  // Only a press that starts and ends outside closes it: not the second click of a
  // double click on the row, and not a text selection dragged out of the drawer.
  dialog.onpointerdown = (event) => {
    backdropPress = outside(event);
  };
  dialog.onclick = (event) => {
    if (backdropPress && event.detail === 1 && outside(event)) close();
  };
  // A new address fires popstate before the console replaces the list on hashchange,
  // so the position in the list can still be kept for the way back.
  window.addEventListener(
    'popstate',
    () => {
      navigate();
      close(false);
    },
    { signal },
  );
  if (innerWidth > document.documentElement.clientWidth) dialog.classList.add('reserve-scrollbar');
  document.body.insertBefore(dialog, document.getElementById('modal'));
  update();
  if (signal.aborted) return null;
  closeInventoryDrawer = close;
  dialog.showModal();
  return { update, close };
}
