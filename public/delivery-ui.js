// Delivery summaries keep technical evidence available without making it the entry point.
function buildDetailMarkup(b) {
  const fact = (label, value) =>
    `<div><dt>${esc(label)}</dt><dd>${esc(value ?? 'Not recorded')}</dd></div>`;
  const technical = {
    reused: b.reused || false,
    buildKey: b.buildKey,
    installerSHA256: b.installerSha256,
    packageSHA256: b.packageSha256,
    installerSigner: b.signer,
    codeSigning: b.codeSigning || { enabled: false },
    MSI: b.msi,
    installerLogging: b.installerLogging,
    installerVersionEvidence: b.installerVersionEvidence,
    install: b.installCommand,
    uninstall: b.uninstallCommand,
    settings: b.settings,
  };
  const logging = b.installerLogging,
    loggingLabel =
      {
        automatic: 'Native log requested for each installation',
        explicit: 'Uses the configured installer logging option',
        'psadt-verbose': 'Verbose Windows Installer log',
        'custom-script': 'Managed by the custom script',
        unsupported: 'No verified native logging support',
      }[logging?.status] || 'Not recorded; rebuild to assess';
  const upload = typeof packageUploadJob === 'function' ? packageUploadJob(b.id) : null;
  const actions = [
    {
      key: 'evidence',
      html: '<button type="button" id="build-evidence">Readiness & tests</button>',
    },
    ...(currentUser.role !== 'viewer' && !b.artifactsDeletedAt
      ? [
          {
            key: 'download',
            html: `<a class="button" href="/api/tenants/${esc(tenantId)}/builds/${esc(b.id)}/download">Download package</a>`,
          },
        ]
      : []),
    ...(currentUser.role !== 'viewer'
      ? [
          {
            key: 'rebuild',
            html: `<button type="button" id="build-rebuild">${b.artifactsDeletedAt ? 'Build again' : 'Rebuild with saved settings'}</button>`,
          },
        ]
      : []),
    ...(tenantId !== 'local' && currentUser.role !== 'viewer' && !b.artifactsDeletedAt
      ? [
          {
            key: 'publish',
            html: `<button type="button" id="build-publish" class="primary">${esc(upload ? jobUploadState(upload, b).action || 'Open job' : 'Upload to Intune')}</button>`,
          },
        ]
      : []),
  ];
  const next =
      actions.find((a) => a.key === (b.artifactsDeletedAt ? 'rebuild' : 'publish')) || actions[0],
    other = actions.filter((a) => a !== next);
  const evidence = b.installerVersionEvidence,
    versionWarning =
      evidence && ['suspect', 'mismatch'].includes(evidence.verdict)
        ? `<p class="notice">${esc(
            `Installer version ${evidence.verdict === 'suspect' ? 'warning' : 'mismatch'}: The source lists version ${evidence.declared}. The installer reports version ${[
              ...new Set(
                ['FileVersion', 'ProductVersion', 'IdentityVersion']
                  .filter((field) => evidence.embedded[field])
                  .map((field) => evidence.embedded[field]),
              ),
            ].join(', ')} (file name ${evidence.fileName}).`,
          )}</p>`
        : '';
  return `<section class="package-details delivery-dialog"><header class="delivery-dialog-header"><h2 tabindex="-1" autofocus>${esc(profileLabel(b.recipe))}</h2><p class="muted">Package version ${esc(b.release.version)} · Built ${date(b.createdAt)}</p></header><div class="delivery-dialog-body">
    ${versionWarning}
    <dl class="package-facts">${fact('Installer', `${b.release.type?.toUpperCase() || 'Unknown'} · ${b.release.architecture || 'Unknown architecture'}`)}${fact('Package size', Number.isFinite(b.packageBytes) ? `${(b.packageBytes / 1048576).toFixed(1)} MB` : null)}${fact('Publisher signature', b.signature)}${fact('Toolkit', b.toolkitVersion ? `PSADT ${b.toolkitVersion}` : null)}${fact('Local files', b.artifactsDeletedAt ? 'Removed' : 'Available')}</dl>
    ${installationPlanMarkup(b)}<h3>Installation commands</h3><dl class="command-facts">${fact('Install', b.installCommand)}${fact('Uninstall', b.uninstallCommand)}</dl>
    <h3>Installer diagnostics</h3><dl class="package-facts">${fact('Native installer log', loggingLabel)}</dl>${logging?.status === 'automatic' ? '<p class="muted">Logs are requested in the Installer subfolder of the configured toolkit log folder. The endpoint toolkit log records the path and whether a file was created. Each attempt keeps a separate file.</p>' : ''}
    <p class="muted">These settings belong to this build. Changes to the application apply to future builds.</p>
    <details class="technical-evidence"><summary>Technical details & integrity evidence</summary><pre class="mono">${esc(JSON.stringify(technical, null, 2))}</pre></details>
    ${other.length ? `<details class="package-other-actions"><summary>Other package actions (${other.length})</summary><div class="package-other-buttons">${other.map((a) => a.html).join('')}</div></details>` : ''}
    </div><div class="dialog-footer"><button type="button" id="build-details-close">Done</button>${next.html}</div></section>`;
}
async function showBuildDetails(id) {
  const scope = tenantId;
  modal(
    '<h2 tabindex="-1" autofocus>Reading package details</h2><p role="status">Loading this package…</p><div class="dialog-footer"><button type="button" id="job-done">Done</button></div>',
    { wide: true },
  );
  $('#job-done').onclick = closeModal;
  const heading = $('#modal-body h2'),
    alive = () =>
      scope === tenantId && heading.isConnected && $('#modal').open && !$('#shell')?.hidden;
  // The state list carries a summary; the build's settings, recipe and manifest are fetched here.
  const summary = state.build.find((x) => x.id === id);
  let record;
  try {
    record = await api(`/tenants/${encodeURIComponent(scope)}/builds/${encodeURIComponent(id)}`);
  } catch (caughtError) {
    if (!alive()) return;
    const error = /** @type {BrowserServiceError} */ (caughtError);
    modal(
      `<h2>Unable to load package</h2><p class="error-text" role="alert">${esc(error.message)}</p><div class="dialog-footer"><button type="button" id="job-done">Done</button></div>`,
    );
    $('#job-done').onclick = closeModal;
    return;
  }
  if (!alive() || record.id !== id) return;
  const b = {
    ...summary,
    ...record,
  };
  modal(buildDetailMarkup(b), { wide: true });
  $('#build-evidence').onclick = () => perform(() => handleReadiness('readiness', id));
  $('#build-details-close').onclick = closeModal;
  const otherActions = /** @type {HTMLDetailsElement | null} */ (
    $('#modal .package-other-actions')
  );
  otherActions?.addEventListener('toggle', () => {
    if (otherActions.open)
      otherActions.querySelector('.package-other-buttons').scrollIntoView({ block: 'nearest' });
  });
  $('#build-rebuild')?.addEventListener('click', () => perform(() => showRebuildForm(b.recipeId)));
  $('#build-publish')?.addEventListener('click', () =>
    perform(() => {
      const upload = packageUploadJob(b.id);
      return upload ? openUploadRecovery(upload.id) : showPackageDelivery(b.id);
    }),
  );
}
function publishFormMarkup(b, { updatesOnly = false, reviewOverride = false } = {}) {
  const patch = b.patchOnly || b.release?.type === 'msp';
  return `<h2 tabindex="-1" autofocus>Publish ${esc(profileLabel(b.recipe))}</h2><p class="muted">Upload version <strong>${esc(b.release.version)}</strong> to <strong>${esc(state.tenant.name)}</strong>.</p>
    <form id="publish-form"><fieldset class="publish-purpose"><legend>What should this app do?</legend>
      <label class="purpose-option"><input type="radio" name="purpose" value="update" ${patch || updatesOnly ? 'checked' : ''}><span><strong>Update existing installations</strong><small>Update devices that already have this app. Devices without it are excluded by the package requirements.</small></span></label>
      <label class="purpose-option"><input type="radio" name="purpose" value="install" ${patch ? 'disabled' : updatesOnly ? '' : 'checked'}><span><strong>Install the application</strong><small>${patch ? 'This package is an update patch. It only updates devices that already have the product.' : 'Install on assigned devices, or let users install it from Company Portal. Choose assignments after upload.'}</small></span></label>
    </fieldset>
    <p class="delivery-next"><strong>After upload</strong><br>Assign groups directly or use update rings to start deployment. This upload does not create assignments.</p>
    ${typeof state.validationPolicyEnabled === 'boolean' ? `<p class="muted">${state.validationPolicyEnabled ? 'Validation policy is enabled; this build must meet its requirements.' : 'Validation policy is off. Check build readiness before deploying to devices.'}</p>` : ''}
    <details class="technical-evidence" id="publish-advanced" ${reviewOverride ? 'open' : ''}><summary>Advanced publishing options</summary>
      <label>Validation override (optional)<select name="overrideId" aria-describedby="publish-overrides-status" disabled><option value="">No override</option></select></label><p class="muted" id="publish-overrides-status" role="status"></p>
      <label><input type="checkbox" name="allowDuplicate">Create a separate publication if this version already exists<small>Otherwise, an existing publication is reused when possible.</small></label>
    </details>
    <p id="publish-error" class="error-text" role="alert" tabindex="-1" hidden></p>
    <div class="dialog-footer"><button type="button" id="publish-cancel">Cancel</button><button class="primary" type="submit">Upload to Intune</button></div></form>`;
}
function publicationRequest(form) {
  return {
    updatesOnly: form.elements.purpose.value === 'update',
    allowDuplicate: form.elements.allowDuplicate.checked,
    overrideId: form.elements.overrideId.value.trim() || undefined,
  };
}
function showPublishForm(id, publishRequest, options) {
  if (tenantId === 'local')
    throw new Error(
      'Select a connected customer and build its package before publishing to Intune.',
    );
  const b = state.build.find((x) => x.id === id),
    scope = tenantId,
    directory = state.tenant.directoryId,
    path = `/tenants/${encodeURIComponent(scope)}/builds/${encodeURIComponent(id)}`;
  modal(publishFormMarkup(b, options));
  const form = $('#publish-form'),
    submit = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')),
    cancel = $('#publish-cancel'),
    error = $('#publish-error'),
    advanced = /** @type {HTMLDetailsElement} */ ($('#publish-advanced')),
    override = form.elements.overrideId,
    status = $('#publish-overrides-status');
  let submitting = false;
  let overrideRead = 0;
  let loadedPurpose = '';
  const current = () =>
    form.isConnected && scope === tenantId && directory === state.tenant.directoryId;
  const readOverrides = async () => {
    const purpose = form.elements.purpose.value;
    if (purpose === loadedPurpose) return;
    const read = ++overrideRead;
    loadedPurpose = '';
    override.innerHTML = '<option value="">No override</option>';
    override.disabled = true;
    status.textContent = '';
    if (!advanced.open) return;
    status.textContent = 'Loading eligible overrides…';
    try {
      const { overrides } =
        /** @type {{overrides: {id: string, reason: string, createdAt: string}[]}} */ (
          await api(`${path}/validation-overrides?purpose=${encodeURIComponent(purpose)}`)
        );
      if (!current() || read !== overrideRead) return;
      override.innerHTML += overrides
        .map(
          (row) =>
            `<option value="${esc(row.id)}">${esc(row.reason)} · ${esc(date(row.createdAt))}</option>`,
        )
        .join('');
      loadedPurpose = purpose;
      override.disabled = !overrides.length;
      status.textContent = overrides.length
        ? ''
        : 'No active overrides for this package and purpose.';
    } catch (caughtError) {
      if (current() && read === overrideRead)
        status.textContent = /** @type {Error} */ (caughtError).message;
    }
  };
  if (advanced) {
    advanced.ontoggle = () => advanced.open && readOverrides();
    form.onchange = (event) => {
      if (/** @type {HTMLInputElement} */ (event.target).name === 'purpose') return readOverrides();
    };
    if (options?.reviewOverride) readOverrides();
  }
  cancel.onclick = closeModal;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;
    submitting = true;
    submit.disabled = true;
    cancel.disabled = true;
    submit.textContent = 'Queuing upload…';
    error.hidden = true;
    try {
      const stillCurrent = modalCheckpoint();
      const input = publicationRequest(form);
      const result = publishRequest
        ? await publishRequest(input)
        : await api(`${path}/publish`, 'POST', input);
      if (!current() || !stillCurrent()) {
        toast(result.reused ? 'Existing publication reused.' : 'Upload queued.', false, scope);
        return;
      }
      closeModal();
      const closed = modalCheckpoint(true);
      packageSection = result.reused ? 1 : 2;
      page = 'builds';
      location.hash = result.reused ? 'builds/publications' : 'builds/jobs';
      await refresh();
      if (!result.reused) {
        if (closed() && scope === tenantId) showJobDetails(result.id);
        else toast('Upload queued.', false, scope);
      } else
        toast(
          'Existing Intune publication reused. Open Published to Intune to manage assignments.',
          false,
          scope,
        );
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected && !showInstallationContextFailure(e, { recipeId: b.recipeId, scope })) {
        error.textContent = e.message;
        error.hidden = false;
        error.focus();
      }
    } finally {
      submitting = false;
      submit.disabled = false;
      cancel.disabled = false;
      submit.textContent = 'Upload to Intune';
    }
  };
}
