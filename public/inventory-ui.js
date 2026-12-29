let deploymentInventory = /** @type {BrowserInventory} */ (null),
  deploymentScope = '',
  nextPendingInventoryPoll = 0,
  inventoryLoading = false;
let inventoryView = {
  tenant: null,
  query: '',
  status: 'all',
  management: 'all',
  sort: 'name',
  page: 1,
  size: 20,
};
function inventoryRows() {
  const data =
      deploymentScope === tenantId && deploymentInventory?.directoryId === state.tenant.directoryId
        ? deploymentInventory
        : null,
    v = inventoryView;
  return (data?.apps || [])
    .filter(
      (a) =>
        [a.name, a.publisher, a.version, a.id]
          .join(' ')
          .toLowerCase()
          .includes(v.query.trim().toLowerCase()) &&
        (v.management === 'all' || (v.management === 'managed' ? !!a.recipeId : !a.recipeId)) &&
        (v.status === 'all' ||
          (v.status === 'assigned'
            ? a.assignmentKnown && a.assigned
            : v.status === 'unassigned'
              ? a.assignmentKnown && !a.assigned
              : v.status === 'unknown'
                ? !a.assignmentKnown
                : a.state !== 'published')),
    )
    .sort((a, b) => {
      const key = v.sort.replace(/-desc$/, ''),
        value = (a) =>
          key === 'management'
            ? a.origin
            : key === 'assignments'
              ? !a.assignmentKnown
                ? 'Not verified'
                : a.assigned
                  ? 'Assigned'
                  : 'Unassigned'
              : key === 'status'
                ? a.state === 'published'
                  ? 'Ready'
                  : a.state || 'Unknown'
                : a[key];
      return (
        String(value(a) || '').localeCompare(String(value(b) || ''), undefined, {
          numeric: true,
          sensitivity: 'base',
        }) * (v.sort.endsWith('-desc') ? -1 : 1) || a.id.localeCompare(b.id)
      );
    });
}
function inventoryEmptyMarkup() {
  if (deploymentInventory?.apps.length)
    return `<div class="list-empty">${empty('No matching apps', 'Try another search or clear the filters.')}<div class="list-empty-actions"><button id="inventory-empty-clear" type="button">Clear filters</button></div></div>`;
  if (deploymentInventory?.unverified?.length)
    return empty('Incomplete inventory', 'Intune denied access to one or more publications.');
  if (deploymentInventory?.pending?.length)
    return empty(
      'Waiting for Intune',
      'Newly published apps will appear here when Intune confirms them.',
    );
  return `<div class="list-empty">${empty('No Intune apps', 'No Win32 apps were found in this customer’s Intune.')}<div class="list-empty-actions">${button('Refresh from Intune', 'inventory-refresh')}<a href="#discover" class="button">Browse catalogue</a>${currentUser.role !== 'viewer' ? button('Add application', 'add-app', '', 'primary') : ''}</div></div>`;
}
function inventoryResults() {
  resetIntuneSelection();
  const rows = inventoryRows(),
    v = inventoryView,
    pages = Math.max(1, Math.ceil(rows.length / v.size));
  v.page = Math.min(v.page, pages);
  const heading = (key, label) =>
    `<th scope="col" data-inventory-column="${key}" aria-sort="${v.sort === key ? 'ascending' : v.sort === key + '-desc' ? 'descending' : 'none'}"><button type="button" class="table-sort" data-inventory-sort="${key}">${label}</button></th>`;
  const canSelect = currentUser.role !== 'viewer',
    selected = rows.filter((a) => intuneSelection.has(a.id)).length;
  return `${intuneOutcomeMarkup()}<div id="intune-selection">${intuneSelectionMarkup()}</div><div class="table-wrap"><table class="deployment-table intune-apps-table" data-managed-sort><thead><tr>${canSelect ? `<th class="select-column"><input type="checkbox" id="intune-select-all" aria-label="Select all ${rows.length} matching Intune apps" ${selected && selected === rows.length ? 'checked' : ''} ${rows.length && !intuneBulkBusy ? '' : 'disabled'}></th>` : ''}${heading('name', 'Application')}${heading('publisher', 'Publisher')}${heading('version', 'Version / purpose')}${heading('management', 'Management')}${heading('assignments', 'Assignments')}${heading('status', 'Status')}<th class="row-action-heading">Actions</th></tr></thead><tbody>${rows
    .slice((v.page - 1) * v.size, v.page * v.size)
    .map((a) => {
      const recipe = state.recipe.find((r) => r.id === a.recipeId),
        publication = state.publication.find((p) => p.appId === a.id);
      const purpose = a.updatesOnly ?? publication?.updatesOnly;
      return `<tr ${canSelect && intuneSelection.has(a.id) ? 'class="is-selected"' : ''}>${canSelect ? `<td class="select-column"><input type="checkbox" data-select-intune="${esc(a.id)}" aria-label="Select ${esc(a.name)} ${esc(a.version || '')}" ${intuneSelection.has(a.id) ? 'checked' : ''} ${intuneBulkBusy ? 'disabled' : ''}></td>` : ''}<td><div class="intune-app-identity">${recipe ? icon(recipe) : '<span class="app-glyph" aria-hidden="true">▦</span>'}<div><button type="button" class="intune-app-name" data-action="deployment-edit" data-id="${esc(a.id)}">${esc(a.name)}</button><small>${esc(a.architecture || 'Architecture unknown')} · ${inventoryContextMarkup(a)}</small>${inventoryContextBlockMarkup(a)}${otherContextMatchesMarkup(a.otherContextMatches)}</div></div></td><td><span class="intune-publisher" title="${esc(a.publisher || 'Publisher unavailable')}">${esc(a.publisher || 'Publisher unavailable')}</span></td><td><strong>${esc(a.version || '—')}</strong><small>${purpose === undefined ? 'Purpose not verified' : purpose ? 'Update-only' : 'Install app'}</small></td><td><span class="${a.recipeId ? 'managed-label' : 'intune-management'}">${a.recipeId ? 'Managed here' : 'External'}</span><small>${esc(a.origin)}</small></td><td><span class="assignment-state ${a.assignmentKnown && a.assigned ? 'assigned' : ''}">${!a.assignmentKnown ? 'Not verified' : a.assigned ? 'Assigned' : 'Unassigned'}</span></td><td>${badge(a.state === 'published' ? 'Ready' : a.state || 'Unknown')}</td><td>${intuneRowActions(a, canSelect)}</td></tr>`;
    })
    .join('')}</tbody></table></div>${!rows.length ? inventoryEmptyMarkup() : ''}${listPager({
    id: 'inventory',
    page: v.page,
    pages,
    size: v.size,
    sizes: [10, 20, 25, 50, 100],
    range: listRange(v.page, v.size, rows.length, rows.length === 1 ? 'Intune app' : 'Intune apps'),
  })}`;
}
// Apps Microsoft's Enterprise App Catalog delivers are listed on their own: the console does not
// package or edit them, and seeing them prevents a second app for the same product.
function catalogAppsMarkup(data) {
  const rows = data?.catalogApps || [];
  if (!rows.length) return '';
  return `<details class="inventory-catalog" open><summary>${rows.length} app${rows.length === 1 ? '' : 's'} from Intune’s Enterprise App Catalog</summary><p class="muted">Microsoft maintains and updates these apps. This console does not change them. Deploying the same product here as well creates two apps that can install over each other.</p><div class="table-wrap"><table><thead><tr><th>Application</th><th>Version</th><th>Assignments</th><th>Also packaged here</th></tr></thead><tbody>${rows.map((a) => `<tr><td><strong>${esc(a.name)}</strong><small>${esc(a.publisher || 'Publisher unavailable')}</small></td><td>${esc(a.version || '—')}</td><td>${!a.assignmentKnown ? 'Not verified' : a.assigned ? 'Assigned' : 'Unassigned'}</td><td>${a.matches?.length ? a.matches.map((m) => `<a href="#application/${encodeURIComponent(m.recipeId)}">${esc(m.name || recipeName(m.recipeId))}</a>`).join(', ') : '<span class="muted">No</span>'}</td></tr>`).join('')}</tbody></table></div></details>`;
}
function missingIntuneAppsMarkup(rows) {
  if (!rows?.length) return '';
  const open = new URLSearchParams(location.hash.split('?')[1]).has('missing');
  const summary = rows.length === 1 ? '1 publication is' : `${rows.length} publications are`;
  return `<details class="inventory-missing"${open ? ' open' : ''}><summary>${summary} missing from Intune</summary><p>Local history is retained. Refresh before republishing an app deleted outside the platform.</p>${rows
    .map((p) => {
      const canRemove =
        currentUser.role !== 'viewer' &&
        (!p.directoryId || p.directoryId === state.tenant.directoryId);
      return `<p>${esc(recipeName(p.recipeId))} · ${esc(p.version || p.appId)} ${button('Inspect', 'desired-configuration', p.appId)}${canRemove ? button('Review removal', 'deployment-delete', p.appId) : ''}</p>`;
    })
    .join('')}</details>`;
}
function relatedIntuneApps(data) {
  const pending = data?.pending?.length
    ? `<p role="status">Waiting for Intune to show ${data.pending.map((p) => esc(recipeName(p.recipeId)) + ' ' + esc(p.version || p.appId)).join(', ')}. This list refreshes automatically.</p>`
    : '';
  const historical = data?.historical?.length
    ? `<details class="inventory-missing"><summary>Publications from a previous directory (${data.historical.length})</summary>${data.historical.map((p) => `<p>${esc(recipeName(p.recipeId))} · ${esc(p.version || p.appId)}</p>`).join('')}</details>`
    : '';
  const denied = data?.unverified?.length
    ? `<p role="status">Intune denied access to ${data.unverified.map((p) => esc(recipeName(p.recipeId)) + ' ' + esc(p.version || p.appId)).join(', ')}. Check permissions and refresh. These apps are not confirmed missing.</p>`
    : '';
  return (
    denied + pending + catalogAppsMarkup(data) + missingIntuneAppsMarkup(data?.missing) + historical
  );
}
let deferredDeploymentResults = false;
function showDeploymentResults(background) {
  deferredDeploymentResults = false;
  if (
    page !== 'deployments' ||
    deploymentScope !== tenantId ||
    deploymentInventory?.directoryId !== state.tenant?.directoryId ||
    !$('#inventory-results')
  )
    return;
  if (background && !consoleCanReplaceView()) {
    deferredDeploymentResults = true;
    return;
  }
  $('#inventory-status').textContent = `Checked ${date(deploymentInventory.checkedAt)}`;
  updateInventoryResults();
  replaceConsoleResults($('#inventory-related'), relatedIntuneApps(deploymentInventory));
}
function pollPendingIntuneInventory() {
  if (deferredDeploymentResults) showDeploymentResults(true);
  if (
    document.hidden ||
    !state.tenant?.directoryId ||
    tenantId === 'local' ||
    Date.now() < nextPendingInventoryPoll
  )
    return;
  if (
    page === 'deployments' &&
    deploymentScope === tenantId &&
    deploymentInventory?.directoryId === state.tenant.directoryId &&
    deploymentInventory?.pending?.length
  ) {
    nextPendingInventoryPoll = Date.now() + 30000;
    loadDeployments(true);
  }
  if (
    page.startsWith('application/') &&
    applicationRoute().tab === 'versions' &&
    versionsInventory()?.pending?.some((p) => p.recipeId === applicationRoute().id)
  ) {
    nextPendingInventoryPoll = Date.now() + 30000;
    refreshApplicationInventory()?.catch(() => {});
  }
}
function deployments() {
  resetIntuneSelection();
  if (tenantId === 'local')
    return title(
      'INTUNE',
      'Deployments',
      'Select a connected customer to read and edit its Intune applications.',
    );
  if (inventoryView.tenant !== intuneScope())
    inventoryView = {
      tenant: intuneScope(),
      query: '',
      status: 'all',
      management: 'all',
      sort: 'name',
      page: 1,
      size: 20,
    };
  const data =
      deploymentScope === tenantId && deploymentInventory?.directoryId === state.tenant.directoryId
        ? deploymentInventory
        : null,
    v = inventoryView;
  const select = (id, label, values, current) =>
    `<label>${label}<select id="${id}">${values.map(([value, text]) => `<option value="${value}" ${value === current ? 'selected' : ''}>${text}</option>`).join('')}</select></label>`;
  return (
    title(
      '',
      'Intune apps',
      'Win32 apps in this customer’s Intune, including apps created outside this console.',
      button('Refresh from Intune', 'inventory-refresh') +
        (currentUser.role !== 'viewer' ? button('Scan MSI profiles', 'context-msi-scan') : ''),
    ) +
    `<div class="delivery-toolbar intune-toolbar application-list-toolbar"><div class="application-filter-row"><label class="delivery-search library-search">Search apps<input type="search" id="deployment-search" value="${esc(v.query)}" placeholder="Application, publisher, version or ID"></label>${select(
      'inventory-status-filter',
      'Assignments',
      [
        ['all', 'All statuses'],
        ['assigned', 'Assigned'],
        ['unassigned', 'Unassigned'],
        ['unknown', 'Not verified'],
        ['pending', 'Upload not ready'],
      ],
      v.status,
    )}${select(
      'inventory-management',
      'Management',
      [
        ['all', 'All apps'],
        ['managed', 'Managed here'],
        ['external', 'External apps'],
      ],
      v.management,
    )}<button id="inventory-clear" type="button" class="quiet-action">Clear filters</button><div id="intune-saved-views">${intuneSavedViewsMarkup()}</div></div></div><p id="inventory-status" class="muted inventory-freshness" role="status">${data ? `Checked ${date(data.checkedAt)}` : 'Reading Intune…'}</p><section class="library-surface" id="inventory-results">${data ? inventoryResults() : intuneOutcomeMarkup() + empty('Loading apps', 'Reading the current Intune application inventory.')}</section><div id="inventory-related">${relatedIntuneApps(data)}</div>`
  );
}
async function loadDeployments(background = false) {
  if (inventoryLoading) return;
  inventoryLoading = true;
  const scope = tenantId,
    directory = state.tenant.directoryId;
  try {
    const data = await scoped('/deployments?view=inventory');
    if (tenantId === scope && directory === state.tenant?.directoryId) {
      if (data.directoryId !== directory)
        throw Error('The inventory belongs to another directory.');
      deploymentScope = scope;
      deploymentInventory = data;
      showDeploymentResults(background === true);
    }
  } catch (caughtError) {
    const e = /** @type {BrowserServiceError} */ (caughtError);

    if (tenantId === scope && directory === state.tenant?.directoryId && $('#inventory-status')) {
      $('#inventory-status').textContent = e.message;
      if (background !== true && !deploymentInventory && $('#inventory-results'))
        replaceConsoleResults(
          $('#inventory-results'),
          intuneOutcomeMarkup() + empty('Could not read Intune apps', e.message),
        );
    }
  } finally {
    inventoryLoading = false;
    if (
      state.tenant?.directoryId &&
      (scope !== tenantId || directory !== state.tenant.directoryId) &&
      page === 'deployments' &&
      tenantId !== 'local'
    )
      loadDeployments();
  }
}
function updateInventoryResults() {
  if (deploymentScope !== tenantId || deploymentInventory?.directoryId !== state.tenant.directoryId)
    return;
  const results = $('#inventory-results');
  replaceConsoleResults(results, inventoryResults());
  bindInventory({ resultsOnly: true });
  bindImageFallbacks(results);
}
function bindInventory({ resultsOnly = false } = {}) {
  if (page !== 'deployments' || tenantId === 'local') return;
  const update = (key, value) => {
    const restorePagerFocus = listPagerFocus('inventory');
    inventoryView[key] = value;
    if (!['page', 'sort', 'size'].includes(key)) intuneSelection.clear();
    if (key !== 'page') inventoryView.page = 1;
    render();
    restorePagerFocus();
  };
  if (!resultsOnly) {
    $('#deployment-search')?.addEventListener('input', (event) => {
      inventoryView.query = /** @type {HTMLInputElement} */ (event.target).value;
      inventoryView.page = 1;
      intuneSelection.clear();
      updateInventoryResults();
      updateIntuneSavedViews();
    });
    for (const [id, key] of [
      ['inventory-status-filter', 'status'],
      ['inventory-management', 'management'],
    ])
      $('#' + id)?.addEventListener('change', (e) =>
        update(key, /** @type {HTMLInputElement} */ (e.target).value),
      );
  }
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-inventory-sort]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        const key = b.dataset.inventorySort;
        update('sort', inventoryView.sort === key ? key + '-desc' : key);
        /** @type {HTMLElement} */ (
          document.querySelector(`[data-inventory-sort="${key}"]`)
        )?.focus();
      }),
  );
  const clearFilters = () => {
    intuneSelection.clear();
    Object.assign(inventoryView, { query: '', status: 'all', management: 'all', page: 1 });
    render();
    $('#deployment-search')?.focus();
  };
  if (!resultsOnly) $('#inventory-clear')?.addEventListener('click', clearFilters);
  $('#inventory-empty-clear')?.addEventListener('click', clearFilters);
  $('#inventory-size')?.addEventListener('change', (event) =>
    update('size', Number(/** @type {HTMLSelectElement} */ (event.target).value)),
  );
  $('#inventory-prev')?.addEventListener('click', () => update('page', inventoryView.page - 1));
  $('#inventory-next')?.addEventListener('click', () => update('page', inventoryView.page + 1));
  bindIntuneSelection();
  bindAppRowMenus($('#inventory-results'));
  if (resultsOnly) return;
  bindIntuneSavedViews();
  loadIntuneViews();
  if (
    deploymentScope !== tenantId ||
    !deploymentInventory ||
    deploymentInventory.directoryId !== state.tenant.directoryId ||
    state.publication.some(
      (p) =>
        !p.deletedAt &&
        (!p.directoryId || p.directoryId === state.tenant.directoryId) &&
        Date.parse(p.createdAt) > Date.parse(deploymentInventory.checkedAt),
    )
  )
    loadDeployments();
}
const assignmentTarget = (a) => {
  const t = a.target || {},
    kind = t['@odata.type'] || '';
  return t.groupId
    ? (kind.includes('exclusion') ? 'Exclude: ' : '') +
        (state.group.find((g) => g.groupId === t.groupId)?.displayName || t.groupId)
    : kind.includes('allLicensedUsers')
      ? 'All Users'
      : kind.includes('allDevices')
        ? 'All Devices'
        : 'Unknown target';
};
async function deploymentForm(appId, activeTab = 0) {
  const scope = tenantId,
    directoryId = state.tenant.directoryId;
  modal(
    '<h2>Edit deployment</h2><p id="deployment-loading" role="status">Reading the current app and assignments…</p>',
  );
  const loading = $('#deployment-loading');
  const current = () =>
    loading.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    directoryId === state.tenant.directoryId;
  let data, directory;
  try {
    [data, directory] = await Promise.all([
      scoped(`/deployments/${encodeURIComponent(appId)}`),
      scoped('/groups'),
    ]);
  } catch (caught) {
    if (current()) {
      closeModal();
      toast(/** @type {Error} */ (caught).message, true);
    }
    return;
  }
  if (!current()) return;
  state.group = directory.groups;
  state.groupSync = directory.sync;
  modal(
    `<h2>${esc(data.app.displayName)}</h2><p class="muted">${esc(state.tenant.name)} · Intune</p><p><span class="context-id">${esc(appId)}</span> · ${esc(data.version)}</p><p>${inventoryContextMarkup({ installContext: data.installContext, contextVerified: data.installContext !== 'unknown' })}</p>${inventoryContextBlockMarkup({ recipeId: data.binding?.recipeId, inventoryOnly: data.binding?.inventoryOnly })}<form id="deployment-properties"><details><summary>App properties and commands</summary><div class="field-grid">${['displayName', 'publisher', 'description', 'installCommandLine', 'uninstallCommandLine'].map((k) => `<label class="full-width">${{ displayName: 'Display name', publisher: 'Publisher', description: 'Description', installCommandLine: 'Install command', uninstallCommandLine: 'Uninstall command' }[k]}<textarea name="${k}" rows="${k === 'description' ? 3 : 1}" ${k !== 'description' ? 'required' : ''}>${esc(data.app[k])}</textarea></label>`).join('')}${[
      ['informationUrl', 'Information URL', 'url'],
      ['privacyInformationUrl', 'Privacy URL', 'url'],
      ['developer', 'Developer', 'text'],
      ['owner', 'Owner', 'text'],
    ]
      .map(
        ([k, label, type]) =>
          `<label>${label}<input name="${k}" type="${type}" maxlength="${type === 'url' ? 2048 : 200}" value="${esc(data.app[k] || '')}"></label>`,
      )
      .join(
        '',
      )}<label class="full-width"><input type="checkbox" name="isFeatured" ${data.app.isFeatured ? 'checked' : ''} ${data.binding?.updatesOnly ? 'disabled' : ''}>Feature in Company Portal${data.binding?.updatesOnly ? '<small>Update-only apps are not offered to users.</small>' : ''}</label></div><p>These changes affect the existing Intune app. Editing package scripts in a recipe requires a new build and publication.</p><button class="primary">Save app properties</button></details></form><div class="panel-title"><h3>Assignments (${data.assignments.length})</h3><button id="deployment-add-assignment">Add assignment</button></div><p class="muted">Edit or remove individual assignments. Removing a target stops future delivery through that target; it does not uninstall the app.</p><div class="assignment-rows">${data.assignments.map((a) => `<div class="assignment-row"><div><strong>${esc(assignmentTarget(a))}</strong><small>${esc(a.intent)} · ${esc(a.settings?.notifications || 'Default notifications')}</small><small>${a.settings?.installTimeSettings?.deadlineDateTime ? 'Deadline ' + (a.settings.installTimeSettings.useLocalTime ? new Date(a.settings.installTimeSettings.deadlineDateTime).toLocaleString(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' device time' : date(a.settings.installTimeSettings.deadlineDateTime)) : 'Default deadline'}${a.settings?.restartSettings ? ' · restart grace ' + esc(a.settings.restartSettings.gracePeriodInMinutes) + ' min' : ''}${a.target?.deviceAndAppManagementAssignmentFilterId ? ' · assignment filter retained' : ''}</small></div><button data-edit-assignment="${esc(a.id)}">Edit assignment</button></div>`).join('') || '<p>No assignments in Intune.</p>'}</div><details><summary>Current Intune detection and requirement rules</summary>${data.rules?.length ? `<pre class="mono">${esc(JSON.stringify(data.rules, null, 2))}</pre>` : '<p class="muted">No detection or requirement rules are set on this Intune app.</p>'}</details>${!data.binding ? `<form id="deployment-link"><h3>Link an existing app to a deployment profile</h3><p>Record this relationship after checking the app identity, architecture and deployment purpose. Linking does not replace its installer or scripts.</p><label>Recipe<select name="recipeId" required><option value="">Choose a profile</option>${state.recipe.map((r) => `<option value="${esc(r.id)}">${esc(r.name)} · ${esc(r.architecture)}</option>`).join('')}</select></label><label>Existing deployment purpose<select name="purpose"><option value="install">Install / Company Portal</option><option value="update">Update existing installations only</option></select></label><button>Link recipe</button></form>` : `<p>Linked recipe: <strong>${esc(recipeName(data.binding.recipeId))}</strong></p>`}<div id="deployment-error" role="alert" class="error-text"></div><div class="dialog-footer"><div class="footer-secondary"><button type="button" id="deployment-reload">Reload from Intune</button><button type="button" id="deployment-dependencies">Dependencies</button><button type="button" id="deployment-installer-settings">Installer settings</button></div><button type="button" id="deployment-done">Done</button></div>`,
    { wide: true },
  );
  const save = async (fn) => {
    const tab = deploymentActiveTab();
    const ownsDialog = modalCheckpoint();
    try {
      await fn();
      if (scope !== tenantId || directoryId !== state.tenant.directoryId) return;
      deploymentInventory = null;
      if (ownsDialog()) await deploymentForm(appId, tab);
      else toast('Deployment saved.', false, scope);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (ownsDialog() && $('#deployment-error')) $('#deployment-error').textContent = e.message;
      else toast(e.message, true, scope);
    }
  };
  $('#deployment-properties').onsubmit = (e) => {
    e.preventDefault();
    const app = /** @type {import('../types/wire.js').JsonObject} */ (
      /** @type {unknown} */ (
        Object.fromEntries(new FormData(/** @type {BrowserForm} */ (e.target)))
      )
    );
    app.isFeatured = !!(/** @type {BrowserForm} */ (e.target).elements.isFeatured?.checked);
    save(() => scoped(`/deployments/${appId}`, 'PUT', { revision: data.metadataRevision, app }));
  };
  $('#deployment-done').onclick = dismissModal;
  $('#deployment-reload').onclick = () =>
    perform(() => deploymentForm(appId, deploymentActiveTab()));
  $('#deployment-link')?.addEventListener('submit', (e) => {
    e.preventDefault();
    save(() =>
      scoped(`/deployments/${appId}/link`, 'POST', {
        recipeId: /** @type {BrowserForm} */ (e.target).recipeId.value,
        updatesOnly: /** @type {BrowserForm} */ (e.target).purpose.value === 'update',
      }),
    );
  });
  const external = { ...data.binding, appId, name: data.app.displayName, version: data.version };
  $('#deployment-add-assignment').onclick = () =>
    perform(() => directAssignmentForm(null, external));
  $('#deployment-installer-settings').onclick = () => perform(() => installerSettingsForm(appId));
  $('#deployment-dependencies').onclick = () => perform(() => dependencyForm(null, external));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-edit-assignment]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        assignmentEditForm(appId, data, b.dataset.editAssignment, deploymentActiveTab())),
  );
  deploymentWorkspace(activeTab);
}
async function assignmentEditForm(appId, data, assignmentId, tab = 1) {
  const opening = modalCheckpoint(true);
  const scope = tenantId,
    directory = state.tenant.directoryId;
  await loadAssignmentFilters();
  if (!opening()) return;
  if (scope !== tenantId || directory !== state.tenant.directoryId) return;
  const a = data.assignments.find((x) => x.id === assignmentId),
    time = a.settings?.installTimeSettings || {};
  modal(
    `<h2>Edit assignment</h2><p>${esc(data.app.displayName)}</p><p><strong>${esc(assignmentTarget(a))}</strong></p><form id="assignment-edit"><label>Intent<select name="intent">${['required', 'available', 'uninstall', 'availableWithoutEnrollment'].map((v) => `<option value="${v}" ${a.intent === v ? 'selected' : ''}>${{ required: 'Required', available: 'Available in Company Portal', uninstall: 'Uninstall', availableWithoutEnrollment: 'Available without enrollment' }[v] || v}</option>`).join('')}</select></label><label>Notifications<select name="notifications">${['showAll', 'showReboot', 'hideAll'].map((v) => `<option value="${v}" ${a.settings?.notifications === v ? 'selected' : ''}>${{ showAll: 'Show all notifications', showReboot: 'Show restart notifications', hideAll: 'Hide notifications' }[v]}</option>`).join('')}</select></label><label>Install timing<select name="timing"><option value="preserve">Keep current timing</option><option value="default">Intune default timing</option><option value="custom">Set start and deadline</option></select></label><div id="assignment-time" hidden><label>Start<input name="start" type="datetime-local" value="${esc(time.startDateTime?.slice(0, 16) || '')}"></label><label>Deadline<input name="deadline" type="datetime-local" value="${esc(time.deadlineDateTime?.slice(0, 16) || '')}"></label><label>Time zone<select name="zone"><option value="utc">UTC</option><option value="local" ${time.useLocalTime ? 'selected' : ''}>Device time zone</option></select></label></div>${assignmentControlFields({ filter: a.target?.deviceAndAppManagementAssignmentFilterId ? { id: a.target.deviceAndAppManagementAssignmentFilterId, mode: a.target.deviceAndAppManagementAssignmentFilterType } : null, restartGrace: a.settings?.restartSettings ? { gracePeriodMinutes: a.settings.restartSettings.gracePeriodInMinutes || 1440, countdownMinutes: a.settings.restartSettings.countdownDisplayBeforeRestartInMinutes || 15, snoozeMinutes: a.settings.restartSettings.restartNotificationSnoozeDurationInMinutes ?? null } : null }, 'edit-control', true)}<p>Group targets and untouched existing settings are preserved. To move delivery to another group, add that target and remove this assignment.</p><div id="assignment-edit-error" role="alert" class="error-text"></div><div class="dialog-footer"><button type="button" id="assignment-back">Back</button><button type="button" id="assignment-remove">Remove assignment</button><button class="primary">Save assignment</button></div></form>`,
  );
  const form = $('#assignment-edit');
  const showTiming = () => {
    const custom = form.timing.value === 'custom';
    $('#assignment-time').hidden = !custom;
    // A date nobody sees must not keep the form from being saved.
    form.start.disabled = form.deadline.disabled = !custom;
  };
  form.timing.onchange = showTiming;
  showTiming();
  const write = async (remove) => {
    const button = /** @type {HTMLButtonElement} */ (form.querySelector('button.primary'));
    button.disabled = true;
    // The server's answer to an earlier attempt must not stand beside the problem of this one.
    $('#assignment-edit-error').textContent = '';
    try {
      const changes = { revision: data.assignmentRevision };
      if (!remove) {
        Object.assign(changes, readAssignmentControls(form, 'edit-control', true), {
          intent: form.intent.value,
          notifications: form.notifications.value,
          timing: form.timing.value,
        });
        if (changes.timing === 'custom') {
          if (!form.start.value)
            return reportFieldProblem(form.start, 'Enter a start date and time.');
          if (!form.deadline.value)
            return reportFieldProblem(form.deadline, 'Enter a deadline date and time.');
          const start = Date.parse(form.start.value + 'Z'),
            deadline = Date.parse(form.deadline.value + 'Z');
          if (!Number.isFinite(start) || !Number.isFinite(deadline))
            throw Error('Enter valid start and deadline dates.');
          if (deadline < start)
            return reportFieldProblem(form.deadline, 'The deadline cannot be before the start.', [
              form.start,
            ]);
          changes.startDateTime = new Date(start).toISOString();
          changes.deadlineDateTime = new Date(deadline).toISOString();
          changes.useLocalTime = form.zone.value === 'local';
        }
      }
      const ownsDialog = modalCheckpoint();
      await scoped(
        `/deployments/${appId}/assignments/${encodeURIComponent(assignmentId)}`,
        remove ? 'DELETE' : 'PUT',
        changes,
      );
      deploymentInventory = null;
      if (
        scope === tenantId &&
        directory === state.tenant.directoryId &&
        form.isConnected &&
        ownsDialog()
      )
        await deploymentForm(appId, tab);
      else toast('Assignment updated.', false, scope);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected) $('#assignment-edit-error').textContent = e.message;
    } finally {
      button.disabled = false;
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    return write(false);
  };
  $('#assignment-back').onclick = () => perform(() => deploymentForm(appId, tab));
  $('#assignment-remove').onclick = () => {
    const b = $('#assignment-remove');
    if (b.dataset.confirm === 'yes') write(true);
    else {
      b.dataset.confirm = 'yes';
      b.textContent = 'Confirm removal of this assignment';
    }
  };
}
