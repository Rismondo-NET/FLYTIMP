const customerUuidPattern =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
function customerCertificateUploadMarkup() {
  return typeof currentUser !== 'undefined' && currentUser.role === 'admin'
    ? '<details class="full-width" id="customer-cert-upload"><summary>Import a customer certificate</summary><div class="field-grid"><label>PFX or P12 file · up to 1 MiB<input name="customerPfx" type="file" accept=".pfx,.p12"></label><label>PFX password<input name="customerPfxPassword" type="password" autocomplete="new-password" maxlength="4000"></label></div><button id="customer-cert-import" type="button">Import certificate</button><p id="customer-cert-status" role="status"></p></details>'
    : '';
}
function bindCustomerCertificateUpload(form, record) {
  const button = $('#customer-cert-import');
  if (!button) return;
  let pending = false;
  button.onclick = async () => {
    if (pending) return;
    pending = true;
    button.disabled = true;
    const status = $('#customer-cert-status'),
      e = form.elements;
    try {
      const file = e.customerPfx.files[0],
        payload = await certificateFilePayload(file);
      if (
        !(await confirmAction({
          heading: 'Import ' + file.name + ' for ' + (e.name.value.trim() || 'this customer') + '?',
          description:
            'The certificate and its private key will be imported into this installation for customer authentication. The imported private key cannot be exported. The PFX password is not saved.',
          confirmLabel: 'Import certificate',
        }))
      )
        return;
      if (!form.isConnected) return;

      const result = /** @type {{thumbprint: string, notAfter?: string}} */ (
        await api('/customer-certificates', 'POST', {
          ...payload,
          password: e.customerPfxPassword.value,
          confirm: true,
          ...(record.id
            ? { tenantId: record.id, expectedDirectoryId: record.directoryId || '' }
            : {}),
        })
      );
      if (!form.isConnected) return;
      e.certificateThumbprint.value = result.thumbprint;
      e.customerPfx.value = '';
      $('#customer-certificate-expiry').textContent = result.notAfter
        ? 'Valid until ' + result.notAfter
        : '';
      status.textContent = 'Certificate imported. Save the customer connection to use it.';
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      status.textContent = error.message;
    } finally {
      e.customerPfxPassword.value = '';
      pending = false;
      button.disabled = false;
    }
  };
}
function customerPermissionGuide(guide) {
  return guide || (typeof setupData !== 'undefined' ? setupData?.permissionGuide : null);
}
function customerPermissionRows(rows) {
  return (
    '<ul class="registration-permissions">' +
    rows.map((r) => `<li><code>${esc(r.permission)}</code><p>${esc(r.purpose)}</p></li>`).join('') +
    '</ul>'
  );
}
function customerRegistrationGuideMarkup(guide) {
  guide = customerPermissionGuide(guide);
  if (!guide)
    return '<p>Reload the console to load the complete app registration permission checklist.</p>';
  return `<section class="registration-guide"><h3>Prepare the complete app registration</h3><ol><li>In the customer's Microsoft Entra directory, create a single-tenant app registration for Intune publishing. The customer needs an active Intune license.</li><li>Open <strong>API permissions → Add a permission → Microsoft Graph → Application permissions</strong>. Add the ${guide.delivery.length} permissions below for all current application-delivery features.</li><li>Have an authorized tenant administrator select <strong>Grant admin consent</strong>. Confirm each permission shows consent granted, then save the credential and test the connection here.</li></ol><h4>All application-delivery features</h4>${customerPermissionRows(guide.delivery)}<p><code>DeviceManagementServiceConfig.ReadWrite.All</code> also covers <code>${esc(guide.coveredReadPermission)}</code> for checking Enrollment Status Page references during app cleanup. You do not need to add both.</p><p>If you grant a smaller set, the features listed beside the missing permissions will be unavailable. The connection check below reviews every feature, including those you have not enabled yet.</p><h4>Email notifications and emailed reports (optional)</h4>${customerPermissionRows(guide.email)}<p>Add this permission now to send email through Microsoft 365. Configure a sender mailbox in Notifications and restrict application mailbox access in Exchange as appropriate. Webhooks and your own mail server do not need it.</p><p>Use <strong>application</strong> permissions, not delegated permissions. This publishing registration uses a certificate or client secret and needs no redirect URI. Console SSO uses a separate registration with its own callback details.</p></section>`;
}
const permissionReadWarning =
  'Sign-in succeeded, but FLYTIMP could not read the permission roles. Check permissions again.';
function customerPermissionCoverageMarkup(view, guide) {
  guide = customerPermissionGuide(guide);
  if (!guide || !view?.checkedAt || view.error)
    return `<section class="registration-coverage"><h3>Full permission coverage not verified</h3><p>${esc(failureText(view?.error) || 'Test the connection to check the permissions granted to this registration.')}</p></section>`;
  const granted = (p) => view.results?.find((r) => r.permission === p.permission)?.granted === true;
  const missing = guide.delivery.filter((p) => !granted(p)),
    mail = guide.email.every(granted);
  return `<section class="registration-coverage"><h3>${missing.length ? 'Additional permissions needed for full feature coverage' : 'All application-delivery permissions granted'}</h3>${missing.length ? '<p>These features are not covered yet, even if they are currently disabled:</p>' + customerPermissionRows(missing) + '<p>Add the permissions and grant admin consent, then test again.</p>' : '<p>The registration covers all current application-delivery features.</p>'}<p><strong>Email notifications and emailed reports:</strong> ${mail ? 'Mail.Send granted.' : 'Mail.Send is not granted. Add it to send email through Microsoft 365. Your own mail server needs no permission.'}</p><p class="muted">Checked ${esc(new Date(view.checkedAt).toLocaleString())}. This checks token permissions; individual feature operations can also depend on tenant configuration and supported targets.</p></section>`;
}
function customerCredentialState(record, authType) {
  return {
    certificate: authType === 'certificate',
    secretRequired:
      authType === 'secret' && !(record.authType === 'secret' && record.credentialsConfigured),
  };
}
function customerRequest(form, record = {}) {
  const e = form.elements,
    data = {
      name: e.name.value.trim(),
      directoryId: e.directoryId.value.trim(),
      clientId: e.clientId.value.trim(),
      authType: e.authType.value,
    };
  if (record.connectionRevision) data.connectionRevision = record.connectionRevision;
  if (data.authType === 'certificate')
    data.certificateThumbprint = e.certificateThumbprint.value.replace(/\s/g, '');
  else {
    if (e.clientSecret.value) data.clientSecret = e.clientSecret.value;
    const expiry = e.clientSecretExpiresAt?.value.trim() || '';
    const credentialChanged =
      !!data.clientSecret ||
      data.directoryId !== record.directoryId ||
      data.clientId !== record.clientId;
    if (expiry && (credentialChanged || expiry !== record.clientSecretExpiresAt)) {
      if (
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(
          expiry,
        ) ||
        !Number.isFinite(Date.parse(expiry))
      )
        throw Error('Enter the client secret expiry as an ISO date and time with a UTC offset.');
      data.clientSecretExpiresAt = expiry;
    } else if (!expiry && record.clientSecretExpiresAt) {
      data.clientSecretExpiresAt = null;
    }
  }
  return data;
}
function customerConnectionMarkup(record = {}, certificateExpiry = '') {
  const storedSecret = record.authType === 'secret' && record.credentialsConfigured;
  return `<h2>${record.id ? 'Edit customer connection' : 'Connect customer'}</h2><p class="muted">Connect a Microsoft Intune directory to manage this customer's applications.</p><form id="customer-connection-form" novalidate><div class="dialog-content"><div class="field-grid customer-connection-fields"><label class="full-width">Customer name<input name="name" required autofocus maxlength="100" value="${esc(record.name)}" autocomplete="organization"></label><label>Directory (tenant) ID<input name="directoryId" required pattern="${customerUuidPattern}" value="${esc(record.directoryId)}" autocomplete="off" spellcheck="false"><small>The customer's Microsoft Entra directory ID.</small></label><label>Application (client) ID<input name="clientId" required pattern="${customerUuidPattern}" value="${esc(record.clientId)}" autocomplete="off" spellcheck="false"><small>The app registration used by FLYTIMP.</small></label><label class="full-width">Authentication<select name="authType"><option value="certificate" ${record.authType === 'secret' ? '' : 'selected'}>Certificate (recommended)</option><option value="secret" ${record.authType === 'secret' ? 'selected' : ''}>Client secret</option></select></label><label class="full-width" id="customer-certificate">Certificate thumbprint<input name="certificateThumbprint" pattern="[A-Fa-f0-9]{40}" value="${esc(record.certificateThumbprint)}" autocomplete="off" spellcheck="false"><small>Imported certificates are stored in <code>LocalMachine\\My</code> with a non-exportable private key.</small><small id="customer-certificate-expiry">${certificateExpiry ? 'Valid until ' + esc(certificateExpiry) : ''}</small></label>${customerCertificateUploadMarkup()}<label class="full-width" id="customer-secret">Client secret${storedSecret ? ' (optional)' : ''}<input name="clientSecret" type="password" maxlength="4000" autocomplete="new-password"><small>${storedSecret ? 'Leave empty to keep the saved secret. To try a secret before it is saved, use <strong>Enter new secret</strong> on the Customers page.' : 'Enter the secret value from the app registration.'}</small></label><label class="full-width" id="customer-secret-expiry">Client secret expiry (optional)<input name="clientSecretExpiresAt" value="${esc(record.clientSecretExpiresAt)}" placeholder="YYYY-MM-DDThh:mm:ss±hh:mm" autocomplete="off" spellcheck="false"><small>Enter the Entra expiry with its UTC offset, or clear the field to remove the saved expiry. Review this date when replacing the secret or changing the directory or application.</small></label></div><details class="technical-evidence customer-prerequisites"><summary>App registration checklist</summary>${customerRegistrationGuideMarkup()}</details><p id="customer-save-error" class="error-text" role="alert" tabindex="-1" hidden></p><p id="customer-save-status" class="muted" role="status"></p></div><div class="dialog-footer"><button type="button" class="footer-secondary" id="customer-save-only">Save without testing</button><button type="button" id="customer-cancel">Cancel</button><button class="primary" type="submit">Save &amp; test connection</button></div></form>`;
}
function customerConnectionForm(id, initial) {
  const record = initial || tenants.find((t) => t.id === id) || {};
  const certificateId = `credential:entra-certificate:${String(record.certificateThumbprint || '').toUpperCase()}`;
  const knownExpiry = (
    attentionData.scope === record.id ? attentionData : allAttention
  )?.items.find((item) => item.customerId === record.id && item.id === certificateId);
  const certificateExpiry =
    /** @type {{certificateNotAfter?: string}} */ (record).certificateNotAfter ||
    /** @type {{credential?: {notAfter?: string}}} */ (knownExpiry)?.credential?.notAfter;
  modal(customerConnectionMarkup(record, certificateExpiry));
  const form = $('#customer-connection-form'),
    e = form.elements,
    error = $('#customer-save-error'),
    status = $('#customer-save-status'),
    saveOnly = /** @type {HTMLButtonElement} */ ($('#customer-save-only'));
  const buttons = [
    .../** @type {NodeListOf<HTMLButtonElement>} */ (form.querySelectorAll('button')),
  ];
  let pending = false;
  const update = () => {
    const choice = customerCredentialState(record, e.authType.value);
    $('#customer-certificate').hidden = !choice.certificate;
    $('#customer-secret').hidden = choice.certificate;
    $('#customer-secret-expiry').hidden = choice.certificate;
    /** @type {HTMLInputElement} */ (e.namedItem('clientSecretExpiresAt')).disabled =
      choice.certificate;
    if ($('#customer-cert-upload')) $('#customer-cert-upload').hidden = !choice.certificate;
    e.certificateThumbprint.disabled = !choice.certificate;
    e.certificateThumbprint.required = choice.certificate;
    e.clientSecret.disabled = choice.certificate;
    e.clientSecret.required = choice.secretRequired;
  };
  bindCustomerCertificateUpload(form, record);
  e.authType.onchange = update;
  e.certificateThumbprint.oninput = () => {
    $('#customer-certificate-expiry').textContent =
      e.certificateThumbprint.value.toUpperCase() === record.certificateThumbprint?.toUpperCase() &&
      certificateExpiry
        ? 'Valid until ' + certificateExpiry
        : '';
  };
  update();
  $('#customer-cancel').onclick = closeModal;
  async function save(testConnection) {
    if (pending) return;
    // Paste-friendly normalization happens before native validation.
    e.name.value = e.name.value.trim();
    e.directoryId.value = e.directoryId.value.trim();
    e.clientId.value = e.clientId.value.trim();
    e.certificateThumbprint.value = e.certificateThumbprint.value.replace(/\s/g, '');
    if (!form.reportValidity()) return;
    pending = true;
    buttons.forEach((b) => (b.disabled = true));
    error.hidden = true;
    status.textContent = 'Saving customer…';
    try {
      const input = customerRequest(form, record);
      if (record.id && record.directoryId !== input.directoryId) {
        const preview =
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/directory-change-preview?directoryId=${string}`>>} */ (
            api(
              '/tenants/' +
                record.id +
                '/directory-change-preview?directoryId=' +
                encodeURIComponent(input.directoryId),
            )
          );
        if (!form.isConnected) return;
        const accepted = await confirmAction({
          heading: 'Change directory for ' + record.name + '?',
          description:
            'Changing this directory hides its saved settings and evidence. Notifications and directory-specific automation revert to their defaults. Existing records remain stored; they are not migrated to the new directory.',
          detailsHtml:
            '<p>New directory: <code>' +
            esc(preview.directoryId) +
            '</code></p><ul>' +
            preview.areas.map((a) => '<li>' + esc(a.label) + ': ' + a.count + '</li>').join('') +
            '</ul>',
          confirmValue: preview.directoryId,
          confirmLabel: 'Confirm directory change',
        });
        if (!accepted || !form.isConnected) return;
        input.confirmDirectoryId = preview.directoryId;
        input.expectedDirectoryId = preview.previousDirectoryId;
      }

      const saved = await /** @type {Promise<BrowserApiResult<`/tenants${string}`>>} */ (
        api('/tenants' + (record.id ? '/' + record.id : ''), record.id ? 'PUT' : 'POST', input)
      );
      if (!form.isConnected) return;
      // The saved record ID is retained before any connection check or refresh.
      Object.assign(record, saved);
      e.clientSecret.value = '';
      tenantId = saved.id;
      rememberWorkspace(tenantId);
      await showCustomerConnectionResult(saved, testConnection);
    } catch (caughtError) {
      const err = /** @type {BrowserServiceError} */ (caughtError);

      // The next form must start from the connection that is saved now.
      if (err.details?.connectionChanged)
        await reloadCustomerConnection(record.id, null, () => false);
      if (form.isConnected) {
        error.textContent = err.message;
        error.hidden = false;
        error.focus();
      }
    } finally {
      pending = false;
      buttons.forEach((b) => (b.disabled = false));
      status.textContent = '';
    }
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    return save(true);
  };
  saveOnly.onclick = () => save(false);
}
/** Opens at the click, from data that is already loaded. Returns false if that data is not there.
 * @param {string} id @param {BrowserTenant} [customer] */
function customerSecretForm(id, customer = tenants.find((t) => t.id === id)) {
  if (
    currentUser.role !== 'admin' ||
    customer?.authType !== 'secret' ||
    !customer.connectionRevision
  )
    return false;
  // The form belongs to this connection, whatever is loaded while it is open.
  const { name, connectionRevision } = customer;
  modal(
    `<h2>New client secret for ${esc(name)}</h2><p class="muted">FLYTIMP tries the new secret first. The current one stays until the new one works.</p><form id="customer-secret-form"><div class="dialog-content"><div class="field-grid"><label class="full-width">New secret<input name="clientSecret" type="password" required maxlength="4000" autocomplete="new-password" autofocus aria-describedby="customer-secret-hint customer-secret-error"><small id="customer-secret-hint">Copy the secret’s value from Microsoft Entra, not its ID.</small></label><p id="customer-secret-error" class="error-text full-width" role="alert" hidden></p><label class="full-width">Expires on (optional)<input name="clientSecretExpiresAt" type="date"><small>FLYTIMP reminds you 30 days before.</small></label></div><p id="customer-secret-status" class="muted" role="status"></p></div><div class="dialog-footer"><button type="button" id="customer-secret-cancel">Cancel</button><button class="primary" type="submit">Try and save</button></div></form>`,
  );
  const dialog = $('#modal'),
    form = /** @type {BrowserForm} */ ($('#customer-secret-form')),
    secret = form.elements.clientSecret,
    expires = /** @type {HTMLInputElement} */ (form.elements.namedItem('clientSecretExpiresAt')),
    error = $('#customer-secret-error'),
    status = $('#customer-secret-status'),
    save = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
  const current = () => form.isConnected && dialog.open;
  // The browser does this only for a dialog that was closed before.
  secret.focus();
  // A closed dialog keeps its content until the next one opens.
  dialog.addEventListener('close', () => (secret.value = ''), { once: true });
  $('#customer-secret-cancel').onclick = closeModal;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    // What is typed now would be lost. Read-only fields keep the keyboard focus.
    secret.readOnly = expires.readOnly = true;
    error.hidden = true;
    status.textContent = 'Trying the new secret…';
    // Closing the dialog now discards nothing: the answer is shown as a message instead.
    modalDirty = false;
    let failure = /** @type {BrowserServiceError | null} */ (null),
      permissions;
    try {
      ({ permissions } = await api(`/tenants/${id}/client-secret`, 'PUT', {
        connectionRevision,
        clientSecret: secret.value.trim(),
        ...(expires.value ? { clientSecretExpiresAt: expires.value + 'T00:00:00Z' } : {}),
      }));
    } catch (caughtError) {
      failure = /** @type {BrowserServiceError} */ (caughtError);
    }
    const saved = !failure || failure.details?.failedStep === 'connection-test';
    await reloadCustomerConnection(id, permissions, () => saved && current());
    save.disabled = secret.readOnly = expires.readOnly = false;
    status.textContent = '';
    if (!current())
      toast(
        !failure
          ? `${name} is connected with the new secret.${permissions?.error ? ' ' + permissionReadWarning : ''}`
          : `${saved ? `The new secret for ${name} was saved, but the connection test failed.` : `New secret for ${name}:`} ${failure.message}`,
        !!failure,
        true,
      );
    else if (saved) {
      secret.value = '';
      customerSecretResult(id, name, failure?.message, permissions?.error);
    } else {
      error.textContent = failure.message;
      error.hidden = false;
      secret.select();
    }
  };
  return true;
}
/** The page behind the dialog is drawn while the dialog is open, so nobody can be at work there.
 * Afterwards only a view of the connection is drawn, which holds nothing half entered. */
async function reloadCustomerConnection(id, permissions, mayDraw) {
  try {
    tenants = await api('/tenants');
  } catch {
    return; // The answer about the secret matters more. The next load shows the customer.
  }
  const { connectionStatus, connectionError } = tenants.find((t) => t.id === id) || {};
  if (connectionStatus && state.tenant?.id === id) {
    state.tenant = { ...state.tenant, connectionStatus, connectionError };
    if (permissions) state.permissions = permissions;
  }
  if (!mayDraw()) {
    customersUndrawn = true;
    drawCustomers();
  } else if (['customers', 'setup'].includes(page)) render();
}
// The view shows an older connection, because it could not be drawn at the time.
let customersUndrawn = false;
function drawCustomers() {
  // Step 3 of the setup guide lets nobody continue without a connection.
  const shown =
    page === 'customers' ||
    (page === 'setup' && typeof setupData !== 'undefined' && setupData?.step === 3);
  customersUndrawn = shown && !consoleCanReplaceView();
  if (shown && !customersUndrawn) render();
}
function customerSecretResult(id, name, failure, permissionError) {
  modal(
    failure
      ? `<h2 id="customer-secret-result" tabindex="-1">The new secret was saved</h2><p>Microsoft accepts it, but the connection test failed:</p><p class="error-text">${esc(failure)}</p><p>Correct this, then test the connection again on the Customers page.</p><div class="dialog-footer"><button type="button" class="primary" id="customer-secret-done">Close</button></div>`
      : `<h2 id="customer-secret-result" tabindex="-1">${esc(name)} is connected</h2><p>FLYTIMP now uses the new secret.</p>${permissionError ? `<p>${permissionReadWarning}</p>` : ''}<p><a href="#builds/jobs" id="customer-secret-jobs">Open Jobs to retry stopped work</a></p><div class="dialog-footer"><button type="button" class="primary" id="customer-secret-done">Done</button></div>`,
  );
  $('#customer-secret-result').focus();
  $('#customer-secret-done').onclick = () => {
    closeModal();
    pollConsole(); // The warning on Overview does not have to wait for the next poll.
  };
  const jobs = $('#customer-secret-jobs');
  if (jobs)
    jobs.onclick = (event) => {
      event.preventDefault();
      closeModal();
      // The secret can belong to another customer than the selected one.
      return perform(() => switchCustomer(id, 'builds/jobs'));
    };
}
async function showCustomerConnectionResult(saved, testConnection) {
  modal(
    `<h2 tabindex="-1" autofocus>Customer saved</h2><p>${esc(saved.name)}</p><div id="customer-connection-result" role="status" aria-live="polite"><p role="status">${testConnection ? 'Checking Intune application and group access…' : 'Connection has not been tested.'}</p></div><div class="dialog-footer"><button type="button" id="customer-edit">Edit connection</button><button type="button" id="customer-finish">Manage customer</button><button type="button" id="customer-test" class="primary">Test connection</button></div>`,
  );
  const result = $('#customer-connection-result'),
    test = $('#customer-test'),
    edit = $('#customer-edit'),
    finish = $('#customer-finish');
  let pending = false,
    connected = false;
  const current = () => result.isConnected && tenantId === saved.id;
  edit.onclick = () => customerConnectionForm(saved.id, saved);
  async function sync() {
    if (
      typeof setupData !== 'undefined' &&
      setupData?.status === 'active' &&
      setupData.tenantId !== saved.id
    )
      setupData = await api('/setup', 'PUT', {
        revision: setupData.revision,
        action: 'select',
        tenantId: saved.id,
      });
    await start();
  }
  finish.onclick = () =>
    perform(async () => {
      if (!current()) return;
      finish.disabled = true;
      try {
        await sync();
        if (!current()) return;
        closeModal();
        location.hash =
          typeof setupData !== 'undefined' && setupData?.status === 'active'
            ? 'setup'
            : connected
              ? 'discover'
              : 'customers';
      } finally {
        finish.disabled = false;
      }
    });
  async function verify() {
    if (pending || !current()) return;
    pending = true;
    test.disabled = true;
    edit.disabled = true;
    finish.disabled = true;
    result.innerHTML = '<p role="status">Checking Intune application and group access…</p>';
    try {
      const checked = await api(`/tenants/${saved.id}/connection-test`, 'POST', {});
      if (!current()) return;
      Object.assign(saved, checked);
      connected = true;
      result.innerHTML =
        `<div class="connection-outcome"><h3>Connection verified</h3><p>${checked.permissions?.error ? permissionReadWarning : 'Intune application and group access are available. Review the full permission coverage below before continuing.'}</p></div>` +
        customerPermissionCoverageMarkup(checked.permissions);
      finish.textContent = 'Open app catalogue';
      test.textContent = 'Test again';
      test.classList.remove('primary');
      finish.classList.add('primary');
      finish.parentElement.append(finish);
    } catch (caughtError) {
      const err = /** @type {BrowserServiceError} */ (caughtError);

      if (current()) {
        connected = false;
        result.innerHTML = `<div class="connection-outcome connection-failed"><h3>Connection needs attention</h3><p>${esc(err.message)}</p><p>Check the credential, application permissions and administrator consent, then test again.</p>${saved.authType === 'secret' && currentUser.role === 'admin' ? '<p><button type="button" id="customer-new-secret">Enter new secret</button></p>' : ''}</div>`;
        const replace = $('#customer-new-secret');
        if (replace) replace.onclick = () => customerSecretForm(saved.id, saved);
        test.textContent = 'Test again';
        finish.textContent = 'Manage customer';
        finish.classList.remove('primary');
        test.classList.add('primary');
        test.parentElement.append(test);
      }
    } finally {
      pending = false;
      test.disabled = false;
      edit.disabled = false;
      finish.disabled = false;
    }
  }
  test.onclick = verify;
  // Refresh failure is distinct from saving: do not invite another create request.
  try {
    await sync();
  } catch (caughtError) {
    const err = /** @type {BrowserServiceError} */ (caughtError);

    if (current())
      result.innerHTML = `<p class="error-text" role="alert">Customer saved. The workspace could not refresh: ${esc(err.message)}</p>`;
  }
  if (testConnection && current()) await verify();
}
