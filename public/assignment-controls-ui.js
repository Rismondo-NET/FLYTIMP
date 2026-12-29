let assignmentFilters = /** @type {{id: string; name: string; supported?: boolean}[]} */ ([]),
  assignmentFilterScope = '',
  assignmentFilterError = '';
async function loadAssignmentFilters() {
  const scope = tenantId + ':' + (state.tenant.directoryId || '');
  assignmentFilters = [];
  assignmentFilterError = '';
  assignmentFilterScope = scope;
  if (tenantId === 'local') return;
  try {
    const data = await scoped('/assignment-filters');
    if (scope === tenantId + ':' + (state.tenant.directoryId || ''))
      assignmentFilters = data.filters;
  } catch (caughtError) {
    const e = /** @type {BrowserServiceError} */ (caughtError);

    if (assignmentFilterScope === scope) assignmentFilterError = e.message;
  }
}
const restartGraceDefaults = { gracePeriodMinutes: 1440, countdownMinutes: 15, snoozeMinutes: 240 };
function restartGraceFields(value, prefix, editing) {
  const g = { ...restartGraceDefaults, ...value };
  return `<label>Restart grace period<select name="${prefix}-restart">${editing ? '<option value="preserve">Keep current setting</option>' : ''}<option value="off">Not configured</option><option value="on" ${!editing && value ? 'selected' : ''}>Give users time before restarting</option></select><small>Used when the app’s restart behavior is based on return codes or forced.</small></label><label>Grace period (minutes)<input name="${prefix}-grace" type="number" min="1" max="20160" value="${g.gracePeriodMinutes}"><small>Up to 20,160 (two weeks).</small></label><label>Countdown before restart (minutes)<input name="${prefix}-countdown" type="number" min="1" max="240" value="${g.countdownMinutes}"></label><label>Snooze (minutes)<input name="${prefix}-snooze" type="number" min="0" max="20160" value="${g.snoozeMinutes ?? 0}"><small>0 does not let users snooze.</small></label>`;
}
function readRestartGrace(form, prefix, editing) {
  const select = form.elements[prefix + '-restart'],
    choice = select && !select.disabled ? select.value : '';
  if (!choice || choice === 'preserve') return undefined;
  if (choice === 'off') return editing ? null : undefined;
  const number = (name, fallback) => {
    const value = Number(form.elements[prefix + '-' + name]?.value);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
  };
  return {
    gracePeriodMinutes: number('grace', 1440),
    countdownMinutes: number('countdown', 15),
    snoozeMinutes: number('snooze', null),
  };
}
// Availability and time zone sit next to each form's own deadline field; readAssignmentControls picks them up by prefix.
function assignmentTimingFields(value = {}, prefix = 'control', deadline = '') {
  return `<label>Available after (days)<input name="${prefix}-availability" type="number" min="0" max="90" value="${Number(value.availabilityDays) || 0}"><small>0 makes it available as soon as it is assigned. A deadline counts from availability.</small></label>${deadline}<label>Time zone<select name="${prefix}-timezone"><option value="utc">UTC</option><option value="local" ${value.useLocalTime ? 'selected' : ''}>Device time zone</option></select><small>Applies to availability and deadline times.</small></label>`;
}
function assignmentTimingSummary(r) {
  const parts = [];
  if (r.availabilityDays)
    parts.push(
      `available ${r.availabilityDays} day${r.availabilityDays === 1 ? '' : 's'} after assignment`,
    );
  if (r.useLocalTime) parts.push('device time zone');
  if (r.restartGrace) parts.push(`restart grace ${r.restartGrace.gracePeriodMinutes} min`);
  return parts.join(' · ');
}
function assignmentControlFields(
  value = {},
  prefix = 'control',
  editing = false,
  directoryFilters,
) {
  const valid = assignmentFilterScope === tenantId + ':' + (state.tenant.directoryId || ''),
    filters = directoryFilters ?? (valid ? assignmentFilters : []);
  return `<details><summary>Assignment filter, restart and delivery settings</summary>${directoryFilters === undefined && assignmentFilterError ? `<p class="notice">Filter list unavailable: ${esc(assignmentFilterError)}. Existing filters can be preserved.</p>` : ''}<div class="field-grid"><label>Managed-device filter<select name="${prefix}-filter">${editing ? '<option value="preserve">Keep current filter</option>' : ''}<option value="">No filter</option>${filters
    .filter((f) => f.supported)
    .map(
      (f) =>
        `<option value="${esc(f.id)}" ${!editing && value.filter?.id === f.id ? 'selected' : ''}>${esc(f.name)}</option>`,
    )
    .join(
      '',
    )}${value.filter && !filters.some((f) => f.id === value.filter.id) ? `<option value="${esc(value.filter.id)}" ${editing ? '' : 'selected'}>Current filter · ${esc(value.filter.id)}</option>` : ''}</select><small>Applies to included targets. Exclusion groups remain unfiltered.</small></label><label>Filter mode<select name="${prefix}-filter-mode"><option value="include">Include matching devices</option><option value="exclude" ${value.filter?.mode === 'exclude' ? 'selected' : ''}>Exclude matching devices</option></select></label><label>Content download priority<select name="${prefix}-priority">${editing ? '<option value="preserve">Keep current priority</option>' : ''}<option value="notConfigured">Background / Intune default</option><option value="foreground" ${!editing && value.deliveryOptimizationPriority === 'foreground' ? 'selected' : ''}>Foreground</option></select></label>${editing ? '' : `<label>Notifications<select name="${prefix}-notifications">${['showAll', 'showReboot', 'hideAll'].map((v) => `<option value="${v}" ${value.notifications === v ? 'selected' : ''}>${{ showAll: 'All notifications', showReboot: 'Restart notifications', hideAll: 'Hide notifications' }[v]}</option>`).join('')}</select></label>`}${restartGraceFields(value.restartGrace, prefix, editing)}</div></details>`;
}
function readAssignmentControls(form, prefix = 'control', editing = false) {
  const data = new FormData(form),
    id = data.get(prefix + '-filter'),
    priority = data.get(prefix + '-priority'),
    out = {};
  if (id !== 'preserve') out.filter = id ? { id, mode: data.get(prefix + '-filter-mode') } : null;
  if (priority !== 'preserve') out.deliveryOptimizationPriority = priority || 'notConfigured';
  if (!editing) out.notifications = data.get(prefix + '-notifications') || 'showAll';
  // Unused settings stay absent so saved policies keep their previous shape.
  const restartGrace = readRestartGrace(form, prefix, editing);
  if (restartGrace !== undefined) out.restartGrace = restartGrace;
  const availability = form.elements[prefix + '-availability'];
  if (availability && !availability.disabled && Number(availability.value) > 0)
    out.availabilityDays = Math.round(Number(availability.value));
  const zone = form.elements[prefix + '-timezone'];
  if (zone && !zone.disabled && zone.value === 'local') out.useLocalTime = true;
  return out;
}
const installerDefaults = {
  restartBehavior: 'basedOnReturnCode',
  allowAvailableUninstall: false,
  returnCodes: [
    { returnCode: 0, type: 'success' },
    { returnCode: 1707, type: 'success' },
    { returnCode: 3010, type: 'softReboot' },
    { returnCode: 1641, type: 'hardReboot' },
    { returnCode: 1618, type: 'retry' },
  ],
};
function installerPolicyFields(policy, existing = false) {
  const p = policy || installerDefaults;
  const fields = `${existing ? '' : '<label><input type="checkbox" name="installer-policy-enabled" ' + (policy ? 'checked' : '') + '>Configure settings for future publications</label>'}<p>${existing ? 'These settings update this existing Intune app.' : 'Saved settings are captured in the next build and applied to its new Intune publications.'} Return code 1618 stays a retry for genuine installer concurrency. Waiting outcomes use 1602 (user cancelled), deliberately unmapped by default; Intune retries at its next evaluation, about a day later.</p><label>Device restart behavior<select name="installer-restart">${['basedOnReturnCode', 'allow', 'suppress', 'force'].map((v) => `<option value="${v}" ${p.restartBehavior === v ? 'selected' : ''}>${{ basedOnReturnCode: 'Based on return codes', allow: 'Allow installer restart', suppress: 'Suppress restart', force: 'Force restart' }[v]}</option>`).join('')}</select></label><label>Maximum run time (minutes)<input name="installer-maxrun" type="number" min="1" max="1440" value="${p.maxRunTimeMinutes || 60}" data-configured="${p.maxRunTimeMinutes ? 'yes' : ''}"><small>Intune stops an installation that runs longer. Intune’s default is 60.</small></label><label><input type="checkbox" name="installer-uninstall" ${p.allowAvailableUninstall ? 'checked' : ''}>Allow Company Portal uninstall for available installation apps</label><label>Return codes<textarea name="installer-codes" rows="6">${esc(p.returnCodes.map((c) => c.returnCode + ' ' + c.type).join('\n'))}</textarea><small>One code and result per line: success, failed, softReboot, hardReboot or retry.</small></label>`;
  return existing
    ? fields
    : `<details><summary>Installer restart, run time and return codes</summary>${fields}</details>`;
}
function readInstallerPolicy(form, existing = false) {
  if (!existing && !form.elements['installer-policy-enabled'].checked) return null;
  const policy = {
    restartBehavior: form.elements['installer-restart'].value,
    allowAvailableUninstall: form.elements['installer-uninstall'].checked,
    returnCodes: form.elements['installer-codes'].value
      .trim()
      .split(/\r?\n/)
      .map((row) => {
        const [code, type, ...extra] = row.trim().split(/\s+/);
        if (extra.length || !/^[-]?\d+$/.test(code) || !type)
          throw Error('Use one integer code and result type on each line.');
        return { returnCode: Number(code), type };
      }),
  };
  // A profile that never set a run time keeps Intune's default without changing its build key.
  const run = form.elements['installer-maxrun'],
    minutes = Math.round(Number(run?.value));
  if (
    run &&
    Number.isFinite(minutes) &&
    minutes > 0 &&
    (existing || minutes !== 60 || run.dataset.configured)
  )
    policy.maxRunTimeMinutes = minutes;
  return policy;
}
function portalLink(value) {
  return /^https?:\/\/[^\s,]+$/i.test(String(value || '').trim()) ? String(value).trim() : '';
}
function recipeAppDetailsFields(recipe, liveApps = 0) {
  const p = {
      description: '',
      informationUrl: '',
      privacyUrl: '',
      developer: '',
      owner: '',
      featured: false,
      ...recipe.companyPortal,
    },
    m = {
      minimumFreeDiskSpaceMB: 0,
      minimumMemoryMB: 0,
      minimumProcessors: 0,
      minimumCpuSpeedMHz: 0,
      ...recipe.requirements,
    };
  return `<details><summary>Company Portal details and device requirements</summary><p>Used for each new upload. Changing them never needs a new package.</p><div class="field-grid"><label class="full-width">Description<textarea name="portal-description" rows="4" maxlength="10000">${esc(p.description)}</textarea><small>Shown in Company Portal. Leave empty to use “${esc(recipe.name || 'Application')} packaged with PSAppDeployToolkit”.</small></label><label>Information URL<input name="portal-information" type="url" maxlength="2048" value="${esc(p.informationUrl)}"></label><label>Privacy URL<input name="portal-privacy" type="url" maxlength="2048" value="${esc(p.privacyUrl)}"></label><label>Developer<input name="portal-developer" maxlength="200" value="${esc(p.developer)}"></label><label>Owner<input name="portal-owner" maxlength="200" value="${esc(p.owner)}"><small>For example the team responsible for this application.</small></label><label class="full-width"><input type="checkbox" name="portal-featured" ${p.featured ? 'checked' : ''}>Feature in Company Portal<small>Applies to installation apps; update-only apps are never offered to users.</small></label></div><h3>Device requirements</h3><p class="muted">Intune only installs on devices that meet every minimum. 0 means no minimum.</p><div class="field-grid"><label>Free disk space (MB)<input name="req-disk" type="number" min="0" max="10485760" value="${m.minimumFreeDiskSpaceMB}"></label><label>Memory (MB)<input name="req-memory" type="number" min="0" max="4194304" value="${m.minimumMemoryMB}"></label><label>Logical processors<input name="req-processors" type="number" min="0" max="1024" value="${m.minimumProcessors}"></label><label>Processor speed (MHz)<input name="req-cpu" type="number" min="0" max="100000" value="${m.minimumCpuSpeedMHz}"></label></div>${liveApps ? `<label><input type="checkbox" name="apply-app-details">Also update the ${liveApps} existing Intune app${liveApps === 1 ? '' : 's'} of this application<small>Writes these details and requirements to the apps FLYTIMP uploaded, without rebuilding or changing assignments.</small></label>` : ''}</details>`;
}
function readRecipeAppDetails(form, data) {
  const text = (name) => String(form.elements[name]?.value || '').trim(),
    count = (name) => Math.max(0, Math.round(Number(form.elements[name]?.value) || 0));
  data.companyPortal = {
    description: String(form.elements['portal-description']?.value || '').trim(),
    informationUrl: text('portal-information'),
    privacyUrl: text('portal-privacy'),
    developer: text('portal-developer'),
    owner: text('portal-owner'),
    featured: !!form.elements['portal-featured']?.checked,
  };
  data.requirements = {
    minimumFreeDiskSpaceMB: count('req-disk'),
    minimumMemoryMB: count('req-memory'),
    minimumProcessors: count('req-processors'),
    minimumCpuSpeedMHz: count('req-cpu'),
  };
  const apply = !!form.elements['apply-app-details']?.checked;
  for (const key of Object.keys(data))
    if (/^(portal|req)-|^apply-app-details$/.test(key)) delete data[key];
  return apply;
}
function appDetailsSummary(result) {
  const count = (status) => result.results.filter((r) => r.status === status).length,
    failed = result.results.filter((r) => r.status === 'failed');
  return `Intune apps: ${count('updated')} updated, ${count('unchanged')} already current${failed.length ? `, ${failed.length} not updated (${failed.map((r) => (r.version || r.appId) + ': ' + failureText(r.error)).join('; ')})` : ''}.`;
}
// Vendor updater control. applicationForm loads the maintained catalogue and the matcher recipe-validation.js
// shares with the server; a profile's own settings replace any maintained policy and only turn updates off.
let updaterCatalogue = {
  policies: [],
  match: (/** @type {BrowserRecipe} */ recipe, /** @type {BrowserUpdaterPolicy[]} */ policies) =>
    null,
};
function updaterLines(actions = []) {
  return actions
    .map((a) =>
      a.type === 'registry'
        ? ['registry', a.key, a.name, a.kind, a.value].join(' | ')
        : ['argument', a.value, ...(a.installerTypes || [])].join(' | '),
    )
    .join('\n');
}
function parseUpdaterActions(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const fail = () => {
        throw new Error(
          'Custom updater setting ' +
            (index + 1) +
            ': use "registry | policy key | value name | DWord or String | value" or "argument | installer argument", optionally ending with "| msi" or "| exe".',
        );
      };
      const parts = line.split('|').map((part) => part.trim()),
        type = parts[0].toLowerCase();
      if (type === 'registry' && parts.length >= 5) {
        const kind = { dword: 'DWord', string: 'String' }[parts[3].toLowerCase()] || fail(),
          value = parts.slice(4).join('|').trim();
        if (kind === 'DWord' && !/^\d+$/.test(value)) fail();
        return {
          type: 'registry',
          key: parts[1].replace(/^HKEY_LOCAL_MACHINE\\/i, 'HKLM\\'),
          name: parts[2],
          kind,
          value: kind === 'DWord' ? Number(value) : value,
        };
      }
      if (type === 'argument' && parts.length >= 2) {
        const types = [];
        while (parts.length > 2 && /^(msi|exe)$/i.test(parts.at(-1)))
          types.unshift(parts.pop().toLowerCase());
        const value = parts.slice(1).join('|').trim();
        if (!value) fail();
        return {
          type: 'installArgument',
          value,
          ...(types.length ? { installerTypes: [...new Set(types)] } : {}),
        };
      }
      return fail();
    });
}
function updaterFieldsBody(recipe, choice, draft) {
  const policies = updaterCatalogue.policies,
    matched = updaterCatalogue.match({ ...recipe, updaterPolicyId: undefined }, policies),
    custom = choice === '@custom',
    policy = custom ? null : choice ? policies.find((p) => p.id === choice) : matched,
    modes = custom
      ? ['disable']
      : policy
        ? ['disable', ...(policy.enable.length ? ['enable'] : [])]
        : [],
    mode = recipe.updaterControl;
  return (
    `<p>Built into the package: changing it needs a new package and deployment.</p><div class="field-grid"><label>Updater policy<select name="updater-policy"><option value="">${matched ? 'Matched from the source: ' + esc(matched.name) : 'None matched from the source'}</option><optgroup label="Maintained policies">${policies.map((p) => `<option value="${esc(p.id)}" ${choice === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</optgroup><option value="@custom" ${custom ? 'selected' : ''}>Custom settings for this profile</option></select></label><label>Vendor updater<select name="updaterControl" ${modes.length ? '' : 'disabled'}><option value="preserve">Preserve current policy</option>${modes.includes('disable') ? `<option value="disable" ${mode === 'disable' ? 'selected' : ''}>Disable built-in updates</option>` : ''}${modes.includes('enable') ? `<option value="enable" ${mode === 'enable' ? 'selected' : ''}>Enable built-in updates</option>` : ''}</select></label></div>` +
    (policy
      ? `<p>${esc(policy.scope)}${policy.minimumVersion ? ' Needs version ' + esc(policy.minimumVersion) + ' or newer.' : ''} <a href="${esc(policy.reference)}" target="_blank" rel="noopener noreferrer">Vendor documentation</a></p>`
      : custom
        ? `<label>Custom settings<textarea name="updater-actions" rows="3" spellcheck="false" placeholder="registry | HKLM\\SOFTWARE\\Policies\\Vendor\\App | DisableAutoUpdate | DWord | 1">${esc(draft)}</textarea><small>One per line, as the vendor documents them. <code>registry | key | value name | DWord or String | value</code> sets a machine policy under HKLM\\SOFTWARE\\Policies after installation. <code>argument | installer argument</code> is given to the installer; end it with <code>| msi</code> or <code>| exe</code> when only that installer accepts it.</small></label>`
        : '<p class="muted">No maintained policy matches this source, so the vendor’s own updater behavior is kept. Choose a maintained policy or enter custom settings to control it.</p>')
  );
}
function recipeInstallerFields(recipe) {
  const choice = recipe.updaterActions?.length ? '@custom' : recipe.updaterPolicyId || '';
  return (
    installerPolicyFields(recipe.installerPolicy) +
    `<details><summary>Vendor automatic updates</summary><div id="updater-fields">${updaterFieldsBody(recipe, choice, updaterLines(recipe.updaterActions))}</div></details>`
  );
}
// The section follows the source fields, so a changed application ID shows the policy it now matches.
function bindUpdaterFields(form) {
  if (form.dataset.updaterBound) return;
  form.dataset.updaterBound = '1';
  let draft = '';
  form.addEventListener('change', (e) => {
    if (
      !['source', 'evergreenName', 'wingetId', 'updater-policy'].includes(
        /** @type {HTMLInputElement} */ (e.target).name,
      )
    )
      return;
    const box = /** @type {HTMLElement} */ (form.querySelector('#updater-fields')),
      el = form.elements,
      value = (name) => el[name]?.value || '';
    if (!box) return;
    if (el['updater-actions']) draft = el['updater-actions'].value;
    box.innerHTML = updaterFieldsBody(
      {
        source: value('source'),
        evergreenName: value('evergreenName'),
        wingetId: value('wingetId'),
        updaterControl: value('updaterControl'),
      },
      value('updater-policy'),
      draft,
    );
  });
}
function updaterSummary(form) {
  const el = form.elements,
    value = (name) => el[name]?.value || '',
    control = el.updaterControl,
    mode = control && !control.disabled ? control.value : 'preserve';
  if (mode === 'preserve') return 'Vendor behavior kept';
  const choice = value('updater-policy'),
    action = mode === 'enable' ? 'Enabled' : 'Disabled';
  if (choice === '@custom') return action + ' with custom settings';
  const policy = updaterCatalogue.match(
    {
      source: value('source'),
      evergreenName: value('evergreenName'),
      wingetId: value('wingetId'),
      updaterPolicyId: choice || undefined,
    },
    updaterCatalogue.policies,
  );
  return action + (policy ? ' with the ' + policy.name + ' policy' : '');
}
function readUpdaterFields(form, data) {
  const el = form.elements,
    choice = el['updater-policy']?.value || '',
    control = el.updaterControl;
  data.updaterControl = control && !control.disabled ? control.value : 'preserve';
  data.updaterPolicyId = choice && choice !== '@custom' ? choice : null;
  data.updaterActions =
    choice === '@custom' ? parseUpdaterActions(el['updater-actions']?.value) : null;
  delete data['updater-policy'];
  delete data['updater-actions'];
  if (choice === '@custom' && data.updaterControl === 'disable' && !data.updaterActions.length)
    throw new Error('Enter the custom updater settings, or choose Preserve current policy');
}
async function installerSettingsForm(appId) {
  const opening = modalCheckpoint(true);
  const scope = tenantId,
    directory = state.tenant.directoryId,
    data =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/deployments/${string}/installer-settings`>>} */ (
        scoped('/deployments/' + appId + '/installer-settings')
      );
  if (!opening()) return;
  if (scope !== tenantId || directory !== state.tenant.directoryId) return;
  const app =
    state.inventory?.directoryId === directory
      ? state.inventory.apps.find((item) => item.id === appId)
      : null;
  modal(
    `<h2>Installer restart, run time and return codes${app?.name ? ' · ' + esc(app.name) : ''}</h2><form id="installer-settings-form">${installerPolicyFields(data.policy, true)}<footer class="dialog-footer"><button type="button" id="installer-settings-cancel">Cancel</button><button type="submit" class="primary">Apply to Intune app</button></footer></form>`,
  );
  $('#installer-settings-cancel').onclick = closeModal;
  $('#installer-settings-form').onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      if (scope !== tenantId || directory !== state.tenant.directoryId) return;
      const ownsDialog = modalCheckpoint();
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/deployments/${string}/installer-settings`>>} */ (
        scoped('/deployments/' + appId + '/installer-settings', 'PUT', {
          revision: data.revision,
          policy: readInstallerPolicy(/** @type {BrowserForm} */ (e.target), true),
        })
      );
      if (ownsDialog()) await deploymentForm(appId);
      toast('Installer settings saved.', false, scope);
    });
  };
}
