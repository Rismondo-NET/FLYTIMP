function runningAppWarnings(p, deployMode) {
  const warnings = [];
  if (!p.enabled) return '';
  if (
    ['Silent', 'NonInteractive'].includes(deployMode) &&
    ['install', 'update'].some((a) => p[a]?.behavior === 'prompt')
  )
    warnings.push(
      `${deployMode} never prompts. Select Auto install UI mode to allow prompts when a user is available.`,
    );
  if (
    p.discoverFromInstallLocation &&
    ['install', 'update', 'uninstall'].some(
      (a) =>
        (p[a]?.behavior || 'proceed') === 'proceed' ||
        (p[a]?.behavior === 'prompt' && p[a]?.noUserBehavior === 'proceed'),
    )
  )
    warnings.push(
      'Installing while the application is running can make the installer fail and roll back; some installers then remove the existing installation.',
    );
  return warnings.join(' ');
}
function runningAppInstallMode(recipe, form) {
  return (
    form?.elements.namedItem('profile-deployMode')?.value ||
    recipe?.profileSettings?.deployMode ||
    (typeof state !== 'undefined' && state.tenant?.settings?.deployMode) ||
    'Silent'
  );
}
function recipeRunningAppFields(recipe) {
  const p = recipe.runningApp || {},
    options = (pairs, value) =>
      pairs
        .map(
          ([v, label]) =>
            `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(label)}</option>`,
        )
        .join('');
  return `<section class="running-app-default-summary"><h3>Running applications during updates</h3><p id="running-app-effective" role="status">Checking effective policy for this recipe...</p><label class="check"><input type="checkbox" name="runningAppDefaultOff" ${recipe.runningAppDefault === 'off' ? 'checked' : ''}> Exclude this recipe from the platform default</label><small>Explicit recipe policy below takes priority. Defaults are resolved when content is built; first installs without a conflict proceed.</small></section><details class="script-editor"><summary>Running applications and user deferrals${p.enabled ? ' · Enabled' : ''}</summary><div id="running-app-catalogue"></div><label class="check"><input type="checkbox" name="runningAppEnabled" ${p.enabled ? 'checked' : ''}> Enable application conflict policy</label><p>Changes affect future builds. Install, update-only and uninstall publications use their own policy. Skip, deferral and unattended retry return 1602. Intune shows &quot;user cancelled&quot; and retries at the next evaluation, about a day later. Exit 1618 remains a genuine concurrent installation code. Waiting never confirms installation.</p><label>Conflicting executables (one per line; optional description after |)<textarea name="runningAppProcesses" rows="4" placeholder="app.exe | Application">${esc((p.processes || []).map((x) => x.name + (x.description ? ' | ' + x.description : '')).join('\n'))}</textarea></label><p><button type="button" id="running-app-retry-preset">Enable prompt and retry policy</button></p><p class="muted">Enables discovery and replaces all three action settings: prompt with three deferrals, at least 24 hours between prompts, retry when unattended or after 600 seconds, no request to close applications or relaunch blocking. A rare prompt race can end an application that starts in another session. Selects Auto install UI mode. Save the profile to apply changes to future builds.</p>${Object.hasOwn(p, 'closeAfterDeferrals') ? `<input type="hidden" name="runningAppCloseAfterDeferrals" value="${p.closeAfterDeferrals === true}">` : ''}<label>Dialog language<select name="runningAppLanguage">${options(
    [
      'auto',
      'ar',
      'bg',
      'cs',
      'da',
      'de',
      'en',
      'el',
      'es',
      'fi',
      'fr',
      'he',
      'hu',
      'it',
      'ja',
      'ko',
      'lv',
      'nl',
      'nb',
      'pl',
      'pt',
      'pt-BR',
      'ru',
      'sk',
      'sv',
      'tr',
      'zh-CN',
      'zh-HK',
    ].map((x) => [x, x === 'auto' ? 'Detect user language' : x]),
    p.language || 'auto',
  )}</select></label><div class="field-grid"><label class="check"><input type="checkbox" name="runningAppDiscover" data-present="${Object.hasOwn(p, 'discoverFromInstallLocation')}" ${p.discoverFromInstallLocation ? 'checked' : ''}> Discover conflicts by application identity and install roots</label><label>Minimum hours between prompts (optional)<input name="runningAppDeferInterval" type="number" min="1" max="168" value="${p.deferIntervalHours ?? ''}"><small>Use 24 hours to avoid repeated prompts during short retries.</small></label><label>Try silently before first prompt (days, optional)<input name="runningAppSilentDays" type="number" min="0" max="100" value="${p.silentDays ?? ''}"><small>Conflicts return retry during this window. An explicit deadline takes priority.</small></label></div><p class="warning" id="running-app-warnings" role="status">${esc(runningAppWarnings(p, runningAppInstallMode(recipe)))}</p><div class="field-grid running-app-actions">${[
    'install',
    'update',
    'uninstall',
  ]
    .map((action) => {
      const r = p[action] || {};
      return `<fieldset><legend>${{ install: 'Install', update: 'Update-only', uninstall: 'Uninstall' }[action]}</legend><label>When a conflicting application runs<select name="runningApp_${action}_behavior">${options(
        [
          ['proceed', 'Proceed without closing'],
          ['skip', 'Skip and retry later'],
          ['close', 'Force close'],
          ['prompt', 'Prompt user'],
        ],
        r.behavior || 'proceed',
      )}</select></label><label>When prompts cannot be shown<select name="runningApp_${action}_noUserBehavior">${options(
        [
          ['skip', 'Skip and retry later'],
          ['proceed', 'Proceed without closing'],
          ['close', 'Force close'],
        ],
        r.noUserBehavior || 'skip',
      )}</select></label><p class="muted">Applies in Silent/NonInteractive mode, with no active user, or multiple logged-on sessions (including disconnected sessions).</p><label>Allowed deferrals<input name="runningApp_${action}_deferTimes" type="number" min="0" max="100" value="${r.deferTimes ?? 3}"></label><label>Deferral deadline (ISO date/time with timezone, optional)<input name="runningApp_${action}_deferDeadline" placeholder="2026-12-01T18:00:00Z" value="${esc(r.deferDeadline || '')}"></label><label>Prompt timeout (seconds)<input name="runningApp_${action}_timeoutSeconds" type="number" min="30" max="3300" value="${r.timeoutSeconds ?? 600}"></label><label>On timeout<select name="runningApp_${action}_timeoutAction">${options(
        [
          ['retry', 'Skip and retry later'],
          ['close', 'Force close after countdown'],
        ],
        r.timeoutAction || 'retry',
      )}</select></label><label class="check"><input name="runningApp_${action}_blockRelaunch" type="checkbox" ${r.blockRelaunch ? 'checked' : ''}> Block relaunch until deployment exits</label><label>Branded message<textarea name="runningApp_${action}_message" maxlength="1000" rows="3">${esc(r.message || '')}</textarea></label></fieldset>`;
    })
    .join(
      '',
    )}</div><p role="note">Forced closure can lose unsaved work. Relaunch blocking requires administrator rights and PSADT's interactive client. PSADT localizes its controls; enter your message in the selected language. Reboot outcomes remain separate from successful detection.</p><p id="running-app-preview" role="status"></p></details>`;
}
function readRecipeRunningAppFields(form) {
  const field = (name) => form.elements.namedItem(name),
    policy = {
      enabled: field('runningAppEnabled').checked,
      processes: field('runningAppProcesses')
        .value.split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, ...rest] = line.split('|');
          return { name: name.trim(), description: rest.join('|').trim() };
        }),
      language: field('runningAppLanguage').value,
    };
  const discovery = field('runningAppDiscover');
  const afterDeferrals = field('runningAppCloseAfterDeferrals');
  if (afterDeferrals) policy.closeAfterDeferrals = afterDeferrals.value === 'true';
  if (discovery?.checked || discovery?.dataset?.present === 'true')
    policy.discoverFromInstallLocation = discovery.checked;
  for (const [name, key] of [
    ['runningAppDeferInterval', 'deferIntervalHours'],
    ['runningAppSilentDays', 'silentDays'],
  ]) {
    const value = field(name)?.value;
    if (value !== undefined && value !== '') policy[key] = Number(value);
  }
  for (const action of ['install', 'update', 'uninstall']) {
    const get = (key) => field(`runningApp_${action}_${key}`);
    policy[action] = {
      behavior: get('behavior').value,
      noUserBehavior: get('noUserBehavior').value,
      deferTimes: Number(get('deferTimes').value),
      deferDeadline: get('deferDeadline').value.trim(),
      timeoutSeconds: Number(get('timeoutSeconds').value),
      timeoutAction: get('timeoutAction').value,
      blockRelaunch: get('blockRelaunch').checked,
      message: get('message').value,
    };
  }
  const optOut = field('runningAppDefaultOff');
  return {
    runningApp: policy,
    ...(optOut ? { runningAppDefault: optOut.checked ? 'off' : null } : {}),
  };
}
function matchRunningAppProfile(recipe, profiles) {
  const source = recipe.source || 'evergreen',
    id = source === 'evergreen' ? recipe.evergreenName : source === 'winget' ? recipe.wingetId : '';
  if (!id) return null;
  const matches = profiles.filter((p) =>
    p.matches.some(
      (m) =>
        m.source === source &&
        m.id.toLowerCase() === id.trim().toLowerCase() &&
        Object.entries(m.filters || {}).every(([key, value]) => recipe.filters?.[key] === value),
    ),
  );
  return matches.length === 1 ? matches[0] : null;
}
function useRunningAppProcessList(form, profile) {
  form.elements.namedItem('runningAppProcesses').value = profile.processes
    .map((p) => p.name + (p.description ? ' | ' + p.description : ''))
    .join('\n');
}
function useRunningAppRetryPreset(form) {
  const field = (name) => form.elements.namedItem(name);
  const discovery = field('runningAppDiscover');
  if (!field('runningAppProcesses').value.trim() && !discovery) return false;
  if (discovery) {
    discovery.checked = true;
    discovery.dataset.present = 'true';
  }
  if (field('runningAppDeferInterval')) field('runningAppDeferInterval').value = '24';
  if (field('profile-deployMode')) field('profile-deployMode').value = 'Auto';
  field('runningAppEnabled').checked = true;
  for (const action of ['install', 'update', 'uninstall']) {
    const values = {
      behavior: 'prompt',
      noUserBehavior: 'skip',
      deferTimes: 3,
      deferDeadline: '',
      timeoutSeconds: 600,
      timeoutAction: 'retry',
      blockRelaunch: false,
      message: '',
    };
    for (const [key, value] of Object.entries(values)) {
      const input = field(`runningApp_${action}_${key}`);
      if (typeof value === 'boolean') input.checked = value;
      else input.value = String(value);
    }
  }
  return true;
}
function bindRunningAppCatalogue(form, profiles, update) {
  const box = /** @type {HTMLElement} */ (form.querySelector('#running-app-catalogue')),
    preset = /** @type {HTMLButtonElement} */ (form.querySelector('#running-app-retry-preset'));
  if (!box || !preset) return;
  const field = (name) => form.elements.namedItem(name),
    read = () => {
      try {
        return {
          source: field('source').value,
          evergreenName: field('evergreenName').value,
          wingetId: field('wingetId').value,
          filters: JSON.parse(field('filters').value || '{}'),
        };
      } catch {
        return null;
      }
    };
  const render = () => {
    const recipe = read(),
      profile = recipe && matchRunningAppProfile(recipe, profiles);
    if (!profile) {
      box.innerHTML =
        '<p class="muted">No verified process list matches this source and its filters. Enable identity and install-root discovery, or supply additional reviewed executable names. Process names are never guessed.</p>';
      return;
    }
    box.innerHTML = `<p><strong>${esc(profile.name)}</strong> · process list reviewed ${esc(profile.reviewedAt)}</p><p>${esc(profile.processes.map((p) => p.name + '.exe').join(', '))}</p><p>${esc(profile.notes)}</p><p>${profile.references.map((url, i) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Source ${i + 1}</a>`).join(' · ')}</p><button type="button" id="running-app-use-list">Use catalogue process list</button><p class="muted">Replaces the process list only. Your enabled state and action settings remain unchanged. You can edit the copied list; catalogue updates never replace saved profile choices.</p>`;
    /** @type {HTMLButtonElement} */ (box.querySelector('#running-app-use-list')).onclick = () => {
      useRunningAppProcessList(form, profile);
      update();
    };
  };
  for (const name of ['source', 'evergreenName', 'wingetId', 'filters']) {
    const input = field(name);
    input.addEventListener('input', render);
    input.addEventListener('change', render);
  }
  preset.onclick = () => {
    if (useRunningAppRetryPreset(form)) update();
    else {
      field('runningAppProcesses').focus();
      $('#running-app-preview').textContent =
        'Enter or adopt a reviewed process list before enabling prompt and retry.';
    }
  };
  render();
}
function bindRecipeRunningApp(profiles = []) {
  const form = $('#application-form'),
    preview = $('#running-app-preview');
  if (!form || !preview) return;
  const update = () => {
    const p = readRecipeRunningAppFields(form).runningApp;
    preview.textContent = p.enabled
      ? `${consoleCount(p.processes.length, 'conflicting executable', 'conflicting executables')}. ${['install', 'update', 'uninstall'].map((a) => `${consoleLabel(a)}: ${consoleLabel(p[a].behavior)}; unattended: ${consoleLabel(p[a].noUserBehavior)}; timeout: ${consoleLabel(p[a].timeoutAction)} after ${consoleNumber(p[a].timeoutSeconds)}s`).join('. ')}. Skip, deferral and unattended retry return 1602. Intune shows "user cancelled" and retries at the next evaluation, about a day later. They never confirm installation. Exit 1618 remains a genuine concurrent installation code. Multiple logged-on sessions use the unattended behavior. A prompt with retry never asks the toolkit to close applications; in a rare race an application that starts in another session while a prompt is open can be ended when the prompt ends.`
      : 'No explicit recipe policy: the platform default is resolved at build time.';
    refreshRunningAppEffective(form);
    const warning = $('#running-app-warnings');
    if (warning) warning.textContent = runningAppWarnings(p, runningAppInstallMode(null, form));
  };
  for (const input of /** @type {NodeListOf<HTMLElement>} */ (
    form.querySelectorAll('[name^="runningApp"]')
  ))
    input.addEventListener('input', () => {
      if (input.getAttribute('name') === 'runningAppDiscover') input.dataset.present = 'true';
      update();
    });
  for (const name of ['profile-deployMode', 'installContext'])
    /** @type {HTMLElement | null} */ (form.elements.namedItem(name))?.addEventListener(
      'change',
      update,
    );
  bindRunningAppCatalogue(form, profiles, update);
  update();
}

const runningAppModeLabels = {
  off: 'Off · no platform conflict gate',
  wait: 'Wait until the application closes',
  prompt: 'Notify and allow deferrals',
  'prompt-close': 'Notify, then allow closing after deferrals',
};
const runningAppModeHelp = {
  off: 'No platform discovery, prompts or policy waits; the learned-conflict gate is disabled. Explicit recipe policies still apply. In-use recognition, snapshots and missing-only restoration remain enabled where eligible.',
  wait: 'Discover running applications and skip until they close. No prompts or forced closure.',
  prompt:
    'One active user can defer at the selected interval. With no promptable user, wait. This setting never asks the toolkit to close applications; in a rare race an application that starts in another session while a prompt is open can be ended when the prompt ends.',
  'prompt-close':
    'Only after the allowed deferrals are used, a final countdown can close instances owned by the interactive user in that session. Unsaved work can be lost. Other-session or service instances, or no promptable user, follow unattended waiting. The same rare prompt race can end a new instance in another session.',
};
function runningAppEffectiveMarkup(result) {
  const p = result.recipe.runningApp;
  const prompting =
    p?.enabled && ['install', 'update'].some((action) => p[action].behavior === 'prompt');
  const cadence = prompting
    ? `${consoleCount(p.update.deferTimes, 'deferral')} · ${p.deferIntervalHours ? consoleCount(p.deferIntervalHours, 'hour') + ' between prompts' : 'no interval (zero deferrals)'} · ${consoleCount(p.silentDays, 'silent day')} · ${esc(consoleNumber(p.update.timeoutSeconds))}s timeout`
    : 'No prompt cadence applies';
  return `<strong>${esc(result.reason)}</strong>${p?.enabled ? ` Discovery ${p.discoverFromInstallLocation ? 'on' : 'off'} · install: ${esc(consoleLabel(p.install.behavior))}; update: ${esc(consoleLabel(p.update.behavior))} · ${cadence} · effective install UI: ${esc(consoleLabel(result.settings.deployMode))}.` : ''}${result.warnings.map((w) => ` <span class="warning">${esc(w)}</span>`).join('')}`;
}
const runningAppPreviewRequests = new WeakMap();
async function refreshRunningAppEffective(form) {
  const target = form.querySelector('#running-app-effective');
  if (!target || typeof scoped !== 'function') return;
  const request = {},
    scope = tenantId;
  runningAppPreviewRequests.set(form, request);
  try {
    const result = await scoped('/running-app/preview', 'POST', {
      recipe: {
        ...readRecipeRunningAppFields(form),
        installContext: form.elements.namedItem('installContext')?.value || 'system',
      },
      settings: { deployMode: runningAppInstallMode(null, form) },
    });
    if (scope === tenantId && runningAppPreviewRequests.get(form) === request && target.isConnected)
      target.innerHTML = runningAppEffectiveMarkup(result);
  } catch (error) {
    if (scope === tenantId && runningAppPreviewRequests.get(form) === request && target.isConnected)
      target.textContent =
        'Effective policy unavailable. Correct the fields or reload the editor before building.';
  }
}
function runningAppSettingsSummary() {
  const view = state.runningAppSettings;
  return `<section class="panel" id="running-app-summary"><div class="panel-title"><div class="panel-title-copy"><h2>Running applications during updates</h2><p>${view ? esc(runningAppModeLabels[view.setting.mode]) : 'This setting is unavailable. Reload the customer view.'}</p></div>${view ? `<div class="actions"><button type="button" id="running-app-open">${currentUser.role === 'admin' ? 'Edit running-app policy' : 'View running-app policy'}</button></div>` : ''}</div></section>`;
}
function runningAppSettingsMarkup(view = state.runningAppSettings) {
  if (!view)
    return '<section class="panel running-app-settings" id="running-app-settings"><h3>Running applications during updates</h3><p role="status">Running-application settings are unavailable. Reload the customer view.</p></section>';
  const p = view.setting,
    admin = currentUser.role === 'admin';
  const numeric = (key, label, min, max) =>
    `<label>${label}<input name="ra-${key}" type="number" min="${min}" max="${max}" required value="${esc(p[key])}"></label>`;
  return `<section class="panel running-app-settings" id="running-app-settings"><h3>Running applications during updates</h3><p>Applies to future builds for this customer. Explicit recipe policies and exclusions take priority. Review Published content to deliver changes to existing publications.</p>${view.problem ? `<p role="alert">${esc(view.problem)}</p>` : ''}<form id="running-app-settings-form"><fieldset ${admin ? '' : 'disabled'}><label>When an application is running<select name="ra-mode">${Object.entries(
    runningAppModeLabels,
  )
    .map(
      ([value, label]) =>
        `<option value="${value}" ${p.mode === value ? 'selected' : ''}>${esc(label)}</option>`,
    )
    .join(
      '',
    )}</select></label><p data-ra-help>${esc(runningAppModeHelp[p.mode])}</p><div class="field-grid">${numeric('deferTimes', 'Allowed deferrals', 0, 100)}${numeric('deferIntervalHours', 'Hours between prompts', 1, 168)}${numeric('timeoutSeconds', 'Prompt timeout (seconds)', 30, 3300)}${numeric('silentDays', 'Try silently first (days)', 0, 100)}${numeric('alertAfterDays', 'Alert after waiting (days)', 1, 100)}</div><small>Deferrals, timeout and silent days apply to notify modes. Hours between prompts applies only when deferrals are allowed; with zero deferrals it has no effect on content. Wait mode never prompts.</small><section data-ra-confirm hidden role="group" aria-label="Confirm application closing"><h4>Allow applications to close?</h4><p>Unsaved work can be lost when an application closes in the user’s session. Confirm this risk before saving.</p><label class="check"><input type="checkbox" name="ra-confirm"> I authorize closing only after deferrals are used and the final countdown, only for instances the interactive user can close in that session, accepting possible loss of unsaved work and the rare prompt race.</label></section></fieldset>${view.closeChosenAt ? `<p>Closing chosen by ${esc(view.closeChosenName || view.closeChosenBy)} on ${esc(date(view.closeChosenAt))}.</p>` : ''}<p data-ra-error role="alert" class="error-text"></p>${admin ? '<div class="dialog-footer"><button type="button" id="running-app-cancel">Cancel</button><button class="primary" type="submit">Save running-app policy</button></div>' : '<p class="muted">Only administrators can change this setting.</p>'}</form></section>`;
}
function bindRunningAppSettings() {
  const open = $('#running-app-open');
  if (open)
    open.onclick = () => {
      modal(runningAppSettingsMarkup());
      bindRunningAppSettings();
    };
  const form = /** @type {HTMLFormElement | null} */ ($('#running-app-settings-form'));
  if (!form) return;
  const cancel = $('#running-app-cancel');
  if (cancel) cancel.onclick = () => closeModal();
  const scope = tenantId,
    view = state.runningAppSettings,
    section = $('#running-app-settings'),
    submit = /** @type {HTMLButtonElement | null} */ (form.querySelector('button[type="submit"]'));
  const mode = /** @type {HTMLSelectElement} */ (form.elements.namedItem('ra-mode'));
  const confirmation = /** @type {HTMLElement} */ (form.querySelector('[data-ra-confirm]'));
  const confirm = /** @type {HTMLInputElement} */ (form.elements.namedItem('ra-confirm'));
  mode.onchange = () => {
    form.querySelector('[data-ra-help]').textContent = runningAppModeHelp[mode.value];
    confirmation.hidden = true;
    confirm.checked = false;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!submit || submit.disabled || !form.isConnected) return;
    if (mode.value === 'prompt-close' && (confirmation.hidden || !confirm.checked)) {
      confirmation.hidden = false;
      confirm.focus();
      return;
    }
    const data = new FormData(form);
    const setting = { ...view.setting, mode: mode.value };
    for (const key of [
      'deferTimes',
      'deferIntervalHours',
      'timeoutSeconds',
      'silentDays',
      'alertAfterDays',
    ])
      setting[key] = Number(data.get('ra-' + key));
    submit.disabled = true;
    try {
      const saved = await api(`/tenants/${scope}/running-app/settings`, 'PUT', {
        revision: view.revision,
        expectedDirectoryId: view.directoryId,
        setting,
        ...(mode.value === 'prompt-close' ? { confirmClose: true } : {}),
      });
      if (scope !== tenantId || view.directoryId !== (state.tenant?.directoryId || '')) return;
      if (state.runningAppSettings?.revision === view.revision) state.runningAppSettings = saved;
      if (form.isConnected && section === $('#running-app-settings')) {
        const restoreFocus = section.contains(document.activeElement);
        const inDialog = $('#modal')?.contains(section);
        if (inDialog) closeModal();
        else section.outerHTML = runningAppSettingsMarkup();
        const summary = $('#running-app-summary');
        if (summary) summary.outerHTML = runningAppSettingsSummary();
        bindRunningAppSettings();
        if (restoreFocus || inDialog)
          $(
            inDialog ? '#running-app-open' : '#running-app-settings-form button[type="submit"]',
          )?.focus({ preventScroll: true });
      }
      toast('Running-application setting saved. Review Published content for existing packages.');
    } catch (caught) {
      if (form.isConnected)
        form.querySelector('[data-ra-error]').textContent = /** @type {BrowserServiceError} */ (
          caught
        ).message;
    } finally {
      submit.disabled = false;
    }
  };
}
function runningAppNoticeMarkup() {
  if (!state.runningAppSettings?.notice) return '';
  return `<section class="information-note running-app-notice" role="status"><div><h2>Updates now wait for running applications</h2><p>Updates wait when a covered application is running. Review the running-application setting and Update health before rollout.</p><details><summary>What changed</summary><p>This upgrade changes package content for covered SYSTEM recipes. Published content lists affected publications; automatic build subscriptions can rebuild the same version at the next source check. Existing package validation becomes stale. Detection fixes previously blocked as current can become eligible under your effective fix workflow (auto-apply by default). After this upgrade, automatic detection fixes rebuild with the current generator and carry the new default policy, including before this notice is acknowledged. The hold applies only when the platform default is the sole content difference; content published before this release also differs in generator inputs, so this upgrade wave is not held. A held fix waits until the setting is saved or the notice is dismissed; manual approval remains available. After acknowledgement, eligible detection fixes can automatically rebuild and republish under current or rings publishing policies. Automatic build subscriptions and fixes with other content changes can still republish before acknowledgement. Review Update health before rollout. Services are excluded from discovery gates; other interactive sessions can keep updates waiting until they close (explicit recipe close or proceed are administrator escapes). The notify setting never asks the toolkit to close applications; in a rare race an application that starts in another session while a prompt is open can be ended when the prompt ends. Intentional closing requires an administrator choice.</p></details><a href="#settings/package-defaults" data-running-app-setting>Review running-application setting</a></div>${currentUser.role === 'admin' ? '<button type="button" id="running-app-notice-dismiss">Dismiss notice</button>' : ''}</section>`;
}
const runningAppNoticeLinks = new WeakSet();
function bindRunningAppNotice() {
  document.querySelectorAll('[data-running-app-setting]').forEach((node) => {
    if (runningAppNoticeLinks.has(node)) return;
    runningAppNoticeLinks.add(node);
    node.addEventListener('click', (event) => {
      event.preventDefault();
      if ($('#modal')?.open) closeModal();
      location.hash = '#settings/package-defaults';
    });
  });
  const dismiss = $('#running-app-notice-dismiss');
  if (dismiss)
    dismiss.onclick = () =>
      perform(async () => {
        const scope = tenantId;
        const saved = await api(`/tenants/${scope}/running-app/notice/dismiss`, 'POST', {});
        if (scope === tenantId) {
          state.runningAppSettings = saved;
          render();
        }
      });
}
