let setupData = /** @type {BrowserSetupData} */ (null),
  setupLoading = false;
/** @type {BrowserApiResult<'/setup/optional'>} */
let setupOptionalKeys = [];
let setupOptionalView;
async function loadSetupState() {
  if (currentUser.role === 'admin') setupData = await api('/setup');
  else setupData = null;
  return setupData;
}
function setupFragment(html, selector) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content.querySelector(selector)?.outerHTML || '';
}
const setupAddressLocked = () => authSettings.providers.some((p) => p.enabled);
function setupAddressAction() {
  return setupAddressLocked()
    ? '<p>Identity providers are enabled. To change this address, disable them in <a id="setup-address-settings" href="#settings/access">Authentication settings</a> first.</p>'
    : '<button type="submit">Save console address</button>';
}
const setupAddressSuggested = () =>
  authSettings.policy.publicUrl || (location.protocol === 'https:' ? location.origin : '');
function setupAddressSaved() {
  const { publicUrl } = authSettings.policy;
  if (authSettingsUnread) return '';
  return publicUrl ? 'Saved address: ' + publicUrl : 'The address has not been saved yet.';
}
function setupSignInMarkup() {
  const template = document.createElement('template');
  template.innerHTML = authenticationSettings();
  /** @type {HTMLDetailsElement} */ (template.content.querySelector('.auth-policy'))?.remove();
  return `<h2>Configure optional sign-in</h2><p>Confirm the address staff use, then add and test your identity provider. You can also keep local accounts and set up sign-in later.</p><section class="setup-sign-in-address"><h3>1. Confirm the console HTTPS address</h3><p id="setup-address-help">Use the stable HTTPS address staff will open, including the port if needed, without a path or query. FLYTIMP builds the redirect address for your identity provider from it. If you add a provider first, its form asks for this address.</p><form id="setup-address-form"><label>Console HTTPS address<input name="publicUrl" type="url" required placeholder="https://packages.example.com:8443" value="${esc(setupAddressSuggested())}" ${setupAddressLocked() ? 'readonly' : ''} aria-describedby="setup-address-help"></label><p class="muted">This address applies to the whole installation. Saving it preserves your login methods and session limits.</p><div id="setup-address-action">${setupAddressAction()}</div><p id="setup-address-error" class="error-text" role="alert" tabindex="-1" hidden></p><p id="setup-address-saved" class="auth-url" role="status">${esc(setupAddressSaved())}</p></form></section><h3>2. Add and test your identity provider</h3><p>Microsoft Entra needs three values. Choose <strong>Other provider</strong> in the form for OIDC, SAML or an LDAPS directory. Copy the redirect address from the form into your identity provider, save, then test sign-in and check the mapped role before enabling it.</p><div id="setup-address-open">${setupAddressNotice()}</div>${template.innerHTML}`;
}
function setupAddressNotice() {
  const { publicUrl } = authSettings.policy;
  return publicUrl && publicUrl !== location.origin
    ? `<p class="notice">Before testing sign-in, open the console at <a href="${esc(publicUrl)}">${esc(publicUrl)}</a> and resume this guide. The browser address must match the saved address.</p>`
    : '';
}
/** An address typed here keeps the settings it was typed for. */
function showSetupAddress() {
  const field = $('#setup-address-form')?.elements.publicUrl;
  if (!field) return;
  $('#setup-address-saved').textContent = setupAddressSaved();
  if (authSettingsUnread) return;
  field.readOnly = setupAddressLocked();
  $('#setup-address-action').innerHTML = setupAddressAction();
  $('#setup-address-open').innerHTML = setupAddressNotice();
  if (field.value !== field.defaultValue) return;
  field.value = field.defaultValue = setupAddressSuggested();
  bindSetupAddress();
}
function bindSetupAddress() {
  const form = $('#setup-address-form');
  if (!form) return;
  let pending = false,
    { policy } = authSettings;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (pending || !form.reportValidity()) return;
    const submit = /** @type {HTMLButtonElement} */ (form.querySelector('button[type="submit"]'));
    if (!submit) return;
    const error = /** @type {HTMLElement} */ (form.querySelector('#setup-address-error'));
    error.hidden = true;
    pending = true;
    submit.disabled = true;
    const field = form.elements.publicUrl,
      { value } = field;
    try {
      await changeAuthSettings(
        api('/auth/settings', 'PUT', { revision: 0, ...policy, publicUrl: value.trim() }).then(
          (saved) => {
            // What was sent is now stored, so the form goes on from there.
            policy = saved;
            field.defaultValue = value;
          },
        ),
      );
      toast('Console address saved.', false, true);
    } catch (caughtError) {
      const err = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected) {
        error.textContent = err.message;
        error.hidden = false;
        error.focus();
      }
    } finally {
      pending = false;
      if (submit.isConnected) submit.disabled = false;
    }
  };
}
function setupView() {
  if (currentUser.role !== 'admin')
    return empty(
      'Administrator access required',
      'Only administrators can configure this installation.',
    );
  if (!setupData)
    return (
      title('GET STARTED', 'Setup guide', 'Configure the platform, branding and sign-in.') +
      '<p role="status">Loading setup…</p>'
    );
  const s = setupData,
    step = s.step;
  if (s.status !== 'active')
    return (
      title(
        'GET STARTED',
        'Setup guide',
        'Configure FLYTIMP using the existing customer, branding and sign-in controls.',
      ) +
      `<section class="panel"><h2>${s.status === 'completed' ? 'Setup completed' : s.status === 'paused' ? 'Continue where you left off' : 'Welcome to FLYTIMP'}</h2><p>Connect a customer, add branding and configure optional SSO. Existing settings are retained.</p><button class="primary" id="setup-start">${s.status === 'completed' ? 'Review setup' : s.status === 'paused' ? 'Resume setup' : 'Start setup'}</button></section>`
    );
  const localAccount = (currentUser.providerId || 'local') === 'local',
    ownPassword = currentUser.user === 'admin',
    pendingChecks = s.checks.some((check) => !check.ready);
  const blocker =
    step === 7 && s.passwordPending
      ? 'Setup can finish once the temporary password is replaced.'
      : step === 2 && pendingChecks
        ? 'Resolve the checks marked Needs attention, then check again.'
        : step === 3 && tenantId !== 'local' && state.tenant.connectionStatus !== 'connected'
          ? 'Test this customer connection or choose local packaging.'
          : '';
  // The guide's own data can be older than a policy that was saved in Settings meanwhile.
  const { mode, providerId, localEnabled = s.loginPolicy?.localEnabled } = authSettings.policy,
    localOff = mode === 'single' ? providerId !== 'local' : localEnabled === false;
  // Everybody else signs in as admin, or resets that password under Operators where the login policy
  // rules this out.
  const passwordNotice =
    s.passwordPending && !ownPassword
      ? `<div class="notice"><p>The temporary password for <strong>admin</strong> has not been replaced. ${
          localOff
            ? 'Local sign-in is off, so set a new password for this account here.</p><div class="actions"><button type="button" id="setup-reset-admin">Reset admin password</button>'
            : 'Sign in as <strong>admin</strong> to replace it.</p><div class="actions"><button type="button" id="setup-sign-out">Sign out</button>'
        }</div></div>`
      : '';
  let content = '';
  if (step === 0)
    content =
      '<h2>Welcome to FLYTIMP</h2><p>Set up packaging and choose how staff sign in. You can connect Intune now or start with local packaging.</p>';
  if (step === 1) {
    content =
      '<h2>Secure your administrator account</h2><p>' +
      (s.passwordPending
        ? ownPassword
          ? 'Replace the temporary installation password.'
          : 'Setup can finish once the temporary password is replaced. You can continue with the other steps meanwhile.'
        : !localAccount
          ? 'Your sign-in is managed by an identity provider.'
          : s.fresh
            ? 'The temporary administrator password has been changed.'
            : 'Your administrator account is ready to use.') +
      '</p>' +
      passwordNotice;
    if (s.passwordPending && ownPassword)
      content += `<form id="setup-password-form" class="field-grid">${passwordFields(!currentUser.firstPasswordProven)}</form>`;
    else if (localAccount && !passwordNotice)
      content += `<details><summary>Change password</summary>${setupFragment(settings(), '#password-form').replace('class="panel"', 'class="field-grid"').replace('<h2>Operator password</h2>', '')}</details>`;
  }
  if (step === 2) {
    const fixes = {
      'Packaging toolkit': 'Restore the packaging toolkit with the FLYTIMP installer.',
      'Intune content tool': 'Restore the Intune content tool with the FLYTIMP installer.',
      'Runtime lock': 'Repair the packaging runtime with the FLYTIMP installer.',
      'Data directory writable': 'Give the service account write access to the data directory.',
      'At least 10 GiB free':
        'Free at least 10 GiB on the data volume in <a href="#settings/storage">Storage & maintenance</a>.',
    };
    content = `<h2>Check the platform</h2><div class="setup-check-layout"><div class="table-wrap"><table data-managed-sort><caption class="visually-hidden">Packaging platform checks</caption><thead><tr><th scope="col">Check</th><th scope="col">Status</th></tr></thead><tbody>${s.checks
      .map(
        (check) =>
          `<tr><th scope="row">${esc(check.name)}</th><td><span class="status-chip ${check.ready ? 'good' : 'warning'}">${check.ready ? 'Ready' : 'Needs attention'}</span>${check.ready ? '' : `<small>${fixes[check.name] || 'Resolve this requirement and check again.'}</small>`}</td></tr>`,
      )
      .join('')}</tbody></table></div><div><h3>Connection security</h3><p>${
      s.httpsConfigured
        ? 'Confirm staff browsers trust the configured HTTPS certificate.'
        : 'This development listener uses HTTP. Configure HTTPS before providing network access.'
    }</p><a href="#https">Open HTTPS settings</a><p>Customer connectivity is checked in the next step.</p><button type="button" id="setup-recheck">Check again</button></div></div>`;
  }
  if (step === 3)
    content =
      '<h2>Choose your workspace</h2><label>Workspace<select id="setup-tenant">' +
      tenants
        .map(
          (t) =>
            '<option value="' +
            esc(t.id) +
            '" ' +
            (tenantId === t.id ? 'selected' : '') +
            '>' +
            esc(t.name) +
            '</option>',
        )
        .join('') +
      '</select></label><p>' +
      (tenantId === 'local'
        ? 'Local packaging needs no tenant credentials.'
        : 'Connection: ' + esc(consoleLabel(state.tenant.connectionStatus))) +
      '</p>' +
      button('Connect a customer', 'add-customer') +
      (tenantId !== 'local' ? button('Test connection', 'test-connection') : '') +
      '<p>Intune publishing credentials are separate from the console SSO registration.</p>' +
      customerRegistrationGuideMarkup(s.permissionGuide) +
      (tenantId !== 'local' ? customerPermissionCoverageMarkup(state.permissions) : '');
  if (step === 4)
    content =
      '<h2>Brand your deployment experience</h2><p>These settings belong to ' +
      esc(state.tenant.name) +
      ' and apply to future deployment builds and operational emails.</p><form id="setup-branding-form"><label>Company name<input name="companyName" value="' +
      esc(state.tenant.settings.companyName) +
      '" maxlength="100" required></label>' +
      psadtBrandingFields(state.tenant.settings) +
      '<button>Save branding</button></form>';
  if (step === 5) content = setupSignInMarkup();
  if (step === 6)
    content =
      '<h2>Choose your login policy</h2><p>Keep local login, allow it alongside SSO, or require a tested provider. MFA is configured at the identity provider.</p><div id="auth-settings-notice">' +
      authSettingsNotice() +
      '</div>' +
      setupFragment(authenticationSettings(), '#auth-policy-form') +
      '<label class="setup-recovery"><input id="setup-recovery" type="checkbox">I have administrator access to the server and have reviewed host recovery.</label><details><summary>Host recovery</summary>' +
      authRecoverySteps() +
      '<p>This restores local-only access and revokes existing sessions. Keep access to your recovery administrator credential.</p></details>';
  if (step === 7)
    content =
      '<h2>Review your setup</h2><dl><dt>Workspace</dt><dd>' +
      esc(s.workspaceName) +
      '</dd><dt>Company name</dt><dd>' +
      esc(state.tenant.settings.companyName) +
      '</dd><dt>Customer artwork</dt><dd>' +
      (s.brandingConfigured ? 'Configured' : 'Current defaults') +
      '</dd><dt>Enabled providers</dt><dd>' +
      esc(
        authSettings.providers
          .filter((p) => p.enabled)
          .map((p) => p.name)
          .join(', ') || 'None',
      ) +
      '</dd><dt>Local sign-in</dt><dd>' +
      (localOff ? 'Disabled by login policy' : 'Available') +
      '</dd><dt>Deferred steps</dt><dd>' +
      esc(s.skipped.map((i) => s.steps[i]).join(', ') || 'None') +
      '</dd></dl><p>Setup does not publish applications or assign devices. Next, choose an application from the catalogue.</p>' +
      passwordNotice;
  return (
    title('', 'Setup guide', '') +
    `<div class="setup-layout"><aside class="setup-rail" aria-label="Setup progress"><p class="setup-progress-label">Step ${consoleNumber(step + 1)} of ${consoleNumber(s.steps.length)}</p><progress value="${step + 1}" max="${s.steps.length}" aria-label="Current setup step"></progress><ol class="setup-steps">${s.steps.map((name, i) => `<li ${i === step ? 'aria-current="step"' : ''}><span class="setup-step-number">${i !== step && s.completed.includes(i) && !s.skipped.includes(i) ? '✓' : consoleNumber(i + 1)}</span><span>${esc(name)}<small>${i === step ? 'In progress' : s.skipped.includes(i) ? 'Set up later' : s.completed.includes(i) ? ([0, 1, 2, 7].includes(i) ? 'Done' : 'Saved') : 'Not started'}</small></span></li>`).join('')}</ol><p class="setup-rail-note">Your progress is saved.<br>Optional steps can wait.</p></aside><section class="panel setup-panel" data-setup-step="${step}">${content}<p id="setup-save-error" class="error-text" role="alert" tabindex="-1" hidden></p><p id="setup-save-status" role="status"></p>${blocker ? `<p id="setup-blocker" class="muted">${esc(blocker)}</p>` : ''}<div class="dialog-footer"><button id="setup-later">Finish later</button>${step ? '<button id="setup-back">Back</button>' : ''}${[3, 4, 5, 6].includes(step) ? '<button id="setup-skip">' + (step === 3 ? 'Use local packaging' : 'Set up later') + '</button>' : ''}<button id="setup-next" class="primary"${blocker ? ' disabled aria-describedby="setup-blocker"' : ''}>${step === 7 ? 'Finish & open catalogue' : 'Continue'}</button></div></section></div>`
  );
}
async function setupAdvance(action, selectedTenant = tenantId) {
  const priorTenant = tenantId;
  const saved = await api('/setup', 'PUT', {
    revision: setupData.revision,
    action,
    tenantId: selectedTenant,
    recoveryAcknowledged: !!$('#setup-recovery')?.checked,
  });
  if (tenantId !== priorTenant) return;
  setupData = saved;
  if (setupData.tenantId && setupData.tenantId !== tenantId) {
    tenantId = setupData.tenantId;
    rememberWorkspace(tenantId);
    showPickerCustomer({ id: tenantId });
  }
  if (action === 'finish' || action === 'later') {
    location.hash = action === 'finish' ? 'discover' : 'overview';
    return;
  }
  await refresh();
}
/** @param {boolean} [forCustomer] Whether the saved setting belongs to the selected customer. */
function bindSetupSave(form, save, message, label = 'Save & continue', forCustomer = false) {
  const next = $('#setup-next'),
    error = $('#setup-save-error'),
    status = $('#setup-save-status');
  // Replacing the password can lead back to a later step that is still open.
  const step = setupData?.step;
  let pending = false;
  next.onclick = null;
  next.type = 'submit';
  next.setAttribute('form', form.id);
  next.textContent = label;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (pending || !form.reportValidity()) return;
    const advance = event.submitter === next,
      buttons = [
        .../** @type {NodeListOf<HTMLButtonElement>} */ (
          document.querySelectorAll('.setup-panel button')
        ),
      ];
    const disabled = buttons.map((button) => button.disabled);
    pending = true;
    buttons.forEach((button) => (button.disabled = true));
    error.hidden = true;
    status.textContent = 'Saving…';
    try {
      if ((await save()) === false || !form.isConnected) return;
      status.textContent = message;
      if (advance && setupData?.step === step) await setupAdvance('continue');
      else {
        const about = !forCustomer || tenantId;
        await loadSetupState();
        await refresh();
        toast(message, false, about);
      }
    } catch (caughtError) {
      const problem = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected) {
        // What follows a save can fail after it.
        const saved = status.textContent === message ? message + ' ' : '';
        error.textContent = saved + problem.message;
        error.hidden = false;
        error.focus();
      }
    } finally {
      pending = false;
      buttons.forEach((button, i) => {
        if (button.isConnected) button.disabled = disabled[i];
      });
      if (form.isConnected) status.textContent = '';
    }
  };
}
function bindSetup() {
  if (page !== 'setup') return;
  bindSetupAddress();
  if (!setupData) {
    if (!setupLoading) {
      setupLoading = true;
      loadSetupState()
        .then(() => {
          if (page === 'setup') render();
        })
        .catch((e) => toast(e.message, true, e.about))
        .finally(() => (setupLoading = false));
    }
    return;
  }
  for (const [id, action] of [
    ['setup-start', 'start'],
    ['setup-back', 'back'],
    ['setup-skip', 'skip'],
    ['setup-later', 'later'],
    ['setup-next', setupData.step === 7 ? 'finish' : 'continue'],
  ]) {
    const button = $('#' + id);
    if (button && !(/** @type {HTMLButtonElement} */ (button).disabled))
      button.onclick = () =>
        perform(async () => {
          /** @type {HTMLButtonElement} */ (button).disabled = true;
          try {
            await setupAdvance(action);
          } catch (caughtError) {
            const error = $('#setup-save-error');
            if (!error || !button.isConnected) throw caughtError;
            error.textContent = /** @type {Error} */ (caughtError).message;
            error.hidden = false;
            error.focus();
          } finally {
            if (button.isConnected) /** @type {HTMLButtonElement} */ (button).disabled = false;
          }
        });
  }
  if ($('#setup-recheck'))
    $('#setup-recheck').onclick = () =>
      perform(async () => {
        await loadSetupState();
        render();
      });
  if ($('#setup-tenant'))
    $('#setup-tenant').onchange = () =>
      perform(async () => {
        const select = $('#setup-tenant');
        select.disabled = true;
        try {
          await setupAdvance('select', select.value);
        } finally {
          if (select.isConnected) {
            select.value = tenantId;
            select.disabled = false;
          }
        }
      });
  if ($('#setup-reset-admin'))
    $('#setup-reset-admin').onclick = () =>
      perform(async () => {
        const stillCurrent = modalCheckpoint(true);
        const users = await api('/users');
        if (!stillCurrent()) return;
        operators = users;
        operatorForm('admin', true);
        $('#operator-form').elements.password.focus();
      });
  if ($('#setup-sign-out')) $('#setup-sign-out').onclick = () => $('#logout').click();
  const password = /** @type {BrowserForm} */ ($('#setup-password-form'));
  if (password) {
    bindPasswordVisibility(password);
    bindSetupSave(
      password,
      async () => {
        const field = $('#current-password'),
          current = password.elements.current;
        try {
          await api('/password', 'PUT', {
            current: field.hidden ? undefined : current.value,
            password: password.elements.password.value,
          });
        } catch (caughtError) {
          const error = /** @type {BrowserServiceError} */ (caughtError);
          if (error.details?.field !== 'current') throw error;
          await loadSetupState();
          if (!setupData.passwordPending) {
            await refresh();
            toast('The administrator password was already changed. Setup continues.', false, true);
            return false;
          }
          if (!field.hidden) throw error;
          field.hidden = false;
          current.required = true;
          throw Error(
            'Enter the current password, because you signed in more than 15 minutes ago.',
          );
        }
        password.reset();
        await loadSetupState();
      },
      'Password updated.',
      'Change password & continue',
    );
  }
  const form = $('#setup-branding-form');
  if (form) {
    bindPsadtBranding(form);
    bindSetupSave(
      form,
      async () => {
        const data = { ...state.tenant.settings, companyName: form.companyName.value.trim() },
          scope = readPsadtBranding(form, data);
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/settings`>>} */ (
          api('/tenants/' + scope + '/settings', 'PUT', data)
        );
      },
      'Branding saved for future builds.',
      undefined,
      true,
    );
  }
  const policy = $('#auth-policy-form');
  if (policy)
    bindSetupSave(
      policy,
      async () => {
        const local =
          policy.mode.value === 'single'
            ? policy.providerId.value === 'local'
            : policy.localEnabled.checked;
        if (!local && !$('#setup-recovery').checked)
          throw Error('Review host recovery and acknowledge server access first.');
        return saveAuthenticationPolicy(policy);
      },
      'Console login policy saved.',
    );
}
function setupOptionalMarkup() {
  if (currentUser.role !== 'admin') return '';
  return '<div id="setup-optional-container">' + setupOptionalRows() + '</div>';
}
function setupOptionalRows() {
  if (!setupOptionalKeys.length) return '';
  const rows = {
    notifications: [
      'Notifications',
      'Choose where to send operational alerts.',
      '#notifications',
      'Set up',
    ],
    'sign-in': [
      'Work-account sign-in',
      'Let staff sign in with their work accounts.',
      '#settings/access',
      'Set up',
    ],
    backup: [
      'Backup',
      'Find the files to protect and see the latest backup.',
      '#settings/storage/maintenance',
      'Open',
    ],
    logo: [
      'Company logo',
      'Add customer artwork to future packages.',
      '#settings/package-defaults',
      'Add',
    ],
  };
  return `<section class="panel setup-optional"><h2>Set up when you need it</h2><ul>${setupOptionalKeys
    .map((key) => {
      const [name, detail, href, label] = rows[key];
      return `<li><div><strong>${name}</strong><p>${detail}</p></div><div class="actions"><a class="button" href="${href}" aria-label="${label}: ${name}">${label}</a><button type="button" class="setup-dismiss" data-setup-dismiss="${key}" aria-label="Dismiss ${name} for all administrators" title="Dismiss for all administrators"><svg class="activity-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="/icons/jobs.svg#x"></use></svg></button></div></li>`;
    })
    .join('')}</ul></section>`;
}
function bindSetupOptional() {
  const section = $('#setup-optional-container');
  if (!section) return;
  const view = consoleStaticContext();
  if (view !== setupOptionalView) {
    setupOptionalView = view;
    api('/setup/optional')
      .then((keys) => {
        if (view !== consoleStaticContext()) return;
        setupOptionalKeys = keys;
        const current = $('#setup-optional-container');
        if (current) {
          current.innerHTML = setupOptionalRows();
          bindSetupOptional();
        }
      })
      .catch(() => {
        if (view === setupOptionalView) setupOptionalView = undefined;
      });
  }
  section.querySelectorAll('[data-setup-dismiss]').forEach((element) => {
    const button = /** @type {HTMLButtonElement} */ (element);
    button.onclick = () =>
      perform(async () => {
        setupOptionalKeys = await api('/setup/optional', 'PUT', {
          key: button.dataset.setupDismiss,
        });
        if (!section.isConnected) return;
        const row = [...section.querySelectorAll('.setup-dismiss')].indexOf(button);
        section.innerHTML = setupOptionalRows();
        bindSetupOptional();
        const left = /** @type {NodeListOf<HTMLElement>} */ (
          section.querySelectorAll('.setup-dismiss')
        );
        (left[Math.min(row, left.length - 1)] || $('#main')).focus();
      });
  });
}
