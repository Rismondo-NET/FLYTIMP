/**
 * @template Row
 * @typedef {{id: string, heading: string, cell: (row: Row) => string, sort?: (row: Row) => string | number, default?: boolean, fixed?: boolean, headingHidden?: boolean}} ConsoleColumn
 */

/**
 * @template Row
 * @param {string} tableId
 * @param {ConsoleColumn<Row>[]} columns
 * @param {() => string} userId
 */
function createColumnChooser(tableId, columns, userId) {
  const id = tableId + '-columns',
    defaults = columns
      .filter((column) => column.fixed || column.default)
      .map((column) => column.id),
    memory = new Map();
  const storageKey = () => `factory-columns:${encodeURIComponent(userId() || '')}:${tableId}`;
  /** @param {unknown} selection */
  const normalize = (selection) => {
    if (!Array.isArray(selection)) return defaults.slice();
    const selected = new Set(selection);
    return columns
      .filter((column) => column.fixed || selected.has(column.id))
      .map((column) => column.id);
  };
  const read = () => {
    const key = storageKey();
    if (memory.has(key)) return memory.get(key);
    try {
      return normalize(JSON.parse(localStorage.getItem(key)));
    } catch {
      return normalize(undefined);
    }
  };
  /** @param {unknown} selection */
  const write = (selection) => {
    const key = storageKey(),
      value = normalize(selection);
    memory.set(key, value);
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // The current session can still choose columns if browser storage is unavailable.
    }
  };
  const elements = () => ({
    trigger: /** @type {HTMLButtonElement} */ (document.getElementById(id + '-button')),
    panel: document.getElementById(id),
  });
  /** @param {() => void} refresh @param {HTMLElement} [target] */
  const preserveMenu = (refresh, target) => {
    const { panel, trigger } = elements(),
      open = panel?.matches(':popover-open'),
      focus = target || /** @type {HTMLElement} */ (document.activeElement),
      restoreTrigger = focus === trigger;
    const selector = panel?.contains(focus)
      ? focus instanceof HTMLInputElement
        ? `input[value="${CSS.escape(focus.value)}"]`
        : '[data-column-reset]'
      : '';
    refresh();
    if (!open) return;
    const next = elements();
    if (!next.panel) return;
    if (!next.panel.matches(':popover-open')) next.panel.showPopover();
    if (selector) /** @type {HTMLElement} */ (next.panel.querySelector(selector))?.focus();
    else if (restoreTrigger) next.trigger?.focus();
  };
  return {
    defaults,
    normalize,
    read,
    write,
    preserveMenu,
    visible: (ids = read()) => columns.filter((column) => ids.includes(column.id)),
    markup(ids = read(), label = 'Columns') {
      return `<button type="button" id="${esc(id)}-button" popovertarget="${esc(id)}" aria-controls="${esc(id)}" aria-expanded="false">${esc(label)}</button><div id="${esc(id)}" class="table-column-picker" popover="auto" role="group" aria-label="Table columns">${columns.map((column) => `<label class="table-column-option"><input type="checkbox" value="${esc(column.id)}" ${ids.includes(column.id) ? 'checked' : ''} ${column.fixed ? 'disabled' : ''}>${esc(column.heading)}</label>`).join('')}<button type="button" data-column-reset class="quiet-action">Reset to default</button></div>`;
    },
    /** @param {() => void} onChange */
    bind(onChange) {
      const { trigger, panel } = elements();
      if (!trigger || !panel) return;
      panel.onbeforetoggle = (event) => {
        const open = event.newState === 'open';
        trigger.setAttribute('aria-expanded', String(open));
        if (open) {
          const anchor = trigger.getBoundingClientRect();
          panel.style.setProperty(
            '--column-picker-right',
            `${Math.max(8, innerWidth - anchor.right)}px`,
          );
          panel.style.setProperty('--column-picker-bottom', `${anchor.bottom}px`);
        }
      };
      panel.onkeydown = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        panel.hidePopover();
        trigger.focus();
      };
      /** @param {HTMLElement} target */
      const update = (selection, target) => {
        write(selection);
        preserveMenu(onChange, target);
      };
      panel.onchange = (event) => {
        if (!(event.target instanceof HTMLInputElement)) return;
        const ids = [...panel.querySelectorAll('input:checked')].map(
          (input) => /** @type {HTMLInputElement} */ (input).value,
        );
        update(ids, event.target);
      };
      const reset = /** @type {HTMLButtonElement} */ (panel.querySelector('[data-column-reset]'));
      reset.onclick = () => update(defaults, reset);
    },
  };
}

/** @param {ConsoleColumn<unknown>} column */
function consoleColumnHeading(column, sort, sortAttribute) {
  const key = column.id;
  return `<th scope="col" class="table-column-${esc(key)}"${column.sort ? ` aria-sort="${sort === key ? 'ascending' : sort === key + '-desc' ? 'descending' : 'none'}"` : ''}>${column.sort ? `<button type="button" class="table-sort" ${sortAttribute}="${esc(key)}">${esc(column.heading)}</button>` : column.headingHidden ? `<span class="visually-hidden">${esc(column.heading)}</span>` : esc(column.heading)}</th>`;
}
