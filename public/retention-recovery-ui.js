const retentionScope = () => ({ tenantId, directoryId: state.tenant.directoryId || '' });
const intuneGeneralReasons = new Set([
  'Manual retention: policy disabled',
  'Recent version retained',
  'Latest Install deployment',
  'Latest Update deployment',
]);
const retentionReasonLabel = (reason) =>
  reason === 'Intune retention disabled' ? 'Automatic retirement is off' : reason;
const retentionVersionOrder = (a, b) => compareAppVersions(a.version, b.version);
function retentionRuleChoice(followId, followLabel) {
  return `<div class="retention-rule-choice" role="group" aria-label="Cleanup rule"><button type="button" aria-pressed="false" id="${followId}">${esc(followLabel)}</button><button type="button" aria-pressed="true" autofocus id="retention-own-rule">Own rule</button></div>`;
}
function intuneVersionDecision(entry) {
  if (entry.eligible) return 'Eligible for retirement';
  const reasons = [...new Set(entry.reasons)].filter((r) => !intuneGeneralReasons.has(r));
  return reasons.map((reason) => esc(retentionReasonLabel(reason))).join(' · ') || 'Kept';
}
function customerIntuneReviewRows(applications) {
  return `<div class="table-wrap"><table class="storage-review-table"><thead><tr><th>Application / profile</th><th>Versions and decisions</th></tr></thead><tbody>${
    applications
      .map(
        (a) =>
          `<tr><td><strong>${esc(a.name)}</strong>${a.profileName && a.profileName !== 'Default' ? ` <span class="muted">· ${esc(a.profileName)}</span>` : ''}</td><td>${
            a.source !== 'customer'
              ? 'Own rule stays in effect'
              : a.entries.length
                ? `<ul class="retention-review-versions">${[...a.entries]
                    .sort(retentionVersionOrder)
                    .map(
                      (e) =>
                        `<li><strong>${esc(e.version)} ${e.updatesOnly ? 'Update' : 'Install'}</strong> · ${intuneVersionDecision(e)}</li>`,
                    )
                    .join('')}</ul>`
                : 'Follows customer default · No managed Intune versions'
          }</td></tr>`,
      )
      .join('') || '<tr><td colspan="2">Future applications will follow this default.</td></tr>'
  }</tbody></table></div>`;
}

async function customerIntuneRetentionForm() {
  const opening = modalCheckpoint(true);
  const scope = retentionScope(),
    base = `/tenants/${scope.tenantId}/intune-retention`,
    data = await /** @type {Promise<BrowserApiResult<`/tenants/${string}/intune-retention`>>} */ (
      retentionApi(scope, base)
    ),
    p = data.policy;
  if (!opening()) return;
  modal(
    `<div class="storage-dialog"><h2>Customer default · ${esc(state.tenant.name)}</h2><p>Applies to existing and future applications that follow this default. Applications with their own rules keep those settings.</p>${data.automation.enabled ? '<button type="button" id="customer-intune-disable">Turn off automatic retirement</button>' : ''}<form id="customer-intune-form"><label class="check-row"><input name="enabled" type="checkbox" ${p.enabled ? 'checked' : ''}>Run automatic retirement</label><div class="field-grid">${retentionNumberField('keepVersions', 'Versions to keep per Install and Update', p.keepVersions, 1, 50)}${retentionNumberField('minAgeDays', 'Minimum age', p.minAgeDays, 0, 3650, 'days')}${retentionNumberField('intervalHours', 'Check every', p.intervalHours, 1, 168, 'hours')}${retentionNumberField('maxDeletionsPerRun', 'Maximum deletions per app per check', p.maxDeletionsPerRun, 1, 100)}</div><p>Assignments, dependencies, enrollment references, protected versions and unconfirmed replacements keep apps in place. Failed reference checks block deletion.</p><p id="customer-intune-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="customer-intune-cancel">Cancel</button><button class="primary">Preview customer policy</button></div></form></div>`,
  );
  $('#customer-intune-cancel').onclick = closeModal;
  if ($('#customer-intune-disable'))
    $('#customer-intune-disable').onclick = () =>
      perform(async () => {
        const ownsDialog = modalCheckpoint();
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/intune-retention/automation`>>} */ (
          retentionApi(scope, base + '/automation', 'DELETE', {})
        );
        if (ownsDialog()) closeModal();
        toast(
          'Customer automatic Intune retirement is off. Own rules retain their own schedules.',
          false,
          scope.tenantId,
        );
      });
  $('#customer-intune-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = /** @type {BrowserForm} */ (event.target),
      submit = /** @type {HTMLButtonElement} */ (form.querySelector('button.primary'));
    submit.disabled = true;
    submit.textContent = 'Checking Intune references…';
    /** @type {BrowserRetentionPolicy} */
    const policy = {
      revision: p.revision,
      enabled: form.enabled.checked,
      ...Object.fromEntries(
        ['keepVersions', 'minAgeDays', 'intervalHours', 'maxDeletionsPerRun'].map((k) => [
          k,
          Number(form.elements[k].value),
        ]),
      ),
    };
    try {
      const plan =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/intune-retention/preview`>>} */ (
          retentionApi(scope, base + '/preview', 'POST', policy)
        );
      if (!form.isConnected || !$('#modal').open) return;
      const following = plan.applications.filter((a) => a.source === 'customer'),
        eligible = following.reduce((n, a) => n + a.entries.filter((e) => e.eligible).length, 0);
      modal(
        `<div class="storage-dialog"><h2>Review customer default</h2><p>${consoleCount(following.length, 'application')} ${following.length === 1 ? 'follows' : 'follow'} this default. ${consoleCount(plan.applications.length - following.length, 'own rule')} ${plan.applications.length - following.length === 1 ? 'stays' : 'stay'} in effect. ${consoleCount(eligible, 'Intune object')} ${eligible === 1 ? 'is' : 'are'} currently eligible under the proposed rule.</p><p>Keep ${consoleCount(policy.keepVersions, 'version', 'versions')} per Install and Update deployment, with a minimum age of ${consoleCount(policy.minAgeDays, 'day', 'days')}. ${policy.enabled ? `Checks start in ${consoleCount(policy.intervalHours, 'hour', 'hours')} and repeat every ${consoleCount(policy.intervalHours, 'hour', 'hours')}, with up to ${consoleCount(policy.maxDeletionsPerRun, 'deletion', 'deletions')} per application per check.` : 'Automatic retirement for applications following this default will be off.'}</p><p>Latest Install and Update versions are kept.</p>${customerIntuneReviewRows(plan.applications)}<form id="customer-intune-confirm"><label class="check-row"><input type="checkbox" name="confirmed" required>${policy.enabled ? 'Apply this default to existing and future applications in this customer and automatically delete eligible old Intune app objects' : 'Apply this disabled customer default to existing and future applications that inherit it'}</label><p>Current references and replacement content are checked again before deletion. Deleting an Intune app object does not uninstall software from devices.</p><p id="customer-intune-save-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="customer-intune-review-cancel">Cancel</button><button class="primary">${policy.enabled ? 'Save & enable customer default' : 'Save disabled customer default'}</button></div></form></div>`,
        { wide: true },
      );
      $('#customer-intune-review-cancel').onclick = closeModal;
      $('#customer-intune-confirm').onsubmit = async (e) => {
        e.preventDefault();
        const review = /** @type {BrowserForm} */ (e.target),
          b = /** @type {HTMLButtonElement} */ (review.querySelector('button.primary'));
        b.disabled = true;
        b.textContent = 'Rechecking & saving…';
        try {
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/intune-retention`>>} */ (
            retentionApi(scope, base, 'PUT', {
              policy,
              revision: plan.revision,
              confirm: review.confirmed.checked,
            })
          );
          if (!review.isConnected) return;
          closeModal();
          toast('Customer Intune retention default saved.', false, scope.tenantId);
        } catch (caughtError) {
          const error = /** @type {BrowserServiceError} */ (caughtError);

          if (review.isConnected) {
            $('#customer-intune-save-error').textContent = error.message;
            b.disabled = false;
            b.textContent = 'Retry reviewed policy';
          }
        }
      };
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected) {
        $('#customer-intune-error').textContent = error.message;
        submit.disabled = false;
        submit.textContent = 'Preview customer policy';
      }
    }
  };
}

function retentionDraftDismiss(onReturn) {
  return (
    onReturn &&
    (() => {
      if (!modalDirty || confirm('Discard unsaved changes?')) onReturn();
    })
  );
}

async function followCustomerIntuneForm(recipeId, onReturn = undefined) {
  const scope = retentionScope(),
    base = `/tenants/${scope.tenantId}/recipes/${encodeURIComponent(recipeId)}/intune-retention`,
    recipe = state.recipe.find((r) => r.id === recipeId);
  modal(
    '<h2>Checking customer Intune policy</h2><p role="status">Reading current assignments and references…</p>',
    { onDismiss: onReturn },
  );
  const marker = $('#modal-body h2');
  try {
    const plan =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention/inherit/preview`>>} */ (
        retentionApi(scope, base + '/inherit/preview', 'POST', {})
      );
    if (!marker.isConnected || !$('#modal').open) return;
    modal(
      `<div class="storage-dialog"><h2>Follow customer default · ${esc(recipe?.name || 'Application')}</h2><p>Replace this application’s own rule with the customer default: keep ${consoleCount(plan.policy.keepVersions, 'version', 'versions')} per Install and Update deployment, minimum age ${consoleCount(plan.policy.minAgeDays, 'day', 'days')}. Automatic retirement is ${plan.automation.enabled ? 'on' : 'off'}. Future customer default changes will apply to this application.</p><p>Local package settings and protected versions remain in place.</p><p>Latest Install and Update versions are kept.</p>${customerIntuneReviewRows([{ name: recipe?.name || 'Application', source: 'customer', entries: plan.entries }])}<form id="customer-intune-inherit"><label class="check-row"><input type="checkbox" name="confirmed" required>Use the customer default for this application and its future Intune versions</label><p id="customer-intune-inherit-error" role="alert"></p>${retentionDialogFooter('Follow customer default')}</form></div>`,
      { wide: true, onDismiss: retentionDraftDismiss(onReturn) },
    );
    bindRetentionCancel(false, onReturn);
    $('#customer-intune-inherit').onsubmit = async (e) => {
      e.preventDefault();
      const form = /** @type {BrowserForm} */ (e.target),
        b = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
      b.disabled = true;
      try {
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention`>>} */ (
          retentionApi(scope, base, 'DELETE', {
            revision: plan.revision,
            confirm: form.confirmed.checked,
          })
        );
        if (!form.isConnected || !$('#modal').open) return;
        toast('Application now follows the customer Intune default.');
        await (onReturn || closeModal)();
      } catch (caughtError) {
        const error = /** @type {BrowserServiceError} */ (caughtError);

        if (form.isConnected) {
          $('#customer-intune-inherit-error').textContent = error.message;
          b.disabled = false;
        }
      }
    };
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (marker.isConnected && $('#modal').open)
      retentionReadError('Unable to review customer default', error, onReturn);
  }
}
async function intuneRetentionForm(recipeId, status, onReturn = undefined, opener = undefined) {
  const opening = modalCheckpoint(true);
  const scope = retentionScope(),
    base = `/tenants/${scope.tenantId}/recipes/${encodeURIComponent(recipeId)}/intune-retention`;
  const { policy, policyKey, automation } =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention`>>} */ (
        retentionApi(scope, base)
      ),
    recipe = state.recipe.find((r) => r.id === recipeId);
  if (!opening()) return;
  if (opener && (!opener.isConnected || !$('#modal').open)) return;
  modal(
    `<div class="storage-dialog"><h2>Intune retention rule · ${esc(recipe?.name || 'Application')}</h2><p>${policy.source === 'customer' ? 'Saving creates an own rule for this application.' : 'This rule takes precedence over the customer default.'} The latest Install and Update versions are kept.</p>
    ${retentionRuleChoice('intune-follow-customer', 'Follow customer default')}
    <div class="actions retention-rule-actions"><button type="button" id="intune-review-protections" aria-controls="intune-protection-results">Check versions &amp; protections</button>${automation.enabled ? '<button type="button" id="intune-retirement-disable">Turn off automatic retirement</button>' : ''}</div>
    ${automation.lastError ? failureMarkup(automation.lastError) : ''}
    <div id="intune-protection-results" aria-live="polite"></div><form id="intune-retention-form"><label class="check-row retention-rule-toggle"><input name="enabled" type="checkbox" ${policy.enabled ? 'checked' : ''}>Run automatic retirement</label><div class="field-grid">${retentionNumberField('keepVersions', 'Versions to keep per deployment type', policy.keepVersions, 1, 50)}${retentionNumberField('minAgeDays', 'Minimum age', policy.minAgeDays, 0, 3650, 'days')}</div>
    <p class="muted">Retirement requires a confirmed replacement and completed assignments or rings. Assignments, dependencies and unknown references keep apps in place.</p>
    <p class="error-text" role="alert" id="intune-retention-error"></p>${retentionDialogFooter('Save & review retirement')}</form></div>`,
    { onDismiss: retentionDraftDismiss(onReturn) },
  );
  bindRetentionCancel(false, onReturn);
  $('#retention-own-rule')?.focus?.();
  const checkVersions = /** @type {HTMLButtonElement} */ ($('#intune-review-protections'));
  checkVersions.onclick = async () => {
    if (checkVersions.disabled) return;
    checkVersions.disabled = true;
    try {
      await intuneRetentionPreview(
        { id: recipeId, name: recipe?.name || 'Application', intune: status || policy },
        scope,
        $('#intune-protection-results'),
      );
    } finally {
      checkVersions.disabled = false;
    }
  };
  const follow = $('#intune-follow-customer');
  if (follow)
    follow.onclick = () => {
      if (policy.source === 'customer') return (onReturn || closeModal)();
      return perform(() => followCustomerIntuneForm(recipeId, onReturn));
    };
  const form = $('#intune-retention-form');
  if ($('#intune-retirement-disable'))
    $('#intune-retirement-disable').onclick = () =>
      perform(async () => {
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention/automation`>>} */ (
          retentionApi(scope, base + '/automation', 'DELETE', {})
        );
        toast('Automatic Intune retirement is off.', false, scope.tenantId);
        if (form.isConnected && $('#modal').open) await (onReturn || closeModal)();
      });
  $('#intune-retention-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = /** @type {BrowserForm} */ (event.target),
      button = /** @type {HTMLButtonElement} */ (form.querySelector('button.primary'));
    button.disabled = true;
    try {
      const saved =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention`>>} */ (
          retentionApi(scope, base, 'PUT', {
            revision: policy.revision,
            policyKey,
            enabled: form.enabled.checked,
            keepVersions: Number(form.keepVersions.value),
            minAgeDays: Number(form.minAgeDays.value),
          })
        );
      if (!form.isConnected || !$('#modal').open) return;
      if (!saved.enabled) {
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention/automation`>>} */ (
          retentionApi(scope, base + '/automation', 'DELETE', {})
        );
        toast('Automatic Intune retirement is off.', false, scope.tenantId);
        if (form.isConnected && $('#modal').open) await (onReturn || closeModal)();
        return;
      }

      const plan =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention/preview`>>} */ (
          retentionApi(scope, base + '/preview', 'POST', {})
        );
      if (!form.isConnected || !$('#modal').open) return;
      modal(
        `<div class="storage-dialog"><h2>Review automatic Intune retirement</h2><p>Keep the newest ${consoleCount(plan.policy.keepVersions, 'version', 'versions')} of each deployment type. Older versions must be at least ${consoleCount(plan.policy.minAgeDays, 'day', 'days')} old. This applies to future eligible versions. The latest Install and Update versions are kept.</p><div class="table-wrap"><table><thead><tr><th>Version</th><th>Deployment</th><th>Intune app</th><th>Decision</th></tr></thead><tbody>${[
          ...plan.entries,
        ]
          .sort(retentionVersionOrder)
          .map(
            (e) =>
              `<tr><td>${esc(e.version)}</td><td>${e.updatesOnly ? 'Update only' : 'Installation'}</td><td>${retentionDialogId(e.appId)}</td><td>${intuneVersionDecision(e)}</td></tr>`,
          )
          .join(
            '',
          )}</tbody></table></div><form id="intune-retirement-confirm"><label class="check-row"><input type="checkbox" name="confirmed" required>Automatically delete eligible old Intune app objects under this policy</label><p class="muted">Checked daily. The first check runs in 24 hours. The worker verifies each replacement and its references again before deletion.</p><p id="intune-retirement-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="intune-retirement-cancel">Leave off</button><button class="primary">Enable automatic retirement</button></div></form></div>`,
        { wide: true, onDismiss: retentionDraftDismiss(onReturn) },
      );
      $('#intune-retirement-cancel').onclick = onReturn || closeModal;
      $('#intune-retirement-confirm').onsubmit = async (e) => {
        e.preventDefault();
        const button = /** @type {HTMLButtonElement} */ (
          /** @type {BrowserForm} */ (e.target).querySelector('button.primary')
        );
        button.disabled = true;
        try {
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/intune-retention/automation`>>} */ (
            retentionApi(scope, base + '/automation', 'POST', {
              revision: plan.revision,
              intervalHours: 24,
              maxDeletionsPerRun: 20,
              confirm: /** @type {BrowserForm} */ (e.target).confirmed.checked,
            })
          );
          toast('Automatic Intune retirement enabled for this application.', false, scope.tenantId);
          if (button.isConnected && $('#modal').open) await (onReturn || closeModal)();
        } catch (caughtError) {
          const error = /** @type {BrowserServiceError} */ (caughtError);

          if (button.isConnected && $('#modal').open) {
            $('#intune-retirement-error').textContent = error.message;
            button.disabled = false;
          }
        }
      };
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected) {
        $('#intune-retention-error').textContent = error.message;
        button.disabled = false;
      }
    }
  };
}

function assertRetentionScope(scope) {
  if (tenantId !== scope.tenantId || (state.tenant.directoryId || '') !== scope.directoryId)
    throw Error('Customer connection changed. Reload Retention & recovery.');
}
/** @param {{tenantId: string, directoryId: string}} scope @param {string} path @param {string} [method] @param {object} [body] @returns {Promise<BrowserRetentionResponse>} */
async function retentionApi(scope, path, method = 'GET', body) {
  assertRetentionScope(scope);

  const value = /** @type {BrowserRetentionResponse} */ (
    await api(
      path,
      method,
      method === 'GET' ? body : { ...body, expectedDirectoryId: scope.directoryId },
    )
  );
  assertRetentionScope(scope);
  if (value.directoryId !== undefined && value.directoryId !== scope.directoryId)
    throw Error('Customer directory changed. Reload the customer.');
  return value;
}
/** @type {{tenantId: string, planId: string} | undefined} */
let retentionPlanTarget;
function openRetentionPlan(planId, scope) {
  if (scope !== tenantId) return;
  retentionPlanTarget = { tenantId: scope, planId };
  if ($('#modal').open) closeModal();
  if (page === 'recovery') perform(loadRetentionRecovery);
  else location.hash = 'catalog/retention';
}
function retentionRecoveryView() {
  return `<div class="page-title"><div><h1>Retention &amp; cleanup</h1><p>Keep protected versions, review cleanup and recover a deployment from a known assignment snapshot.</p></div><button id="recovery-reload">Refresh</button></div><section class="panel"><div class="retention-default"><h2>Customer default</h2><p id="recovery-customer-default" role="status">Reading the customer Intune default…</p>${currentUser.role !== 'viewer' && state.tenant.directoryId ? '<button type="button" id="recovery-customer-intune">Set Intune retention default…</button>' : ''}<p>The customer default applies to Intune apps unless a deployment profile has its own rule.</p></div><div id="recovery-content" aria-live="polite">Loading recovery records…</div></section>`;
}
function bindRetentionRecovery() {
  if (!$('#recovery-content')) return;
  $('#recovery-reload').onclick = () => perform(loadRetentionRecovery);
  if ($('#recovery-customer-intune'))
    $('#recovery-customer-intune').onclick = () => perform(customerIntuneRetentionForm);
  perform(loadRetentionRecovery);
  if (state.tenant.directoryId) {
    const scope = retentionScope();
    retentionApi(scope, `/tenants/${scope.tenantId}/intune-retention`)
      .then((data) => {
        const target = $('#recovery-customer-default');
        if (tenantId === scope.tenantId && target)
          target.textContent = data.automation.enabled
            ? `Automatic Intune retirement is on. Keep ${consoleCount(data.policy.keepVersions, 'version')} per deployment type.`
            : 'Automatic Intune retirement is off. Old Intune app objects are kept.';
      })
      .catch(() => {
        const target = $('#recovery-customer-default');
        if (tenantId === scope.tenantId && target)
          target.textContent =
            'Customer default status is unavailable. Open the customer default to review it.';
      });
  } else {
    $('#recovery-customer-default').textContent =
      'Connect a customer to review its Intune retention default.';
  }
}
function retentionProfilesMarkup(policies, editable) {
  if (!policies.length)
    return empty(
      'No deployment profiles',
      'Configure an application to review its retention policy.',
    );
  const cleanupStatus = (p) =>
    consoleLabel(
      p.localAutomation?.detail ||
        (p.automation?.enabled ? p.automation.status || 'scheduled' : 'Automation off'),
    );
  const messageCounts = new Map();
  for (const policy of policies) {
    const status = cleanupStatus(policy);
    messageCounts.set(status, (messageCounts.get(status) || 0) + 1);
  }
  const commonCleanup = [...messageCounts].find(([, count]) => count > policies.length / 2);
  const protectedVersions = policies.some((policy) => policy.protectedVersions.length);
  const size = 20;
  const rows = policies
    .map((p) => {
      const status = cleanupStatus(p);
      const name = editable
        ? `<button type="button" class="quiet-action retention-policy-name" data-retention-policy="${esc(p.recipeId)}" aria-label="Policy and preview for ${esc(p.name)} · ${esc(p.profileName)}">${esc(p.name)}</button>`
        : `<strong>${esc(p.name)}</strong>`;
      const actions = editable
        ? consoleRowMenu(
            'retention-menu-' + p.recipeId,
            p.name + ' · ' + p.profileName,
            `<button data-retention-automation="${esc(p.recipeId)}">${p.automation?.enabled ? 'Manage automatic retention' : 'Enable automatic retention'}</button><button data-recovery-plan="${esc(p.recipeId)}">Recover application</button><button data-recovery-capability="${esc(p.recipeId)}">Tested procedure</button>`,
          )
        : '';
      return `<tr><td><div>${name}<small>${esc(p.profileName)}</small></div></td><td>${p.enabled ? `Keep ${consoleCount(p.keepVersions, 'version', 'versions')} · ${consoleNumber(p.minAgeDays)} day minimum` : 'Nothing is removed'}<br><span class="muted">${p.source === 'default' ? 'Server default' : 'Set for this application'}</span> · ${p.intuneApps ? 'Intune apps + ' : ''}${p.localArtifacts ? 'Local files' : 'No local files'}${status === commonCleanup?.[0] ? '' : `<small class="${commonCleanup ? 'warning' : 'muted'}">Local cleanup · ${esc(status)}</small>`}${p.automation?.lastError ? failureMarkup(p.automation.lastError) : ''}</td>${protectedVersions ? `<td>${p.protectedVersions.map(esc).join(', ') || 'None'}</td>` : ''}${editable ? `<td class="retention-profile-actions"><div class="actions">${actions}</div></td>` : ''}</tr>`;
    })
    .join('');
  return `${commonCleanup ? `<p class="muted retention-local-default">Local cleanup${commonCleanup[1] < policies.length ? ` for ${commonCleanup[1]} of ${policies.length} profiles` : ''} · ${esc(commonCleanup[0])}</p>` : ''}<div class="table-wrap"><table class="retention-profiles"><caption class="visually-hidden">Deployment profile retention policies</caption><thead><tr><th>Application / profile</th><th>Policy</th>${protectedVersions ? '<th class="retention-protected">Protected versions</th>' : ''}${editable ? '<th class="retention-profile-actions">Actions</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>${listPager(
    {
      id: 'retention-profiles',
      page: 1,
      pages: Math.ceil(policies.length / size),
      size,
      range: listRange(1, size, policies.length, policies.length === 1 ? 'profile' : 'profiles'),
    },
  )}`;
}
function bindRetentionProfiles(content) {
  const table = content.querySelector('.retention-profiles');
  if (!table) return;
  const body = table.tBodies[0],
    size = 20,
    total = body.rows.length;
  const pages = Math.ceil(total / size);
  const previous = content.querySelector('#retention-profiles-prev');
  const next = content.querySelector('#retention-profiles-next');
  let pageNumber = 1;
  const draw = () => {
    [...body.rows].forEach((row, i) => {
      row.hidden = i < (pageNumber - 1) * size || i >= pageNumber * size;
    });
    previous.disabled = pageNumber === 1;
    next.disabled = pageNumber === pages;
    content.querySelector('#retention-profiles-range').textContent = listRange(
      pageNumber,
      size,
      total,
      total === 1 ? 'profile' : 'profiles',
    );
    content.querySelector('#retention-profiles-page').textContent =
      `Page ${pageNumber} of ${pages}`;
  };
  previous.onclick = () => {
    pageNumber--;
    draw();
    if (previous.disabled) next.focus();
  };
  next.onclick = () => {
    pageNumber++;
    draw();
    if (next.disabled) previous.focus();
  };
  // The shared sorter moves the existing rows. Reapply the page to the new order.
  table.tHead.addEventListener('click', (event) => {
    if (!event.target.closest('.table-sort')) return;
    pageNumber = 1;
    draw();
  });
  draw();
}
async function loadRetentionRecovery() {
  const scope = retentionScope(),
    content = $('#recovery-content');
  let data;
  try {
    data = await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery`>>} */ (
      retentionApi(scope, `/tenants/${scope.tenantId}/retention-recovery`)
    );
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (scope.tenantId === tenantId && content === $('#recovery-content') && content)
      content.innerHTML =
        '<p role="alert" class="error-text">Unable to load recovery records. ' +
        esc(error.message) +
        ' Use Refresh to try again.</p>';
    throw error;
  }
  if (tenantId !== scope.tenantId || !content || content !== $('#recovery-content')) return;
  const editable = currentUser.role !== 'viewer';
  const d = data.defaults || {};
  const planId = retentionPlanTarget?.tenantId === scope.tenantId && retentionPlanTarget.planId;
  content.innerHTML = `<p class="muted">${d.enabled ? `Server default: keep the newest ${consoleCount(d.keepVersions, 'version')} after ${consoleCount(d.minAgeDays, 'day')}${d.intuneApps ? ', including older unassigned Intune apps once a cleanup is reviewed' : '. Older Intune apps are kept until an application includes them'}.` : 'No retention default is set, so every version is kept until someone cleans it up.'} Applications below follow this default unless they have their own policy.</p><h3 id="recovery-jobs" tabindex="-1">Cleanup & recovery jobs</h3>${data.jobs.length ? `<div class="table-wrap"><table><thead><tr><th>Created</th><th>Operation</th><th>Status</th><th>Actions</th></tr></thead><tbody>${data.jobs.map((j) => `<tr id="retention-job-${esc(j.id)}"${j.id === planId ? ' class="retention-plan-highlight" tabindex="-1"' : ''}><td data-sort-value="${Date.parse(j.createdAt) || 0}">${date(j.createdAt)}</td><td>${esc(j.kind === 'cleanup' ? 'Version cleanup' : consoleLabel(j.mode))}<br><span class="mono">${esc(j.id)}</span></td><td>${esc(consoleLabel(j.status))}${j.error ? failureMarkup(j.error) : ''}</td><td><div class="actions"><button type="button" class="quiet-action" data-recovery-detail="${esc(j.id)}">Details</button>${editable && !['completed', 'cancelled', 'different-directory'].includes(j.status) ? consoleRowMenu('recovery-job-menu-' + j.id, j.kind === 'cleanup' ? 'version cleanup' : consoleLabel(j.mode), `${j.status === 'awaiting-endpoint-evidence' ? `<button data-recovery-evidence="${esc(j.id)}">Confirm endpoint result</button>` : `<button data-recovery-resume="${esc(j.id)}">Run / resume</button>`}<button data-recovery-cancel="${esc(j.id)}">Cancel remaining steps</button>`) : ''}</div></td></tr>`).join('')}</tbody></table></div>` : '<p>No approved cleanup or recovery jobs.</p>'}<h3>Deployment profiles</h3>${retentionProfilesMarkup(data.policies, editable)}<h3>Recovery limits</h3>${data.limitations.map((x) => `<p class="muted">${esc(x)}</p>`).join('')}`;
  finishWorkspace();
  bindAppRowMenus(content);
  bindRetentionProfiles(content);
  if (planId) {
    retentionPlanTarget = undefined;
    const target = document.getElementById('retention-job-' + planId) || $('#recovery-jobs');
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
  }
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-retention-policy]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(() =>
          retentionPolicyForm(
            data.policies.find((p) => p.recipeId === b.dataset.retentionPolicy),
            scope,
          ),
        )),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-retention-automation]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(() =>
          retentionAutomationForm(
            data.policies.find((p) => p.recipeId === b.dataset.retentionAutomation),
            scope,
          ),
        )),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-recovery-plan]')
  ).forEach(
    (b) => (b.onclick = () => perform(() => recoveryWizard(b.dataset.recoveryPlan, data, scope))),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-recovery-capability]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(() => recoveryCapabilityForm(b.dataset.recoveryCapability, data, scope))),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-recovery-detail]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        modal(
          `<h2>Lifecycle job</h2><pre>${esc(
            JSON.stringify(
              data.jobs.find((j) => j.id === b.dataset.recoveryDetail),
              null,
              2,
            ),
          )}</pre>`,
        )),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-recovery-resume]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(async () => {
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery/jobs/${string}/resume`>>} */ (
            retentionApi(
              scope,
              `/tenants/${scope.tenantId}/retention-recovery/jobs/${b.dataset.recoveryResume}/resume`,
              'POST',
              {},
            )
          );
          await loadRetentionRecovery();
        })),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-recovery-cancel]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(async () => {
          modal(
            '<h2>Cancel remaining steps?</h2><p>Completed changes and paused automation remain. Review them in job details before resuming normal operations.</p><button id="confirm-recovery-cancel">Cancel remaining steps</button>',
          );
          $('#confirm-recovery-cancel').onclick = () =>
            perform(async () => {
              const ownsDialog = modalCheckpoint();
              await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery/jobs/${string}/cancel`>>} */ (
                retentionApi(
                  scope,
                  `/tenants/${scope.tenantId}/retention-recovery/jobs/${b.dataset.recoveryCancel}/cancel`,
                  'POST',
                  {},
                )
              );
              if (ownsDialog()) closeModal();
              else toast('Recovery cancelled.', false, scope.tenantId);
              await loadRetentionRecovery();
            });
        })),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-recovery-evidence]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        recoveryEvidenceForm(
          data.jobs.find((j) => j.id === b.dataset.recoveryEvidence),
          scope,
        )),
  );
}
async function retentionPolicyForm(p, scope) {
  const versions = [
    ...new Set(
      [
        ...(p.protectedVersions || []),
        ...(state.build || [])
          .filter((b) => b.recipeId === p.recipeId)
          .map((b) => b.release?.version),
        ...(state.publication || [])
          .filter((pub) => pub.recipeId === p.recipeId)
          .map((pub) => pub.version),
      ].filter(Boolean),
    ),
  ];
  const server = /** @type {{keepVersions?: number, maxAgeDays?: number}} */ (
    state.storageStatus?.policy
  );
  const inherit =
    'Follow server policy' +
    (server ? ` (Keep ${server.keepVersions} · ${server.maxAgeDays} days)` : '');
  modal(
    `<div class="storage-dialog"><h2>Cleanup rule · ${esc(p.name)}</h2>${p.profileName && p.profileName !== 'Default' ? `<p>${esc(p.profileName)}</p>` : ''}
    ${retentionRuleChoice('retention-follow-server', inherit)}
    <p>Saving an own rule replaces hourly server cleanup for this application. Review and enable its automatic cleanup after saving.</p>
    <form id="profile-retention-form"><label class="check-row"><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''}>Allow cleanup under this rule</label>
    <div class="field-grid">${retentionNumberField('keepVersions', 'Versions to keep', p.keepVersions, 1, 50)}${retentionNumberField('minAgeDays', 'Minimum age', p.minAgeDays, 0, 3650, 'days')}</div>
    <label class="check-row"><input type="checkbox" name="localArtifacts" ${p.localArtifacts ? 'checked' : ''}>Include local package files</label><label class="check-row"><input type="checkbox" name="intuneApps" ${p.intuneApps ? 'checked' : ''}>Include unassigned Intune apps</label>
    <fieldset><legend>Protected versions</legend>${versions.length ? `<div class="retention-version-chips">${versions.map((v) => `<label><input type="checkbox" name="protectedVersions" value="${esc(v)}" ${p.protectedVersions.includes(v) ? 'checked' : ''}>${esc(v)}</label>`).join('')}</div>` : '<p class="muted">Build a version to protect it here.</p>'}</fieldset>
    <p id="retention-status" role="status"></p><div id="retention-error" role="alert" class="error-text"></div>
    <button type="button" class="link-button" id="retention-preview">Preview saved policy</button>
    <div class="dialog-footer"><button type="button" id="retention-dialog-cancel">Cancel</button><button type="submit" id="retention-save" class="primary">Save &amp; review automation</button></div></form></div>`,
  );
  bindRetentionCancel();
  $('#retention-own-rule')?.focus?.();
  const form = $('#profile-retention-form'),
    save = $('#retention-save'),
    preview = $('#retention-preview'),
    status = $('#retention-status'),
    errorNode = $('#retention-error');
  let busy = false;
  $('#retention-follow-server').onclick = () => {
    if (busy) return;
    if (p.source === 'default') return closeModal();
    return perform(() => followServerPolicyForm({ id: p.recipeId, name: p.name }, scope));
  };
  preview.onclick = () => {
    if (!busy) return perform(() => retentionPreviewForm(p.recipeId, scope));
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    form.inert = true;
    save.disabled = true;
    preview.disabled = true;
    save.textContent = 'Saving…';
    status.textContent = 'Saving cleanup rule…';
    errorNode.textContent = '';
    try {
      const fields = form.elements,
        saved =
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/retention`>>} */ (
            retentionApi(
              scope,
              `/tenants/${scope.tenantId}/recipes/${p.recipeId}/retention`,
              'PUT',
              {
                revision: p.revision,
                enabled: fields.enabled.checked,
                keepVersions: Number(fields.keepVersions.value),
                minAgeDays: Number(fields.minAgeDays.value),
                localArtifacts: fields.localArtifacts.checked,
                intuneApps: fields.intuneApps.checked,
                protectedVersions: [
                  .../** @type {NodeListOf<HTMLInputElement>} */ (
                    form.querySelectorAll('[name="protectedVersions"]:checked')
                  ),
                ].map((input) => input.value),
              },
            )
          );
      if (!form.isConnected || !$('#modal').open) return;
      if (saved.enabled) {
        toast('Cleanup rule saved. Review it to enable automatic cleanup.');
        await retentionAutomationForm(
          { ...saved, name: p.name, profileName: p.profileName, automation: { enabled: false } },
          scope,
          { saved: true },
        );
      } else {
        closeModal();
        toast('Cleanup rule saved. Automatic cleanup is off for this application.');
      }
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);
      if (form.isConnected) {
        errorNode.textContent = error.message;
        status.textContent = 'Review the error and try saving again.';
      }
    } finally {
      busy = false;
      if (form.isConnected) {
        form.inert = false;
        save.disabled = false;
        preview.disabled = false;
        save.textContent = 'Save & review automation';
      }
    }
  };
}

async function retentionPreviewPlan(recipeId, scope, { automatic = false, saved = false }, retry) {
  assertRetentionScope(scope);
  modal(
    `<h2>${saved ? 'Policy saved · review cleanup' : 'Preparing retention preview'}</h2><p id="retention-preview-status" role="status">${saved ? 'Your policy is saved. Automatic cleanup remains off. ' : ''}Checking saved policy, package files and live Intune protections. ${automatic ? 'Next: review the results, check the authorization box and choose Enable automatic cleanup. ' : ''}No files or apps are being deleted.</p><p id="retention-preview-error" role="alert" class="error-text"></p><div class="dialog-footer"><button type="button" id="retention-preview-cancel">Close</button><button type="button" id="retention-preview-retry" hidden>Try preview again</button></div>`,
  );
  const status = $('#retention-preview-status'),
    errorNode = $('#retention-preview-error'),
    again = $('#retention-preview-retry');
  $('#retention-preview-cancel').onclick = closeModal;
  const current = () => status.isConnected && $('#modal').open;
  again.onclick = () => perform(retry);
  try {
    const plan =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/retention/preview`>>} */ (
        retentionApi(
          scope,
          `/tenants/${scope.tenantId}/recipes/${recipeId}/retention/preview`,
          'POST',
          automatic ? { automatic: true } : {},
        )
      );
    return current() ? plan : null;
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (current()) {
      status.textContent = saved
        ? 'Your policy was saved. Automatic cleanup remains off; its review could not be loaded.'
        : 'The preview could not be loaded. No cleanup was approved.';
      errorNode.textContent = error.message;
      again.hidden = false;
    }
    return null;
  }
}

async function retentionPreviewForm(recipeId, scope) {
  const p = await retentionPreviewPlan(recipeId, scope, {}, () =>
    retentionPreviewForm(recipeId, scope),
  );
  if (!p) return;
  const eligible = p.entries.filter((e) => e.eligible);
  modal(
    `<div class="storage-dialog"><h2>Review cleanup</h2><p>${consoleCount(eligible.length, 'eligible item')}. Intune deletion removes app records. Local deletion preserves history. The worker rechecks protections before each deletion.</p>${retentionVersionReview(p.entries)}<form id="retention-manual-cleanup">${eligible.length ? '<label class="check-row"><input type="checkbox" name="confirm" required>Approve permanent deletion of the eligible items</label>' : '<p class="muted">No items can be deleted under the current rule.</p>'}<p id="cleanup-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="retention-dialog-cancel">Cancel</button><button type="submit" id="cleanup-approve" class="danger" disabled>Approve ${consoleCount(eligible.length, 'deletion')}</button></div></form></div>`,
    { wide: true },
  );
  bindRetentionCancel();
  if (!eligible.length) return;
  const form = /** @type {BrowserForm} */ ($('#retention-manual-cleanup')),
    button = $('#cleanup-approve');
  form.confirm.onchange = () => {
    button.disabled = !form.confirm.checked;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (button.disabled || !form.confirm.checked) return;
    button.disabled = true;
    try {
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery/cleanup`>>} */ (
        retentionApi(scope, `/tenants/${scope.tenantId}/retention-recovery/cleanup`, 'POST', {
          recipeId,
          revision: p.revision,
          confirm: form.confirm.checked,
        })
      );
      if (form.isConnected && $('#modal').open) closeModal();
      await refreshMountedRetention();
      toast(
        'Cleanup approved. The worker will execute and recheck each target.',
        false,
        scope.tenantId,
      );
    } catch (caughtError) {
      if (form.isConnected) {
        $('#cleanup-error').textContent = /** @type {Error} */ (caughtError).message;
        button.disabled = !form.confirm.checked;
      }
    }
  };
}

async function recoveryWizard(recipeId, data, scope) {
  const snapshots = data.snapshots.filter((s) => s.recipeId === recipeId),
    pubs = state.publication.filter((p) => p.recipeId === recipeId && !p.deletedAt);
  modal(
    `<h2>Recover application</h2><p>Choose the change, review the exact plan, then approve it. Recovery does not establish that endpoints have installed a version.</p><form id="snapshot-form"><label>Published app to snapshot<select name="appId">${pubs.map((p) => `<option value="${esc(p.appId)}">${esc(p.version)} · ${esc(p.appId)}</option>`).join('')}</select></label><button ${pubs.length ? '' : 'disabled'}>Capture current assignments</button></form><form id="recovery-wizard"><label>Recovery action<select name="mode"><option value="pause">Pause future rings and automatic publishing</option><option value="restore">Restore a known assignment snapshot</option><option value="repair">Schedule a tested manual endpoint repair</option></select></label><label>Assignment snapshot<select name="snapshotId"><option value="">Choose when restoring assignments</option>${snapshots.map((s) => `<option value="${esc(s.id)}">${esc(s.version)} · ${date(s.createdAt)} · ${consoleCount(s.assignments.length, 'assignment')}</option>`).join('')}</select></label><label><input type="checkbox" name="pause" checked>Pause future rings before recovery</label><p id="recovery-wizard-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="recovery-wizard-cancel">Cancel</button><button type="submit" class="primary">Preview recovery</button></div></form>`,
  );
  $('#recovery-wizard-cancel').onclick = dismissModal;
  $('#snapshot-form').onsubmit = async (e) => {
    e.preventDefault();
    const ownsDialog = modalCheckpoint();
    try {
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/recovery-snapshots`>>} */ (
        retentionApi(
          scope,
          `/tenants/${scope.tenantId}/recipes/${recipeId}/recovery-snapshots`,
          'POST',
          { appId: /** @type {BrowserForm} */ (e.target).appId.value },
        )
      );
      if (!ownsDialog()) {
        toast('Snapshot saved.', false, scope.tenantId);
        return;
      }
      const updated =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery`>>} */ (
          retentionApi(scope, `/tenants/${scope.tenantId}/retention-recovery`)
        );
      if (ownsDialog()) await recoveryWizard(recipeId, updated, scope);
      else toast('Snapshot saved.', false, scope.tenantId);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (ownsDialog()) $('#recovery-wizard-error').textContent = error.message;
      else toast(error.message, true, scope.tenantId);
    }
  };
  $('#recovery-wizard').onsubmit = async (e) => {
    e.preventDefault();
    const f = /** @type {BrowserForm} */ (e.target),
      request = {
        recipeId,
        mode: f.mode.value,
        pauseFutureRings: f.pause.checked,
        ...(f.mode.value === 'restore' ? { snapshotId: f.snapshotId.value } : {}),
      };
    try {
      const opening = modalCheckpoint(true);
      const plan =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery/preview`>>} */ (
          retentionApi(
            scope,
            `/tenants/${scope.tenantId}/retention-recovery/preview`,
            'POST',
            request,
          )
        );
      if (!opening()) return;
      modal(
        `<h2>Review recovery plan</h2><p>${esc(consoleLabel(plan.execution))}</p><p>${consoleCount(plan.rollouts.length, 'active or paused rollout')} in this profile.</p>${plan.reasons.map((r) => `<p class="error-text">${esc(r)}</p>`).join('')}${plan.snapshot ? `<h3>Current assignments → snapshot</h3><pre>${esc(JSON.stringify({ current: plan.current, restore: plan.snapshot.assignments }, null, 2))}</pre>` : ''}${plan.capability ? `<h3>Tested procedure</h3><p>${esc(plan.capability.procedure || plan.capability.reason)}</p><p>Data effects: ${esc(consoleLabel(plan.capability.dataEffects || 'Unknown'))}</p><p>Uninstall/reinstall: ${plan.capability.uninstallReinstall ? 'Yes' : 'No'}</p>` : ''}<p id="recovery-approval-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="recovery-approval-cancel">Cancel</button><button type="button" id="recovery-approve" class="primary" ${plan.reasons.length ? 'disabled' : ''}>Approve recovery</button></div>`,
      );
      $('#recovery-approval-cancel').onclick = dismissModal;
      $('#recovery-approve').onclick = async (e) => {
        /** @type {HTMLButtonElement} */ (e.target).disabled = true;
        try {
          const ownsDialog = modalCheckpoint();
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery/recover`>>} */ (
            retentionApi(scope, `/tenants/${scope.tenantId}/retention-recovery/recover`, 'POST', {
              ...request,
              revision: plan.revision,
              confirm: true,
            })
          );
          if (ownsDialog()) closeModal();
          else toast('Recovery submitted.', false, scope.tenantId);
          await refreshMountedRetention();
        } catch (caughtError) {
          const error = /** @type {BrowserServiceError} */ (caughtError);

          reportRefusal(
            /** @type {HTMLElement} */ (e.target),
            '#recovery-approval-error',
            error.message,
            scope.tenantId,
          );
          /** @type {HTMLButtonElement} */ (e.target).disabled = false;
        }
      };
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (f.isConnected) $('#recovery-wizard-error').textContent = error.message;
    }
  };
}
function recoveryCapabilityForm(recipeId, data, scope) {
  const c = data.capabilities.find((c) => c.recipeId === recipeId) || {};
  modal(
    `<h2>Application recovery capability</h2><p>Repair scheduling requires passing endpoint repair evidence for the exact build. The procedure is executed by an operator on an endpoint. Downgrade is unavailable until dedicated downgrade evidence and execution support exist.</p><form id="capability-form"><label><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}>Enable this tested repair procedure</label><label>Build ID<input name="buildId" required value="${esc(c.buildId || '')}"></label><label>Passing endpoint repair evidence ID<input name="evidenceId" required value="${esc(c.evidenceId || '')}"></label><label>Expected exact version<input name="expectedVersion" required value="${esc(c.expectedVersion || '')}"></label><label>Tested endpoint procedure<textarea name="procedure" minlength="20" required>${esc(c.procedure || '')}</textarea></label><label>Application data effects and recovery precautions<textarea name="dataEffects" minlength="10" required>${esc(c.dataEffects || '')}</textarea></label><label><input type="checkbox" name="uninstallReinstall" ${c.uninstallReinstall ? 'checked' : ''}>Procedure uninstalls and reinstalls the application</label><label><input type="checkbox" name="exactVersionVerification" ${c.exactVersionVerification ? 'checked' : ''} required>Procedure verifies the exact installed version independently of greater-or-equal detection</label><p id="capability-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="capability-cancel">Cancel</button><button type="submit" class="primary">Save tested procedure</button></div></form>`,
    { wide: true },
  );
  $('#capability-cancel').onclick = dismissModal;
  $('#capability-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = /** @type {BrowserForm} */ (e.target);
    try {
      const ownsDialog = modalCheckpoint();
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/recovery-capability`>>} */ (
        retentionApi(
          scope,
          `/tenants/${scope.tenantId}/recipes/${recipeId}/recovery-capability`,
          'PUT',
          {
            mode: 'repair',
            enabled: f.enabled.checked,
            buildId: f.buildId.value.trim(),
            evidenceId: f.evidenceId.value.trim(),
            expectedVersion: f.expectedVersion.value.trim(),
            procedure: f.procedure.value.trim(),
            dataEffects: f.dataEffects.value.trim(),
            uninstallReinstall: f.uninstallReinstall.checked,
            exactVersionVerification: f.exactVersionVerification.checked,
          },
        )
      );
      if (ownsDialog()) closeModal();
      else toast('Recovery procedure saved.', false, scope.tenantId);
      await refreshMountedRetention();
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(f, '#capability-error', error.message, scope.tenantId);
    }
  };
}
function recoveryEvidenceForm(job, scope) {
  modal(
    `<h2>Confirm endpoint repair</h2><p>Execute this procedure on the intended endpoint, then attach new endpoint repair evidence to the build through Readiness & evidence.</p><pre>${esc(job.plan.capability.procedure)}</pre><p>Data effects: ${esc(consoleLabel(job.plan.capability.dataEffects))}</p><form id="recovery-result"><label>New passing endpoint evidence ID<input name="evidenceId" required></label><label>Endpoint identity<input name="endpoint" minlength="3" required></label><label>Observed exact installed version<input name="observedVersion" required></label><p id="recovery-result-error" class="error-text" role="alert"></p><button class="primary">Confirm verified repair result</button></form>`,
  );
  $('#recovery-result').onsubmit = async (e) => {
    e.preventDefault();
    const f = /** @type {BrowserForm} */ (e.target);
    try {
      const ownsDialog = modalCheckpoint();
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery/jobs/${string}/evidence`>>} */ (
        retentionApi(
          scope,
          `/tenants/${scope.tenantId}/retention-recovery/jobs/${job.id}/evidence`,
          'POST',
          {
            confirm: true,
            evidenceId: f.evidenceId.value.trim(),
            endpoint: f.endpoint.value.trim(),
            observedVersion: f.observedVersion.value.trim(),
          },
        )
      );
      if (ownsDialog()) closeModal();
      else toast('Evidence saved.', false, scope.tenantId);
      await refreshMountedRetention();
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(f, '#recovery-result-error', error.message, scope.tenantId);
    }
  };
}

function retentionVersionReview(entries) {
  const groups = [
    ['local', 'Local package folders'],
    ['intune', 'Intune apps'],
  ];
  return `<div class="table-wrap"><table class="storage-review-table"><thead><tr><th>Version</th><th>ID</th><th>Current decision</th></tr></thead>${
    groups
      .map(([kind, label]) => {
        const rows = entries.filter((e) => e.kind === kind).sort(retentionVersionOrder);
        return rows.length
          ? `<tbody><tr><th colspan="3" scope="rowgroup">${label}</th></tr>${rows.map((entry) => `<tr><td>${esc(entry.version)}${kind === 'intune' ? (entry.updatesOnly ? ' · Update' : ' · Install') : ''}</td><td>${retentionDialogId(entry.id)}</td><td>${entry.eligible ? 'Eligible' : [...new Set(entry.reasons.map(retentionReasonLabel))].map(esc).join(' · ')}</td></tr>`).join('')}</tbody>`
          : '';
      })
      .join('') || '<tbody><tr><td colspan="3">No managed versions to check.</td></tr></tbody>'
  }</table></div>`;
}
function retentionDialogId(value) {
  return `<code class="retention-dialog-id" title="${esc(value)}">${esc(value)}</code>`;
}
async function refreshMountedRetention() {
  if ($('#recovery-content')) await loadRetentionRecovery();
}
async function retentionAutomationForm(policy, scope, { saved = false } = {}) {
  if (!policy.enabled || policy.source === 'default') return retentionPolicyForm(policy, scope);
  const plan = await retentionPreviewPlan(policy.recipeId, scope, { automatic: true, saved }, () =>
    retentionAutomationForm(policy, scope, { saved }),
  );
  if (!plan) return;
  const a = policy.automation || {},
    eligible = plan.entries.filter((e) => e.eligible),
    profile =
      policy.profileName && policy.profileName !== 'Default' ? ' · ' + policy.profileName : '',
    canEnable = plan.policy.enabled && plan.policy.source !== 'default';
  modal(
    `<div class="storage-dialog"><h2>Automatic cleanup · ${esc(policy.name + profile)}</h2><p>Keep ${consoleCount(plan.policy.keepVersions, 'version')}, including the latest. Minimum age ${consoleCount(plan.policy.minAgeDays, 'day')}. The first check runs after one full interval.</p><p>${consoleCount(eligible.length, 'currently eligible item')}. Enabling cleanup applies this rule to future eligible versions. References and protections are checked before deletion.</p>
    <form id="automatic-retention-form"><div class="field-grid">${retentionNumberField('intervalHours', 'Check every', a.intervalHours || 24, 1, 168, 'hours')}${retentionNumberField('maxDeletionsPerRun', 'Maximum deletions per check', a.maxDeletionsPerRun || 20, 1, 100)}</div>
    ${retentionVersionReview(plan.entries)}${a.enabled || canEnable ? `<label class="check-row"><input name="confirm" type="checkbox" required>${a.enabled ? 'Turn off scheduled cleanup for this rule' : 'Authorize automatic deletion under this rule, including future eligible versions'}</label>` : '<p class="muted">Save an enabled own rule to turn on automatic cleanup.</p>'}
    <p id="automatic-retention-error" class="error-text" role="alert"></p>${retentionDialogFooter(a.enabled ? 'Turn off' : 'Enable automatic cleanup', { cancel: a.enabled ? 'Cancel' : 'Leave off', danger: !!a.enabled, disabled: true })}</form></div>`,
    { wide: true },
  );
  bindRetentionCancel();
  const form = /** @type {BrowserForm} */ ($('#automatic-retention-form')),
    button = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
  if (!a.enabled && !canEnable) return;
  form.confirm.onchange = () => {
    button.disabled = !form.confirm.checked;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (button.disabled || !form.confirm.checked) return;
    button.disabled = true;
    try {
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/retention/automation`>>} */ (
        retentionApi(
          scope,
          `/tenants/${scope.tenantId}/recipes/${policy.recipeId}/retention/automation`,
          a.enabled ? 'DELETE' : 'POST',
          a.enabled
            ? {}
            : {
                revision: plan.revision,
                intervalHours: Number(form.intervalHours.value),
                maxDeletionsPerRun: Number(form.maxDeletionsPerRun.value),
                confirm: form.confirm.checked,
              },
        )
      );
      if (form.isConnected && $('#modal').open) closeModal();
      await refreshMountedRetention();
      toast(
        a.enabled
          ? 'Automatic cleanup turned off.'
          : 'Automatic cleanup enabled for the reviewed rule.',
        false,
        scope.tenantId,
      );
    } catch (caughtError) {
      if (form.isConnected) {
        $('#automatic-retention-error').textContent = /** @type {Error} */ (caughtError).message;
        button.disabled = !form.confirm.checked;
      }
    }
  };
}
