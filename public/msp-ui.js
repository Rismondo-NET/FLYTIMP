let currentUser = /** @type {BrowserSession} */ ({}),
  fleet = /** @type {BrowserFleet} */ (null),
  sharedLibrary = /** @type {BrowserLibraryRevision[]} */ ([]),
  applicationSets = /** @type {BrowserAppSet[]} */ ([]),
  operators = /** @type {BrowserUser[]} */ ([]);
let catalogueDisplay = 'list';
let catalogueQuery = { q: '', provider: 'all', readiness: 'all', sort: 'recommended', offset: 0 },
  catalogueRequest = 0,
  catalogueSelectionScope = '';
/** @typedef {BrowserCatalogueItem & {version?: string}} CatalogueSource */
/** @typedef {CatalogueSource & {productKey?: string, variants?: CatalogueSource[]}} CatalogueProduct */
/** @typedef {{product: string, key: string, name: string, provider: string}} CatalogueSelection */
/** @type {Map<string, CatalogueSelection>} */
const catalogueSelections = new Map();
const catalogueScope = () => JSON.stringify([tenantId, state.tenant.directoryId]);
const cataloguePageSize = 48;
const catalogueVariantKey = (item) => item.provider + ':' + item.id;
const isMsp = () =>
  currentUser.role === 'admin' ||
  (currentUser.role === 'operator' && currentUser.tenantIds?.includes('*'));
function mspDisplayLabel(value) {
  return (
    {
      evergreen: 'Evergreen',
      winget: 'WinGet',
      github: 'GitHub Releases',
      manual: 'Manual',
      custom: 'Custom',
      offline: 'Offline',
      connected: 'Connected',
      error: 'Error',
      admin: 'Administrator',
      operator: 'Operator',
      viewer: 'Viewer',
    }[value] || value
  );
}
const customerName = (id) => tenants.find((t) => t.id === id)?.name || id;
function mspBoard() {
  if (!consoleDetailReady('fleet')) return consoleDetailLoading('fleet', 'All customers');
  const c = fleet.counts;
  return (
    title('Customers', 'All customers', 'Delivery status across the workspaces you can access.') +
    consoleFigures(
      [
        [
          'Workspaces',
          fleet.customers.length,
          fleet.customers.some((t) => t.id === 'local')
            ? 'Includes local packaging'
            : 'Customer workspaces',
          '#customers',
        ],
        ['Managed apps', c.apps || 0, 'Across all workspaces'],
        ['Published', c.published || 0, 'Confirmed Intune applications'],
        [
          'In progress',
          c.queued || 0,
          consoleCount(c.failed || 0, 'job') +
            (c.failed === 1 ? ' needs attention' : ' need attention'),
        ],
        ['Catalogue applications', '—', 'Grouped across sources', '#discover'],
      ],
      'msp',
    ) +
    `<section class="panel"><div class="panel-title"><h2>Customer delivery status</h2></div><div class="table-wrap"><table><thead><tr><th>Customer</th><th>Intune access</th><th>Applications</th><th>Published</th><th>Automation</th><th>Rings</th><th>Attention</th><th>Actions</th></tr></thead><tbody>${fleet.customers.map((t) => `<tr><td><strong>${esc(t.name)}</strong><small>${t.id === 'local' ? 'Local packaging worker' : esc(t.directoryId)}</small></td><td>${badge(t.connectionStatus, mspDisplayLabel(t.connectionStatus))}${t.connectionError ? `<small class="error-text">${esc(failureText(t.connectionError, t.id))}</small>` : ''}</td><td>${t.apps}</td><td>${t.published}</td><td>${t.automated} app${t.automated === 1 ? '' : 's'}</td><td>${t.ringCount} stage${t.ringCount === 1 ? '' : 's'}</td><td>${t.failed ? badge(`${t.failed} failure${t.failed === 1 ? '' : 's'}`) : '—'}</td><td>${button('Open customer', 'open-customer', t.id)}</td></tr>`).join('')}</tbody></table></div></section>` +
    `<div class="columns"><section class="panel"><div class="panel-title"><h2>Deployment campaigns</h2><a class="button small" href="#customers/app-sets">Manage app sets</a></div>${
      fleet.campaigns.length
        ? fleet.campaigns
            .slice(-5)
            .reverse()
            .map(
              (c) =>
                `<div class="event"><span class="dot"></span><div><strong>${esc(c.appSetName)}</strong><small>${c.targets.length} customer/application target${c.targets.length === 1 ? '' : 's'} · ${esc(c.stage)} · ${date(c.createdAt)}</small><div class="actions">${[...new Set(c.targets.map((t) => t.status))].map((status) => badge(status)).join('')}</div></div></div>`,
            )
            .join('')
        : empty(
            'Build a customer baseline',
            'Create a shared app set, select customers, then preview the deployment campaign.',
          )
    }</section><section class="panel"><div class="panel-title"><h2>Failed and interrupted jobs</h2></div>${
      fleet.jobs
        .filter((j) => j.needsAttention)
        .slice(-6)
        .reverse()
        .map(
          (j) =>
            `<div class="event"><span class="dot"></span><div><strong>${esc(j.application)} · ${esc(customerName(j.tenantId))}</strong><small>${esc(j.kind)} · ${date(j.finishedAt)}</small><p class="error-text">${esc(failureText(j.error, j.tenantId))}</p>${button('Inspect job', 'customer-jobs', j.tenantId)}</div></div>`,
        )
        .join('') ||
      empty(
        'No failed or interrupted jobs',
        'Discovery, build and upload errors appear here with the customer and failure reason.',
      )
    }</section></div>`
  );
}
function sourceCatalogue() {
  return (
    title(
      'APPLICATION CATALOGUE',
      'Catalogue',
      'Find an application to add to your workspace.',
      currentUser.role === 'viewer'
        ? ''
        : `<button type="button" id="catalogue-custom-app" class="catalogue-custom-app" popovertarget="catalogue-custom-menu">Add custom app<span class="catalogue-chevron" aria-hidden="true"></span></button><div class="row-menu" id="catalogue-custom-menu" popover="auto">${button('Track GitHub repository', 'track-github')}${button('Add manually', 'add-app')}</div>`,
    ) +
    `<div class="catalogue-toolbar"><label class="catalogue-search"><span class="visually-hidden">Search the full catalogue</span><input id="source-search" class="search" type="search" value="${esc(catalogueQuery.q)}" placeholder="Search applications or publishers"></label><label>Source<select id="source-provider"><option value="all">All sources</option><option value="evergreen" ${catalogueQuery.provider === 'evergreen' ? 'selected' : ''}>Evergreen</option><option value="winget" ${catalogueQuery.provider === 'winget' ? 'selected' : ''}>WinGet</option></select></label><label>Setup<select id="source-readiness"><option value="all">All applications</option><option value="template" ${catalogueQuery.readiness === 'template' ? 'selected' : ''}>Importable recipe</option><option value="configured" ${catalogueQuery.readiness === 'configured' ? 'selected' : ''}>Ready to configure</option></select></label><label>Sort<select id="source-sort"><option value="name" ${catalogueQuery.sort === 'name' ? 'selected' : ''}>Application A–Z</option><option value="name-desc" ${catalogueQuery.sort === 'name-desc' ? 'selected' : ''}>Application Z–A</option><option value="recommended" ${catalogueQuery.sort === 'recommended' ? 'selected' : ''}>Ready to configure first</option></select></label><div class="catalogue-view" role="group" aria-label="Catalogue view"><button id="source-grid-view" aria-pressed="${catalogueDisplay === 'grid'}">Grid</button><button id="source-list-view" aria-pressed="${catalogueDisplay === 'list'}">List</button></div></div>` +
    `<div class="result-count catalogue-result-count"><div class="catalogue-result-summary"><strong id="catalogue-result-total" role="status">Loading catalogue…</strong>${isMsp() ? button('Refresh sources', 'sync-catalogue', '', 'catalogue-text-button') : ''}<span id="catalogue-source-progress" role="status"></span></div><div class="catalogue-result-details">${assignmentStatusToolbar()}</div></div>` +
    '<div id="catalogue-quick-add"></div><div id="source-results"></div>'
  );
}
/** @param {CatalogueProduct} product */
function sourceProductMarkup(product) {
  const variants = product.variants || [product],
    key = product.productKey || catalogueVariantKey(product),
    selection = catalogueSelections.get(key),
    selected = variants.find((item) => catalogueVariantKey(item) === selection?.key),
    active = selected || product,
    label = esc(product.name);
  const quickAdd =
    currentUser.role !== 'viewer'
      ? `<label class="source-pick"><input type="checkbox" data-source-add${selected ? ' checked' : ''} aria-label="Select ${label} for quick add"></label>`
      : '';
  const variant =
    variants.length > 1
      ? `<span class="source-variant-control"><select class="source-variant" data-source-variant aria-label="Source for ${label}">${variants.map((item) => `<option value="${esc(catalogueVariantKey(item))}" ${catalogueVariantKey(active) === catalogueVariantKey(item) ? 'selected' : ''}>${esc(mspDisplayLabel(item.provider))}</option>`).join('')}</select><span class="catalogue-chevron" aria-hidden="true"></span></span>`
      : '';
  const delivery = sourceMembership(active);
  if (catalogueDisplay === 'list')
    return `<tr data-source-product="${esc(key)}">${quickAdd ? `<td class="catalogue-quick-add">${quickAdd}</td>` : ''}<th scope="row" data-source-card>${sourceRowIdentity(active)}</th><td class="catalogue-source">${variant || esc(mspDisplayLabel(active.provider))}</td><td data-source-status>${delivery.markup}</td><td data-source-action>${sourceRowAction(active, delivery.profiles)}</td></tr>`;
  return `<div class="source-product" data-source-product="${esc(key)}">${quickAdd}<div data-source-card>${sourceCardMarkup(active)}</div><div class="source-metadata">${variant}<span class="source-version mono" data-source-version>${esc(active.version || '')}</span><span data-source-action>${delivery.profiles.length ? sourceRowAction(active, delivery.profiles) : ''}</span></div><div data-source-status>${delivery.markup}</div></div>`;
}

function renderCatalogueTray() {
  const tray = $('#catalogue-quick-add');
  if (!tray) return;
  const count = catalogueSelections.size;
  $('.source-grid')?.classList.toggle('has-selection', count > 0);
  tray.innerHTML = count
    ? `<section class="library-selection catalogue-selection" aria-label="Quick add"><div class="catalogue-tray-title"><strong role="status">${count} selected</strong><div class="actions"><button type="button" class="primary" id="catalogue-review">Review &amp; add</button><button type="button" id="catalogue-clear">Clear selection</button></div></div><ul>${[...catalogueSelections.values()].map((item) => `<li>${esc(item.name)} <small>${esc(mspDisplayLabel(item.provider))}</small><button type="button" class="quiet-action" data-source-remove="${esc(item.product)}" aria-label="Remove ${esc(item.name)} from selection">×</button></li>`).join('')}</ul></section>`
    : '';
  const remove = (key) => {
    catalogueSelections.delete(key);
    tray.ownerDocument.querySelectorAll('[data-source-product]').forEach((node) => {
      if (/** @type {HTMLElement} */ (node).dataset.sourceProduct !== key) return;
      const box = node.querySelector('input[data-source-add]');
      if (box instanceof HTMLInputElement) box.checked = false;
    });
  };
  const clear = $('#catalogue-clear');
  if (clear)
    clear.onclick = () => {
      for (const key of catalogueSelections.keys()) remove(key);
      renderCatalogueTray();
      $('#source-search')?.focus();
    };
  const review = $('#catalogue-review');
  if (review) review.onclick = () => perform(reviewCatalogueSelection);
  tray.querySelectorAll('button[data-source-remove]').forEach((node) => {
    const control = /** @type {HTMLButtonElement} */ (node);
    control.onclick = () => {
      remove(control.dataset.sourceRemove);
      renderCatalogueTray();
      ($('#catalogue-review') || $('#source-search'))?.focus();
    };
  });
}
async function reviewCatalogueSelection() {
  if (page !== 'discover' || currentUser.role === 'viewer') return;
  const scope = catalogueScope(),
    pending = [...catalogueSelections.values()],
    current = () => page === 'discover' && scope === catalogueScope();
  let added = 0;
  const next = () => {
    if (!current()) return;
    const item = pending.shift();
    if (!item) {
      closeModal();
      renderCatalogueTray();
      ($('#catalogue-review') || $('#source-search'))?.focus();
      if (added) toast(`${added} application${added === 1 ? '' : 's'} added to the workspace.`);
      return;
    }
    const complete = (saved, proceed = true) => {
      if (!current()) return;
      catalogueSelections.delete(item.product);
      if (!saved.reused) added++;
      renderCatalogueTray();
      if (proceed) return next();
    };
    return inspectSource(item.key, 'auto', 'system', {
      complete,
      skip: next,
      remaining: pending.length + 1,
    });
  };
  await next();
}
function sourceLogo(item) {
  const recipe = state.recipe?.find(
    (r) =>
      r.source === item.provider &&
      (item.provider === 'evergreen' ? r.evergreenName : r.wingetId) === item.id &&
      r.iconSource === 'installer' &&
      !r.iconBase64,
  );
  const built = recipe && state.build?.find((b) => b.recipeId === recipe.id && b.hasIcon),
    src =
      item.iconUrl || (built ? '/api/tenants/' + tenantId + '/builds/' + built.id + '/icon' : '');
  return src
    ? '<img class="app-icon" src="' + esc(src) + '" alt="">'
    : '<span class="app-placeholder" aria-hidden="true"></span>';
}
function sourceAttribution(item) {
  const publisher = item.displayPublisher || item.publisher;
  if (publisher) return `<small title="Publisher">${esc(publisher)}</small>`;
  return item.websiteLabel
    ? `<small title="Application website">${esc(item.websiteLabel)}</small>`
    : '';
}
function sourceMembership(item) {
  const profiles = state.recipe.filter(
    (r) =>
      r.source === item.provider &&
      (item.provider === 'evergreen' ? r.evergreenName : r.wingetId) === item.id,
  );
  if (!profiles.length) return { profiles, markup: deliveryLane(0, 'neutral', 'Not added') };
  if (!consoleDetailReady('readiness'))
    return { profiles, markup: `<span role="status">${readinessLoadingText()}</span>` };

  const recipeIds = profiles.map((profile) => profile.id),
    packages = readinessSummary.recipes
      .filter((summary) => recipeIds.includes(summary.recipeId))
      .map((summary) => summary.packageSummary),
    current = packages.some((summary) => summary?.state === 'current'),
    behind = !current && packages.some((summary) => summary?.state === 'outdated'),
    built = current || behind,
    assignment = observedAssignments(recipeIds).label;
  let reached = built ? 2 : 1;
  let label = behind ? 'Package behind' : built ? 'Packaged' : 'Added';
  let note = '';
  if (assignment === 'Assigned') {
    reached = 4;
    label = behind ? 'Assigned · behind' : 'Assigned';
  } else if (assignment === 'Unassigned') {
    reached = 3;
    label = behind ? 'In Intune · behind' : 'In Intune';
  } else if (assignment === 'Refresh needed') {
    note = 'Refresh needed';
  } else if (assignment === 'Not checked') {
    // Either Intune was never read for this customer, or the app is there but its assignments could not be read.
    const inv = state.inventory,
      inIntune =
        inv?.directoryId === state.tenant.directoryId &&
        inv.apps?.some((app) => recipeIds.includes(app.recipeId));
    if (inIntune) {
      reached = 3;
      label = behind ? 'In Intune · behind' : 'In Intune';
      note = 'Assignments not checked';
    } else if (built) note = 'Intune not checked';
  }
  return { profiles, markup: deliveryLane(reached, behind ? 'behind' : 'current', label, note) };
}
function sourceIdentity(item) {
  return (
    '<span class="source-card-heading"><span class="source-icon">' +
    sourceLogo(item) +
    '</span><span class="source-name"><strong>' +
    esc(item.name) +
    '</strong>' +
    sourceAttribution(item) +
    '</span></span>'
  );
}
function sourceRowIdentity(item) {
  return (
    '<button type="button" class="catalogue-item" data-action="inspect-source" data-id="' +
    esc(catalogueVariantKey(item)) +
    '">' +
    sourceIdentity(item) +
    '</button>'
  );
}
function sourceRowAction(item, profiles) {
  if (profiles.length === 1)
    return `<a class="catalogue-row-action" href="${esc(applicationHref(profiles[0].id))}" aria-label="Open ${esc(item.name)}">Open</a>`;
  if (profiles.length > 1) {
    const menuId = 'catalogue-profiles-' + encodeURIComponent(catalogueVariantKey(item));
    return `<button type="button" class="catalogue-row-action" data-app-row-menu popovertarget="${esc(menuId)}" aria-label="Choose a saved profile for ${esc(item.name)}">Profiles (${profiles.length})</button><div class="row-menu" id="${esc(menuId)}" popover="auto">${profiles.map((r) => `<a href="${esc(applicationHref(r.id))}">${esc([r.profileName || 'Default', r.architecture, installationContextLabel(r.installContext || 'system')].filter(Boolean).join(' · '))}</a>`).join('')}</div>`;
  }
  const label = currentUser.role === 'viewer' ? 'View' : 'Add';
  return `<button type="button" class="catalogue-row-action" data-action="inspect-source" data-id="${esc(catalogueVariantKey(item))}" aria-label="${label} ${esc(item.name)}">${label}</button>`;
}
function updateCatalogueMembership(row, item) {
  const { profiles, markup } = sourceMembership(item);
  row.querySelector('[data-source-status]').innerHTML = markup;
  row.querySelector('[data-source-action]').innerHTML =
    catalogueDisplay === 'list' || profiles.length ? sourceRowAction(item, profiles) : '';
  bindAppRowMenus(row);
}
function sourceCardMarkup(item) {
  return `<button type="button" class="source-select" data-action="inspect-source" data-id="${esc(catalogueVariantKey(item))}">${sourceIdentity(item)}</button>`;
}
/**
 * @param {BrowserCatalogueResult} result
 */
function wingetProgress(result) {
  if (!result.winget) return '';
  const { damaged, retryAt } = result.winget;
  if (retryAt)
    return `${damaged ? 'The saved WinGet list is damaged.' : 'The WinGet list could not be loaded.'} Next try at ${date(retryAt)}.`;
  return damaged
    ? 'The saved WinGet list is damaged. Loading it again…'
    : 'The WinGet list is being loaded…';
}
async function loadCatalogue() {
  const request = ++catalogueRequest,
    scope = catalogueScope(),
    result = await /** @type {Promise<BrowserCatalogueResult & {items: CatalogueProduct[]}>} */ (
      api(
        '/catalogue?' +
          new URLSearchParams(
            Object.entries({ ...catalogueQuery, limit: cataloguePageSize, grouped: 1 }).map(
              ([k, v]) => [k, String(v)],
            ),
          ),
      )
    );
  if (request !== catalogueRequest || page !== 'discover' || scope !== catalogueScope()) return;
  if (catalogueSelectionScope !== scope) {
    catalogueSelectionScope = scope;
    catalogueSelections.clear();
  }
  const rows = result.items.map(sourceProductMarkup).join('');
  const list = catalogueDisplay === 'list';
  const results = list
    ? `<div class="table-wrap catalogue-list-wrap"><table class="catalogue-results" data-managed-sort><caption class="visually-hidden">Catalogue applications</caption><thead><tr>${currentUser.role !== 'viewer' ? '<th class="catalogue-select-heading"></th>' : ''}<th scope="col" class="catalogue-name-heading">Application</th><th scope="col" class="catalogue-source-heading">Source</th><th scope="col" class="catalogue-delivery-heading">Delivery</th><th scope="col" class="catalogue-action-heading">Actions</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<div class="source-grid">${rows}</div>`;
  const progress = catalogueQuery.provider === 'evergreen' ? '' : wingetProgress(result);
  $('#catalogue-source-progress').textContent =
    progress || (result.syncing && !result.winget ? 'Refreshing sources…' : '');
  if (progress) {
    // Refresh only the current search. A successful background sync need not change store revision.
    const retry = Date.parse(result.winget.retryAt);
    setTimeout(
      () => {
        if (request === catalogueRequest && page === 'discover' && scope === catalogueScope())
          perform(loadCatalogue);
      },
      Number.isFinite(retry) ? Math.min(60000, Math.max(10000, retry - Date.now())) : 10000,
    );
  }
  if (progress && !result.total) {
    $('#catalogue-result-total').textContent = '';
    $('#source-results').innerHTML = '';
    renderCatalogueTray();
    return;
  }
  $('#catalogue-result-total').textContent = `${result.total.toLocaleString()} applications`;
  const pageNumber = Math.floor(result.offset / result.limit) + 1;
  const restorePagerFocus = listPagerFocus('source', 'source-previous');
  $('#source-results').innerHTML =
    `${result.error ? `<div class="notice">Source refresh: ${esc(failureText(result.error))}</div>` : ''}<section class="library-surface catalogue-result-surface" aria-label="Catalogue results">${result.total ? results : empty('No matching applications', 'Try another name or package ID, or change the source filter.')}${listPager(
      {
        id: 'source',
        previous: 'source-previous',
        page: pageNumber,
        pages: Math.max(1, Math.ceil(result.total / result.limit)),
        size: result.limit,
        range: listRange(
          pageNumber,
          result.limit,
          result.total,
          result.total === 1 ? 'application' : 'applications',
        ),
      },
    )}</section>`;
  restorePagerFocus();
  $('#source-previous').onclick = () => {
    catalogueQuery.offset = Math.max(0, catalogueQuery.offset - cataloguePageSize);
    perform(loadCatalogue);
  };
  $('#source-next').onclick = () => {
    catalogueQuery.offset += cataloguePageSize;
    perform(loadCatalogue);
  };
  $('#source-results')
    .querySelectorAll('[data-source-product]')
    .forEach((row, index) => {
      const product = /** @type {CatalogueProduct} */ (result.items[index]),
        key = product.productKey || catalogueVariantKey(product),
        card = /** @type {HTMLElement} */ (row.querySelector('[data-source-card]')),
        version = row.querySelector('[data-source-version]'),
        box = /** @type {HTMLInputElement | null} */ (row.querySelector('[data-source-add]')),
        select = /** @type {HTMLSelectElement | null} */ (
          row.querySelector('[data-source-variant]')
        );
      const selectedItem = () =>
        product.variants?.find((item) => catalogueVariantKey(item) === select?.value) || product;
      const bindInspect = () =>
        /** @type {NodeListOf<HTMLButtonElement>} */ (
          row.querySelectorAll('[data-action="inspect-source"]')
        ).forEach((inspect) => {
          inspect.onclick = () => perform(() => inspectSource(inspect.dataset.id));
        });
      const syncSelection = () => {
        const item = selectedItem();
        if (box?.checked)
          catalogueSelections.set(key, {
            product: key,
            key: catalogueVariantKey(item),
            name: item.name,
            provider: item.provider,
          });
        else catalogueSelections.delete(key);
        renderCatalogueTray();
      };
      bindInspect();
      bindAppRowMenus(/** @type {HTMLElement} */ (row));
      if (box) box.onchange = syncSelection;
      if (select)
        select.onchange = () => {
          const item = selectedItem();
          card.innerHTML = list ? sourceRowIdentity(item) : sourceCardMarkup(item);
          updateCatalogueMembership(row, item);
          if (version) version.textContent = item.version || '';
          if (box) box.setAttribute('aria-label', `Select ${item.name} for quick add`);
          bindInspect();
          bindImageFallbacks(card);
          if (box?.checked) syncSelection();
        };
    });
  renderCatalogueTray();
  bindImageFallbacks();
}
// Label each variant by the metadata that tells it apart; a remaining tie adds the file name.
const variantPreferredKeys = [
  'Channel',
  'Language',
  'Edition',
  'Scope',
  'Type',
  'Product',
  'Release',
  'Ring',
  'Platform',
];
/** @param {BrowserCatalogueVariant} variant */
function variantPackageFormat(variant) {
  if (!['msix', 'appx'].includes(variant.type)) return undefined;
  if (variant.packageFormat === 'bundle' || variant.packageFormat === 'standalone')
    return variant.packageFormat;
  try {
    const path = new URL(variant.originalUri || variant.uri).pathname;
    if (/\.(msix|appx)bundle$/i.test(path)) return 'bundle';
    if (/\.(msix|appx)$/i.test(path)) return 'standalone';
  } catch {
    // Catalogue records can omit the installer URL.
  }
  return undefined;
}
function variantTypeLabel(variant) {
  const type = variant.type.toUpperCase();
  return variantPackageFormat(variant) === 'bundle' ? type + ' bundle' : type;
}
function variantLabels(variants) {
  const keys = [...new Set(variants.flatMap((v) => Object.keys(v.metadata || {})))].filter(
      (k) => !/date|size|hash|sha|md5|ur[il]|file|path/i.test(k),
    ),
    differs = (k) => new Set(variants.map((v) => String(v.metadata?.[k] ?? ''))).size > 1;
  const shown = keys
    .filter((k) => ['Channel', 'Language', 'Edition', 'Scope'].includes(k) || differs(k))
    .sort(
      (a, b) =>
        (variantPreferredKeys.indexOf(a) + 1 || 99) - (variantPreferredKeys.indexOf(b) + 1 || 99) ||
        a.localeCompare(b),
    );
  const labels = variants.map((v) =>
    [
      variantTypeLabel(v),
      v.version,
      ...shown
        .map((k) => String(v.metadata?.[k] ?? ''))
        .filter(
          (x) => x && x !== 'N/A' && x.length <= 40 && x.toUpperCase() !== v.type.toUpperCase(),
        ),
    ].join(' · '),
  );
  const file = (v) => {
    try {
      return decodeURIComponent(new URL(v.uri).pathname.split('/').pop() || '');
    } catch {
      return '';
    }
  };
  return labels.map((label, i) =>
    labels.indexOf(label) !== labels.lastIndexOf(label) && file(variants[i])
      ? label + ' · ' + file(variants[i])
      : label,
  );
}
function variantContextMarkup(variants) {
  return `<details class="context-variants"><summary>${variants.length} source variants and their installation scope</summary><div class="table-wrap"><table><thead><tr><th>Variant</th><th>Declared scope</th><th>Compatibility</th></tr></thead><tbody>${variants.map((v, i) => `<tr><td>${esc(variantLabels(variants)[i])}</td><td>${esc(['machine', 'user'].includes(v.scope) ? v.scope : 'Source does not declare installation scope')}</td><td>${esc(v.reason === 'Source does not declare installation scope' ? (v.compatible ? 'Compatible' : 'Choose another installer') : v.reason || (!v.supported ? 'This installer type requires custom packaging' : v.compatible ? 'Compatible' : 'No compatible installation scope'))}</td></tr>`).join('')}</tbody></table></div></details>`;
}
function unsupportedVariantsNotice(variants) {
  const types = [...new Set(variants.map(variantTypeLabel))];
  const reasons = variants
    .filter((v) => v.compatible === false || !v.supported)
    .map(
      (v) =>
        `${variantTypeLabel(v)} (${v.scope || 'unknown'}): ${v.reason || 'This installer type requires custom packaging'}`,
    )
    .join('; ');
  return (
    reasons ||
    'None of these installers (' +
      types.join(', ') +
      ') can be packaged automatically. Upload an installer as a custom source instead.'
  );
}
/** @param {string} key @param {string} [architecture] @param {string} [context]
 * @param [quickAdd] @param {{packageFormat?: string, type?: string, uri?: string, profileName: string}} [preferredVariant] */
async function inspectSource(
  key,
  architecture = 'auto',
  context = 'system',
  quickAdd = null,
  preferredVariant = undefined,
) {
  const at = key.indexOf(':'),
    provider = key.slice(0, at),
    id = key.slice(at + 1),
    scope = tenantId,
    directoryId = state.tenant.directoryId;
  const currentScope = () => scope === tenantId && directoryId === state.tenant.directoryId;
  const skip = quickAdd ? '<button type="button" id="inspect-skip">Skip</button>' : '';
  const bindSkip = () => {
    const button = $('#inspect-skip');
    if (button) button.onclick = () => perform(quickAdd.skip);
  };
  const inspect = (nextArchitecture, nextContext) =>
    inspectSource(key, nextArchitecture, nextContext, quickAdd, preferredVariant);
  modal(
    `<h2>Inspecting ${esc(id)}</h2><p>Retrieving current installer metadata from ${esc(provider)}…</p>`,
    { wide: true },
  );
  const pendingHeading = $('#modal-body').firstElementChild;
  const isCurrent = () => $('#modal').open && pendingHeading.isConnected && currentScope();
  let result;
  try {
    result = await api(
      `/catalogue/${provider}/${encodeURIComponent(id)}/variants?architecture=${architecture}&context=${context}`,
    );
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (!isCurrent()) return;
    // A temporary outage of the source is not a reason to refresh the catalogue or change the recipe.
    const temporary = ['transient', 'rate-limited'].includes(String(error.details?.failureClass));
    $('#modal-body').innerHTML = temporary
      ? `<h2>The source did not answer</h2><p class="error-text">${esc(error.message)}</p><p>This is usually temporary and nothing was changed.</p><div class="dialog-footer"><button type="button" id="inspect-again" class="primary">Try again</button></div>`
      : `<h2>Source inspection failed</h2><p class="error-text">${esc(error.message)}</p><p>Source availability can change. Refresh the catalogue or use a custom recipe.</p>`;
    if (skip) {
      $('#modal-body').insertAdjacentHTML('beforeend', '<div class="actions">' + skip + '</div>');
      bindSkip();
    }
    const again = $('#inspect-again');
    if (again) again.onclick = () => perform(() => inspect(architecture, context));
    return;
  }
  if (!isCurrent()) return;
  architecture = result.architecture;
  const matchesType = (v) => !preferredVariant?.type || preferredVariant.type === v.type;
  const matchesPreferred = (v) =>
    matchesType(v) && preferredVariant?.uri && preferredVariant.uri === (v.originalUri || v.uri);
  const selectedFormat = (v) =>
    variantPackageFormat(v) || (matchesPreferred(v) ? preferredVariant.packageFormat : undefined);
  const defaultsFor = (v) =>
    result.defaults?.[result.variants.indexOf(v)] || {
      draft: result.draft,
      notes: String(result.notes ?? ''),
      silentCommand: true,
    };
  const draftForVariant = (v) => ({
    ...result.draft,
    // The answer has no key for an installer without one.
    detectionRegistryKey: undefined,
    ...defaultsFor(v).draft,
    ...v.recipeDefaults,
    ...(preferredVariant ? { profileName: preferredVariant.profileName } : {}),
    archiveInstaller: v.archiveInstaller,
    installContext: context,
    architecture,
    filters: {
      ...defaultsFor(v).draft.filters,
      ...v.recipeDefaults?.filters,
      ...(selectedFormat(v) ? { packageFormat: selectedFormat(v) } : {}),
      ...(provider === 'winget'
        ? {
            scope: v.scope,
            installerType: v.installerType,
            ...(v.locale ? { locale: v.locale } : {}),
          }
        : Object.fromEntries(
            Object.entries(v.metadata || {}).filter(([k]) =>
              [
                'Channel',
                'Language',
                'Platform',
                'Edition',
                'Release',
                'Ring',
                'Scope',
                'Type',
              ].includes(k),
            ),
          )),
    },
  });

  const refreshSavedMembership = () => {
    if (!currentScope()) return;
    for (const row of document.querySelectorAll('#source-results [data-source-product]')) {
      const identity = row.querySelector('[data-source-card] [data-action="inspect-source"]');
      if (identity?.getAttribute('data-id') === key) updateCatalogueMembership(row, result.entry);
    }
  };

  const deploymentBlockers = await Promise.all(
    result.variants.map(async (v) => {
      if (context !== 'user' || !v.supported || !v.compatible || !['msix', 'appx'].includes(v.type))
        return '';
      const check = await catalogueDeploymentPreflight(
        /** @type {Partial<import('../types/wire.js').RecipeDto>} */ (draftForVariant(v)),
        v,
      );
      return check.code === 'USER_CONTEXT_UNSUPPORTED_OPTION'
        ? check.issues.find((issue) => issue.field === 'installContext')?.message || ''
        : '';
    }),
  );
  if (!isCurrent()) return;
  const packageable = result.variants.some((v) => v.supported && v.compatible);
  $('#modal-body').innerHTML =
    `<p class="source-inspection-label">${quickAdd ? `Quick add · ${quickAdd.remaining} to review · ` : ''}${esc(mspDisplayLabel(provider))} / ${esc(id)}</p><h2>${esc(result.entry.name)}</h2><p>${esc(result.description)}</p><div class="field-grid"><label>Installation context<select id="inspect-context"><option value="system" ${context === 'system' ? 'selected' : ''}>All users (SYSTEM)</option><option value="user" ${context === 'user' ? 'selected' : ''}>Current user</option></select></label><label>Architecture<select id="inspect-architecture">${['x64', 'x86', 'arm64'].map((a) => `<option ${a === architecture ? 'selected' : ''} ${!result.availableArchitectures.includes(a) ? 'disabled' : ''}>${a}</option>`).join('')}</select></label><label>Installer variant<select id="inspect-variant">${variantLabels(
      result.variants,
    )
      .map(
        (label, i) =>
          `<option value="${i}" ${!result.variants[i].supported || !result.variants[i].compatible ? 'disabled' : ''}>${esc(label)}${result.variants[i].type === 'msp' ? ' (update patch)' : !result.variants[i].supported ? ' (needs custom packaging)' : !defaultsFor(result.variants[i]).silentCommand ? ' (no known silent command)' : ''}</option>`,
      )
      .join(
        '',
      )}</select></label></div>${result.variants.length && (!packageable || result.variants.some((v) => !v.compatible)) ? `<p class="notice">${esc(unsupportedVariantsNotice(result.variants))}</p>` : ''}${result.stale ? `<p class="notice" id="inspect-stale">The source did not answer just now (${esc(failureText(result.stale.error))}). These are the installers from the last successful read, ${esc(date(result.stale.readAt))}. <button type="button" id="inspect-again">Try again</button></p>` : ''}<p id="inspect-blocking-warning" class="notice" role="alert" hidden></p><p id="inspect-action-hint" class="muted"></p><div class="dialog-footer">${quickAdd ? `${skip}<button type="button" data-inspect-target="customer" class="primary">Add to workspace</button>` : `<button type="button" id="inspect-deploy" data-inspect-target="deploy" class="primary" aria-describedby="inspect-blocking-warning">Deploy to Intune</button><button type="button" id="inspect-customize" data-inspect-target="customer">Customize application</button>${isMsp() ? '<button type="button" id="inspect-library" data-inspect-target="library">Configure for shared library</button>' : ''}`}</div><details class="source-cautions"><summary>Source details and cautions</summary>${architecture === 'x86' ? '<div class="notice" id="inspect-architecture-note"></div>' : ''}${variantContextMarkup(result.variants)}<div id="installer-detail"></div>${packageable ? `<p class="muted" id="inspect-notes"></p>` : ''}${result.variants.some((v) => ['msix', 'appx'].includes(v.type)) ? (context === 'user' ? '<p class="notice">MSIX/APPX packages and bundles register for the current user. Detection and removal use that user’s package identity. Windows must allow sideloading and trust the app and dependency publishers; separate Store licenses and bundle-only dependencies are unsupported.</p>' : '<p class="notice">MSIX/APPX packages and bundles use device provisioning. Users receive the app at sign-in. Windows must trust the publisher and have required dependencies; packages needing a separate Store license require custom packaging. Detection and removal use the package identity.</p>') : ''}${packageable ? `<p class="muted">Application workspace: <strong>${esc(state.tenant.name)}</strong>.</p>` : ''}<p class="muted"><strong>Source provenance:</strong> ${esc(result.provenance || 'Not supplied by this source')}</p><p class="muted">Choose a compatible installer for this installation context. Compare another source only after checking the product, edition and release channel; Beta, Dev and different products are separate choices. Catalogue coverage does not verify installation.</p></details>`;
  const again = $('#inspect-again');
  bindSkip();
  if (again) again.onclick = () => perform(() => inspect(architecture, context));
  $('#inspect-architecture').onchange = (e) =>
    perform(() => inspect(/** @type {HTMLInputElement} */ (e.target).value, context));
  $('#inspect-context').onchange = (e) =>
    perform(() => inspect(architecture, /** @type {HTMLInputElement} */ (e.target).value));
  const inspectionHeading = $('#modal-body').firstElementChild,
    isAvailable = (v) => v.supported && v.compatible,
    preferred = result.variants.findIndex((v) => isAvailable(v) && matchesPreferred(v)),
    sameTypeAndFormat = result.variants.findIndex(
      (v) =>
        isAvailable(v) &&
        preferredVariant &&
        matchesType(v) &&
        (!preferredVariant.packageFormat || selectedFormat(v) === preferredVariant.packageFormat),
    ),
    first =
      preferred >= 0
        ? preferred
        : sameTypeAndFormat >= 0
          ? sameTypeAndFormat
          : result.variants.findIndex(isAvailable);
  $('#inspect-variant').value = String(first < 0 && result.variants.length ? 0 : first);
  const actions = /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll('[data-inspect-target]')
    ),
    writer = () => ['admin', 'operator'].includes(currentUser.role),
    connected = () =>
      tenantId !== 'local' &&
      !!state.tenant.directoryId &&
      state.tenant.connectionStatus === 'connected';
  let busy = false;
  const detail = () => {
    const index = Number($('#inspect-variant').value);
    const v = result.variants[index];
    const deploymentBlocker = deploymentBlockers[index];
    ['#inspect-architecture', '#inspect-context', '#inspect-variant'].forEach((selector) => {
      /** @type {HTMLSelectElement} */ ($(selector)).disabled = busy;
    });
    if (again) /** @type {HTMLButtonElement} */ (again).disabled = busy;
    const skipButton = /** @type {HTMLButtonElement | null} */ ($('#inspect-skip'));
    if (skipButton) skipButton.disabled = busy;
    actions.forEach((el) => {
      el.disabled =
        busy ||
        !writer() ||
        !v?.supported ||
        !v.compatible ||
        (el.dataset.inspectTarget === 'deploy' && (!connected() || !!deploymentBlocker)) ||
        (el.dataset.inspectTarget === 'library' && !isMsp());
    });
    $('#inspect-action-hint').textContent = quickAdd
      ? 'Review this installer before adding it to the workspace.'
      : !writer()
        ? 'An operator with access to this workspace can configure or deploy this application.'
        : !connected()
          ? 'Select a connected customer to deploy to Intune. You can still customize this application for packaging.'
          : 'Deploy to Intune saves an application profile before you choose targets. Customize application opens the packaging settings.';
    const architectureNote = $('#inspect-architecture-note');
    if (architectureNote)
      architectureNote.textContent =
        v && variantTypeLabel(v).endsWith(' bundle')
          ? 'If this bundle includes an x64 app, the x86 package requires 32-bit Windows.'
          : 'This source provides a 32-bit installer. The package can target x86 and x64 Windows devices.';
    const warning = $('#inspect-blocking-warning');
    const { requireSignature, signerPattern } = v ? draftForVariant(v) : result.draft;
    const where = quickAdd
      ? 'in the application settings after you choose Add to workspace'
      : 'in Customize application before saving or building';
    // A patch does not install the application, so it is no replacement for an installer.
    const otherSilent = result.variants.some(
      (other, i) =>
        isAvailable(other) &&
        !deploymentBlockers[i] &&
        !other.patch &&
        defaultsFor(other).silentCommand,
    );
    warning.textContent =
      !v?.supported || !v.compatible
        ? (v?.reason || 'Choose a supported installer for this installation context') +
          '. Choose another installer or customize the application.'
        : deploymentBlocker ||
          [
            requireSignature &&
              (!signerPattern || signerPattern === '*') &&
              (writer()
                ? `Add the verified publisher certificate identity ${where}.`
                : 'The publisher certificate identity is not verified yet.'),
            !defaultsFor(v).silentCommand &&
              `This installer has no known silent command${
                !writer()
                  ? ''
                  : otherSilent
                    ? '; you can choose another installer variant that has one'
                    : `; enter its silent install arguments ${where}`
              }.`,
          ]
            .filter(Boolean)
            .join(' ');
    warning.hidden = !warning.textContent;
    const notes = $('#inspect-notes');
    if (notes) notes.textContent = v ? defaultsFor(v).notes : '';
    $('#installer-detail').innerHTML = v
      ? `${v.patch ? '<p class="notice">This is an update patch. It becomes an update-only app for devices that already have the product, and each device must have a version the patch accepts. Install the product itself with its own package, for example a custom source with the vendor’s installer.</p>' : ''}<div class="panel"><p><strong>Declared scope:</strong> ${esc(['machine', 'user'].includes(v.scope) ? v.scope : 'Source does not declare installation scope')}</p>${'upgradeBlocker' in v && v.upgradeBlocker ? `<p class="notice">${esc(v.upgradeBlocker)}</p>` : ''}${'readinessWarnings' in v && Array.isArray(v.readinessWarnings) ? v.readinessWarnings.map((message) => `<p class="notice">${esc(message)}</p>`).join('') : ''}${v.reason && v.reason !== (['machine', 'user'].includes(v.scope) ? v.scope : 'Source does not declare installation scope') ? `<p>${esc(v.reason)}</p>` : ''}<div class="actions">${badge(variantTypeLabel(v))}${badge(v.architecture || architecture)}${v.sha256 ? badge('SHA256 provided') : badge('signature required')}</div><p class="mono">${esc(v.uri)}</p>${v.sha256 ? `<small class="mono">${esc(v.sha256)}</small>` : ''}</div>`
      : empty(
          'No compatible installer found',
          'Available architectures: ' +
            (result.availableArchitectures.join(', ') || 'none') +
            '. A custom recipe may be needed.',
        );
  };
  detail();
  $('#inspect-variant').onchange = detail;
  actions.forEach((action) => {
    action.onclick = () =>
      perform(async () => {
        if (busy) return;
        if (!currentScope())
          throw new Error('The customer scope changed. Inspect the source again.');
        if (!writer()) throw new Error('An operator with workspace access is required.');
        const target = action.dataset.inspectTarget;
        if (target === 'deploy' && !connected())
          throw new Error('Select a connected customer before deploying to Intune.');
        if (target === 'library' && !isMsp()) throw new Error('Shared library access is required.');
        const index = Number($('#inspect-variant').value);
        const v = result.variants[index];
        if (!v?.supported || !v.compatible)
          throw new Error(v?.reason || 'Choose a supported, compatible installer variant');
        if (target === 'deploy' && deploymentBlockers[index])
          throw new Error(deploymentBlockers[index]);
        const draft = draftForVariant(v);
        // A patch profile only ever discovers patches; it has no icon of its own.
        if (v.patch) {
          draft.patch = true;
          draft.iconSource = 'url';
        } else delete draft.patch;
        const host = new URL(v.uri).hostname;
        draft.allowedHosts = [
          ...new Set([
            ...draft.allowedHosts,
            host,
            ...(host === 'github.com'
              ? ['release-assets.githubusercontent.com', 'objects.githubusercontent.com']
              : []),
          ]),
        ];
        if (provider === 'winget' && v.productCode) {
          draft.detectionRegistryKey = `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${v.productCode}`;
        }
        draft.uninstallMode = draft.uninstallRegistryKey
          ? 'registry'
          : draft.uninstallFile
            ? 'executable'
            : 'automatic';
        busy = true;
        const label = action.textContent;
        action.textContent = 'Preparing…';
        detail();
        try {
          if (quickAdd) {
            const { recipePreflight } = await whileWaiting(import('./recipe-validation.js'));
            if (!isCurrentInspection(inspectionHeading, currentScope)) return;
            const configure = async (error = '', conflict = undefined) => {
              closeModal();
              await applicationForm(
                null,
                draft,
                'customer',
                quickAdd.complete,
                () => inspect(architecture, context),
                undefined,
                conflict,
              );
              if (error) toast(error, true, scope);
            };
            if (
              (draft.requireSignature && (!draft.signerPattern || draft.signerPattern === '*')) ||
              !recipePreflight(
                /** @type {Partial<import('../types/wire.js').RecipeDto>} */ (draft),
                v,
              ).ready
            ) {
              return configure();
            }
            let saved;
            try {
              saved = await scoped('/recipes', 'POST', draft);
            } catch (error) {
              if (!isCurrentInspection(inspectionHeading, currentScope)) return;
              const failure = /** @type {BrowserServiceError} */ (error);
              if (![400, 422].includes(failure.status)) throw failure;
              await configure(failure.message);
              return;
            }
            if (saved.unappliedSettings?.length) {
              if (isCurrentInspection(inspectionHeading, currentScope)) await configure('', saved);
              else reportReusedProfile(saved, scope);
              return;
            }
            if (!currentScope()) return;
            rememberCatalogueProfile(saved);
            refreshSavedMembership();
            await quickAdd.complete(saved, isCurrentInspection(inspectionHeading, currentScope));
            return;
          }
          if (target === 'deploy') {
            const saved = await deployCatalogueRecipe(draft, {
              inspectedVersion: v.version,
              variant: v,
              inspectionOpen: () => isCurrentInspection(inspectionHeading, currentScope),
            });
            if (saved) refreshSavedMembership();
            return;
          }
          closeModal();
          await applicationForm(null, draft, target);
        } finally {
          busy = false;
          action.textContent = label;
          if (currentScope() && inspectionHeading.isConnected && $('#inspect-variant')) detail();
        }
      });
  });
}
function isCurrentInspection(heading, currentScope) {
  return currentScope() && $('#modal').open && heading.isConnected;
}
const appSetsChecked = new WeakMap();

// This menu intentionally holds one secondary action alongside the visible row action.
function mspAdminRowOverflow(id, name, item) {
  if (!item) return '';
  return `<button type="button" class="row-menu-trigger" data-app-row-menu popovertarget="${esc(id)}" aria-label="More actions for ${esc(name)}">⋯</button><div id="${esc(id)}" class="row-menu" popover="auto">${item}</div>`;
}
function appSets() {
  if (!isMsp())
    return empty(
      'MSP access required',
      'An administrator can grant access to shared application sets.',
    );
  if (!consoleDetailReady('fleet')) return consoleDetailLoading('fleet', 'App sets & campaigns');
  if (!appSetsChecked.has(fleet)) appSetsChecked.set(fleet, new Date().toISOString());
  return (
    title(
      'SHARED APPLICATION MANAGEMENT',
      'App sets & campaigns',
      'Manage shared application baselines across selected customers. Each customer keeps its own content, credentials and resource mappings.',
      button('Create app set', 'new-appset', '', 'primary') +
        adminChecked(appSetsChecked.get(fleet), button('Refresh', 'refresh', '', 'link-button')),
    ) +
    `<section class="panel"><div class="panel-title"><h2>App sets</h2><span class="muted">${consoleCount(applicationSets.length, 'app set')}</span></div>${
      applicationSets.length
        ? `<table class="app-set-table"><thead><tr><th scope="col">App set</th><th scope="col">Applications</th><th scope="col">Revision</th><th scope="col">Actions</th></tr></thead><tbody>${applicationSets.map((s) => `<tr><th scope="row"><strong>${esc(s.name)}</strong>${s.description ? `<small>${esc(s.description)}</small>` : ''}</th><td><details><summary>${consoleCount(s.libraryIds.length, 'application')}</summary><ul class="set-apps">${s.libraryIds.map((id) => `<li>${esc(sharedLibrary.find((x) => x.id === id)?.name || id)}</li>`).join('')}</ul></details></td><td>${esc(s.revision)}</td><td><div class="actions" data-msp-overflow="More actions for ${esc(s.name)}">${button('Deploy to customers', 'deploy-appset', s.id)}${button('Edit app set', 'edit-appset', s.id)}${button('Customer bindings', 'managed-bindings', s.id)}<a href="#customers/binding-readiness?set=${encodeURIComponent(s.id)}">Binding readiness</a></div></td></tr>`).join('')}</tbody></table>`
        : empty('No app sets', 'Create an app set to manage a shared application baseline.')
    }</section>` +
    `<section class="panel"><div class="panel-title"><h2>Shared recipe library</h2><div class="actions"><a href="#discover">Browse catalogue</a>${button('Custom recipe', 'new-library')}</div></div><div class="table-wrap"><table class="admin-trailing-table"><thead><tr><th>Application</th><th>Source</th><th>Revision</th><th>Customer enrollments</th><th scope="col">Actions</th></tr></thead><tbody>${sharedLibrary.map((l) => `<tr><td><div class="shared-recipe-identity"><span class="app-placeholder" aria-hidden="true"></span><div><strong>${esc(l.name)}</strong><small>${esc(l.recipe.publisher)}</small></div></div></td><td>${esc(mspDisplayLabel(l.recipe.source))} · ${esc(l.recipe.architecture)}</td><td>${l.revision}</td><td>${fleet.customers.filter((t) => t.enrollments?.some((e) => e.libraryId === l.id)).length}</td><td><div class="actions">${button('Edit shared recipe', 'edit-library', l.id)}${currentUser.role === 'admin' ? mspAdminRowOverflow('library-more-' + l.id, l.name, button('Move package to customer', 'package-to-customer', l.id)) : ''}</div></td></tr>`).join('')}</tbody></table></div></section>` +
    `<section class="panel"><div class="panel-title"><h2>Campaign history</h2><div class="actions">${button('Assign existing deployments', 'managed-bulk')}${button('Bulk results', 'managed-bulk-history')}</div></div>${
      fleet.campaigns.length
        ? fleet.campaigns
            .slice()
            .reverse()
            .map(
              (c) =>
                `<details class="campaign" open><summary><strong>${esc(c.appSetName)}</strong> · ${esc(c.stage)} · ${date(c.createdAt)} · ${c.targets.length} targets</summary>${button('Review targets and resume', 'managed-campaign', c.id)}<div class="table-wrap"><table><thead><tr><th>Customer</th><th>Application</th><th>Step</th><th>Status</th><th>Result</th></tr></thead><tbody>${c.targets.map((t) => `<tr><td>${esc(t.customerName)}</td><td>${esc(t.name)}</td><td>${esc(t.step)}</td><td>${badge(t.status)}</td><td class="job-error">${t.error ? `<p class="error-text">${esc(failureText(t.error, t.tenantId))}</p>` : esc(t.action)} ${t.jobId ? button('Open jobs', 'customer-jobs', t.tenantId) : ''}${t.rolloutId ? button('Review rings', 'customer-rings', t.tenantId) : ''}</td></tr>`).join('')}</tbody></table></div>${c.status === 'active' && c.targets.some((t) => ['queued', 'running', 'active', 'paused'].includes(t.status)) ? button('Cancel remaining work', 'cancel-campaign', c.id) : ''}</details>`,
            )
            .join('')
        : empty(
            'No campaigns yet',
            'Deploy an app set to multiple customers. Review the exact changes before starting.',
          )
    }</section>`
  );
}
function appSetForm(id) {
  return managedAppSetForm(id);
}
/** @param {string} id @param {{appSet?: {id: string, name: string}, requiredCustomer?: string, review?: (set: {id: string, name: string}, input: object) => Promise<void>, draft?: Record<string, any>, paths?: string[]}} [options] */
function campaignForm(id, options = {}) {
  const fleetDetail = currentConsoleDetails()?.fleet;
  if (!consoleDetailReady('fleet') || fleetDetail?.pending || fleetDetail?.error) {
    const heading = $('#modal').open ? $('#modal-body').firstElementChild : null;
    return perform(async () => {
      if (!(await waitForConsoleDetail('fleet'))) return;
      if (heading ? heading.isConnected && $('#modal').open : !$('#modal').open)
        campaignForm(id, options);
    });
  }
  const { appSet, requiredCustomer = '', review, draft = {}, paths = [] } = options;
  const s = appSet || applicationSets.find((x) => x.id === id);
  if (!s?.id) throw Error('This application set is no longer available.');
  const selected = (name, value) => (draft[name] === value ? 'selected' : '');
  modal(
    `<h2>${esc(s.name)}</h2><p class="muted">Multi-customer deployment</p><form id="campaign-form"><fieldset><legend>Target customers</legend><div class="group-list campaign-customers">${fleet.customers.map((t) => `<label><input type="checkbox" name="tenantIds" value="${esc(t.id)}" ${t.id === requiredCustomer ? 'checked disabled' : draft.tenantIds?.includes(t.id) ? 'checked' : ''}>${esc(t.name)} <small>${t.ringCount} ring stages · ${esc(t.connectionStatus)}</small></label>`).join('')}</div></fieldset><div class="field-grid"><label>Run through<select name="stage"><option value="configure" ${selected('stage', 'configure')}>Enroll recipes only</option><option value="build" ${selected('stage', 'build')}>Discover + build PSADT packages</option><option value="publish" ${selected('stage', 'publish')}>Build + upload to Intune</option><option value="rollout" ${selected('stage', 'rollout')}>Build + upload + start customer rings</option></select></label><label>Deployment purpose<select name="purpose"><option value="update">Update installed applications only</option><option value="install" ${draft.updatesOnly === false ? 'selected' : ''}>Install / Company Portal</option></select></label><label>Future updates<select name="automation"><option value="manual" ${selected('automation', 'manual')}>Keep existing automation settings</option><option value="build" ${selected('automation', 'build')}>Discover and build automatically</option><option value="publish" ${selected('automation', 'publish')}>Automatically publish update apps</option></select></label><label>Automatic assignments<select name="assignmentMode"><option value="none" ${selected('assignmentMode', 'none')}>None — upload only</option><option value="rings" ${selected('assignmentMode', 'rings')}>Use customer update rings</option>${review ? '' : `<option value="inherit" ${selected('assignmentMode', 'inherit')}>Keep up to date · inherit reviewed assignments</option>`}</select>${review ? '' : '<small>Keep up to date requires automatic publishing and an existing assigned deployment.</small>'}</label><label>Customer recipe changes<select name="overwrite"><option value="false">Preserve customer overrides</option><option value="true" ${selected('overwrite', true)}>Replace all overrides with shared recipe revision</option></select></label></div><div class="field-grid"><label>Replace specific override paths<textarea name="replacePaths" rows="3">${esc(draft.replacePaths?.join('\n'))}</textarea><small>One exact path per line. Use paths listed in the campaign preview.</small>${paths.length ? `<small>Available paths: ${esc(paths.join(', '))}</small>` : ''}</label><label>Reason for replacing customer overrides<input name="overrideReason" maxlength="1000" value="${esc(draft.overrideReason)}"></label></div>${review ? '' : `<label class="check-row"><input type="checkbox" name="useSharedContent" ${draft.useSharedContent ? 'checked' : ''}>Use verified redistributable shared content where a customer upload is absent</label>`}<p id="campaign-preview-error" class="error-text" role="alert"></p><p class="muted">Each customer uses its own PSADT log paths, branding and group IDs. Ring templates are captured when this campaign starts. Existing Intune assignments are retained.</p><div class="dialog-footer"><button type="button" id="campaign-form-cancel">Cancel</button><button type="submit" class="primary">Preview campaign</button></div></form>`,
    { wide: true },
  );
  $('#campaign-form-cancel').onclick = dismissModal;
  $('#campaign-form').onsubmit = (e) => {
    e.preventDefault();
    const form = /** @type {BrowserForm} */ (e.target);
    const error = $('#campaign-preview-error');
    const submit = /** @type {HTMLButtonElement} */ (e.submitter);
    error.textContent = '';
    submit.disabled = true;
    perform(async () => {
      const f = new FormData(form);
      const input = {
        appSetId: s.id,
        tenantIds: [
          ...new Set([...f.getAll('tenantIds'), ...(requiredCustomer ? [requiredCustomer] : [])]),
        ],
        stage: f.get('stage'),
        updatesOnly: f.get('purpose') === 'update',
        automation: f.get('automation'),
        assignmentMode: f.get('assignmentMode'),
        overwrite: f.get('overwrite') === 'true',
        replacePaths: [
          ...new Set(
            String(f.get('replacePaths') || '')
              .split('\n')
              .map((path) => path.trim())
              .filter(Boolean),
          ),
        ],
        overrideReason: f.get('overrideReason'),
        useSharedContent: f.has('useSharedContent'),
      };
      try {
        if (review) await review({ id: s.id, name: s.name }, input);
        else await managedCampaignPreview(s, input);
      } catch (errorValue) {
        if (form.isConnected) error.textContent = /** @type {Error} */ (errorValue).message;
      } finally {
        submit.disabled = false;
      }
    });
  };
}
function operatorsView() {
  if (currentUser.role !== 'admin')
    return empty(
      'Administrator access required',
      'Only administrators can manage operator accounts.',
    );
  return (
    title(
      'OPERATOR ACCESS',
      'Operators',
      'Administrators manage the platform. Operators deploy to their assigned customers. Viewers can inspect results.',
      button('Add operator', 'new-operator', '', 'primary'),
    ) +
    `<section class="panel"><div class="table-wrap"><table class="admin-trailing-table operator-table"><thead><tr><th>Operator</th><th>Role</th><th>Customer access</th><th>Status</th><th scope="col">Actions</th></tr></thead><tbody>${operators.map((u) => `<tr><td><strong>${esc(u.name || u.id)}</strong><small>${esc(u.id)}</small></td><td>${esc(mspDisplayLabel(u.role))}</td><td>${u.role === 'admin' || u.tenantIds?.includes('*') ? 'All customers' : (u.tenantIds || []).map(customerName).map(esc).join(', ') || 'None'}</td><td>${badge(u.disabled ? 'disabled' : 'enabled')}</td><td><div class="actions">${button('Edit access', 'edit-operator', u.id)}${u.id !== 'admin' && u.id !== currentUser.user && (!u.providerId || u.providerId === 'local') ? mspAdminRowOverflow('operator-more-' + u.id, u.name || u.id, button('Delete operator', 'operator-delete', u.id)) : ''}</div></td></tr>`).join('')}</tbody></table></div></section>`
  );
}
function operatorForm(id, newPassword = !id) {
  const u = operators.find((x) => x.id === id) || { tenantIds: [] };
  if (u.providerId) {
    modal(
      `<h2>${esc(u.name)}</h2><p class="muted">This identity is managed by an identity provider. Configure roles and customer scope in Authentication settings.</p><form id="external-operator-form"><label><input name="disabled" type="checkbox" ${u.disabled ? 'checked' : ''}>Disable console account</label><div class="dialog-footer"><button type="button" id="external-operator-cancel">Cancel</button><button type="submit" class="primary">Save account</button></div></form>`,
    );
    $('#external-operator-cancel').onclick = dismissModal;
    $('#external-operator-form').onsubmit = (e) => {
      e.preventDefault();
      perform(async () => {
        await /** @type {Promise<BrowserApiResult<`/users/${string}`>>} */ (
          api('/users/' + id, 'PUT', {
            username: u.id,
            name: u.name,
            role: u.role,
            tenantIds: u.tenantIds,
            disabled: /** @type {BrowserForm} */ (e.target).disabled.checked,
          })
        );
        closeModal();
        await refresh();
        toast('Account updated.', false, true);
      });
    };
    return;
  }
  modal(
    `<h2>${id ? 'Edit operator' : 'Add operator'}</h2><form id="operator-form"><div class="field-grid"><label>Username<input name="username" value="${esc(u.id)}" ${id ? 'readonly' : ''} required pattern="[a-zA-Z0-9._-]{3,50}"></label><label>Display name<input name="name" value="${esc(u.name)}" required></label><label>Role<select name="role">${['operator', 'viewer', 'admin'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${mspDisplayLabel(r)}</option>`).join('')}</select></label><label>${newPassword ? 'New password' : 'Reset password (optional)'}<input name="password" type="password" minlength="14" autocomplete="new-password" ${newPassword ? 'required' : ''}><small>At least 14 characters.</small></label></div><label><input type="checkbox" name="all" ${u.tenantIds.includes('*') ? 'checked' : ''}>All customers (MSP operators can manage shared app sets)</label><div class="group-list">${tenants.map((t) => `<label><input type="checkbox" name="tenantIds" value="${esc(t.id)}" ${u.tenantIds.includes(t.id) ? 'checked' : ''}>${esc(t.name)}</label>`).join('')}</div><label><input type="checkbox" name="portalOnly" ${u.portalOnly ? 'checked' : ''}>Customer portal only (Viewer with explicit customers)</label><label><input type="checkbox" name="disabled" ${u.disabled ? 'checked' : ''}>Disable account</label><div class="dialog-footer"><button type="button" id="operator-cancel">Cancel</button><button type="submit" class="primary">Save operator</button></div></form>`,
  );
  $('#operator-cancel').onclick = dismissModal;
  $('#operator-form').onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      const f = new FormData(/** @type {BrowserForm} */ (e.target)),
        value = {
          username: f.get('username'),
          name: f.get('name'),
          role: f.get('role'),
          tenantIds: f.has('all') ? ['*'] : f.getAll('tenantIds'),
          disabled: f.has('disabled'),
          portalOnly: f.has('portalOnly'),
        };
      if (f.get('password')) value.password = f.get('password');
      await /** @type {Promise<BrowserApiResult<`/users${string}`>>} */ (
        api('/users' + (id ? '/' + id : ''), id ? 'PUT' : 'POST', value)
      );
      closeModal();
      if (page === 'setup') await loadSetupState();
      await refresh();
      toast(
        'Operator access saved. Other sessions for this account were invalidated.',
        false,
        true,
      );
    });
  };
}
async function switchCustomer(id, destination = 'overview') {
  // Overview then shows this customer, also after it showed all of them.
  return loadCustomerWorkspace(id, { destination, customerHome: destination === 'overview' });
}
async function handleMsp(action, id, el) {
  if (await handleManagedMsp(action, id)) return true;
  if (action === 'ring-help') {
    ringHelpForm();
    return true;
  }
  if (action === 'open-customer') {
    await switchCustomer(id);
    return true;
  }
  if (action === 'customer-jobs') {
    await switchCustomer(id, 'builds/jobs');
    return true;
  }
  if (action === 'customer-rings') {
    await switchCustomer(id, 'rings');
    return true;
  }
  if (action === 'inspect-source') {
    await inspectSource(id);
    return true;
  }
  if (action === 'sync-catalogue') {
    el.disabled = true;
    try {
      await api('/catalogue/sync', 'POST', {});
      toast('Source refresh started. The existing catalogue stays available.', false, true);
      await loadCatalogue();
    } finally {
      el.disabled = false;
    }
    return true;
  }
  if (action === 'new-appset' || action === 'edit-appset') {
    appSetForm(id);
    return true;
  }
  if (action === 'deploy-appset') {
    await campaignForm(id);
    return true;
  }
  if (action === 'new-library' || action === 'edit-library') {
    await applicationForm(id, null, 'library');
    return true;
  }
  if (action === 'new-operator' || action === 'edit-operator') {
    operatorForm(id);
    return true;
  }
  if (action === 'cancel-campaign') {
    await api(`/campaigns/${id}/cancel`, 'POST', {});
    await refresh();
    toast(
      'Remaining work cancelled. A running job can finish; later steps will not start.',
      false,
      true,
    );
    return true;
  }
  return false;
}
function bindImageFallbacks(root = /** @type {Document | HTMLElement} */ (document)) {
  /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('img.app-icon')).forEach((img) =>
    img.addEventListener(
      'error',
      () => {
        const fallback = document.createElement('span');
        fallback.className = img.closest('.source-product, .catalogue-results')
          ? 'app-placeholder'
          : 'app-glyph';
        if (fallback.className === 'app-glyph') fallback.textContent = '▦';
        else fallback.setAttribute('aria-hidden', 'true');
        img.replaceWith(fallback);
      },
      { once: true },
    ),
  );
}
function bindMsp() {
  if (page === 'appsets' || page === 'operators') bindAppRowMenus($('#main'));
  for (const group of document.querySelectorAll('#main [data-msp-overflow]')) {
    const controls = /** @type {NodeListOf<HTMLElement>} */ (
      group.querySelectorAll(':scope > :is(button, a)')
    );
    const secondary = page === 'curated' ? [...controls] : [...controls].slice(1);
    appendActionMenu(group, group.getAttribute('data-msp-overflow'), secondary);
  }
  if (page === 'discover') {
    const menu = $('#catalogue-custom-menu');
    if (menu)
      bindActionMenu($('#catalogue-custom-app'), menu, [...menu.querySelectorAll('button')]);
    const scope = catalogueScope();
    if (catalogueSelectionScope !== scope) {
      catalogueSelectionScope = scope;
      catalogueSelections.clear();
    }
    renderCatalogueTray();
    $('#source-sort').onchange = (e) => {
      catalogueQuery.sort = /** @type {HTMLInputElement} */ (e.target).value;
      catalogueQuery.offset = 0;
      perform(loadCatalogue);
    };
    for (const mode of ['grid', 'list'])
      $('#source-' + mode + '-view').onclick = () => {
        catalogueDisplay = mode;
        perform(loadCatalogue);
        for (const other of ['grid', 'list'])
          $('#source-' + other + '-view').setAttribute('aria-pressed', String(other === mode));
      };
    let timer;
    $('#source-search').oninput = (e) => {
      catalogueQuery.q = /** @type {HTMLInputElement} */ (e.target).value;
      catalogueQuery.offset = 0;
      clearTimeout(timer);
      timer = setTimeout(() => perform(loadCatalogue), 200);
    };
    $('#source-provider').onchange = (e) => {
      catalogueQuery.provider = /** @type {HTMLInputElement} */ (e.target).value;
      catalogueQuery.offset = 0;
      perform(loadCatalogue);
    };
    $('#source-readiness').onchange = (e) => {
      catalogueQuery.readiness = /** @type {HTMLInputElement} */ (e.target).value;
      catalogueQuery.offset = 0;
      perform(loadCatalogue);
    };
    perform(loadCatalogue);
  }
  if (page === 'msp') {
    const link = $('.console-figures a[href="#discover"]');
    const figure = link?.querySelector('.console-figure-value');
    if (figure)
      api('/catalogue?grouped=1&limit=1')
        .then((data) => {
          if (!figure.isConnected) return;
          figure.textContent = consoleNumber(data.total);
          link.setAttribute('aria-label', 'Catalogue applications: ' + figure.textContent);
        })
        .catch(() => {
          if (figure.isConnected) {
            figure.textContent = 'Unavailable';
            link.setAttribute('aria-label', 'Catalogue applications unavailable');
          }
        });
  }
  bindImageFallbacks();
  bindConsolePermissions($('#main'));
}
/** @param {HTMLElement} root */
function bindConsolePermissions(root) {
  if (currentUser.role === 'viewer') {
    const readActions = [
      'desired-configuration',
      'refresh',
      'build-detail',
      'report',
      'device-report',
      'inspect-source',
      'ring-help',
      'open-customer',
      'customer-jobs',
      'customer-rings',
    ];
    /** @type {NodeListOf<HTMLButtonElement>} */ (root.querySelectorAll('[data-action]')).forEach(
      (el) => {
        if (!readActions.includes(el.dataset.action)) el.disabled = true;
      },
    );
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      root.querySelectorAll(
        '[data-subscription],[data-auto-build],[data-auto-publish],#settings-form input,#settings-form select,#settings-form button',
      )
    ).forEach((el) => (el.disabled = true));
  }
  if (currentUser.role !== 'admin')
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      root.querySelectorAll(
        '[data-action="add-customer"],[data-action="edit-customer"],[data-action="new-secret"]',
      )
    ).forEach((el) => (el.disabled = true));
}
