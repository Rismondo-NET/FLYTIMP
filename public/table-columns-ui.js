/** @typedef {{id:string, fixed?:boolean, minWidth?:number, width?:number, maxWidth?:number}} ColumnSize */
/**
 * @template Row
 * @typedef {ColumnSize & {heading: string, exportFields?: {heading: string, text: (row: Row) => string | number}[], cell: (row: Row) => string, sort?: (row: Row) => string | number, default?: boolean, headingHidden?: boolean}} ConsoleColumn
 */

/** @param {ColumnSize} column */
function columnLimits(column) {
  const min = column.minWidth ?? 84;
  return { min, max: Math.max(min, column.maxWidth ?? 560) };
}

/** @param {ColumnSize} column @param {number} width */
function columnWidth(column, width) {
  const { min, max } = columnLimits(column);
  return Math.max(min, Math.min(max, Math.round(width)));
}

/**
 * Reserve the minima of fixed fields first, then a prefix in the chosen order.
 * Saved widths are preferences for distributing spare space, never minima.
 * @template {ColumnSize} C
 * @param {{columns:C[], widths?:Record<string,number>, available:number, reserved?:number}} options
 */
function columnLayout({ columns, widths = {}, available, reserved = 0 }) {
  const space = Math.max(0, available - reserved);
  const preferred = (c) =>
    columnWidth(c, Number.isFinite(widths[c.id]) ? widths[c.id] : (c.width ?? 150));
  let remaining = space;
  const kept = new Set();
  for (const column of [...columns.filter((c) => c.fixed), ...columns.filter((c) => !c.fixed)]) {
    const { min } = columnLimits(column);
    if (min > remaining) break;
    kept.add(column);
    remaining -= min;
  }
  const inline = columns.filter((c) => kept.has(c)),
    overflow = columns.filter((c) => !kept.has(c));
  const fit = Object.fromEntries(inline.map((c) => [c.id, columnLimits(c).min]));
  // A resize starts at the displayed width, even if older preferences are
  // compressed. Give the last adjustment its requested space first.
  const latest = Object.keys(widths)
    .reverse()
    .find((id) => inline.some((c) => c.id === id));
  for (const group of [
    inline.filter((c) => c.id === latest),
    inline.filter((c) => c.id !== latest && Number.isFinite(widths[c.id])),
    inline.filter((c) => !Number.isFinite(widths[c.id])),
  ]) {
    let demand = group.reduce((total, c) => total + preferred(c) - fit[c.id], 0);
    for (const c of group) {
      if (!demand || !remaining) break;
      const requested = preferred(c) - fit[c.id];
      const extra = Math.min(requested, Math.floor((remaining * requested) / demand));
      fit[c.id] += extra;
      remaining -= extra;
      demand -= requested;
    }
  }
  return { inline, overflow, widths: fit };
}

/**
 * @template Row
 * @param {string} tableId
 * @param {ConsoleColumn<Row>[]} columns
 * @param {() => string} userId
 */
function createColumnChooser(tableId, columns, userId) {
  const id = tableId + '-columns',
    defaults = columns.filter((c) => c.fixed || c.default).map((c) => c.id),
    byId = new Map(columns.map((c) => [c.id, c])),
    memory = new Map();
  const storageKey = () => `factory-columns:${encodeURIComponent(userId() || '')}:${tableId}`;
  function load(key) {
    if (memory.has(key)) return memory.get(key);
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  }
  function save(key, value) {
    memory.set(key, value);
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Retain the session preference even if storage is blocked.
    }
  }
  /** @param {unknown} selection */
  const normalize = (selection) => {
    if (!Array.isArray(selection)) return defaults.slice();
    const chosen = [...new Set(selection)].filter((key) => byId.has(key) && !byId.get(key).fixed);
    const fixed = columns.filter((c) => c.fixed).map((c) => c.id);
    return [
      ...fixed.filter((key) => key !== 'actions'),
      ...chosen,
      ...fixed.filter((key) => key === 'actions'),
    ];
  };
  const read = () => normalize(load(storageKey()));
  /** @param {unknown} selection */
  const write = (selection) => save(storageKey(), normalize(selection));
  const widths = () => {
    const stored = load(storageKey() + ':widths');
    return Object.fromEntries(
      Object.entries(stored || {})
        .filter(([id, width]) => byId.has(id) && Number.isFinite(width))
        .map(([id, width]) => [id, columnWidth(byId.get(id), width)]),
    );
  };
  // Keep the most recent resize last, including when editing an existing key.
  function resized(id, width) {
    const sizes = widths();
    delete sizes[id];
    if (width !== null) sizes[id] = width;
    return sizes;
  }
  const trigger = () => /** @type {HTMLButtonElement} */ (document.getElementById(id + '-button'));
  const viewer = () => typeof currentUser !== 'undefined' && currentUser?.role === 'viewer';
  const permitted = () => columns.filter((c) => c.id !== 'actions' || !viewer());
  const scope = () => (typeof tenantId === 'undefined' ? '' : tenantId);
  /** @type {HTMLButtonElement} */
  let opener;
  /** @param {() => void} refresh @param {HTMLElement} [target] */
  function preserveMenu(refresh, target) {
    const focused = (target || document.activeElement) === trigger();
    refresh();
    if (opener) opener = trigger();
    else if (focused) trigger()?.focus({ preventScroll: true });
  }
  return {
    defaults,
    normalize,
    read,
    write,
    widths,
    preserveMenu,
    visible: (ids = read()) => normalize(ids).map((key) => byId.get(key)),
    markup(ids = read(), label = 'Columns') {
      const allowed = permitted();
      return `<button type="button" class="column-trigger" id="${esc(id)}-button" aria-haspopup="dialog" aria-expanded="${!!opener}">${columnIcon('M3 4h18v16H3zM9 4v16M15 4v16')}${esc(label.replace(/…$/, ''))} <span>${allowed.filter((c) => ids.includes(c.id)).length}/${allowed.length}</span></button>`;
    },
    /** @param {() => void} onChange @param {(preview?: Record<string,number>) => void} [onResize] */
    bind(onChange, onResize) {
      const button = trigger();
      if (!button) return;
      const owner = storageKey(),
        customer = scope(),
        restricted = viewer();
      const current = () =>
        owner === storageKey() && customer === scope() && restricted === viewer();
      button.onclick = () => {
        if (!current() || opener) return;
        opener = button;
        button.setAttribute('aria-expanded', 'true');
        const dialog = columnEditor(permitted(), read(), defaults, (draft, reset) => {
          if (!current() || !opener?.isConnected) return;
          write(draft);
          if (reset) save(owner + ':widths', null);
          onChange();
        });
        // A facts refresh replaces the toolbar synchronously through preserveMenu.
        // Navigation or sign-out instead invalidates the whole draft.
        const observer = new MutationObserver(() => {
          if (current() && trigger()) opener = trigger();
          else dialog.close();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        dialog.onclose = () => {
          observer.disconnect();
          dialog.remove();
          opener = null;
          const next = trigger();
          if (!next) return;
          next.setAttribute('aria-expanded', 'false');
          if (!current() || next.closest('[hidden]')) return;
          const menu = /** @type {HTMLElement} */ (next.closest('[popover]'));
          if (menu && !menu.matches(':popover-open')) menu.showPopover();
          next.focus({ preventScroll: true });
        };
        document.body.append(dialog);
        dialog.showModal();
      };
      const saved = widths();
      for (const grip of /** @type {NodeListOf<HTMLElement>} */ (
        document.querySelectorAll(`[data-resize-table="${CSS.escape(tableId)}"]`)
      )) {
        const column = byId.get(grip.dataset.resizeColumn);
        if (!column) continue;
        const preview = onResize
          ? (width) => {
              onResize(width == null ? widths() : resized(column.id, width));
            }
          : undefined;
        bindColumnResize(
          grip,
          column,
          saved[column.id],
          (width) => {
            if (!current() || !grip.isConnected) return;
            const sizes = resized(column.id, width);
            save(owner + ':widths', Object.keys(sizes).length ? sizes : null);
            const focused = document.activeElement === grip;
            onResize?.();
            if (focused && !grip.isConnected && current()) {
              const next = /** @type {HTMLElement} */ (
                document.querySelector(
                  `[data-resize-table="${CSS.escape(tableId)}"][data-resize-column="${CSS.escape(column.id)}"]`,
                )
              );
              next?.focus({ preventScroll: true });
            }
          },
          preview,
        );
      }
    },
  };
}

function columnIcon(path) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
}

/** @param {ConsoleColumn<unknown>[]} columns @param {string[]} selected @param {string[]} defaults @param {(ids:string[], reset:boolean)=>void} apply */
function columnEditor(columns, selected, defaults, apply) {
  const dialog = document.createElement('dialog');
  dialog.className = 'column-editor';
  dialog.setAttribute('aria-label', 'Edit columns');
  dialog.innerHTML = `<div class="column-title"><h2>Edit columns</h2><button type="button" aria-label="Close" autofocus>${columnIcon('M18 6 6 18M6 6l12 12')}</button></div>
    <div class="column-body"><p>Drag to reorder or use the arrows. On smaller screens, extra fields appear under the name.</p>
    ${columns.length > 6 ? '<input type="search" aria-label="Search columns" placeholder="Search columns">' : ''}
    <div class="column-groups"></div><span class="visually-hidden" role="status"></span></div>
    <div class="column-footer"><button type="button" data-column-reset>Reset to default</button><button type="button">Cancel</button><button type="button" class="primary">Apply</button></div>`;
  const [close, reset, cancel, confirm] = dialog.querySelectorAll('button'),
    search = dialog.querySelector('input'),
    groups = dialog.querySelector('.column-groups'),
    status = dialog.querySelector('[role=status]'),
    byId = new Map(columns.map((c) => [c.id, c]));
  let draft = selected.filter((key) => byId.has(key)),
    resetWidths = false;
  close.onclick = cancel.onclick = () => dialog.close();
  dialog.onclick = (e) => {
    if (e.target === dialog && e.clientX < dialog.getBoundingClientRect().left) dialog.close();
  };
  dialog.onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      dialog.close();
    }
  };
  confirm.onclick = () => {
    dialog.close();
    apply(draft, resetWidths);
  };
  reset.onclick = () => {
    draft = defaults.filter((key) => byId.has(key));
    resetWidths = true;
    if (search) search.value = '';
    paint();
    status.textContent = 'Default columns and automatic widths selected.';
  };
  if (search) search.oninput = () => paint();
  function move(from, to, action) {
    if (!byId.has(draft[to]) || byId.get(draft[to]).fixed) return;
    const [key] = draft.splice(from, 1);
    draft.splice(to, 0, key);
    paint(key, action);
    status.textContent = `${byId.get(key).heading}, position ${to + 1} of ${draft.length}.`;
  }
  function paint(focusKey = '', action = '') {
    const query = search?.value.trim().toLowerCase() || '';
    const shown = draft.map((key) => byId.get(key)),
      available = columns.filter((c) => !draft.includes(c.id));
    const section = (title, items) => {
      const matches = items.filter((c) => c.heading.toLowerCase().includes(query));
      return `<section aria-label="${title}"><h3>${title} <span>${matches.length}</span></h3>${matches.map(field).join('') || `<p>${query ? 'No matching columns' : 'No columns available'}</p>`}</section>`;
    };
    function field({ id, heading, fixed }) {
      const index = draft.indexOf(id);
      const button = (label, path, disabled = false) =>
        `<button type="button" data-edit="${label}" aria-label="${label} ${esc(heading)}" title="${label}" aria-disabled="${disabled}">${columnIcon(path)}</button>`;
      return `<div class="column-field" data-field="${esc(id)}">${!fixed && index >= 0 ? '<span class="column-handle" aria-hidden="true">⠿</span>' : ''}<span class="column-label">${esc(heading)}</span>${
        fixed
          ? '<small>Fixed</small>'
          : index < 0
            ? button('Add', 'M5 12h14M12 5v14')
            : button(
                'Move up',
                'M12 20V4m-6 6 6-6 6 6',
                !shown[index - 1] || shown[index - 1].fixed,
              ) +
              button(
                'Move down',
                'M12 4v16m-6-6 6 6 6-6',
                !shown[index + 1] || shown[index + 1].fixed,
              ) +
              button('Remove', 'M5 12h14')
      }</div>`;
    }
    groups.innerHTML = section('Shown', shown) + section('Available', available);
    for (const row of /** @type {NodeListOf<HTMLElement>} */ (
      groups.querySelectorAll('[data-field]')
    )) {
      const key = row.dataset.field,
        index = draft.indexOf(key);
      const handle = /** @type {HTMLElement} */ (row.querySelector('.column-handle'));
      if (handle) bindColumnDrag(handle, row, (to) => move(index, draft.indexOf(to), 'Move up'));
      for (const button of row.querySelectorAll('button')) {
        const edit = button.dataset.edit;
        if (key === focusKey && edit === action) button.focus();
        button.onclick = () => {
          if (button.ariaDisabled === 'true') return;
          if (edit.startsWith('Move'))
            return move(index, index + (edit === 'Move up' ? -1 : 1), edit);
          if (index >= 0) draft.splice(index, 1);
          else draft.splice(draft.at(-1) === 'actions' ? draft.length - 1 : draft.length, 0, key);
          paint(key, index >= 0 ? 'Add' : 'Remove');
          status.textContent = `${byId.get(key).heading} ${index >= 0 ? 'removed' : 'added'}.`;
        };
      }
    }
  }
  paint();
  return dialog;
}

/** @param {HTMLElement} handle @param {HTMLElement} row @param {(id:string)=>void} move */
function bindColumnDrag(handle, row, move) {
  handle.onpointerdown = (event) => {
    if (event.button !== 0) return;
    handle.setPointerCapture(event.pointerId);
    row.classList.add('column-dragging');
    let target;
    handle.onpointermove = (e) => {
      target?.classList.remove('column-before', 'column-after');
      target = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-field]');
      if (!target?.querySelector('.column-handle') || target === row) target = null;
      target?.classList.add(
        target.getBoundingClientRect().top < row.getBoundingClientRect().top
          ? 'column-before'
          : 'column-after',
      );
    };
    handle.onpointerup = () => {
      if (target) move(target.dataset.field);
    };
    handle.onlostpointercapture = () => {
      row.classList.remove('column-dragging');
      target?.classList.remove('column-before', 'column-after');
      handle.onpointermove = handle.onpointerup = null;
    };
  };
}

/** Pass the chooser's table ID to opt in to resizing.
 * @param {ConsoleColumn<unknown>} column @param {string} [tableId] */
function consoleColumnHeading(column, sort, sortAttribute, tableId) {
  const key = column.id,
    { min, max } = columnLimits(column);
  const grip =
    tableId && key !== 'actions'
      ? `<span class="column-resizer" data-resize-table="${esc(tableId)}" data-resize-column="${esc(key)}" role="separator" aria-label="Resize ${esc(column.heading)}" aria-orientation="vertical" aria-valuemin="${min}" aria-valuemax="${max}" aria-valuenow="${columnWidth(column, column.width ?? 150)}" tabindex="0" title="Drag or use arrow keys to resize. Double-click or press Enter for automatic width."></span>`
      : '';
  return `<th scope="col" class="table-column-${esc(key)}"${column.sort ? ` aria-sort="${sort === key ? 'ascending' : sort === key + '-desc' ? 'descending' : 'none'}"` : ''}>${column.sort ? `<button type="button" class="table-sort" ${sortAttribute}="${esc(key)}">${esc(column.heading)}</button>` : column.headingHidden ? `<span class="visually-hidden">${esc(column.heading)}</span>` : esc(column.heading)}${grip}</th>`;
}

// A table can rebind the same heading after a partial refresh.
const columnResizeObservers = new WeakMap();

/** @param {HTMLElement} grip @param {ColumnSize} column @param {number} saved @param {(width:number|null)=>void} commit @param {(width:number|null)=>void} [preview] */
function bindColumnResize(grip, column, saved, commit, preview) {
  const heading = grip.closest('th'),
    table = heading.closest('table'),
    track = table.querySelectorAll('col')[heading.cellIndex] || heading;
  const { min, max } = columnLimits(column);
  const measure = () => heading.offsetWidth;
  const clamp = (width) =>
    Math.min(columnWidth(column, width), Number(grip.getAttribute('aria-valuemax')));
  const announce = (actual = measure()) => {
    if (!actual) return;
    grip.setAttribute('aria-valuenow', String(actual));
    if (actual > Number(grip.getAttribute('aria-valuemax')))
      grip.setAttribute('aria-valuemax', String(actual));
  };
  function paint(width) {
    track.style.width = width == null ? '' : width + 'px';
    announce();
  }
  if (!preview) {
    if (saved != null) paint(saved);
    else announce();
  }
  columnResizeObservers.get(grip)?.disconnect();
  const observer = new ResizeObserver(([entry]) =>
    announce(Math.round(entry.borderBoxSize[0].inlineSize)),
  );
  observer.observe(heading);
  columnResizeObservers.set(grip, observer);
  function update(width) {
    if (!preview) paint(width);
    commit(width);
  }
  grip.onclick = (e) => e.stopPropagation();
  grip.ondblclick = (e) => {
    e.stopPropagation();
    update(null);
  };
  grip.onkeydown = (e) => {
    const width = measure();
    const keys = {
      ArrowLeft: width - 16,
      ArrowRight: width + 16,
      Home: min,
      End: max,
      Enter: null,
    };
    if (!Object.hasOwn(keys, e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'ArrowRight' && clamp(keys.ArrowRight) <= width) return;
    update(e.key === 'Enter' ? null : clamp(keys[e.key]));
  };
  grip.onpointerdown = (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    grip.setPointerCapture(e.pointerId);
    const start = measure(),
      previous = track.style.width;
    let requested = start;
    grip.onpointermove = (next) => {
      requested = clamp(start + next.clientX - e.clientX);
      if (preview) preview(requested);
      else paint(requested);
    };
    grip.onpointerup = () => {
      grip.onpointermove = grip.onlostpointercapture = null;
      if (requested !== start) commit(requested);
      else if (preview) preview(null);
      else track.style.width = previous;
    };
    grip.onlostpointercapture = () => {
      grip.onpointermove = grip.onpointerup = null;
      if (preview) preview(null);
      else track.style.width = previous;
      announce();
    };
  };
}
