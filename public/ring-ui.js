function defaultRing(name = 'Pilot') {
  return {
    name,
    delayHours: 0,
    requireApproval: true,
    target: 'groups',
    groupIds: [],
    excludeGroupIds: [],
    intent: 'required',
    deadlineDays: 1,
  };
}
function defaultRequiredRings() {
  return [
    { ...defaultRing(), requireApproval: false },
    {
      ...defaultRing('Everyone else'),
      target: '',
      delayHours: 48,
      requireApproval: false,
      deadlineDays: 3,
    },
  ];
}
const broadRingTarget = (target) => target === 'allDevices';
const ringDelayUnit = (hours) => (hours % 24 === 0 ? 'days' : 'hours');
function ringDelayText(hours) {
  if (!hours) return 'No delay';
  const days = hours / 24;
  if (Number.isInteger(days)) return days + (days === 1 ? ' day' : ' days');
  return hours + (hours === 1 ? ' hour' : ' hours');
}
function ringDelayLabel(index) {
  return index === 0 ? 'Delay after rollout starts' : 'Delay after previous assignment';
}
function ringRequest(form, count) {
  const data = new FormData(form);
  return Array.from({ length: count }, (_, i) => {
    const target = String(data.get(`target-${i}`) || ''),
      intent = broadRingTarget(target) ? 'required' : String(data.get(`intent-${i}`)),
      delay = Number(data.get(`delay-${i}`));
    return {
      ...readAssignmentControls(form, 'ring-control-' + i),
      name: String(data.get(`name-${i}`) || '').trim(),
      delayHours: data.get(`delay-unit-${i}`) === 'days' ? delay * 24 : delay,
      requireApproval: data.has(`approval-${i}`),
      target,
      groupIds: target === 'groups' ? data.getAll(`groups-${i}`).map(String) : [],
      excludeGroupIds: data.getAll(`exclusions-${i}`).map(String),
      intent,
      deadlineDays: intent === 'required' ? Number(data.get(`deadline-${i}`)) : 0,
    };
  });
}
function ringValidation(values) {
  const included = new Map();
  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    if (!r.name) return { index: i, message: 'Give this stage a name.' };
    if (!['groups', 'allDevices'].includes(r.target))
      return { index: i, message: 'Choose an assignment target for this stage.' };
    if (r.target === 'groups' && !r.groupIds.length)
      return { index: i, message: 'Select at least one included group for this stage.' };
    if (broadRingTarget(r.target) && i !== values.length - 1)
      return {
        index: i,
        message: 'All managed devices can only be used in the final stage.',
      };
    for (const id of r.groupIds) {
      if (included.has(id))
        return {
          index: i,
          message: `This group is already included in ${values[included.get(id)].name}. Use a group only once across stages.`,
        };
      included.set(id, i);
    }
  }
  for (let i = 0; i < values.length; i++)
    if (values[i].excludeGroupIds.some((id) => included.has(id)))
      return {
        index: i,
        message:
          'An excluded group cannot be included in any stage. Exclusions apply across the entire app.',
      };
  return null;
}
function ringReviewMarkup(values, groups) {
  const groupName = (id) => groups.find((g) => g.groupId === id)?.displayName || id;
  return `<ol class="ring-review-list">${values.map((r, i) => `<li><h3>${i + 1}. ${esc(r.name)}</h3><dl><dt>Target</dt><dd>${r.target === 'allDevices' ? 'All managed devices' : r.groupIds.map((id) => esc(groupName(id))).join(', ') || 'No included groups'}</dd><dt>Action</dt><dd>${r.intent === 'available' ? 'Available in Company Portal' : 'Required installation'}</dd><dt>Earliest start</dt><dd>${esc(ringDelayText(r.delayHours))} ${i === 0 ? 'after the rollout is created' : 'after the previous stage is assigned'}</dd><dt>Approval</dt><dd>${r.requireApproval ? 'Operator approval required' : 'Automatic when eligible'}</dd>${r.excludeGroupIds.length ? `<dt>Excluded</dt><dd>${r.excludeGroupIds.map((id) => esc(groupName(id))).join(', ')} — applies across the app</dd>` : ''}${r.intent === 'required' ? `<dt>Deadline</dt><dd>${r.deadlineDays ? esc(r.deadlineDays) + (r.availabilityDays ? ' days after availability' : ' days after assignment') : 'Intune default'}</dd>` : ''}${assignmentTimingSummary(r) ? `<dt>Timing</dt><dd>${esc(assignmentTimingSummary(r))}</dd>` : ''}<dt>Delivery</dt><dd>${esc({ showAll: 'All notifications', showReboot: 'Restart notifications', hideAll: 'Notifications hidden' }[r.notifications] || 'All notifications')} · ${r.deliveryOptimizationPriority === 'foreground' ? 'Foreground download' : 'Background / Intune default'}</dd>${r.filter ? `<dt>Device filter</dt><dd>${esc(assignmentFilters.find((f) => f.id === r.filter.id)?.name || r.filter.id)} · ${r.filter.mode === 'exclude' ? 'exclude matching devices' : 'include matching devices'}</dd>` : ''}</dl></li>`).join('')}</ol>`;
}
function ringStageIdentity(r, i, count) {
  return `<div class="field-grid"><label>Stage name<input name="name-${i}" value="${esc(r.name)}" maxlength="80" required></label><label>Assignment target<select name="target-${i}"><option value="">Choose a target</option><option value="groups" ${r.target === 'groups' ? 'selected' : ''}>Selected groups</option><option value="allDevices" ${r.target === 'allDevices' ? 'selected' : ''} ${i < count - 1 ? 'disabled' : ''}>All managed devices</option></select><small>${i < count - 1 ? 'Broad device targeting is available in the final stage.' : 'Broad targeting remains subject to app requirements and exclusions.'}</small></label></div>`;
}
function ringStageTiming(r, i, position = i) {
  const unit = ringDelayUnit(r.delayHours);
  return `<div class="field-grid ring-timing"><label><span data-ring-delay-label>${ringDelayLabel(position)}</span><input name="delay-${i}" type="number" min="0" max="${unit === 'days' ? 90 : 2160}" step="any" value="${esc(unit === 'days' ? r.delayHours / 24 : r.delayHours)}" required></label><label>Unit<select name="delay-unit-${i}"><option value="days" ${unit === 'days' ? 'selected' : ''}>Days</option><option value="hours" ${unit === 'hours' ? 'selected' : ''}>Hours</option></select></label><label class="ring-approval"><input type="checkbox" name="approval-${i}" ${r.requireApproval ? 'checked' : ''}>Require operator approval<small>Both the delay and approval must be satisfied before this stage starts.</small></label></div>`;
}
function ringStageMarkup(r, i, count, updatesOnly) {
  return `<section class="ring-stage" id="ring-stage-${i}" role="tabpanel" aria-labelledby="ring-tab-${i}" data-stage="${i}" ${i ? 'hidden' : ''}>${ringStageIdentity(r, i, count)}<div data-ring-included>${groupPickerMarkup('groups-' + i, 'Included groups', r.groupIds, r.target !== 'groups')}</div>${ringStageTiming(r, i)}<details><summary>Exclusions <span data-ring-exclusion-count></span></summary><p class="muted">Excluded groups are excluded across the entire Intune app, including other stages.</p>${groupPickerMarkup('exclusions-' + i, 'Excluded groups', r.excludeGroupIds)}</details><details><summary>Installation &amp; delivery settings</summary><div class="field-grid"><label>Deployment action<select name="intent-${i}"><option value="required">Required installation</option><option value="available" ${r.intent === 'available' ? 'selected' : ''} ${updatesOnly ? 'disabled' : ''}>Available in Company Portal</option></select>${updatesOnly ? '<small>This update-only publication requires installation assignments.</small>' : ''}</label>${assignmentTimingFields(r, 'ring-control-' + i, `<label data-ring-deadline>Deadline after availability (days)<input name="deadline-${i}" type="number" min="0" max="90" value="${r.deadlineDays}" required><small>0 uses Intune’s default timing.</small></label>`)}</div>${assignmentControlFields(r, 'ring-control-' + i)}</details></section>`;
}
async function showRingForm(publicationId, profileId, returnToPolicy = undefined) {
  const scope = tenantId,
    directoryId = state.tenant.directoryId,
    pub = publicationId ? state.publication.find((p) => p.id === publicationId) : null,
    recipeId = profileId || pub?.recipeId;
  if (publicationId && !pub)
    throw Error('This publication is no longer available. Refresh the page.');
  const request = (path, method = 'GET', data) => api(`/tenants/${scope}${path}`, method, data),
    sameScope = () => scope === tenantId && directoryId === state.tenant.directoryId;
  modal(
    '<section id="ring-loading"><h2 tabindex="-1">Update rings</h2><p role="status">Loading groups and stage settings…</p></section>',
    { wide: true, onDismiss: returnToPolicy && (() => returnToPolicy(false)) },
  );
  const loading = $('#ring-loading');
  /** @type {HTMLElement} */ (loading.querySelector('h2')).focus();
  try {
    const [directory] = await Promise.all([
      scope === 'local'
        ? Promise.resolve(null)
        : /** @type {Promise<BrowserApiResult<`/tenants/${string}/groups`>>} */ (
            request('/groups')
          ),
      loadAssignmentFilters(),
    ]);
    if (!loading.isConnected || !$('#modal').open || !sameScope()) return;
    if (directory) {
      state.group = directory.groups;
      state.groupSync = directory.sync;
    }
  } catch (caughtError) {
    const e = /** @type {BrowserServiceError} */ (caughtError);

    if (loading.isConnected && $('#modal').open && sameScope()) {
      loading.innerHTML = `<h2>Unable to load update rings</h2><p role="alert">${esc(e.message)}</p><button id="ring-load-retry">Try again</button>${returnToPolicy ? '<button id="ring-load-back">Back to update policy</button>' : ''}`;
      $('#ring-load-retry').onclick = () => showRingForm(publicationId, profileId, returnToPolicy);
      if (returnToPolicy) $('#ring-load-back').onclick = () => returnToPolicy(false);
    }
    return;
  }
  const configured = recipeId
    ? state.subscription.find((s) => s.recipeId === recipeId)?.rings
    : null;
  let values = structuredClone(
      configured || (state.ringTemplate.length ? state.ringTemplate : defaultRequiredRings()),
    ),
    active = 0,
    reviewing = false,
    inherit = false,
    busy = false,
    disabledBefore =
      /** @type {[HTMLButtonElement | HTMLInputElement | HTMLSelectElement, boolean][]} */ ([]);
  if (pub?.updatesOnly) values.forEach((r) => (r.intent = 'required'));
  const backToPolicy = () => {
    if (!busy && sameScope() && (!modalDirty || confirm('Discard unsaved ring edits?')))
      returnToPolicy(false);
  };
  const heading = pub
    ? 'Start rollout · ' + recipeName(recipeId) + ' ' + pub.version
    : profileId
      ? 'Edit update rings · ' + recipeName(profileId)
      : 'Edit customer template';
  modal(
    `<section class="ring-dialog delivery-dialog"><header class="delivery-dialog-header"><h2 tabindex="-1" id="ring-heading">${esc(heading)}</h2><p class="muted delivery-dialog-context">${esc(state.tenant.name)} · Update rings</p><p id="ring-intro" class="muted">${publicationId ? 'Choose targets and release conditions, then review before starting.' : profileId ? 'Save stages for this application’s future automated rollouts.' : 'Save a reusable stage template for this customer’s future rollouts.'} Existing rollouts keep their captured settings.</p></header><form id="ring-form" novalidate><div class="delivery-dialog-body"><div id="ring-edit"><div id="ring-stage-tabs" class="ring-stage-tabs" role="tablist" aria-label="Rollout stages"></div><div class="ring-editor-tools"><label><input type="checkbox" id="ring-show-ids" data-modal-filter>Show group IDs</label><button type="button" id="ring-remove">Remove stage</button></div><div id="ring-editor"></div><button type="button" id="ring-add">Add stage</button>${publicationId ? '<label class="ring-approval"><input type="checkbox" id="ring-failure-breaker" checked>Pause future stages on installation failures<small>Uses device reports before each later stage starts.</small></label>' : ''}<details class="ring-directory" ${!state.group.length && directoryId ? 'open' : ''}><summary>Customer group directory</summary><p id="ring-group-status" class="muted">${groupStatusText()}</p><button type="button" id="ring-refresh">Refresh groups</button></details></div><div id="ring-review" hidden><h3>Review stages</h3><div id="ring-review-content"></div><p class="delivery-next" id="ring-review-effect"></p></div><p id="ring-error" class="error-text" role="alert" tabindex="-1" hidden></p></div><div class="dialog-footer"><div class="footer-secondary"><button type="button" id="ring-back" hidden>Edit stages</button>${profileId ? '<button type="button" id="ring-inherit">Use customer template</button>' : ''}</div><button type="button" id="ring-cancel">${returnToPolicy ? 'Back to update policy' : 'Cancel'}</button><button type="submit" class="primary" id="ring-submit">${publicationId ? 'Review rollout' : 'Review template'}</button></div></form></section>`,
    { wide: true, onDismiss: returnToPolicy && backToPolicy },
  );
  const form = $('#ring-form'),
    error = $('#ring-error'),
    submit = $('#ring-submit'),
    alive = () => form.isConnected && $('#modal').open && sameScope();
  const collect = () => ringRequest(form, values.length);
  const failureBreaker = () =>
    /** @type {HTMLInputElement} */ ($('#ring-failure-breaker'))?.checked !== false;
  const showError = (message) => {
    if (alive()) {
      error.hidden = false;
      error.textContent = message;
      error.focus();
    }
  };
  const select = (index, focus = false) => {
    active = index;
    /** @type {NodeListOf<HTMLElement>} */ (form.querySelectorAll('.ring-stage')).forEach(
      (panel, i) => (panel.hidden = i !== index),
    );
    /** @type {NodeListOf<HTMLElement>} */ (form.querySelectorAll('[role=tab]')).forEach(
      (tab, i) => {
        tab.setAttribute('aria-selected', String(i === index));
        tab.tabIndex = i === index ? 0 : -1;
        if (i === index && focus) tab.focus();
      },
    );
    $('#ring-remove').disabled = values.length === 1;
    $('#ring-remove').textContent =
      `Remove ${form.elements['name-' + index].value || 'stage ' + (index + 1)}`;
  };
  const update = () => {
    if (busy) return;
    /** @type {NodeListOf<HTMLElement>} */ (form.querySelectorAll('.ring-stage')).forEach(
      (panel, i) => {
        const target = form.elements['target-' + i].value,
          all = broadRingTarget(target),
          noGroups = target !== 'groups',
          intent = form.elements['intent-' + i];
        form.elements['delay-' + i].max =
          form.elements['delay-unit-' + i].value === 'days' ? '90' : '2160';
        if (all || pub?.updatesOnly) intent.value = 'required';
        /** @type {HTMLButtonElement} */ (
          intent.querySelector('option[value=available]')
        ).disabled = all || !!pub?.updatesOnly;
        /** @type {HTMLElement} */ (panel.querySelector('[data-ring-included]')).hidden = noGroups;
        /** @type {NodeListOf<HTMLInputElement>} */ (
          panel.querySelectorAll(`[name="groups-${i}"]`)
        ).forEach((input) => (input.disabled = noGroups));
        const required = intent.value === 'required';
        /** @type {HTMLElement} */ (panel.querySelector('[data-ring-deadline]')).hidden = !required;
        form.elements['deadline-' + i].disabled = !required;
        /** @type {HTMLElement} */ (
          panel.querySelector('[data-ring-exclusion-count]')
        ).textContent = `(${panel.querySelectorAll(`[name="exclusions-${i}"]:checked`).length})`;
        $('#ring-tab-' + i).textContent =
          `${i + 1}. ${form.elements['name-' + i].value || 'Unnamed stage'}`;
      },
    );
    $('#ring-remove').textContent =
      `Remove ${form.elements['name-' + active].value || 'stage ' + (active + 1)}`;
  };
  const draw = () => {
    $('#ring-stage-tabs').innerHTML = values
      .map(
        (r, i) =>
          `<button type="button" role="tab" id="ring-tab-${i}" aria-controls="ring-stage-${i}" aria-selected="false" tabindex="-1">${i + 1}. ${esc(r.name)}</button>`,
      )
      .join('');
    $('#ring-editor').innerHTML = values
      .map((r, i) => ringStageMarkup(r, i, values.length, pub?.updatesOnly))
      .join('');
    /** @type {NodeListOf<HTMLElement>} */ (form.querySelectorAll('[role=tab]')).forEach(
      (tab, i) => {
        tab.onclick = () => select(i);
        tab.onkeydown = (e) => {
          const next =
            e.key === 'ArrowRight'
              ? (i + 1) % values.length
              : e.key === 'ArrowLeft'
                ? (i + values.length - 1) % values.length
                : e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? values.length - 1
                    : null;
          if (next !== null) {
            e.preventDefault();
            select(next, true);
          }
        };
      },
    );
    bindGroupPickers(
      form,
      directoryId
        ? 'No synced groups. Use Refresh groups to check this customer’s directory.'
        : 'Connect a customer to Intune to load groups.',
    );
    update();
    select(Math.min(active, values.length - 1));
    $('#ring-add').disabled = values.length >= 10;
  };
  const lock = (value) => {
    busy = value;
    if (value) {
      disabledBefore = [
        .../** @type {NodeListOf<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>} */ (
          form.querySelectorAll('button,input,select')
        ),
      ].map((e) => [e, /** @type {HTMLButtonElement} */ (e).disabled]);
      disabledBefore.forEach(([e]) => (e.disabled = true));
    } else {
      disabledBefore.forEach(([e, disabled]) => (e.disabled = disabled));
      disabledBefore =
        /** @type {[HTMLButtonElement | HTMLInputElement | HTMLSelectElement, boolean][]} */ ([]);
    }
    form.setAttribute('aria-busy', String(value));
  };
  const review = () => {
    reviewing = true;
    $('#ring-edit').hidden = true;
    $('#ring-review').hidden = false;
    $('#ring-back').hidden = false;
    if ($('#ring-inherit')) $('#ring-inherit').hidden = true;
    $('#ring-review-content').innerHTML =
      ringReviewMarkup(values, state.group) +
      (publicationId ? `<p>Failure breaker ${failureBreaker() ? 'on' : 'off'}</p>` : '');
    $('#ring-review-effect').textContent = inherit
      ? 'This application will inherit the customer’s template. Future template changes will apply to its future automated rollouts.'
      : publicationId
        ? 'Creating this rollout allows automatic stages to start when their delay has elapsed. Stages requiring approval also wait for an operator. Progression uses assignment time; check deployment reporting for device installation results.'
        : 'Saving this template updates future rollouts. It does not start a rollout or change assignments already in Intune.';
    submit.textContent = inherit
      ? 'Use customer template'
      : publicationId
        ? 'Create rollout'
        : 'Save template';
    /** @type {HTMLElement} */ ($('#ring-review').querySelector('h3')).setAttribute(
      'tabindex',
      '-1',
    );
    /** @type {HTMLElement} */ ($('#ring-review').querySelector('h3')).focus();
  };
  const validate = () => {
    const invalid = /** @type {HTMLElement} */ (form.querySelector(':invalid'));
    if (invalid) {
      select(Number(/** @type {HTMLElement} */ (invalid.closest('[data-stage]')).dataset.stage));
      for (let p = invalid.parentElement; p && p !== form; p = p.parentElement)
        if (p.tagName === 'DETAILS') /** @type {HTMLDetailsElement} */ (p).open = true;
      form.reportValidity();
      return false;
    }
    const stages = collect();
    const optional = returnToPolicy ? stages.findIndex((stage) => stage.intent !== 'required') : -1;
    const issue =
      optional >= 0
        ? {
            index: optional,
            message: 'Choose Required installation for this stage to use automatic update rings.',
          }
        : ringValidation(stages);
    if (issue) {
      select(issue.index);
      showError(issue.message);
      return false;
    }
    return true;
  };
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  $('#ring-show-ids').onchange = (e) =>
    form.classList.toggle('show-group-ids', /** @type {HTMLInputElement} */ (e.target).checked);
  $('#ring-cancel').onclick = returnToPolicy ? backToPolicy : closeModal;
  $('#ring-back').onclick = () => {
    reviewing = false;
    inherit = false;
    $('#ring-edit').hidden = false;
    $('#ring-review').hidden = true;
    $('#ring-back').hidden = true;
    if ($('#ring-inherit')) $('#ring-inherit').hidden = false;
    submit.textContent = publicationId ? 'Review rollout' : 'Review template';
    error.hidden = true;
    select(active, true);
  };
  $('#ring-add').onclick = () => {
    if (busy || values.length >= 10) return;
    values = collect();
    const index = broadRingTarget(values.at(-1).target) ? values.length - 1 : values.length;
    values.splice(index, 0, { ...defaultRing('New stage'), delayHours: 24 });
    markModalEdited();
    active = index;
    draw();
    form.elements['name-' + active].focus();
  };
  $('#ring-remove').onclick = () => {
    if (busy || values.length === 1) return;
    values = collect();
    values.splice(active, 1);
    markModalEdited();
    active = Math.min(active, values.length - 1);
    draw();
    select(active, true);
  };
  $('#ring-refresh').onclick = async () => {
    if (busy || !alive()) return;
    values = collect();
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
      $('#ring-group-status').innerHTML = groupStatusText();
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      showError(e.message);
    } finally {
      lock(false);
      if (alive()) draw();
    }
  };
  if ($('#ring-inherit'))
    $('#ring-inherit').onclick = () => {
      if (
        returnToPolicy &&
        (!state.ringTemplate.length || state.ringTemplate.some((r) => r.intent !== 'required'))
      ) {
        showError(
          'The customer template needs at least one stage and Required intent in every stage. Configure the application stages here to continue.',
        );
        return;
      }
      inherit = true;
      error.hidden = true;
      $('#ring-review-content').innerHTML = '';
      const original = values;
      values = structuredClone(state.ringTemplate);
      review();
      values = original;
    };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy || !alive()) return;
    error.hidden = true;
    if (!reviewing) {
      if (!validate()) return;
      values = collect();
      review();
      return;
    }
    lock(true);
    submit.textContent = 'Saving…';
    try {
      const result = /** @type {BrowserAssignmentResult} */ (
        await request(
          publicationId
            ? `/publications/${publicationId}/rollouts`
            : profileId
              ? `/recipes/${profileId}/rings`
              : '/rings',
          publicationId ? 'POST' : 'PUT',
          publicationId
            ? { rings: values, failureBreaker: failureBreaker() }
            : profileId
              ? { rings: inherit ? null : values }
              : values,
        )
      );
      if (!alive()) return;
      toast(
        result.warnings?.length
          ? 'Saved. Review the profile Targeting panel for overlapping targets.'
          : publicationId
            ? 'Rollout created. Stages follow the configured delay and approval rules.'
            : inherit
              ? 'Application now inherits the customer template.'
              : 'Ring template saved.',
        !!result.warnings?.length,
      );
      if (!returnToPolicy) {
        closeModal();
        if (publicationId) {
          page = 'rings';
          location.hash = 'rings';
        }
      }
      try {
        await refresh({ workspaceOnly: !!profileId });
      } catch {
        if (sameScope()) toast('Saved, but the workspace could not refresh.', true);
      }
      if (returnToPolicy && alive()) await returnToPolicy(true);
    } catch (caughtError) {
      const err = /** @type {BrowserServiceError} */ (caughtError);

      showError(err.message);
    } finally {
      lock(false);
      if (alive())
        submit.textContent = inherit
          ? 'Use customer template'
          : publicationId
            ? 'Create rollout'
            : 'Save template';
    }
  };
  if (recipeId)
    bindTargetingPreview(form, recipeId, () =>
      inherit ? state.ringTemplate : reviewing ? values : collect(),
    );
  draw();
  $('#ring-heading').focus();
}
function ringProgressText(rollout, index, now = Date.now()) {
  if (currentUser.role === 'viewer') return '';
  const stage = rollout.rings[index];
  if (stage.status === 'assigned')
    return 'Assignments sent to Intune' + (stage.assignedAt ? ' · ' + date(stage.assignedAt) : '');
  if (rollout.stageStop) return 'Stopped until you decide.';
  if (stage.error) return 'Needs attention. Resolve the error before this stage can continue.';
  if (rollout.status === 'cancelled') return 'Cancelled. This stage will not create assignments.';
  if (rollout.status === 'paused')
    return 'Paused. Future assignments wait until the rollout resumes.';
  if (rollout.stageWait?.index === index) return rollout.stageWait.detail;
  if (index > 0 && rollout.rings[index - 1].status !== 'assigned')
    return 'Waiting for the previous stage to be assigned.';
  const anchor = index === 0 ? rollout.createdAt : rollout.rings[index - 1].assignedAt,
    due = Date.parse(anchor) + stage.delayHours * 3600000;
  if (!Number.isFinite(due)) return 'Waiting for scheduling information.';
  if (
    rollout.stageCheck &&
    index > 0 &&
    !stage.continuedAt &&
    due <= now &&
    rollout.approvalDue !== index
  )
    return `Starts when enough devices of the previous stage report and only a few of them failed${stage.requireApproval && !stage.approvedAt ? ', and after its approval' : ''}.`;
  if (stage.requireApproval && !stage.approvedAt)
    return (
      'Waiting for operator approval' +
      (Number.isFinite(due) && due > now
        ? ' and the delay until ' + date(new Date(due).toISOString())
        : '') +
      '.'
    );
  if (Number.isFinite(due) && due > now)
    return 'Scheduled after ' + date(new Date(due).toISOString()) + '.';
  return 'Eligible for assignment on the next scheduler check.';
}
function ringApprovalMarkup(rollout, index, primary = false) {
  const stage = rollout.rings[index];
  if (stage.approvedAt) return '<p class="muted">Approval recorded</p>';
  if (
    !stage.requireApproval ||
    rollout.stoppedElsewhere ||
    stage.status === 'assigned' ||
    !['active', 'paused'].includes(rollout.status)
  )
    return '';
  if (index > 0 && rollout.rings[index - 1].status !== 'assigned')
    return '<p class="muted">Approval becomes available after the previous stage is assigned. Review its results before approving this stage.</p>';
  return (
    `<p>${
      rollout.stageStop
        ? 'Approval does not continue the stopped update. Review the update for that.'
        : rollout.stageCheck && index > 0 && !stage.continuedAt
          ? 'Approval allows this stage to run once its delay has elapsed, the results of the previous stage passed and the rollout is active.'
          : 'Approval allows this stage to run once its delay has elapsed and the rollout is active.'
    }</p>` +
    button(
      'Approve ' + stage.name,
      'approve',
      rollout.id + ':' + index,
      primary ? 'small primary' : 'small',
    )
  );
}
function ringMarker(index) {
  return `<span class="ring-step-number"><span class="visually-hidden">Stage </span>${index + 1}</span>`;
}
function ringBreakerMarkup(rollout) {
  if (rollout.stageStop) return `<p class="warning">${esc(rollout.stageStop.title)}</p>`;
  if (rollout.stoppedElsewhere)
    return '<p class="warning">This rollout belongs to another Intune directory. Connect that directory again to review it, or cancel its future stages.</p>';
  // What the breaker found is shown before the rule of the check: Resume rings accepts it.
  if (rollout.stageCheck && rollout.breakerEvidence?.state !== 'tripped') {
    // Until the last but one stage began, one of them can still be a stage that is not counted.
    const open = rollout.status === 'active' && rollout.rings.at(-2)?.status !== 'assigned',
      text = rollout.error || (open && rollout.rings.length > 1 ? uncountedStageRule : '');
    return text ? `<p class="muted">${esc(text)}</p>` : '';
  }
  if (rollout.failureBreaker !== true) return '<p class="muted">Failure breaker off.</p>';
  const evidence = rollout.breakerEvidence;
  // The results of a previous directory are not shown.
  if (!evidence && rollout.rings[0]?.status === 'assigned') return '';
  const detail = {
    waiting: 'Protection starts after the first stage is assigned.',
    'no-data': 'Too few devices have reported an outcome. The next stage can still proceed.',
    monitoring: 'Watching device reports for installation failures.',
    complete: 'The 48-hour reporting window ended below the failure threshold.',
    tripped: `${evidence?.failed} of ${evidence?.reported} reporting devices failed to install. ${rollout.status === 'cancelled' ? 'Future stages were cancelled.' : 'Remaining stages are paused.'}`,
    acknowledged: 'The earlier failures were acknowledged. The next stage can proceed.',
  }[evidence?.state || 'waiting'];
  return `<p class="${evidence?.state === 'tripped' ? 'warning' : 'muted'}"><strong>Failure breaker</strong> · ${esc(detail)}</p>`;
}
// The stage that a stop holds back has not failed. The stop itself says why it waits.
const heldStage = (stage) => stage.status === 'error' && stage.code === 'STAGE_STOPPED';
function ringPageMarkup() {
  const template = state.ringTemplate,
    visible = /** @type {(BrowserRollout & {pauseReason?: string})[]} */ (
      state.rollout.filter((r) => !r.deletedAt)
    ),
    running = visible.filter((r) => ['active', 'paused'].includes(r.status)),
    write = currentUser.role !== 'viewer';
  const focused =
    typeof readConsoleRoute === 'function'
      ? new URLSearchParams(readConsoleRoute().query).get('rollout')
      : null;
  const paused = running.find((r) => r.status === 'paused');
  const awaitingApproval = !paused && running.find((r) => r.approvalDue !== undefined);
  return (
    title(
      '',
      'Update rings',
      'Release to a pilot group, then expand through scheduled or approved stages.',
      button('How stages progress', 'ring-help'),
    ) +
    `<section class="panel delivery-rings"><div class="panel-title"><div class="panel-title-copy"><h2>Customer template</h2><p>${consoleCount(template.length, 'stage')} · future rollouts</p></div><div class="actions" ${template.length && write ? 'data-msp-overflow="More customer template actions" data-force-overflow' : ''}>${button('Edit customer template', 'configure-rings')}${template.length && write ? button('Delete customer template', 'delete-ring-template', '', 'small danger') : ''}</div></div>${
      template.length
        ? `<table class="ring-template-table" data-sort="off"><caption class="visually-hidden">Customer update ring template</caption><thead><tr><th scope="col">Stage</th><th scope="col">Target</th><th scope="col">Approval</th><th scope="col">Delay</th></tr></thead><tbody>${template.map((r, i) => `<tr><th scope="row"><div class="ring-template-stage">${ringMarker(i)}<strong>${esc(r.name)}</strong></div></th><td>${r.target === 'allDevices' ? 'All managed devices' : consoleCount(r.groupIds.length, 'included group')}<small>${r.intent === 'available' ? 'Available in Company Portal' : 'Required installation'}</small></td><td>${r.requireApproval ? 'Operator approval' : 'Automatic'}</td><td>${esc(ringDelayText(r.delayHours))}<small>${i ? 'After previous assignment' : 'After rollout starts'}</small></td></tr>`).join('')}</tbody></table>`
        : empty(
            'Create your rollout stages',
            'Choose pilot groups, delays and approvals in the customer template.',
          )
    }</section>` +
    `<section class="panel delivery-rings"><div class="panel-title"><div class="panel-title-copy"><h2>Rollouts</h2><p>${consoleNumber(running.length)} active or paused${running.length ? ' · Pausing or cancelling leaves existing Intune assignments in effect.' : ''}</p></div></div>${
      visible.length
        ? visible
            .map(
              (r) =>
                `<details class="rollout-review" data-rollout-id="${esc(r.id)}" ${running.includes(r) || focused === r.id ? 'open' : ''}><summary><strong>${esc(recipeName(r.recipeId))} · ${esc(r.version)}</strong> ${badge(r.status)}</summary><p class="muted">${r.rings.filter((g) => g.status === 'assigned').length} of ${r.rings.length} stages assigned</p>${ringBreakerMarkup(r)}${write ? `<div class="actions" ${running.includes(r) ? 'data-msp-overflow="More rollout actions"' : ''}>${r.stageWait ? button('Refresh report', 'device-report-collect', r.appId) : ''}${r.status === 'active' ? button('Pause rollout', 'pause', r.id) : r.stageStop ? button('Review update', 'stopped-update', r.id, 'primary') : r.status === 'paused' && !r.stoppedElsewhere ? button(r.pauseReason === 'failure breaker' ? 'Resume rings' : 'Resume rollout', 'resume', r.id) : ''}${running.includes(r) && !r.stageStop ? button(r.pauseReason === 'failure breaker' ? 'Stop rollout' : 'Cancel future stages', 'cancel', r.id) : ''}${['completed', 'cancelled'].includes(r.status) ? button('Delete rollout', 'delete-rollout', r.id) : ''}</div>` : ''}<div class="ring-rail">${r.rings.map((g, i) => `<article class="ring-card">${ringMarker(i)}<div class="ring-stage-summary"><div class="ring-stage-heading"><h3>${esc(g.name)}</h3>${badge(heldStage(g) ? 'pending' : g.status)}</div><p>${esc(ringProgressText(r, i))}</p>${g.error && !heldStage(g) ? failureMarkup(g.error) : ''}${write ? ringApprovalMarkup(r, i, r === awaitingApproval && i === r.approvalDue) : ''}</div></article>`).join('')}</div></details>`,
            )
            .join('')
        : empty(
            'No rollouts yet',
            'Open a published app in Packages & jobs and choose Use update rings to start a rollout.',
          )
    }</section>`
  );
}

function ringHelpForm() {
  modal(
    '<h2>How stages progress</h2><p>Stages run in order. The first delay starts when the rollout is created. Later delays start when the preceding stage is assigned. Stages that require approval wait for both approval and the delay.</p><p>A stage completes when its assignments are sent to Intune. Devices in overlapping groups can receive an earlier stage. Exclusions apply across the entire app.</p><p><a href="#reporting" id="ring-help-reporting">Check installation results in Deployment reporting</a></p><div class="dialog-footer"><button type="button" id="ring-help-close">Close</button></div>',
  );
  $('#ring-help-close').onclick = closeModal;
  $('#ring-help-reporting').onclick = closeModal;
}

function cancelRolloutForm(id) {
  if (currentUser.role === 'viewer') return;
  const rollout = state.rollout.find((r) => r.id === id);
  if (!rollout || !['active', 'paused'].includes(rollout.status)) return;
  const scope = tenantId,
    directoryId = state.tenant.directoryId,
    remaining = rollout.rings.filter((r) => r.status !== 'assigned');
  modal(
    `<h2>Cancel future stages · ${esc(recipeName(rollout.recipeId))} · ${esc(rollout.version)}</h2><p>This cannot be undone. Existing Intune assignments stay in effect. ${remaining.length === 1 ? 'This remaining stage will never run:' : `These ${remaining.length} remaining stages will never run:`}</p><ul>${remaining.map((r) => `<li>${esc(r.name)}</li>`).join('')}</ul><p id="rollout-cancel-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="rollout-cancel-back">Keep rollout</button><button type="button" id="rollout-cancel-confirm" class="danger">Cancel future stages</button></div>`,
  );
  $('#rollout-cancel-back').onclick = closeModal;
  $('#rollout-cancel-confirm').onclick = async () => {
    const button = $('#rollout-cancel-confirm');
    if (button.disabled) return;
    button.disabled = true;
    try {
      if (scope !== tenantId || directoryId !== state.tenant.directoryId)
        throw Error('Customer changed. Review the rollout again.');
      const stillCurrent = modalCheckpoint();
      await api(`/tenants/${scope}/rollouts/${id}/cancel`, 'POST', {});
      if (stillCurrent()) closeModal();
      await refresh();
      toast('Future stages cancelled. Existing assignments stay in effect.', false, scope);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(button, '#rollout-cancel-error', error.message, scope);
      button.disabled = false;
    }
  };
}
async function deleteRingForm(id) {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    directory = state.tenant.directoryId,
    resource =
      '/tenants/' +
      encodeURIComponent(scope) +
      (id ? '/rollouts/' + encodeURIComponent(id) : '/rings');

  const preview =
    await /** @type {Promise<BrowserApiResult<`/tenants/${string}${string}/deletion`>>} */ (
      api(resource + '/deletion')
    );
  if (!pending() || scope !== tenantId || directory !== state.tenant.directoryId) return;
  modal(
    `<section id="ring-deletion"><h2>${id ? 'Delete rollout' : 'Delete customer template'}</h2><p>${id ? 'Remove this finished rollout from Update rings. Existing Intune assignments stay in effect; assignment evidence remains available to recovery and targeting checks.' : 'Remove the template for future rollouts. Existing rollouts retain their captured stages.'}</p>${preview.reasons.length ? `<p class="error-text">${preview.reasons.map(esc).join('<br>')}</p>` : ''}<p id="ring-deletion-error" role="alert"></p><div class="dialog-footer"><button id="ring-delete-cancel" autofocus>Cancel</button><button id="ring-delete-confirm" class="danger" ${preview.reasons.length ? 'disabled' : ''}>${id ? 'Delete rollout' : 'Delete customer template'}</button></div></section>`,
  );
  const panel = $('#ring-deletion'),
    alive = () =>
      panel.isConnected &&
      $('#modal').open &&
      scope === tenantId &&
      directory === state.tenant.directoryId;
  $('#ring-delete-cancel').onclick = closeModal;
  $('#ring-delete-confirm').onclick = async (e) => {
    if (!alive() || /** @type {HTMLButtonElement} */ (e.target).disabled) return;
    /** @type {HTMLButtonElement} */ (e.target).disabled = true;
    try {
      await api(resource, 'DELETE', { revision: preview.revision });
      if (!alive()) return;
      closeModal();
      await refresh();
      toast(
        id ? 'Rollout deleted. Existing Intune assignments remain.' : 'Customer template deleted.',
        false,
        scope,
      );
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (alive()) {
        $('#ring-deletion-error').textContent = error.message;
        /** @type {HTMLButtonElement} */ (e.target).disabled = false;
      }
    }
  };
}
