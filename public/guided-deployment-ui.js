/** 1440 -> "1 day", 240 -> "4 h", 90 -> "90 min". @param {number} minutes */
function flowMinutes(minutes) {
  const m = Number(minutes) || 0;
  if (m && m % 1440 === 0) return m / 1440 + (m === 1440 ? ' day' : ' days');
  if (m && m % 60 === 0) return m / 60 + ' h';
  return m + ' min';
}
const flowStepNames = {
  discover: 'Prepare',
  build: 'Build package',
  publish: 'Upload & verify',
  assign: 'Assign',
};
const flowPurposeNames = {
  required: 'Required installation',
  available: 'Available in Company Portal',
  update: 'Update existing installations',
  upload: 'Upload only',
  uploadUpdate: 'Upload update-only app without assignments',
};
const flowUnassignedPurpose = (purpose) => purpose === 'upload' || purpose === 'uploadUpdate';
const flowFutureNames = {
  inherit: 'Keep up to date',
  inheritUpdate: 'Keep up to date · only update devices that have the app',
  upload: 'Upload new versions without assignments',
  manual: 'This version only',
  keep: 'Keep the current update policy',
  same: 'Custom: assign new versions to these fixed targets',
};
const flowFutureChoices = ['inherit', 'inheritUpdate', 'upload', 'manual', 'keep'];
const pendingGuidedStarts = new Map();
const pendingGuidedStartMaxAge = 60 * 60 * 1000;
function forgetPendingGuidedStart(id) {
  for (const [key, pending] of pendingGuidedStarts)
    if (pending.data.requestId === id) pendingGuidedStarts.delete(key);
}
/** @typedef {{currentSource: {publicationId?: string, appId?: string, version?: string} | null, effect: string}} FlowCoverageLine */
/** @typedef {{target: 'group' | 'excludeGroup' | 'allDevices' | 'allUsers', groupId?: string | null, intent: string}} FlowTarget */
/** @typedef {{mode: 'available' | 'allDevices' | 'allUsers' | 'groups', groupIds?: string[], excludeGroupIds?: string[]}} CompanionTargets */
/** @typedef {BrowserGuidedPreview & {release?: {version: string, sourceIdentity: string}, coverage?: {install: FlowCoverageLine, update: FlowCoverageLine}, companion?: FlowCompanion, currentTargets?: FlowTarget[], defaultFuture?: 'keep-up-to-date', futureConflicts?: Record<string, string>, blockerDetails?: BrowserServiceError['details']}} GuidedReviewPreview */

function flowFutureOptions(preview, defaultFuture) {
  return flowFutureChoices
    .map(
      (value) =>
        `<option value="${value}" ${preview.futureConflicts?.[value] ? 'disabled' : ''} ${value === defaultFuture ? 'selected' : ''}>${esc(flowFutureNames[value])}</option>`,
    )
    .join('');
}
/** @param {GuidedReviewPreview} preview @param {string} purpose */
function flowTargetDefaults(preview, purpose) {
  if (flowUnassignedPurpose(purpose))
    return { purpose, target: 'groups', groups: [], exclusions: [] };
  const targets = preview.currentTargets || [];
  const hasRequired = targets.some(
    (item) => item.intent === 'required' && item.target !== 'excludeGroup',
  );
  if (
    purpose === 'required' &&
    !hasRequired &&
    targets.some((item) => item.intent === 'available' && item.target !== 'excludeGroup')
  )
    purpose = 'available';
  const intent = purpose === 'available' ? 'available' : 'required';
  const matching = targets.filter((item) => item.intent === intent);
  const groups = matching
    .filter((item) => item.target === 'group')
    .map((item) => item.groupId)
    .filter(Boolean);
  const broad = matching.filter(
    (item) =>
      item.target === 'allUsers' || (purpose !== 'available' && item.target === 'allDevices'),
  );
  return {
    purpose,
    target: groups.length ? 'groups' : broad[0]?.target || 'groups',
    groups,
    exclusions: matching
      .filter((item) => item.target === 'excludeGroup')
      .map((item) => item.groupId)
      .filter(Boolean),
    partial:
      targets.some((item) => item.intent !== intent) ||
      broad.length > 1 ||
      (groups.length > 0 && broad.length > 0),
  };
}

/** @typedef {{recommended: boolean, present: boolean, targets?: FlowTarget[], reason?: string}} FlowCompanion */
const companionTargetNames = { allUsers: 'All users', allDevices: 'All devices' };
/** @param {FlowTarget} item */
function companionTargetName(item) {
  if (item.target === 'group' || item.target === 'excludeGroup') {
    const group = state.group?.find((g) => g.groupId === item.groupId);
    return group ? group.displayName : 'Group ' + (item.groupId || 'unknown');
  }
  return companionTargetNames[item.target] || String(item.target);
}
const companionInstalledOnly = 'The companion updates only devices that already have the app.';
const companionTargetChoiceLocked =
  'An existing companion’s target choice can’t be changed in the console yet.';
const companionChoices = {
  available: ['Same targets as Available', 'Follow the Available assignment and its exclusions.'],
  allDevices: ['All devices', 'Updates run without a signed-in user.'],
  allUsers: ['All users', 'Updates run after a targeted user signs in.'],
  groups: ['Specific groups', 'Update only the groups you select.'],
};
const companionPerUserNote = 'A per-user app is evaluated only when a user signs in.';
const companionIncludedPicker = 'companionGroupIds';
const companionExcludedPicker = 'companionExcludeGroupIds';
/** @param {CompanionTargets['mode']} mode */
const companionConsequence = (mode, perUser) =>
  mode === 'allDevices' && perUser
    ? 'Targets all managed devices. ' + companionPerUserNote
    : companionChoices[mode][1];

function companionGroupToken(groupId) {
  const name = companionTargetName({ target: 'group', groupId, intent: 'required' });
  const duplicate = state.group?.some(
    (group) => group.groupId !== groupId && group.displayName === name,
  );
  const label = duplicate ? `${name} · ${groupId}` : name;
  return `<button type="button" data-companion-remove="${esc(groupId)}" aria-label="Remove ${esc(label)}" title="${esc(groupId)}">${esc(name)} <span aria-hidden="true">×</span></button>`;
}

/** @param {Element} root */
function companionGroupIds(root, name = '') {
  const picker = name ? root.querySelector(`[data-companion-picker="${name}"]`) : root;
  return Array.from(
    /** @type {NodeListOf<HTMLButtonElement> | []} */ (
      picker?.querySelectorAll('[data-companion-remove]') || []
    ),
    (token) => token.dataset.companionRemove,
  );
}

function companionGroupPickerMarkup(key, label, selected = []) {
  const exclusions = key === companionExcludedPicker;
  const hint = exclusions ? 'Up to 50 groups' : '1 to 50 groups';
  const describedBy = `${key}-hint${exclusions ? ` ${key}-guidance` : ''}`;
  return `<div class="companion-group-picker" data-companion-picker="${key}"><label id="${key}-label" for="${key}-search">${label}</label><div class="companion-token-field"><span data-companion-tokens>${selected.map(companionGroupToken).join('')}</span><input id="${key}-search" type="search" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${key}-options" aria-describedby="${describedBy}" placeholder="Find a group by name or ID" autocomplete="off"></div><div class="companion-suggestions" data-companion-suggestions hidden><ul id="${key}-options" role="listbox" aria-labelledby="${key}-label"></ul><p data-companion-suggestion-status role="status" hidden></p></div><p class="companion-picker-limit" id="${key}-hint">${hint}${exclusions ? '' : `<span data-companion-inclusion-count role="status"> · ${selected.length} selected</span>`}</p>${exclusions ? `<p class="companion-picker-limit" id="${key}-guidance">Exclude user groups from user targets and device groups from device targets.</p>` : ''}</div>`;
}

/** @param {CompanionTargets} choice @param {FlowTarget[]} targets */
function companionChoiceMarkup(choice = { mode: 'available' }, targets = [], perUser = false) {
  const options = Object.entries(companionChoices)
    .map(([mode, [label, consequence]]) => {
      const description = mode === 'allDevices' ? companionConsequence(mode, perUser) : consequence;
      return `<label class="companion-option"><input type="radio" name="companionTargetMode" value="${mode}" ${mode === choice.mode ? 'checked' : ''} aria-labelledby="companion-label-${mode}" aria-describedby="companion-detail-${mode}"><span><strong id="companion-label-${mode}">${esc(label)}${mode === 'available' ? '<span class="companion-recommended">Recommended</span>' : ''}</strong><small id="companion-detail-${mode}">${esc(description)}</small></span></label>`;
    })
    .join('');
  const exclusionCount = choice.excludeGroupIds?.length || 0;
  return `<div class="companion-targeting" data-companion-choice><div class="companion-target-layout"><fieldset class="companion-target-controls" data-companion-controls aria-label="Companion targeting"><fieldset class="companion-options"><legend>Who gets updates?</legend>${options}</fieldset><div data-companion-groups ${choice.mode === 'groups' ? '' : 'hidden'}>${companionGroupPickerMarkup(companionIncludedPicker, 'Included groups', choice.groupIds)}</div><details data-companion-exclusions ${choice.mode === 'available' ? 'hidden' : ''} ${exclusionCount ? 'open' : ''}><summary>Exclude groups<span data-companion-exclusion-count>${exclusionCount ? ` · ${exclusionCount} selected` : ''}</span></summary>${companionGroupPickerMarkup(companionExcludedPicker, 'Excluded groups', choice.excludeGroupIds)}</details><p class="error-text" id="companion-validation" data-companion-validation role="status" hidden></p></fieldset>${companionSummarySection(targets, 'Assignment summary', true)}</div></div>`;
}

/** @param {Element} root @returns {CompanionTargets} */
function readCompanionTargets(root) {
  const selected = /** @type {HTMLInputElement} */ (
    root.querySelector('[name=companionTargetMode]:checked')
  );
  const mode = /** @type {CompanionTargets['mode']} */ (selected?.value || 'available');
  if (mode === 'available') return { mode };
  const excludeGroupIds = companionGroupIds(root, companionExcludedPicker);
  return {
    mode,
    ...(mode === 'groups' ? { groupIds: companionGroupIds(root, companionIncludedPicker) } : {}),
    ...(excludeGroupIds.length ? { excludeGroupIds } : {}),
  };
}

/** @param {HTMLElement} picker @param {() => void} onChange */
function bindCompanionGroupPicker(picker, onChange) {
  const field = /** @type {HTMLInputElement} */ (picker.querySelector('[role=combobox]'));
  const tokens = /** @type {HTMLElement} */ (picker.querySelector('[data-companion-tokens]'));
  const popup = /** @type {HTMLElement} */ (picker.querySelector('[data-companion-suggestions]'));
  const list = /** @type {HTMLElement} */ (picker.querySelector('[role=listbox]'));
  const status = /** @type {HTMLElement} */ (
    picker.querySelector('[data-companion-suggestion-status]')
  );
  const limit = 8;
  let indexedDirectory;
  const names = new Map();
  let matches = [],
    active = -1;

  const close = () => {
    popup.hidden = true;
    list.innerHTML = '';
    field.setAttribute('aria-expanded', 'false');
    field.removeAttribute('aria-activedescendant');
    active = -1;
  };
  const open = () => {
    const directory = state.group || [];
    if (indexedDirectory !== directory) {
      names.clear();
      for (const { displayName } of directory)
        names.set(displayName, (names.get(displayName) || 0) + 1);
      indexedDirectory = directory;
    }
    const query = field.value.trim().toLowerCase();
    const selected = new Set(companionGroupIds(picker));
    matches = [];
    let hasMore = false;
    for (const group of directory) {
      const { groupId, displayName } = group;
      if (
        selected.has(groupId) ||
        ![displayName, groupId].some((value) => value.toLowerCase().includes(query))
      )
        continue;
      if (matches.length === limit) {
        hasMore = true;
        break;
      }
      matches.push(group);
    }
    active = -1;
    field.removeAttribute('aria-activedescendant');
    list.innerHTML = matches
      .map(
        ({ groupId, displayName }, index) =>
          `<li id="${list.id}-${index}" role="option" aria-selected="false" data-companion-suggestion="${esc(groupId)}">${esc(displayName)}${names.get(displayName) > 1 ? `<small>${esc(groupId)}</small>` : ''}</li>`,
      )
      .join('');
    const message = hasMore
      ? 'Refine the search to see more groups.'
      : matches.length
        ? ''
        : directory.length
          ? 'No matching groups.'
          : 'No synced groups.';
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
    popup.hidden = false;
    field.setAttribute('aria-expanded', 'true');
  };
  const select = (index) => {
    list.children.item(active)?.setAttribute('aria-selected', 'false');
    active = index;
    const option = list.children.item(active);
    option.setAttribute('aria-selected', 'true');
    field.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  };
  const add = (groupId) => {
    if (!groupId) return;
    tokens.insertAdjacentHTML('beforeend', companionGroupToken(groupId));
    field.value = '';
    close();
    onChange();
  };
  const remove = (token) => {
    token.remove();
    field.focus();
    close();
    onChange();
  };

  field.onfocus = field.oninput = open;
  field.onclick = () => {
    if (popup.hidden) open();
  };
  field.onblur = close;
  field.onkeydown = (event) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (popup.hidden) open();
        if (!matches.length) return;
        const next =
          event.key === 'ArrowDown' ? active + 1 : active < 0 ? matches.length - 1 : active - 1;
        select((next + matches.length) % matches.length);
        break;
      }
      case 'Enter':
        event.preventDefault();
        if (!popup.hidden && active >= 0) add(matches[active].groupId);
        break;
      case 'Escape':
        if (popup.hidden) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        break;
      case 'Backspace':
        if (field.value || !tokens.lastElementChild) return;
        event.preventDefault();
        remove(tokens.lastElementChild);
        break;
    }
  };
  list.onmousedown = (event) => event.preventDefault();
  list.onclick = (event) => {
    const option = /** @type {HTMLElement} */ (
      /** @type {Element} */ (event.target).closest('[data-companion-suggestion]')
    );
    if (option) add(option.dataset.companionSuggestion);
  };
  tokens.onclick = (event) => {
    const token = /** @type {Element} */ (event.target).closest('[data-companion-remove]');
    if (token) remove(token);
  };
}

/** @param {HTMLElement} root @param {() => void} onChange */
function bindCompanionChoice(root, onChange) {
  for (const picker of /** @type {NodeListOf<HTMLElement>} */ (
    root.querySelectorAll('[data-companion-picker]')
  ))
    bindCompanionGroupPicker(picker, onChange);
}

/** @param {Element} root @param {CompanionTargets} choice @param {FlowTarget[]} targets */
function syncCompanionTargets(root, choice, targets) {
  const groups = /** @type {HTMLElement} */ (root.querySelector('[data-companion-groups]'));
  const exclusions = /** @type {HTMLElement} */ (root.querySelector('[data-companion-exclusions]'));
  const count = root.querySelector('[data-companion-exclusion-count]');
  const includedCount = root.querySelector('[data-companion-inclusion-count]');
  const validation = /** @type {HTMLElement} */ (root.querySelector('[data-companion-validation]'));
  if (groups) groups.hidden = choice.mode !== 'groups';
  if (exclusions) exclusions.hidden = choice.mode === 'available';
  const countText = choice.excludeGroupIds?.length
    ? ` · ${choice.excludeGroupIds.length} selected`
    : '';
  if (count && count.textContent !== countText) count.textContent = countText;
  const includedText = ` · ${choice.groupIds?.length || 0} selected`;
  if (includedCount && includedCount.textContent !== includedText)
    includedCount.textContent = includedText;
  if (validation) {
    const issue = companionTargetError(choice);
    if (validation.textContent !== issue) validation.textContent = issue;
    validation.hidden = !issue;
  }
  const summary = root.querySelector('[data-companion-summary]');
  const markup = companionSummaryMarkup(targets);
  if (summary && summary.innerHTML !== markup) summary.innerHTML = markup;
}

/** @param {CompanionTargets | undefined} targets */
function companionTargetQuery(targets) {
  return targets
    ? {
        targetMode: targets.mode,
        ...(targets.groupIds ? { groupIds: targets.groupIds.join(',') } : {}),
        ...(targets.excludeGroupIds?.length
          ? { excludeGroupIds: targets.excludeGroupIds.join(',') }
          : {}),
      }
    : {};
}

/** @param {CompanionTargets | undefined} targets */
function companionTargetError(targets) {
  if (targets?.mode === 'groups' && (!targets.groupIds?.length || targets.groupIds.length > 50))
    return 'Select 1 to 50 included groups.';
  if (targets?.excludeGroupIds?.length > 50) return 'Select up to 50 excluded groups.';
  if (targets?.groupIds?.some((id) => targets.excludeGroupIds?.includes(id)))
    return 'A group cannot be both included and excluded.';
  return '';
}

/** @param {FlowTarget[]} targets */
function companionSummaryMarkup(targets) {
  /** @param {FlowTarget[]} items */
  const list = (items, fallback) => {
    const names = items.map((item) => esc(companionTargetName(item)));
    return names.length > 1
      ? `<ul>${names.map((name) => `<li>${name}</li>`).join('')}</ul>`
      : names[0] || fallback;
  };
  const included = targets.filter((item) => item.target !== 'excludeGroup');
  const excluded = targets.filter((item) => item.target === 'excludeGroup');
  return `<dl class="companion-facts"><div><dt>Target</dt><dd>${list(included, 'No targets selected')}</dd></div><div><dt>Intent</dt><dd>Required</dd></div><div><dt>Exclusions</dt><dd>${list(excluded, 'None')}</dd></div></dl>`;
}

/** @param {FlowTarget[]} targets */
function companionSummarySection(targets, title, editable = false, consequence = '') {
  return `<section class="companion-summary"><h3>${esc(title)}</h3><div data-companion-summary ${editable ? 'aria-live="polite"' : ''}>${companionSummaryMarkup(targets)}</div><p>${companionInstalledOnly}${consequence ? ' ' + esc(consequence) : ''}</p>${editable ? '<p class="companion-review-status" data-companion-review-status role="status" hidden></p>' : ''}</section>`;
}

/** @param {CompanionTargets} choice @returns {FlowTarget[]} */
function companionPlannedTargets(choice, assignment) {
  /** @type {FlowTarget[]} */
  const targets = [];
  const target = choice.mode === 'available' ? assignment?.target : choice.mode;
  if (target === 'allDevices' || target === 'allUsers')
    targets.push({ target, intent: 'required' });
  if (target === 'groups')
    for (const groupId of (choice.mode === 'available' ? assignment?.groupIds : choice.groupIds) ||
      [])
      targets.push({ target: 'group', groupId, intent: 'required' });
  for (const groupId of (choice.mode === 'available'
    ? assignment?.excludeGroupIds
    : choice.excludeGroupIds) || [])
    targets.push({ target: 'excludeGroup', groupId, intent: 'required' });
  return targets;
}
/** @param {GuidedReviewPreview['coverage']} coverage @param {string} [version] */
function flowCoverageMarkup(coverage, version) {
  if (!coverage) return '';
  const source = (line) =>
    line?.currentSource
      ? `Version ${line.currentSource.version || 'unknown'}`
      : 'No assignment source';
  const effect = (line) =>
    ({
      unchanged: source(line),
      'replace-source': version
        ? `Version ${version} becomes the assignment source`
        : 'The deployed version becomes the assignment source',
      'remove-source': 'Removed from the update policy',
      off: 'Automatic updates off',
      automatic: 'Automatic uploads',
      'direct-assignment': 'Upload and apply these assignments',
    })[line?.effect] || 'Effect unavailable';
  return `<section class="flow-coverage"><h3>Coverage after deployment</h3><table><thead><tr><th scope="col">Deployment line</th><th scope="col">Current assignment source</th><th scope="col">After completion</th></tr></thead><tbody>${[
    ['Installation', coverage.install],
    ['Update only', coverage.update],
  ]
    .map(
      ([label, line]) =>
        `<tr><th scope="row">${label}</th><td>${esc(source(line))}</td><td>${esc(effect(line))}</td></tr>`,
    )
    .join('')}</tbody></table></section>`;
}

/** @param {(path: string) => Promise<any>} request @param {string} id */
async function readDeploymentFlow(request, id, listOnly = false) {
  if (!listOnly) {
    try {
      return {
        flow: await request(`/deployment-flows/${encodeURIComponent(id)}`),
        listOnly: false,
      };
    } catch (caught) {
      if (/** @type {BrowserServiceError} */ (caught).status !== 404) throw caught;
    }
  }
  let before = '';
  do {
    const rows = /** @type {BrowserFlow[]} */ (
      await request(
        `/deployment-flows?limit=100${before ? '&before=' + encodeURIComponent(before) : ''}`,
      )
    );
    const flow = rows.find((row) => row.id === id);
    if (flow) return { flow, listOnly: true };
    const next = rows.length < 100 ? '' : rows.at(-1)?.id;
    if (before === next) break; // Older servers return the same unpaged list.
    before = next;
  } while (before);
  return { flow: null, listOnly: false };
}

/** @param {string} recipeId @param {string} message @param {BrowserServiceError['details']} [details] */
function flowBlockingOperation(recipeId, message, details) {
  const rollout =
    typeof details?.rolloutId === 'string'
      ? details.rolloutId
      : /rollout|update.ring/i.test(message)
        ? state.rollout?.find(
            (item) => item.recipeId === recipeId && ['active', 'paused'].includes(item.status),
          )?.id
        : undefined;
  if (rollout)
    return {
      label: 'Open blocking rollout',
      href: '#rings?rollout=' + encodeURIComponent(rollout),
    };
  const transitionId = details?.transitionId;
  if (typeof transitionId === 'string')
    return { label: 'Open blocking transition', run: () => transitionDetail(transitionId) };
  const retentionPlan = details?.planId;
  if (typeof retentionPlan === 'string' && /retention|cleanup|recovery/i.test(message))
    return {
      label: 'Open blocking retention plan',
      run: () => openRetentionPlan(retentionPlan, tenantId),
    };
  const flowId =
    typeof details?.flowId === 'string'
      ? details.flowId
      : /deployment in progress/i.test(message)
        ? state.deploymentFlow?.find(
            (item) => item.recipeId === recipeId && ['active', 'attention'].includes(item.status),
          )?.id
        : undefined;
  if (flowId)
    return { label: 'Open deployment progress', run: () => showDeploymentProgress(flowId) };
  const jobId =
    typeof details?.owningJobId === 'string'
      ? details.owningJobId
      : typeof details?.jobId === 'string'
        ? details.jobId
        : /job in progress/i.test(message)
          ? state.job?.find(
              (item) =>
                item.payload?.recipeId === recipeId &&
                ['queued', 'running'].includes(item.status) &&
                item.kind !== 'discover',
            )?.id
          : undefined;
  if (jobId) return { label: 'Open blocking job', run: () => showJobDetails(jobId) };
  const operationId = details?.operationId;
  if (typeof operationId === 'string' && /configuration operation/i.test(message))
    return {
      label: 'Open blocking configuration',
      href: '#intune-configuration?operation=' + encodeURIComponent(operationId),
    };
  if (typeof operationId === 'string' && /content refresh|package update/i.test(message))
    return {
      label: 'Open content refresh',
      run: () => {
        const operation = state.contentRefreshOperations?.find((item) => item.id === operationId);
        if (operation) return showContentRefreshProgress(operation);
        return api(`/tenants/${tenantId}/content-refresh/operations`).then((items) => {
          const current = items.find((item) => item.id === operationId);
          if (current) showContentRefreshProgress(current);
          else throw Error('This content refresh is no longer available.');
        });
      },
    };
  return null;
}
function flowFutureWarnings(conflicts) {
  return ['inherit', 'inheritUpdate']
    .filter((value) => conflicts?.[value])
    .map((value) => `<small>${esc(flowFutureNames[value])}: ${esc(conflicts[value])}</small>`)
    .join('');
}
function flowFactsMarkup(facts) {
  return Object.entries(facts)
    .map(([key, value]) => `<div><dt>${esc(key)}</dt><dd>${esc(value)}</dd></div>`)
    .join('');
}
function flowAssignmentFacts(assignment, purpose) {
  if (!assignment)
    return {
      Assignments:
        'No assignments will be created. No assignment timing or delivery settings will be submitted.',
    };
  const groups = (ids = []) =>
      ids
        .map((id) => {
          const group = state.group.find((g) => g.groupId === id);
          return group ? group.displayName + ' (' + id + ')' : 'Unavailable group (' + id + ')';
        })
        .join('; ') || 'None',
    days = (n) => `${n} day${n === 1 ? '' : 's'}`,
    grace = assignment.restartGrace;
  return {
    Targets: directAssignmentEffect(assignment, purpose === 'update'),
    'Included groups':
      assignment.target === 'groups'
        ? groups(assignment.groupIds)
        : assignment.target === 'allUsers'
          ? 'All Users'
          : 'All Devices',
    'Excluded groups': groups(assignment.excludeGroupIds),
    Intent:
      assignment.intent === 'available' ? 'Available in Company Portal' : 'Required installation',
    Availability: assignment.availabilityDays
      ? `Available ${days(assignment.availabilityDays)} after assignment`
      : 'Available immediately after assignment',
    Deadline:
      assignment.intent === 'available'
        ? 'No installation deadline (Available assignment)'
        : assignment.deadlineDays
          ? `${days(assignment.deadlineDays)} after availability`
          : 'Intune default (no explicit deadline)',
    'Time zone': assignment.useLocalTime ? 'Device time zone' : 'UTC',
    Filter: assignment.filter
      ? `${assignmentFilters.find((f) => f.id === assignment.filter.id)?.name || 'Unavailable filter'} (${assignment.filter.id}) · ${assignment.filter.mode === 'exclude' ? 'Exclude matching devices' : 'Include matching devices'}`
      : 'No filter',
    Notifications: {
      showAll: 'All notifications',
      showReboot: 'Restart notifications',
      hideAll: 'Hide notifications',
    }[assignment.notifications || 'showAll'],
    'Download priority':
      assignment.deliveryOptimizationPriority === 'foreground'
        ? 'Foreground'
        : 'Background / Intune default',
    'Restart grace': grace
      ? `${flowMinutes(grace.gracePeriodMinutes)} grace · ${flowMinutes(grace.countdownMinutes)} countdown${grace.snoozeMinutes ? ` · ${flowMinutes(grace.snoozeMinutes)} snooze` : ''}`
      : 'Not configured',
  };
}
function flowRetirementEffect(sourceUpdatesOnly, successorUpdatesOnly, retire = true) {
  if (!retire) return 'The previous version keeps its assignments.';
  if (sourceUpdatesOnly === undefined)
    return 'The current source purpose is not available in this application snapshot. Previous assignments are removed only between apps of the same purpose after inheritance is confirmed. An installation source keeps its assignments when it feeds an Update-only app, so new devices still get the app.';
  if (!sourceUpdatesOnly && successorUpdatesOnly)
    return 'The installation app keeps its assignments, so new devices still get the app. Later Update-only versions can retire the previous Update-only version’s assignments once the new ones are confirmed.';
  return sourceUpdatesOnly
    ? 'The previous Update-only version’s assignments are removed once the new ones are confirmed.'
    : 'The previous installation version’s assignments are removed once the new ones are confirmed.';
}
function flowFutureEffect(future, subscription, purpose, patch = false) {
  if (!future) return 'Choose a future update policy before reviewing this deployment.';
  if (future === 'inherit' || future === 'inheritUpdate') {
    const sourceUpdatesOnly = purpose
      ? purpose === 'update' || purpose === 'uploadUpdate' || (purpose === 'upload' && patch)
      : undefined;
    return (
      (future === 'inheritUpdate'
        ? 'Each new version inherits this app’s live Intune assignments, including later target changes, and only updates devices that already have the app. Available assignments become Required. '
        : 'Each new version inherits this app’s live Intune assignments, including changes you make later in Intune. ') +
      flowRetirementEffect(sourceUpdatesOnly, future === 'inheritUpdate' || sourceUpdatesOnly) +
      ' The previous app and package are retained.'
    );
  }
  if (future === 'manual')
    return 'New versions are not checked, built or uploaded automatically. No future assignment inheritance or retirement will run. Existing app assignments are retained.';
  if (future === 'upload')
    return 'New versions are built and uploaded without assignments. No assignment inheritance or previous-version assignment retirement will run. Existing app assignments are retained.';
  if (!subscription?.enabled || subscription.paused)
    return (
      'Current policy remains unchanged. Automatic updates ' +
      (subscription?.paused ? 'remain paused' : 'remain disabled') +
      '; no future assignment inheritance or retirement runs while ' +
      (subscription?.paused ? 'paused' : 'disabled') +
      '.'
    );
  if (subscription.autoPublish && subscription.assignmentMode === 'inherit') {
    const source = state.publication?.find((p) => p.id === subscription.inheritFromPublicationId),
      sourceUpdatesOnly = source ? !!source.updatesOnly : undefined;
    return (
      'Current policy remains unchanged. New versions inherit live Intune assignments' +
      (subscription.inheritanceBehavior === 'updateOnly'
        ? '; Available assignments become Required for devices that already have the app'
        : '') +
      '. ' +
      flowRetirementEffect(
        sourceUpdatesOnly,
        subscription.inheritanceBehavior === 'updateOnly' || sourceUpdatesOnly,
        !!subscription.retirePreviousAssignments,
      )
    );
  }
  return 'Current policy remains unchanged, including saved targets, update rings and retirement settings. This deployment does not enable assignment inheritance or change retirement settings.';
}
/** @param {Partial<import('../types/wire.js').RecipeDto>} draft @param {BrowserCatalogueVariant} [variant] */
async function catalogueDeploymentPreflight(draft, variant) {
  const { recipePreflight } = await whileWaiting(import('./recipe-validation.js'));
  return recipePreflight(draft, variant);
}
/** @param {BrowserRecipe} saved */
function rememberCatalogueProfile(saved) {
  state.recipe = [saved, ...state.recipe.filter((recipe) => recipe.id !== saved.id)];
}
/** @param {Partial<import('../types/wire.js').RecipeDto>} draft
 * @param {{inspectedVersion?: string, variant?: BrowserCatalogueVariant, inspectionOpen?: () => boolean}} [options] */
async function deployCatalogueRecipe(
  draft,
  { inspectedVersion = '', variant, inspectionOpen = () => true } = {},
) {
  const scope = tenantId,
    directoryId = state.tenant.directoryId,
    current = () => scope === tenantId && directoryId === state.tenant.directoryId,
    preflight = await catalogueDeploymentPreflight(draft, variant);
  if (!current() || !inspectionOpen()) return;
  if (preflight.code === 'USER_CONTEXT_UNSUPPORTED_OPTION')
    throw new Error(preflight.issues.find((issue) => issue.field === 'installContext')?.message);
  const configure = (conflict = undefined) => {
    if (!current()) return;
    return applicationForm(
      null,
      draft,
      'customer',
      (saved) => {
        if (current()) return guidedDeploymentForm(saved.id, { setupSaved: true });
      },
      undefined,
      undefined,
      conflict,
    );
  };
  if (preflight.issues.length) return configure();
  let saved;
  try {
    saved = await api(`/tenants/${scope}/recipes`, 'POST', draft);
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);
    if (!current() || !inspectionOpen()) return;
    if (![400, 422].includes(error.status)) throw error;
    await configure();
    if (current()) toast(error.message, true);
    return;
  }
  if (saved.unappliedSettings?.length) {
    if (current() && inspectionOpen()) await configure(saved);
    else reportReusedProfile(saved, scope);
    return;
  }
  if (!current()) return;
  rememberCatalogueProfile(saved);
  if (inspectionOpen())
    await guidedDeploymentForm(saved.id, { setupSaved: true, inspectedVersion });
  return saved;
}
/** @param {string} recipeId
 * @param {{setupSaved?: boolean, inspectedVersion?: string, draft?: { fields: Map<string, string>, checks: Map<string, string[]> }}} [options]
 */
async function guidedDeploymentForm(
  recipeId,
  { setupSaved = false, inspectedVersion = '', draft } = {},
) {
  if (tenantId === 'local') throw Error('Select a connected customer before deploying to Intune.');
  const scope = tenantId,
    directoryId = state.tenant.directoryId,
    request = (path, method = 'GET', body, options) =>
      api(`/tenants/${scope}${path}`, method, body, options),
    current = () => scope === tenantId && directoryId === state.tenant?.directoryId;
  const activeFlow = () =>
    (state.deploymentFlow || []).find(
      (flow) => flow.recipeId === recipeId && ['active', 'attention'].includes(flow.status),
    );
  const existing = activeFlow();
  if (existing) {
    forgetPendingGuidedStart(existing.id);
    return showDeploymentProgress(existing.id);
  }
  const pendingKey = JSON.stringify([currentUser.user, scope, directoryId, recipeId]);
  const companionPerUser =
    state.recipe?.find((recipe) => recipe.id === recipeId)?.installContext === 'user';
  /** @type {GuidedReviewPreview} */
  let preview;
  let directory;
  let lastPurpose = (state.deploymentFlow || [])
    .filter(
      (item) =>
        item.recipeId === recipeId &&
        item.status === 'completed' &&
        !flowUnassignedPurpose(item.purpose),
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]?.purpose;
  const previewPath = `/deployment-flows/preview/${encodeURIComponent(recipeId)}`;
  /** @param {string} [query] */
  const readPreview = (query = '') =>
    /** @type {Promise<GuidedReviewPreview>} */ (request(previewPath + query));
  const savedSetup = () => {
    const name =
      preview?.name || state.recipe?.find((r) => r.id === recipeId)?.name || 'Application';
    modal(
      `<section><h2>Setup saved without deploying</h2><p>${esc(name)} is saved for ${esc(state.tenant.name)}. No deployment was started. Continue from the saved application when you are ready.</p><div class="dialog-footer"><button type="button" id="flow-saved-done">Done</button><button type="button" id="flow-saved-application">Open saved application</button><button type="button" class="primary" id="flow-saved-continue">Continue deployment</button></div></section>`,
    );
    $('#flow-saved-done').onclick = closeModal;
    $('#flow-saved-application').onclick = () => {
      if (!current()) return;
      closeModal();
      location.hash = applicationHref(recipeId);
    };
    $('#flow-saved-continue').onclick = () => {
      if (current()) guidedDeploymentForm(recipeId, { setupSaved });
    };
  };
  modal(
    '<section id="flow-loading"><h2>Deploy to Intune</h2><p role="status">Loading application settings and assignment targets…</p></section>',
    {
      onDismiss: setupSaved
        ? () => {
            if (loading.isConnected && current()) savedSetup();
            else closeModal();
          }
        : undefined,
    },
  );
  const loading = $('#flow-loading');
  const stillCurrent = modalCheckpoint(true);
  try {
    [preview, directory] = await Promise.all([
      readPreview(lastPurpose === 'update' ? '?purpose=update' : ''),
      /** @type {Promise<BrowserApiResult<`/tenants/${string}/groups`>>} */ (request('/groups')),
      loadAssignmentFilters(),
    ]);
    if (
      lastPurpose !== 'update' &&
      !preview.currentTargets?.length &&
      !preview.coverage?.install?.currentSource &&
      preview.coverage?.update?.currentSource
    ) {
      const updatePreview = await readPreview('?purpose=update');
      if (updatePreview.currentTargets) {
        preview = updatePreview;
        lastPurpose = 'update';
      }
    }
  } catch (caughtError) {
    const e = /** @type {BrowserServiceError} */ (caughtError);

    if (!stillCurrent() || !loading.isConnected || !current()) return;
    loading.innerHTML = `<h2>Deployment unavailable</h2><p role="alert">${esc(e.message)}</p><button id="flow-load-retry">Try again</button>`;
    $('#flow-load-retry')?.addEventListener('click', () =>
      guidedDeploymentForm(recipeId, { setupSaved, inspectedVersion, draft }),
    );
    return;
  }
  if (!stillCurrent() || !loading.isConnected || !current()) return;
  state.group = directory.groups;
  state.groupSync = directory.sync;
  const knownFlows = state.deploymentFlow || [];
  const knownIds = new Set(knownFlows.map((flow) => flow.id));
  for (const [key, pending] of pendingGuidedStarts)
    if (knownIds.has(pending.data.requestId) || Date.now() - pending.at >= pendingGuidedStartMaxAge)
      pendingGuidedStarts.delete(key);
  const unresolved = pendingGuidedStarts.get(pendingKey);
  if (unresolved) draft = unresolved.draft;
  const active = activeFlow();
  if (active) return showDeploymentProgress(active.id);
  const initialBlocker = unresolved ? null : preview.deploymentBlocker;
  if (initialBlocker) {
    const blocker =
      flowBlockingOperation(recipeId, initialBlocker, preview.blockerDetails) ||
      (/\bversion transition\b/i.test(initialBlocker)
        ? { href: '#transitions', label: 'Open version transitions' }
        : null);
    const close = setupSaved ? savedSetup : closeModal;
    modal(
      `<section class="guided-blocked"><h2>Deploy ${esc(preview.name)}</h2><p class="muted">${esc(state.tenant.name)} · Deployment</p><div class="flow-blocker" role="alert"><strong>Deployment blocked</strong><p>${esc(initialBlocker)}</p>${blocker?.href ? `<a id="flow-blocker-action" href="${esc(blocker.href)}">${esc(blocker.label)}</a>` : blocker?.run ? `<button type="button" id="flow-blocker-action">${esc(blocker.label)}</button>` : ''}</div><div class="dialog-footer"><button type="button" id="flow-blocker-recheck" class="footer-secondary">Check blocker again</button><button type="button" id="flow-close">Close</button></div></section>`,
      { onDismiss: close },
    );
    $('#flow-close').onclick = close;
    const blockerAction = $('#flow-blocker-action');
    if (blockerAction)
      blockerAction.onclick = blocker.href ? closeModal : () => perform(blocker.run);
    const recheck = /** @type {HTMLButtonElement} */ ($('#flow-blocker-recheck'));
    recheck.onclick = () =>
      perform(async () => {
        recheck.disabled = true;
        try {
          await refresh();
          if (recheck.isConnected && $('#modal').open && current())
            await guidedDeploymentForm(recipeId, { setupSaved, inspectedVersion, draft });
        } finally {
          recheck.disabled = false;
        }
      });
    return;
  }
  const defaults = flowTargetDefaults(
    preview,
    preview.patch || (lastPurpose === 'update' && preview.currentTargets) ? 'update' : 'required',
  );
  const defaultFuture = preview.subscription
    ? 'keep'
    : preview.defaultFuture === 'keep-up-to-date' && !preview.futureConflicts?.inherit
      ? 'inherit'
      : '';
  modal(
    `<section class="guided-deployment delivery-dialog"><header class="delivery-dialog-header"><h2>Deploy ${esc(preview.name)}</h2><p class="muted">${esc(state.tenant.name)} · ${esc(preview.publisher)} · ${esc(preview.architecture)}${preview.release?.version || preview.version ? ' · ' + esc(preview.release?.version || preview.version) : ''}</p><ol class="flow-stepper" aria-label="Deployment stages"><li class="current" id="flow-step-target" aria-current="step"><span aria-hidden="true">1</span>Deployment choices</li><li id="flow-step-review"><span aria-hidden="true">2</span>Review &amp; deploy</li></ol></header><form id="guided-form"><div class="delivery-dialog-body"><section id="flow-choices"><div class="flow-choice-controls">${preview.patch ? '<p class="notice">This is an update patch, so it only updates devices that already have the product.</p>' : ''}${defaults.partial ? '<p class="notice">Some existing assignments use another intent or target type. Review the groups and intent for this deployment.</p>' : ''}<fieldset class="purpose-options"><legend>How should people receive this app?</legend>${Object.entries(
      flowPurposeNames,
    )
      .filter(([value]) => !preview.patch || ['update', 'upload'].includes(value))
      .map(
        ([value, label]) =>
          `<label><input type="radio" name="purpose" value="${value}" ${value === defaults.purpose ? 'checked' : ''}><span><strong>${label}</strong><small>${{ required: 'Install automatically for selected targets.', available: 'Let users install it from Company Portal.', update: 'Upgrade older installations. Do not install on new devices.', upload: preview.patch ? 'Create the unassigned update-only patch.' : 'Create the installation app without assigning it.', uploadUpdate: 'Publish an update for existing installations. Assign it later in Intune.' }[value]}</small></span></label>`,
      )
      .join(
        '',
      )}</fieldset><div class="field-grid flow-policy-fields"><label id="flow-target-field">Assign to<select name="target"><option value="groups">Selected groups</option><option value="allUsers" ${defaults.target === 'allUsers' ? 'selected' : ''}>All Users</option><option value="allDevices" ${defaults.target === 'allDevices' ? 'selected' : ''}>All Devices</option></select><small id="flow-target-hint">Select groups from this customer.</small></label><label>Future updates <span id="flow-future-required" class="flow-required">Required</span><select name="future"><option value="" ${defaultFuture ? '' : 'selected'}>Choose future update policy</option>${flowFutureOptions(preview, defaultFuture)}</select><small id="flow-future-hint">Choose how later versions are handled</small>${flowFutureWarnings(preview.futureConflicts)}</label></div><div id="flow-companion" class="flow-companion" hidden></div><section id="flow-targets"><div class="actions"><button type="button" class="quiet-action" id="flow-sync-groups">Refresh groups</button><span class="muted" id="flow-group-status" role="status"></span></div><div class="flow-group-pickers" id="flow-group-pickers"><div id="flow-included">${groupPickerMarkup('groupIds', 'Included groups', draft ? draft.checks.get('groupIds') : defaults.groups)}</div><section class="flow-exclusions" aria-label="Exclusions"><div id="flow-excluded">${groupPickerMarkup('excludeGroupIds', 'Excluded groups', draft ? draft.checks.get('excludeGroupIds') : defaults.exclusions)}</div><p class="muted">Exclusions apply across all assignments for this app. Match user exclusions to user targets and device exclusions to device targets.</p></section></div><details><summary>Delivery settings</summary><div class="field-grid">${assignmentTimingFields({}, 'control', '<label>Deadline after availability (days)<input name="deadlineDays" type="number" min="0" max="90" value="0"><small>0 uses the Intune default. Only used for Required assignments.</small></label>')}</div>${assignmentControlFields()}</details></section><details><summary>Package settings</summary><p>Uses ${esc(preview.branding)} branding and the application’s saved PSADT settings. A matching verified package can be reused; changed packaging settings require a new build.</p><button type="button" id="flow-customize">Customize application</button></details></div><aside class="flow-summary" aria-labelledby="flow-summary-heading"><h3 id="flow-summary-heading">This deployment</h3><dl id="flow-assignment-summary" class="flow-facts"></dl></aside></section><section id="flow-review" hidden><div id="flow-review-facts" class="flow-review-layout"></div><p class="muted">Device installation results arrive separately.</p></section></div><div class="dialog-footer"><p id="flow-error" class="error-text" role="alert" tabindex="-1" hidden></p><button type="button" id="flow-recovery-action" class="primary" hidden></button><p id="flow-submit-reason" class="muted" role="status"></p><button type="button" id="flow-back" hidden>Back</button><button type="button" id="flow-close">${setupSaved ? 'Close without deploying' : 'Cancel'}</button><button type="submit" class="primary" id="flow-submit" aria-describedby="flow-submit-reason">Review deployment</button></div></form></section>`,
    { wide: true, onDismiss: () => cancelSetup() },
  );
  const form = $('#guided-form'),
    error = $('#flow-error'),
    submit = $('#flow-submit'),
    recoveryAction = /** @type {HTMLButtonElement} */ ($('#flow-recovery-action'));
  let requestId = unresolved?.data.requestId || crypto.randomUUID(),
    reviewed = false,
    busy = false,
    retryReady = false,
    pendingStart = unresolved?.data || null,
    replaceOtherLines = !!pendingStart?.replaceOtherLines;
  /** @type {FlowCompanion | undefined} */
  let companion = preview.companion,
    // 'idle' until asked, 'loading' while the read is in flight, 'known' once the field arrived or is definitively absent.
    companionState = preview.companion ? 'known' : 'idle',
    companionReadFailed = false;
  const alive = () => form.isConnected && $('#modal').open && current();
  const companionBox = () =>
    /** @type {HTMLInputElement | undefined} */ (/** @type {any} */ (form.elements).companion);
  const companionShown = (purpose, future) =>
    purpose === 'available' && ['inherit', 'keep'].includes(future);
  const companionOffered = () => !!(companion && !companion.present && companion.recommended);
  let renderedCompanion;
  const renderCompanionChoice = () => {
    const host = $('#flow-companion');
    if (!host) return;
    const offered = companionOffered();
    const draftMode = /** @type {CompanionTargets['mode'] | undefined} */ (
      draft?.checks.get('companionTargetMode')?.[0]
    );
    const draftTargets = draftMode && {
      mode: draftMode,
      groupIds: draft.checks.get(companionIncludedPicker),
      excludeGroupIds: draft.checks.get(companionExcludedPicker),
    };
    const markup = !companion
      ? ''
      : offered
        ? `<label class="check-row"><input type="checkbox" name="companion" checked><strong>Also keep Company Portal installs up to date</strong></label>${companionChoiceMarkup(draftTargets, undefined, companionPerUser)}`
        : companion.present
          ? `<p class="muted">Company Portal installs are already kept up to date by an update-only companion. ${companionTargetChoiceLocked}</p>`
          : companion.reason
            ? `<p class="muted">${esc(companion.reason)}</p>`
            : '';
    if (renderedCompanion === markup) return;
    renderedCompanion = host.innerHTML = markup;
    const chooser = /** @type {HTMLElement} */ (host.querySelector('[data-companion-choice]'));
    if (chooser)
      bindCompanionChoice(chooser, () => {
        markModalEdited();
        update();
      });
  };
  const loadCompanion = async () => {
    companionState = 'loading';
    let latest;
    companionReadFailed = false;
    try {
      const future = form.elements.future.value;
      latest = await readPreview('?purpose=available' + (future ? '&future=' + future : ''));
    } catch (caught) {
      // Without the field no companion is offered. A 404 means the feature does not exist here;
      // any other failure is reported in the review. Either way the request says companion: false.
      companionReadFailed = /** @type {BrowserServiceError} */ (caught).status !== 404;
    }
    if (!alive()) return;
    companion = latest?.companion;
    companionState = 'known';
    renderCompanionChoice();
    update();
    // A review that was drawn before the answer arrived is drawn again, so it shows what will be sent.
    if (reviewed && !pendingStart) renderReview(value());
  };
  const value = () => {
    const purpose = form.elements.purpose.value,
      target = form.elements.target.value,
      data = new FormData(form),
      addCompanion =
        companionOffered() &&
        companionShown(purpose, form.elements.future.value) &&
        !!companionBox()?.checked;
    return {
      recipeId,
      revision: preview.revision,
      requestId,
      purpose,
      future: form.elements.future.value,
      ...(form.elements.future.value === 'manual' && preview.release?.version
        ? { releaseVersion: preview.release.version }
        : {}),
      ...(preview.coverage ? { replaceOtherLines: replaceOtherLines } : {}),
      ...(companion || purpose === 'available' ? { companion: addCompanion } : {}),
      ...(addCompanion ? { companionTargets: readCompanionTargets($('#flow-companion')) } : {}),
      ...(flowUnassignedPurpose(purpose)
        ? {}
        : {
            assignment: {
              ...readAssignmentControls(form),
              target,
              groupIds: target === 'groups' ? data.getAll('groupIds') : [],
              excludeGroupIds: data.getAll('excludeGroupIds'),
              intent: purpose === 'available' ? 'available' : 'required',
              deadlineDays: purpose === 'available' ? 0 : Number(form.elements.deadlineDays.value),
            },
          }),
    };
  };
  const update = () => {
    const purpose = form.elements.purpose.value;
    /** @type {HTMLButtonElement} */ (
      form.elements.target.querySelector('[value=allDevices]')
    ).disabled = purpose === 'available';
    if (purpose === 'available' && form.elements.target.value === 'allDevices')
      form.elements.target.value = 'groups';
    const all = form.elements.target.value !== 'groups';
    $('#flow-targets').hidden = flowUnassignedPurpose(purpose);
    $('#flow-target-field').hidden = flowUnassignedPurpose(purpose);
    $('#flow-included').hidden = all;
    /** @type {NodeListOf<HTMLInputElement>} */ (form.querySelectorAll('[name=groupIds]')).forEach(
      (el) => (el.disabled = all || flowUnassignedPurpose(purpose)),
    );
    form.elements.deadlineDays.disabled = purpose === 'available' || flowUnassignedPurpose(purpose);
    // Without an assignment these settings are out of sight and must not stop the review.
    /** @type {NodeListOf<HTMLInputElement>} */ (
      form.querySelectorAll('[name^="control-"]')
    ).forEach((el) => (el.disabled = flowUnassignedPurpose(purpose)));
    $('#flow-target-hint').textContent =
      form.elements.target.value === 'allUsers'
        ? 'All licensed users in this Intune customer. App requirements and exclusions still apply.'
        : form.elements.target.value === 'allDevices'
          ? 'All managed devices in this customer. Company Portal availability requires user targeting.'
          : 'Select groups from this customer.';
    const future = form.elements.future.value;
    if (purpose === 'available' && companionState === 'idle') loadCompanion();
    const companionPending = purpose === 'available' && companionState === 'loading';
    const companionHost = $('#flow-companion'),
      data = value();
    if (companionHost) {
      companionHost.hidden = !(
        companion &&
        companionShown(purpose, future) &&
        (companionOffered() || companion.present || companion.reason)
      );
      const chooser = /** @type {HTMLElement} */ (
        companionHost.querySelector('[data-companion-choice]')
      );
      if (chooser) chooser.hidden = !data.companion;
      if (data.companionTargets)
        syncCompanionTargets(
          companionHost,
          data.companionTargets,
          companionPlannedTargets(data.companionTargets, data.assignment),
        );
    }
    $('#flow-future-hint').textContent = future
      ? 'Review the assignment effects before deploying'
      : 'Choose how later versions are handled';
    $('#flow-future-required').hidden = !!future;
    const reason =
      (!pendingStart && preview.deploymentBlocker) ||
      (!flowFutureChoices.includes(future)
        ? 'Choose a future update policy before reviewing this deployment.'
        : companionPending
          ? 'Checking Company Portal update coverage…'
          : '');
    const companionError = companionTargetError(data.companionTargets);
    $('#flow-submit-reason').textContent = reason;
    $('#flow-submit-reason').hidden = !reason;
    submit.setAttribute(
      'aria-describedby',
      companionError && !reason ? 'companion-validation' : 'flow-submit-reason',
    );
    submit.disabled = busy || !!reason || !!companionError;
    submit.hidden = !recoveryAction.hidden;
    const facts = flowAssignmentFacts(data.assignment, purpose);
    $('#flow-assignment-summary').innerHTML = flowFactsMarkup({
      Version:
        preview.release?.version ||
        preview.version ||
        inspectedVersion ||
        'Checked before packaging',
      Intent: flowPurposeNames[purpose],
      Included: facts['Included groups'] || 'None — upload only',
      Excluded: facts['Excluded groups'] || 'None',
      Availability: facts.Availability || 'Not applicable',
      Deadline: facts.Deadline || 'Not applicable',
      'Restart grace': facts['Restart grace'] || 'Not applicable',
      'Future updates': flowFutureNames[future] || 'Not chosen yet',
    });
  };
  const showError = (message) => {
    error.textContent = message;
    error.hidden = false;
    error.focus();
  };
  const controls = () =>
    /** @type {NodeListOf<HTMLInputElement | HTMLSelectElement>} */ (
      form.querySelectorAll('input[name], select[name]')
    );
  const emptyGroupHint = 'No synced groups. Use Refresh groups to check this customer’s directory.';
  bindGroupPickers(form, emptyGroupHint);
  const refreshGroups = /** @type {HTMLButtonElement} */ ($('#flow-sync-groups'));
  refreshGroups.onclick = async () => {
    if (refreshGroups.disabled || !alive()) return;
    refreshGroups.disabled = true;
    const status = $('#flow-group-status');
    status.textContent = 'Refreshing groups…';
    try {
      const result =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/groups/sync`>>} */ (
          request('/groups/sync', 'POST', {})
        );
      if (!alive()) return;
      const selected = (name) =>
        Array.from(
          /** @type {NodeListOf<HTMLInputElement>} */ (
            form.querySelectorAll(`[name="${name}"]:checked`)
          ),
          (input) => input.value,
        );
      state.group = result.groups;
      state.groupSync = result.sync;
      $('#flow-included').innerHTML = groupPickerMarkup(
        'groupIds',
        'Included groups',
        selected('groupIds'),
      );
      $('#flow-excluded').innerHTML = groupPickerMarkup(
        'excludeGroupIds',
        'Excluded groups',
        selected('excludeGroupIds'),
      );
      bindGroupPickers($('#flow-group-pickers'), emptyGroupHint);
      status.textContent = result.groups.length
        ? `${consoleCount(result.groups.length, 'group')} available.`
        : 'No groups were returned for this customer.';
      update();
    } catch (caught) {
      if (alive())
        status.textContent = 'Group refresh failed. ' + /** @type {Error} */ (caught).message;
    } finally {
      if (refreshGroups.isConnected) refreshGroups.disabled = false;
    }
  };
  renderCompanionChoice();
  if (draft) {
    for (const control of controls()) {
      if (control instanceof HTMLInputElement && ['checkbox', 'radio'].includes(control.type)) {
        const saved = draft.checks.get(control.name);
        if (
          control.type === 'checkbox' ||
          (saved &&
            Array.from(form.querySelectorAll('[name=purpose]')).some((item) =>
              saved.includes(/** @type {HTMLInputElement} */ (item).value),
            ))
        )
          control.checked = saved?.includes(control.value) ?? false;
      } else {
        const saved = draft.fields.get(control.name);
        if (
          saved !== undefined &&
          (!(control instanceof HTMLSelectElement) ||
            Array.from(control.options).some((option) => option.value === saved))
        )
          control.value = saved;
      }
    }
  }
  form.addEventListener('input', update);
  recoveryAction.hidden = true;
  update();
  const cancelSetup = () => {
    if (busy || !alive()) return;
    if (pendingStart) return closeModal();
    if (!setupSaved) return closeModal();
    savedSetup();
  };
  $('#flow-close').onclick = cancelSetup;
  const captureDraft = () => {
    const fields = /** @type {Map<string, string>} */ (new Map());
    const checks = /** @type {Map<string, string[]>} */ (new Map());
    for (const control of controls()) {
      if (control instanceof HTMLInputElement && ['checkbox', 'radio'].includes(control.type)) {
        if (control.checked)
          checks.set(control.name, [...(checks.get(control.name) || []), control.value]);
      } else fields.set(control.name, control.value);
    }
    const companionHost = $('#flow-companion');
    for (const picker of [companionIncludedPicker, companionExcludedPicker])
      checks.set(picker, companionGroupIds(companionHost, picker));
    return { fields, checks };
  };
  $('#flow-customize').onclick = () => {
    if (busy || pendingStart || !alive()) return;
    const choices = captureDraft();
    // A fresh preview supplies version evidence after visiting the editor.
    const resume = (id = recipeId) => {
      if (current())
        return guidedDeploymentForm(id, {
          setupSaved,
          draft: choices,
        });
    };
    return applicationForm(recipeId, undefined, 'customer', (saved) => resume(saved.id), resume);
  };
  const setReview = (on) => {
    reviewed = on;
    $('#flow-choices').hidden = on;
    $('#flow-review').hidden = !on;
    $('#flow-back').hidden = !on;
    $('#flow-step-target').classList.toggle('current', !on);
    $('#flow-step-review').classList.toggle('current', on);
    $('#flow-step-target').removeAttribute('aria-current');
    $('#flow-step-review').removeAttribute('aria-current');
    $(on ? '#flow-step-review' : '#flow-step-target').setAttribute('aria-current', 'step');
    submit.textContent = on ? 'Start deployment' : 'Review deployment';
  };
  const editChoices = () => {
    if (busy || pendingStart) return;
    clearRecovery();
    error.hidden = true;
    setReview(false);
    if (preview.deploymentBlocker) offerBlocker(preview.deploymentBlocker, preview.blockerDetails);
    update();
    /** @type {HTMLInputElement} */ (form.querySelector('[name=purpose]:checked'))?.focus();
  };
  $('#flow-back').onclick = editChoices;
  function clearRecovery() {
    recoveryAction.hidden = true;
    recoveryAction.onclick = null;
  }
  function offerRecovery(label, run) {
    recoveryAction.textContent = label;
    recoveryAction.hidden = false;
    recoveryAction.onclick = run;
  }
  const renderReview = (data, checkingCoverage = false) => {
    const recipe = state.recipe?.find((r) => r.id === recipeId);
    const facts = {
      Customer: state.tenant.name,
      Application: preview.name,
      Profile: recipe?.profileName || 'Default',
      Source: recipe
        ? ({
            evergreen: 'Evergreen',
            winget: 'WinGet',
            github: 'GitHub Releases',
            manual: 'Manual',
            custom: 'Custom',
          }[recipe.source] || recipe.source) +
          (recipe.wingetId || recipe.evergreenName
            ? ' · ' + (recipe.wingetId || recipe.evergreenName)
            : '')
        : 'Not available in the current application snapshot',
      'Installation context': recipe
        ? recipe.installContext === 'user'
          ? 'User'
          : 'System'
        : 'Not available in the current application snapshot',
      Architecture: preview.architecture || recipe?.architecture || 'Unknown',
      'Available version':
        preview.release?.version ||
        preview.version ||
        (inspectedVersion
          ? `${inspectedVersion} from catalogue inspection; source checked again before packaging`
          : 'Not checked — source discovery runs before the build'),
      Action: flowPurposeNames[data.purpose],
      ...flowAssignmentFacts(data.assignment, data.purpose),
      Package:
        preview.packageAction === 'reuse'
          ? 'Reuse if the discovered version and packaging settings still match.'
          : 'Build with the current application and PSADT settings.',
      Branding: preview.branding,
      'Current policy':
        automationDescription(preview.subscription) +
        (preview.subscription?.paused ? ' · Paused' : ''),
      'Proposed policy':
        data.future === 'keep'
          ? 'Keep the current update policy unchanged'
          : flowFutureNames[data.future],
      'Future assignment effects': flowFutureEffect(
        data.future,
        preview.subscription,
        data.purpose,
        preview.patch,
      ),
    };
    const decisive = [
      'Action',
      'Targets',
      'Included groups',
      'Excluded groups',
      'Assignments',
      'Current policy',
      'Proposed policy',
      'Future assignment effects',
    ];
    const effects = flowFactsMarkup(
      Object.fromEntries(decisive.filter((key) => key in facts).map((key) => [key, facts[key]])),
    );
    const context = flowFactsMarkup(
      Object.fromEntries(Object.entries(facts).filter(([key]) => !decisive.includes(key))),
    );
    const otherLine =
      data.purpose === 'update' ||
      data.purpose === 'uploadUpdate' ||
      (data.purpose === 'upload' && preview.patch) ||
      data.future === 'inheritUpdate'
        ? preview.coverage?.install
        : preview.coverage?.update;
    const canReplace =
      otherLine?.currentSource && ['inherit', 'inheritUpdate'].includes(data.future);
    if (!canReplace) replaceOtherLines = false;
    const companionChoice = data.companionTargets || { mode: 'available' };
    $('#flow-review-facts').innerHTML =
      '<section><h3>What will happen</h3><dl id="flow-review-effects" class="flow-facts">' +
      effects +
      '</dl>' +
      (checkingCoverage
        ? '<p role="status">Checking update coverage for this deployment…</p>'
        : flowCoverageMarkup(preview.coverage, preview.release?.version || preview.version)) +
      (data.companion
        ? `<div class="flow-companion-review">${companionSummarySection(
            companionPlannedTargets(companionChoice, data.assignment),
            'Update-only companion',
            false,
            companionConsequence(companionChoice.mode, companionPerUser),
          )}</div>`
        : '') +
      (data.purpose === 'available' && companionReadFailed && !companion
        ? '<p class="notice" id="flow-companion-unchecked">Company Portal update coverage could not be checked; you can add the update-only companion later from the application page.</p>'
        : '') +
      (canReplace
        ? `<label id="flow-replace-lines" class="check-row"><input type="checkbox" name="replaceOtherLines" ${replaceOtherLines ? 'checked' : ''} ${pendingStart || busy ? 'disabled' : ''}>Replace the other assignment source in the update policy${replaceOtherLines ? '' : ' (kept by default)'}</label>`
        : '') +
      '</section><section class="flow-context"><h3>Deployment context</h3><dl id="flow-review-context" class="flow-facts">' +
      context +
      '</dl></section>';
  };

  const reviewQuery = (data) =>
    '?' +
    new URLSearchParams({
      purpose: data.purpose,
      future: data.future,
      ...(data.replaceOtherLines ? { replaceOtherLines: 'true' } : {}),
      ...companionTargetQuery(data.companionTargets),
    });
  const refreshReview = async (data, message = '') => {
    const latest = await readPreview(reviewQuery(data));
    if (!alive()) return;
    preview = latest;
    if (data.purpose === 'available') {
      companion = latest.companion;
      companionState = 'known';
      renderCompanionChoice();
    }
    inspectedVersion = '';
    renderReview(value());
    if (message) showError(message);
    if (preview.deploymentBlocker) {
      if (!message) showError(preview.deploymentBlocker);
      offerBlocker(preview.deploymentBlocker, preview.blockerDetails);
    } else if (
      (preview.patch && ['required', 'available'].includes(data.purpose)) ||
      preview.futureConflicts?.[data.future]
    ) {
      offerRecovery('Edit deployment choices', editChoices);
    }
  };
  const reloadReview = async (data, message) => {
    try {
      await refreshReview(data, message);
    } catch (caught) {
      if (!alive()) return;
      showError(message + ' ' + /** @type {Error} */ (caught).message);
      offerRecovery('Reload deployment review', () => retryReview(data, message));
    }
  };
  const retryReview = async (data, message) => {
    if (busy) return;
    busy = true;
    recoveryAction.disabled = true;
    const choice = /** @type {HTMLInputElement} */ ($('#flow-replace-lines input'));
    if (choice) choice.disabled = true;
    try {
      clearRecovery();
      await reloadReview(data, message);
    } finally {
      busy = false;
      if (alive()) {
        recoveryAction.disabled = false;
        syncStartControls();
      }
    }
  };
  function offerBlocker(message, details) {
    const operation = flowBlockingOperation(recipeId, message, details);
    if (operation?.href) {
      offerRecovery(operation.label, () => {
        closeModal();
        location.hash = operation.href;
      });
    } else if (operation?.run) offerRecovery(operation.label, () => perform(operation.run));
    else
      offerRecovery('Check blocker again', async () => {
        if (busy) return;
        busy = true;
        recoveryAction.disabled = true;
        try {
          await refresh();
          if (!alive()) return;
          const currentOperation = flowBlockingOperation(recipeId, message, details);
          if (currentOperation) offerBlocker(message, details);
          else {
            clearRecovery();
            await reloadReview(value(), '');
          }
        } catch (caught) {
          if (alive()) showError(/** @type {Error} */ (caught).message);
        } finally {
          busy = false;
          if (alive()) {
            recoveryAction.disabled = false;
            update();
          }
        }
      });
  }
  async function identifyRefusedOperation(data, message, details) {
    if (!flowBlockingOperation(recipeId, message, details)) {
      try {
        const currentPreview = await readPreview(reviewQuery(data));
        details = currentPreview.blockerDetails || details;
      } catch {
        // The refusal is already definitive. A failed lookup leaves its review and retry action available.
      }
    }
    if (alive()) offerBlocker(message, details);
  }
  function syncStartControls() {
    $('#flow-back').disabled = !!pendingStart || busy;
    $('#flow-close').textContent = pendingStart
      ? 'Close'
      : setupSaved
        ? 'Close without deploying'
        : 'Cancel';
    submit.textContent = pendingStart
      ? retryReady
        ? 'Retry deployment'
        : 'Check deployment status'
      : reviewed
        ? 'Start deployment'
        : 'Review deployment';
    const choice = /** @type {HTMLInputElement} */ ($('#flow-replace-lines input'));
    if (choice) choice.disabled = !!pendingStart || busy;
    update();
  }
  const checkOriginalStatus = async () => {
    busy = true;
    syncStartControls();
    try {
      const { flow } = await readDeploymentFlow(request, pendingStart.requestId);
      if (!alive()) return;
      if (flow) {
        pendingGuidedStarts.delete(pendingKey);
        await showDeploymentProgress(flow.id);
      } else {
        retryReady = true;
        showError(
          'No deployment is recorded for this request yet. Retry deployment to reuse the original request safely.',
        );
      }
    } catch (caught) {
      if (!alive()) return;
      retryReady = true;
      showError(
        /** @type {Error} */ (caught).message +
          ' Retry deployment to reuse the original request safely.',
      );
    } finally {
      busy = false;
      if (alive()) syncStartControls();
    }
  };
  const start = async (data) => {
    busy = true;
    retryReady = false;
    submit.disabled = true;
    $('#flow-back').disabled = true;
    submit.textContent = 'Starting deployment…';
    error.hidden = true;
    const saved = { data, draft: captureDraft(), at: Date.now() };
    pendingGuidedStarts.set(pendingKey, saved);
    try {
      let plan;
      try {
        plan = await /** @type {Promise<BrowserFlow>} */ (
          request('/deployment-flows', 'POST', data, { signal: AbortSignal.timeout(30000) })
        );
      } catch (caught) {
        const e = /** @type {BrowserServiceError} */ (caught);
        const refused = e.status >= 400 && e.status < 500;
        if (refused) pendingGuidedStarts.delete(pendingKey);
        if (!alive()) return;
        const message = e.message || 'The deployment request could not be confirmed';
        if (refused) {
          pendingStart = null;
          requestId = crypto.randomUUID();
          showError(message);
          if (['REVIEW_STALE', 'RELEASE_CHANGED'].includes(e.code))
            await reloadReview(data, message);
          else if (['DEPLOYMENT_BLOCKED', 'IN_PROGRESS'].includes(e.code))
            await identifyRefusedOperation(data, e.original || message, e.details);
          else if (e.code === 'VALIDATION_FAILED')
            offerRecovery('Edit deployment choices', editChoices);
        } else {
          pendingStart = data;
          showError(
            `${message}${/[.!?]$/.test(message.trimEnd()) ? '' : '.'} Deployment outcome is unknown and may already be running. Check deployment status before starting another deployment.`,
          );
        }
        return;
      }
      pendingStart = null;
      pendingGuidedStarts.delete(pendingKey);
      if (!alive()) return;
      try {
        await showDeploymentProgress(plan.id);
      } catch (caught) {
        if (!alive()) return;
        showError('Deployment started. ' + /** @type {Error} */ (caught).message);
        offerRecovery('Open deployment progress', () =>
          perform(() => showDeploymentProgress(plan.id)),
        );
      }
    } finally {
      busy = false;
      if (alive()) syncStartControls();
    }
  };
  form.addEventListener('change', async (event) => {
    const control = /** @type {HTMLInputElement} */ (event?.target);
    if (['purpose', 'future'].includes(control?.name)) replaceOtherLines = false;
    if (control?.name !== 'replaceOtherLines') return update();
    if (pendingStart || busy || !recoveryAction.hidden) return;
    replaceOtherLines = control.checked;
    await retryReview(value(), '');
    if (alive()) $('#flow-replace-lines input')?.focus({ preventScroll: true });
  });
  if (pendingStart) {
    setReview(true);
    renderReview(pendingStart);
    showError(
      'Deployment outcome is unknown and may already be running. Check the original request to continue.',
    );
    syncStartControls();
  }

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy || !alive() || !recoveryAction.hidden) return;
    if (pendingStart) return retryReady ? start(pendingStart) : checkOriginalStatus();
    error.hidden = true;
    const data = value();
    if (data.purpose === 'available' && companionState !== 'known') return;
    if (data.assignment?.target === 'groups' && !data.assignment.groupIds.length)
      return showError('Select an included group, All Users or All Devices.');
    if (data.assignment?.groupIds.some((id) => data.assignment.excludeGroupIds.includes(id)))
      return showError('A group cannot be both included and excluded.');
    const companionError = companionTargetError(data.companionTargets);
    if (companionError) return showError(companionError);
    if (!flowFutureChoices.includes(data.future))
      return showError('Choose a future update policy before reviewing this deployment.');
    if (preview.futureConflicts?.[data.future])
      return showError(preview.futureConflicts[data.future]);
    if (reviewed) return start(data);
    setReview(true);
    renderReview(data, Boolean(preview.coverage));
    $('#flow-review h3').tabIndex = -1;
    $('#flow-review h3').focus();
    if (preview.coverage || (data.purpose === 'available' && companion))
      await retryReview(data, '');
  };
}
/** @typedef {Omit<BrowserFlow, 'jobs' | 'tasks'> & {jobs: string[], tasks?: Pick<BrowserJob, 'id' | 'kind' | 'status'>[], finishedAt?: string, publicationId?: string, future?: string, code?: string, error?: string}} DeploymentProgressPlan */
/** @typedef {BrowserJob & {payload?: {release?: {version?: string}}, result?: {version?: string}}} DeploymentProgressJob */

const flowProgressIntents = {
  required: 'Required',
  available: 'Available',
  update: 'Update only',
  upload: 'Upload only',
  uploadUpdate: 'Upload update-only app without assignments',
};
const flowProgressStates = {
  waiting: ['Waiting', ''],
  queued: ['Waiting to start', ''],
  running: ['In progress', '•'],
  finishing: ['Finishing step', '•'],
  done: ['Completed', '✓'],
  attention: ['Needs attention', '!'],
  stopped: ['Cancelled', '■'],
};
const flowProgressRecovery = {
  review: {
    id: 'flow-review-current',
    label: 'Review current settings',
    detail: 'Reviewing again cancels remaining steps and keeps completed packages and uploads.',
  },
  package: {
    id: 'flow-review-package',
    label: 'Review completed package',
    detail:
      'Review the package to update the existing Intune app or publish it separately. This cancels the remaining steps.',
  },
  verify: {
    id: 'flow-verify-upload',
    label: 'Verify now',
    detail: 'Find and verify the existing Intune upload before continuing.',
  },
  resume: { id: 'flow-resume', label: 'Continue deployment', detail: '' },
};

/** @param {DeploymentProgressPlan} plan @param {DeploymentProgressJob[]} jobs */
function flowProgressSteps(plan, jobs) {
  const keys = Object.keys(flowStepNames);
  const checkpoint = keys.indexOf(plan.step);
  return keys
    .filter((key) => key !== 'assign' || plan.assignment)
    .map((key, index) => {
      const earlier = jobs.filter((job) => job.kind === key),
        job = earlier.pop();
      let status = 'waiting';
      if (plan.status === 'completed' || index < checkpoint) status = 'done';
      else if (plan.status === 'cancelled') status = 'stopped';
      else if (index === checkpoint)
        status =
          plan.status === 'attention'
            ? 'attention'
            : job?.status === 'running'
              ? 'running'
              : job && job.status !== 'queued'
                ? 'finishing'
                : 'queued';
      return {
        key,
        label: flowStepNames[key],
        job,
        earlier,
        status,
        current: index === checkpoint && ['active', 'attention'].includes(plan.status),
      };
    });
}

/** @param {DeploymentProgressPlan} plan @param {ReturnType<typeof flowProgressSteps>[number]} [step] */
function flowProgressOutcome(plan, step) {
  if (plan.status === 'completed') {
    const future = flowFutureNames[plan.future] || 'Not recorded';
    const summary = plan.assignment
      ? 'Assignments saved to Intune. Device results appear as devices report.'
      : 'App uploaded and verified in Intune. No assignments were created.';
    let facts = { 'Future updates': future };
    if (plan.assignment) {
      const assignment = flowAssignmentFacts(plan.assignment, plan.purpose);
      const targets = {
        allDevices: 'All managed devices',
        allUsers: 'All licensed users',
        groups: 'Selected groups',
      }[plan.assignment.target];
      facts = {
        Targets: plan.assignment.filter ? targets + ' · ' + assignment.Filter : targets,
        Included: assignment['Included groups'],
        Excluded: assignment['Excluded groups'],
        Intent: assignment.Intent,
        Availability: assignment.Availability + ' · ' + assignment['Time zone'],
        Deadline: assignment.Deadline,
        'Restart grace': assignment['Restart grace'],
        ...facts,
      };
    }
    return (
      '<p class="flow-outcome flow-outcome-success"><span aria-hidden="true">✓</span>' +
      summary +
      '</p><section aria-label="' +
      (plan.assignment ? 'Assignment details' : 'Update policy') +
      '"><dl class="flow-facts flow-result-facts">' +
      flowFactsMarkup(facts) +
      '</dl></section>'
    );
  }
  if (plan.status === 'cancelled')
    return (
      '<section class="flow-outcome flow-outcome-stopped"><strong>Remaining steps cancelled</strong><p>' +
      esc(
        (plan.error || '').replace(/^Remaining steps cancelled\.\s*/, '') ||
          'Work already running may finish. Completed work is retained.',
      ) +
      '</p></section>'
    );
  if (plan.status === 'attention') {
    const recovery = flowProgressRecovery[plan.recovery] || flowProgressRecovery.resume;
    const reason = plan.error || step?.job?.error || 'This deployment waits for your decision.',
      shown = failureText(reason);
    return (
      '<section class="flow-outcome flow-outcome-attention"><strong>' +
      esc(step ? step.label + ' needs attention' : 'Deployment needs attention') +
      '</strong><p>' +
      esc(shown) +
      '</p>' +
      originalErrorMarkup(reason, shown) +
      (recovery.detail ? '<p>' + esc(recovery.detail) + '</p>' : '') +
      '</section>'
    );
  }
  if (plan.code === 'WINGET_LOADING') return '<p role="status">' + esc(plan.error) + '</p>';
  const job = step?.job;
  return (
    '<section class="flow-outcome flow-outcome-active" aria-label="' +
    esc(step?.label || 'Deployment') +
    '">' +
    (flowJobActive(job)
      ? jobProgressMarkup(job)
      : '<strong>' +
        esc(
          plan.waitingFor
            ? jobWaitingText(plan)
            : job
              ? 'Waiting for the server to continue.'
              : 'Waiting for the server to start this step.',
        ) +
        '</strong>') +
    '</section><p class="flow-background-note">You can close this dialog. Work continues on the server.</p>'
  );
}

const flowJobActive = (job) => ['queued', 'running'].includes(job?.status);

/** Reference and times of the steps that ran. @param {ReturnType<typeof flowProgressSteps>} steps */
function flowDetailsMarkup(steps) {
  return steps
    .filter(({ job }) => job?.startedAt)
    .map(
      ({ label, job }) =>
        '<div><strong>' +
        label +
        '</strong><p>Started ' +
        date(job.startedAt) +
        (job.finishedAt ? ' · Finished ' + date(job.finishedAt) : '') +
        '</p><p><span class="mono">' +
        esc(job.id) +
        '</span><button type="button" class="flow-job-link" data-flow-copy="' +
        esc(job.id) +
        '" aria-label="Copy job reference for ' +
        label +
        '">Copy job reference</button></p></div>',
    )
    .join('');
}

function deploymentFlowMarkup() {
  return (
    '<ol class="flow-progress" role="list" aria-label="Deployment steps" hidden>' +
    Object.entries(flowStepNames)
      .map(
        ([key, label]) =>
          '<li data-flow-step="' +
          key +
          '"><span class="flow-marker" aria-hidden="true"></span><div class="flow-step-info"><strong>' +
          label +
          '</strong><small class="flow-step-status"></small><button type="button" class="flow-job-link" data-flow-job="" aria-label="Show details for ' +
          label +
          '" hidden>Show details</button><details class="flow-earlier-jobs" hidden><summary aria-label="Earlier attempts for ' +
          label +
          '">Earlier attempts</summary><div></div></details></div></li>',
      )
      .join('') +
    '</ol><div id="flow-progress-outcome"></div><details id="flow-progress-details" class="technical-evidence" hidden><summary>Details</summary><div></div></details>'
  );
}

async function showDeploymentProgress(id, applicationLabel = '') {
  const scope = tenantId,
    request = (path, method = 'GET', body) => api('/tenants/' + scope + path, method, body);
  modal(
    '<section id="flow-progress-dialog" class="delivery-dialog"><header class="delivery-dialog-header"><h2>' +
      (applicationLabel ? esc(applicationLabel) + ': deployment progress' : 'Deployment progress') +
      '</h2><div id="flow-progress-app"></div><p class="flow-progress-status"><span id="flow-progress-clock" aria-hidden="true">Loading…</span><span id="flow-progress-status" class="visually-hidden" role="status">Loading deployment progress.</span></p></header><div class="delivery-dialog-body"><div id="flow-progress-body">' +
      deploymentFlowMarkup() +
      '</div><p id="flow-cancel-note" hidden>Cancel remaining steps? Work already running may finish. Completed uploads and assignments are kept.</p><p id="flow-progress-error" class="error-text" role="alert" hidden></p></div><div class="dialog-footer"><div class="flow-stop-actions"><button type="button" id="flow-cancel" class="danger" hidden>Cancel remaining steps</button><button type="button" id="flow-keep-running" aria-describedby="flow-cancel-note" hidden>Keep deployment</button><button type="button" id="flow-cancel-confirm" class="danger" aria-describedby="flow-cancel-note" hidden>Cancel remaining steps</button></div><div class="flow-next-actions"><button type="button" id="flow-progress-close" autofocus>Close</button><button type="button" id="flow-recovery" data-flow-recovery class="primary" hidden></button><a class="button" id="flow-open-application" hidden>Open application</a><button type="button" id="flow-device-report" hidden>View device results</button></div></div></section>',
  );
  const root = $('#flow-progress-dialog'),
    close = $('#flow-progress-close'),
    cancel = $('#flow-cancel'),
    keep = /** @type {HTMLButtonElement} */ ($('#flow-keep-running')),
    confirmCancel = $('#flow-cancel-confirm'),
    recovery = /** @type {HTMLButtonElement} */ (root.querySelector('[data-flow-recovery]')),
    application = /** @type {HTMLAnchorElement} */ ($('#flow-open-application')),
    report = $('#flow-device-report'),
    error = $('#flow-progress-error');
  const rows = /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-flow-step]'));
  const cache = /** @type {Map<string, DeploymentProgressJob>} */ (new Map());
  const unavailable = new Set();
  const rendered = /** @type {Map<Element, string>} */ (new Map());
  let plan = /** @type {DeploymentProgressPlan} */ (null),
    steps = /** @type {ReturnType<typeof flowProgressSteps>} */ ([]),
    listOnly = false,
    generation = 0,
    lastRefresh = '',
    busy = false,
    confirming = false;
  const alive = () => root.isConnected && $('#modal').open && scope === tenantId;
  const terminal = () => ['completed', 'cancelled'].includes(plan?.status);
  const canCancel = () =>
    currentUser.role !== 'viewer' && ['active', 'attention'].includes(plan?.status);

  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
  }

  function renderRegion(element, markup) {
    if (rendered.get(element) === markup) return;
    element.innerHTML = markup;
    rendered.set(element, markup);
  }

  function drawClock(now = Date.now()) {
    if (!plan) return;
    const start = plan.createdAt,
      started = Number.isFinite(Date.parse(start)),
      elapsed = durationText(start, now),
      duration = durationText(start, plan.finishedAt);
    const clock =
      plan.status === 'completed'
        ? duration
          ? 'Completed in ' + duration
          : 'Completed'
        : plan.status === 'attention'
          ? 'Needs attention'
          : plan.status === 'cancelled'
            ? 'Cancelled'
            : started && elapsed
              ? 'Running for ' + elapsed
              : 'Deployment running';
    const clockElement = $('#flow-progress-clock');
    if (clockElement.textContent !== clock) clockElement.textContent = clock;
    rows.forEach((row, i) => {
      const step = steps[i];
      if (!step) return;
      const time = durationText(step.job?.startedAt, step.job?.finishedAt);
      const label = flowProgressStates[step.status][0] + (time ? ' · ' + time : '');
      const element = row.querySelector('.flow-step-status');
      if (element.textContent !== label) element.textContent = label;
      if (step.current && plan.status === 'active' && flowJobActive(step.job))
        drawJobProgress($('#flow-progress-outcome'), step.job, now);
    });
  }

  function cancellationActions() {
    if (!canCancel()) confirming = false;
    cancel.hidden = !canCancel() || confirming;
    keep.hidden = confirmCancel.hidden = $('#flow-cancel-note').hidden = !confirming;
  }

  function drawPlan() {
    const focused = document.activeElement,
      focusWasInside = root.contains(focused),
      current = steps.find((step) => step.current),
      recipe = state.recipe?.find((item) => item.id === plan.recipeId),
      buildId = plan.buildId || steps.find((step) => step.key === 'build')?.job?.result?.buildId,
      version =
        state.publication?.find((pub) => pub.id === plan.publicationId)?.version ||
        state.build?.find((build) => build.id === buildId)?.release?.version ||
        steps.find((step) => step.key === 'build')?.job?.payload?.release?.version ||
        steps.find((step) => step.key === 'discover')?.job?.result?.version ||
        plan.version;
    if (plan.recipeName || applicationLabel)
      root.querySelector('h2').textContent =
        (plan.recipeName || applicationLabel) + ': deployment progress';
    renderRegion(
      $('#flow-progress-app'),
      '<div class="flow-app-identity"><span aria-hidden="true">' +
        icon(recipe || { id: plan.recipeId }) +
        '</span><div><strong>' +
        esc(plan.recipeName) +
        '</strong><p>' +
        esc([version || 'Version pending', state.tenant.name].filter(Boolean).join(' · ')) +
        '</p></div><span class="flow-intent">' +
        esc(flowProgressIntents[plan.purpose] || flowPurposeNames[plan.purpose]) +
        '</span></div>',
    );
    rows.forEach((row, i) => {
      const step = steps[i];
      row.hidden = !step;
      if (!step) return;
      row.dataset.status = step.status;
      if (step.current) row.setAttribute('aria-current', 'step');
      else row.removeAttribute('aria-current');
      const marker = row.querySelector('.flow-marker');
      if (marker.textContent !== flowProgressStates[step.status][1])
        marker.textContent = flowProgressStates[step.status][1];
      const jobButton = /** @type {HTMLButtonElement} */ (row.querySelector('[data-flow-job]'));
      // A job that waits, runs or succeeded says nothing that this dialog does not.
      jobButton.hidden = !step.job || !['attention', 'stopped'].includes(step.status);
      jobButton.dataset.flowJob = step.job?.id || '';
      const earlier = /** @type {HTMLDetailsElement} */ (row.querySelector('.flow-earlier-jobs'));
      earlier.hidden = !step.earlier.length;
      renderRegion(
        earlier.querySelector('div'),
        step.earlier
          .map(
            (job, i) =>
              '<button type="button" class="flow-job-link" data-flow-job="' +
              esc(job.id) +
              '" aria-label="Attempt ' +
              (i + 1) +
              ' for ' +
              step.label +
              ', show details">Attempt ' +
              (i + 1) +
              '</button>',
          )
          .join(''),
      );
    });
    root.querySelector('.flow-progress').removeAttribute('hidden');
    renderRegion($('#flow-progress-outcome'), flowProgressOutcome(plan, current));
    const details = $('#flow-progress-details'),
      detailsMarkup = flowDetailsMarkup(steps);
    details.hidden = !detailsMarkup;
    renderRegion(details.querySelector('div'), detailsMarkup);
    drawClock();
    const announcement =
      plan.status === 'active'
        ? current
          ? current.label +
            ' · ' +
            (flowJobActive(current.job)
              ? jobAction(current.job)
              : flowProgressStates[current.status][0])
          : 'Deployment running'
        : plan.status === 'attention' && current
          ? 'Needs attention · ' + current.label
          : $('#flow-progress-clock').textContent;
    if ($('#flow-progress-status').textContent !== announcement)
      $('#flow-progress-status').textContent = announcement;

    const completed = plan.status === 'completed',
      next = flowProgressRecovery[plan.recovery] || flowProgressRecovery.resume;
    recovery.hidden = plan.status !== 'attention' || currentUser.role === 'viewer';
    recovery.id = recovery.hidden ? 'flow-recovery' : next.id;
    const recoveryLabel = recovery.hidden ? '' : next.label;
    if (recovery.textContent !== recoveryLabel) recovery.textContent = recoveryLabel;
    application.hidden = !completed || !recipe;
    if (!application.hidden) application.href = applicationHref(plan.recipeId);
    report.hidden = !completed || !plan.appId;
    const reportFirst = !report.hidden && (Boolean(plan.assignment) || application.hidden);
    report.classList.toggle('primary', reportFirst);
    application.classList.toggle('primary', !application.hidden && !reportFirst);
    cancellationActions();

    // Keep existing controls mounted while the workflow changes. If an action is retired,
    // keep keyboard focus inside the dialog on an action that is still available.
    if (focusWasInside && (!focused.isConnected || focused.closest('[hidden]'))) {
      const { flowJob, flowCopy } = /** @type {HTMLElement} */ (focused).dataset;
      const matching =
        (flowJob || flowCopy) &&
        Array.from(
          /** @type {NodeListOf<HTMLButtonElement>} */ (
            root.querySelectorAll('[data-flow-job], [data-flow-copy]')
          ),
        ).find(
          (button) =>
            button.dataset.flowJob === flowJob &&
            button.dataset.flowCopy === flowCopy &&
            !button.closest('[hidden]'),
        );
      (matching || (recovery.hidden ? close : recovery)).focus({ preventScroll: true });
    }
  }

  async function draw() {
    if (!alive()) return;
    const requestGeneration = ++generation;
    try {
      const result = await readDeploymentFlow(request, id, listOnly);
      const next = /** @type {DeploymentProgressPlan} */ (/** @type {unknown} */ (result.flow));
      if (next?.id === id) forgetPendingGuidedStart(id);
      if (!alive() || requestGeneration !== generation) return;
      if (!next) throw Error('This deployment is no longer available.');
      listOnly = result.listOnly;
      const jobs = await Promise.all(
        next.jobs.map(async (jobId) => {
          const task = next.tasks?.find((item) => item.id === jobId);
          const saved = cache.get(jobId) || state.job?.find((item) => item.id === jobId);
          if (
            !unavailable.has(jobId) &&
            ((next.status === 'active' && jobId === next.jobId) ||
              !saved ||
              (task?.status && task.status !== saved.status))
          ) {
            try {
              return await /** @type {Promise<DeploymentProgressJob>} */ (
                request('/jobs/' + encodeURIComponent(jobId))
              );
            } catch (caughtError) {
              const failure = /** @type {BrowserServiceError} */ (caughtError);
              if (failure.status === 404) unavailable.add(jobId);
            }
          }
          return { ...saved, ...task, id: jobId };
        }),
      );
      if (!alive() || requestGeneration !== generation) return;
      for (const job of jobs) if (job.startedAt || job.finishedAt) cache.set(job.id, job);
      const flows = state.deploymentFlow || [];
      state.deploymentFlow = [result.flow, ...flows.filter((item) => item.id !== id)];
      plan = next;
      steps = flowProgressSteps(plan, jobs);
      showError('');
      drawPlan();
      const checkpoint = plan.status + ':' + (plan.jobId || '');
      if (plan.status !== 'active' && checkpoint !== lastRefresh) {
        lastRefresh = checkpoint;
        await refresh();
        if (
          plan.status === 'completed' &&
          scope === tenantId &&
          typeof refreshApplicationInventory === 'function'
        )
          await refreshApplicationInventory();
      }
    } catch (caughtError) {
      if (alive() && requestGeneration === generation) {
        showError(/** @type {BrowserServiceError} */ (caughtError).message);
        if (!plan)
          for (const line of ['#flow-progress-clock', '#flow-progress-status'])
            $(line).textContent = '';
      }
    }
  }

  async function changePlan(action, control, after) {
    if (busy || !alive()) return;
    const restoreFocus = document.activeElement === control;
    busy = true;
    control.disabled = true;
    showError('');
    try {
      await request('/deployment-flows/' + id + '/' + action, 'POST', {});
      if (alive()) await after();
    } catch (caughtError) {
      if (alive()) showError(/** @type {BrowserServiceError} */ (caughtError).message);
    } finally {
      busy = false;
      control.disabled = false;
      if (restoreFocus && alive() && !root.contains(document.activeElement))
        (control.hidden ? close : control).focus({ preventScroll: true });
    }
  }

  close.onclick = closeModal;
  cancel.onclick = () => {
    confirming = true;
    cancellationActions();
    keep.focus();
  };
  keep.onclick = () => {
    confirming = false;
    cancellationActions();
    cancel.focus();
  };
  confirmCancel.onclick = async () => {
    keep.disabled = true;
    await changePlan('cancel', confirmCancel, draw);
    keep.disabled = false;
  };
  application.onclick = (e) => {
    if (!(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) closeModal();
  };
  report.onclick = () => perform(() => deviceReportingForm(plan.appId));
  recovery.onclick = () => {
    const { recipeId, buildId, jobId } = plan;
    switch (recovery.id) {
      case 'flow-review-current':
      case 'flow-review-package': {
        const reviewSettings = recovery.id === 'flow-review-current';
        return changePlan('cancel', recovery, async () => {
          await refresh();
          if (alive())
            return reviewSettings ? guidedDeploymentForm(recipeId) : showPackageDelivery(buildId);
        });
      }
      case 'flow-verify-upload':
        return perform(() => openUploadRecovery(jobId));
      default:
        return changePlan('resume', recovery, draw);
    }
  };
  root.addEventListener('click', (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    const copy = /** @type {HTMLElement | null} */ (target.closest('[data-flow-copy]'))?.dataset
      .flowCopy;
    if (copy)
      return perform(async () => {
        await navigator.clipboard.writeText(copy);
        toast('Job reference copied.');
      });
    const jobId = /** @type {HTMLElement | null} */ (target.closest('[data-flow-job]'))?.dataset
      .flowJob;
    if (jobId)
      return perform(async () => {
        await refresh();
        if (alive()) return showJobDetails(jobId);
      });
  });

  const tick = () => {
    if (!alive() || terminal()) return;
    if (plan?.status === 'active') drawClock();
    setTimeout(tick, 1000);
  };
  const poll = async () => {
    if (!alive() || terminal()) return;
    await draw();
    if (alive() && !terminal()) setTimeout(poll, 2500);
  };
  await poll();
  if (alive() && !terminal()) setTimeout(tick, 1000);
}
function deploymentFlowsMarkup() {
  const flows = (state.deploymentFlow || [])
    .slice()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!flows.length) return '';
  return `<details class="deployment-flow-list" ${flows.some((p) => ['active', 'attention'].includes(p.status)) ? 'open' : ''}><summary>Deployment workflows <span class="muted">(${flows.length})</span></summary><div class="flow-list-scroll">${flows.map((p) => `<button class="flow-list-item" data-open-flow="${esc(p.id)}"><span><strong>${esc(p.recipeName)}</strong><small>${esc(flowPurposeNames[p.purpose])} · ${date(p.createdAt)}</small></span><span>${esc(p.status === 'completed' ? 'Completed' : p.status === 'attention' ? 'Needs attention' : p.status === 'cancelled' ? 'Cancelled' : flowStepNames[p.step])}</span></button>`).join('')}</div></details>`;
}
