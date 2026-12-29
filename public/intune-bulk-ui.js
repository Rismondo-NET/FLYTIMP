/** @typedef {{id: string, name: string, view: {query: string, status: string, management: string, sort: string}}} IntuneSavedView */
/** @typedef {{app: BrowserLiveApp, preview?: BrowserDeletionPreview, detail?: BrowserDeploymentDetail, error?: string}} IntuneReviewEntry */
/** @typedef {{id: string, name: string, version: string, ok: boolean, skipped?: boolean, message?: string, error?: string, jobId?: string}} IntuneBulkItem */
const intuneSelection = new Set();
let intuneSelectionScope = '',
  intuneBulkBusy = false;
/** @type {{action: string, results: IntuneBulkItem[]} | null} */
let intuneBulkOutcome = null;
/** @type {IntuneSavedView[]} */
let intuneSavedViews = [];
let intuneViewsScope = '',
  intuneViewsLoading = '';
const intuneScope = () => tenantId + ':' + (state.tenant.directoryId || '');

/** @param {string} id @param {string} name @param {string} items */
function consoleRowMenu(id, name, items, force = false) {
  if (!items) return '';
  // A menu that would hold one action hides it; show that action directly instead.
  if (!force && (items.match(/<(button|a)[\s>]/g) || []).length === 1) return items;
  return `<button type="button" class="row-menu-trigger" data-app-row-menu popovertarget="${esc(id)}" aria-label="More actions for ${esc(name)}">⋯</button><div id="${esc(id)}" class="row-menu" popover="auto">${items}</div>`;
}
function intuneRowActions(app, canSelect) {
  return `<button type="button" class="row-menu-trigger" data-app-row-menu popovertarget="intune-menu-${esc(app.id)}" aria-label="More actions for ${esc(app.name)}">⋯</button><div id="intune-menu-${esc(app.id)}" class="row-menu" popover="auto">${button('Manage app', 'deployment-edit', app.id)}${contextUpdatesBlocked(app) ? (canSelect ? button('Reread context', 'context-reread', app.id) : '') : canSelect && app.state === 'published' ? button('Assign', 'deployment-assign', app.id) : ''}${button('Device results', 'device-report', app.id)}${app.recipeId ? button('Desired configuration', 'desired-configuration', app.id) : ''}${canSelect ? button('Delete from Intune', 'deployment-delete', app.id, 'small danger') : ''}</div>`;
}

function resetIntuneSelection() {
  if (intuneSelectionScope === intuneScope()) return;
  intuneSelectionScope = intuneScope();
  intuneSelection.clear();
  intuneBulkOutcome = null;
  intuneSavedViews = [];
  intuneViewsScope = '';
}
function selectedIntuneRows() {
  resetIntuneSelection();
  return inventoryRows().filter((app) => intuneSelection.has(app.id));
}
function intuneSelectionMarkup() {
  const selected = selectedIntuneRows();
  if (currentUser.role === 'viewer' || !selected.length) return '';
  return `<div class="intune-selection-bar" aria-label="Selected Intune apps"><div class="intune-selection-actions"><strong role="status">${selected.length} app${selected.length === 1 ? '' : 's'} selected</strong><button type="button" id="intune-bulk-assign" class="primary" ${intuneBulkBusy ? 'disabled' : ''}>Assign to groups</button><button type="button" data-app-row-menu popovertarget="intune-bulk-actions" ${intuneBulkBusy ? 'disabled' : ''}>More actions ▾</button><div id="intune-bulk-actions" class="row-menu" popover="auto"><button type="button" id="intune-bulk-delete" class="danger" ${intuneBulkBusy ? 'disabled' : ''}>Delete from Intune…</button></div><button type="button" id="intune-selection-clear" class="quiet-action" ${intuneBulkBusy ? 'disabled' : ''}>Clear selection</button></div><p>Assign or remove selected apps together. Review selected versions before applying.</p></div>`;
}
function intuneOutcomeMarkup() {
  if (!intuneBulkOutcome) return '';
  const { action, results } = intuneBulkOutcome,
    succeeded = results.filter((r) => r.ok).length;
  return `<div class="intune-bulk-result" role="status"><div><strong>${succeeded} app${succeeded === 1 ? '' : 's'} ${action === 'delete' ? 'removed from Intune' : 'queued for assignment'}${results.length > succeeded ? ` · ${results.length - succeeded} need review` : ''}</strong><button type="button" id="intune-outcome-dismiss" class="quiet-action">Dismiss</button></div><details><summary>View ${results.length} results</summary><ul>${results.map((r) => `<li><strong>${esc(r.name)} ${esc(r.version)}</strong> · ${esc(r.error || r.message)}${r.jobId ? ` <button type="button" data-intune-job="${esc(r.jobId)}">View job</button>` : ''}</li>`).join('')}</ul></details>${action === 'assign' ? '<p>Queued assignments are confirmed by Jobs. Device installation results arrive separately.</p>' : ''}</div>`;
}
function intuneSavedViewsMarkup() {
  const { query, status, management, sort } = inventoryView;
  const match = intuneSavedViews.find(
    (v) => JSON.stringify(v.view) === JSON.stringify({ query, status, management, sort }),
  );
  return `<label class="intune-saved-view">Saved view<select id="intune-saved-view"><option value="">Not saved</option>${intuneSavedViews.map((v) => `<option value="${esc(v.id)}" ${match?.id === v.id ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></label><div class="intune-view-actions">${currentUser.role !== 'viewer' ? '<button type="button" id="intune-save-view">Save view</button>' : ''}${match && currentUser.role !== 'viewer' ? '<button type="button" id="intune-delete-view" class="quiet-action">Delete view</button>' : ''}</div>`;
}
async function loadIntuneViews() {
  const scope = intuneScope(),
    customer = tenantId;
  if (intuneViewsScope === scope || intuneViewsLoading === scope) return;
  intuneViewsLoading = scope;
  try {
    const data = /** @type {{views: IntuneSavedView[]}} */ (
      await api(`/tenants/${customer}/deployments/views`)
    );
    if (scope !== intuneScope()) return;
    intuneSavedViews = data.views;
    intuneViewsScope = scope;
    if (page === 'deployments') updateIntuneSavedViews();
  } catch (error) {
    // A view-read failure does not stop application inventory or bulk actions.
    if (scope === intuneScope()) intuneViewsScope = scope;
  } finally {
    if (intuneViewsLoading === scope) intuneViewsLoading = '';
  }
}
function bindIntuneSelection() {
  resetIntuneSelection();
  const rows = inventoryRows(),
    ids = new Set(rows.map((a) => a.id));
  if (deploymentScope === tenantId && deploymentInventory?.directoryId === state.tenant.directoryId)
    for (const id of intuneSelection) if (!ids.has(id)) intuneSelection.delete(id);
  const all = /** @type {HTMLInputElement} */ ($('#intune-select-all')),
    boxes = /** @type {NodeListOf<HTMLInputElement>} */ (
      document.querySelectorAll('[data-select-intune]')
    );
  const sync = () => {
    const count = rows.filter((app) => intuneSelection.has(app.id)).length;
    if (all) {
      all.checked = count > 0 && count === rows.length;
      all.indeterminate = count > 0 && count < rows.length;
    }
    for (const box of boxes) {
      box.checked = intuneSelection.has(box.dataset.selectIntune);
      box.closest('tr')?.classList.toggle('is-selected', box.checked);
    }
  };
  const update = (focus = false) => {
    sync();
    const panel = $('#intune-selection');
    panel.innerHTML = intuneSelectionMarkup();
    bindIntuneSelectionBar(update);
    bindAppRowMenus(panel);
    if (focus) all?.focus();
  };
  if (all)
    all.onchange = () => {
      for (const app of rows)
        all.checked ? intuneSelection.add(app.id) : intuneSelection.delete(app.id);
      update();
    };
  for (const input of boxes)
    input.onchange = () => {
      if (input.checked) intuneSelection.add(input.dataset.selectIntune);
      else intuneSelection.delete(input.dataset.selectIntune);
      update();
    };
  sync();
  bindIntuneSelectionBar(update);
  $('#intune-outcome-dismiss')?.addEventListener('click', () => {
    intuneBulkOutcome = null;
    render();
  });
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-intune-job]')
  ).forEach((b) => (b.onclick = () => showJobDetails(b.dataset.intuneJob)));
}
function bindIntuneSelectionBar(update) {
  $('#intune-selection-clear')?.addEventListener('click', () => {
    intuneSelection.clear();
    update(true);
  });
  $('#intune-bulk-assign')?.addEventListener('click', () =>
    perform(() => intuneBulkForm('assign')),
  );
  $('#intune-bulk-delete')?.addEventListener('click', () =>
    perform(() => intuneBulkForm('delete')),
  );
}
function updateIntuneSavedViews() {
  const views = $('#intune-saved-views');
  if (!views) return;
  views.innerHTML = intuneSavedViewsMarkup();
  bindIntuneSavedViews();
}
function bindIntuneSavedViews() {
  $('#intune-saved-view')?.addEventListener('change', (e) => {
    const view = intuneSavedViews.find(
      (v) => v.id === /** @type {HTMLSelectElement} */ (e.target).value,
    );
    if (view) {
      Object.assign(inventoryView, view.view, { page: 1 });
      intuneSelection.clear();
      render();
    }
  });
  $('#intune-save-view')?.addEventListener('click', () => {
    const scope = intuneScope(),
      customer = tenantId,
      { query, status, management, sort } = inventoryView;
    modal(
      '<h2>Save Intune view</h2><form id="intune-view-form"><label>View name<input name="viewName" required maxlength="80" placeholder="For example, unassigned apps"></label><p id="intune-view-error" role="alert" class="error-text"></p><div class="dialog-footer"><button type="button" id="intune-view-cancel">Cancel</button><button class="primary">Save view</button></div></form>',
    );
    $('#intune-view-cancel').onclick = closeModal;
    $('#intune-view-form').onsubmit = async (e) => {
      e.preventDefault();
      const form = /** @type {BrowserForm} */ (e.target),
        submit = /** @type {HTMLButtonElement} */ (form.querySelector('.primary'));
      if (submit.disabled || !form.isConnected || scope !== intuneScope()) return;
      submit.disabled = true;
      try {
        await api(`/tenants/${customer}/deployments/views`, 'PUT', {
          name: /** @type {HTMLInputElement} */ (form.querySelector('[name=viewName]')).value,
          view: { query, status, management, sort },
        });
        if (scope !== intuneScope()) return;
        if (form.isConnected && $('#modal').open) closeModal();
        toast('Intune view saved.', false, customer);
        intuneViewsScope = '';
        await loadIntuneViews();
      } catch (error) {
        if (form.isConnected) $('#intune-view-error').textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    };
  });
  $('#intune-delete-view')?.addEventListener('click', () =>
    perform(async () => {
      const scope = intuneScope(),
        id = /** @type {HTMLSelectElement} */ ($('#intune-saved-view')).value,
        customer = tenantId;
      await api(`/tenants/${customer}/deployments/views/${encodeURIComponent(id)}`, 'DELETE');
      if (scope !== intuneScope()) return;
      intuneViewsScope = '';
      await loadIntuneViews();
    }),
  );
}

/** @param {Document | HTMLElement} root */
function bindAppRowMenus(root = document) {
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    root.querySelectorAll?.('[data-app-row-menu]') || []
  ).forEach((trigger) => {
    const menu = document.getElementById(trigger.getAttribute('popovertarget'));
    if (!menu || trigger.dataset.rowMenuBound) return;
    trigger.dataset.rowMenuBound = 'true';
    const items = /** @type {HTMLElement[]} */ (Array.from(menu.querySelectorAll('button,a')));
    // One menu pattern everywhere (ux-finish.js); the fallback keeps older isolated tests working.
    if (typeof bindActionMenu === 'function') bindActionMenu(trigger, menu, items);
    else
      menu.addEventListener(
        'click',
        (e) => {
          if (/** @type {HTMLElement} */ (e.target).closest('button,a')) {
            menu.hidePopover();
            trigger.focus();
          }
        },
        true,
      );
  });
}

/** Read a bounded number of app previews at once; no writes happen during review. */
async function readIntuneReview(apps, customer, action) {
  /** @type {IntuneReviewEntry[]} */
  const entries = Array(apps.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, apps.length) }, async () => {
      while (cursor < apps.length) {
        const index = cursor++,
          app = apps[index];
        try {
          const path = `/tenants/${customer}/deployments/${encodeURIComponent(app.id)}`;
          entries[index] =
            action === 'delete'
              ? {
                  app,
                  preview: /** @type {BrowserDeletionPreview} */ (await api(path + '/deletion')),
                }
              : { app, detail: /** @type {BrowserDeploymentDetail} */ (await api(path)) };
        } catch (error) {
          entries[index] = { app, error: error.message };
        }
      }
    }),
  );
  return entries;
}
function intuneReviewReason(entry, action, intent = 'required') {
  if (entry.error) return entry.error;
  if (action === 'delete') {
    const preview = entry.preview;
    if (
      !preview ||
      preview.id !== entry.app.id ||
      !preview.revision ||
      !Array.isArray(preview.reasons) ||
      !Array.isArray(preview.assignments)
    )
      return 'The deletion review is incomplete. Refresh the review.';
    return preview.reasons.join(' ');
  }
  if (
    !entry.detail?.app ||
    entry.detail.id !== entry.app.id ||
    !Array.isArray(entry.detail.assignments)
  )
    return 'The assignment review is incomplete. Refresh the review.';
  if (entry.app.state !== 'published') return 'The Intune upload is not ready.';
  if (entry.detail?.binding?.inventoryOnly || entry.detail.installContext === 'unknown')
    return 'Review the app’s installation context before assigning.';
  if ((entry.detail?.binding?.updatesOnly || entry.app.updatesOnly) && intent !== 'required')
    return 'Update-only apps require Required assignments.';
  return '';
}

function intuneAssignmentSummary(value) {
  const groupNames = (ids) =>
    ids.map((id) => state.group.find((g) => g.groupId === id)?.displayName || id).join(', ') ||
    'None';
  const facts = [
    ['Included groups', groupNames(value.groupIds)],
    ['Excluded groups', groupNames(value.excludeGroupIds)],
    [
      'Delivery',
      {
        required: 'Required installation',
        available: 'Available in Company Portal',
        uninstall: 'Uninstall application',
      }[value.intent],
    ],
    [
      'Timing',
      [
        assignmentTimingSummary(value),
        value.intent === 'required'
          ? value.deadlineDays
            ? `Deadline ${value.deadlineDays} days after availability`
            : 'Intune default deadline'
          : 'No installation deadline',
      ]
        .filter(Boolean)
        .join(' · '),
    ],
    [
      'Notifications',
      {
        showAll: 'All notifications',
        showReboot: 'Restart notifications',
        hideAll: 'Notifications hidden',
      }[value.notifications],
    ],
    [
      'Download priority',
      value.deliveryOptimizationPriority === 'foreground'
        ? 'Foreground'
        : 'Background / Intune default',
    ],
    [
      'Device filter',
      value.filter
        ? `${assignmentFilters.find((f) => f.id === value.filter.id)?.name || value.filter.id} · ${value.filter.mode}`
        : 'None',
    ],
  ];
  return `<dl class="intune-assignment-summary">${facts.map(([label, text]) => `<dt>${esc(label)}</dt><dd>${esc(text)}</dd>`).join('')}</dl><p class="delivery-next">${esc(directAssignmentEffect(value))}</p>`;
}
function intuneReviewMarkup(entries, action, intent = 'required') {
  return `<div class="table-wrap intune-review-table"><table><thead><tr><th>App / version</th><th>${action === 'delete' ? 'Impact' : 'Existing assignments'}</th><th>Review</th></tr></thead><tbody>${entries
    .map((entry) => {
      const reason = intuneReviewReason(entry, action, intent),
        p = entry.preview,
        detail = entry.detail;
      const purpose = detail?.binding?.updatesOnly ?? entry.app.updatesOnly;
      return `<tr><td><strong>${esc(p?.name || entry.app.name)}</strong><small>${esc(p?.version || detail?.version || entry.app.version || 'Version unavailable')} · ${purpose === undefined ? 'Purpose not verified' : purpose ? 'Update-only' : 'Install app'}</small><small class="context-id">${esc(entry.app.id)}</small></td><td>${action === 'delete' ? (p ? `${p.missing ? 'Already missing; update history' : `${p.assignments?.length ?? 'Unknown'} assignment${p.assignments?.length === 1 ? '' : 's'} removed`}${p.automaticPublishing ? '<small>Automatic publishing turned off</small>' : ''}${p.assignmentInheritance ? '<small>Assignment source cleared</small>' : ''}` : 'Not checked') : detail ? `${detail.assignments?.length ?? 'Unknown'} existing assignments` : 'Not checked'}</td><td>${reason ? `<span class="error-text">${esc(reason)}</span>` : '<span class="intune-ready">Ready for review</span>'}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}

/** Execute each reviewed object through its existing guarded API. Never replay successes. */
async function executeIntuneBatch(
  customer,
  directory,
  entries,
  action,
  assignment,
  active = () => true,
  progress = (_done, _total) => {},
) {
  /** @type {IntuneBulkItem[]} */
  const results = [];
  for (const entry of entries) {
    const item = {
      id: entry.app.id,
      name: entry.preview?.name || entry.detail?.app?.displayName || entry.app.name,
      version: entry.preview?.version || entry.detail?.version || entry.app.version || '',
    };
    const reason = intuneReviewReason(entry, action, assignment?.intent);
    if (reason) {
      results.push({ ...item, ok: false, skipped: true, error: reason });
      continue;
    }
    if (customer !== tenantId || directory !== state.tenant.directoryId || !active()) {
      results.push({
        ...item,
        ok: false,
        skipped: true,
        error: 'Not submitted; the review was closed or the customer changed.',
      });
      continue;
    }
    try {
      const path = `/tenants/${customer}/deployments/${encodeURIComponent(item.id)}`;
      if (action === 'delete') {
        const p = entry.preview;
        await api(path, 'DELETE', {
          revision: p.revision,
          confirmAppId: p.id,
          removeAssignments: true,
          disableAutoPublish: !!p.automaticPublishing,
        });
        results.push({
          ...item,
          ok: true,
          message: p.missing ? 'Publication history updated' : 'Deleted from Intune',
        });
      } else {
        const job = /** @type {BrowserJob & {warnings?: string[]}} */ (
          await api(path + '/assignments', 'POST', assignment)
        );
        results.push({
          ...item,
          ok: true,
          message: job.warnings?.length
            ? 'Assignment queued; review targeting warnings in the job'
            : 'Assignment queued',
          jobId: job.id,
        });
      }
    } catch (error) {
      results.push({ ...item, ok: false, error: error.message });
    }
    progress(results.length, entries.length);
  }
  return results;
}

async function intuneBulkForm(action) {
  if (currentUser.role === 'viewer' || intuneBulkBusy) return;
  const apps = selectedIntuneRows(),
    customer = tenantId,
    directory = state.tenant.directoryId;
  if (!apps.length) return;
  const sameScope = () => customer === tenantId && directory === state.tenant.directoryId;
  modal(
    `<section id="intune-bulk-loading"><h2>${action === 'delete' ? 'Review deletion' : 'Assign selected apps'}</h2><p role="status">Reading ${apps.length} selected apps from Intune…</p><button id="intune-loading-cancel" type="button">Cancel</button></section>`,
    { wide: true },
  );
  const loading = $('#intune-bulk-loading');
  $('#intune-loading-cancel').onclick = closeModal;
  let entries;
  try {
    [entries] = await Promise.all([
      readIntuneReview(apps, customer, action),
      action === 'assign' ? loadAssignmentFilters() : Promise.resolve(),
    ]);
    if (!loading.isConnected || !$('#modal').open || !sameScope()) return;
    if (action === 'assign') {
      const groups = await api(`/tenants/${customer}/groups`);
      if (!loading.isConnected || !$('#modal').open || !sameScope()) return;
      state.group = groups.groups;
      state.groupSync = groups.sync;
    }
  } catch (error) {
    if (loading.isConnected && $('#modal').open && sameScope()) {
      loading.innerHTML = `<h2>Unable to prepare review</h2><p role="alert" class="error-text">${esc(error.message)}</p><button id="intune-load-retry">Try again</button>`;
      $('#intune-load-retry').onclick = () => intuneBulkForm(action);
    }
    return;
  }
  const deleting = action === 'delete';
  modal(
    `<section class="intune-bulk-dialog"><h2>${deleting ? 'Review deletion of' : 'Assign'} ${apps.length} app${apps.length === 1 ? '' : 's'}</h2><p class="muted">${esc(state.tenant.name)} · Intune</p><p>${deleting ? 'Removes these app objects and their assignments from Intune. Installed copies on devices, package files and history remain.' : 'Choose the same groups and assignment intent for each selected app. Existing assignments keep their settings.'}</p><form id="intune-bulk-form"><div id="intune-bulk-choices" ${deleting ? 'hidden' : ''}>${deleting ? '' : `<label>Deployment action<select name="intent"><option value="required">Required installation</option><option value="available">Available in Company Portal</option><option value="uninstall">Uninstall application</option></select></label><input type="hidden" name="target" value="groups">${groupPickerMarkup('groupIds', 'Included groups')}<details><summary>Exclusions & delivery settings</summary><p class="muted">Exclusions apply across all assignments for each app.</p>${groupPickerMarkup('excludeGroupIds', 'Excluded groups')}<div class="field-grid">${assignmentTimingFields({}, 'control', '<label>Deadline after availability (days)<input name="deadlineDays" type="number" min="0" max="90" value="0"></label>')}</div>${assignmentControlFields()}</details>`}</div><section id="intune-bulk-review" ${deleting ? '' : 'hidden'} tabindex="-1">${intuneReviewMarkup(entries, action)}</section><p id="intune-bulk-error" class="error-text" role="alert" tabindex="-1" hidden></p><p id="intune-bulk-progress" role="status"></p><div class="dialog-footer"><div class="footer-secondary"><button type="button" id="intune-bulk-reload">Refresh preview</button><button type="button" id="intune-bulk-back" hidden>Back to choices</button></div><button type="button" id="intune-bulk-cancel">Cancel</button><button type="submit" id="intune-bulk-submit" class="${deleting ? 'danger' : 'primary'}">${deleting ? 'Delete reviewed apps' : 'Review assignments'}</button></div></form></section>`,
    { wide: true },
  );
  const form = /** @type {BrowserForm} */ ($('#intune-bulk-form')),
    submit = /** @type {HTMLButtonElement} */ ($('#intune-bulk-submit'));
  let reviewed = deleting,
    assignment = null,
    busy = false;
  const alive = () => form.isConnected && $('#modal').open && sameScope();
  const showError = (message) => {
    $('#intune-bulk-error').textContent = message;
    $('#intune-bulk-error').hidden = false;
    $('#intune-bulk-error').focus();
  };
  const readyCount = (intent = 'required') =>
    entries.filter((e) => !intuneReviewReason(e, action, intent)).length;
  if (deleting) {
    submit.disabled = !readyCount();
    submit.textContent = `Delete ${readyCount()} reviewed app${readyCount() === 1 ? '' : 's'}`;
  }
  if (!deleting) bindGroupPickers(form);
  $('#intune-bulk-cancel').onclick = () => {
    if (!busy) closeModal();
  };
  $('#intune-bulk-reload').onclick = () => {
    if (!busy) intuneBulkForm(action);
  };
  $('#intune-bulk-back').onclick = () => {
    if (busy) return;
    reviewed = false;
    assignment = null;
    $('#intune-bulk-review').hidden = true;
    $('#intune-bulk-choices').hidden = false;
    $('#intune-bulk-back').hidden = true;
    submit.disabled = false;
    submit.textContent = 'Review assignments';
  };
  if (!deleting)
    form.addEventListener('change', () => {
      if (busy || reviewed) return;
      const required = form.elements.intent.value === 'required',
        uninstall = form.elements.intent.value === 'uninstall';
      form.elements.deadlineDays.disabled = !required;
      for (const name of ['control-availability', 'control-timezone', 'control-restart'])
        if (form.elements[name]) form.elements[name].disabled = uninstall;
    });
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (busy || submit.disabled || !alive()) return;
    if (!reviewed) {
      try {
        assignment = directAssignmentRequest(form);
        if (!assignment.groupIds.length) throw Error('Choose at least one included group.');
        if (assignment.groupIds.some((id) => assignment.excludeGroupIds.includes(id)))
          throw Error('A group cannot be included and excluded.');
        $('#intune-bulk-review').innerHTML =
          intuneReviewMarkup(entries, action, assignment.intent) +
          intuneAssignmentSummary(assignment);
        $('#intune-bulk-review').hidden = false;
        $('#intune-bulk-choices').hidden = true;
        $('#intune-bulk-back').hidden = false;
        $('#intune-bulk-error').hidden = true;
        reviewed = true;
        const count = readyCount(assignment.intent);
        submit.disabled = !count;
        submit.textContent = `Queue ${assignment.intent === 'uninstall' ? 'uninstall for' : 'assignments for'} ${count} app${count === 1 ? '' : 's'}`;
        $('#intune-bulk-review').focus();
      } catch (error) {
        showError(error.message);
      }
      return;
    }
    busy = true;
    intuneBulkBusy = true;
    form.setAttribute('aria-busy', 'true');
    /** @type {NodeListOf<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>} */ (
      form.querySelectorAll('button,input,select')
    ).forEach((node) => (node.disabled = true));
    submit.textContent = deleting ? 'Deleting reviewed apps…' : 'Queuing assignments…';
    try {
      const results = await executeIntuneBatch(
        customer,
        directory,
        entries,
        action,
        assignment,
        alive,
        (done, total) => {
          if (alive()) $('#intune-bulk-progress').textContent = `${done} of ${total} processed`;
        },
      );
      if (!sameScope()) return;
      intuneBulkOutcome = { action, results };
      for (const item of results) if (item.ok) intuneSelection.delete(item.id);
      deploymentInventory = null;
      if (alive()) closeModal();
      try {
        await refresh();
      } catch {
        // Submission results remain valid even if refreshing the workspace fails.
      }
    } finally {
      intuneBulkBusy = false;
      busy = false;
      if (sameScope() && page === 'deployments') {
        render();
        $('#intune-outcome-dismiss')?.focus();
      }
    }
  };
}
