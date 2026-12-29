let vmValidationDashboard = /** @type {BrowserVmDashboard} */ (null),
  vmValidationScope = '',
  vmValidationCheckedAt = '',
  vmValidationLoading = false;
const vmValidationKey = () => tenantId + ':' + (state.tenant.directoryId || '');
function vmValidationView() {
  const data = /** @type {BrowserVmDashboard & {configured?: boolean}} */ (
      vmValidationScope === vmValidationKey() ? vmValidationDashboard : null
    ),
    write = currentUser.role !== 'viewer',
    configured = data?.configured ?? data?.enabled,
    blocked = 'disabled aria-describedby="vm-validation-availability"';
  return (
    title(
      'Package evidence',
      'Test machines',
      'Exercise exact package payloads in isolated Windows clones.',
      `${currentUser.role === 'admin' ? `<button id="vm-validation-config" class="${data && !data.enabled ? 'primary' : ''}">Configure Proxmox lab</button>` : ''}${currentUser.role === 'admin' && configured ? '<button id="vm-validation-template">Register template</button>' : ''}${write && configured ? `<button id="vm-validation-new" class="${data?.enabled ? 'primary' : ''}" ${data?.enabled ? '' : blocked}>Request validation</button>` : ''}${configured || data?.runs?.length ? adminChecked(vmValidationCheckedAt, '<button id="vm-validation-refresh" class="link-button">Refresh</button>') : ''}`,
    ) +
    `<section class="panel"><p>Each scenario gets a new registered disposable clone. Network interfaces are removed before boot. The guest agent runs validation as SYSTEM, transfers verified package files, collects results and deletes only the owned clone. Installers never run on the packaging host.</p><p id="vm-validation-availability">${data?.enabled ? 'Lab enabled. Runs require an explicit request.' : configured ? 'Enable the lab to request validation.' : data ? 'Configure the lab to register templates and request validation.' : 'Checking whether the lab is configured.'} Simulated runs cannot satisfy endpoint validation policy.</p><p role="status">${data ? '' : 'Loading validation runs…'}</p>${
      data && !data.runs.length
        ? empty(
            'No validation runs',
            data.enabled
              ? 'Register a template, then choose Request validation to test a package.'
              : currentUser.role === 'admin'
                ? 'Choose Configure Proxmox lab to set up and enable validation.'
                : 'A platform administrator can set up and enable validation.',
          )
        : `<table class="admin-trailing-table"><thead><tr><th>Build</th><th>Created</th><th>State</th><th>Scenarios</th><th>Actions</th></tr></thead><tbody>${(
            data?.runs || []
          )
            .slice()
            .reverse()
            .map(
              (r) =>
                `<tr><td>${esc(state.build.find((b) => b.id === r.buildId)?.release?.version || r.buildId)}<small>${esc(r.identityDigest.slice(0, 16))}</small></td><td data-sort-value="${Date.parse(r.createdAt) || 0}">${date(r.createdAt)}</td><td>${badge(r.status, consoleLabel(r.status))}${r.simulated ? '<small>Simulated transport</small>' : ''}${r.error ? `<small class="error-text">${esc(r.error)}</small>` : ''}</td><td>${r.scenarios.map((s) => `${esc(consoleLabel(s.scenario))}: ${esc(consoleLabel(s.result || s.status))}${s.phase === 'completed' ? '' : ` (${esc(consoleLabel(s.phase))})`}`).join('<br>')}</td><td><button data-vm-review="${esc(r.id)}">Review results</button>${write && !['completed', 'failed', 'cancelled'].includes(r.status) ? `<button data-vm-cancel="${esc(r.id)}">Cancel and clean up</button>` : ''}${currentUser.role === 'admin' && r.status === 'cleanup-blocked' ? `<button data-vm-cleanup="${esc(r.id)}">Retry verified cleanup</button>` : ''}</td></tr>`,
            )
            .join('')}</tbody></table>`
    }</section>`
  );
}
async function loadVmValidation() {
  if (vmValidationLoading) return;
  const key = vmValidationKey(),
    scope = tenantId;
  vmValidationLoading = true;
  try {
    const data = await api(`/tenants/${scope}/vm-validation`);
    if (key !== vmValidationKey()) return;
    vmValidationDashboard = data;
    vmValidationCheckedAt = new Date().toISOString();
    vmValidationScope = key;
    if (page === 'vm-validation') render();
  } finally {
    vmValidationLoading = false;
    if (key !== vmValidationKey() && page === 'vm-validation') perform(loadVmValidation);
  }
}
function bindVmValidation() {
  if (page !== 'vm-validation') return;
  $('#vm-validation-refresh')?.addEventListener('click', () => perform(loadVmValidation));
  $('#vm-validation-config')?.addEventListener('click', () => perform(vmValidationConfig));
  $('#vm-validation-template')?.addEventListener('click', vmValidationTemplate);
  $('#vm-validation-new')?.addEventListener('click', vmValidationRunForm);
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-vm-review]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        const run = vmValidationDashboard.runs.find((r) => r.id === b.dataset.vmReview);
        modal(
          `<h2>Validation evidence</h2><p>${esc(run.identityDigest)}<br>Scenario definitions: ${esc(run.definitionDigest)}</p>${run.scenarios.map((s) => `<section class="panel"><h3>${esc(consoleLabel(s.scenario))} · ${esc(consoleLabel(s.result || s.status))}</h3><p>Disposable VM: ${esc(String(s.vmid || 'Not allocated'))} · ${esc(s.cleanedAt ? 'Cleaned up ' + s.cleanedAt : consoleLabel(s.phase))}</p><pre>${esc(JSON.stringify(s.report || { phase: s.phase }, null, 2))}</pre></section>`).join('')}`,
        );
      }),
  );
  for (const action of ['cancel', 'cleanup'])
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll(`[data-vm-${action}]`)
    ).forEach(
      (b) =>
        (b.onclick = () =>
          perform(async () => {
            const scope = tenantId,
              key = vmValidationKey();
            await api(
              `/tenants/${scope}/vm-validation/${/** @type {HTMLElement} */ (b).dataset[action === 'cancel' ? 'vmCancel' : 'vmCleanup']}/${action}`,
              'POST',
              {},
            );
            if (key === vmValidationKey()) await loadVmValidation();
          })),
    );
  if (!vmValidationDashboard || vmValidationScope !== vmValidationKey()) perform(loadVmValidation);
}
async function vmValidationConfig() {
  const pending = modalCheckpoint(true);
  const c = await api('/vm-validation/config');
  if (!pending()) return;
  modal(
    `<h2>Disposable Proxmox lab</h2><form id="vm-config-form"><p>Use a dedicated lab API token. Changing this configuration invalidates template registration. TLS verification stays enabled; paste the lab CA if it is private.</p><label><input name="enabled" type="checkbox" ${c.enabled ? 'checked' : ''}>Enable explicitly requested validation runs</label><div class="field-grid"><label>Proxmox HTTPS origin<input name="url" type="url" value="${esc(c.url || 'https://pve.example:8006')}" required></label><label>API token ID<input name="tokenId" value="${esc(c.tokenId || 'validation@pve!runner')}" required></label><label>API token secret<input name="tokenSecret" type="password" autocomplete="new-password" placeholder="${c.hasToken ? 'Leave blank to keep existing token' : 'Required'}"></label></div><label>Trusted CA certificate (PEM)<textarea name="caPem" rows="4">${esc(c.caPem || '')}</textarea></label><div class="field-grid"><label class="full-width">Isolated bridge allowlist (comma-separated; leave blank for templates with no NICs)<input name="allowedBridges" value="${esc((c.allowedBridges || []).join(','))}"></label><label>Protected VM IDs<input name="protectedVmIds" value="${esc((c.protectedVmIds || []).join(','))}" required></label><label>Disposable VM ID start<input name="vmIdStart" type="number" min="900000" value="${c.vmIdStart || 900000}" required></label><label>Disposable VM ID end<input name="vmIdEnd" type="number" min="900000" value="${c.vmIdEnd || 900999}" required></label><label>Timeout per scenario (minutes)<input name="timeoutMinutes" type="number" min="10" max="360" value="${c.timeoutMinutes || 90}"></label><label>Payload limit (MiB)<input name="maxPayloadMiB" type="number" min="16" max="2048" value="${c.maxPayloadMiB || 512}"></label></div><div class="dialog-footer"><button type="button" id="vm-config-cancel">Cancel</button><button type="submit" class="primary">Save lab configuration</button></div></form>`,
    { wide: true },
  );
  $('#vm-config-cancel').onclick = closeModal;
  $('#vm-config-form').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(/** @type {BrowserForm} */ (e.target)),
      body = {
        enabled: f.has('enabled'),
        url: f.get('url'),
        tokenId: f.get('tokenId'),
        caPem: f.get('caPem'),
        allowedBridges: String(f.get('allowedBridges'))
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean),
        protectedVmIds: String(f.get('protectedVmIds'))
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
          .map(Number),
        vmIdStart: Number(f.get('vmIdStart')),
        vmIdEnd: Number(f.get('vmIdEnd')),
        timeoutMinutes: Number(f.get('timeoutMinutes')),
        maxPayloadMiB: Number(f.get('maxPayloadMiB')),
      };
    if (f.get('tokenSecret')) body.tokenSecret = f.get('tokenSecret');
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      await api('/vm-validation/config', 'PUT', body);
      if (stillCurrent()) closeModal();
      await loadVmValidation();
      toast('Lab configuration saved. Verify templates before running.', false, true);
    });
  };
}
function vmValidationTemplate() {
  modal(
    `<h2>Register disposable Windows template</h2><form id="vm-template-form"><p>Prepare an unjoined, credential-free Windows guest with QEMU Guest Agent as SYSTEM and run Prepare-ValidationTemplate.ps1 inside that guest. Shut it down, convert it to a Proxmox template, name it factory-validation-template-… and add the factory-disposable-template tag. The packaging VM is not an eligible target.</p><label>Display name<input name="displayName" required maxlength="120"></label><label>Proxmox node<input name="node" required></label><label>Template VM ID<input name="vmid" type="number" min="100" required></label><label>Template marker UUID<input name="marker" required></label><label>Native guest architecture<select name="architecture"><option value="x64">x64</option><option value="arm64">ARM64</option></select></label><label><input name="attestDisposable" type="checkbox" required>This is a designated disposable validation template</label><label><input name="attestNoCredentials" type="checkbox" required>The guest is unjoined and contains no production credentials</label><div class="dialog-footer"><button type="button" id="vm-template-cancel">Cancel</button><button type="submit" class="primary">Verify and register template</button></div></form>`,
  );
  $('#vm-template-cancel').onclick = closeModal;
  $('#vm-template-form').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(/** @type {BrowserForm} */ (e.target)),
      body = /** @type {import('../types/wire.js').JsonObject} */ (
        /** @type {unknown} */ (Object.fromEntries(f))
      );
    body.vmid = Number(body.vmid);
    body.attestDisposable = f.has('attestDisposable');
    body.attestNoCredentials = f.has('attestNoCredentials');
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      await api('/vm-validation/templates', 'POST', body);
      if (stillCurrent()) closeModal();
      await loadVmValidation();
      toast('Disposable template verified.', false, true);
    });
  };
}
function vmCandidateOptions(builds) {
  return builds
    .map(
      (build) =>
        `<option value="${esc(build.id)}">${esc(build.name)} · ${esc(build.version)} · ${esc(build.architecture)}</option>`,
    )
    .join('');
}
function vmValidationRunForm() {
  const scope = tenantId,
    key = vmValidationKey(),
    base = `/tenants/${encodeURIComponent(scope)}/vm-validation`;
  modal(
    `<h2>Request disposable validation</h2><form id="vm-run-form"><div class="field-grid"><label>Deployment profile<select name="recipeId"><option value="">All profiles</option>${state.recipe.map((recipe) => `<option value="${esc(recipe.id)}">${esc(profileLabel(recipe))}</option>`).join('')}</select></label><label>Exact build<select name="buildId" required></select></label></div><label>Disposable template<select name="templateId" required>${(vmValidationDashboard?.templates || []).map((t) => `<option value="${esc(t.id)}">${esc(t.displayName)} · ${esc(t.architecture)}</option>`).join('')}</select></label><fieldset><legend>Scenarios (one fresh clone each)</legend>${(vmValidationDashboard?.scenarios || []).map((s) => `<label><input name="scenarios" type="checkbox" value="${esc(s)}" ${['clean-install', 'detection', 'uninstall', 'update-absent', 'update-equal'].includes(s) ? 'checked' : ''}>${esc(consoleLabel(s))}</label>`).join('')}</fieldset><label>Previous build for upgrade / update-older<select name="previousBuildId"><option value="">None</option></select></label><label>Newer build for update-newer<select name="newerBuildId"><option value="">None</option></select></label><p>Payloads are transferred offline through QEMU Guest Agent. Every source byte is checked against build provenance. Missing comparison builds, unsupported repair, or architecture mismatch stop the request.</p><label><input name="confirmDisposable" type="checkbox" required>Create, execute installers inside, and clean up the registered disposable clones</label><p id="vm-candidates-status" role="status"></p><div class="dialog-footer"><button type="button" id="vm-run-cancel">Cancel</button><button type="submit" class="primary" disabled>Start validation</button></div></form>`,
    { wide: true },
  );
  $('#vm-run-cancel').onclick = closeModal;
  const form = $('#vm-run-form'),
    fields = form.elements,
    submit = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')),
    status = $('#vm-candidates-status'),
    current = () => form.isConnected && $('#modal').open && key === vmValidationKey();
  let read = 0;
  let submitting = false;
  async function loadCandidates(includeCurrent) {
    const generation = ++read;
    const active = () => current() && generation === read;
    const recipeId = fields.recipeId.value;
    /** @returns {Promise<{builds: {id: string, name: string, version: string, architecture: string}[]}>} */
    const load = (purpose, buildId = '') =>
      api(
        base +
          '/build-candidates?' +
          new URLSearchParams({
            purpose,
            ...(recipeId ? { recipeId } : {}),
            ...(buildId ? { buildId } : {}),
          }),
      );
    submit.disabled = true;
    fields.previousBuildId.innerHTML = fields.newerBuildId.innerHTML =
      '<option value="">None</option>';
    fields.previousBuildId.disabled = fields.newerBuildId.disabled = true;
    status.textContent = 'Loading eligible builds…';
    try {
      if (includeCurrent) {
        fields.buildId.innerHTML = '';
        const { builds } = await load('current');
        if (!active()) return;
        fields.buildId.innerHTML = vmCandidateOptions(builds);
      }
      const buildId = fields.buildId.value;
      if (!buildId) {
        status.textContent = 'No retained builds with verified identity in this selection.';
        return;
      }
      const [previous, newer] = await Promise.all([
        load('previous', buildId),
        load('newer', buildId),
      ]);
      if (!active()) return;
      fields.previousBuildId.innerHTML += vmCandidateOptions(previous.builds);
      fields.newerBuildId.innerHTML += vmCandidateOptions(newer.builds);
      fields.previousBuildId.disabled = !previous.builds.length;
      fields.newerBuildId.disabled = !newer.builds.length;
      status.textContent = vmValidationDashboard?.templates?.length
        ? ''
        : 'Register a disposable template before starting validation.';
      submit.disabled = !vmValidationDashboard?.enabled || !vmValidationDashboard.templates?.length;
    } catch (error) {
      if (active()) status.textContent = /** @type {Error} */ (error).message;
    }
  }
  fields.recipeId.onchange = () => loadCandidates(true);
  fields.buildId.onchange = () => loadCandidates(false);
  loadCandidates(true);
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!current() || submit.disabled || submitting) return;
    const f = new FormData(form),
      body = {
        buildId: f.get('buildId'),
        templateId: f.get('templateId'),
        scenarios: f.getAll('scenarios'),
        confirmDisposable: f.has('confirmDisposable'),
      };
    if (f.get('previousBuildId')) body.previousBuildId = f.get('previousBuildId');
    if (f.get('newerBuildId')) body.newerBuildId = f.get('newerBuildId');
    perform(async () => {
      if (key !== vmValidationKey() || !form.isConnected) return;
      submitting = true;
      submit.disabled = true;
      try {
        await api(base, 'POST', body);
        if (!current()) return;
        closeModal();
        await loadVmValidation();
        toast('Disposable validation queued.', false, scope);
      } finally {
        submitting = false;
        if (current()) submit.disabled = false;
      }
    });
  };
}
