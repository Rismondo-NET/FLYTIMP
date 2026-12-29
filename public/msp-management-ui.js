/* Shared plans contain metadata only. Customer upload selections stay in customer bindings. */
function managedLibraryFields(recipe, library) {
  const intent = library?.mappingIntent || {};
  return `<label>Shared profile name<input name="mspProfileName" value="${esc(recipe.profileName || 'Default')}" required></label><fieldset data-library-mappings><legend>Shared content and mappings</legend><label>Customer content type<select name="mspContentMode">${['installer', 'script', 'licensed'].map((mode) => `<option value="${mode}" ${library?.sourcePolicy?.mode === mode ? 'selected' : ''}>${esc(mode)}</option>`).join('')}</select><small>Applies to Custom source recipes. Each customer selects its own verified upload.</small></label><label>Required content version (optional)<input name="mspContentVersion" value="${esc(library?.sourcePolicy?.version || '')}" placeholder="1.2.3"></label><label><input type="checkbox" name="mspContentEnabled" ${library?.sourcePolicy?.enabled === false ? '' : 'checked'}>Permit new work using this content slot</label><label>Group mapping names<input name="mspGroupKeys" value="${esc((intent.groupKeys || []).join(', '))}"><small>Comma-separated logical names, in ring-stage order. Customers choose their own groups.</small></label><label>Filter mapping names<input name="mspFilterKeys" value="${esc((intent.filterKeys || []).join(', '))}"><small>Comma-separated logical names, in ring-stage order.</small></label><label>Required shared applications<select name="mspDependencies" multiple>${sharedLibrary
    .filter((l) => l.id !== library?.id)
    .map(
      (l) =>
        `<option value="${esc(l.id)}" ${(intent.dependencies || []).some((d) => d.entryId === l.id) ? 'selected' : ''}>${esc(l.name)} — ${esc(l.recipe.profileName || 'Default')}</option>`,
    )
    .join(
      '',
    )}</select><small>Automatically installed dependencies. Include these entries in the app set.</small></label><label>External dependency mapping names<input name="mspExternalDependencies" value="${esc(
    (intent.dependencies || [])
      .filter((d) => !d.entryId)
      .map((d) => d.key)
      .join(', '),
  )}"><small>Customers select an existing published application for each name.</small></label></fieldset>`;
}
function managedLibraryInput(form, recipe, old) {
  const f = new FormData(form),
    split = (name) =>
      String(f.get(name) || '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
  recipe.profileName = f.get('mspProfileName');
  delete recipe.customSourceId;
  delete recipe.customSourceVersionId;
  for (const k of Object.keys(recipe)) if (k.startsWith('msp')) delete recipe[k];
  return {
    recipe,
    expectedRevision: old?.revision,
    ...(old?.intuneConfigurationIntent
      ? { intuneConfigurationIntent: old.intuneConfigurationIntent }
      : {}),
    mappingIntent: {
      groupKeys: split('mspGroupKeys'),
      filterKeys: split('mspFilterKeys'),
      dependencies: [
        ...f
          .getAll('mspDependencies')
          .map((entryId) => ({ key: entryId, entryId, mode: 'autoInstall' })),
        ...split('mspExternalDependencies').map((key) => ({ key, mode: 'autoInstall' })),
      ],
    },
    ...(recipe.source === 'custom'
      ? {
          sourcePolicy: {
            kind: 'customer-content',
            mode: f.get('mspContentMode'),
            enabled: f.has('mspContentEnabled'),
            ...(f.get('mspContentVersion') ? { version: f.get('mspContentVersion') } : {}),
          },
        }
      : {}),
  };
}
async function managedAppSetForm(id) {
  const set = applicationSets.find((s) => s.id === id) || { entries: [] },
    library = sharedLibrary.slice(),
    scope = tenantId;
  modal(
    '<section id="managed-set-loading"><h2>Application set</h2><p role="status">Loading revision choices…</p><button type="button" id="managed-set-loading-close">Cancel</button></section>',
  );
  const loading = $('#managed-set-loading'),
    alive = () => loading.isConnected && $('#modal').open && scope === tenantId;
  $('#managed-set-loading-close').onclick = closeModal;
  const revisions = new Map();
  try {
    const options = await api('/library/revision-options');
    if (!alive()) return;
    for (const option of options) {
      const rows = revisions.get(option.libraryId) || [];
      rows.push(option);
      revisions.set(option.libraryId, rows);
    }
  } catch (caughtError) {
    if (alive()) {
      const error = /** @type {BrowserServiceError} */ (caughtError);
      modal(
        `<h2>Unable to load app set</h2><p role="alert" class="error-text">${esc(error.message)}</p><button type="button" id="managed-set-retry">Try again</button>`,
      );
      $('#managed-set-retry').onclick = () => perform(() => managedAppSetForm(id));
    }
    return;
  }
  modal(
    `<h2>${id ? 'Edit' : 'Create'} app set</h2><form id="managed-set"><label>Name<input name="name" value="${esc(set.name)}" required></label><label>Description<textarea name="description">${esc(set.description)}</textarea></label><p>Each entry is pinned to a reviewed shared revision. Saving another library revision does not change this set.</p>${library
      .map((l) => {
        const entry = set.entries.find((e) => e.libraryId === l.id);
        return `<fieldset><legend><label><input type="checkbox" name="selected" value="${esc(l.id)}" ${entry ? 'checked' : ''}>${esc(l.name)}</label></legend><div class="field-grid"><label>Desired revision<select name="revision-${esc(l.id)}">${(revisions.get(l.id) || []).map((r) => `<option value="${r.revision}" ${r.revision === (entry?.libraryRevision || l.revision) ? 'selected' : ''}>Revision ${r.revision} — ${esc(r.profileName)}</option>`).join('')}</select></label><label>Customer profile name<input name="profile-${esc(l.id)}" value="${esc(entry?.profileName || l.recipe.profileName || 'Default')}"></label></div></fieldset>`;
      })
      .join(
        '',
      )}<div class="dialog-footer"><button type="button" id="managed-set-cancel">Cancel</button><button type="submit" class="primary">Save app set</button></div></form>`,
    { wide: true },
  );
  $('#managed-set-cancel').onclick = closeModal;
  $('#managed-set').onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      const f = new FormData(/** @type {BrowserForm} */ (e.target)),
        entries = f.getAll('selected').map((libraryId) => ({
          entryId: set.entries.find((e) => e.libraryId === libraryId)?.entryId || libraryId,
          libraryId,
          libraryRevision: Number(f.get('revision-' + libraryId)),
          profileName: f.get('profile-' + libraryId),
        }));
      const stillCurrent = modalCheckpoint();
      await /** @type {Promise<BrowserApiResult<`/app-sets${string}`>>} */ (
        api('/app-sets' + (id ? '/' + encodeURIComponent(id) : ''), id ? 'PUT' : 'POST', {
          name: f.get('name'),
          description: f.get('description'),
          entries,
          expectedRevision: set.revision,
        })
      );
      if (stillCurrent()) closeModal();
      await refresh();
      toast('Pinned app set saved.', false, true);
    });
  };
}
async function managedCampaignPreview(set, input) {
  const pending = modalCheckpoint(true);
  const form = $('#campaign-form');
  const preview = await api('/campaigns/preview', 'POST', input);
  if (!pending() || !form?.isConnected) return;
  const paths = [
    ...new Set(preview.targets.flatMap((t) => (t.overrides || []).map((o) => o.path))),
  ];
  reviewManagedCampaign(set, preview, () => campaignForm(set.id, { draft: input, paths }));
}
function campaignSourceReview(target) {
  const inheritance = target.inheritance,
    shared = target.sharedContent;
  return `${inheritance ? `<details><summary>Reviewed assignment sources · ${inheritance.sources.length}</summary><p>Future updates follow these deployment lines and retire previous assignments after a successful handover.</p>${inheritance.sources.map((s) => `<section><h4>${esc(s.name || s.appId)} · ${esc(s.version)}</h4><p>${s.updatesOnly ? 'Update only' : 'Installation'} · Intune app ${esc(s.appId)} · ${s.assignments.length} assignments</p><pre>${esc(JSON.stringify(s.assignments, null, 2))}</pre>${s.newerUnassigned?.length ? `<p>Newer unassigned releases: ${esc(s.newerUnassigned.map((r) => r.version).join(', '))}</p>` : ''}</section>`).join('')}</details>` : ''}${shared ? `<p>Redistributable shared content · ${esc(shared.origin.version)} · ${shared.copyRequired ? 'Copy into this customer' : 'Reuse this customer’s verified copy'}<small>Reviewed fingerprint ${esc(shared.origin.fingerprint)}</small></p>` : ''}`;
}
function reviewManagedCampaign(set, preview, back, current = () => true) {
  modal(
    `<h2>${esc(set.name)}</h2><p class="muted">${esc(state.tenant.name)} · Reviewed campaign</p><p>${preview.ready} ready targets. Missing prerequisites remain visible and do not prevent selected ready customers from progressing.</p><form id="managed-commit">${preview.targets.map((t) => `<fieldset><legend><label><input name="targets" type="checkbox" value="${esc(t.id)}" ${t.errors.length || t.skip ? 'disabled' : 'checked'}>${esc(t.customerName)} — ${esc(t.recipe?.name || t.profileName || t.entry?.libraryId)}</label></legend><p>${badge(t.skip ? 'already completed' : t.errors.length ? 'blocked' : 'ready')} ${esc(t.action)} · shared revision ${t.libraryRevision}</p>${t.errors.length ? `<p class="error-text">${esc(t.errors.map((text) => failureText(text, t.tenantId)).join('; '))}</p>` : ''}${campaignSourceReview(t)}<p>Content: ${esc(t.sourceEvidence ? `customer-owned ${t.sourceEvidence.version}` : t.recipe?.source)} · ${esc(t.profileName)}</p><details><summary>${t.diff?.length || 0} configuration changes · ${t.overrides?.length || 0} retained overrides</summary><div class="table-wrap"><table><thead><tr><th>Field</th><th>Current</th><th>Proposed</th></tr></thead><tbody>${(t.diff || []).map((d) => `<tr><td>${esc(d.path)}</td><td><pre>${esc(JSON.stringify(d.before))}</pre></td><td><pre>${esc(JSON.stringify(d.after))}</pre></td></tr>`).join('')}</tbody></table></div><p>Retained customer overrides: ${esc((t.overrides || []).map((o) => o.path).join(', ') || 'none')}</p><p>Log folder: ${esc(t.settings?.logPath || '')}</p><p>${(t.rings || []).map((r) => `${esc(r.name)}: ${r.target === 'allDevices' ? 'All Devices' : esc((r.groupIds || []).join(', '))}${r.filter ? ' · filter ' + esc(r.filter.id) : ''}`).join('<br>')}</p></details></fieldset>`).join('')}<p>This exact preview expires after 15 minutes. Source, mapping or customer changes require another review.</p><div class="dialog-footer"><button type="button" id="managed-back">Back</button><button class="primary" ${preview.ready ? '' : 'disabled'}>Start selected targets</button></div></form>`,
    { wide: true },
  );
  $('#managed-back').onclick = back;
  const operationKey = crypto.randomUUID();
  $('#managed-commit').onsubmit = (e) => {
    e.preventDefault();
    if (!current()) return;
    const targetIds = new FormData(/** @type {BrowserForm} */ (e.target)).getAll('targets'),
      submit = e.submitter;
    if (!targetIds.length) return toast('Select at least one ready campaign target.', true);
    /** @type {HTMLButtonElement} */ (submit).disabled = true;
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      await api('/campaigns', 'POST', {
        planId: preview.planId,
        revision: preview.revision,
        operationKey,
        targetIds,
      });
      if (!current()) return;
      if (stillCurrent() && submit.isConnected) closeModal();
      await refresh();
      toast('Selected targets started. Progress is retained per customer.', false, true);
    }).finally(() => {
      if (submit.isConnected) /** @type {HTMLButtonElement} */ (submit).disabled = false;
    });
  };
}
async function managedBindingChooser(setId) {
  const stillCurrent = modalCheckpoint(true);
  if (!(await waitForConsoleDetail('fleet')) || !stillCurrent()) return;
  const set = applicationSets.find((s) => s.id === setId);
  modal(
    `<h2>Customer bindings · ${esc(set.name)}</h2><form id="binding-choice" data-modal-filter><label>Customer<select name="customer">${fleet.customers.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}</select></label><label>Application set entry<select name="entry">${set.entries.map((e) => `<option value="${esc(e.entryId)}">${esc(sharedLibrary.find((l) => l.id === e.libraryId)?.name || e.libraryId)} — ${esc(e.profileName || 'Default')}</option>`).join('')}</select></label><div class="dialog-footer"><button type="button" id="binding-choice-cancel">Cancel</button><button type="submit" class="primary">Review customer bindings</button></div></form>`,
  );
  $('#binding-choice-cancel').onclick = closeModal;
  $('#binding-choice').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(/** @type {BrowserForm} */ (e.target));
    perform(() => managedBindingForm(set, f.get('customer'), f.get('entry')));
  };
}
async function managedBindingForm(set, customerId, entryId, review) {
  const pending = modalCheckpoint(true);
  const chooser = $('#binding-choice'),
    current = review?.current || (() => chooser?.isConnected !== false),
    entry = set.entries.find((e) => e.entryId === entryId),
    base = `/tenants/${encodeURIComponent(customerId)}`,
    result = await api(`${base}/msp-bindings/${encodeURIComponent(entryId)}`),
    library = await api(
      `/library/${encodeURIComponent(entry.libraryId)}/revisions/${entry.libraryRevision}`,
    ),
    savedBinding =
      /** @type {typeof result.binding & {directoryId?: string, customSourceId?: string}} */ (
        result.binding || {}
      ),
    binding = savedBinding.directoryId === result.directoryId ? savedBinding : {},
    intent = library.mappingIntent || {},
    state = await /** @type {Promise<BrowserApiResult<`/tenants/${string}/state`>>} */ (
      api(base + '/state')
    );
  if (!current()) return;
  if (
    review &&
    (result.directoryId !== review.directoryId || (savedBinding.revision || 0) !== review.revision)
  )
    throw Error(
      'Customer directory or binding changed. Reload binding readiness before reviewing.',
    );
  const draft = review?.suggestions?.reduce(bindingDraft, binding) || binding;
  const groups =
      (intent.groupKeys?.length
        ? await /** @type {Promise<BrowserApiResult<`/tenants/${string}/groups`>>} */ (
            api(base + '/groups')
          )
        : []) || [],
    filters = intent.filterKeys?.length
      ? (
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/assignment-filters`>>} */ (
            api(base + '/assignment-filters')
          )
        ).filters
      : [],
    dependencies = intent.dependencies?.some((d) => !d.entryId)
      ? (
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/intune-apps`>>} */ (
            api(base + '/intune-apps')
          )
        ).apps
      : [];
  if (!current()) return;
  if (!pending()) return;
  const groupRows = (Array.isArray(groups) ? groups : groups.groups || []).map((g) => ({
    ...g,
    id: g.groupId || g.id,
  }));
  const versions = result.content.versions.filter(
    (v) => v.status === 'ready' && (!library.sourcePolicy || v.mode === library.sourcePolicy.mode),
  );
  const pick = (rows, selected, multiple = false) =>
    `<option value="">Select customer resource</option>${rows.map((r) => `<option value="${esc(r.id)}" ${(multiple ? selected?.includes(r.id) : selected === r.id) ? 'selected' : ''}>${esc(r.displayName || r.name || r.id)}${r.profileName ? ` — ${esc(r.profileName)}` : ''}</option>`).join('')}`;
  modal(
    `<h2>${esc(library.name)} · ${esc(customerName(customerId))}</h2><form id="managed-binding"><p>These selections belong to this customer directory. Shared templates contain no private upload identifiers.</p>${review?.suggestions?.length ? '<p class="notice">The selected suggestions are filled in below. Review the full mapping before saving.</p>' : ''}<label>Existing customer profile (optional)<select name="recipeId">${pick(state.recipe, binding.recipeId)}</select><small>Leave blank to create or match the shared profile name.</small></label>${library.sourcePolicy ? `<label>Verified customer content<select name="versionId" required><option value="">Choose an uploaded version</option>${versions.map((v) => `<option value="${esc(v.id)}" ${v.id === binding.customSourceVersionId ? 'selected' : ''}>${esc(result.content.sources.find((s) => s.id === v.sourceId)?.name)} · ${esc(v.version)} · ${esc(v.mode)}</option>`).join('')}</select></label><p>Upload missing content from this customer's Custom sources page.</p>` : ''}${(intent.groupKeys || []).map((k) => `<label>Group mapping: ${esc(k)}<select name="group-${esc(k)}" multiple required>${pick(groupRows, draft.groups?.[k], true)}</select></label>`).join('')}${(
      intent.filterKeys || []
    )
      .map(
        (k) =>
          `<label>Filter mapping: ${esc(k)}<select name="filter-${esc(k)}" required>${pick(
            filters.filter((f) => f.supported),
            draft.filters?.[k],
          )}</select></label>`,
      )
      .join('')}${(intent.dependencies || [])
      .filter((d) => !d.entryId)
      .map(
        (d) =>
          `<label>Dependency mapping: ${esc(d.key)}<select name="dependency-${esc(d.key)}" required>${pick(dependencies, binding.dependencies?.[d.key])}</select></label>`,
      )
      .join(
        '',
      )}<p>Category, scope-tag and ESP mappings can be selected in the customer's Intune configuration page.</p><div class="dialog-footer"><button type="button" id="managed-binding-cancel">Cancel</button><button type="submit" class="primary">Save customer bindings</button></div></form>`,
    { wide: true },
  );
  $('#managed-binding-cancel').onclick = closeModal;
  const form = $('#managed-binding');
  form.onsubmit = (e) => {
    e.preventDefault();
    const submit = /** @type {HTMLButtonElement} */ (e.submitter),
      selected = tenantId;
    submit.disabled = true;
    perform(async () => {
      const f = new FormData(/** @type {BrowserForm} */ (e.target)),
        version = versions.find((v) => v.id === f.get('versionId'));
      await api(`${base}/msp-bindings/${encodeURIComponent(entryId)}`, 'PUT', {
        expectedDirectoryId: result.directoryId,
        expectedRevision: savedBinding.revision || 0,
        ...(f.get('recipeId') ? { recipeId: f.get('recipeId') } : {}),
        ...(version
          ? { customSourceId: version.sourceId, customSourceVersionId: version.id }
          : !library.sourcePolicy && binding.customSourceId
            ? {
                customSourceId: binding.customSourceId,
                customSourceVersionId: binding.customSourceVersionId,
              }
            : {}),
        groups: {
          ...binding.groups,
          ...Object.fromEntries(
            (intent.groupKeys || []).map((k) => [k, f.getAll('group-' + k).filter(Boolean)]),
          ),
        },
        filters: {
          ...binding.filters,
          ...Object.fromEntries((intent.filterKeys || []).map((k) => [k, f.get('filter-' + k)])),
        },
        dependencies: {
          ...binding.dependencies,
          ...Object.fromEntries(
            (intent.dependencies || [])
              .filter((d) => !d.entryId)
              .map((d) => [d.key, f.get('dependency-' + d.key)]),
          ),
        },
        ...(binding.intuneConfiguration
          ? { intuneConfiguration: binding.intuneConfiguration }
          : {}),
      });
      if (!form.isConnected) return;
      closeModal();
      toast('Customer bindings saved. Preview the campaign again.', false, selected);
      if (review?.current()) await review.saved();
    }).finally(() => (submit.disabled = false));
  };
}
async function managedCampaignDetail(campaignId) {
  const stillCurrent = modalCheckpoint(true);
  const path = `/campaigns/${encodeURIComponent(campaignId)}`,
    targets = await api(`${path}/targets`);
  if (!stillCurrent()) return;
  const retryable = targets.some((target) => managedRetryable(target.status));
  const actionable = targets.filter(
    (target) => !['completed', 'cancelled', 'skipped'].includes(target.status),
  );
  const name = (target) => target.recipe?.name || target.profileName || target.id;
  modal(
    `<div class="panel-title"><h2>Customer delivery progress</h2>${retryable ? '<button id="campaign-retry-all" type="button">Retry all failed targets</button>' : ''}</div>${
      targets.length
        ? `<div class="table-wrap"><table><thead><tr><th scope="col">Customer</th><th scope="col">Application</th><th scope="col">Step</th><th scope="col">Status</th><th scope="col">Evidence</th></tr></thead><tbody>${targets
            .map(
              (t) =>
                `<tr><td>${esc(t.customerName)}</td><td>${esc(name(t))}<small>Shared revision ${esc(t.libraryRevision)}</small></td><td>${esc(consoleLabel(t.step))}</td><td>${badge(t.status)}</td><td>${t.error ? failureMarkup(t.error, { customerId: t.tenantId }) : ''}${
                  Object.keys(t.checkpoints || {}).length
                    ? `<details><summary>Checkpoints</summary><ol>${Object.entries(t.checkpoints)
                        .map(([step, c]) => `<li>${esc(step)} · ${esc(c.status)}</li>`)
                        .join('')}</ol></details>`
                    : '—'
                }</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : empty(
            'No durable targets',
            'This campaign predates durable target tracking. Review its existing jobs.',
          )
    }${actionable.length ? `<div class="operations-filter"><label>Target actions<select id="managed-campaign-target"><option value="">Select a target</option>${actionable.map((t, i) => `<option value="${i}">${esc(t.customerName)} · ${esc(name(t))} · ${esc(consoleLabel(t.status))}</option>`).join('')}</select></label><button type="button" id="managed-campaign-resume" disabled>Preview incomplete steps</button><button type="button" id="managed-campaign-cancel" disabled>Cancel this target</button></div>` : ''}`,
    { wide: true },
  );
  const back = () => managedCampaignDetail(campaignId);
  if (retryable)
    $('#campaign-retry-all').onclick = () =>
      perform(() => reviewManagedRetryAll(path, back, targets));
  if (!actionable.length) return;
  const select = /** @type {HTMLSelectElement} */ ($('#managed-campaign-target')),
    resume = /** @type {HTMLButtonElement} */ ($('#managed-campaign-resume')),
    cancel = /** @type {HTMLButtonElement} */ ($('#managed-campaign-cancel')),
    selected = () => (select.value === '' ? null : actionable[Number(select.value)]);
  select.onchange = () => {
    const target = selected();
    resume.disabled = !managedRetryable(target?.status);
    cancel.disabled = !target;
  };
  resume.onclick = () =>
    perform(async () => {
      const target = selected();
      if (target && managedRetryable(target.status))
        await reviewManagedCampaignTarget(
          `${path}/targets/${encodeURIComponent(target.id)}`,
          back,
          select,
          target.customerName,
          name(target),
        );
    });
  cancel.onclick = () =>
    perform(async () => {
      const target = selected();
      if (!target) return;
      cancel.disabled = true;
      try {
        await api(`${path}/targets/${encodeURIComponent(target.id)}/cancel`, 'POST', {});
        toast('Campaign target cancelled.', false, true);
        if (select.isConnected && $('#modal').open) await back();
      } finally {
        cancel.disabled = false;
      }
    });
}
async function reviewManagedCampaignTarget(path, back, anchor, customer, application) {
  const pending = modalCheckpoint(true);
  const plan =
    await /** @type {Promise<BrowserApiResult<`/campaigns/${string}/targets/${string}/retry-preview`>>} */ (
      api(path + '/retry-preview', 'POST', {})
    );
  if (!pending() || !anchor.isConnected) return;
  modal(
    `<h2>Resume incomplete work</h2><p>${esc(customer)} · ${esc(application)}</p><p>Completed steps retained: ${esc(plan.completed.join(', ') || 'configuration')}.</p><p>Continue from ${esc(plan.step)} using the original customer settings and content.</p><button id="confirm-managed-resume" class="primary" type="button">Resume this target</button>`,
  );
  const resume = /** @type {HTMLButtonElement} */ ($('#confirm-managed-resume'));
  resume.onclick = () =>
    perform(async () => {
      resume.disabled = true;
      try {
        await api(path + '/resume', 'POST', { planId: plan.id, revision: plan.revision });
        toast('Campaign target resumed.', false, true);
        if (resume.isConnected && $('#modal').open) await back();
      } finally {
        resume.disabled = false;
      }
    });
}
const managedRetryable = (status) => status === 'failed' || status === 'blocked';

async function reviewManagedRetryAll(path, back, targets = []) {
  const pending = modalCheckpoint(true);
  const anchor = $('#modal-body h2');
  const plan =
    await /** @type {Promise<{id: string, revision: string, ready: boolean, targets: {targetId: string, tenantId: string, status: string, errors: string[], step?: string, completed?: string[], currentAssignments?: unknown[], assignmentAt?: string}[]}>} */ (
      api(path + '/retry-preview', 'POST', {})
    );
  if (!pending() || anchor?.isConnected === false) return;
  const labels = new Map(
    targets.map((target) => [
      target.id,
      target.recipe?.name || target.name || target.profileName || target.id,
    ]),
  );
  modal(
    `<h2>Retry all failed targets</h2><p>Review the failed and blocked targets before resuming. Completed work is preserved.</p>
    <div class="table-wrap"><table><thead><tr><th scope="col">Customer</th><th scope="col">Target</th><th scope="col">Status</th><th scope="col">Review</th></tr></thead><tbody>${plan.targets
      .map(
        (target) =>
          `<tr><td>${esc(customerName(target.tenantId))}</td><td>${esc(labels.get(target.targetId) || target.targetId)}</td><td>${esc(consoleLabel(target.status))}</td><td>${target.errors.length ? `<span class="error-text">${esc(target.errors.map((text) => failureText(text, target.tenantId)).join(' · '))}</span>` : 'Ready'}${target.step ? `<small>Continue at ${esc(target.step)}${target.completed?.length ? ' · Completed ' + esc(target.completed.join(', ')) : ''}</small>` : `<small>${target.currentAssignments?.length ?? 0} existing assignments · original schedule ${esc(date(target.assignmentAt))}</small>`}</td></tr>`,
      )
      .join('')}</tbody></table></div>
    <form id="managed-retry-all"><p id="managed-retry-error" role="alert" class="error-text"></p><div class="dialog-footer"><button id="managed-retry-back" type="button">Back</button><button class="primary" ${plan.ready && plan.targets.length ? '' : 'disabled'}>Resume reviewed targets</button></div></form>`,
    { wide: true },
  );
  const form = $('#managed-retry-all');
  $('#managed-retry-back').onclick = () => perform(back);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!plan.ready || !plan.targets.length || !form.isConnected) return;
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      await api(path + '/resume', 'POST', { planId: plan.id, revision: plan.revision });
      toast('Failed targets resumed.', false, true);
      if (form.isConnected && $('#modal').open) await back();
    } catch (error) {
      const { message } = /** @type {Error} */ (error);
      if (form.isConnected && $('#modal').open) $('#managed-retry-error').textContent = message;
      else toast(message, true, true);
    } finally {
      submit.disabled = false;
    }
  };
}
async function managedBulkForm() {
  const stillCurrent = modalCheckpoint(true);
  const rows = await api('/msp/deployments');
  if (!stillCurrent()) return;
  modal(
    `<h2>Assign existing deployments</h2><p>Select up to 200 customer-owned deployments. Existing assignments are preserved.</p><form id="managed-bulk"><div class="table-wrap"><table><thead><tr><th scope="col">Deployment</th><th scope="col">Customer</th><th scope="col">Purpose</th></tr></thead><tbody>${rows.map((r, i) => `<tr><td><label class="check-row"><input type="checkbox" name="targets" value="${i}">${esc(r.name)}<span class="visually-hidden"> · ${esc(r.customerName)}</span></label></td><td>${esc(r.customerName)}</td><td>${r.updatesOnly ? 'Update only' : 'Install'}</td></tr>`).join('')}</tbody></table></div>${rows.length ? '' : '<p>No eligible customer deployments.</p>'}<div class="dialog-footer"><button type="button" id="managed-bulk-cancel">Cancel</button><button type="submit" class="primary" ${rows.length ? '' : 'disabled'}>Configure assignments</button></div></form>`,
    { wide: true },
  );
  $('#managed-bulk-cancel').onclick = closeModal;
  const form = $('#managed-bulk');
  form.onsubmit = (event) => {
    event.preventDefault();
    const selected = new FormData(/** @type {BrowserForm} */ (form))
      .getAll('targets')
      .map((i) => rows[Number(i)]);
    if (!selected.length || selected.length > 200)
      return toast('Select between 1 and 200 deployments.', true);
    perform(() => configureManagedBulk(selected));
  };
}
async function configureManagedBulk(selected) {
  const stillCurrent = modalCheckpoint(true);
  const anchor = $('#modal-body h2');
  const byCustomer = new Map();
  for (const deployment of selected) {
    if (!byCustomer.has(deployment.tenantId)) byCustomer.set(deployment.tenantId, []);
    byCustomer.get(deployment.tenantId).push(deployment);
  }
  const customers = await Promise.all(
    [...byCustomer].map(async ([id, deployments]) => {
      const base = `/tenants/${encodeURIComponent(id)}`;
      const [groupData, filterData] = await Promise.all([
        /** @type {Promise<{groups: BrowserGroup[], error?: string}>} */ (
          api(base + '/groups')
        ).catch((error) => ({ groups: [], error: error.message })),
        /** @type {Promise<{filters: BrowserApiResult<`/tenants/${string}/assignment-filters`>['filters'], error?: string}>} */ (
          api(base + '/assignment-filters')
        ).catch((error) => ({ filters: [], error: error.message })),
      ]);
      return {
        id,
        deployments,
        groups: Array.isArray(groupData) ? groupData : groupData.groups || [],
        filters: filterData.filters || [],
        warning: [groupData.error, filterData.error].filter(Boolean).join(' · '),
      };
    }),
  );
  if (!stillCurrent() || !anchor?.isConnected) return;
  modal(
    `<h2>Configure bulk assignments</h2><p>Settings apply to the selected deployments in each customer. Groups and filters are specific to that directory.</p><form id="managed-bulk-settings">${customers
      .map((customer, index) => {
        const prefix = 'bulk-' + index;
        const options = customer.groups
          .map((g) => `<option value="${esc(g.groupId)}">${esc(g.displayName)}</option>`)
          .join('');
        const required = customer.deployments.some((r) => r.updatesOnly);
        return `<fieldset><legend>${esc(customerName(customer.id))} · ${customer.deployments.length} deployments</legend>${customer.warning ? `<p class="notice">${esc(customer.warning)}</p>` : ''}<div class="field-grid"><label>Target<select name="${prefix}-target"><option value="groups">Selected groups</option><option value="allDevices">All Devices</option><option value="allUsers">All Users</option></select></label><label>Intent<select name="${prefix}-intent"><option value="required">Required</option><option value="available" ${required ? 'disabled' : ''}>Available</option><option value="uninstall" ${required ? 'disabled' : ''}>Uninstall</option></select>${required ? '<small>Update-only deployments require Required intent.</small>' : ''}</label><label>Include groups<select name="${prefix}-groups" multiple required>${options}</select></label><label>Exclude groups<select name="${prefix}-exclusions" multiple>${options}</select></label>${assignmentTimingFields({}, prefix, `<label>Deadline after availability (days)<input type="number" name="${prefix}-deadline" min="0" max="90" value="0"></label>`)}</div>${assignmentControlFields({}, prefix, false, customer.filters)}</fieldset>`;
      })
      .join(
        '',
      )}<div class="dialog-footer"><button type="button" id="bulk-selection-back">Back</button><button class="primary">Preview assignments</button></div></form>`,
    { wide: true },
  );
  $('#bulk-selection-back').onclick = () => perform(managedBulkForm);
  const form = /** @type {BrowserForm} */ ($('#managed-bulk-settings'));
  customers.forEach((_customer, index) => {
    const target = form.elements['bulk-' + index + '-target'],
      groups = form.elements['bulk-' + index + '-groups'];
    target.onchange = () => {
      groups.disabled = target.value !== 'groups';
      groups.required = !groups.disabled;
    };
  });
  form.onsubmit = (event) => {
    event.preventDefault();
    const fields = new FormData(form);
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    submit.disabled = true;
    perform(async () => {
      const plan = await api('/msp/bulk/preview', 'POST', {
        targets: customers.flatMap(({ deployments }, index) => {
          const prefix = 'bulk-' + index,
            assignment = {
              target: fields.get(prefix + '-target'),
              intent: fields.get(prefix + '-intent'),
              groupIds: fields.getAll(prefix + '-groups'),
              excludeGroupIds: fields.getAll(prefix + '-exclusions'),
              deadlineDays: Number(fields.get(prefix + '-deadline')),
              ...readAssignmentControls(form, prefix),
            };
          return deployments.map((r) => ({
            tenantId: r.tenantId,
            bindingKind: r.bindingKind,
            bindingId: r.bindingId,
            expectedDirectoryId: r.directoryId,
            assignment,
          }));
        }),
      });
      if (form.isConnected) reviewManagedBulk(plan);
    }).finally(() => (submit.disabled = false));
  };
}
function reviewManagedBulk(plan) {
  const targets = plan.targets;
  modal(
    `<h2>Review bulk assignments</h2><form id="managed-bulk-confirm"><div class="table-wrap"><table><thead><tr><th scope="col">Deployment</th><th scope="col">Assignment</th><th scope="col">Review</th></tr></thead><tbody>${targets
      .map((t) => {
        const a = t.assignment;
        return `<tr><td><label class="check-row"><input name="targets" type="checkbox" value="${esc(t.id)}" ${t.errors.length ? 'disabled' : 'checked'}>${esc(t.name || t.bindingId)} · ${esc(customerName(t.tenantId))}</label></td><td>${esc(consoleLabel(a.intent))} · ${esc({ groups: 'Selected groups', allDevices: 'All Devices', allUsers: 'All Users' }[a.target] || a.target)}<details><summary>Groups, timing and delivery</summary><pre>${esc(JSON.stringify(a, null, 2))}</pre></details></td><td class="${t.errors.length ? 'error-text' : 'muted'}">${esc(t.errors.map((text) => failureText(text, t.tenantId)).join(' · ') || (t.currentAssignments?.length || 0) + ' existing assignments preserved')}</td></tr>`;
      })
      .join(
        '',
      )}</tbody></table></div><div class="dialog-footer"><button type="button" id="managed-bulk-confirm-cancel">Cancel</button><button type="submit" class="primary" ${targets.some((t) => !t.errors.length) ? '' : 'disabled'}>Apply selected assignments</button></div></form>`,
    { wide: true },
  );
  $('#managed-bulk-confirm-cancel').onclick = closeModal;
  const operationKey = crypto.randomUUID(),
    form = /** @type {BrowserForm} */ ($('#managed-bulk-confirm'));
  form.onsubmit = (event) => {
    event.preventDefault();
    const targetIds = new FormData(form).getAll('targets'),
      submit = /** @type {HTMLButtonElement} */ (event.submitter);
    if (!targetIds.length) return toast('Select at least one ready assignment.', true);
    submit.disabled = true;
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      await api('/msp/bulk', 'POST', {
        planId: plan.id,
        revision: plan.revision,
        operationKey,
        targetIds,
      });
      const receipt = 'Bulk assignments submitted.';
      if (stillCurrent() && form.isConnected) await managedBulkHistory(receipt);
      else toast(receipt, false, true);
    }).finally(() => (submit.disabled = false));
  };
}
async function managedBulkHistory(receipt = '') {
  const stillCurrent = modalCheckpoint(true);
  const rows = await api('/msp/bulk');
  if (!stillCurrent()) {
    if (receipt) toast(receipt, false, true);
    return;
  }
  modal(
    `<h2>Bulk assignment results</h2>${
      rows
        .map((operation, row) => {
          const failed = operation.targets.filter((target) => managedRetryable(target.status));
          return `<details open><summary><strong>${esc(date(operation.createdAt))}</strong> · ${esc(consoleLabel(operation.status))} · ${consoleCount(operation.targets.length, 'target')}</summary><div class="table-wrap"><table><thead><tr><th scope="col">Customer</th><th scope="col">Deployment</th><th scope="col">Status</th><th scope="col">Result</th></tr></thead><tbody>${operation.targets.map((t) => `<tr><td>${esc(customerName(t.tenantId))}</td><td>${esc(t.name || t.bindingId)}</td><td>${badge(t.status)}</td><td>${t.error ? failureMarkup(t.error, { customerId: t.tenantId }) : '—'}</td></tr>`).join('')}</tbody></table></div>${failed.length ? `<div class="operations-filter"><label>Failed or blocked target<select id="bulk-retry-target-${row}"><option value="">Select a target</option>${failed.map((t, i) => `<option value="${i}">${esc(customerName(t.tenantId))} · ${esc(t.name || t.bindingId)}</option>`).join('')}</select></label><button type="button" id="bulk-retry-one-${row}" disabled>Preview retry</button><button type="button" id="bulk-retry-all-${row}">Retry all failed targets</button></div>` : ''}</details>`;
        })
        .join('') ||
      empty('No bulk assignments', 'Start a reviewed assignment from Application sets.')
    }`,
  );
  rows.forEach((operation, row) => {
    const failed = operation.targets.filter((target) => managedRetryable(target.status));
    if (!failed.length) return;
    const path = `/msp/bulk/${encodeURIComponent(operation.id)}`,
      select = /** @type {HTMLSelectElement} */ ($('#bulk-retry-target-' + row)),
      retryOne = /** @type {HTMLButtonElement} */ ($('#bulk-retry-one-' + row));
    select.onchange = () => {
      retryOne.disabled = select.value === '';
    };
    retryOne.onclick = () =>
      perform(async () => {
        const target = select.value === '' ? null : failed[Number(select.value)];
        if (!target) return;
        await reviewManagedBulkTarget(
          `${path}/targets/${encodeURIComponent(target.id)}`,
          select,
          customerName(target.tenantId),
          target.name || target.bindingId,
        );
      });
    $('#bulk-retry-all-' + row).onclick = () =>
      perform(() => reviewManagedRetryAll(path, managedBulkHistory, operation.targets));
  });
}
async function reviewManagedBulkTarget(path, anchor, customer, application) {
  const pending = modalCheckpoint(true);
  const plan =
    await /** @type {Promise<BrowserApiResult<`/msp/bulk/${string}/targets/${string}/retry-preview`>>} */ (
      api(path + '/retry-preview', 'POST', {})
    );
  if (!pending() || !anchor.isConnected) return;
  modal(
    `<h2>Resume this assignment</h2><p>${esc(customer)} · ${esc(application)}</p><p>Only this incomplete target will run. Existing matching assignments are reconciled using the original schedule.</p><button id="bulk-resume" type="button" class="primary">Resume selected target</button>`,
  );
  const resume = /** @type {HTMLButtonElement} */ ($('#bulk-resume'));
  resume.onclick = () =>
    perform(async () => {
      resume.disabled = true;
      try {
        await api(path + '/resume', 'POST', { planId: plan.id, revision: plan.revision });
        const receipt = 'Assignment retry submitted.';
        if (resume.isConnected && $('#modal').open) await managedBulkHistory(receipt);
        else toast(receipt, false, true);
      } finally {
        resume.disabled = false;
      }
    });
}
async function handleManagedMsp(action, id) {
  if (action === 'managed-bindings') {
    await managedBindingChooser(id);
    return true;
  }
  if (action === 'managed-campaign') {
    await managedCampaignDetail(id);
    return true;
  }
  if (action === 'managed-bulk') {
    await managedBulkForm();
    return true;
  }
  if (action === 'managed-bulk-history') {
    await managedBulkHistory();
    return true;
  }
  return false;
}
