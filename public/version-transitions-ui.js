let transitionDashboard = /** @type {BrowserTransitionDashboard} */ (null),
  transitionScope = '',
  transitionDirectory = '',
  transitionLoading = false,
  transitionCheckedAt = '';
function versionTransitionsView() {
  const data =
      transitionScope === tenantId && transitionDirectory === state.tenant.directoryId
        ? transitionDashboard
        : null,
    write = currentUser.role !== 'viewer' && tenantId !== 'local' && !!state.recipe.length;
  return (
    title(
      'Application lifecycle',
      'Version transitions',
      'Move assignments and dependencies to another published version of an application.',
      (typeof adminChecked === 'function'
        ? adminChecked(
            data ? transitionCheckedAt : '',
            '<button id="transition-refresh" type="button" class="link-button">Refresh</button>',
          )
        : '<button id="transition-refresh" type="button">Refresh</button>') +
        (write ? '<button id="transition-new" class="primary">Plan transition</button>' : ''),
    ) +
    `<section class="panel transition-dashboard"><div class="panel-title"><div class="panel-title-copy"><h2>Transitions</h2><p>Preview reads Intune and saves a plan. Starting it changes assignments and dependencies. Old applications remain available for retention review.</p></div></div><div id="transition-dashboard-status" role="status">${data ? '' : 'Loading transitions…'}</div>${
      !data
        ? ''
        : !data.transitions.length
          ? empty(
              'No transitions planned',
              write
                ? 'Choose Plan transition to review a move between published versions.'
                : tenantId === 'local'
                  ? 'Choose an Intune customer to plan a transition.'
                  : state.recipe.length
                    ? 'An operator can plan a move between published versions.'
                    : 'Add an application and publish two versions to plan a transition.',
            )
          : `<table><thead><tr><th>Profile / purpose</th><th>Versions</th><th>Status</th><th>Progress</th><th class="transition-row-action">Actions</th></tr></thead><tbody>${(
              data?.transitions || []
            )
              .slice()
              .reverse()
              .map(
                (p) =>
                  `<tr><td>${esc(state.recipe.find((r) => r.id === p.recipeId)?.name || p.recipeId)}<small>${esc(consoleLabel(p.purpose))}</small></td><td>${esc(p.sourceVersion)} → ${esc(p.targetVersion)}</td><td>${badge(p.status)}${p.error ? `<small class="error-text">${esc(failureText(p.error))}</small>` : ''}</td><td>${p.status === 'completed' ? 'Done' : `${consoleNumber(p.steps.filter((s) => s.status === 'completed').length)} / ${consoleCount(p.steps.length, 'step', 'steps')}`}</td><td class="transition-row-action"><button data-transition-detail="${esc(p.id)}">Review</button></td></tr>`,
              )
              .join('')}</tbody></table>`
    }</section><section class="panel"><div class="panel-title"><div class="panel-title-copy"><h2>Automatic policies</h2><p>Move assignments and dependencies when a newer version is published.</p></div>${write ? '<div class="actions"><button id="transition-policy">Configure automation</button></div>' : ''}</div>${(data?.policies || []).map((p) => `<p>${esc(state.recipe.find((r) => r.id === p.recipeId)?.name || p.recipeId)} · ${esc(consoleLabel(p.purpose))} · ${p.enabled ? 'Enabled' : 'Disabled'}${p.error ? `<small>${esc(failureText(p.error))}</small>` : ''}</p>`).join('') || (data ? '<p>No automatic policies configured.</p>' : '')}</section>`
  );
}
async function loadVersionTransitions() {
  if (transitionLoading || state.tenant?.id !== tenantId) return;
  const scope = tenantId,
    directory = state.tenant.directoryId;
  const current = () =>
    scope === tenantId && scope === state.tenant?.id && directory === state.tenant.directoryId;
  transitionLoading = true;
  const message = $('#transition-dashboard-status');
  if (message) {
    message.setAttribute('role', 'status');
    message.textContent = 'Reading transitions…';
  }
  try {
    const data = await scoped('/version-transitions');
    if (current()) {
      transitionDashboard = data;
      transitionScope = scope;
      transitionDirectory = directory;
      transitionCheckedAt = new Date().toISOString();
      if (page === 'transitions') render();
    }
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (current() && page === 'transitions') {
      const status = $('#transition-dashboard-status');
      if (status) {
        status.textContent =
          'Unable to load transitions. ' + error.message + ' Use Refresh to try again.';
        status.setAttribute('role', 'alert');
        const retry = $('#transition-refresh');
        if (retry) retry.hidden = false;
      }
    }
  } finally {
    transitionLoading = false;
    if (!current() && state.tenant?.id === tenantId && page === 'transitions')
      perform(loadVersionTransitions);
  }
}
function bindVersionTransitions() {
  if (page !== 'transitions') return;
  $('#transition-refresh')?.addEventListener('click', () => perform(loadVersionTransitions));
  $('#transition-new')?.addEventListener('click', () => perform(() => transitionPlanForm()));
  $('#transition-policy')?.addEventListener('click', () => perform(() => transitionPolicyForm()));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-transition-detail]')
  ).forEach((b) => (b.onclick = () => perform(() => transitionDetail(b.dataset.transitionDetail))));
  if (
    !transitionDashboard ||
    transitionScope !== tenantId ||
    transitionDirectory !== state.tenant.directoryId
  )
    perform(loadVersionTransitions);
}
function transitionRingEditor() {
  return `<section class="transition-plan-rings" data-modal-edit><h3>Transition rings</h3><p>Delays and approvals control movement. Existing assignment intent, filters, exclusions, notifications and deadlines are preserved. Pilot groups must match source targeting; an All Devices source can be narrowed to pilot groups. Final progression moves any remaining source targets.</p><div id="transition-ring-editor"></div><button type="button" id="transition-ring-add">Add ring</button><button type="button" id="transition-ring-remove">Remove last ring</button></section>`;
}
function bindTransitionRingEditor(initial) {
  let values = [];
  const collect = () =>
    values.map((_, i) => ({
      name: /** @type {HTMLInputElement} */ ($('#tr-name-' + i)).value,
      delayHours: Number(/** @type {HTMLInputElement} */ ($('#tr-delay-' + i)).value),
      requireApproval: /** @type {HTMLInputElement} */ ($('#tr-approval-' + i)).checked,
      target: /** @type {HTMLInputElement} */ ($('#tr-target-' + i)).value,
      groupIds:
        /** @type {HTMLInputElement} */ ($('#tr-target-' + i)).value === 'allDevices'
          ? []
          : [...document.querySelectorAll('input[name="tr-groups-' + i + '"]:checked')].map(
              (x) => /** @type {HTMLInputElement} */ (x).value,
            ),
      excludeGroupIds: [
        ...document.querySelectorAll('input[name="tr-exclusions-' + i + '"]:checked'),
      ].map((input) => /** @type {HTMLInputElement} */ (input).value),
      intent: 'required',
      deadlineDays: 0,
    }));
  const draw = () => {
    const finalStage = values.at(-1).target === 'allDevices';
    $('#transition-ring-add').disabled = values.length >= 10;
    $('#transition-ring-add').textContent = finalStage
      ? 'Add pilot before final stage'
      : 'Add ring';
    $('#transition-ring-remove').disabled = values.length === 1;
    $('#transition-ring-remove').textContent =
      finalStage && values.length > 1 ? 'Remove last pilot' : 'Remove last ring';
    $('#transition-ring-editor').innerHTML = values
      .map(
        (r, i) =>
          `<section class="panel"><p class="eyebrow">RING ${i + 1}</p><div class="field-grid"><label>Name<input id="tr-name-${i}" value="${esc(r.name)}" required maxlength="80"></label><label>Delay after previous ring (hours)<input id="tr-delay-${i}" type="number" min="0" max="2160" value="${r.delayHours}"></label><label>Stage<select id="tr-target-${i}"><option value="groups">Selected source groups / pilot groups</option><option value="allDevices" ${i < values.length - 1 ? 'disabled' : ''} ${r.target === 'allDevices' ? 'selected' : ''}>Final stage (remaining source targets)</option></select></label><label><input id="tr-approval-${i}" type="checkbox" ${r.requireApproval ? 'checked' : ''}>Require approval</label></div>${groupPickerMarkup('tr-groups-' + i, 'Stage groups', r.groupIds || [], r.target === 'allDevices')}<details><summary>Source exclusions</summary><p>Include only exclusions already present in the source assignments.</p>${groupPickerMarkup('tr-exclusions-' + i, 'Excluded groups', r.excludeGroupIds || [])}</details></section>`,
      )
      .join('');
    bindGroupPickers($('#transition-ring-editor'));
    values.forEach(
      (_, i) =>
        ($('#tr-target-' + i).onchange = () => {
          values = collect();
          draw();
        }),
    );
  };
  $('#transition-ring-add').onclick = () => {
    values = collect();
    if (values.length < 10) {
      const beforeFinal = values.at(-1).target === 'allDevices';
      const index = beforeFinal ? values.length - 1 : values.length;
      values.splice(index, 0, {
        name: beforeFinal ? 'Pilot ' + (index + 1) : 'Next stage',
        delayHours: index ? 24 : 0,
        requireApproval: true,
        target: 'groups',
        groupIds: [],
        excludeGroupIds: [],
        intent: 'required',
        deadlineDays: 0,
      });
      markModalEdited();
      draw();
    }
  };
  $('#transition-ring-remove').onclick = () => {
    values = collect();
    if (values.length > 1) {
      const index = values.at(-1).target === 'allDevices' ? values.length - 2 : values.length - 1;
      values.splice(index, 1);
      markModalEdited();
      draw();
    }
  };
  const reset = (rings) => {
    values = structuredClone(
      rings?.length
        ? rings
        : [
            {
              name: 'Final',
              delayHours: 0,
              requireApproval: true,
              target: 'allDevices',
              groupIds: [],
              excludeGroupIds: [],
              intent: 'required',
              deadlineDays: 0,
            },
          ],
    );
    draw();
  };
  reset(initial);
  return { collect, reset };
}
function transitionCandidateOptions(publications, sourceVersion = undefined) {
  const counts = new Map();
  const key = (p) => JSON.stringify([p.recipeId, p.purpose, p.version]);
  for (const p of publications) counts.set(key(p), (counts.get(key(p)) || 0) + 1);
  return publications
    .map(
      (publication) =>
        `<option value="${esc(publication.id)}">${esc(recipeName(publication.recipeId))} · ${esc(publication.version)} · ${publication.purpose === 'update' ? 'Update only' : 'Install'}${sourceVersion && compareAppVersions(publication.version, sourceVersion) < 0 ? ' · Rollback' : ''}${counts.get(key(publication)) > 1 ? ' · ' + esc(publication.appId || publication.id) : ''}</option>`,
    )
    .join('');
}
async function transitionPlanForm() {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    base = `/tenants/${encodeURIComponent(scope)}/version-transitions`;
  modal(
    `<h2>Plan a version transition</h2><p>Choose the version holding the assignments, then the version that should receive them.</p><section id="transition-candidates"><div class="field-grid"><label>Deployment profile<select id="transition-profile"><option value="">All profiles</option>${state.recipe.map((recipe) => `<option value="${esc(recipe.id)}">${esc(profileLabel(recipe))}</option>`).join('')}</select></label><label>Purpose<select id="transition-purpose"><option value="install">Install</option><option value="update">Update only</option></select></label><label>Source version<select id="transition-source" data-modal-edit></select></label><label>Target version<select id="transition-target" data-modal-edit></select></label></div><p id="transition-candidates-status" role="status"></p><button type="button" class="link-button" id="transition-candidates-retry" hidden>Retry loading versions</button></section>${transitionRingEditor()}<div class="dialog-footer"><button type="button" id="transition-plan-cancel">Cancel</button><button type="button" id="transition-preview" class="primary" disabled>Read Intune and save preview</button></div>`,
    { wide: true },
  );
  $('#transition-plan-cancel').onclick = closeModal;
  const rings = bindTransitionRingEditor(state.ringTemplate);
  const root = $('#transition-candidates'),
    profile = /** @type {HTMLSelectElement} */ ($('#transition-profile')),
    purpose = /** @type {HTMLSelectElement} */ ($('#transition-purpose')),
    source = $('#transition-source'),
    target = $('#transition-target'),
    status = $('#transition-candidates-status'),
    preview = $('#transition-preview'),
    ringSection = /** @type {HTMLElement} */ (
      $('#transition-ring-editor').closest('section.transition-plan-rings')
    ),
    current = () =>
      root.isConnected &&
      $('#modal').open &&
      scope === tenantId &&
      directory === state.tenant.directoryId;
  let generation = 0,
    sources = [],
    saving = false;
  const retry = $('#transition-candidates-retry');
  async function loadCandidates(includeSource) {
    const read = ++generation;
    const active = () => current() && read === generation;
    const query = new URLSearchParams({ purpose: purpose.value });
    if (profile.value) query.set('recipeId', profile.value);
    target.innerHTML = '';
    preview.disabled = true;
    retry.hidden = true;
    status.textContent = 'Loading eligible publications…';
    try {
      if (includeSource) {
        source.innerHTML = '';
        const { publications } =
          await /** @type {Promise<{publications: {id: string, recipeId: string, version: string, purpose: string}[]}>} */ (
            api(base + '/candidates?' + query)
          );
        if (!active()) return;
        sources = publications;
        source.innerHTML =
          (sources.length > 1
            ? '<option value="">Choose the version holding assignments</option>'
            : '') + transitionCandidateOptions(sources);
      }
      if (!source.value) {
        status.textContent = sources.length
          ? 'Select a source to see its eligible targets.'
          : 'No published version is available for this profile and purpose.';
        return;
      }
      query.set('sourcePublicationId', source.value);
      const { publications } =
        await /** @type {Promise<{publications: {id: string, recipeId: string, version: string, purpose: string}[]}>} */ (
          api(base + '/candidates?' + query)
        );
      if (!active()) return;
      const sourceVersion = sources.find((row) => row.id === source.value)?.version;
      const ordered = [...publications].sort((a, b) => compareAppVersions(b.version, a.version));
      const newest = ordered[0];
      const uniqueUpgrade =
        newest &&
        compareAppVersions(newest.version, sourceVersion) > 0 &&
        (!ordered[1] || compareAppVersions(newest.version, ordered[1].version) !== 0);
      target.innerHTML =
        '<option value="">Choose a target version</option>' +
        transitionCandidateOptions(ordered, sourceVersion);
      if (uniqueUpgrade) target.value = newest.id;
      const chooseTarget = () => {
        const selected = ordered.find((row) => row.id === target.value);
        status.textContent = !ordered.length
          ? 'Publish another version of this profile and purpose to plan a transition.'
          : selected && compareAppVersions(selected.version, sourceVersion) < 0
            ? 'This rollback will move targeting to an older version.'
            : selected
              ? ''
              : 'Select a target version to preview the move.';
        preview.disabled = !selected || saving;
      };
      target.onchange = chooseTarget;
      chooseTarget();
    } catch (error) {
      if (active()) {
        status.textContent =
          'Could not load eligible versions. ' + /** @type {Error} */ (error).message;
        retry.hidden = false;
        retry.onclick = () => loadCandidates(includeSource);
      }
    }
  }
  profile.onchange = purpose.onchange = () => loadCandidates(true);
  source.onchange = () => loadCandidates(false);
  preview.onclick = () =>
    perform(async () => {
      if (!current() || preview.disabled || saving || !source.value || !target.value) return;
      saving = true;
      preview.disabled = true;
      root.inert = true;
      ringSection.inert = true;
      status.textContent = 'Reading Intune and preparing the preview…';
      try {
        const plan = /** @type {BrowserTransitionPlan} */ (
          await api(base + '/preview', 'POST', {
            sourcePublicationId: source.value,
            targetPublicationId: target.value,
            rings: rings.collect(),
          })
        );
        if (scope !== tenantId || directory !== state.tenant.directoryId) return;
        rememberTransition(plan);
        if (current()) showTransitionPlan(plan);
      } catch (error) {
        if (current()) status.textContent = /** @type {Error} */ (error).message;
      } finally {
        if (current()) {
          saving = false;
          root.inert = false;
          ringSection.inert = false;
          preview.disabled = !target.value;
        }
      }
    });
  await loadCandidates(true);
}
function rememberTransition(plan) {
  if (
    transitionScope !== tenantId ||
    transitionDirectory !== state.tenant.directoryId ||
    !transitionDashboard
  )
    return;
  const rows = transitionDashboard.transitions;
  const index = rows.findIndex((row) => row.id === plan.id);
  if (index < 0) rows.push(plan);
  else rows[index] = plan;
  if (page === 'transitions') render();
}
async function readTransitionDialog(heading, message, read, show) {
  const scope = tenantId,
    directory = state.tenant.directoryId;
  modal(
    `<section id="transition-loading"><h2>${esc(heading)}</h2><p role="status">${esc(message)}</p><button type="button" class="link-button" hidden>Retry</button></section>`,
    { wide: true },
  );
  const loading = $('#transition-loading'),
    status = loading.querySelector('[role=status]'),
    retry = loading.querySelector('button');
  const current = () =>
    loading.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    directory === state.tenant.directoryId;
  const load = async () => {
    retry.hidden = true;
    status.textContent = message;
    try {
      const result = await read();
      if (current()) show(result);
    } catch (error) {
      if (!current()) return;
      status.textContent = /** @type {Error} */ (error).message;
      retry.hidden = false;
    }
  };
  retry.onclick = load;
  await load();
}
function transitionDetail(id) {
  return readTransitionDialog(
    'Version transition',
    'Reading transition status…',
    () => scoped('/version-transitions/' + encodeURIComponent(id)),
    (plan) => {
      rememberTransition(plan);
      showTransitionPlan(plan);
    },
  );
}
function showTransitionPlan(p) {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    id = p.id;
  const write = currentUser.role !== 'viewer',
    finished = ['completed', 'cancelled'].includes(p.status);
  modal(
    `<h2>${esc(p.sourceVersion)} → ${esc(p.targetVersion)}</h2><p class="muted">${esc(state.tenant.name)} · ${esc(recipeName(p.recipeId))} · ${p.purpose === 'update' ? 'Update only' : 'Install'}</p><p>${esc(consoleLabel(p.status))} · ${consoleNumber(p.steps.filter((s) => s.status === 'completed').length)}/${consoleCount(p.steps.length, 'completed step')}</p>${p.error ? failureMarkup(p.error) : ''}${(p.warnings || []).map((w) => `<p class="notice">${esc(w)}</p>`).join('')}<h3>Rings</h3>${p.rings.map((r, i) => `<p><strong>${esc(r.name)}</strong> · ${esc(consoleLabel(r.status))} · delay ${consoleCount(r.delayHours, 'hour')} · ${r.requireApproval ? (r.approvedAt ? 'approved' : 'approval required') : 'automatic'} ${write && !finished && r.requireApproval && !r.approvedAt && (i === 0 || p.rings[i - 1].status === 'assigned') ? `<button data-transition-approve="${i}">Approve ring</button>` : ''}</p>`).join('')}<h3>Planned operations</h3><table><thead><tr><th>Operation</th><th>App</th><th>Ring</th><th>Outcome</th></tr></thead><tbody>${p.steps.map((s) => `<tr><td>${esc(consoleLabel(s.kind))}</td><td>${s.appId === p.sourceAppId ? 'Source · ' + esc(p.sourceVersion) : s.appId === p.targetAppId ? 'Target · ' + esc(p.targetVersion) : esc(s.appId)}</td><td>${s.phase < 0 ? 'Preparation' : esc(p.rings[s.phase]?.name || 'Final')}</td><td>${esc(consoleLabel(s.status))}</td></tr>`).join('')}</tbody></table><details><summary>Application IDs, configuration and assignments</summary><p>Source ${esc(p.sourceAppId)}<br>Target ${esc(p.targetAppId)}</p><pre>${esc(JSON.stringify({ configuration: p.configurationSnapshot, assignments: p.assignmentSnapshots, steps: p.steps }, null, 2))}</pre></details><p>Cancel stops future work and retains completed changes. Restore a retained version through Application recovery if needed. Retirement is a separate operation.</p><div class="dialog-footer"><button id="transition-detail-refresh">Reload status</button>${write && !finished ? `${p.status === 'planned' ? '<button data-transition-action="start" class="primary">Start transition</button>' : p.status === 'active' ? '<button data-transition-action="pause">Pause</button>' : '<button data-transition-action="resume" class="primary">Resume and reconcile</button>'}<button data-transition-action="cancel">Cancel future steps</button>` : ''}</div>`,
    { wide: true },
  );
  const refresh = $('#transition-detail-refresh');
  const current = () =>
    scope === tenantId &&
    directory === state.tenant.directoryId &&
    refresh.isConnected &&
    $('#modal').open;
  let saving = false;
  const act = async (action, index) => {
    if (!current() || saving) return;
    saving = true;
    const controls = document.querySelectorAll(
      '[data-transition-action], [data-transition-approve]',
    );
    controls.forEach((button) => {
      /** @type {HTMLButtonElement} */ (button).disabled = true;
    });
    refresh.disabled = true;
    try {
      const updated = await scoped(
        '/version-transitions/' + encodeURIComponent(id) + '/' + action,
        'POST',
        { index },
      );
      if (scope !== tenantId || directory !== state.tenant.directoryId) return;
      rememberTransition(updated);
      if (current()) showTransitionPlan(updated);
    } catch (error) {
      if (current()) {
        toast(/** @type {Error} */ (error).message + ' Reload status before trying again.', true);
        refresh.disabled = false;
        refresh.focus();
      }
    }
  };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-transition-action]')
  ).forEach((b) => (b.onclick = () => perform(() => act(b.dataset.transitionAction))));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-transition-approve]')
  ).forEach(
    (b) => (b.onclick = () => perform(() => act('approve', Number(b.dataset.transitionApprove)))),
  );
  refresh.onclick = () => perform(() => transitionDetail(id));
}
function transitionPolicyForm(recipeId = '', purpose = 'install') {
  return readTransitionDialog(
    'Automatic version transitions',
    'Reading saved transition policies…',
    () => scoped('/version-transitions'),
    (data) => showTransitionPolicy(data.policies, recipeId, purpose),
  );
}
function showTransitionPolicy(policies, recipeId, purpose) {
  const scope = tenantId,
    directory = state.tenant.directoryId;
  modal(
    `<section id="transition-policy-form"><h2>Automatic version transitions</h2><p>Move assignments and dependencies from the newest older version with confirmed assignments when a new version is published. Review the rings and their approvals before enabling automation.</p><div class="field-grid transition-policy-fields" data-modal-edit><label>Deployment profile<select id="transition-policy-profile">${state.recipe.map((r) => `<option value="${esc(r.id)}">${esc(r.name)} · ${esc(r.profileName || 'Default')}</option>`).join('')}</select></label><label>Purpose<select id="transition-policy-purpose"><option value="install">Install</option><option value="update">Update only</option></select></label><label class="check-row"><input type="checkbox" id="transition-policy-enabled" data-modal-edit> Enable automatic transitions</label></div>${transitionRingEditor()}<div class="dialog-footer"><button type="button" id="transition-policy-cancel">Cancel</button><button type="button" id="transition-policy-save" class="primary">Save policy</button></div></section>`,
    { wide: true },
  );
  $('#transition-policy-cancel').onclick = closeModal;
  const rings = bindTransitionRingEditor(state.ringTemplate);
  const profile = $('#transition-policy-profile'),
    line = $('#transition-policy-purpose'),
    save = $('#transition-policy-save');
  if (recipeId) profile.value = recipeId;
  line.value = purpose === 'update' ? 'update' : 'install';
  const fill = () => {
    const policy = policies.find((p) => p.recipeId === profile.value && p.purpose === line.value);
    save.disabled = !profile.value;
    $('#transition-policy-enabled').checked = !!policy?.enabled;
    rings.reset(policy?.rings || state.ringTemplate);
  };
  profile.onchange = line.onchange = fill;
  fill();
  let saving = false;
  save.onclick = () =>
    perform(async () => {
      if (saving || !profile.value || scope !== tenantId || directory !== state.tenant.directoryId)
        return;
      const body = {
        recipeId: profile.value,
        purpose: line.value,
        enabled: $('#transition-policy-enabled').checked,
        rings: rings.collect(),
      };
      saving = true;
      save.disabled = true;
      save.textContent = 'Saving…';
      const fields = $('#transition-policy-form');
      fields.inert = true;
      try {
        const saved = await scoped('/version-transitions/policy', 'PUT', body);
        if (scope !== tenantId || directory !== state.tenant.directoryId) return;
        if (transitionScope === scope && transitionDirectory === directory && transitionDashboard) {
          transitionDashboard.policies = [
            ...transitionDashboard.policies.filter(
              (p) => p.recipeId !== saved.recipeId || p.purpose !== saved.purpose,
            ),
            saved,
          ];
          if (page === 'transitions') render();
        }
        if (save.isConnected && $('#modal').open) closeModal();
        toast('Version transition policy saved.');
      } finally {
        saving = false;
        fields.inert = false;
        if (save.isConnected) {
          save.disabled = false;
          save.textContent = 'Save policy';
        }
      }
    });
}
