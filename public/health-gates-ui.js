let healthData = /** @type {BrowserHealthData} */ (null),
  healthScope = '',
  healthCheckedAt = '',
  healthLoading = false;
const uncountedStageRule =
  'A stage with groups FLYTIMP cannot count, such as groups of users, continues after its delay and stops when several devices fail.';
/** What is in force for new updates. */
function healthRule(data) {
  if (data.saved)
    return `Health gates are ${data.policy.enabled ? 'enabled' : 'off'} for future rollouts.`;
  const stages =
    state.ringTemplate?.length ||
    state.subscription?.some((row) => row.rings?.length) ||
    state.rollout?.some(
      (row) => ['active', 'paused'].includes(row.status) && row.rings?.length > 1,
    );
  return stages
    ? 'Updates in stages stop by themselves when several devices or more than 10% of a stage fail, or when too few of a stage report for 7 days. ' +
        uncountedStageRule
    : 'This customer does not deliver updates in stages, so there is nothing to check.';
}
const healthKey = () => tenantId + ':' + state.tenant.directoryId;
function healthGatesView() {
  const data = healthScope === healthKey() ? healthData : null;
  return (
    title(
      '',
      'Health gates',
      'Hold back an update when too many devices fail or too few report.',
      (currentUser.role === 'admin'
        ? '<button id="health-config" class="primary">Edit health gate policy</button>'
        : '') +
        adminChecked(
          data ? healthCheckedAt : '',
          '<button id="health-refresh" class="link-button">Refresh</button>',
        ),
    ) +
    `<section class="panel"><p>${data ? healthRule(data) : ''}</p>${!data?.saved ? '' : `<details class="how-it-works"><summary>How this works</summary><p>Rollouts already in progress keep the policy they started with. Manual approvals and ring delays still apply.</p><p>Only static Windows device security groups and All Devices without filters are supported. Missing data never passes a gate. Group membership changes pause the rollout, and devices that are offline or not applicable still count.</p></details>`}</section>${
      data
        ? data.rollouts
            .map(
              (r) =>
                `<section class="panel"><h2>${esc(r.version || r.targetVersion)} · ${esc(r.status)}</h2><p>${esc(r.kind)} · ${esc(r.id)}</p>${r.rings
                  .map((ring, index) => {
                    const d = data.decisions.find(
                        (d) => d.kind === r.kind && d.rolloutId === r.id && d.index === index,
                      ),
                      p = data.populations.find(
                        (p) => p.kind === r.kind && p.rolloutId === r.id && p.index === index,
                      );
                    return `<h3>${esc(ring.name)}</h3><p>${esc(d?.status || ring.status)} — ${esc(d?.reason || 'Awaiting assignment and evidence')}</p><p>Frozen population: ${p?.deviceIds.length ?? 'Unknown'} · Fresh observations: ${d?.covered ?? 'Unknown'} · Current-version installed: ${d?.counts?.installed ?? 'Unknown'} · Failures: ${d?.counts?.failed ?? 'Unknown'}</p>${p ? `<details><summary>Frozen device IDs and denominator</summary><p>${esc(p.semantics)}</p><pre>${esc(p.deviceIds.join('\n'))}</pre></details>` : ''}`;
                  })
                  .join(
                    '',
                  )}${currentUser.role === 'admin' && !['completed', 'cancelled'].includes(r.status) ? `<button data-health-override="${esc(r.id)}" data-kind="${r.kind}">Review scoped exception</button>` : ''}</section>`,
            )
            .join('') ||
          (data.saved
            ? empty(
                'No health-gated rollouts',
                'The policy applies when a new rollout first reaches its assignment stage.',
              )
            : '')
        : empty('Loading health evidence', '')
    }`
  );
}
async function loadHealthGates() {
  const key = healthKey(),
    scope = tenantId;
  healthLoading = true;
  try {
    const data = await api(`/tenants/${scope}/health-gates`);
    if (key !== healthKey()) return;
    healthData = data;
    healthCheckedAt = new Date().toISOString();
    healthScope = key;
    if (page === 'health-gates') render();
  } finally {
    healthLoading = false;
  }
}
function bindHealthGates() {
  if (page !== 'health-gates') return;
  if ((!healthData || healthScope !== healthKey()) && !healthLoading) perform(loadHealthGates);
  if ($('#health-refresh')) $('#health-refresh').onclick = () => perform(loadHealthGates);
  if ($('#health-config')) $('#health-config').onclick = healthPolicyForm;
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-health-override]')
  ).forEach(
    (b) => (b.onclick = () => healthOverrideForm(b.dataset.kind, b.dataset.healthOverride)),
  );
}
const healthWeekdays = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
function healthWindowMarkup(window = { days: [], start: '09:00', end: '17:00' }) {
  return `<fieldset class="health-window"><legend>Maintenance window</legend><div class="health-window-days">${healthWeekdays.map((day, index) => `<label class="check-row"><input name="day" type="checkbox" value="${index}" ${window.days.includes(index) ? 'checked' : ''}>${day}</label>`).join('')}</div><div class="field-grid"><label>Start time<input name="start" type="time" value="${esc(window.start)}" required></label><label>End time<input name="end" type="time" value="${esc(window.end)}" required></label></div><p class="error-text" role="alert" hidden>Choose at least one day for this window.</p><button type="button" data-health-remove-window>Remove window</button></fieldset>`;
}
function healthPolicyWindows(form) {
  return [...form.querySelectorAll('.health-window')].map((window) => ({
    days: [...window.querySelectorAll('input[name="day"]:checked')].map((day) => Number(day.value)),
    start: window.querySelector('[name="start"]').value,
    end: window.querySelector('[name="end"]').value,
  }));
}
function healthPolicyForm() {
  const policy = healthData?.policy;
  if (!policy) return;
  const key = healthKey(),
    scope = tenantId,
    directory = state.tenant.directoryId;
  modal(
    `<h2>Health gate policy</h2><p>${healthData.saved ? 'These settings apply to future rollouts.' : healthRule(healthData) + ' A saved policy replaces this for future rollouts.'}</p><form id="health-form"><label class="check-row"><input type="checkbox" name="enabled" ${policy.enabled ? 'checked' : ''}> Enable health gates</label><div class="field-grid">${[
      ['minimumDevices', 'Minimum fresh device sample'],
      ['coveragePercent', 'Minimum reporting coverage (%)'],
      ['successPercent', 'Minimum installed success (%)'],
      ['failurePercent', 'Maximum failure rate (%)'],
      ['observationHours', 'Continuous healthy observation (hours)'],
      ['freshnessHours', 'Maximum telemetry age (hours)'],
      ['timeoutHours', 'Timeout after assignment (hours)'],
    ]
      .map(
        ([k, label]) =>
          `<label>${label}<input name="${k}" type="number" step="any" value="${policy[k]}" required></label>`,
      )
      .join(
        '',
      )}<label>Timeout behavior<select name="timeoutAction"><option value="pause" ${policy.timeoutAction === 'pause' ? 'selected' : ''}>Pause for review</option><option value="wait" ${policy.timeoutAction === 'wait' ? 'selected' : ''}>Continue waiting</option></select></label></div><label class="check-row"><input name="requireValidation" type="checkbox" ${policy.requireValidation ? 'checked' : ''}> Require enabled validation policy and passing build evidence</label>${timezonePicker(policy.timezone, 'health-timezone', 'Customer time zone')}<fieldset><legend>Maintenance windows</legend><p class="policy-window-help">With no windows, a rollout can advance at any time. Overnight windows use the starting day. Both occurrences of a repeated daylight-saving hour qualify.</p><div id="health-windows">${policy.windows.map(healthWindowMarkup).join('')}</div><button type="button" id="health-add-window">Add window</button></fieldset><label>Blackout dates: YYYY-MM-DD, one per line<textarea name="blackouts">${esc(policy.blackouts.join('\n'))}</textarea></label><p>Blackouts take precedence over maintenance windows. Saving does not change an existing rollout's policy.</p><div class="dialog-footer">${healthData.saved ? '<button type="button" id="health-default">Use the default</button>' : ''}<button type="button" id="health-cancel">Cancel</button><button class="primary">Save health gate policy</button></div></form>`,
    { wide: true },
  );
  const form = $('#health-form'),
    windows = $('#health-windows'),
    add = /** @type {HTMLButtonElement} */ ($('#health-add-window'));
  const updateAdd = () => {
    add.disabled = windows.children.length >= 20;
    [...windows.children].forEach((window, index) => {
      const legend = window.querySelector('legend');
      if (legend) legend.textContent = 'Maintenance window ' + (index + 1);
    });
  };
  updateAdd();
  bindTimezonePicker(form);
  $('#health-cancel').onclick = closeModal;
  add.onclick = () => {
    windows.insertAdjacentHTML('beforeend', healthWindowMarkup());
    windows.lastElementChild.querySelector('input').focus();
    updateAdd();
    markModalEdited();
  };
  windows.onclick = (event) => {
    const remove = /** @type {HTMLElement} */ (event.target).closest('[data-health-remove-window]');
    if (!remove) return;
    const window = remove.closest('.health-window');
    const next = window.nextElementSibling || window.previousElementSibling;
    window.remove();
    updateAdd();
    (next?.querySelector('input') || add).focus();
    markModalEdited();
  };
  windows.onchange = (event) => {
    const window = /** @type {HTMLElement} */ (event.target).closest('.health-window');
    if (window.querySelector('[name="day"]:checked'))
      /** @type {HTMLElement} */ (window.querySelector('.error-text')).hidden = true;
  };
  const save = async (input) => {
    await api(`/tenants/${scope}/health-gates/policy`, 'PUT', {
      expectedDirectoryId: directory,
      ...input,
    });
    if (key !== healthKey()) return;
    if (form.isConnected && $('#modal').open) closeModal();
    toast('Health policy saved.', false, scope);
    await loadHealthGates();
  };
  if ($('#health-default'))
    $('#health-default').onclick = () => perform(() => save({ useDefault: true }));
  form.onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      if (key !== healthKey() || !form.isConnected) return;
      const values = healthPolicyWindows(form);
      const missing = values.findIndex((window) => !window.days.length);
      if (missing >= 0) {
        const window = windows.children[missing];
        /** @type {HTMLElement} */ (window.querySelector('.error-text')).hidden = false;
        window.querySelector('input').focus();
        return;
      }
      const f = new FormData(form),
        value = {
          ...policy,
          enabled: f.has('enabled'),
          requireValidation: f.has('requireValidation'),
          timezone: f.get('timezone'),
          timeoutAction: f.get('timeoutAction'),
          windows: values,
          blackouts: String(f.get('blackouts'))
            .split(/\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        };
      for (const k of [
        'minimumDevices',
        'coveragePercent',
        'successPercent',
        'failurePercent',
        'observationHours',
        'freshnessHours',
        'timeoutHours',
      ])
        value[k] = Number(f.get(k));
      await save({ policy: value });
    });
  };
}
function healthOverrideForm(kind, id) {
  const key = healthKey(),
    scope = tenantId,
    directory = state.tenant.directoryId,
    r = healthData.rollouts.find((r) => r.kind === kind && r.id === id);
  if (!r) return;
  let index = r.rings.findIndex((r) => r.status !== 'assigned');
  if (index < 0) index = r.rings.length;
  modal(
    `<h2>Scoped emergency exception</h2><p>This exception applies only to promotion ${index + 1} of ${esc(id)}, expires automatically, and retains your identity and reason. It does not approve or resume a rollout. Missing frozen membership and changed membership remain blocking.</p><form id="health-override-form"><label>Exception scope<select name="scope">${index > 0 ? '<option value="health">Observed health thresholds</option>' : ''}<option value="maintenance">Maintenance window or blackout</option></select></label><label>Reason<textarea name="reason" minlength="10" maxlength="1000" required></textarea></label><label>Expires in minutes<input name="minutes" type="number" min="1" max="120" value="30" required></label><label><input type="checkbox" required> I reviewed the frozen population and evidence</label><div class="dialog-footer"><button type="button" id="health-override-cancel">Cancel</button><button type="submit" class="primary">Save audited exception</button></div></form>`,
  );
  $('#health-override-cancel').onclick = closeModal;
  const form = $('#health-override-form');
  form.onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      if (key !== healthKey() || !form.isConnected) return;
      const f = new FormData(form);
      await api(
        `/tenants/${scope}/health-gates/${kind}/${encodeURIComponent(id)}/override`,
        'POST',
        {
          expectedDirectoryId: directory,
          index,
          scope: f.get('scope'),
          reason: f.get('reason'),
          minutes: Number(f.get('minutes')),
        },
      );
      if (key !== healthKey()) return;
      if (form.isConnected && $('#modal').open) closeModal();
      toast('Health override saved.', false, scope);
      await loadHealthGates();
    });
  };
}
