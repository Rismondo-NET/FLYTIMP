// Shared by the notifications of one customer and the notification hub: destinations, their dialog
// and test, what is sent and when, and the mail server. A target says whose settings are meant.
/** @typedef {{key: string, hub: boolean, path: string, expected: object, data: () => BrowserNotificationData, current: () => boolean, store: (data: BrowserNotificationData) => void, reload: () => Promise<void>, history: () => string, microsoft365: () => ({sender: string} | null)}} NotificationTarget */
const notificationTransports = {
  smtp: 'Email',
  email: 'Email through Microsoft 365',
  teams: 'Microsoft Teams',
  slack: 'Slack',
  webhook: 'Webhook',
};
const notificationIsMail = (type) => type === 'smtp' || type === 'email';
/** Destinations whose test has no result yet, and how long the page waits for one. */
const notificationTests = new Set(),
  notificationTestSeconds = 90;
/** Rules that are not saved yet, by customer, with the settings they started from. */
const notificationDrafts = new Map();
/** The pages whose rules are being saved. */
const notificationRulesSaving = new Set();
/** The mail server serves every customer, so all views read its state here and nowhere else. */
let notificationMailServer = /** @type {{configured: boolean, sender: string | null}} */ ({
  configured: false,
  sender: null,
});
/** Which request a view came from: requests are counted when they are sent. A copy keeps the number. */
const notificationRequests = new WeakMap();
let notificationRequestCount = 0;
/** @param {BrowserNotificationData} answer @returns {BrowserNotificationData} */
function notificationData(answer) {
  const { mailServer, ...data } = answer;
  if (mailServer) notificationMailServer = mailServer;
  notificationRequests.set(data, notificationRequests.get(answer) || 0);
  return data;
}
/**
 * Sends a request and says whether a newer view arrived while it was under way. Every view that is
 * kept is a new object, so the objects tell. One-time signing secrets come apart from the view, which
 * is kept longer than they may be.
 * @param {Pick<NotificationTarget, 'data'>} target @param {() => Promise<any>} request
 */
async function askNotifications(target, request) {
  const view = target.data(),
    server = notificationMailServer,
    count = ++notificationRequestCount,
    { signingSecrets, ...data } = await request();
  notificationRequests.set(data, count);
  return {
    data,
    signingSecrets,
    overtaken: target.data() !== view || notificationMailServer !== server,
  };
}
/**
 * The one way the settings are read. An older answer never replaces a newer one: it is read again,
 * and in the end the newer one stays.
 * @param {Pick<NotificationTarget, 'data' | 'path'>} target @returns {Promise<BrowserNotificationData>}
 */
async function readNotifications(target) {
  for (let turn = 1; ; turn++) {
    const { data, overtaken } = await askNotifications(target, () => api(target.path));
    if (!overtaken) return data;
    if (turn === 3) return target.data() || data;
  }
}
/** Draws the page after an answer; the keyboard stays on the button it was on. */
function redrawNotifications() {
  const { id } = document.activeElement || {};
  render();
  if (id && document.activeElement === document.body) document.getElementById(id)?.focus();
}
/** For a keyboard that is nowhere, because the button it was on is gone. */
function focusNotificationDestination(id) {
  if (document.activeElement === document.body)
    /** @type {HTMLElement | null} */ (
      document.querySelector(`[data-notification-edit="${CSS.escape(id)}"]`)
    )?.focus();
}
/** @param {BrowserNotificationDestination} d */
const notificationCanSend = (d) =>
  d.type === 'smtp' ? notificationMailServer.configured : d.configured;

function notificationWhenText(config) {
  const { digest, quietHours: quiet, criticalOverride, timezone } = config;
  return (
    (digest.enabled
      ? `Messages are sent together, once a day at ${digest.time}`
      : 'Messages are sent at once') +
    (quiet.enabled ? `, but not between ${quiet.start} and ${quiet.end}` : '') +
    (criticalOverride && (digest.enabled || quiet.enabled)
      ? '. Critical ones are sent at once anyway'
      : '') +
    `. Time zone ${timezone}.`
  );
}
function notificationHeadMarkup(config, editable) {
  const inUse = config.destinations.filter((d) => d.enabled),
    usable = inUse.some(notificationCanSend),
    missing = 'No destination can send yet. The list below says what is missing.';
  const [text, action] = config.enabled
    ? [
        usable ? notificationWhenText(config) : missing,
        '<button type="button" id="notification-switch">Turn off</button>',
      ]
    : !config.destinations.length
      ? [
          'To turn them on, first add where they should go: email, Teams, Slack or a webhook.',
          '<button type="button" id="notification-add" class="primary">Add destination</button>',
        ]
      : usable
        ? [
            'Nothing is sent until you turn them on. A test works anyway.',
            '<button type="button" id="notification-switch" class="primary">Turn on</button>',
          ]
        : [inUse.length ? missing : 'Every destination is off. Turn one on first.', ''];
  // Without rights to change them, the panel below says when messages are sent.
  const about = editable
    ? text
    : config.enabled
      ? usable
        ? ''
        : missing
      : 'An administrator can turn them on.';
  return `<section class="panel"><div class="panel-title"><div class="panel-title-copy"><h2>Notifications are ${config.enabled ? 'on' : 'off'}</h2>${about ? `<p>${esc(about)}</p>` : ''}</div>${editable && action ? `<div class="actions">${action}</div>` : ''}</div></section>`;
}
/** The edit dialog lists every recipient; whoever cannot open it reads them all here. */
function notificationTargetText(d, editable) {
  if (!notificationIsMail(d.type)) return d.host || '';
  if (!editable) return (d.recipients || []).join(', ');
  const [first = '', ...others] = d.recipients || [];
  return first + (others.length ? ` and ${consoleCount(others.length, 'other')}` : '');
}
/** @param {NotificationTarget} target @param {BrowserNotificationDestination} d */
function notificationStateMarkup(target, d) {
  const chip = (tone, label, note = '') =>
    `<span class="status-chip ${tone}">${label}</span>${note ? `<small>${esc(note)}</small>` : ''}`;
  if (!d.enabled) return chip('neutral', 'Off');
  if (notificationTests.has(target.key + ':' + d.id))
    return chip('info', 'Testing', `This can take up to ${notificationTestSeconds} seconds.`);
  if (!notificationCanSend(d))
    return d.type !== 'smtp'
      ? chip('warning', 'Not set up', 'Microsoft 365 sending is not set up.')
      : currentUser.role === 'admin'
        ? chip('warning', 'No mail server') +
          '<small><button type="button" data-notification-mail-server>Set up mail server</button></small>'
        : chip('warning', 'No mail server', 'Nothing is sent until one is set up.');
  const last = target
    .data()
    .history.find(
      (row) =>
        row.current &&
        row.destinationId === d.id &&
        (['accepted', 'failed'].includes(row.status) || (row.status === 'pending' && row.error)),
    );
  if (!last) return chip('neutral', 'Not used yet');
  const what = last.eventType === 'test' ? 'Test' : 'Last message';
  if (last.status === 'accepted')
    return last.detail
      ? chip('warning', 'Works in part', last.detail)
      : chip('good', 'Works', `${what} accepted ${agoPhrase(last.acceptedAt)}`);
  return last.status === 'failed'
    ? chip(
        'critical',
        'Last delivery failed',
        `${String(last.error).replace(/\.$/, '')} · ${agoPhrase(last.finalizedAt)}`,
      )
    : chip('warning', 'Trying again', last.error);
}
/** @param {NotificationTarget} target @param {boolean} editable */
function notificationDestinationsMarkup(target, editable) {
  const { config } = target.data(),
    testable = currentUser.role !== 'viewer';
  const rows = config.destinations.map((d) => {
    const attribute = (name) => `data-notification-${name}="${esc(d.id)}"`,
      actions = [
        testable && d.enabled && notificationCanSend(d)
          ? `<button type="button" ${attribute('test')} aria-label="Send test to ${esc(d.name)}">Send test</button>`
          : '',
        editable
          ? `<button type="button" id="notification-edit-${esc(d.id)}" ${attribute('edit')} aria-label="Edit ${esc(d.name)}">Edit</button>` +
            consoleRowMenu(
              'notification-menu-' + d.id,
              d.name,
              `<button type="button" ${attribute('toggle')}>Turn ${d.enabled ? 'off' : 'on'}</button>${d.signingEnabled ? `<button type="button" ${attribute('rotate')}>Rotate signing secret</button>` : ''}<button type="button" class="danger" data-menu-destructive ${attribute('remove')}>Remove</button>`,
              true,
            )
          : '',
      ].join('');
    return `<tr><td><strong>${esc(d.name)}</strong></td><td>${esc(notificationTransports[d.type] || d.type)}<small>${esc(notificationTargetText(d, editable))}</small></td>${
      target.hub
        ? `<td>${esc(d.customerTags?.length ? `Tagged ${d.customerTags.join(', ')}` : 'All customers')}<small>${esc(
            [
              d.events ? consoleCount(d.events.length, 'selected event') : 'All hub events',
              ...(d.severities ? [d.severities.map(consoleLabel).join(', ') || 'No severity'] : []),
            ].join(' · '),
          )}</small></td>`
        : ''
    }<td data-notification-state="${esc(d.id)}" aria-live="polite">${notificationStateMarkup(target, d)}</td>${testable ? `<td>${actions}</td>` : ''}</tr>`;
  });
  const headings = [
    'Name',
    'Sends to',
    ...(target.hub ? ['About'] : []),
    'State',
    ...(testable ? ['Actions'] : []),
  ];
  return `<section class="panel"><div class="panel-title"><h2>Destinations</h2>${editable ? '<div class="actions"><button type="button" id="notification-add">Add destination</button></div>' : ''}</div><div class="table-wrap"><table class="${testable ? 'admin-trailing-table ' : ''}automation-table notification-destinations"><thead><tr>${headings.map((label) => `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div></section>`;
}
/** One setting with its current value; without a button it is only read. */
function notificationSettingRow(name, value, id = '', label = '', about = name.toLowerCase()) {
  return `<div class="notification-setting"><div><h2>${esc(name)}</h2><p>${esc(value)}</p></div>${id ? `<button type="button" id="${id}" aria-label="${esc(label)} ${esc(about)}">${esc(label)}</button>` : ''}</div>`;
}
function notificationMailServerText() {
  return notificationMailServer.configured
    ? `Sends as ${notificationMailServer.sender}, for all customers.`
    : 'Not set up. With your own mail server, email needs no Microsoft 365 permission.';
}

/** @param {BrowserNotificationDestination} d */
function notificationDestinationInput({ configured, host, authHeaderNames, ...d }) {
  return d;
}
/** @param {any} config What is sent and when, as fields that are compared one by one. */
const notificationRuleParts = ({ events, timezone, digest, quietHours, criticalOverride }) => [
  ...events.map((type) => ['event:' + type, true]),
  ['timezone', timezone],
  ['digest', { enabled: digest.enabled, time: digest.time }],
  ['quietHours', { enabled: quietHours.enabled, start: quietHours.start, end: quietHours.end }],
  ['criticalOverride', criticalOverride],
];
/** @param {any} config @returns {Map<string, any>} */
const notificationParts = (config) =>
  new Map([
    ['enabled', config.enabled],
    ...notificationRuleParts(config),
    // Whether it can send depends on the mail server, not on this destination.
    ...config.destinations.map(({ configured, ...d }) => ['destination:' + d.id, d]),
  ]);
const notificationPartNames = {
  enabled: 'whether notifications are on',
  timezone: 'the time zone',
  digest: 'how often messages are sent',
  quietHours: 'the quiet hours',
  criticalOverride: 'the rule for critical messages',
};
const sameNotificationPart = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** The fields in which `rules` differ from `base`; one that is gone has no value. */
function notificationRuleChanges(base, rules) {
  const from = new Map(notificationRuleParts(base)),
    to = new Map(notificationRuleParts(rules));
  return new Map(
    [...new Set([...from.keys(), ...to.keys()])]
      .filter((part) => !sameNotificationPart(from.get(part), to.get(part)))
      .map((part) => [part, to.get(part)]),
  );
}
/**
 * The one way this page and the hub save. The changed fields go into the settings as they are now,
 * so everything someone else saved meanwhile stays. If both changed the same field, nothing is
 * saved. The server refuses the result if the settings change once more on the way.
 * @param {NotificationTarget} target @param {any} base the settings the person looked at
 * @param {Map<string, any>} changes the fields to set, or to remove if they have no value
 * @param {{hint?: string, saved?: () => void}} [options] `saved` runs as soon as the server has it;
 * a dialog closes itself there, because another one can be open by then
 */
async function saveNotificationSettings(
  target,
  base,
  changes,
  { hint = 'The page shows the current settings now.', saved = () => {} } = {},
) {
  const session = startupGeneration,
    live = await readNotifications(target);
  if (!target.current() || session !== startupGeneration) return false;
  const seen = notificationParts(base),
    parts = notificationParts(live.config),
    conflicts = [];
  for (const [part, value] of changes) {
    const now = parts.get(part);
    if (!sameNotificationPart(now, seen.get(part)) && !sameNotificationPart(now, value))
      conflicts.push(notificationPartNames[part] || `“${(now || seen.get(part) || value).name}”`);
    if (value === undefined) parts.delete(part);
    else parts.set(part, value);
  }
  const under = (prefix) => [...parts].filter(([part]) => part.startsWith(prefix)),
    destinations = under('destination:').map(([, d]) => notificationDestinationInput(d));
  if (!conflicts.length && parts.get('enabled') && !destinations.some((d) => d.enabled))
    conflicts.push('the destinations');
  if (conflicts.length) {
    target.store(live);
    render();
    throw Error(
      `Someone else also changed ${new Intl.ListFormat('en').format(conflicts)}. Nothing was saved. ${hint}`,
    );
  }
  const { data, signingSecrets, overtaken } = await askNotifications(target, () =>
    api(target.path + '/config', 'PUT', {
      ...target.expected,
      version: live.version,
      enabled: parts.get('enabled'),
      events: under('event:').map(([part]) => part.slice('event:'.length)),
      timezone: parts.get('timezone'),
      digest: parts.get('digest'),
      quietHours: parts.get('quietHours'),
      criticalOverride: parts.get('criticalOverride'),
      destinations,
    }),
  );
  if (session !== startupGeneration) return false;
  saved();
  // A new signing secret is shown only this once, even if the page was left meanwhile.
  if (signingSecrets && Object.keys(signingSecrets).length)
    showNotificationSigningSecrets(signingSecrets, data.config.destinations);
  let view = data;
  if (overtaken)
    try {
      view = await readNotifications(target);
    } catch {
      // It is saved all the same. What arrived meanwhile stays only if it surely contains the save:
      // it was asked for later and no longer has the version that the save replaced.
      const kept = target.data();
      // The mail server is not part of the save.
      data.mailServer = undefined;
      view =
        notificationRequests.get(kept) > notificationRequests.get(data) &&
        kept.version !== live.version
          ? kept
          : data;
    }
  target.store(view);
  if (!target.current() || session !== startupGeneration) return false;
  render();
  for (const id of Object.keys(signingSecrets || {})) focusNotificationDestination(id);
  return !signingSecrets;
}

/**
 * The one way a dialog saves. Until the answer is there it can be neither left nor changed, so no
 * other dialog and no other entries can meet the answer. Its errors stay in the dialog.
 * @param {HTMLFormElement} form @param {() => any} work checks the entries before its first request
 */
async function saveInDialog(form, work) {
  if (form.inert) return;
  const error = form.querySelector('.error-text');
  error.textContent = '';
  const saving = (async () => work())(),
    // The control that was used, or the field that `work` complained about.
    focused = /** @type {HTMLElement | null} */ (document.activeElement);
  let problem = '';
  form.inert = true;
  lockModal(true);
  try {
    await saving;
  } catch (caughtError) {
    problem = /** @type {Error} */ (caughtError).message;
  }
  form.inert = false;
  if (!form.isConnected) return;
  lockModal(false);
  error.textContent = problem;
  if ($('#modal').open) focused?.focus();
}
function bindNotificationForm(form, work) {
  form.onsubmit = (event) => {
    event.preventDefault();
    return saveInDialog(form, work);
  };
}
/** @param {HTMLFormElement} form @returns {(name: string) => HTMLInputElement} */
const notificationFields = (form) => (name) =>
  /** @type {HTMLInputElement} */ (form.elements.namedItem(name));

/** What a dialog calls once its entries are saved; it leaves alone what was opened since. */
function closeNotificationForm(form) {
  return () => {
    if (form.isConnected) closeModal();
  };
}

/**
 * @param {NotificationTarget} target @param {any} base the settings on the page, with `saved` in them
 * @param {BrowserNotificationDestination} [saved]
 */
function openNotificationDestination(target, base, saved) {
  const data = target.data();
  if (!saved && base.destinations.length >= 10)
    return toast('Ten destinations are the limit. Remove one first.', true);
  const d = saved || { id: 'destination-' + Date.now(), name: '', enabled: true },
    admin = currentUser.role === 'admin';
  const choice = (name, value, label, note = '') =>
    `<label class="automation-check"><input type="radio" name="${name}" value="${value}" required><span>${label}${note ? `<small>${esc(note)}</small>` : ''}</span></label>`;
  modal(
    `<h2>${saved ? `Edit ${esc(d.name)}` : 'Add destination'}</h2><form id="notification-destination" class="notification-form"><fieldset class="notification-choice"><legend>Where should messages go?</legend>${choice('transport', 'mail', 'Email')}${choice('transport', 'teams', 'Teams')}${choice('transport', 'slack', 'Slack')}${choice('transport', 'webhook', 'Webhook')}</fieldset><div id="notification-destination-fields" class="notification-form" hidden><label>Name<input name="name" maxlength="80" value="${esc(d.name)}" placeholder="For example IT operations" autocomplete="off" required></label><label data-notification-for="mail">Recipients<input name="recipients" value="${esc(d.recipients?.join(', '))}" placeholder="name@example.com" autocomplete="off" spellcheck="false"><small>Separate several addresses with commas.</small></label><div id="notification-send-with" class="notification-form" data-notification-for="mail"></div><label data-notification-for="url">Address<input name="url" type="password" autocomplete="new-password" maxlength="4096"><small id="notification-url-note"></small></label>${target.hub ? notificationHubDestinationOptions(d, data) : ''}</div><p class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="notification-destination-cancel">Cancel</button><button type="submit" class="primary">${saved ? 'Save' : 'Add destination'}</button></div></form>`,
  );
  const form = /** @type {HTMLFormElement} */ ($('#notification-destination')),
    field = notificationFields(form);
  let via = saved && notificationIsMail(d.type) ? d.type : '',
    sender = d.sender || '';
  // Only ways that work are offered, and the one this destination already uses.
  const ways = () =>
    ['smtp', 'email'].filter(
      (type) =>
        d.type === type ||
        (type === 'smtp' ? notificationMailServer.configured : target.microsoft365()),
    );
  const drawSendWith = () => {
    const mailServer = notificationMailServer,
      offered = ways(),
      relay = target.microsoft365();
    if (!offered.includes(via)) via = offered[0] || '';
    const note = {
      smtp: mailServer.configured ? `As ${mailServer.sender}` : 'Not set up',
      email: target.hub
        ? relay
          ? `As ${relay.sender}`
          : 'Not set up'
        : 'From a mailbox of this customer',
    };
    $('#notification-send-with').innerHTML =
      (offered.length > 1
        ? `<fieldset class="notification-choice"><legend>Send with</legend>${choice('via', 'smtp', 'Mail server', note.smtp)}${choice('via', 'email', 'Microsoft 365', note.email)}</fieldset>`
        : via === 'smtp' && mailServer.configured
          ? `<p class="muted">Sent by the mail server as ${esc(mailServer.sender)}.</p>`
          : target.hub && via === 'email' && relay
            ? `<p class="muted">Sent with Microsoft 365 as ${esc(relay.sender)}.</p>`
            : '') +
      (via === 'email' && !target.hub
        ? `<label>Sender mailbox<input name="sender" type="email" value="${esc(sender)}" placeholder="flytimp@example.com" autocomplete="off" required><small>A mailbox in Exchange Online. The app registration needs the permission Mail.Send.</small></label>`
        : '') +
      (mailServer.configured
        ? ''
        : `<div class="notification-hint"><p>${via === 'email' ? 'Or send through your own mail server.' : 'Email needs a mail server.'}</p>${admin ? '<button type="button" id="notification-setup-mail-server">Set up mail server</button>' : '<p>An administrator can set it up on the Notifications page.</p>'}</div>`);
    if (offered.length > 1) field('via').value = via;
    $('#notification-setup-mail-server')?.addEventListener('click', () =>
      perform(() =>
        openMailServer(target, (configured) => {
          if (configured) via = 'smtp';
          drawSendWith();
          sync();
          ($('#notification-setup-mail-server') || field('recipients')).focus();
        }),
      ),
    );
  };
  const sync = () => {
    const transport = field('transport').value,
      mail = transport === 'mail',
      keepsUrl = transport === d.type && d.configured;
    $('#notification-destination-fields').hidden = !transport;
    form.querySelectorAll('[data-notification-for]').forEach((element) => {
      const part = /** @type {HTMLElement} */ (element);
      part.hidden = (part.dataset.notificationFor === 'mail') !== mail;
    });
    field('recipients').required = mail;
    field('url').required = !!transport && !mail && !keepsUrl;
    field('url').placeholder = keepsUrl ? 'Saved. Leave blank to keep it' : 'https://…';
    $('#notification-url-note').textContent =
      (keepsUrl ? `Saved for ${d.host}. ` : '') +
      (transport === 'teams'
        ? 'From a Teams workflow that posts to a channel when it receives a webhook request.'
        : transport === 'slack'
          ? 'The incoming webhook of a Slack app.'
          : `HTTPS address on port 443, public${target.hub ? ' or in a private network you allowed' : ''}. It is stored encrypted and never shown again.`);
    const mailbox = field('sender');
    if (mailbox) mailbox.disabled = !mail;
    if (target.hub) syncNotificationHubOptions(form, transport);
  };
  form.onchange = (event) => {
    if (/** @type {HTMLInputElement} */ (event.target).name === 'via') {
      via = field('via').value;
      drawSendWith();
      /** @type {HTMLInputElement} */ (form.querySelector('[name=via]:checked')).focus();
    }
    sync();
  };
  form.oninput = () => (sender = field('sender')?.value ?? sender);
  drawSendWith();
  if (saved) field('transport').value = notificationIsMail(d.type) ? 'mail' : d.type;
  sync();
  $('#notification-destination-cancel').onclick = closeModal;
  bindNotificationForm(form, async () => {
    const mail = field('transport').value === 'mail',
      type = mail ? via : field('transport').value,
      recipients = notificationHubList(field('recipients').value, /[,;\s]+/),
      wrong = recipients.find((entry) => !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(entry));
    if (mail && wrong)
      return reportFieldProblem(field('recipients'), `“${wrong}” is not an email address.`);
    if (mail && !type) throw Error('Email needs a mail server. Set it up first.');
    const url = field('url').value.trim();
    if (!mail && url && !/^https:\/\//i.test(url))
      return reportFieldProblem(
        field('url'),
        'Enter the complete address, starting with https://.',
      );
    const value = {
      id: d.id,
      name: field('name').value.trim(),
      type,
      enabled: d.enabled,
      ...(mail
        ? { recipients, ...(type === 'email' && !target.hub ? { sender: sender.trim() } : {}) }
        : { url: url || undefined }),
      ...(target.hub ? notificationHubDestinationChoices(form, d) : {}),
    };
    if (
      (await saveNotificationSettings(target, base, new Map([['destination:' + d.id, value]]), {
        hint: 'Close this dialog to see the current settings.',
        saved: closeNotificationForm(form),
      })) &&
      value.enabled &&
      !$('#modal').open
    )
      offerNotificationTest(target, d.id, true);
  });
}
/** The hub tests for one customer; a customer page asks only right after saving.
 * @param {NotificationTarget} target @param {string} id @param {boolean} [saved] */
function offerNotificationTest(target, id, saved = false) {
  const d = target.data().config.destinations.find((row) => row.id === id);
  if (!d || !notificationCanSend(d)) return;
  if (!target.hub && !saved) return perform(() => sendNotificationTest(target, d));
  const customers = target.hub ? notificationHubCustomersOf(d) : [],
    possible = !target.hub || customers.length > 0;
  modal(
    `<h2>${saved ? `${esc(d.name)} is saved` : `Test ${esc(d.name)}`}</h2><form id="notification-test"><p>${possible ? 'Send a test message to see whether it arrives.' : 'No customer has a tag of this destination, so there is nothing to test yet.'}</p>${customers.length ? `<label>For customer<select name="customer">${customers.map((customer) => `<option value="${esc(customer.id)}" ${customer.id === tenantId ? 'selected' : ''}>${esc(customer.name)}</option>`).join('')}</select></label>` : ''}<p class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="notification-test-cancel">${saved ? 'Not now' : 'Cancel'}</button>${possible ? '<button type="submit" class="primary">Send test</button>' : ''}</div></form>`,
  );
  $('#notification-test-cancel').onclick = closeModal;
  const form = /** @type {HTMLFormElement} */ ($('#notification-test'));
  if (possible)
    bindNotificationForm(form, async () => {
      const chosen = notificationFields(form)('customer')?.value;
      await sendNotificationTest(
        target,
        d,
        customers.find((customer) => customer.id === chosen),
      );
      if (!form.isConnected) return;
      closeModal();
      focusNotificationDestination(d.id);
    });
}
/**
 * Asks for a test of `d` as the person sees it. The server refuses it when it has other settings than
 * this page. Then they are read, and the test is sent only if this destination is still the same.
 * Otherwise there is no answer: the page shows what it is now, to look at and to test again.
 */
async function requestNotificationTest(target, d, customer) {
  const same = ({ config }) =>
    sameNotificationPart(
      notificationParts(config).get('destination:' + d.id),
      notificationParts({ ...config, destinations: [d] }).get('destination:' + d.id),
    );
  let view = target.data();
  for (let turn = 1; ; turn++) {
    if (!same(view)) {
      if (target.current()) {
        target.store(view);
        redrawNotifications();
      }
      toast(
        `“${d.name}” was changed in the meantime, so no test was sent. The page shows the current settings now.`,
      );
      return;
    }
    const { version } = view;
    try {
      return await askNotifications(target, () =>
        api(target.path + '/test', 'POST', {
          ...target.expected,
          destinationId: d.id,
          version,
          ...(customer ? { tenantId: customer.id, expectedDirectoryId: customer.directoryId } : {}),
        }),
      );
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);
      if (error.code !== 'NOTIFICATIONS_CHANGED' || turn === 3) throw error;
      view = await readNotifications(target);
    }
  }
}
/** Queues the test and follows it until its result stands in the row and in the history. */
async function sendNotificationTest(target, d, customer) {
  const answer = await requestNotificationTest(target, d, customer);
  if (!answer) return;
  const { data, overtaken } = answer,
    queued = data.history.find((row) => row.destinationId === d.id && row.eventType === 'test')?.id,
    view = overtaken ? await readNotifications(target) : data;
  if (!target.current()) return;
  storeNotificationTest(target, view);
  followNotificationTest(target, d, queued).catch(() => {});
}
/** An answer to a test also brings the settings. If they changed, the page is drawn with them. */
function storeNotificationTest(target, data) {
  const drawn = () =>
      JSON.stringify([{ ...target.data(), history: 0, pendingDigest: 0 }, notificationMailServer]),
    before = drawn();
  target.store(data);
  if (drawn() !== before) redrawNotifications();
}
/** Draws only what a test changes: the page may hold entries and the keyboard focus. */
function showNotificationTest(target, d) {
  if (!target.current()) return;
  const cell = document.querySelector(`[data-notification-state="${CSS.escape(d.id)}"]`),
    row = target.data().config.destinations.find(({ id }) => id === d.id),
    history = $('#notification-history');
  if (cell && row) cell.innerHTML = notificationStateMarkup(target, row);
  if (!history) return;
  history.innerHTML = target.history();
  uxTables($('#main'));
}
async function followNotificationTest(target, d, queued) {
  const key = target.key + ':' + d.id,
    end = Date.now() + notificationTestSeconds * 1000;
  notificationTests.add(key);
  showNotificationTest(target, d);
  let finished = false;
  try {
    while (!finished && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (!target.current()) return;
      const data = await readNotifications(target),
        row = data.history.find(({ id }) => id === queued);
      finished = !row || !['pending', 'sending'].includes(row.status) || !!row.error;
      if (target.current() && (finished || Date.now() >= end)) storeNotificationTest(target, data);
    }
  } finally {
    notificationTests.delete(key);
    showNotificationTest(target, d);
    if (!finished && target.current())
      toast('The test is still waiting. Its result will be in the delivery history.');
  }
}
/** @param {NotificationTarget} target */
function bindNotificationDestinations(target) {
  const { config } = target.data(),
    each = (name, run) =>
      document.querySelectorAll(`[data-notification-${name}]`).forEach((element) => {
        const button = /** @type {HTMLButtonElement} */ (element);
        button.onclick = () =>
          run(
            config.destinations.find(
              (d) => d.id === button.getAttribute(`data-notification-${name}`),
            ),
          );
      });
  $('#notification-add')?.addEventListener('click', () =>
    openNotificationDestination(target, config),
  );
  $('#notification-switch')?.addEventListener('click', () =>
    perform(() =>
      saveNotificationSettings(target, config, new Map([['enabled', !config.enabled]])),
    ),
  );
  document.querySelectorAll('[data-notification-mail-server]').forEach((element) => {
    /** @type {HTMLButtonElement} */ (element).onclick = () =>
      perform(() => openMailServer(target));
  });
  each('edit', (d) => openNotificationDestination(target, config, d));
  each('test', (d) => offerNotificationTest(target, d.id));
  each('rotate', (d) => rotateNotificationSecret(target, d));
  const change = async (d, value, { heading, description, confirmLabel }) => {
    const last =
      config.enabled &&
      d.enabled &&
      !value?.enabled &&
      config.destinations.filter((row) => row.enabled).length === 1;
    if (
      (last || !value) &&
      !(await confirmAction({
        heading,
        description:
          description +
          (last ? ' It is the only one in use, so notifications are turned off.' : ''),
        confirmLabel,
        destructive: true,
      }))
    )
      return;
    await saveNotificationSettings(
      target,
      config,
      new Map([
        ['destination:' + d.id, value],
        ...(last ? [/** @type {[string, any]} */ (['enabled', false])] : []),
      ]),
    );
  };
  each('toggle', (d) =>
    perform(() =>
      change(
        d,
        { ...d, enabled: !d.enabled },
        {
          heading: `Turn off ${d.name}?`,
          description: 'Messages that are still waiting for it are cancelled.',
          confirmLabel: 'Turn off',
        },
      ),
    ),
  );
  each('remove', (d) =>
    perform(() =>
      change(d, undefined, {
        heading: `Remove ${d.name}?`,
        description: 'Nothing is sent there any more, and waiting messages are cancelled.',
        confirmLabel: 'Remove destination',
      }),
    ),
  );
}
async function rotateNotificationSecret(target, d) {
  let before = target.data();
  return perform(async () => {
    if (
      !(await confirmAction({
        heading: `Rotate the signing secret of ${d.name}?`,
        description: 'The receiver needs the new secret to check the next messages.',
        confirmLabel: 'Rotate secret',
        destructive: true,
      })) ||
      !target.current()
    )
      return;
    const session = startupGeneration;
    const rotate = () =>
      /** @type {Promise<{signingSecret:string,version:string,revision:string}>} */ (
        api(
          `${target.path}/destinations/${encodeURIComponent(d.id)}/rotate-signing-secret`,
          'POST',
          { ...target.expected, version: before.version },
        ).catch(async (caught) => {
          const error = /** @type {BrowserServiceError} */ (caught);
          if (error.code === 'NOTIFICATIONS_CHANGED' || (error.status >= 400 && error.status < 500))
            throw error;
          // Only read after an uncertain submission. Replaying could rotate twice.
          const live = await readNotifications(target).catch(() => null);
          if (live && session === startupGeneration && target.current()) {
            target.store(live);
            render();
          }
          throw Object.assign(
            Error(
              'It is unknown whether the signing secret changed. Rotate again to get a valid secret.',
            ),
            { about: error.about },
          );
        })
      );
    let answer;
    try {
      answer = await rotate();
    } catch (caught) {
      if (/** @type {BrowserServiceError} */ (caught).code !== 'NOTIFICATIONS_CHANGED')
        throw caught;
      before = await readNotifications(target);
      if (session !== startupGeneration || !target.current()) return;
      target.store(before);
      render();
      const current = before.config.destinations.find((row) => row.id === d.id);
      if (!sameNotificationPart(current, d)) {
        toast(`“${d.name}” changed. Review the current destination before rotating again.`);
        return;
      }
      answer = await rotate();
    }
    const { signingSecret, version, revision } = answer;
    if (session !== startupGeneration) return;
    const current = target.data();
    if (current?.version === before.version) {
      const destinations = current.config.destinations.map((row) =>
        row.id === d.id ? { ...row, revision } : row,
      );
      target.store({ ...current, version, config: { ...current.config, destinations } });
      if (target.current()) render();
    }
    showNotificationSigningSecrets({ [d.id]: signingSecret }, [d]);
  });
}

// What is sent and when.
function notificationGroups(eventTypes) {
  const known = notificationEventGroups.map((group) => ({
      ...group,
      types: Object.keys(group.events).filter((type) => eventTypes.includes(type)),
    })),
    others = [...new Set(eventTypes)].filter(
      (type) => !known.some(({ types }) => types.includes(type)),
    );
  return [...known, { name: 'Other', note: '', types: others }].filter(({ types }) => types.length);
}
const notificationPreviewButton =
  '<div class="actions"><button type="button" id="notification-preview">Preview email</button></div>';
/** @param {BrowserNotificationData} data @param {any} rules @param {boolean} digest */
function notificationRulesFields(data, rules, digest) {
  const critical = (type) =>
      data.criticalEvents?.[type]
        ? ` <span class="notification-critical">${esc(data.criticalEvents[type])}</span>`
        : '',
    timeField = (name, value, label) =>
      `<input name="${name}" type="time" value="${esc(value)}" aria-label="${label}">`;
  const what = notificationGroups(data.eventTypes)
    .map(
      ({ name, note, types }, index) =>
        `<div class="automation-area" role="group" aria-labelledby="notification-group-${index}"><div><span id="notification-group-${index}">${esc(name)}</span><small>${esc(note)}</small></div><div class="automation-area-actions">${types.map((type) => `<label class="automation-check"><input type="checkbox" name="events" value="${esc(type)}" ${rules.events.includes(type) ? 'checked' : ''}><span>${esc(notificationEventLabel(type))}${critical(type)}</span></label>`).join('')}</div></div>`,
    )
    .join('');
  const when = `${
    digest
      ? `<div role="radiogroup" aria-label="How often"><label class="automation-check"><input type="radio" name="digest" value="" ${rules.digest.enabled ? '' : 'checked'}><span>At once</span></label><div class="notification-line"><label class="automation-check"><input type="radio" name="digest" value="daily" ${rules.digest.enabled ? 'checked' : ''}><span>Together, once a day</span></label><span data-notification-when="digest">at ${timeField('digestTime', rules.digest.time, 'Time of the daily digest')}</span></div></div>`
      : ''
  }<div class="notification-line"><label class="automation-check"><input type="checkbox" name="quiet" ${rules.quietHours.enabled ? 'checked' : ''}><span>Quiet hours</span></label><span data-notification-when="quiet">from ${timeField('quietStart', rules.quietHours.start, 'Quiet hours start')} to ${timeField('quietEnd', rules.quietHours.end, 'Quiet hours end')}</span></div><label class="automation-check" data-notification-when="held"><input type="checkbox" name="criticalOverride" ${rules.criticalOverride ? 'checked' : ''}><span>Critical ones are sent at once anyway</span></label>${timezonePicker(rules.timezone, 'notification-timezone', 'Time zone')}`;
  return `<div class="notification-rules"><section aria-labelledby="notification-what"><div class="panel-title"><h2 id="notification-what">What is sent</h2>${digest ? notificationPreviewButton : ''}</div>${what}</section><section aria-labelledby="notification-when"><div class="panel-title"><h2 id="notification-when">When</h2></div>${when}</section></div>`;
}
/** Times that are not asked for keep their saved value. @param {HTMLFormElement} form */
function readNotificationRules(form, base) {
  const field = notificationFields(form),
    quiet = field('quiet').checked,
    daily = field('digest')?.value === 'daily',
    time = (name, asked, saved) => field(name).value || (asked ? '' : saved);
  return {
    timezone: field('timezone').value,
    events: /** @type {HTMLInputElement[]} */ ([
      ...form.querySelectorAll('[name=events]:checked'),
    ]).map(({ value }) => value),
    digest: field('digest')
      ? { enabled: daily, time: time('digestTime', daily, base.digest.time) }
      : base.digest,
    quietHours: {
      enabled: quiet,
      start: time('quietStart', quiet, base.quietHours.start),
      end: time('quietEnd', quiet, base.quietHours.end),
    },
    criticalOverride: field('criticalOverride').checked,
  };
}
/** @param {HTMLFormElement} form */
function syncNotificationRules(form, base) {
  const rules = readNotificationRules(form, base),
    shown = {
      digest: rules.digest.enabled,
      quiet: rules.quietHours.enabled,
      held: rules.digest.enabled || rules.quietHours.enabled,
    };
  form.querySelectorAll('[data-notification-when]').forEach((element) => {
    const part = /** @type {HTMLElement} */ (element);
    part.hidden = !shown[part.dataset.notificationWhen];
    for (const input of part.querySelectorAll('input')) {
      input.required = input.type === 'time';
      // A half entered time that is not shown must not stop the form.
      input.disabled = part.hidden;
    }
  });
  return rules;
}
/** What the browser cannot check by itself. @param {HTMLFormElement} form */
function notificationRulesProblem(form) {
  const field = notificationFields(form);
  if (!field('quiet').checked || field('quietStart').value !== field('quietEnd').value)
    return false;
  reportFieldProblem(field('quietEnd'), 'Choose another time than the start.', [
    field('quietStart'),
  ]);
  return true;
}
/** The rules as a form for administrators, and as text for everyone else. */
function notificationRulesPanel(data, editable) {
  if (editable) {
    const rules = notificationDrafts.get(notificationScopeKey())?.rules || data.config;
    return `<section class="panel"><form id="notification-config">${notificationRulesFields(data, rules, true)}<div class="settings-save actions"><p id="notification-save-error" class="error-text" role="alert"></p><button type="button" id="notification-discard" class="link-button">Discard changes</button><button type="submit" class="primary">Save changes</button></div></form></section>`;
  }
  const facts = [
    ...notificationGroups(data.config.events).map(({ name, types }) => [
      name,
      types.map(notificationEventLabel).join(', '),
    ]),
    ...(data.config.events.length ? [] : [['Events', 'No event is selected.']]),
    ['When', notificationWhenText(data.config)],
  ];
  return `<section class="panel"><div class="panel-title"><h2>What is sent and when</h2>${notificationPreviewButton}</div><dl class="status-facts">${facts.map(([name, text]) => `<div><dt>${esc(name)}</dt><dd>${esc(text)}</dd></div>`).join('')}</dl></section>`;
}
/** @param {NotificationTarget} target */
function bindNotificationRulesForm(target) {
  const form = /** @type {HTMLFormElement | null} */ ($('#notification-config'));
  if (!form) return;
  // A draft keeps the settings it started from, even when newer ones were read since.
  const base = notificationDrafts.get(target.key)?.base || target.data().config,
    save = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')),
    discard = $('#notification-discard');
  bindTimezonePicker(form, target.data().timezones);
  // While the rules are saved nothing can be entered that the answer would discard.
  form.inert = notificationRulesSaving.has(target.key);
  const changed = () => {
    const rules = syncNotificationRules(form, base),
      changes = notificationRuleChanges(base, rules);
    // The page is drawn again after a change of a destination; this keeps the entries.
    if (changes.size) notificationDrafts.set(target.key, { base, rules });
    else notificationDrafts.delete(target.key);
    save.disabled = discard.hidden = !changes.size;
    return changes;
  };
  form.oninput = form.onchange = changed;
  changed();
  discard.onclick = () => {
    notificationDrafts.delete(target.key);
    render();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (save.disabled || notificationRulesProblem(form)) return;
    const changes = changed();
    save.disabled = form.inert = true;
    notificationRulesSaving.add(target.key);
    $('#notification-save-error').textContent = '';
    perform(async () => {
      try {
        await saveNotificationSettings(target, base, changes, {
          hint: 'Discard your changes to see the current settings.',
          saved: () => {
            notificationDrafts.delete(target.key);
            toast('Notification settings saved.');
          },
        });
      } catch (error) {
        // Beside the buttons it is about; the page can have been drawn again.
        const line = target.current() && $('#notification-save-error');
        if (!line) throw error;
        line.textContent = /** @type {Error} */ (error).message;
      } finally {
        notificationRulesSaving.delete(target.key);
        if (form.isConnected) save.disabled = false;
        const shown = target.current() && $('#notification-config');
        if (shown) shown.inert = false;
      }
    });
  };
}

// The mail server of the installation. Only administrators open this dialog.
const mailServerPorts = { starttls: 587, tls: 465, none: 25 };
/**
 * @param {NotificationTarget} target
 * @param {(configured: boolean) => void} [back] returns to the dialog this one was opened from
 */
async function openMailServer(target, back) {
  const opening = modalCheckpoint(true);
  // Only for the page or dialog that asked: another one can be open when the answer arrives.
  const opener = () => ($('#modal').open ? $('#modal-body').firstElementChild : null),
    from = opener(),
    saved = await /** @type {Promise<BrowserMailServer>} */ (api('/mail-server'));
  if (!opening() || !target.current() || opener() !== from || $('#close-modal').disabled) return;
  // The earlier dialog keeps its elements, and with them everything that was typed.
  const earlier = back ? [...$('#modal-body').childNodes] : [],
    ownAddress = [currentUser.user, currentUser.name].find((name) => /^\S+@\S+\.\S+$/.test(name));
  const leave = (configured) => {
    if (!back) {
      closeModal();
      // After a save the button that opened the dialog has been drawn again.
      if (document.activeElement === document.body)
        $('#notification-mail-server, #hub-mail-server')?.focus();
      return;
    }
    modal('');
    $('#modal-body').replaceChildren(...earlier);
    markModalEdited();
    back(configured);
  };
  const option = (value, label) =>
    `<option value="${value}" ${(saved.security || 'starttls') === value ? 'selected' : ''}>${label}</option>`;
  modal(
    `<h2>${saved.configured ? 'Edit mail server' : 'Set up mail server'}</h2><p>One mail server (SMTP) sends email for all customers.</p><form id="mail-server" class="notification-form"><label>Server<input name="host" value="${esc(saved.host)}" maxlength="253" placeholder="mail.example.com" autocomplete="off" spellcheck="false" required></label><div class="field-grid"><label>Security<select name="security">${option('starttls', 'STARTTLS')}${option('tls', 'TLS')}${option('none', 'None, own network only')}</select></label><label>Port<input name="port" type="number" min="1" max="65535" value="${saved.port || mailServerPorts.starttls}" required></label></div><p class="muted" id="mail-server-plain">Messages travel unencrypted, and no user name or password is sent.</p><label class="automation-check" id="mail-server-sign-in"><input type="checkbox" name="signIn" ${saved.configured && !saved.username ? '' : 'checked'}><span>The server asks for a sign-in</span></label><div class="field-grid" id="mail-server-credentials"><label>User name<input name="username" value="${esc(saved.username)}" maxlength="320" autocomplete="off" spellcheck="false"></label><label>Password<input name="password" type="password" maxlength="1024" autocomplete="new-password"><small id="mail-server-password-note"></small></label></div><div class="field-grid"><label>Sender address<input name="senderAddress" type="email" value="${esc(saved.senderAddress)}" maxlength="254" placeholder="flytimp@example.com" autocomplete="off" required></label><label>Sender name<input name="senderName" value="${esc(saved.senderName ?? 'FLYTIMP')}" maxlength="100" autocomplete="off"></label></div><div class="notification-test-line"><label>Send a test to<input name="recipient" type="email" value="${esc(ownAddress)}" placeholder="you@example.com" autocomplete="email"></label><button type="button" id="mail-server-test">Send test</button></div><p id="mail-server-result" role="status"></p><p class="error-text" role="alert"></p><div class="dialog-footer">${saved.configured ? '<button type="button" id="mail-server-remove" class="footer-secondary danger">Remove</button>' : ''}<button type="button" id="mail-server-cancel">Cancel</button><button type="submit" class="primary">Save</button></div></form>`,
    {
      onDismiss: () =>
        modalDirty && !confirm('Discard unsaved changes?') ? undefined : leave(false),
    },
  );
  const form = /** @type {HTMLFormElement} */ ($('#mail-server')),
    field = notificationFields(form),
    result = $('#mail-server-result'),
    test = /** @type {HTMLButtonElement} */ ($('#mail-server-test'));
  const values = () => {
    const security = field('security').value,
      signIn = security !== 'none' && field('signIn').checked;
    return {
      host: field('host').value.trim().toLowerCase(),
      port: Number(field('port').value),
      security,
      username: signIn ? field('username').value.trim() : '',
      password: signIn ? field('password').value : '',
      senderAddress: field('senderAddress').value.trim(),
      senderName: field('senderName').value.trim(),
    };
  };
  let security = field('security').value;
  const sync = () => {
    const chosen = field('security').value;
    // A port someone chose on purpose stays.
    if (chosen !== security && Number(field('port').value) === mailServerPorts[security])
      field('port').value = String(mailServerPorts[chosen]);
    security = chosen;
    const plain = security === 'none',
      signIn = !plain && field('signIn').checked,
      entered = values(),
      keeps =
        saved.passwordSet &&
        ['host', 'port', 'security', 'username'].every((name) => entered[name] === saved[name]);
    $('#mail-server-plain').hidden = !plain;
    $('#mail-server-sign-in').hidden = plain;
    $('#mail-server-credentials').hidden = !signIn;
    field('username').required = signIn;
    field('password').required = signIn && !keeps;
    field('password').placeholder = keeps ? 'Saved' : '';
    $('#mail-server-password-note').textContent = keeps
      ? 'Leave blank to keep the saved password.'
      : saved.passwordSet
        ? 'Enter it again, because the server, its port or security, or the user name changed.'
        : '';
  };
  // The result of a test belongs to the entries that were tested.
  let tested = 0;
  form.oninput = form.onchange = () => {
    tested++;
    test.disabled = false;
    result.textContent = '';
    sync();
  };
  sync();
  field('host').focus();
  /** Changes only the mail server this dialog shows. */
  const change = async (method, entered = {}) => {
    const now = await /** @type {Promise<BrowserMailServer>} */ (
      api('/mail-server', method, { ...entered, version: saved.version })
    );
    notificationMailServer = { configured: now.configured, sender: now.senderAddress || null };
    await target.reload();
  };
  test.onclick = async () => {
    const recipient = field('recipient');
    recipient.required = true;
    const valid = form.reportValidity();
    recipient.required = false;
    if (!valid || test.disabled) return;
    const turn = ++tested;
    test.disabled = true;
    result.className = '';
    result.textContent = 'Sending the test…';
    const answer = await /** @type {Promise<{accepted: boolean, message: string}>} */ (
      api('/mail-server/test', 'POST', { ...values(), recipient: recipient.value.trim() })
    ).catch((error) => ({ accepted: false, message: error.message }));
    if (turn !== tested) return;
    test.disabled = false;
    result.className = answer.accepted ? 'notification-success' : 'error-text';
    result.textContent = answer.message;
  };
  $('#mail-server-cancel').onclick = () => leave(false);
  $('#mail-server-remove')?.addEventListener('click', () =>
    perform(async () => {
      const used = saved.destinations.map(({ customer, name }) => `${name} (${customer || 'hub'})`);
      if (
        !(await confirmAction({
          heading: 'Remove the mail server?',
          description: used.length
            ? `These destinations send nothing until a mail server is set up again: ${used.join(', ')}.`
            : 'No destination uses it.',
          confirmLabel: 'Remove mail server',
          destructive: true,
        }))
      )
        return;
      await saveInDialog(form, async () => {
        await change('DELETE');
        if (form.isConnected) leave(false);
        toast('Mail server removed.', false, true);
      });
    }),
  );
  bindNotificationForm(form, async () => {
    await change('PUT', values());
    if (form.isConnected) leave(true);
    toast('Mail server saved.', false, true);
  });
}
