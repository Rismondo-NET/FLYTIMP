const fleetBoards = {
  risk: 'Risk and CVEs',
  baselines: 'Baseline and drift',
  software: 'Software',
};
/** @template T @typedef {{items: T[], offset: number, limit: number, total: number, nextOffset: number | null, enabled?: boolean, truncated?: boolean}} FleetConsolePage */
/** @typedef {{id: string, name: string, tags: string[], connectionStatus: string | null}} FleetConsoleCustomer */
/** @typedef {{name: string, key?: string, appSetId?: string, appSetRevision?: number, customers?: object[], customerCount?: number, nextCustomerOffset?: number | null}} FleetConsoleRow */

const canViewMspFleet = () =>
  ['admin', 'operator'].includes(currentUser.role) && !currentUser.portalOnly;

function mspFleetView() {
  if (!canViewMspFleet())
    return empty('Operator access required', 'Fleet boards are available to console operators.');
  const board = mspFleetBoard();
  return (
    title(
      'Customers',
      'Fleet boards',
      'Compare risk, app sets and software across the workspaces you can access.',
    ) +
    `<nav class="application-tabs fleet-board-tabs" aria-label="Fleet boards">${Object.entries(
      fleetBoards,
    )
      .map(
        ([id, label]) =>
          `<a href="#customers/fleet?board=${id}" ${board === id ? 'aria-current="page"' : ''}>${label}</a>`,
      )
      .join('')}</nav>
    <section class="panel">${board !== 'baselines' ? `<form id="fleet-filter" class="operations-filter"><label>${board === 'risk' ? 'Find CVE or product' : 'Find software or publisher'}<input maxlength="150" type="search" name="search"></label><button>Search</button></form>` : ''}<div id="fleet-results" aria-live="polite"><p>Loading fleet evidence…</p></div></section>`
  );
}

function mspFleetBoard() {
  const board = new URLSearchParams(readConsoleRoute().query).get('board');
  return Object.hasOwn(fleetBoards, board) ? board : 'risk';
}

function fleetPageControls(offset, count, total, nextOffset, label) {
  if (!count || (!offset && nextOffset == null)) return '';
  return `<div class="actions operations-pagination"><button type="button" data-page="previous" ${offset ? '' : 'disabled'}>Previous</button><span>${count ? offset + 1 + '–' + (offset + count) : '0'} of ${esc(total)} ${label}</span><button type="button" data-page="next" ${nextOffset == null ? 'disabled' : ''}>Next</button></div>`;
}

function bindFleetPages(root, offset, previousStep, nextOffset, load) {
  const previous = /** @type {HTMLButtonElement} */ (root.querySelector('[data-page="previous"]')),
    next = /** @type {HTMLButtonElement} */ (root.querySelector('[data-page="next"]'));
  if (!previous || !next) return;
  previous.onclick = () => load(Math.max(0, offset - previousStep));
  next.onclick = () => {
    if (nextOffset != null) load(nextOffset);
  };
}

function fleetRiskLabels(row) {
  return [
    consoleLabel(row.severity),
    row.kev && 'Known exploited',
    row.eol && 'Out of support',
    row.incomplete && 'Incomplete evidence',
  ]
    .filter(Boolean)
    .join(' · ');
}

function fleetBoardMarkup(board, data) {
  if (data.enabled === false)
    return '<p class="notice">Risk feeds are off. Enable them in Risk insight to populate this board.</p>';
  const baseline = board === 'baselines',
    risk = board === 'risk',
    count = (n) => (n == null ? 'Unknown' : consoleNumber(n));
  const headings = baseline
    ? ['App set', 'Revision', 'Current', 'Drifted', 'Missing', 'Unknown']
    : [
        risk ? 'CVE / product' : 'Software',
        risk ? 'Risk evidence' : 'Software evidence',
        'Customers',
        'Observed devices',
        'Observations',
      ];
  return `${data.truncated ? '<p class="notice">This board reached its observation or row limit. Search for a specific finding or product.</p>' : ''}
    ${!baseline ? '<p class="muted">Device counts are lower bounds from customers with available counts.</p>' : ''}
    ${
      data.items.length
        ? `<div class="table-wrap"><table><thead><tr>${headings.map((label) => `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>${data.items
            .map(
              (row, index) =>
                `<tr><td><button class="table-link" type="button" data-fleet-row="${index}">${esc(row.name)}</button></td>${
                  baseline
                    ? `<td>${esc(row.appSetRevision)}${row.appSetRevision !== row.headRevision ? `<small>Head ${esc(row.headRevision)}</small>` : ' · Head'}</td>${['current', 'drifted', 'missing', 'unknown'].map((key) => `<td>${count(row.counts[key])}</td>`).join('')}`
                    : `<td>${risk ? esc(fleetRiskLabels(row)) : `${esc([row.publisher, row.platform, row.architecture].filter(Boolean).join(' · ') || 'Unknown')}<small>${count(row.managedCustomerCount)} with managed matches</small>`}</td><td>${count(row.customerCount)}</td><td>${count(row.deviceCount)}<small>${count(row.countedCustomers)} customers counted</small></td><td>${count(row.observationCount)}</td>`
                }</tr>`,
            )
            .join('')}</tbody></table></div>`
        : '<p>No matching evidence was returned.</p>'
    }`;
}

function bindMspFleet() {
  const root = $('#fleet-results');
  if (!root || !canViewMspFleet()) return;
  const board = mspFleetBoard(),
    form = /** @type {BrowserForm} */ ($('#fleet-filter')),
    limit = 50;
  let generation = 0,
    search = '';
  async function load(offset) {
    const request = ++generation,
      current = () => root.isConnected && request === generation;
    root.setAttribute('aria-busy', 'true');
    try {
      const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      if (search) query.set('search', search);
      const data = await /** @type {Promise<FleetConsolePage<FleetConsoleRow>>} */ (
        api('/msp/fleet/' + board + '?' + query)
      );
      if (!current()) return;
      root.innerHTML =
        fleetBoardMarkup(board, data) +
        fleetPageControls(data.offset, data.items.length, data.total, data.nextOffset, 'rows');
      bindFleetPages(root, data.offset, limit, data.nextOffset, load);
      root.querySelectorAll('button[data-fleet-row]').forEach((node) => {
        const button = /** @type {HTMLButtonElement} */ (node);
        button.onclick = () =>
          openFleetDrilldown(board, data.items[Number(button.dataset.fleetRow)]);
      });
    } catch (error) {
      if (current())
        root.innerHTML = `<p class="error-text" role="alert">${esc(/** @type {Error} */ (error).message)}</p><button id="fleet-retry" type="button">Retry</button>`;
      if (current()) $('#fleet-retry').onclick = () => load(offset);
    } finally {
      if (current()) root.setAttribute('aria-busy', 'false');
    }
  }
  if (form)
    form.onsubmit = (event) => {
      event.preventDefault();
      search = String(new FormData(form).get('search')).trim();
      load(0);
    };
  load(0);
}

function openFleetDrilldown(board, selected) {
  const baseline = board === 'baselines',
    risk = board === 'risk',
    limit = 20;
  modal(
    `<h2>${esc(selected.name)}${baseline ? ' · Revision ' + esc(selected.appSetRevision) : ''}</h2><div id="fleet-drilldown" aria-live="polite"><p>Loading customer evidence…</p></div>`,
    { wide: true },
  );
  const root = $('#fleet-drilldown');
  let generation = 0;
  async function load(offset) {
    const request = ++generation,
      current = () => root.isConnected && request === generation;
    root.setAttribute('aria-busy', 'true');
    try {
      const query = new URLSearchParams({ limit: String(limit) });
      if (baseline) {
        query.set('offset', String(offset));
        query.set('revision', selected.appSetRevision);
      } else {
        query.set('key', selected.key);
        query.set('customerOffset', String(offset));
      }
      const data =
        await /** @type {Promise<FleetConsolePage<FleetConsoleRow> & FleetConsoleRow>} */ (
          api(
            '/msp/fleet/' +
              board +
              (baseline ? '/' + encodeURIComponent(selected.appSetId) : '') +
              '?' +
              query,
          )
        );
      if (!current()) return;
      const row = baseline ? data : data.items[0];
      if (!row) {
        root.innerHTML =
          '<p>This finding is no longer available in the current fleet evidence.</p>';
        return;
      }
      const customers = baseline ? data.items : row.customers,
        next = baseline ? data.nextOffset : row.nextCustomerOffset,
        total = baseline ? data.total : row.customerCount;
      root.innerHTML =
        `<div class="table-wrap"><table><thead><tr><th scope="col">Customer</th>${baseline ? '<th scope="col">Baseline status</th><th scope="col">Missing entries</th><th scope="col">Default revision</th>' : '<th scope="col">Evidence</th><th scope="col">Observed devices</th><th scope="col">Observations</th>'}</tr></thead><tbody>${customers
          .map(
            (c, index) =>
              `<tr><td><button class="table-link" type="button" data-fleet-customer="${index}">${esc(c.customerName)}</button></td>${
                baseline
                  ? `<td>${esc(consoleLabel(c.status))}</td><td>${esc(c.missingEntries)} of ${esc(c.entryCount)}</td><td>${esc(c.defaultRevision ?? '—')}</td>`
                  : `<td>${risk ? esc(fleetRiskLabels(c)) : c.managed ? 'Managed match' : 'No managed match'}</td><td>${esc(c.deviceCount ?? 'Unknown')}</td><td>${esc(c.observationCount)}</td>`
              }</tr>`,
          )
          .join('')}</tbody></table></div>` +
        fleetPageControls(offset, customers.length, total, next, 'customers');
      bindFleetPages(root, offset, limit, next, load);
      bindFleetCustomerLinks(
        root,
        customers,
        baseline ? 'overview' : risk ? 'reporting/risk' : 'software',
      );
    } catch (error) {
      if (current())
        root.innerHTML = `<p class="error-text" role="alert">${esc(/** @type {Error} */ (error).message)}</p>`;
    } finally {
      if (current()) root.setAttribute('aria-busy', 'false');
    }
  }
  load(0);
}

function bindFleetCustomerLinks(root, customers, destination) {
  root.querySelectorAll('button[data-fleet-customer]').forEach((node) => {
    const button = /** @type {HTMLButtonElement} */ (node);
    button.onclick = () => {
      const row = customers[Number(button.dataset.fleetCustomer)],
        id = row.tenantId || row.id;
      if (!tenants.some((t) => t.id === id))
        return toast('Refresh the workspace to open this customer.', true);
      closeModal();
      perform(() => switchCustomer(id, destination));
    };
  });
}

function openFleetCustomerSwitcher() {
  modal(
    '<h2>Find customer</h2><form id="fleet-customers-filter" class="operations-filter fleet-customers-filter" data-modal-filter><label>Customer name or ID<input name="search" maxlength="150" type="search" autofocus></label><label>Tags<input name="tags" placeholder="e.g. pilot" aria-describedby="fleet-customers-tag-hint"></label><small id="fleet-customers-tag-hint">Separate tags with commas. Any tag can match.</small></form><p id="fleet-customers-count" class="visually-hidden" role="status"></p><div id="fleet-customers-results" class="fleet-customers-results"><p>Loading customers…</p></div>',
  );
  const dialog = $('#modal'),
    root = $('#fleet-customers-results'),
    form = /** @type {BrowserForm} */ ($('#fleet-customers-filter')),
    limit = 50;
  let generation = 0,
    timer;
  async function load(offset) {
    if (!root.isConnected || !dialog.open) return;
    const request = ++generation,
      current = () => root.isConnected && dialog.open && request === generation,
      fields = new FormData(form),
      search = String(fields.get('search')).trim(),
      tags = String(fields.get('tags'))
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean);
    root.setAttribute('aria-busy', 'true');
    try {
      const query = new URLSearchParams({ search, limit: String(limit), offset: String(offset) });
      tags.forEach((tag) => query.append('tag', tag));
      const data = await /** @type {Promise<FleetConsolePage<FleetConsoleCustomer>>} */ (
        api('/msp/customers?' + query)
      );
      if (!current()) return;
      const rows = data.items.map((c, index) => {
        const local = c.id === 'local',
          active = c.id === tenantId,
          connection = c.connectionStatus || 'unknown',
          activeStatus = active && (local || connection === 'connected'),
          status = activeStatus ? 'Active' : consoleLabel(connection),
          matchesId = search && c.id.toLowerCase().includes(search.toLowerCase()),
          note = local
            ? '<small>No tenant</small>'
            : matchesId
              ? `<small class="mono">${esc(c.id)}</small>`
              : '';
        return `<tr><th scope="row"><button class="fleet-customers-name" type="button" data-fleet-customer="${index}"${active ? ' aria-current="true"' : ''}>${local ? 'Local packaging' : esc(c.name)}</button>${note}</th><td><span class="fleet-customers-status" data-connection="${esc(connection)}"${activeStatus && !local ? ' title="Current workspace · Connected"' : ''}>${esc(status)}</span>${active && !activeStatus ? '<small>Active workspace</small>' : ''}</td><td><div class="fleet-customers-tags">${c.tags.length ? c.tags.map((tag) => `<span>${esc(tag)}</span>`).join('') : '—'}</div></td></tr>`;
      });
      root.innerHTML =
        (rows.length
          ? `<div class="table-wrap"><table><thead><tr><th scope="col">Customer</th><th scope="col">Status</th><th scope="col">Tags</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
          : '<p>No customers match these filters.</p>') +
        fleetPageControls(data.offset, data.items.length, data.total, data.nextOffset, 'customers');
      // Filtering as you type announces the count, not the whole table.
      const count = $('#fleet-customers-count');
      if (count)
        count.textContent = data.total
          ? `${data.total.toLocaleString()} ${data.total === 1 ? 'customer' : 'customers'}`
          : 'No customers match these filters.';
      bindFleetPages(root, data.offset, limit, data.nextOffset, (next) => {
        if (current()) load(next);
      });
      bindFleetCustomerLinks(root, data.items, 'overview');
    } catch (error) {
      if (current())
        root.innerHTML = `<p class="error-text" role="alert">${esc(/** @type {Error} */ (error).message)}</p>`;
    } finally {
      if (current()) root.setAttribute('aria-busy', 'false');
    }
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    clearTimeout(timer);
    load(0);
  };
  form.onkeydown = (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  };
  form.oninput = () => {
    generation++;
    clearTimeout(timer);
    timer = setTimeout(() => load(0), 250);
  };
  load(0);
}
