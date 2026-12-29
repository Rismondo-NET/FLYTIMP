function groupPickerMarkup(key, title, selected = [], disabled = false) {
  const known = new Set(state.group.map((g) => g.groupId));
  const items = [
    ...state.group,
    ...selected
      .filter((id) => !known.has(id))
      .map((groupId) => ({ groupId, displayName: 'Previously selected group · unavailable' })),
  ];
  const counts = new Map();
  for (const group of items)
    counts.set(group.displayName, (counts.get(group.displayName) || 0) + 1);
  return `<fieldset class="group-picker" data-picker="${esc(key)}"><legend>${esc(title)}</legend><label><span class="visually-hidden">Search ${esc(title.toLowerCase())}</span><input type="search" data-picker-search placeholder="Group name or ID" autocomplete="off"></label><div class="picker-selected" role="group" aria-label="Selected groups" hidden></div><p class="picker-summary" aria-live="polite"></p><div class="picker-options">${items.map((g) => `<label data-picker-name="${esc(g.displayName)}" title="${esc(g.groupId)}"><input type="checkbox" name="${esc(key)}" value="${esc(g.groupId)}" ${selected.includes(g.groupId) ? 'checked' : ''} ${disabled ? 'disabled' : ''}><span>${esc(g.displayName)} <small class="mono${counts.get(g.displayName) > 1 ? ' picker-duplicate' : ''}">${esc(g.groupId)}</small></span></label>`).join('')}</div><button type="button" class="quiet-action" data-picker-more hidden></button><p class="picker-empty" hidden>No matching groups.</p></fieldset>`;
}
function bindGroupPickers(
  root,
  emptyHint = 'This customer has no synced groups yet. Sync groups from Customers.',
) {
  /** @type {NodeListOf<HTMLFieldSetElement>} */ (root.querySelectorAll('[data-picker]')).forEach(
    (picker) => {
      const search = /** @type {HTMLInputElement} */ (picker.querySelector('[data-picker-search]')),
        selected = /** @type {HTMLElement} */ (picker.querySelector('.picker-selected')),
        summary = /** @type {HTMLElement} */ (picker.querySelector('.picker-summary')),
        empty = /** @type {HTMLElement} */ (picker.querySelector('.picker-empty')),
        more = /** @type {HTMLButtonElement} */ (picker.querySelector('[data-picker-more]')),
        options = [
          .../** @type {NodeListOf<HTMLLabelElement>} */ (
            picker.querySelectorAll('.picker-options label')
          ),
        ];
      const pageSize = 8;
      let limit = pageSize;
      let browsing = options.length <= 4;
      const update = () => {
        const query = search.value.trim().toLowerCase(),
          matches = options.filter((label) => {
            const checkbox = /** @type {HTMLInputElement} */ (label.control);
            return [label.dataset.pickerName, checkbox.value].some((s) =>
              s.toLowerCase().includes(query),
            );
          }),
          expanded = !!query || browsing,
          visible = new Set(expanded ? matches.slice(0, limit) : []),
          checked = options.filter(
            (label) => /** @type {HTMLInputElement} */ (label.control).checked,
          );
        options.forEach((label) => (label.hidden = !visible.has(label)));
        selected.hidden = !checked.length;
        selected.innerHTML = checked
          .map((label) => {
            const id = /** @type {HTMLInputElement} */ (label.control).value,
              name = label.dataset.pickerName;
            return `<button type="button" data-picker-remove="${esc(id)}" aria-label="Remove ${esc(name)}${label.querySelector('.picker-duplicate') ? ` · ${esc(id)}` : ''} from selection" title="${esc(id)}">${esc(name)} <span aria-hidden="true">×</span></button>`;
          })
          .join('');
        summary.textContent = `${checked.length} selected · ${consoleCount(matches.length, query ? 'matching group' : 'group')}`;
        empty.hidden = matches.length > 0;
        empty.textContent = options.length ? 'No matching groups.' : emptyHint;
        more.hidden = !matches.length || (expanded && matches.length <= limit);
        more.textContent = expanded
          ? `Show ${consoleCount(Math.max(0, Math.min(pageSize, matches.length - limit)), 'more group')}`
          : 'Browse groups';
        return matches;
      };
      search.oninput = () => {
        limit = pageSize;
        update();
      };
      picker.onchange = update;
      more.onclick = () => {
        const next = !search.value.trim() && !browsing ? 0 : limit;
        browsing = true;
        limit = next + pageSize;
        const label = update()[next];
        label?.control?.focus();
      };
      selected.onclick = (event) => {
        const chip = /** @type {HTMLElement} */ (event.target).closest('[data-picker-remove]');
        if (!(chip instanceof HTMLElement)) return;
        const label = options.find(
          (item) => item.control?.getAttribute('value') === chip.dataset.pickerRemove,
        );
        /** @type {HTMLInputElement} */ (label?.control)?.click();
        search.focus();
      };
      update();
    },
  );
}
function directAssignmentEffect(value, updatesOnly = false) {
  if (value.target === 'groups' && !value.groupIds.length)
    return 'Choose the groups that should receive this app assignment.';
  const target =
    value.target === 'allDevices'
      ? 'all managed devices'
      : value.target === 'allUsers'
        ? 'all licensed users'
        : `${value.groupIds.length} selected group${value.groupIds.length === 1 ? '' : 's'}`;
  const effect =
    value.intent === 'uninstall'
      ? `Uninstall this app from ${target}.`
      : value.intent === 'available'
        ? `Make this app available in Company Portal for ${target}.`
        : updatesOnly
          ? `Require the update on ${target}.`
          : `Require installation on ${target}.`;
  return (
    effect +
    (updatesOnly
      ? ' Only devices with an older installed version qualify.'
      : value.intent === 'uninstall'
        ? ' Intune processes the uninstall assignment on devices.'
        : ' App requirements still apply.') +
    (value.excludeGroupIds.length
      ? ` ${value.excludeGroupIds.length} exclusion group${value.excludeGroupIds.length === 1 ? '' : 's'} will apply across all assignments for this app.`
      : '') +
    ' Queuing an assignment does not confirm completion on devices.'
  );
}
function directAssignmentRequest(form) {
  const data = new FormData(form),
    target = data.get('target'),
    intent = form.elements.intent.value;
  return {
    ...readAssignmentControls(form),
    target,
    groupIds: target !== 'groups' ? [] : data.getAll('groupIds'),
    excludeGroupIds: data.getAll('excludeGroupIds'),
    intent,
    deadlineDays: intent === 'required' ? Number(data.get('deadlineDays')) : 0,
  };
}
async function directAssignmentForm(publicationId, external) {
  const pub = external || state.publication.find((p) => p.id === publicationId),
    scope = tenantId,
    directoryId = state.tenant.directoryId,
    resource = external ? `/deployments/${external.appId}` : `/publications/${publicationId}`;
  if (!pub) throw Error('This publication is no longer available. Refresh the page.');
  modal(
    '<section id="direct-loading"><h2 tabindex="-1">Assign directly</h2><p role="status">Loading customer groups and existing assignments…</p></section>',
  );
  const loading = $('#direct-loading');
  /** @type {HTMLElement} */ (loading.querySelector('h2')).focus();
  const currentScope = () => scope === tenantId && directoryId === state.tenant.directoryId;
  const request = (path, method = 'GET', body) => api(`/tenants/${scope}${path}`, method, body);
  let directory, current;
  try {
    [directory, current] = await Promise.all([
      /** @type {Promise<BrowserApiResult<`/tenants/${string}/groups`>>} */ (request('/groups')),
      /** @type {Promise<{assignments: BrowserAssignment[]}>} */ (
        request(external ? resource : `${resource}/assignments`)
      ),
      loadAssignmentFilters(),
    ]);
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (loading.isConnected && $('#modal').open && currentScope()) {
      loading.innerHTML = `<h2>Unable to load assignments</h2><p role="alert">${esc(error.message)}</p><button id="direct-load-retry">Try again</button>`;
      $('#direct-load-retry').onclick = () => directAssignmentForm(publicationId, external);
    }
    return;
  }
  if (!loading.isConnected || !$('#modal').open || !currentScope()) return;
  state.group = directory.groups;
  state.groupSync = directory.sync;
  modal(
    `<section class="direct-assignment delivery-dialog"><header class="delivery-dialog-header"><h2 tabindex="-1">Assign ${esc(pub.name || recipeName(pub.recipeId))}</h2><p class="muted">${esc(state.tenant.name)} · Version ${esc(pub.version)} · Choose who receives this app and how it is delivered.</p></header><form id="direct-form" novalidate><div class="delivery-dialog-body"><div id="direct-choices"><div class="field-grid"><label>Assignment target<select name="target"><option value="groups">Selected groups</option><option value="allUsers">All Users</option><option value="allDevices">All Devices</option></select></label><label>Deployment action<select name="intent" ${pub.updatesOnly ? 'disabled' : ''}><option value="required">${pub.updatesOnly ? 'Update existing installations' : 'Required installation'}</option>${!pub.updatesOnly ? '<option value="available">Available in Company Portal</option><option value="uninstall">Uninstall application</option>' : ''}</select></label></div><p class="assignment-scope-hint">All Users targets licensed users in this customer. Available in Company Portal uses user targeting. Use exclusions of the same user or device type as your included targets.</p><div class="actions"><button type="button" class="quiet-action" id="direct-refresh">Refresh groups</button><span class="muted" id="direct-group-status" role="status">${groupStatusText()}</span><label class="direct-id-toggle"><input type="checkbox" id="direct-show-ids" data-modal-filter>Show group IDs</label></div><div id="direct-included">${groupPickerMarkup('groupIds', 'Included groups')}</div><section id="direct-exclusions" aria-label="Exclusions"><div id="direct-excluded">${groupPickerMarkup('excludeGroupIds', 'Excluded groups')}</div><p class="muted">Exclusions apply to existing assignments for this app as well.</p></section><details id="direct-timing"><summary>Availability and deadline</summary><div class="field-grid">${assignmentTimingFields({}, 'control', '<label id="direct-deadline">Deadline after availability (days)<input name="deadlineDays" type="number" min="0" max="90" value="0"><small>0 uses Intune’s default timing. Applies to new Required assignments.</small></label>')}</div></details>${assignmentControlFields()}<details><summary>${current.assignments.length} existing assignments</summary><p class="muted">Existing targets keep their current settings. New targets are added.</p><ul>${current.assignments.map((a) => `<li>${esc(a.intent)} · ${esc(a.target?.groupId ? state.group.find((g) => g.groupId === a.target.groupId)?.displayName || a.target.groupId : assignmentTarget(a))}${a.target?.['@odata.type']?.includes('exclusion') ? ' · excluded' : ''}</li>`).join('')}</ul></details></div><section id="direct-review" hidden tabindex="-1"></section><p id="direct-effect" class="delivery-next" aria-live="polite"></p><p id="direct-error" class="error-text" role="alert" tabindex="-1" hidden></p></div><div class="dialog-footer"><button type="button" id="direct-back" hidden>Back to choices</button><button type="button" id="direct-cancel">Cancel</button>${external ? '' : '<button type="button" id="direct-to-rings">Use update rings</button>'}<button class="primary" type="submit">Queue assignment</button></div></form></section>`,
    { wide: true },
  );
  const form = $('#direct-form'),
    error = $('#direct-error'),
    submit = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')),
    alive = () => form.isConnected && $('#modal').open && currentScope();

  let busy = false,
    disabledBefore =
      /** @type {[HTMLButtonElement | HTMLInputElement | HTMLSelectElement, boolean][]} */ ([]),
    reviewed = null;
  const showError = (message) => {
    if (!alive()) return;
    error.textContent = message;
    error.hidden = false;
    error.focus();
  };
  const update = () => {
    const all = form.elements.target.value !== 'groups',
      devices = form.elements.target.value === 'allDevices';
    /** @type {NodeListOf<HTMLInputElement>} */ (form.querySelectorAll('[name=groupIds]')).forEach(
      (el) => (el.disabled = all),
    );
    $('#direct-included').hidden = all;
    form.elements.target
      .querySelector('option[value=allDevices]')
      ?.toggleAttribute('disabled', form.elements.intent.value === 'available');
    /** @type {HTMLElement} */ (
      form.elements.intent.querySelector('option[value=available]')
    )?.toggleAttribute('disabled', devices);
    const required = form.elements.intent.value === 'required',
      uninstall = form.elements.intent.value === 'uninstall';
    $('#direct-timing').hidden = uninstall;
    $('#direct-deadline').hidden = !required;
    form.elements.deadlineDays.disabled = !required;
    for (const name of [
      'control-availability',
      'control-timezone',
      'control-restart',
      'control-grace',
      'control-countdown',
      'control-snooze',
    ])
      if (form.elements[name]) form.elements[name].disabled = uninstall;
    const value = directAssignmentRequest(form);
    $('#direct-effect').textContent = directAssignmentEffect(value, pub.updatesOnly);
    submit.textContent = reviewed
      ? reviewed.intent === 'uninstall'
        ? 'Queue uninstall assignment'
        : 'Queue assignment'
      : value.intent === 'uninstall' || value.target !== 'groups'
        ? 'Review assignment'
        : 'Queue assignment';
  };
  const lock = (value) => {
    busy = value;
    if (value) {
      disabledBefore = [
        .../** @type {NodeListOf<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>} */ (
          form.querySelectorAll('button,input,select')
        ),
      ].map((element) => [element, /** @type {HTMLButtonElement} */ (element).disabled]);
      disabledBefore.forEach(([element]) => (element.disabled = true));
    } else {
      disabledBefore.forEach(([element, disabled]) => (element.disabled = disabled));
      disabledBefore =
        /** @type {[HTMLButtonElement | HTMLInputElement | HTMLSelectElement, boolean][]} */ ([]);
    }
    form.setAttribute('aria-busy', String(value));
  };
  const emptyGroupHint = 'No synced groups. Use Refresh groups to check this customer’s directory.';
  bindGroupPickers(form, emptyGroupHint);
  form.addEventListener('change', () => {
    if (!busy && !reviewed) update();
  });
  $('#direct-show-ids').onchange = (e) =>
    form.classList.toggle('show-group-ids', /** @type {HTMLInputElement} */ (e.target).checked);
  update();
  $('#direct-cancel').onclick = closeModal;
  $('#direct-back').onclick = () => {
    if (busy) return;
    reviewed = null;
    $('#direct-review').hidden = true;
    $('#direct-choices').hidden = false;
    $('#direct-back').hidden = true;
    $('#direct-effect').hidden = false;
    if ($('#direct-to-rings')) $('#direct-to-rings').hidden = false;
    update();
    form.elements.target.focus();
  };
  $('#direct-refresh').onclick = async () => {
    if (busy || !alive()) return;
    const included = [
        .../** @type {NodeListOf<HTMLElement>} */ (
          form.querySelectorAll('[name=groupIds]:checked')
        ),
      ].map((el) => /** @type {HTMLInputElement} */ (el).value),
      excluded = directAssignmentRequest(form).excludeGroupIds;
    lock(true);
    error.hidden = true;
    try {
      const result =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/groups/sync`>>} */ (
          request('/groups/sync', 'POST', {})
        );
      if (!alive()) return;
      state.group = result.groups;
      state.groupSync = result.sync;
      $('#direct-included').innerHTML = groupPickerMarkup('groupIds', 'Included groups', included);
      $('#direct-excluded').innerHTML = groupPickerMarkup(
        'excludeGroupIds',
        'Excluded groups',
        excluded,
      );
      bindGroupPickers(form, emptyGroupHint);
      $('#direct-group-status').innerHTML = groupStatusText();
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      showError(e.message);
    } finally {
      lock(false);
      if (alive()) update();
    }
  };
  if ($('#direct-to-rings'))
    $('#direct-to-rings').onclick = () => perform(() => ringForm(publicationId));
  bindTargetingPreview(form, pub.recipeId, () => [directAssignmentRequest(form)]);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (busy || !alive()) return;
    const invalid = /** @type {HTMLElement} */ (form.querySelector(':invalid'));
    if (invalid) {
      let ancestor = invalid.parentElement;
      while (ancestor && ancestor !== form) {
        if (ancestor.tagName === 'DETAILS')
          /** @type {HTMLDetailsElement} */ (ancestor).open = true;
        ancestor = ancestor.parentElement;
      }
      form.reportValidity();
      return;
    }
    const value = reviewed || directAssignmentRequest(form);
    if (value.target === 'allDevices' && value.intent === 'available') {
      showError('For Company Portal, choose user groups or All Users.');
      return;
    }
    if (value.target === 'groups' && !value.groupIds.length) {
      showError('Select at least one included group, or choose All Users or All Devices.');
      return;
    }
    if (value.groupIds.some((id) => value.excludeGroupIds.includes(id))) {
      showError('A group cannot be both included and excluded. Update your selections.');
      return;
    }
    if (!reviewed && (value.intent === 'uninstall' || value.target !== 'groups')) {
      reviewed = value;
      $('#direct-review').innerHTML = directAssignmentReview(pub, value);
      $('#direct-review').hidden = false;
      $('#direct-choices').hidden = true;
      $('#direct-back').hidden = false;
      $('#direct-effect').hidden = true;
      if ($('#direct-to-rings')) $('#direct-to-rings').hidden = true;
      submit.textContent =
        value.intent === 'uninstall' ? 'Queue uninstall assignment' : 'Queue assignment';
      $('#direct-review').focus();
      return;
    }
    lock(true);
    error.hidden = true;
    submit.textContent = 'Queuing assignment…';
    let queued = false;
    try {
      const result =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}${string}/assignments`>>} */ (
          request(`${resource}/assignments`, 'POST', value)
        );
      queued = true;
      if (!alive()) return;
      showJobDetails(result.id);
      toast(
        result.warnings?.length
          ? 'Assignment queued. Review the profile Targeting panel for overlapping targets.'
          : 'Assignment queued. Existing assignments are preserved.',
        !!result.warnings?.length,
      );
      try {
        await refresh({ workspaceOnly: true });
      } catch (refreshError) {
        if (currentScope())
          toast(
            'Assignment queued. The workspace could not refresh. ' +
              /** @type {Error} */ (refreshError).message,
            true,
          );
      }
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      showError(e.message);
    } finally {
      if (!queued) {
        lock(false);
        if (alive()) update();
      }
    }
  };
  /** @type {HTMLElement} */ (
    /** @type {HTMLElement} */ (form.closest('section')).querySelector('h2')
  ).focus();
}

async function dependencyForm(publicationId, external) {
  const pub = external || state.publication.find((p) => p.id === publicationId),
    scope = tenantId,
    directory = state.tenant.directoryId,
    resource = external ? `/deployments/${external.appId}` : `/publications/${publicationId}`;
  if (!pub) throw Error('This publication is no longer available. Refresh the page.');
  const currentDialog = (element) =>
    element.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    directory === state.tenant?.directoryId;
  modal(
    '<section id="dependency-loading"><h2>Application dependencies</h2><p role="status">Reading Win32 apps and dependencies from this customer’s Intune tenant…</p></section>',
  );
  const loading = $('#dependency-loading');
  let available, current;
  try {
    [available, current] = await Promise.all([
      scoped('/intune-apps'),
      scoped(`${resource}/dependencies`),
    ]);
  } catch (error) {
    if (currentDialog(loading)) {
      loading.innerHTML = `<h2>Unable to load dependencies</h2><p role="alert">${esc(/** @type {Error} */ (error).message)}</p><button id="dependency-load-retry">Try again</button>`;
      $('#dependency-load-retry').onclick = () => dependencyForm(publicationId, external);
    }
    return;
  }
  if (!currentDialog(loading)) return;
  const selected = new Map(current.dependencies.map((d) => [d.appId, d])),
    apps = available.apps.filter((a) => a.id !== pub.appId);
  for (const d of current.dependencies)
    if (!apps.some((a) => a.id === d.appId))
      apps.push({ id: d.appId, name: d.name, version: d.version, missing: true });
  modal(
    `<section class="dependency-dialog delivery-dialog"><header class="delivery-dialog-header"><h2>Application dependencies</h2><p>${esc(pub.name || recipeName(pub.recipeId))} · ${esc(pub.version)} · ${esc(state.tenant.name)}</p></header><form id="dependency-form"><div class="delivery-dialog-body"><p>Choose Win32 prerequisites from this customer. Automatically install them first, or require them to already be installed.</p><label>Search dependencies<input type="search" id="dependency-search" placeholder="Application name, publisher or app ID" autocomplete="off"></label><p id="dependency-count" class="muted" aria-live="polite"></p><div id="dependency-options"></div><p class="muted">Saving updates this Intune app, including its existing assignments. Supersedence relationships are preserved. Dependencies apply to this published app version; configure them for a new publication before assigning it.</p><div id="dependency-error" role="alert" class="error-text" tabindex="-1"></div></div><div class="dialog-footer"><button type="button" class="footer-secondary" id="dependency-reload">Reload from Intune</button><button type="button" id="dependency-cancel">Cancel</button><button type="submit" class="primary">Save dependencies</button></div></form></section>`,
    { wide: true },
  );
  const draw = () => {
    const q = $('#dependency-search').value.trim().toLowerCase(),
      matches = apps.filter((a) =>
        [a.name, a.publisher, a.id, a.version].join(' ').toLowerCase().includes(q),
      );
    $('#dependency-count').textContent =
      `${selected.size} selected · ${matches.length} matching Win32 apps`;
    $('#dependency-options').innerHTML =
      matches
        .map(
          (a) =>
            `<div class="dependency-option"><label><input type="checkbox" data-dependency="${esc(a.id)}" ${selected.has(a.id) ? 'checked' : ''}><span><strong>${esc(a.name)}</strong><small>${esc([a.publisher, a.version, a.updatesOnly ? 'Update-only app' : ''].filter(Boolean).join(' · '))}</small><small class="mono">${esc(a.id)}</small></span></label>${selected.has(a.id) ? `<label>Dependency behavior<select data-dependency-mode="${esc(a.id)}"><option value="autoInstall" ${a.updatesOnly ? 'disabled' : ''} ${selected.get(a.id).mode === 'autoInstall' ? 'selected' : ''}>Automatically install</option><option value="detect" ${selected.get(a.id).mode === 'detect' ? 'selected' : ''}>Require already installed</option></select></label>` : ''}</div>`,
        )
        .join('') || '<p>No matching Win32 apps in this customer.</p>';
  };
  $('#dependency-search').oninput = draw;
  $('#dependency-options').onchange = (e) => {
    const id =
      /** @type {HTMLInputElement} */ (e.target).dataset.dependency ||
      /** @type {HTMLInputElement} */ (e.target).dataset.dependencyMode;
    if (!id) return;
    if (/** @type {HTMLInputElement} */ (e.target).dataset.dependency) {
      if (/** @type {HTMLInputElement} */ (e.target).checked)
        selected.set(id, {
          appId: id,
          mode: apps.find((a) => a.id === id)?.updatesOnly ? 'detect' : 'autoInstall',
        });
      else selected.delete(id);
      draw();
    } else selected.get(id).mode = /** @type {HTMLInputElement} */ (e.target).value;
  };
  $('#dependency-cancel').onclick = dismissModal;
  $('#dependency-reload').onclick = () => perform(() => dependencyForm(publicationId, external));
  const form = $('#dependency-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = /** @type {HTMLButtonElement} */ (form.querySelector('button.primary'));
    if (button.disabled || !currentDialog(form)) return;
    button.disabled = true;
    try {
      await scoped(`${resource}/dependencies`, 'PUT', {
        revision: current.revision,
        dependencies: [...selected.values()].map(({ appId, mode }) => ({ appId, mode })),
      });
      if (currentDialog(form)) closeModal();
      toast('Dependencies saved and confirmed by Intune.', false, scope);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (currentDialog(form)) {
        $('#dependency-error').textContent = error.message;
        $('#dependency-error').focus();
      }
    } finally {
      button.disabled = false;
    }
  };
  draw();
}

function directAssignmentReview(pub, value) {
  const groups = (ids) =>
    ids.map((id) => state.group.find((g) => g.groupId === id)?.displayName || id).join(', ') ||
    'None';
  return (
    '<h3>Review ' +
    esc(pub.name || recipeName(pub.recipeId)) +
    ' · ' +
    esc(pub.version) +
    '</h3><dl><dt>Target</dt><dd>' +
    esc(
      value.target === 'allUsers'
        ? 'All Users'
        : value.target === 'allDevices'
          ? 'All Devices'
          : groups(value.groupIds),
    ) +
    '</dd><dt>Intent</dt><dd>' +
    esc(
      {
        required: pub.updatesOnly ? 'Update existing installations' : 'Required installation',
        available: 'Available in Company Portal',
        uninstall: 'Uninstall application',
      }[value.intent] || value.intent,
    ) +
    '</dd><dt>Exclusions (across all app assignments)</dt><dd>' +
    esc(groups(value.excludeGroupIds)) +
    '</dd></dl><p>' +
    esc(directAssignmentEffect(value, pub.updatesOnly)) +
    '</p>'
  );
}
