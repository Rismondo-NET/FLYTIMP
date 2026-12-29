function onboardingView() {
  if (currentUser.role !== 'admin')
    return empty(
      'Administrator access required',
      'An administrator can configure customer onboarding.',
    );
  if (!consoleStaticReady('/app-sets')) return consoleStaticLoading('Customer onboarding');
  return (
    title(
      'Customers',
      'Customer onboarding',
      'Pin an app set and apply initial settings to a newly connected customer.',
      '<button type="button" id="onboarding-script">Entra registration script</button>',
    ) +
    `<section class="panel"><div class="panel-title"><div><h2>Onboarding blueprints</h2><p>Active customer: <strong>${esc(state.tenant.name)}</strong> · ${esc(consoleLabel(state.tenant.connectionStatus || 'Offline'))}</p></div><button type="button" class="primary" id="onboarding-new" ${applicationSets.length ? '' : 'disabled'}>Create blueprint</button></div>${
      applicationSets.length
        ? ''
        : '<p><a href="#customers/app-sets">Create an app set</a> before creating a blueprint.</p>'
    }<div id="onboarding-list" aria-live="polite"><p>Loading blueprints…</p></div></section>`
  );
}

function onboardingRingMarkup(ring, index, rings, position = index) {
  return `<fieldset data-onboarding-ring="${index}"><legend>Stage ${index + 1}</legend>${ringStageIdentity(ring, index, rings.length)}<div class="field-grid"><label data-onboarding-groups>Included group keys<input name="group-keys-${index}" value="${esc(ring.groupKeys?.join(', '))}"><small>Separate keys with commas. Each key maps to customer groups.</small></label><label>Excluded group keys<input name="exclude-keys-${index}" value="${esc(ring.excludeGroupKeys?.join(', '))}"></label></div>${ringStageTiming(ring, index, position)}<details><summary>Installation and delivery settings</summary><div class="field-grid"><label>Deployment action<select name="intent-${index}"><option value="required">Required installation</option><option value="available" ${ring.intent === 'available' ? 'selected' : ''}>Available in Company Portal</option></select></label>${assignmentTimingFields(ring, 'onboarding-control-' + index, `<label>Deadline after availability (days)<input name="deadline-${index}" type="number" min="0" max="90" value="${esc(ring.deadlineDays)}" required></label>`)}<label>Filter key<input name="filter-key-${index}" maxlength="100" pattern="[a-zA-Z0-9._\\-]+" value="${esc(ring.filter?.key)}"></label><label>Filter mode<select name="filter-mode-${index}"><option value="include">Include matching devices</option><option value="exclude" ${ring.filter?.mode === 'exclude' ? 'selected' : ''}>Exclude matching devices</option></select></label><label>Content download priority<select name="onboarding-control-${index}-priority"><option value="notConfigured">Background / Intune default</option><option value="foreground" ${ring.deliveryOptimizationPriority === 'foreground' ? 'selected' : ''}>Foreground</option></select></label><label>Device notifications<select name="onboarding-control-${index}-notifications">${Object.entries(
    {
      showAll: 'All notifications',
      showReboot: 'Restart notifications',
      hideAll: 'Hide notifications',
    },
  )
    .map(
      ([value, name]) =>
        `<option value="${value}" ${ring.notifications === value ? 'selected' : ''}>${name}</option>`,
    )
    .join(
      '',
    )}</select></label>${restartGraceFields(ring.restartGrace, 'onboarding-control-' + index, false)}</div></details><button type="button" data-onboarding-remove-ring>Remove stage</button></fieldset>`;
}
function readOnboardingRing(form, fields, index) {
  const { filter, ...assignment } = readAssignmentControls(form, 'onboarding-control-' + index);
  const value = (name) => String(fields.get(name + '-' + index) || '');
  const target = value('target'),
    intent = target === 'allDevices' ? 'required' : value('intent'),
    key = value('filter-key').trim();
  return {
    ...assignment,
    name: value('name').trim(),
    target,
    intent,
    groupKeys: target === 'groups' ? notificationHubList(value('group-keys')) : [],
    excludeGroupKeys: notificationHubList(value('exclude-keys')),
    delayHours: Number(value('delay')),
    deadlineDays: intent === 'required' ? Number(value('deadline')) : 0,
    requireApproval: fields.has('approval-' + index),
    ...(key ? { filter: { key, mode: value('filter-mode') } } : {}),
  };
}
function bindOnboardingRings() {
  const root = $('#onboarding-rings'),
    add = /** @type {HTMLButtonElement} */ ($('#onboarding-ring-add'));
  let nextIndex = root.children.length;
  const update = () => {
    const rows = [...root.children];
    rows.forEach((row, index) => {
      row.querySelector('legend').textContent = 'Stage ' + (index + 1);
      row.querySelector('[data-ring-delay-label]').textContent = ringDelayLabel(index);
      const target = /** @type {HTMLSelectElement} */ (row.querySelector('[name^="target-"]'));
      const groups = /** @type {HTMLElement} */ (row.querySelector('[data-onboarding-groups]'));
      groups.hidden = target.value === 'allDevices';
      const option = target.options[1];
      option.disabled = index < rows.length - 1 && target.value !== 'allDevices';
    });
    add.disabled =
      rows.length >= 10 ||
      !!rows.at(-1)?.querySelector('[name^="target-"] option[value="allDevices"]:checked');
  };
  update();
  root.onchange = update;
  root.onclick = (event) => {
    const button = /** @type {HTMLElement} */ (event.target).closest(
      '[data-onboarding-remove-ring]',
    );
    if (!button) return;
    button.closest('[data-onboarding-ring]').remove();
    update();
    (add.disabled ? root.lastElementChild?.querySelector('input') : add)?.focus();
    markModalEdited();
  };
  add.onclick = () => {
    const stage = defaultRing(root.children.length ? 'Next stage' : 'Pilot');
    root.insertAdjacentHTML(
      'beforeend',
      onboardingRingMarkup(stage, nextIndex++, [], root.children.length),
    );
    root.lastElementChild.querySelector('input').focus();
    update();
    markModalEdited();
  };
}

async function editOnboardingBlueprint(blueprint, reload) {
  const scope = notificationScopeKey();
  if (!notificationsCache.has(scope)) {
    modal(
      '<h2>Onboarding blueprint</h2><p id="onboarding-editor-loading" role="status">Loading notification choices…</p><button type="button" id="onboarding-editor-close">Cancel</button>',
    );
    const loading = $('#onboarding-editor-loading');
    $('#onboarding-editor-close').onclick = closeModal;
    try {
      await loadNotifications();
    } catch (error) {
      if (loading.isConnected) loading.textContent = /** @type {Error} */ (error).message;
      return;
    }
    if (scope !== notificationScopeKey() || !loading.isConnected || !$('#modal').open) return;
  }
  const data = notificationsCache.get(scope),
    config = blueprint?.notificationDefaults || data.config;
  if (!config) return;
  modal(
    `<h2>${blueprint ? 'Edit onboarding blueprint' : 'Create onboarding blueprint'}</h2>
    <form id="onboarding-editor"><div class="field-grid"><label>Name<input name="name" required maxlength="100" value="${esc(blueprint?.name)}"></label><label>App set<select name="appSetId" required><option value="">Choose an app set</option>${applicationSets.map((set) => `<option value="${esc(set.id)}" ${set.id === blueprint?.appSetId ? 'selected' : ''}>${esc(set.name)} · revision ${esc(set.revision)}</option>`).join('')}</select></label></div>
    <fieldset><legend>Update rings</legend><p>Use group and filter keys that you can map in each customer’s workspace. Leave this section empty to keep the customer’s rings.</p><div id="onboarding-rings">${(blueprint?.rings || []).map(onboardingRingMarkup).join('')}</div><button type="button" id="onboarding-ring-add">Add stage</button></fieldset>
    <fieldset><legend>Notification defaults</legend><label class="check-row"><input type="checkbox" name="useNotificationDefaults" ${blueprint?.notificationDefaults ? 'checked' : ''}>Apply notification defaults</label><fieldset id="notification-config" ${blueprint?.notificationDefaults ? '' : 'disabled hidden'}><legend>Timing and events</legend><div class="field-grid">${timezonePicker(config.timezone, 'onboarding-timezone', 'Customer time zone')}<label class="check-row"><input name="digestEnabled" type="checkbox" ${config.digest.enabled ? 'checked' : ''}>Daily digest</label><label>Digest time<input name="digestTime" type="time" value="${esc(config.digest.time)}" required></label><label class="check-row"><input name="quietEnabled" type="checkbox" ${config.quietHours.enabled ? 'checked' : ''}>Enable quiet hours</label><label>Quiet hours start<input name="quietStart" type="time" value="${esc(config.quietHours.start)}" required></label><label>Quiet hours end<input name="quietEnd" type="time" value="${esc(config.quietHours.end)}" required></label><label class="check-row"><input name="criticalOverride" type="checkbox" ${config.criticalOverride ? 'checked' : ''}>Critical events bypass digest and quiet hours</label></div><details><summary>Choose notification events</summary><div class="notification-checks">${notificationHubChecks('events', [...new Set(data.eventTypes)], config.events, notificationEventLabel)}</div></details></fieldset></fieldset>
    <details><summary>Update health defaults</summary><label>Update health defaults (JSON)<textarea name="policyDefaults" rows="5" spellcheck="false">${esc(blueprint?.policyDefaults ? JSON.stringify(blueprint.policyDefaults, null, 2) : '')}</textarea><small>Set remediation, fix workflow and content refresh. Leave blank to keep the customer’s settings.</small></label></details>
    <p id="onboarding-edit-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="onboarding-editor-cancel">Cancel</button><button class="primary">Save blueprint</button></div></form>`,
    { wide: true },
  );
  const form = /** @type {BrowserForm} */ ($('#onboarding-editor'));
  $('#onboarding-editor-cancel').onclick = closeModal;
  bindOnboardingRings();
  bindTimezonePicker($('#notification-config'));
  const useNotificationDefaults = /** @type {HTMLInputElement} */ (
    form.elements.namedItem('useNotificationDefaults')
  );
  useNotificationDefaults.onchange = () => {
    const fields = /** @type {HTMLFieldSetElement} */ (
      form.querySelector('fieldset#notification-config')
    );
    fields.hidden = fields.disabled = !useNotificationDefaults.checked;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    submit.disabled = true;
    try {
      const fields = new FormData(form);
      const payload = {
        name: String(fields.get('name')).trim(),
        appSetId: String(fields.get('appSetId')),
      };
      const rings = [...form.querySelectorAll('[data-onboarding-ring]')].map((row) =>
        readOnboardingRing(
          form,
          fields,
          Number(/** @type {HTMLElement} */ (row).dataset.onboardingRing),
        ),
      );
      if (rings.length) {
        const error = ringValidation(
          rings.map(({ groupKeys, excludeGroupKeys, ...ring }) => ({
            ...ring,
            groupIds: groupKeys,
            excludeGroupIds: excludeGroupKeys,
          })),
        );
        if (error) throw Error(`Stage ${error.index + 1}. ${error.message}`);
        payload.rings = rings;
      }
      if (fields.has('useNotificationDefaults'))
        payload.notificationDefaults = {
          timezone: fields.get('timezone'),
          events: fields.getAll('events'),
          digest: { enabled: fields.has('digestEnabled'), time: fields.get('digestTime') },
          quietHours: {
            enabled: fields.has('quietEnabled'),
            start: fields.get('quietStart'),
            end: fields.get('quietEnd'),
          },
          criticalOverride: fields.has('criticalOverride'),
        };
      const policy = String(fields.get('policyDefaults')).trim();
      if (policy) {
        try {
          payload.policyDefaults = JSON.parse(policy);
        } catch {
          throw Error('Review the JSON for Update health defaults.');
        }
      }
      await (blueprint
        ? api('/onboarding-blueprints/' + encodeURIComponent(blueprint.id), 'PUT', {
            ...payload,
            expectedRevision: blueprint.revision,
          })
        : api('/onboarding-blueprints', 'POST', payload));
      if (form.isConnected && $('#modal').open) closeModal();
      toast('Onboarding blueprint saved.', false, true);
      await reload();
    } catch (error) {
      if (form.isConnected)
        $('#onboarding-edit-error').textContent = /** @type {Error} */ (error).message;
    } finally {
      submit.disabled = false;
    }
  };
}

async function configureOnboarding(blueprint, customer, current) {
  const opening = modalCheckpoint(true);
  const base = `/tenants/${encodeURIComponent(customer.id)}`,
    groupKeys = [
      ...new Set(
        (blueprint.rings || []).flatMap((ring) => [
          ...(ring.groupKeys || []),
          ...(ring.excludeGroupKeys || []),
        ]),
      ),
    ],
    filterKeys = [
      ...new Set((blueprint.rings || []).flatMap((ring) => (ring.filter ? [ring.filter.key] : []))),
    ];
  const [groupData, filterData] = await Promise.all([
    groupKeys.length
      ? /** @type {Promise<BrowserApiResult<`/tenants/${string}/groups`>>} */ (
          api(base + '/groups')
        )
      : { groups: [] },
    filterKeys.length
      ? /** @type {Promise<BrowserApiResult<`/tenants/${string}/assignment-filters`>>} */ (
          api(base + '/assignment-filters')
        )
      : { filters: [] },
  ]);
  if (!opening() || !current()) return;
  const groups = groupData.groups,
    filters = filterData.filters.filter((entry) => entry.supported);
  const options = (items) =>
    items
      .map(
        (item) =>
          `<option value="${esc(item.groupId || item.id)}">${esc(item.displayName || item.name)}</option>`,
      )
      .join('');
  modal(
    `<h2>Configure ${esc(blueprint.name)} for ${esc(customer.name)}</h2><p>Map the portable ring keys to this customer's directory. Preview before applying.</p><form id="onboarding-configure"><div class="field-grid">${groupKeys
      .map(
        (key, i) =>
          `<label>Group key · ${esc(key)}<select name="group-${i}" multiple>${options(groups)}</select></label>`,
      )
      .join(
        '',
      )}${filterKeys.map((key, i) => `<label>Filter key · ${esc(key)}<select name="filter-${i}"><option value="">Select a filter</option>${options(filters)}</select></label>`).join('')}</div>${
      !groupKeys.length && !filterKeys.length
        ? '<p>No group or filter mappings are required.</p>'
        : ''
    }${groupKeys.length && !groups.length ? '<p class="notice">No customer groups are available. Check the Intune connection and group sync.</p>' : ''}${filterKeys.length && !filters.length ? '<p class="notice">No supported assignment filters are available in this directory.</p>' : ''}<p id="onboarding-preview-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="onboarding-configure-cancel">Cancel</button><button type="submit" class="primary">Preview onboarding</button></div></form>`,
    { wide: true },
  );
  $('#onboarding-configure-cancel').onclick = closeModal;
  const form = /** @type {BrowserForm} */ ($('#onboarding-configure'));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!current()) return;
    const data = new FormData(form),
      submit = /** @type {HTMLButtonElement} */ (event.submitter);
    submit.disabled = true;
    try {
      const plan = await api(base + '/onboarding/preview', 'POST', {
        blueprintId: blueprint.id,
        groups: Object.fromEntries(
          groupKeys
            .map((key, i) => [key, data.getAll('group-' + i)])
            .filter(([, ids]) => ids.length),
        ),
        filters: Object.fromEntries(
          filterKeys.map((key, i) => [key, data.get('filter-' + i)]).filter(([, id]) => id),
        ),
      });
      if (form.isConnected && $('#modal').open && current())
        reviewOnboardingPlan(plan, customer, groups, current, () =>
          configureOnboarding(blueprint, customer, current),
        );
    } catch (error) {
      if (form.isConnected)
        $('#onboarding-preview-error').textContent = /** @type {Error} */ (error).message;
    } finally {
      submit.disabled = false;
    }
  };
}

function reviewOnboardingPlan(plan, customer, groups, current, back) {
  const section = (heading, defaults) =>
    `<section><h3>${heading}</h3>${defaults ? `<pre>${esc(JSON.stringify(defaults, null, 2))}</pre>` : '<p>No defaults in this blueprint.</p>'}</section>`;
  modal(
    `<h2>Review onboarding for ${esc(customer.name)}</h2><p>Pin <strong>${esc(plan.appSet.name)}</strong> at revision ${esc(plan.appSet.revision)} from blueprint revision ${esc(plan.blueprintRevision)}. This only saves onboarding settings. Launch deployments from App sets &amp; campaigns.</p>
    ${plan.missing.length ? `<p class="error-text">Missing bindings: ${esc(plan.missing.join(', '))}</p>` : ''}
    <h3>Update rings</h3>${plan.rings ? ringReviewMarkup(plan.rings, groups) : '<p>No ring template in this plan.</p>'}
    <div class="field-grid">${section('Notification defaults (saved disabled)', plan.notificationDefaults)}${section('Update health defaults', plan.policyDefaults)}</div>
    <form id="onboarding-commit"><p>Preview expires ${esc(date(plan.expiresAt))}.</p><p id="onboarding-commit-error" class="error-text" role="alert"></p><div class="dialog-footer"><button id="onboarding-back" type="button">Back to mappings</button><button class="primary" ${plan.ready ? '' : 'disabled'}>Apply reviewed blueprint</button></div></form>`,
    { wide: true },
  );
  $('#onboarding-back').onclick = () => perform(back);
  const form = $('#onboarding-commit');
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!current() || !plan.ready || !form.isConnected) return;
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    submit.disabled = true;
    try {
      const receipt = await /** @type {Promise<{appSet: {name: string, revision: number}}>} */ (
        /** @type {unknown} */ (
          api(`/tenants/${encodeURIComponent(customer.id)}/onboarding/commit`, 'POST', {
            planId: plan.id,
            revision: plan.revision,
          })
        )
      );
      if (form.isConnected && $('#modal').open && current()) {
        modal(
          `<h2>Onboarding applied</h2><p>${esc(customer.name)} now uses <strong>${esc(receipt.appSet.name)}</strong> revision ${esc(receipt.appSet.revision)} as its default app set.</p><div class="actions"><a class="button" id="onboarding-campaigns" href="#customers/app-sets">Open App sets &amp; campaigns</a></div>`,
        );
        $('#onboarding-campaigns').onclick = closeModal;
        await refresh();
      } else toast('Onboarding applied.', false, customer.id);
    } catch (error) {
      if (form.isConnected)
        $('#onboarding-commit-error').textContent = /** @type {Error} */ (error).message;
    } finally {
      submit.disabled = false;
    }
  };
}

function showEntraRegistrationScript() {
  modal(
    '<h2>Entra application registration script</h2><p>Choose the permissions the app needs. Review the generated PowerShell and grant administrator consent in Entra.</p><form id="entra-script-form"><label>App display name<input name="displayName" maxlength="120" required></label><fieldset><legend>Optional permissions</legend><label class="check-row"><input type="checkbox" name="includeEmail">Send notification email</label><label class="check-row"><input type="checkbox" name="deviceActions" value="syncDevice">Sync devices</label><label class="check-row"><input type="checkbox" name="deviceActions" value="createDeviceLogCollectionRequest">Collect device logs</label></fieldset><div id="entra-script-result" aria-live="polite"></div><div class="dialog-footer"><button type="button" id="entra-script-cancel">Cancel</button><button class="primary" type="submit">Generate script</button></div></form>',
    { wide: true },
  );
  $('#entra-script-cancel').onclick = closeModal;
  const form = /** @type {BrowserForm} */ ($('#entra-script-form')),
    root = $('#entra-script-result');
  form.onsubmit = (event) => {
    event.preventDefault();
    const data = new FormData(form),
      submit = /** @type {HTMLButtonElement} */ (event.submitter);
    submit.disabled = true;
    root.textContent = 'Generating script…';
    perform(async () => {
      const result = await /** @type {Promise<{permissions: string[], script: string}>} */ (
        api('/entra-registration-script', 'POST', {
          displayName: data.get('displayName'),
          includeEmail: data.has('includeEmail'),
          deviceActions: data.getAll('deviceActions'),
        })
      );
      if (!root.isConnected) return;
      root.innerHTML = `<h3>Microsoft Graph application permissions</h3><ul>${result.permissions.map((name) => `<li><code>${esc(name)}</code></li>`).join('')}</ul><label>Generated PowerShell<textarea id="entra-script-text" rows="14" readonly spellcheck="false"></textarea></label><div class="actions"><button id="entra-script-copy" type="button">Copy PowerShell script</button><span id="entra-copy-status" role="status"></span></div>`;
      /** @type {HTMLTextAreaElement} */ ($('#entra-script-text')).value = result.script;
      $('#entra-script-copy').onclick = async () => {
        try {
          await navigator.clipboard.writeText(result.script);
          if (root.isConnected) $('#entra-copy-status').textContent = 'Script copied.';
        } catch {
          if (root.isConnected)
            $('#entra-copy-status').textContent =
              'Clipboard unavailable. Select and copy the script above.';
        }
      };
    }).finally(() => {
      if (root.isConnected && !root.firstElementChild) root.replaceChildren();
      submit.disabled = false;
    });
  };
}

function bindOnboarding() {
  const root = $('#onboarding-list');
  if (!root || currentUser.role !== 'admin') return;
  const customer = { ...state.tenant },
    current = () =>
      root.isConnected &&
      tenantId === customer.id &&
      state.tenant?.directoryId === customer.directoryId;
  async function load() {
    root.setAttribute('aria-busy', 'true');
    try {
      const rows =
        await /** @type {Promise<{id: string, name: string, revision: number, appSetId: string, rings?: object[], notificationDefaults?: object, policyDefaults?: object}[]>} */ (
          api('/onboarding-blueprints')
        );
      if (!current()) return;
      root.innerHTML = rows.length
        ? `<div class="table-wrap"><table class="admin-trailing-table"><thead><tr><th scope="col">Blueprint</th><th scope="col">App set</th><th scope="col">Defaults</th><th scope="col">Actions</th></tr></thead><tbody>${rows.map((row, i) => `<tr><td><button class="table-link" type="button" data-blueprint-edit="${i}">${esc(row.name)}</button><small>Revision ${esc(row.revision)}</small></td><td>${esc(applicationSets.find((set) => set.id === row.appSetId)?.name || row.appSetId)}</td><td>${[row.rings?.length && consoleCount(row.rings.length, 'ring'), row.notificationDefaults && 'Notifications', row.policyDefaults && 'Update health'].filter(Boolean).join(' · ') || 'App set only'}</td><td><button type="button" data-blueprint-preview="${i}" aria-label="Preview ${esc(row.name)} for ${esc(customer.name)}" ${customer.connectionStatus === 'connected' ? '' : 'disabled'}>Preview for active customer</button></td></tr>`).join('')}</tbody></table></div>`
        : empty(
            'No blueprints yet',
            'Create a blueprint to pin an app set and settings for new customers.',
          );
      root.querySelectorAll('button[data-blueprint-edit]').forEach((node) => {
        const button = /** @type {HTMLButtonElement} */ (node);
        button.onclick = () =>
          editOnboardingBlueprint(rows[Number(button.dataset.blueprintEdit)], load);
      });
      root.querySelectorAll('button[data-blueprint-preview]').forEach((node) => {
        const button = /** @type {HTMLButtonElement} */ (node);
        button.onclick = () =>
          perform(() =>
            configureOnboarding(rows[Number(button.dataset.blueprintPreview)], customer, current),
          );
      });
    } catch (error) {
      if (current())
        root.innerHTML = `<p class="error-text" role="alert">${esc(/** @type {Error} */ (error).message)}</p>`;
    } finally {
      if (current()) root.setAttribute('aria-busy', 'false');
    }
  }
  $('#onboarding-new').onclick = () => editOnboardingBlueprint(null, load);
  $('#onboarding-script').onclick = showEntraRegistrationScript;
  load();
}
