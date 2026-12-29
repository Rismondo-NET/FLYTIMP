// Provider failure codes are precise but unreadable. This turns each one into the words an
// administrator would otherwise have to look up, on the screen where the setting lives.
const authFailureLabels = {
  ACCESS_RULE_MISSING: 'no access rule matched the identity it returned',
  ACCOUNT_DISABLED: 'the console account for that identity is disabled',
  GROUP_CLAIM_INCOMPLETE: 'the group claim was too large to be sent in full',
  NONCE_MISMATCH: 'the sign-in did not correlate with the request that started it',
  AUDIENCE_MISMATCH: 'the assertion audience did not match the service provider entity ID',
  ISSUER_MISMATCH: 'the issuer did not match the configured IdP entity ID',
  CALLBACK_MISMATCH: 'the reply URL did not match the callback address',
  CERTIFICATE_INVALID: 'the signing certificate was not trusted',
  SIGNATURE_INVALID: 'the assertion signature did not verify',
  RESPONSE_EXPIRED: 'the response arrived outside its validity window',
  CLIENT_CREDENTIAL_REJECTED: 'the identity provider rejected the client credential',
  PROVIDER_CHANGED: 'the provider configuration changed during sign-in',
};
const authFailureText = (code) => authFailureLabels[code] || code;
/** @type {BrowserAuthSettings} */
let authSettings = { policy: {}, providers: [] };
/** @type {Promise<boolean>} The read that was started last. */
let authSettingsRead,
  authSettingsUnread = false;
const authType = { oidc: 'OpenID Connect', saml: 'SAML 2.0', ldap: 'LDAPS' };
const authSettingsNotice = () =>
  authSettingsUnread
    ? `<div class="notice"><p class="error-text" role="alert">The sign-in settings could not be read.</p>${button('Load again', 'auth-reload')}</div>`
    : '';
const authPolicySummary = () =>
  `${authSettings.policy.mode === 'single' ? 'One provider' : 'Multiple methods'} · applies to this installation`;
function authenticationProviders() {
  if (authSettingsUnread) return '';
  const providers = authSettings.providers.filter((x) => x.tenantId === tenantId);
  return providers.length
    ? `<div class="table-wrap"><table><thead><tr><th>Provider</th><th>Status</th><th>Access</th><th>Actions</th></tr></thead><tbody>${providers.map((x) => `<tr><td><strong>${esc(x.name)}</strong><small>${authType[x.type]}</small></td><td>${badge(x.enabled ? 'enabled' : 'disabled')}<small>${x.verifiedAt ? 'Tested ' + date(x.verifiedAt) : 'Test sign-in required'}${x.lastFailure ? '<br>Last sign-in failed: ' + esc(authFailureText(x.lastFailure.code)) : ''}</small></td><td>${x.accessTenantIds.includes('*') ? 'All customers' : x.accessTenantIds.map(customerName).map(esc).join(', ')}<small>${x.defaultRole === 'none' ? 'Access rules only' : 'Default role: ' + esc(x.defaultRole)}</small></td><td><div class="actions">${button('Configure', 'auth-edit', x.id)}${button('Test sign-in', 'auth-test', x.id)}${x.enabled ? button('Disable', 'auth-disable', x.id) : x.verifiedAt ? button('Enable', 'auth-enable', x.id) : ''}${x.type === 'ldap' ? button('Check server', 'auth-check', x.id) : ''}${x.type === 'saml' ? `<a class="small" href="/api/auth/providers/${esc(x.id)}/metadata" download="flytimp-saml.xml">SP metadata</a>` : ''}${!x.enabled ? button('Remove', 'auth-remove', x.id) : ''}</div></td></tr>`).join('')}</tbody></table></div>`
    : empty(
        'No providers configured for this customer',
        'Add and test an identity provider to make it available on the login page.',
      );
}
function authPolicyProviders() {
  return (
    '<option value="local">Local accounts</option>' +
    authSettings.providers
      .filter((x) => x.enabled)
      .map(
        (x) =>
          `<option value="${esc(x.id)}" ${authSettings.policy.providerId === x.id ? 'selected' : ''}>${esc(x.name)} · ${esc(customerName(x.tenantId))}</option>`,
      )
      .join('')
  );
}
function authenticationSettings() {
  if (currentUser.role !== 'admin') return '';
  const p = authSettings.policy;
  return `<section class="panel authentication-panel"><div class="panel-title"><div><h2>Authentication</h2><p class="muted">Identity providers owned by ${esc(state.tenant.name)}. Access rules determine which customers their users can manage.</p></div>${button('Add sign-in with work accounts', 'auth-add', '', 'primary')}</div>
  <div id="auth-settings-notice">${authSettingsNotice()}</div><div id="auth-provider-list">${authenticationProviders()}</div>
  <details class="auth-policy"><summary>Console login policy <span id="auth-policy-summary" class="muted">${authPolicySummary()}</span></summary>
  <form id="auth-policy-form" data-revision="${Number(p.revision || 0)}"><div class="field-grid"><label class="full-width">Console HTTPS address<input name="publicUrl" type="url" placeholder="https://packages.example.com:8443" value="${esc(p.publicUrl)}"><small>The address staff use in their browser. Callback URLs use this exact address.</small></label>
  <label>Login methods<select name="mode"><option value="multiple" ${p.mode === 'multiple' ? 'selected' : ''}>Multiple methods</option><option value="single" ${p.mode === 'single' ? 'selected' : ''}>One provider only</option></select></label>
  <label>Only provider<select name="providerId" required>${authPolicyProviders()}</select></label>
  <label><input name="localEnabled" type="checkbox" ${p.localEnabled ? 'checked' : ''}>Allow local accounts with multiple methods</label>
  <label>Maximum session (minutes)<input type="number" name="absoluteMinutes" min="15" max="1440" value="${p.absoluteMinutes}"></label><label>Idle timeout (minutes)<input type="number" name="idleMinutes" min="5" max="480" value="${p.idleMinutes}"></label></div>
  <p class="muted">One-provider mode hides and blocks other login methods. Before removing local sign-in, test an external identity with Administrator access. Recovery then requires an administrator on the server to run the recovery tool.</p><button class="primary">Save login policy</button></form></details></section>`;
}
// Dialogs open in the browser's top layer, so a toast raised while one is open is painted
// underneath it. Errors that belong to a dialog's own form are shown inside that dialog.
// The error stands beside its field if that is visible, otherwise in the footer, which always is.
/** @param {string} message @param {HTMLElement} [field]
 * @returns {HTMLElement | null} The control that takes the focus, if the open dialog can show errors. */
function authFormError(message, field) {
  const el = $('#auth-form-error'),
    visible = field?.checkVisibility();
  if (!el) return null;
  if (visible) field.after(el);
  else $('#modal .dialog-footer').prepend(el);
  el.textContent = message || '';
  el.hidden = !message;
  return visible ? field : $('#modal .dialog-footer [type=submit]');
}
// An answer can arrive when its dialog was closed or replaced by another one.
const authDialogOpen = (form) => form.isConnected && $('#modal').open;
const checkStepLabels = {
  tls: 'TLS connection',
  bind: 'Search account',
  base: 'Search base',
  filter: 'User filter',
};
async function runDirectoryCheck(id) {
  const target = $('#auth-check-result');
  if (!target) return;
  target.innerHTML = '<p class="muted">Contacting the directory…</p>';
  try {
    const result =
      await /** @type {Promise<BrowserApiResult<`/auth/providers/${string}/directory-check`>>} */ (
        api('/auth/providers/' + id + '/directory-check', 'POST', {})
      );
    target.innerHTML = `<p>${result.ok ? 'Every directory check passed. Test a directory sign-in to verify a user and the console access it receives.' : 'The directory check stopped at the step marked failed. Correct that setting and check again.'}</p>
    <ul class="auth-check-steps">${result.steps.map((step) => `<li class="${step.ok ? 'passed' : 'failed'}"><strong>${esc(checkStepLabels[step.name] || step.name)}</strong>${badge(step.ok ? 'passed' : 'failed')}<small>${esc(step.detail)}</small></li>`).join('')}</ul>`;
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    target.innerHTML = `<p class="error-text">${esc(error.message)}</p>`;
  }
}
const ldapFields =
  'bindDn baseDn userFilter idAttribute nameAttribute groupAttribute caCertificate'.split(' ');
// Everything a Microsoft Entra registration needs besides directory, application and secret.
const entraSettings = {
  clientAuth: 'client_secret_post',
  scopes: 'openid profile email',
  nameClaim: 'name',
  groupsClaim: 'groups',
};
const entraIssuer = (directory) => `https://login.microsoftonline.com/${directory}/v2.0`;
const entraDirectory = (issuer) =>
  /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/i.exec(issuer || '')?.[1] || '';
// The redirect address carries the provider's ID. Reopening a cancelled form shows the same address,
// because it may already be registered. Only an ID that may be stored is not used again.
/** @type {Record<string, string>} By customer. */
const newProviderIds = {};
function authProviderForm(id) {
  const old = authSettings.providers.find((p) => p.id === id),
    p = old || {
      type: 'oidc',
      name: '',
      accessTenantIds: [tenantId],
      defaultRole: 'none',
      rules: [],
    };
  // The provider must be registered at the identity provider before that provider will
  // issue the signing certificate this form requires, so the callback URL is settled here
  // rather than after the first save.
  const providerId = id || (newProviderIds[tenantId] ||= crypto.randomUUID());
  let rules = structuredClone(p.rules),
    type = p.type;
  const oid = p.oidc || {},
    saml = p.saml || {},
    ldap = p.ldap || {},
    samlId = crypto.randomUUID();
  // Microsoft Entra asks for three values and derives the rest. The same form shows every setting
  // for another provider, and keeps showing what it asked for once someone has seen it.
  const directoryPattern = `${customerUuidPattern}|[A-Za-z0-9.\\-]+\\.[A-Za-z0-9\\-]+`,
    matches = (pattern, value) => new RegExp(`^(?:${pattern})$`).test(value || '');
  let policy = authSettings.policy,
    entra =
      !id ||
      (matches(directoryPattern, entraDirectory(oid.issuer)) &&
        matches(customerUuidPattern, oid.clientId) &&
        Object.entries(entraSettings).every(([key, value]) => oid[key] === value)),
    detailed = !!id;
  // A rule can only name a value the provider really sends, so everything a test returned is
  // listed in the dialog and each value carries a button that writes the rule for it.
  const ruleButton = (kind, value) =>
    `<button type="button" class="small" data-add-rule="${esc(kind)}" data-rule-value="${esc(value)}">Add rule</button>`;
  const missingGroupsHint = () =>
    p.type === 'saml'
      ? 'Microsoft Entra sends a group value only when <em>Single sign-on → Attributes &amp; Claims</em> contains a group claim <strong>and</strong> the group is assigned to this application under <em>Users and groups</em>.'
      : p.type === 'oidc'
        ? 'Microsoft Entra sends a group or role value only when the app registration token configuration adds that claim.'
        : 'The directory returned nothing for the configured groups attribute. Check the attribute name above, and that the account is a direct member of the group.';
  // Every provider names its group or role claim differently. A name a test returned that looks like one
  // can be chosen as the groups attribute directly, instead of being copied into the field by hand.
  const groupsField = { saml: 'samlGroupsClaim', oidc: 'groupsClaim', ldap: 'groupAttribute' }[
    p.type
  ];
  const configuredGroups =
    p.type === 'saml'
      ? saml.groupsClaim || 'groups'
      : p.type === 'oidc'
        ? oid.groupsClaim || 'groups'
        : ldap.groupAttribute || 'memberOf';
  const groupNames = (entry) =>
    (entry.claimNames || []).filter(
      (n) =>
        /group|role|memberof/i.test(n) &&
        !/\.link$/i.test(n) &&
        n !== configuredGroups &&
        n !== entry.groupsFrom,
    );
  const groupsButton = (entry, name) =>
    groupNames(entry).includes(name)
      ? `<button type="button" class="small" data-groups-attribute="${esc(name)}">Use for groups</button>`
      : '';
  // After a rejected test the values are where a rule is picked from, so they are open. After a test that
  // matched, a long list is reference only and stays behind its count.
  const valuesList = (entry, ok) => {
    const heading = `Groups and roles it sent (${entry.groups.length})${entry.groupsFrom ? `, read from <span class="mono">${esc(entry.groupsFrom)}</span>` : ''}`;
    const list = `<ul class="auth-claim-list auth-values">${entry.groups.map((g) => `<li><span class="mono">${esc(g)}</span>${ruleButton('group', g)}</li>`).join('')}</ul>`;
    return ok && entry.groups.length > 8
      ? `<details><summary>${heading}</summary>${list}</details>`
      : `<p>${heading}. A rule has to name one of these exactly:</p>${list}`;
  };
  const identityPanel = (
    entry,
    ok,
  ) => `<div class="notice ${ok ? '' : 'problem'}"><strong>${ok ? 'What this provider returned at the last test sign-in' : 'Last test sign-in: the provider authenticated the user, but no access rule matched'}</strong>
    <p>${esc(entry.name || entry.subject)}${ok ? ' · console role ' + esc(entry.role) : ''}${entry.at ? ' · ' + esc(date(entry.at)) : ''}</p>
    <p>Subject ID ${ruleButton('subject', entry.subject)}<br><span class="mono">${esc(entry.subject)}</span></p>
    ${
      entry.groups?.length
        ? valuesList(entry, ok)
        : groupNames(entry).length
          ? `<p><strong>Nothing arrived under <span class="mono">${esc(configuredGroups)}</span>, but it did send ${groupNames(
              entry,
            )
              .map((n) => `<span class="mono">${esc(n)}</span>`)
              .join(
                ', ',
              )}.</strong> Choose <strong>Use for groups</strong> next to it below, save, and test again.</p>`
          : `<p><strong>It sent no groups at all.</strong> ${missingGroupsHint()}</p>`
    }
    ${entry.claimNames?.length ? `<details ${!entry.groups?.length && groupNames(entry).length ? 'open' : ''}><summary>Every claim or attribute name it sent (${entry.claimNames.length})</summary><ul class="auth-claim-list">${entry.claimNames.map((n) => `<li><span class="mono">${esc(n)}</span>${groupsButton(entry, n)}</li>`).join('')}</ul></details>` : ''}</div>`;
  const testResultPanel = () =>
    p.rejectedIdentity
      ? identityPanel(p.rejectedIdentity, false)
      : p.testIdentity
        ? identityPanel(p.testIdentity, true)
        : '<p class="muted">No test sign-in has been recorded yet. Save this provider, finish its configuration at the identity provider, then choose <strong>Test sign-in</strong>. The exact subject and group values it returns are listed here, each with a button that turns it into a rule.</p>';
  modal(
    `<h2 id="auth-provider-heading"></h2><p class="muted">${esc(state.tenant.name)} · Save, test a sign-in, then enable.${id ? ' Saving configuration disables the provider until it is tested again.' : ''}</p>
  <form id="auth-provider-form"><div class="field-grid"><label>Login button label<input name="name" value="${esc(p.name)}" maxlength="100"></label><label>Protocol<select name="type" ${id ? 'disabled' : ''}>${Object.entries(
    authType,
  )
    .map(([v, label]) => `<option value="${v}" ${type === v ? 'selected' : ''}>${label}</option>`)
    .join('')}</select></label></div>
  <div data-auth-protocol="oidc"><div class="field-grid"><label class="full-width" data-auth-entra>Directory (tenant) ID or domain<input name="directoryId" required pattern="${directoryPattern}" title="Enter the directory ID, or a domain such as contoso.onmicrosoft.com." placeholder="contoso.onmicrosoft.com" value="${esc(entraDirectory(oid.issuer))}" autocomplete="off" spellcheck="false"></label><label class="full-width" data-auth-other>Issuer URL<input name="issuer" type="url" required value="${esc(oid.issuer)}" placeholder="https://login.microsoftonline.com/DIRECTORY-ID/v2.0"><small>Use the exact tenant-specific issuer, or your provider's OIDC issuer URL.</small></label><label>Application (client) ID<input name="clientId" required value="${esc(oid.clientId)}" autocomplete="off" spellcheck="false"></label><label data-auth-other>Client authentication<select name="clientAuth">${['client_secret_post', 'client_secret_basic', 'none'].map((v) => `<option ${v === (oid.clientAuth || entraSettings.clientAuth) ? 'selected' : ''}>${v}</option>`).join('')}</select></label><label>Client secret<input name="clientSecret" type="password" autocomplete="new-password" placeholder="${p.clientSecretConfigured ? 'Saved — leave blank to retain' : 'Client secret value'}"></label><label data-auth-other>Scopes<input name="scopes" value="${esc(oid.scopes || entraSettings.scopes)}"></label><label data-auth-other>Name claim<input name="nameClaim" value="${esc(oid.nameClaim || entraSettings.nameClaim)}"></label><label data-auth-other>Groups or app roles claim<input name="groupsClaim" value="${esc(oid.groupsClaim || entraSettings.groupsClaim)}"><small>For Entra app roles, enter roles.</small></label></div></div>
  <div data-auth-protocol="saml"><p class="notice">The first two values are copied <strong>from</strong> your identity provider. The service provider entity ID is this console's own name, which you enter at the provider. Copy the redirect address below <strong>into</strong> the provider application as its reply URL. A sign-on URL and a logout URL are not used.</p><div class="field-grid"><label class="full-width">IdP entity ID / issuer<input name="samlIssuer" value="${esc(saml.issuer)}"><small>From the provider. Microsoft Entra calls this the Microsoft Entra Identifier, <span class="mono">https://sts.windows.net/&lt;directory-id&gt;/</span> — keep the trailing slash.</small></label><label class="full-width">IdP SSO URL (HTTP Redirect)<input name="entryPoint" type="url" value="${esc(saml.entryPoint)}"><small>From the provider. Microsoft Entra calls this the Login URL,
    <span class="mono">https://login.microsoftonline.com/&lt;directory-id&gt;/saml2</span>.</small></label><label class="full-width">Service provider entity ID<input name="entityId" value="${esc(saml.entityId)}"><small>This console's identifier. Enter the same string at the provider as its Identifier or Entity ID; it is compared exactly and is also the expected assertion audience.</small></label><label class="full-width">IdP signing certificates (PEM)<textarea name="certificates" rows="5" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----">${esc((saml.certificates || []).join('\n'))}</textarea><small>Paste the current certificate and, during rotation, the next certificate. Assertions must be signed.</small></label><label>Display name attribute<input name="samlNameClaim" value="${esc(saml.nameClaim || 'name')}"><small>Microsoft Entra sends URIs, not short names:
    <span class="mono">http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name</span>.</small></label><label>Groups attribute<input name="samlGroupsClaim" value="${esc(saml.groupsClaim || 'groups')}"><small>Leave <span class="mono">groups</span> for Microsoft Entra: it also reads Entra's
    <span class="mono">http://schemas.microsoft.com/ws/2008/06/identity/claims/groups</span>, whose values are group object IDs. For app roles, enter
    <span class="mono">http://schemas.microsoft.com/ws/2008/06/identity/claims/role</span>.</small></label></div>
  <details><summary>Optional signing of SAML requests</summary><label>SP signing certificate (PEM)<textarea name="spCertificate" rows="3" spellcheck="false">${esc(saml.spCertificate)}</textarea></label><label>SP private key (PEM)<textarea name="spPrivateKey" rows="3" spellcheck="false" autocomplete="off" placeholder="${p.spPrivateKeyConfigured ? 'Saved — leave blank to retain' : 'Optional RSA private key'}"></textarea></label></details><p class="muted">Use a stable, persistent NameID. Login starts from this console; unsolicited IdP logins are rejected.</p></div>
  <div data-auth-protocol="ldap"><div class="field-grid"><label class="full-width">LDAPS server<input name="ldapUrl" value="${esc(ldap.url)}" placeholder="ldaps://dc01.example.com:636"></label><label class="full-width">Search account DN<input name="bindDn" value="${esc(ldap.bindDn)}" placeholder="CN=svc-flytimp,OU=Service Accounts,DC=example,DC=com"></label><label class="full-width">Search account password<input name="bindPassword" type="password" autocomplete="new-password" placeholder="${p.bindPasswordConfigured ? 'Saved — leave blank to retain' : 'Password'}"></label><label class="full-width">User search base DN<input name="baseDn" value="${esc(ldap.baseDn)}" placeholder="OU=Users,DC=example,DC=com"></label><label class="full-width">User search filter<input name="userFilter" value="${esc(ldap.userFilter || '(&(objectClass=user)(sAMAccountName={username}))')}"></label><label>Stable ID attribute<input name="idAttribute" value="${esc(ldap.idAttribute || 'objectGUID')}"></label><label>Display name attribute<input name="nameAttribute" value="${esc(ldap.nameAttribute || 'displayName')}"></label><label>Groups attribute<input name="groupAttribute" value="${esc(ldap.groupAttribute || 'memberOf')}"></label><label class="full-width">Trusted CA certificate chain (PEM)<textarea name="caCertificate" rows="4" spellcheck="false">${esc(ldap.caCertificate)}</textarea><small>Required for an internal CA unless the Node runtime already trusts it. Certificate validation is always enabled.</small></label></div><p class="muted">Direct LDAPS uses directory passwords and direct group membership. It does not provide MFA. For AD with MFA or nested-group policy, use your OIDC/SAML identity provider.</p></div>
  <label id="auth-console-address">Console HTTPS address<input name="publicUrl" type="url" required placeholder="https://packages.example.com:8443" value="${esc(location.protocol === 'https:' ? location.origin : '')}"><small>The address staff use to open the console. It applies to the whole installation and is saved together with this provider.</small></label>
  <div id="auth-callback"><label>Redirect address<input id="auth-redirect" readonly aria-describedby="auth-redirect-help"><small id="auth-redirect-help"></small></label><div class="actions"><button type="button" id="auth-redirect-copy">Copy address</button><span class="muted" id="auth-redirect-status" role="status"></span></div></div>
  <p class="muted" id="auth-access-later">Nobody can sign in with this provider yet. After a test sign-in you choose who gets access, then you enable it.</p>
  <div id="auth-access"><h3>Console access</h3><div class="field-grid"><label>Customer scope<select name="scope"><option value="owner">This customer</option><option value="selected" ${!p.accessTenantIds.includes('*') && (p.accessTenantIds.length !== 1 || p.accessTenantIds[0] !== tenantId) ? 'selected' : ''}>Selected customers</option><option value="all" ${p.accessTenantIds.includes('*') ? 'selected' : ''}>All customers (MSP workforce)</option></select></label><label>Default role for authenticated users<select name="defaultRole">${['none', 'viewer', 'operator', 'admin'].map((v) => `<option value="${v}" ${p.defaultRole === v ? 'selected' : ''}>${v === 'none' ? 'No access — rules required' : v === 'admin' ? 'Administrator (whole platform)' : v}</option>`).join('')}</select></label></div>
  <div id="auth-customer-scope" class="group-list">${tenants.map((t) => `<label><input type="checkbox" name="accessTenantIds" value="${esc(t.id)}" ${p.accessTenantIds.includes(t.id) ? 'checked' : ''}>${esc(t.name)}</label>`).join('')}</div>
  <p class="muted">Everyone who signs in through this provider starts with the <strong>default role</strong> above. Every rule that matches then raises it, and the highest matching role wins. A rule matches only a value the provider sends, character for character. Administrator applies to the whole platform, so it requires all-customer scope.</p>
  <div data-auth-rule-help></div><div id="auth-rule-list"></div><button type="button" id="auth-rule-add">Add access rule</button>
  <div data-auth-test-result>${testResultPanel()}</div></div>
  <div class="dialog-footer"><small class="error-text" id="auth-form-error" role="alert" hidden></small><button type="button" class="footer-secondary" id="auth-provider-kind"></button><button type="button" id="auth-provider-cancel">Cancel</button><button type="submit" class="primary">Save provider</button></div></form>`,
    { wide: true },
  );
  $('#auth-provider-cancel').onclick = closeModal;
  const form = $('#auth-provider-form');
  const collectRules = () =>
    [.../** @type {NodeListOf<HTMLElement>} */ (form.querySelectorAll('.auth-rule'))].map(
      (row) => ({
        kind: /** @type {HTMLInputElement} */ (row.querySelector('[name=ruleKind]')).value,
        value: /** @type {HTMLInputElement} */ (row.querySelector('[name=ruleValue]')).value,
        role: /** @type {HTMLInputElement} */ (row.querySelector('[name=ruleRole]')).value,
      }),
    );
  const rulePlaceholder = (kind) =>
    kind === 'subject'
      ? 'Exact subject ID from a test sign-in'
      : type === 'ldap'
        ? 'CN=Package Operators,OU=Groups,DC=example,DC=com'
        : type === 'saml'
          ? 'Group object ID (GUID) exactly as the provider sends it'
          : 'Group object ID (GUID), or an app role value when the claim is roles';
  const drawRules = () => {
    $('#auth-rule-list').innerHTML = rules
      .map(
        (r, i) =>
          `<div class="auth-rule"><label>Match<select name="ruleKind"><option value="group">Group / app role</option><option value="subject" ${r.kind === 'subject' ? 'selected' : ''}>Subject ID</option></select></label><label>Exact value<input name="ruleValue" value="${esc(r.value)}" placeholder="${esc(rulePlaceholder(r.kind))}" required></label><label>Console role<select name="ruleRole">${['viewer', 'operator', 'admin'].map((v) => `<option ${v === r.role ? 'selected' : ''}>${v}</option>`).join('')}</select></label><button type="button" data-remove-rule="${i}" aria-label="Remove access rule ${i + 1}">×</button></div>`,
      )
      .join('');
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      form.querySelectorAll('[data-remove-rule]')
    ).forEach(
      (b) =>
        (b.onclick = () => {
          rules = collectRules();
          rules.splice(Number(b.dataset.removeRule), 1);
          markModalEdited();
          drawRules();
        }),
    );
    /** @type {NodeListOf<HTMLElement>} */ (form.querySelectorAll('[name=ruleKind]')).forEach(
      (s) =>
        (s.onchange = () => {
          rules = collectRules();
          drawRules();
        }),
    );
  };
  $('#auth-rule-add').onclick = () => {
    rules = collectRules();
    rules.push({ kind: 'group', value: '', role: 'operator' });
    markModalEdited();
    drawRules();
  };
  drawRules();
  /** @type {NodeListOf<HTMLButtonElement>} */ (form.querySelectorAll('[data-add-rule]')).forEach(
    (b) =>
      (b.onclick = () => {
        rules = collectRules();
        rules.push({ kind: b.dataset.addRule, value: b.dataset.ruleValue, role: 'operator' });
        markModalEdited();
        drawRules();
        $('#auth-rule-list').lastElementChild?.scrollIntoView({ block: 'nearest' });
      }),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    form.querySelectorAll('[data-groups-attribute]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        const field = form.elements[groupsField];
        if (!field) return;
        if (entra) {
          entra = false;
          update();
        }
        /** @type {HTMLInputElement} */ (field).value = b.dataset.groupsAttribute;
        /** @type {HTMLElement} */ (field).focus();
        field.scrollIntoView({ block: 'center' });
        toast('Groups attribute set. Save the provider, then test sign-in again.');
      }),
  );
  const ruleHelp = () =>
    type === 'saml'
      ? `<p><strong>Group / app role</strong> — the group's <strong>object ID</strong>, a GUID such as <span class="mono">00000000-1111-2222-3333-444444444444</span>. In Microsoft Entra: <em>Enterprise applications → this application → Single sign-on → Attributes &amp; Claims → Group claim</em>. Choose <strong>Groups assigned to the application</strong> with source <strong>Group ID</strong>, then assign that group to the application under <em>Users and groups</em> — a group that is not assigned is never sent. The claim name Entra uses must match the <strong>Groups attribute</strong> field above.</p>`
      : type === 'oidc'
        ? `<p><strong>Group / app role</strong> — a group <strong>object ID</strong> (GUID) when the claim carries groups, or an app role <strong>value</strong> (the string set under <em>App registrations → App roles</em>) when the claim is <span class="mono">roles</span>. Microsoft Entra sends only the groups assigned to this application unless its token configuration asks for more.</p>`
        : `<p><strong>Group / app role</strong> — the group's full <strong>distinguished name</strong>, exactly as it appears in the account's <span class="mono">memberOf</span>, for example <span class="mono">CN=Package Operators,OU=Groups,DC=example,DC=com</span>. Capitalisation is ignored. Only direct membership counts; nested groups are not expanded.</p>`;
  const subjectHelp = () =>
    type === 'saml'
      ? 'the persistent NameID this console receives'
      : type === 'oidc'
        ? 'the <span class="mono">sub</span> claim'
        : 'the stable ID attribute above, with <span class="mono">objectGUID</span> matched as lowercase hex';
  const callbackHelp = () =>
    entra
      ? 'In Microsoft Entra, open the app registration for console sign-in and add this address under <strong>Authentication</strong> as a <strong>Web</strong> redirect URI. Use a single-tenant registration of its own.'
      : (type === 'oidc'
          ? 'Register it as a redirect URI on the <strong>Web</strong> platform.'
          : 'Register it as the <strong>reply URL (assertion consumer service)</strong> with the HTTP POST binding, together with the service provider entity ID above as the Identifier. Microsoft Entra issues the signing certificate only once both are set.') +
        ' Keep the exact scheme, host, port and path. The address is reserved for this provider, so you can register it before saving.';
  const consoleAddress = () => {
    if (policy.publicUrl) return policy.publicUrl;
    try {
      const url = new URL(form.elements.publicUrl.value.trim());
      return url.protocol === 'https:' && url.href === url.origin + '/' ? url.origin : '';
    } catch {
      return '';
    }
  };
  let proposedEntityId = '';
  const updateAddress = () => {
    const address = consoleAddress(),
      entityId = form.elements.entityId;
    form.elements.publicUrl.setCustomValidity(
      address
        ? ''
        : 'Enter the HTTPS address staff use to open the console, without a path, such as https://packages.example.com:8443.',
    );
    $('#auth-redirect').value = address && `${address}/auth/p/${providerId}/callback`;
    $('#auth-redirect').placeholder = 'Enter the console HTTPS address first';
    $('#auth-redirect-copy').disabled = !address;
    $('#auth-redirect-status').textContent = '';
    if (entityId.value === proposedEntityId)
      entityId.value = proposedEntityId = address && `${address}/saml/${samlId}`;
  };
  const show = (element, visible) => {
    element.hidden = !visible;
    /** @type {NodeListOf<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>} */ (
      element.querySelectorAll('input,select,textarea')
    ).forEach((el) => (el.disabled = !visible));
  };
  const update = () => {
    type = entra ? 'oidc' : form.elements.type.value;
    const fields = form.elements;
    /** @type {NodeListOf<HTMLElement>} */ (form.querySelectorAll('[data-auth-protocol]')).forEach(
      (section) => show(section, section.dataset.authProtocol === type),
    );
    if (type === 'oidc')
      /** @type {NodeListOf<HTMLElement>} */ (
        form.querySelectorAll('[data-auth-protocol=oidc] :is([data-auth-entra], [data-auth-other])')
      ).forEach((field) => show(field, entra === field.hasAttribute('data-auth-entra')));
    // An existing provider keeps its protocol, so its selector stays disabled.
    fields.type.closest('label').hidden = entra;
    fields.name.closest('label').hidden = !detailed;
    fields.name.required = !entra || !!id;
    fields.name.placeholder = entra ? 'Microsoft Entra' : 'Staff sign-in';
    fields.clientId.pattern = entra ? customerUuidPattern : '.*';
    fields.clientId.title = entra ? 'Enter the application ID from the app registration.' : '';
    fields.clientSecret.required =
      !p.clientSecretConfigured && (entra || fields.clientAuth.value !== 'none');
    show($('#auth-console-address'), !policy.publicUrl);
    $('#auth-callback').hidden = type === 'ldap';
    $('#auth-redirect-help').innerHTML = callbackHelp();
    updateAddress();
    $('#auth-access').hidden = !detailed;
    $('#auth-access-later').hidden = detailed;
    $('#auth-provider-heading').textContent = id
      ? 'Configure ' + p.name
      : entra
        ? 'Add sign-in with work accounts'
        : 'Add another sign-in provider';
    $('#auth-provider-kind').textContent = id
      ? 'Show all settings'
      : entra
        ? 'Other provider'
        : 'Microsoft Entra';
    $('#auth-provider-kind').hidden = !!id && !entra;
    $('#auth-customer-scope').hidden = fields.scope.value !== 'selected';
    /** @type {HTMLElement} */ (form.querySelector('[data-auth-rule-help]')).innerHTML =
      `<div class="notice">${ruleHelp()}<p><strong>Subject ID</strong> — ${subjectHelp()}. Use it to grant one named person access without a group.</p><p>Run <strong>Test sign-in</strong> first: every value this provider sends is then listed below, each with a button that adds a rule for it.</p></div>`;
    rules = collectRules();
    drawRules();
  };
  // A field the browser finds invalid gets its own sentence, so an earlier refusal goes.
  form.addEventListener('invalid', () => authFormError(''), true);
  form.elements.type.onchange = update;
  form.elements.scope.onchange = update;
  form.elements.clientAuth.onchange = update;
  form.elements.publicUrl.oninput = updateAddress;
  // The directory and the issuer are the same value in two forms, so either one fills the other.
  form.elements.directoryId.onchange = () => {
    const directory = form.elements.directoryId.value.trim();
    form.elements.directoryId.value = directory;
    form.elements.issuer.value = directory && entraIssuer(directory);
  };
  form.elements.issuer.onchange = () => {
    form.elements.directoryId.value =
      entraDirectory(form.elements.issuer.value.trim()) || form.elements.directoryId.value;
  };
  form.elements.clientId.onchange = () =>
    (form.elements.clientId.value = form.elements.clientId.value.trim());
  const focusFirst = () => form.elements[detailed ? 'name' : 'directoryId'].focus();
  $('#auth-provider-kind').onclick = () => {
    entra = !entra;
    detailed = true;
    authFormError('');
    update();
    focusFirst();
  };
  const address = $('#auth-redirect'),
    copyStatus = $('#auth-redirect-status');
  $('#auth-redirect-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(address.value);
      copyStatus.textContent = 'Copied.';
    } catch {
      address.select();
      copyStatus.textContent = 'Address selected. Copy it using your keyboard.';
    }
  };
  update();
  focusFirst();
  // An edit sends a stored value exactly as it is stored unless its field was changed.
  const fieldValue = (name) => /** @type {HTMLInputElement} */ (form.elements[name])?.value,
    stored = {
      ...oid,
      ...saml,
      ...ldap,
      directoryId: oid.issuer,
      samlIssuer: saml.issuer,
      samlNameClaim: saml.nameClaim,
      samlGroupsClaim: saml.groupsClaim,
      ldapUrl: ldap.url,
    },
    shown = Object.fromEntries(Object.keys(stored).map((name) => [name, fieldValue(name)])),
    unchanged = (name) => (shown[name] === fieldValue(name) ? stored[name] : undefined);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const submit = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')),
      lock = (locked) => {
        form.inert = locked;
        /** @type {NodeListOf<HTMLButtonElement>} */ (
          form.querySelectorAll('.dialog-footer button')
        ).forEach((button) => (button.disabled = locked));
        submit.textContent = locked ? 'Saving…' : 'Save provider';
        lockModal(locked);
      };
    const f = new FormData(form),
      get = (n) => unchanged(n) ?? String(f.get(n) || '').trim(),
      scope = get('scope');
    const value = {
      type,
      revision: p.revision,
      policyRevision: policy.revision || 0,
      defaultRole: get('defaultRole'),
      accessTenantIds:
        scope === 'all' ? ['*'] : scope === 'owner' ? [tenantId] : f.getAll('accessTenantIds'),
      rules: collectRules(),
    };
    // Without a label the server names the provider.
    if (get('name')) value.name = get('name');
    if (!id) value.id = providerId;
    if (consoleAddress()) value.publicUrl = consoleAddress();
    if (type === 'oidc') {
      value.oidc = entra
        ? {
            ...entraSettings,
            issuer: unchanged('directoryId') ?? entraIssuer(get('directoryId')),
            clientId: get('clientId'),
          }
        : Object.fromEntries(
            ['issuer', 'clientId', 'clientAuth', 'scopes', 'nameClaim', 'groupsClaim'].map((k) => [
              k,
              get(k),
            ]),
          );
      if (f.get('clientSecret')) value.clientSecret = f.get('clientSecret');
    }
    if (type === 'saml') {
      value.saml = {
        issuer: get('samlIssuer'),
        entryPoint: get('entryPoint'),
        entityId: get('entityId'),
        certificates:
          unchanged('certificates') ??
          (get('certificates').match(
            /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
          ) ||
            []),
        nameClaim: get('samlNameClaim'),
        groupsClaim: get('samlGroupsClaim'),
        spCertificate: get('spCertificate'),
      };
      if (get('spPrivateKey')) value.spPrivateKey = get('spPrivateKey');
    }
    if (type === 'ldap') {
      value.ldap = {
        url: get('ldapUrl'),
        ...Object.fromEntries(ldapFields.map((k) => [k, get(k)])),
      };
      if (f.get('bindPassword')) value.bindPassword = f.get('bindPassword');
    }

    authFormError('');
    lock(true);
    const customer = tenantId;
    if (!id) delete newProviderIds[customer];
    let provider, /** @type {any} */ error;
    try {
      // Without an answer the provider may be stored or not. The list shows which.
      provider = await changeAuthSettings(
        api(
          `/tenants/${tenantId}/auth-providers${id ? '/' + id : ''}`,
          id ? 'PUT' : 'POST',
          value,
          { signal: AbortSignal.timeout(30000) },
        ),
      );
    } catch (caughtError) {
      error = caughtError;
    }
    // Only leaving the page closes a dialog that is saving. The answer is not for the new page.
    if (customerLeft(customer) || !authDialogOpen(form)) return;
    lock(false);
    if (error) {
      const { publicUrl, policyRevision, field } = error.details || {},
        conflict = publicUrl !== undefined;
      if (conflict) {
        policy = { publicUrl, revision: policyRevision };
        update();
      }
      if (!id && (conflict || error.status === 400)) newProviderIds[customer] = providerId;
      // The same value has another field in the other form.
      const asked = field === 'directoryId' && !entra ? 'issuer' : field;
      authFormError(
        error.status
          ? error.message
          : 'No answer came, so check the provider list to see whether the provider was saved.',
        /** @type {HTMLElement} */ (form.elements[asked]) || (conflict ? address : null),
      ).focus();
      return;
    }
    closeModal();
    if (currentUser.providerId === provider.id) {
      showLogin();
      toast('Provider saved and disabled. Sign in with another method to test it.', false, true);
      return;
    }
    toast(
      type === 'ldap'
        ? `${provider.name} saved. Test a directory sign-in next.`
        : `${provider.name} saved. Register the redirect address there, then test sign-in.`,
    );
    /** @type {HTMLElement} */ (
      document.querySelector(
        `[data-action="auth-test"][data-id="${CSS.escape(provider.id)}"], [data-action="auth-reload"]`,
      )
    )?.focus();
  };
}
async function handleAuthentication(action, id) {
  const p = authSettings.providers.find((x) => x.id === id);
  if (action === 'auth-add' || action === 'auth-edit') {
    // Opened at once or not at all: a form that opens later could meet another customer or dialog.
    if (authSettingsUnread)
      toast('The sign-in settings could not be read. Choose Load again first.');
    else authProviderForm(id);
    return true;
  }
  if (action === 'auth-reload') {
    if (await reloadAuthSettings()) toast('Sign-in settings loaded.', false, true);
    return true;
  }
  if (action === 'auth-enable' || action === 'auth-disable') {
    await changeAuthSettings(
      api('/auth/providers/' + id + '/enabled', 'PUT', {
        enabled: action === 'auth-enable',
        revision: p.revision,
      }),
    );
    if (action === 'auth-disable' && currentUser.providerId === id) {
      showLogin();
      toast('Provider disabled. Sign in with another method.', false, true);
      return true;
    }
    toast('Login provider updated.', false, p.tenantId);
    return true;
  }
  if (action === 'auth-remove') {
    if (currentUser.role !== 'admin' || !p || p.enabled) return true;
    if (
      !(await confirmAction({
        heading: 'Remove ' + p.name + '?',
        description:
          'This permanently deletes this provider’s stored credentials and access rules. This cannot be undone.',
        confirmLabel: 'Remove provider',
        destructive: true,
      }))
    )
      return true;
    await changeAuthSettings(api('/auth/providers/' + id, 'DELETE'));
    toast('Provider removed.', false, p.tenantId);
    return true;
  }
  if (action === 'auth-check') {
    modal(
      `<h2>Check ${esc(p.name)}</h2><p class="muted">${esc(p.ldap.url)} · Verifies TLS trust, the search account bind, the search base and the user filter. No directory user password is needed and no console account is created.</p><div id="auth-check-result"></div><div class="dialog-footer">${button('Check again', 'auth-check', id)}<button type="button" id="auth-check-close">Close</button></div>`,
      { wide: true },
    );
    $('#auth-check-close').onclick = () => {
      closeModal();
      reloadAuthSettings();
    };
    for (const el of /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll('#modal [data-action=auth-check]')
    ))
      el.onclick = () => runDirectoryCheck(id);
    await runDirectoryCheck(id);
    return true;
  }
  if (action === 'auth-test') {
    if (p.type === 'ldap') {
      modal(
        `<h2>Test ${esc(p.name)}</h2><p class="muted">Verify a directory user and the console access it receives. Your administrator session stays open.</p><form id="auth-directory-test"><label>Directory username<input name="username" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><div id="auth-check-result"></div><div class="dialog-footer"><small class="error-text" id="auth-form-error" role="alert" hidden></small><button type="button" class="footer-secondary" id="auth-check-server">Check server</button><button type="button" id="auth-directory-test-cancel">Cancel</button><button type="submit" class="primary">Test sign-in</button></div></form>`,
        { wide: true },
      );
      $('#auth-check-server').onclick = () => {
        authFormError('');
        runDirectoryCheck(id);
      };
      $('#auth-directory-test-cancel').onclick = closeModal;
      $('#auth-directory-test').onsubmit = async (e) => {
        e.preventDefault();
        authFormError('');
        const f = /** @type {BrowserForm} */ (e.target);
        let /** @type {any} */ result, /** @type {BrowserServiceError} */ error;
        await api(`/auth/providers/${id}/test`, 'POST', {
          username: f.username.value,
          password: f.password.value,
        }).then(
          (answer) => (result = answer),
          (failure) => (error = failure),
        );
        f.password.value = '';
        // The server noted the result with the provider. Without it no configuration is opened.
        const read = await reloadAuthSettings();
        // The directory accepted the account but no rule matched it. The configuration screen
        // now lists the groups it returned, which is exactly what a rule has to name.
        const unmatched = error && /ACCESS_RULE_MISSING/.test(error.original),
          here = !customerLeft(p.tenantId) && authDialogOpen(f);
        if (here && error && !unmatched) {
          authFormError(error.message);
          return;
        }
        if (here) closeModal();
        if (here && unmatched && read) {
          authProviderForm(id);
          authFormError(error.message);
        } else
          toast(
            error
              ? error.message
              : `Test succeeded: ${result.identity.name} · ${result.identity.role}. You can now enable this provider.`,
            !!error,
            p.tenantId,
          );
      };
    } else {
      const result =
        await /** @type {Promise<BrowserApiResult<`/auth/providers/${string}/test`>>} */ (
          api('/auth/providers/' + id + '/test', 'POST', {})
        );
      // The redirect is for the list in which it was asked for. It would discard another page or form.
      if (!customerLeft(p.tenantId) && $('#auth-provider-list') && !$('#modal').open)
        location.assign(result.url);
    }
    return true;
  }
  return false;
}
/** The only source of `authSettings`: policy and providers as the server has them together. Only the read that
 * was started last counts. Whoever waits for an earlier one waits for that one.
 * @returns {Promise<boolean>} Whether this page shows them already. */
function readAuthSettings(options) {
  const read = api('/auth/settings', undefined, undefined, options)
    .catch((error) => /** @type {any} */ ({ error }))
    .then(({ error, ...settings }) => {
      if (read !== authSettingsRead) return authSettingsRead;
      authSettingsUnread = !!error;
      if (!error) {
        // The certificate page keeps the address it loaded, so it loads again after a change.
        if (settings.policy.publicUrl !== authSettings.policy.publicUrl) httpsConfiguration = null;
        authSettings = settings;
      }
      const shown = showAuthSettings();
      if (error) throw error;
      return shown;
    });
  return (authSettingsRead = read);
}
/** @returns {Promise<boolean>} Whether they could be read. */
const reloadAuthSettings = () =>
  readAuthSettings({ signal: AbortSignal.timeout(5000) }).then(
    () => true,
    () => false,
  );
/** Every change ends with a read, also a refused one and one without an answer. Success waits for it.
 * @template T @param {Promise<T>} change @returns {Promise<T>} */
async function changeAuthSettings(change) {
  const answer = await change.catch((error) => {
    reloadAuthSettings();
    throw error;
  });
  await reloadAuthSettings();
  return answer;
}
/** Draws what depends on the settings, also behind a dialog. A form nobody edited gets the new values with
 * their revision, any other keeps its own. */
function showAuthSettings() {
  const { policy } = authSettings,
    notice = $('#auth-settings-notice'),
    list = $('#auth-provider-list'),
    summary = $('#auth-policy-summary'),
    form = $('#auth-policy-form');
  if (notice) notice.innerHTML = authSettingsNotice();
  if (list) list.innerHTML = authenticationProviders();
  for (const drawn of [notice, list]) if (drawn) bindConsoleActions(drawn);
  showSetupAddress();
  if (authSettingsUnread) return false;
  if (summary) summary.textContent = authPolicySummary();
  if (form) {
    const untouched = form.dataset.original === authPolicyState(form),
      chosen = untouched ? policy.providerId : form.providerId.value;
    // A chosen provider that is no longer enabled leaves the choice open.
    form.providerId.innerHTML = authPolicyProviders();
    form.providerId.value = chosen;
    if (untouched) {
      for (const name of ['mode', 'publicUrl', 'absoluteMinutes', 'idleMinutes'])
        form[name].value = policy[name];
      form.localEnabled.checked = policy.localEnabled;
      form.dataset.revision = String(policy.revision || 0);
    }
    form.mode.onchange(null);
    if (untouched) form.dataset.original = authPolicyState(form);
  }
  return !!(list || form);
}
function authenticationPolicyRequest(form) {
  return {
    mode: form.mode.value,
    providerId: form.providerId.value,
    localEnabled: form.localEnabled.checked,
    publicUrl: form.publicUrl.value.trim(),
    absoluteMinutes: Number(form.absoluteMinutes.value),
    idleMinutes: Number(form.idleMinutes.value),
    revision: Number(form.dataset.revision),
  };
}
const authPolicyState = (form) => JSON.stringify(authenticationPolicyRequest(form));
async function saveAuthenticationPolicy(form) {
  const sent = authenticationPolicyRequest(form),
    saved = await changeAuthSettings(
      api('/auth/settings', 'PUT', sent).then((policy) => {
        // What was sent is now stored, so the form goes on from there.
        form.dataset.revision = String(policy.revision);
        form.dataset.original = JSON.stringify({ ...sent, revision: policy.revision });
        return policy;
      }),
    ),
    current = currentUser.providerId || 'local',
    allowed =
      saved.mode === 'single'
        ? current === saved.providerId
        : current !== 'local' || saved.localEnabled;
  if (!allowed) {
    showLogin();
    toast('Login policy saved. Sign in using the selected provider.', false, true);
    return false;
  }
  return true;
}
function bindAuthentication() {
  const form = $('#auth-policy-form');
  if (!form) return;
  const update = () => {
    form.providerId.disabled = form.mode.value !== 'single';
    form.localEnabled.disabled = form.mode.value === 'single';
    if (form.providerId.disabled && !form.providerId.value) form.providerId.value = 'local';
  };
  form.mode.onchange = update;
  update();
  form.dataset.original = authPolicyState(form);
  form.onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      if (await saveAuthenticationPolicy(form)) toast('Console login policy saved.', false, true);
    });
  };
}
// Node.js comes with the installation and is not on PATH. An older version can remain beside it.
function authRecoveryCommand(...options) {
  return [
    '& (Get-Item .\\runtime\\node-v*\\node.exe | Sort-Object {[version]$_.VersionInfo.ProductVersion} | Select-Object -Last 1).FullName .\\tools\\recover-auth.mjs --confirm-local-recovery',
    ...options,
  ].join(' ');
}
function authRecoverySteps(...options) {
  return `<p>On the server, open PowerShell as administrator, go to the FLYTIMP installation folder and run:</p><pre class="auth-recovery"><code>${esc(authRecoveryCommand(...options))}</code></pre>`;
}
function passwordFields(askCurrent, submit = '') {
  return `<label id="current-password" ${askCurrent ? '' : 'hidden'}>Current password<input name="current" type="password" maxlength="1000" autocomplete="current-password" ${askCurrent ? 'required' : ''}></label><label>New password<input name="password" type="password" minlength="14" maxlength="1000" autocomplete="new-password" aria-describedby="password-rule" required><small id="password-rule">At least 14 characters.</small></label><div class="actions">${submit}<button type="button" id="password-visibility">Show password</button></div>`;
}
/** @param {BrowserForm} form */
function bindPasswordVisibility(form) {
  const toggle = /** @type {HTMLButtonElement} */ (form.querySelector('#password-visibility')),
    fields = [form.elements.current, form.elements.password];
  const show = (visible) => {
    for (const field of fields) field.type = visible ? 'text' : 'password';
    toggle.textContent = visible ? 'Hide password' : 'Show password';
  };
  toggle.onclick = () => show(form.elements.password.type === 'password');
  form.addEventListener('reset', () => show(false));
}
function loginMethodsMarkup(options) {
  const microsoft = (p) => p.type !== 'ldap' && /microsoft|entra/i.test(p.name);
  const providers = [...options.providers].sort(
    (a, b) => Number(microsoft(b)) - Number(microsoft(a)),
  );
  const external = providers.length
    ? `<div class="auth-login-providers">${providers.map((p) => (p.type === 'ldap' ? `<button type="button" class="auth-login-link" data-directory-provider="${esc(p.id)}">Sign in with ${esc(p.name)}</button>` : `<a class="auth-login-link" href="/auth/p/${esc(p.id)}/start">Sign in with ${esc(p.name)}</a>`)).join('')}</div><div id="directory-login"></div>`
    : '';
  const recovery = `<details class="ux-details"><summary>Forgot the administrator password?</summary>${authRecoverySteps('--reset-admin-password')}<p>This restores local sign-in, signs everyone out and saves a new password for <strong>admin</strong> on the server. The command shows the file that holds it.</p></details>`;
  if (!options.local) return external + recovery;
  const hint = options.firstPasswordAvailable
    ? '<p class="muted">The first password for <strong>admin</strong> is on the server, in the FLYTIMP installation folder under <code>data\\private\\first-login.txt</code>.</p>'
    : '';
  const form =
    '<form id="login-form"><label>Username<input name="username" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button class="primary" type="submit">Sign in</button></form>';
  return providers.length
    ? external +
        `<details class="ux-details"><summary>Use local account</summary>${hint}${form}</details>` +
        recovery
    : hint + form + recovery;
}
async function renderLoginMethods() {
  const container = $('#login-methods');
  container.innerHTML = '<p class="muted">Loading sign-in options…</p>';
  try {
    const response = await fetch('/api/auth/options', { cache: 'no-store' });
    if (!response.ok) throw new Error('Unable to load login options');
    const options = /** @type {BrowserLoginOptions} */ (await response.json());
    container.innerHTML = loginMethodsMarkup(options);
    const submit = (form, path) => {
      form.onsubmit = async (e) => {
        e.preventDefault();
        const b = /** @type {HTMLButtonElement} */ (form.querySelector('button[type=submit]'));
        b.disabled = true;
        try {
          const result = /** @type {BrowserSession} */ (
            await api(path, 'POST', {
              username: form.username.value,
              password: form.password.value,
            })
          );
          csrf = result.csrf;
          form.password.value = '';
          $('#login-error').textContent = '';
          await start();
        } catch (caughtError) {
          const error = /** @type {BrowserServiceError} */ (caughtError);

          $('#login-error').textContent = error.message;
        } finally {
          b.disabled = false;
        }
      };
    };
    if ($('#login-form')) submit($('#login-form'), '/login');
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      container.querySelectorAll('[data-directory-provider]')
    ).forEach(
      (b) =>
        (b.onclick = () => {
          const p = options.providers.find((x) => x.id === b.dataset.directoryProvider);
          $('#directory-login').innerHTML =
            `<form id="directory-login-form"><h2>${esc(p.name)}</h2><label>Directory username<input name="username" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button type="submit" class="primary">Sign in</button></form>`;
          submit($('#directory-login-form'), '/auth/ldap/' + p.id);
          $('#directory-login-form').username.focus();
        }),
    );
    if (options.providers.length === 1 && options.providers[0].type === 'ldap' && !options.local)
      /** @type {HTMLButtonElement} */ (
        container.querySelector('[data-directory-provider]')
      ).click();
    if (new URLSearchParams(location.search).has('auth_error'))
      $('#login-error').textContent =
        'Identity provider sign-in failed. Start again, or ask your administrator to check the provider settings and access rules.';
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    container.innerHTML =
      '<p class="error-text">Sign-in options could not be loaded. Reload this page to retry.</p>';
  }
}
