function bindingDraft(binding, suggestion) {
  if (!suggestion) return binding;
  const { kind, key, id } = suggestion;
  const value = kind === 'groups' ? [id] : id;
  return { ...binding, [kind]: { ...binding[kind], [key]: value } };
}

function bindingSuggestionFields(entry) {
  return ['groups', 'filters']
    .flatMap((kind) =>
      entry[kind].map(
        (mapping) =>
          `<p><strong>${esc(mapping.key)}</strong> · ${mapping.status === 'ready' ? 'Ready' : 'Missing'}${
            mapping.ids.length ? `<small>Saved: ${esc(mapping.ids.join(', '))}</small>` : ''
          }</p>${
            mapping.status === 'missing' && mapping.suggestions.length
              ? `<label>Suggested ${kind === 'groups' ? 'group' : 'filter'} for ${esc(mapping.key)}<select data-binding-suggestion data-kind="${kind}" data-key="${esc(mapping.key)}"><option value="">Review without suggestion</option>${mapping.suggestions
                  .map((option) => `<option value="${esc(option.id)}">${esc(option.name)}</option>`)
                  .join('')}</select></label>`
              : ''
          }`,
      ),
    )
    .join('');
}

function bindingReadinessView() {
  if (!isMsp()) return empty('MSP access required', 'Binding review requires all-customer access.');
  if (!consoleStaticReady('/app-sets')) return consoleStaticLoading('Binding readiness');
  return (
    title(
      'App sets & campaigns',
      'Binding readiness',
      'Check customer group and filter mappings alongside applied and pinned revisions.',
    ) +
    '<section class="panel"><div id="binding-matrix" aria-live="polite"><p>Loading customer bindings…</p></div></section>'
  );
}

function bindingMatrixMarkup(customers, sets) {
  return `<div class="table-wrap" tabindex="0" role="region" aria-label="App set by customer readiness matrix"><table class="binding-readiness-matrix"><thead><tr><th scope="col">App set</th>${customers.map((c) => `<th scope="col">${esc(c.name)}</th>`).join('')}</tr></thead><tbody>${sets
    .map(
      ({ set, result, error }, row) =>
        `<tr><th scope="row">${esc(set.name)}<small>Revision ${esc(result?.appSetRevision ?? set.revision)}</small></th>${
          error
            ? `<td colspan="${customers.length}" class="error-text">${esc(error)}</td>`
            : customers
                .map((customer, col) => {
                  const c = result.customers.find((item) => item.tenantId === customer.id);
                  if (!c) return '<td>Unavailable</td>';
                  const provisional =
                    (!c.groupSnapshotComplete && c.entries.some((e) => e.groups.length)) ||
                    c.filterStatus === 'unavailable';
                  const status =
                    c.drift === 'not-enrolled'
                      ? 'Not enrolled'
                      : c.ready
                        ? 'Ready'
                        : 'Needs mappings';
                  return `<td><details><summary>${reportChip(status, status === 'Ready' ? 'success' : 'warning')}</summary><p>${esc(consoleLabel(c.drift))}${c.libraryUpdateAvailable ? ' · Library update available' : ''}</p>${
                    provisional
                      ? '<p class="muted">Saved mappings are provisional while the directory catalogue is incomplete.</p>'
                      : ''
                  }${c.entries
                    .map(
                      (e, entry) =>
                        `<section class="binding-matrix-entry"><strong>${esc(e.name)}</strong><small>Pinned ${esc(e.pinnedRevision)} · applied ${esc(e.appliedRevision ?? '—')} · head ${esc(e.libraryHeadRevision)} · ${esc(consoleLabel(e.drift))}</small>${
                          e.groups.length || e.filters.length
                            ? `<form data-binding-cell="${row}:${col}:${entry}">${bindingSuggestionFields(e)}<button ${c.directoryId ? '' : 'disabled'}>Review and apply mappings</button></form>`
                            : '<p>No group or filter mappings required.</p>'
                        }</section>`,
                    )
                    .join('')}</details></td>`;
                })
                .join('')
        }</tr>`,
    )
    .join('')}</tbody></table></div>`;
}

function bindBindingReadiness() {
  const root = $('#binding-matrix');
  if (!root) return;
  const requested = new URLSearchParams(readConsoleRoute().query).get('set'),
    sets = requested
      ? [...applicationSets].sort((a, b) => Number(b.id === requested) - Number(a.id === requested))
      : applicationSets;
  const pageSize = 8;
  let setOffset = 0,
    customerOffset = 0,
    generation = 0;
  async function load() {
    const request = ++generation;
    const current = () => root.isConnected && request === generation;
    root.setAttribute('aria-busy', 'true');
    try {
      if (!sets.length) {
        root.innerHTML = '<p>No application sets to review.</p>';
        return;
      }
      const customers = await /** @type {Promise<FleetConsolePage<FleetConsoleCustomer>>} */ (
        api(
          '/msp/customers?' +
            new URLSearchParams({
              limit: String(pageSize),
              offset: String(customerOffset),
            }),
        )
      );
      if (!current()) return;
      if (!customers.items.length) {
        root.innerHTML = '<p>No customers to review.</p>';
        return;
      }
      const query = new URLSearchParams();
      customers.items.forEach((c) => query.append('tenantIds', c.id));
      const rows = await Promise.all(
        sets.slice(setOffset, setOffset + pageSize).map(async (set) => {
          try {
            const result =
              await /** @type {Promise<{appSetRevision: number, customers: {tenantId: string, directoryId: string, entries: {entryId: string, bindingRevision: number}[]}[]}>} */ (
                api(`/app-sets/${encodeURIComponent(set.id)}/binding-readiness?${query}`)
              );
            if (result.appSetRevision !== set.revision)
              throw Error(
                'App set revision changed. Refresh the workspace to review the new revision.',
              );
            return { set, result };
          } catch (error) {
            return { set, error: /** @type {Error} */ (error).message };
          }
        }),
      );
      if (!current()) return;
      root.innerHTML =
        bindingMatrixMarkup(customers.items, rows) +
        `<div class="binding-pagination">${
          setOffset || setOffset + rows.length < sets.length
            ? `<div class="actions"><button type="button" id="binding-prev-sets" ${setOffset ? '' : 'disabled'}>Previous app sets</button><span>${setOffset + 1}–${setOffset + rows.length} of ${sets.length} app sets</span><button type="button" id="binding-next-sets" ${setOffset + rows.length < sets.length ? '' : 'disabled'}>Next app sets</button></div>`
            : ''
        }${
          customerOffset || customers.nextOffset != null
            ? `<div class="actions"><button type="button" id="binding-prev-customers" ${customerOffset ? '' : 'disabled'}>Previous customers</button><span>${customerOffset + 1}–${customerOffset + customers.items.length} of ${customers.total} customers</span><button type="button" id="binding-next-customers" ${customers.nextOffset == null ? 'disabled' : ''}>Next customers</button></div>`
            : ''
        }</div>`;
      $('#binding-prev-sets')?.addEventListener('click', () => {
        setOffset -= pageSize;
        load();
      });
      $('#binding-next-sets')?.addEventListener('click', () => {
        setOffset += pageSize;
        load();
      });
      $('#binding-prev-customers')?.addEventListener('click', () => {
        customerOffset -= pageSize;
        load();
      });
      $('#binding-next-customers')?.addEventListener('click', () => {
        customerOffset = customers.nextOffset;
        load();
      });
      root.querySelectorAll('form[data-binding-cell]').forEach((node) => {
        const form = /** @type {BrowserForm} */ (node);
        const [row, col, entry] = form.dataset.bindingCell.split(':').map(Number),
          customerId = customers.items[col].id,
          customer = rows[row].result.customers.find((c) => c.tenantId === customerId),
          mapping = customer.entries[entry];
        const selects = /** @type {NodeListOf<HTMLSelectElement>} */ (
          form.querySelectorAll('select')
        );
        form.onsubmit = (event) => {
          event.preventDefault();
          const suggestions = [...selects]
            .filter((select) => select.value)
            .map((select) => ({
              kind: select.dataset.kind,
              key: select.dataset.key,
              id: select.value,
            }));
          perform(() =>
            managedBindingForm(rows[row].set, customerId, mapping.entryId, {
              suggestions,
              directoryId: customer.directoryId,
              revision: mapping.bindingRevision,
              current,
              saved: load,
            }),
          );
        };
      });
    } catch (error) {
      if (current()) {
        root.innerHTML =
          '<p class="error-text" role="alert"></p><button type="button" id="binding-reload">Retry</button>';
        root.querySelector('p').textContent = /** @type {Error} */ (error).message;
        $('#binding-reload').onclick = load;
      }
    } finally {
      if (current()) root.setAttribute('aria-busy', 'false');
    }
  }
  load();
}
