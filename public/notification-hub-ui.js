const notificationHubPath = '/msp/notifications';
/** @typedef {{id: string, name: string, directoryId: string | null, tags: string[]}} HubCustomer */
/** @typedef {{privateWebhookAllowlist: string[], relay: {directoryId: string, clientId: string, sender: string} | null, customers: HubCustomer[]}} HubSettings */
let notificationHubData = /** @type {BrowserNotificationData | null} */ (null),
  notificationHubSettings = /** @type {HubSettings | null} */ (null),
  notificationHubLoading = false,
  notificationHubCheckedAt = '',
  notificationHubError = '',
  notificationHubSession = -1;

/** The hub as the shared destination dialogs see it. @returns {NotificationTarget} */
function hubNotifications() {
  const session = startupGeneration;
  return {
    key: '*',
    hub: true,
    path: notificationHubPath,
    expected: {},
    data: () => notificationHubData,
    current: () => page === 'notification-hub' && session === startupGeneration,
    store: (data) => (notificationHubData = notificationData(data)),
    reload: loadNotificationHub,
    history: notificationHubHistory,
    microsoft365: () => notificationHubSettings.relay,
  };
}
function notificationHubView() {
  if (!isMsp())
    return empty(
      'MSP access required',
      'The notification hub manages destinations for multiple customers.',
    );
  if (notificationHubSession !== startupGeneration) {
    notificationHubSession = startupGeneration;
    notificationHubData = notificationHubSettings = null;
    notificationHubCheckedAt = '';
    notificationHubError = '';
  }
  const data = notificationHubData,
    settings = notificationHubSettings;
  const heading = title(
    '',
    'Notification hub',
    'Get messages about all customers, or about those with a tag, in one place.',
    adminChecked(
      notificationHubCheckedAt,
      '<button type="button" id="hub-refresh" class="link-button">Refresh</button>',
    ),
  );
  if (!data || !settings)
    return `${heading}<section class="panel"><p role="status">${esc(notificationHubError || 'Loading hub settings…')}</p></section>`;
  const { config } = data,
    admin = currentUser.role === 'admin',
    events = new Set(data.eventTypes).size,
    tagged = settings.customers.filter(({ tags }) => tags.length).length,
    hosts = settings.privateWebhookAllowlist.length;
  // Settings of the installation are changed by its administrators only.
  const own = (id, label) => (admin ? [id, label] : []);
  const rows = [
    notificationSettingRow(
      'What is sent and when',
      `${config.events.length === events ? 'All' : config.events.length} of ${events} events. ${notificationWhenText(config)}`,
      'hub-policy',
      'Edit',
    ),
    notificationSettingRow(
      'Mail server',
      notificationMailServerText(),
      ...own('hub-mail-server', notificationMailServer.configured ? 'Edit' : 'Set up'),
    ),
    notificationSettingRow(
      'Microsoft 365 sending',
      settings.relay ? `Sends as ${settings.relay.sender}.` : 'Not set up.',
      ...own('hub-relay', settings.relay ? 'Edit' : 'Set up'),
    ),
    notificationSettingRow(
      'Private webhook hosts',
      hosts
        ? `Webhooks may reach ${consoleCount(hosts, 'entry', 'entries')} in your own network.`
        : 'None. Webhooks reach public addresses only.',
      ...own('hub-allowlist', 'Edit'),
    ),
    notificationSettingRow(
      'Customer tags',
      `${tagged} of ${consoleCount(settings.customers.length, 'customer')} have a tag for choosing destinations.`,
      ...own('hub-tags', 'Edit'),
    ),
  ];
  return (
    heading +
    (notificationHubError
      ? `<p class="error-text" role="alert">${esc(notificationHubError)}</p>`
      : '') +
    notificationHeadMarkup(config, true) +
    (config.destinations.length ? notificationDestinationsMarkup(hubNotifications(), true) : '') +
    `<section class="panel notification-settings">${rows.join('')}</section><section class="panel"><h2>Delivery history</h2><div id="notification-history">${notificationHubHistory()}</div></section>`
  );
}
function notificationHubHistory() {
  const { history } = notificationHubData,
    { customers } = notificationHubSettings;
  return history.length
    ? `<div class="table-wrap"><table class="notification-history"><thead><tr><th scope="col">Time</th><th scope="col">Customer</th><th scope="col">Destination</th><th scope="col">Event</th><th scope="col">Status and detail</th></tr></thead><tbody>${history.map((row) => `<tr><td>${esc(date(row.createdAt))}</td><td>${esc(customers.find((c) => c.id === row.tenantId)?.name || row.tenantId)}</td><td>${esc(row.destinationName)}</td><td>${esc(notificationDeliveryLabel(row))}</td><td>${esc(consoleLabel(row.status))}${row.error || row.detail ? `<small>${esc(row.error || row.detail)}</small>` : ''}</td></tr>`).join('')}</tbody></table></div>`
    : empty('No deliveries yet', 'Messages and tests appear here after they are sent.');
}
let notificationSigningWindows = 0;
/**
 * Has a window of its own: it can come while another dialog is open, and that one stays as it is.
 * Two of these can be open as well, so each finds its parts only in itself.
 */
function showNotificationSigningSecrets(secrets, destinations) {
  const entries = Object.entries(secrets),
    dialog = document.createElement('dialog'),
    heading = 'signing-heading-' + ++notificationSigningWindows;
  dialog.className = 'confirm-dialog';
  dialog.setAttribute('aria-labelledby', heading);
  dialog.innerHTML = `<h2 id="${heading}">Save webhook signing ${entries.length === 1 ? 'secret' : 'secrets'}</h2><p>Copy each value now and store it securely with the receiving service. The hub shows it only once.</p>${entries.map(([id]) => `<div class="notification-test-line"><label>${esc(destinations.find((d) => d.id === id)?.name || id)}<input readonly autocomplete="off" spellcheck="false"></label><button type="button" data-signing-copy>Copy secret</button></div><p role="status"></p>`).join('')}<div class="dialog-footer"><button type="button" data-signing-done>Done</button></div>`;
  const fields = [...dialog.querySelectorAll('input')],
    states = dialog.querySelectorAll('[role=status]');
  fields.forEach((field, i) => (field.value = String(entries[i][1])));
  dialog.querySelectorAll('[data-signing-copy]').forEach((button, i) => {
    /** @type {HTMLButtonElement} */ (button).onclick = async () => {
      try {
        await navigator.clipboard.writeText(fields[i].value);
        states[i].textContent = 'Copied.';
      } catch {
        fields[i].select();
        states[i].textContent = 'Secret selected. Copy it using your keyboard.';
      }
    };
  });
  dialog.addEventListener('close', () => {
    fields.forEach((field) => (field.value = ''));
    placeToast();
    dialog.remove();
    focusNotificationDestination(entries[0][0]);
  });
  /** @type {HTMLButtonElement} */ (dialog.querySelector('[data-signing-done]')).onclick = () =>
    dialog.close();
  document.body.append(dialog);
  dialog.showModal();
  placeToast();
}
async function loadNotificationHub() {
  if (notificationHubLoading || !isMsp()) return;
  notificationHubLoading = true;
  const session = startupGeneration;
  try {
    const settings = await /** @type {Promise<HubSettings>} */ (
        api(notificationHubPath + '/settings')
      ),
      // Read last, so that nothing can overtake it before it is kept.
      data = await readNotifications(hubNotifications());
    if (session !== startupGeneration) return;
    notificationHubData = notificationData(data);
    notificationHubSettings = settings;
    notificationHubCheckedAt = new Date().toISOString();
    notificationHubError = '';
  } catch (error) {
    if (session === startupGeneration) notificationHubError = /** @type {Error} */ (error).message;
  } finally {
    if (session === startupGeneration && page === 'notification-hub') redrawNotifications();
    notificationHubLoading = false;
  }
}
function bindNotificationHub() {
  if (page !== 'notification-hub' || !isMsp()) return;
  if (!notificationHubData && !notificationHubError) loadNotificationHub();
  $('#hub-refresh').onclick = loadNotificationHub;
  if (!notificationHubData || !notificationHubSettings) return;
  const target = hubNotifications();
  bindNotificationDestinations(target);
  $('#hub-policy').onclick = notificationHubPolicyForm;
  $('#hub-mail-server')?.addEventListener('click', () => perform(() => openMailServer(target)));
  $('#hub-relay')?.addEventListener('click', notificationHubRelayForm);
  $('#hub-allowlist')?.addEventListener('click', notificationHubAllowlistForm);
  $('#hub-tags')?.addEventListener('click', notificationHubTagsForm);
}
function notificationHubList(value, separator = /[,\n]/) {
  return [
    ...new Set(
      String(value || '')
        .split(separator)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
}
function notificationHubChecks(name, choices, selected, label) {
  return choices
    .map(
      (choice) =>
        `<label class="automation-check"><input type="checkbox" name="${esc(name)}" value="${esc(choice)}" ${selected.includes(choice) ? 'checked' : ''}><span>${esc(label(choice))}</span></label>`,
    )
    .join('');
}
function notificationHubPolicyForm() {
  const target = hubNotifications(),
    data = target.data();
  modal(
    `<h2>What is sent and when</h2><form id="hub-policy-form">${notificationRulesFields(data, data.config, false)}<p class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="hub-policy-cancel">Cancel</button><button class="primary" type="submit">Save</button></div></form>`,
    { wide: true },
  );
  const form = /** @type {HTMLFormElement} */ ($('#hub-policy-form'));
  $('#hub-policy-cancel').onclick = closeModal;
  bindTimezonePicker(form, data.timezones);
  form.onchange = () => syncNotificationRules(form, data.config);
  syncNotificationRules(form, data.config);
  bindNotificationForm(form, async () => {
    if (notificationRulesProblem(form)) return;
    await saveNotificationSettings(
      target,
      data.config,
      notificationRuleChanges(data.config, readNotificationRules(form, data.config)),
      {
        hint: 'Close this dialog to see the current settings.',
        saved: closeNotificationForm(form),
      },
    );
  });
}
function notificationHubHeaders(fields) {
  const mode = fields.get('headersMode');
  if (mode === 'clear') return [];
  if (mode !== 'replace') return undefined;
  const lines = String(fields.get('headers') || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw Error('Enter one or more headers to replace the saved values.');
  return lines.map((line) => {
    const colon = line.indexOf(':');
    if (colon < 1 || !line.slice(colon + 1).trim())
      throw Error('Enter each header as a name followed by a colon and a value.');
    return { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() };
  });
}
function notificationHubDestinationOptions(d, data) {
  return `<details class="ux-details notification-options"><summary>More options</summary><div class="notification-form"><label>Only customers with one of these tags<input name="tags" value="${esc(d.customerTags?.join(', '))}" autocomplete="off"><small>Separate several tags with commas. Leave blank for all customers.</small></label><div><label class="automation-check"><input name="limitEvents" type="checkbox" ${d.events ? 'checked' : ''}><span>Only some of the hub events</span></label><div class="notification-checks" id="hub-destination-events">${notificationHubChecks('event', [...new Set(data.eventTypes)], d.events || [], notificationEventLabel)}</div></div><div><label class="automation-check"><input name="limitSeverity" type="checkbox" ${d.severities ? 'checked' : ''}><span>Only some severities</span></label><div class="notification-checks" id="hub-destination-severity">${notificationHubChecks('severity', data.severities, d.severities || [], consoleLabel)}</div></div><fieldset id="hub-webhook-fields" class="notification-form"><legend>Webhook</legend><label>Content<select name="payload"><option value="1">Short text</option><option value="2" ${d.payloadVersion === 2 ? 'selected' : ''}>Text and event details</option></select></label><label class="automation-check"><input type="checkbox" name="signing" ${d.signingEnabled ? 'checked' : ''}><span>Sign requests<small>A new address gets a new signing secret.</small></span></label><label>Headers for authorization<select name="headersMode"><option value="keep">Keep as they are</option><option value="replace">Replace</option><option value="clear">Remove all</option></select><small>${d.authHeaderNames?.length ? `Saved: ${esc(d.authHeaderNames.join(', '))}. A new address removes them.` : 'None saved.'}</small></label><label id="hub-header-input">New headers<textarea name="headers" rows="3" autocomplete="off" spellcheck="false" placeholder="Authorization: …"></textarea><small>One per line. The values are never shown again.</small></label></fieldset></div></details>`;
}
/** @param {HTMLFormElement} form @param {string} transport */
function syncNotificationHubOptions(form, transport) {
  const field = notificationFields(form),
    webhook = /** @type {HTMLFieldSetElement} */ ($('#hub-webhook-fields'));
  webhook.hidden = webhook.disabled = transport !== 'webhook';
  $('#hub-header-input').hidden = field('headersMode').value !== 'replace';
  $('#hub-destination-events').hidden = !field('limitEvents').checked;
  $('#hub-destination-severity').hidden = !field('limitSeverity').checked;
}
/** @param {HTMLFormElement} form @param {BrowserNotificationDestination} d */
function notificationHubDestinationChoices(form, d) {
  const f = new FormData(form),
    tags = notificationHubList(f.get('tags'));
  return {
    customerTags: tags.length || d.customerTags ? tags : undefined,
    events: f.has('limitEvents') ? f.getAll('event') : null,
    severities: f.has('limitSeverity') ? f.getAll('severity') : null,
    ...(f.get('transport') === 'webhook'
      ? {
          payloadVersion:
            d.payloadVersion || f.get('payload') === '2' ? Number(f.get('payload')) : undefined,
          signingEnabled: f.has('signing'),
          authHeaders: notificationHubHeaders(f),
        }
      : {}),
  };
}
function notificationHubCustomersOf(destination) {
  return notificationHubSettings.customers.filter(
    (customer) =>
      !destination.customerTags?.length ||
      destination.customerTags.some((tag) => customer.tags.includes(tag)),
  );
}
async function saveNotificationHubSettings(form, changes) {
  await api(notificationHubPath + '/settings', 'PUT', changes);
  await loadNotificationHub();
  if (form.isConnected) closeModal();
}
function notificationHubRelayForm() {
  const relay = notificationHubSettings.relay;
  modal(
    `<h2>Microsoft 365 sending</h2><p>For the hub’s own email. Use a separate Entra application with the permission Mail.Send for the sender mailbox.</p><form id="hub-relay-form" class="notification-form"><label>Directory ID<input name="directory" value="${esc(relay?.directoryId)}" autocomplete="off" spellcheck="false" required></label><label>Application ID<input name="client" value="${esc(relay?.clientId)}" autocomplete="off" spellcheck="false" required></label><label>Client secret<input type="password" name="secret" maxlength="4096" autocomplete="new-password" placeholder="${relay ? 'Saved' : ''}" ${relay ? '' : 'required'}>${relay ? '<small>Leave blank to keep the saved secret of this application.</small>' : ''}</label><label>Sender mailbox<input type="email" name="sender" value="${esc(relay?.sender)}" autocomplete="off" required></label><p class="error-text" role="alert"></p><div class="dialog-footer">${relay ? '<button type="button" class="footer-secondary danger" id="hub-relay-clear">Remove</button>' : ''}<button type="button" id="hub-relay-cancel">Cancel</button><button class="primary" type="submit">Save</button></div></form>`,
  );
  $('#hub-relay-cancel').onclick = closeModal;
  const form = /** @type {HTMLFormElement} */ ($('#hub-relay-form')),
    field = notificationFields(form);
  bindNotificationForm(form, () =>
    saveNotificationHubSettings(form, {
      relay: {
        type: 'm365',
        directoryId: field('directory').value.trim(),
        clientId: field('client').value.trim(),
        sender: field('sender').value.trim(),
        clientSecret: field('secret').value || undefined,
      },
    }),
  );
  $('#hub-relay-clear')?.addEventListener('click', () =>
    perform(async () => {
      if (
        await confirmAction({
          heading: 'Remove Microsoft 365 sending?',
          description: 'Hub destinations that use it send nothing until it is set up again.',
          confirmLabel: 'Remove',
          destructive: true,
        })
      )
        await saveInDialog(form, () => saveNotificationHubSettings(form, { relay: null }));
    }),
  );
}
function notificationHubAllowlistForm() {
  modal(
    `<h2>Private webhook hosts</h2><p>Webhooks may also reach these hosts, addresses or CIDR ranges in your own network. Teams and Slack always use public addresses.</p><form id="hub-allowlist-form" class="notification-form"><label>Allowed hosts, one per line<textarea name="allowlist" rows="6" spellcheck="false">${esc(notificationHubSettings.privateWebhookAllowlist.join('\n'))}</textarea></label><p class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="hub-allowlist-cancel">Cancel</button><button class="primary" type="submit">Save</button></div></form>`,
  );
  $('#hub-allowlist-cancel').onclick = closeModal;
  const form = /** @type {HTMLFormElement} */ ($('#hub-allowlist-form'));
  bindNotificationForm(form, () =>
    saveNotificationHubSettings(form, {
      privateWebhookAllowlist: notificationHubList(
        notificationFields(form)('allowlist').value,
        /\r?\n/,
      ),
    }),
  );
}
function notificationHubTagsForm() {
  const { customers } = notificationHubSettings;
  modal(
    `<h2>Customer tags</h2><p>A destination with tags gets messages only about customers that have one of them.</p><form id="hub-tags-form" class="notification-form"><label>Customer<select name="customer">${customers.map((customer) => `<option value="${esc(customer.id)}" ${customer.id === tenantId ? 'selected' : ''}>${esc(customer.name)}</option>`).join('')}</select></label><label>Tags<input name="tags" autocomplete="off"><small>Separate several tags with commas.</small></label><p class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="hub-tags-cancel">Cancel</button><button class="primary" type="submit">Save</button></div></form>`,
  );
  $('#hub-tags-cancel').onclick = closeModal;
  const form = /** @type {HTMLFormElement} */ ($('#hub-tags-form')),
    field = notificationFields(form),
    chosen = () => customers.find(({ id }) => id === field('customer').value),
    saved = (customer) => customer?.tags.join(', ') || '';
  let shown = chosen();
  field('tags').value = saved(shown);
  field('customer').onchange = () => {
    if (
      field('tags').value !== saved(shown) &&
      !confirm(`Discard the tags you typed for ${shown.name}?`)
    ) {
      field('customer').value = shown.id;
      return;
    }
    shown = chosen();
    field('tags').value = saved(shown);
  };
  bindNotificationForm(form, async () => {
    const customer = chosen();
    await api(`${notificationHubPath}/customers/${encodeURIComponent(customer.id)}/tags`, 'PUT', {
      expectedDirectoryId: customer.directoryId,
      tags: notificationHubList(field('tags').value),
    });
    await loadNotificationHub();
    if (form.isConnected) closeModal();
  });
}
