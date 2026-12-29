let intuneConfigurationData = /** @type {BrowserIntuneData} */ (null),
  intuneConfigurationKey = '',
  intuneConfigurationLoading = false;

const intuneConfigurationScope = () => tenantId + ':' + (state.tenant.directoryId || '');

function intuneConfigurationView() {
  const data =
      intuneConfigurationKey === intuneConfigurationScope() ? intuneConfigurationData : null,
    write = currentUser.role !== 'viewer' && !!state.tenant.directoryId;
  const focusedOperation =
    typeof readConsoleRoute === 'function'
      ? new URLSearchParams(readConsoleRoute().query).get('operation')
      : null;
  return (
    title(
      'INTUNE',
      'ESP, scope tags and categories',
      'Configure tenant-local metadata and Enrollment Status Page membership.',
      (write
        ? '<button id="intune-configuration-edit" class="primary">Configure profile</button>'
        : '') +
        '<button id="intune-configuration-refresh">Reload from Intune</button>' +
        (write ? '<button id="intune-category-create">Create category</button>' : '') +
        (write && (currentUser.role === 'admin' || currentUser.tenantIds?.includes('*'))
          ? '<button id="intune-template-export">Save as shared default</button>'
          : ''),
    ) +
    `<section class="panel"><p>Scope tags control visibility inside Intune. Console access remains controlled by customer membership and roles. ESP supports install applications only, with up to 100 blocking applications per profile. Required assignments must target the enrolling device or user for ESP to track the app.</p><p>Saved selections are added to new publications and carried through version transitions. Unrelated categories, tags and ESP applications are preserved. ESP switches to the new version after the final transition ring.</p><p role="status" id="intune-configuration-status">${data ? '' : 'Loading configuration…'}</p><table><thead><tr><th>Profile</th><th>Purpose</th><th>ESP profiles</th><th>Scope tags</th><th>Categories</th>${write ? '<th>Actions</th>' : ''}</tr></thead><tbody>${(data?.bindings || []).map((b) => `<tr><td>${esc(state.recipe.find((r) => r.id === b.recipeId)?.name || b.recipeId)}</td><td>${esc(b.purpose)}</td><td>${esc(b.intent?.espProfiles.join(', ') || 'None')}</td><td>${esc(b.intent?.scopeTags.join(', ') || 'None')}</td><td>${esc(b.intent?.categories.join(', ') || 'None')}</td>${write ? `<td><button data-intune-edit-profile="${esc(b.recipeId)}" data-intune-edit-purpose="${esc(b.purpose)}">Edit</button></td>` : ''}</tr>`).join('')}</tbody></table><h3>Application history</h3>${
      (data?.operations || [])
        .slice()
        .reverse()
        .map(
          (o) =>
            `<p tabindex="-1" data-intune-operation="${esc(o.id)}" ${focusedOperation === o.id ? 'data-blocking-operation' : ''}>${esc(o.targetAppId)} · ${badge(o.status)} · ${o.steps.filter((s) => s.status === 'completed').length}/${o.steps.length} steps${write && o.resumable && !['completed', 'cancelled'].includes(o.status) ? `<button data-intune-apply="${esc(o.publicationId)}">Resume configuration</button>` : ''}${write && !['completed', 'cancelled'].includes(o.status) ? `<button data-intune-cancel="${esc(o.id)}">Cancel remaining steps</button>` : ''}</p>${o.error ? failureMarkup(o.error) : ''}`,
        )
        .join('') ||
      (data
        ? empty(
            'No configuration applied yet',
            'Profile changes appear here after configuration is applied to an Intune application.',
          )
        : '')
    }<p>ESP membership uses Microsoft Graph beta. ESP writes require DeviceManagementServiceConfig.ReadWrite.All; scope tag lookups require DeviceManagementRBAC.Read.All; app metadata and categories require DeviceManagementApps.ReadWrite.All. Permission failures are shown without changing the saved selection.</p></section>`
  );
}

async function loadIntuneConfiguration() {
  if (intuneConfigurationLoading) return;
  const key = intuneConfigurationScope(),
    scope = tenantId;
  intuneConfigurationLoading = true;
  try {
    const result = await api(`/tenants/${scope}/intune-configuration`);
    if (key !== intuneConfigurationScope()) return;
    intuneConfigurationData = result;
    intuneConfigurationKey = key;
    if (page === 'intune-configuration') render();
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (
      key === intuneConfigurationScope() &&
      page === 'intune-configuration' &&
      $('#intune-configuration-status')
    ) {
      $('#intune-configuration-status').textContent =
        'Unable to load configuration. ' + error.message + ' Use Reload from Intune to try again.';
      $('#intune-configuration-status').setAttribute('role', 'alert');
    }
    throw error;
  } finally {
    intuneConfigurationLoading = false;
    if (key !== intuneConfigurationScope() && page === 'intune-configuration')
      perform(loadIntuneConfiguration);
  }
}

function bindIntuneConfiguration() {
  if (page !== 'intune-configuration') return;
  const target = $('#main [data-blocking-operation]');
  if (target) focusConsoleOperation(target);
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-intune-edit-profile]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(() =>
          intuneConfigurationForm(b.dataset.intuneEditProfile, b.dataset.intuneEditPurpose),
        )),
  );
  $('#intune-configuration-refresh')?.addEventListener('click', () =>
    perform(loadIntuneConfiguration),
  );
  $('#intune-configuration-edit')?.addEventListener('click', () =>
    perform(() => intuneConfigurationForm()),
  );
  $('#intune-category-create')?.addEventListener('click', () => intuneCategoryForm());
  $('#intune-template-export')?.addEventListener('click', () => perform(intuneConfigurationExport));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-intune-cancel]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(async () => {
          const key = intuneConfigurationScope(),
            scope = tenantId,
            directory = state.tenant.directoryId;
          await api(
            `/tenants/${scope}/intune-configuration/operations/${b.dataset.intuneCancel}/cancel`,
            'POST',
            { expectedDirectoryId: directory },
          );
          if (key === intuneConfigurationScope()) {
            toast('Remaining steps cancelled. Applied Intune changes are retained.');
            await loadIntuneConfiguration();
          }
        })),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-intune-apply]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(async () => {
          const key = intuneConfigurationScope(),
            scope = tenantId,
            directory = state.tenant.directoryId;
          await api(
            `/tenants/${scope}/intune-configuration/publications/${b.dataset.intuneApply}/apply`,
            'POST',
            { expectedDirectoryId: directory },
          );
          if (key === intuneConfigurationScope()) await loadIntuneConfiguration();
        })),
  );
  if (!intuneConfigurationData || intuneConfigurationKey !== intuneConfigurationScope())
    perform(loadIntuneConfiguration);
}

function intuneCategoryForm() {
  const key = intuneConfigurationScope(),
    scope = tenantId,
    directory = state.tenant.directoryId;
  modal(
    `<h2>Create Company Portal category</h2><form id="intune-category-form"><label>Category name<input name="displayName" maxlength="256" required></label><p>This creates a category in the selected customer’s Intune directory.</p><div class="dialog-footer"><button type="button" id="intune-category-cancel">Cancel</button><button type="submit" class="primary">Create category</button></div></form>`,
  );
  $('#intune-category-cancel').onclick = closeModal;
  $('#intune-category-form').onsubmit = (e) => {
    e.preventDefault();
    const displayName = new FormData(/** @type {BrowserForm} */ (e.target)).get('displayName');
    perform(async () => {
      if (key !== intuneConfigurationScope()) return;
      const stillCurrent = modalCheckpoint();
      await api(`/tenants/${scope}/intune-configuration/categories`, 'POST', {
        displayName,
        expectedDirectoryId: directory,
      });
      if (key !== intuneConfigurationScope()) return;
      if (stillCurrent()) closeModal();
      toast('Category created.');
    });
  };
}

async function intuneConfigurationForm(recipeId = '', purpose = 'install') {
  const key = intuneConfigurationScope(),
    scope = tenantId,
    directory = state.tenant.directoryId,
    selected = { espProfiles: new Map(), scopeTags: new Map(), categories: new Map() };
  modal(
    `<h2>${recipeId ? 'Edit' : 'Configure'} Intune profile</h2><form id="intune-binding-form"><div class="field-grid intune-profile-fields"><label>Deployment profile<select name="recipeId">${state.recipe.map((r) => `<option value="${esc(r.id)}">${esc(r.name)} · ${esc(r.profileName || 'Default')}</option>`).join('')}</select></label><label>Publication purpose<select name="purpose"><option value="install">Install</option><option value="update">Update only</option></select></label></div><p>Saving changes future configuration. It does not remove existing external memberships.</p><div class="intune-profile-pickers">${[
      ['espProfiles', 'ESP profiles'],
      ['scopeTags', 'Intune scope tags'],
      ['categories', 'Company Portal categories'],
    ]
      .map(
        ([kind, label]) =>
          `<fieldset><legend>${label}</legend><div class="intune-profile-search"><label><span class="visually-hidden">Search ${label}</span><input data-intune-search="${kind}" type="search" placeholder="Search ${label}"></label><button type="button" data-intune-search-button="${kind}">Search</button></div><div class="intune-profile-selected" id="intune-selected-${kind}"></div><div id="intune-picker-${kind}"></div><button type="button" data-intune-more="${kind}" hidden>Next page</button></fieldset>`,
      )
      .join(
        '',
      )}</div><div class="dialog-footer"><button type="button" id="intune-profile-cancel">Cancel</button><button class="primary" type="submit">Save profile configuration</button></div></form>`,
    { wide: true },
  );
  $('#intune-profile-cancel').onclick = closeModal;
  const form = $('#intune-binding-form'),
    offsets = {},
    requests = {};
  let generation = 0;

  const valid = () => key === intuneConfigurationScope() && form.isConnected;

  const drawSelected = (kind) => {
    const labelKind = {
      espProfiles: 'ESP profile',
      scopeTags: 'scope tag',
      categories: 'category',
    }[kind];
    $('#intune-selected-' + kind).innerHTML =
      [...selected[kind]]
        .map(
          ([value, label]) =>
            `<span class="intune-profile-selection"><span>${esc(label)}</span><button type="button" data-intune-selected="${kind}" value="${esc(value)}" aria-label="Remove selected ${labelKind} ${esc(label)}">Remove</button></span>`,
        )
        .join('') || '<small>None selected</small>';
    /** @type {NodeListOf<HTMLInputElement>} */ (
      document.querySelectorAll(`[data-intune-selected="${kind}"]`)
    ).forEach(
      (c) =>
        (c.onclick = () => {
          selected[kind].delete(/** @type {HTMLInputElement} */ (c).value);
          /** @type {NodeListOf<HTMLInputElement>} */ (
            document.querySelectorAll(`[data-intune-pick="${kind}"]`)
          ).forEach((picker) => {
            if (
              /** @type {HTMLInputElement} */ (picker).value ===
              /** @type {HTMLInputElement} */ (c).value
            )
              /** @type {HTMLInputElement} */ (picker).checked = false;
          });
          drawSelected(kind);
        }),
    );
  };

  const load = async (kind, offset = 0) => {
    const requestNumber = (requests[kind] = (requests[kind] || 0) + 1),
      currentGeneration = generation,
      search = /** @type {HTMLInputElement} */ (
        form.querySelector(`[data-intune-search="${kind}"]`)
      ).value;
    try {
      const result = await api(
        `/tenants/${scope}/intune-configuration/lookup/${kind}?offset=${offset}&limit=25&search=${encodeURIComponent(search)}`,
      );
      if (!valid() || generation !== currentGeneration || requestNumber !== requests[kind]) return;
      offsets[kind] = result.nextOffset;
      $('#intune-picker-' + kind).innerHTML =
        result.items
          .map(
            (row) =>
              `<label><input type="checkbox" data-intune-pick="${kind}" value="${esc(row.id)}" ${selected[kind].has(row.id) ? 'checked' : ''} ${kind === 'espProfiles' && (form.elements.purpose.value === 'update' || !row.selectedMode || (row.appCount >= 100 && !selected[kind].has(row.id))) ? 'disabled' : ''}>${esc(row.displayName)}${kind === 'espProfiles' ? ` (${row.appCount}/100 apps)` : ''}</label>`,
          )
          .join('') || '<p>No matching entries.</p>';
      /** @type {HTMLElement} */ (form.querySelector(`[data-intune-more="${kind}"]`)).hidden =
        result.nextOffset === null;
      /** @type {NodeListOf<HTMLInputElement>} */ (
        document.querySelectorAll(`[data-intune-pick="${kind}"]`)
      ).forEach(
        (c) =>
          (c.onchange = () => {
            if (/** @type {HTMLInputElement} */ (c).checked)
              selected[kind].set(
                /** @type {HTMLInputElement} */ (c).value,
                result.items.find((r) => r.id === /** @type {HTMLInputElement} */ (c).value)
                  .displayName,
              );
            else selected[kind].delete(/** @type {HTMLInputElement} */ (c).value);
            drawSelected(kind);
          }),
      );
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (valid()) $('#intune-picker-' + kind).textContent = error.message;
    }
  };

  const change = () => {
    generation++;
    const binding = intuneConfigurationData?.bindings.find(
      (b) =>
        b.recipeId === form.elements.recipeId.value && b.purpose === form.elements.purpose.value,
    );
    for (const [kind, field] of [
      ['espProfiles', 'espProfileIds'],
      ['scopeTags', 'scopeTagIds'],
      ['categories', 'categoryIds'],
    ]) {
      selected[kind] = new Map(
        (binding?.[field] || []).map((value, i) => [value, binding.intent?.[kind]?.[i] || value]),
      );
      drawSelected(kind);
      void load(kind);
    }
  };

  form.elements.recipeId.onchange = change;
  form.elements.purpose.onchange = change;
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-intune-search-button]')
  ).forEach((b) => (b.onclick = () => load(b.dataset.intuneSearchButton)));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-intune-more]')
  ).forEach(
    (b) => (b.onclick = () => load(b.dataset.intuneMore, offsets[b.dataset.intuneMore] || 0)),
  );
  form.onsubmit = (e) => {
    e.preventDefault();
    const body = {
        expectedDirectoryId: directory,
        purpose: form.elements.purpose.value,
        espProfileIds: [...selected.espProfiles.keys()],
        scopeTagIds: [...selected.scopeTags.keys()],
        categoryIds: [...selected.categories.keys()],
      },
      recipeId = form.elements.recipeId.value;
    perform(async () => {
      if (!valid()) return;
      await api(`/tenants/${scope}/recipes/${recipeId}/intune-configuration`, 'PUT', body);
      if (valid() && $('#modal').open) closeModal();
      toast('Intune profile configuration saved.', false, scope);
      if (key === intuneConfigurationScope()) await loadIntuneConfiguration();
    });
  };
  if (recipeId) form.elements.recipeId.value = recipeId;
  form.elements.purpose.value = purpose;
  change();
}

async function intuneConfigurationExport() {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    key = intuneConfigurationScope();

  const library = await api('/library');
  if (!pending()) return;
  if (key !== intuneConfigurationScope()) return;
  const bindings = (intuneConfigurationData?.bindings || []).filter((b) =>
    state.recipe.some((r) => r.id === b.recipeId && r.source !== 'custom'),
  );
  modal(
    `<h2>Save shared library intent</h2><p>This saves configuration names in a shared template. Each campaign resolves those names independently in its destination customer. Existing template configuration is replaced; customer GUIDs are not copied.</p><form id="intune-export-form"><label>Configured profile<select name="bindingId">${bindings.map((b) => `<option value="${esc(b.id)}">${esc(state.recipe.find((r) => r.id === b.recipeId)?.name)} · ${esc(b.purpose)}</option>`).join('')}</select></label><label>Shared template<select name="libraryId">${library
      .filter((l) => l.recipe.source !== 'custom')
      .map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`)
      .join(
        '',
      )}</select></label><div class="dialog-footer"><button type="button" id="intune-export-cancel">Cancel</button><button type="submit" class="primary" ${!bindings.length || !library.length ? 'disabled' : ''}>Save as shared default</button></div></form>`,
  );
  $('#intune-export-cancel').onclick = closeModal;
  $('#intune-export-form').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(/** @type {BrowserForm} */ (e.target)),
      binding = bindings.find((b) => b.id === f.get('bindingId')),
      template = library.find((l) => l.id === f.get('libraryId'));
    perform(async () => {
      if (key !== intuneConfigurationScope()) return;
      const stillCurrent = modalCheckpoint();
      await /** @type {Promise<BrowserApiResult<`/library/${string}`>>} */ (
        api('/library/' + template.id, 'PUT', {
          recipe: template.recipe,
          intuneConfigurationIntent: binding.intent,
        })
      );
      if (key === intuneConfigurationScope()) {
        if (stillCurrent()) closeModal();
        toast('Shared template intent saved.', false, true);
      }
    });
  };
}
