function notificationDeliveryLabel(row) {
  if (row.reachesNoDevice) return 'Update reaches no device';
  if (row.noSignedInUser) return 'No signed-in work account: per-user app skipped';
  return row.waiting
    ? 'Updates waiting: application or protective condition'
    : notificationEventLabel(row.eventType);
}
const notificationsCache = /** @type {Map<string, BrowserNotificationData>} */ (new Map()),
  notificationsChecked = new WeakMap(),
  notificationsLoads = /** @type {Map<string, Promise<void>>} */ (new Map());
// The same words in the settings, the delivery history and the shared defaults.
const notificationEventGroups = [
  {
    name: 'Updates',
    note: 'Also updates that wait, reach no device or were skipped for lack of a work account.',
    events: {
      'update-health.issue': 'Update failures detected',
      'update-health.resolved': 'Update failures resolved',
      'update-health.fix-applied': 'Fix applied',
      'remediation.blocked': 'Update health scripts are blocked',
      'remediation.recovered': 'Update health scripts work again',
    },
  },
  {
    name: 'Rollouts',
    note: 'Update rings, version changes and campaigns.',
    events: {
      'rollout.paused': 'Rollout paused',
      'rollout.recovered': 'Rollout resumed',
      'version.transition': 'Version change finished or failed',
      'campaign.target.blocked': 'Campaign blocked for a customer',
      'campaign.target.recovered': 'Campaign continues',
      'campaign.target.completed': 'Campaign completed',
    },
  },
  {
    name: 'Publishing',
    note: 'Packages on their way to Intune.',
    events: {
      'publication.succeeded': 'Published',
      'publication.failed': 'Publishing failed',
      'content-refresh.applied': 'Published content refreshed',
      'content-refresh.failed': 'Content refresh failed',
    },
  },
  {
    name: 'Approvals',
    note: 'You decide in the console, never by replying.',
    events: {
      'approval.needed': 'Rollout stage needs approval',
      'approval.resolved': 'Rollout stage decided',
      'update-health.fix-pending': 'Fix needs approval',
      'content-refresh.pending': 'Published content needs review',
    },
  },
  {
    name: 'Risk and drift',
    note: 'Differences from what you approved.',
    events: {
      'risk.finding': 'New risk found',
      'drift.detected': 'Intune was changed elsewhere',
      'drift.resolved': 'Intune matches again',
    },
  },
  {
    name: 'Connection and certificates',
    note: 'What FLYTIMP needs to keep working.',
    events: {
      'connection.failed': 'Customer connection failed',
      'connection.recovered': 'Customer connection works again',
      'certificate.expiring': 'Signing certificate expires soon',
      'credential.expiring': 'Credential expires soon',
    },
  },
];
const notificationEventLabels = Object.assign(
  { test: 'Test message', digest: 'Daily digest', 'customer.report': 'Patch service report' },
  ...notificationEventGroups.map(({ events }) => events),
);
function notificationEventLabel(type) {
  return Object.hasOwn(notificationEventLabels, type) ? notificationEventLabels[type] : type;
}
function notificationScopeKey() {
  return `${tenantId}:${state.tenant.directoryId || ''}`;
}
function timezoneInfo(zone, at = new Date()) {
  const format = (timeZoneName) =>
      new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName })
        .formatToParts(at)
        .find((part) => part.type === 'timeZoneName').value,
    offset = format('longOffset').replace('GMT', 'UTC'),
    name =
      zone === 'UTC' ? 'Coordinated Universal Time' : zone.split('/').at(-1).replaceAll('_', ' '),
    description = format('longGeneric');
  return {
    zone,
    name,
    offset: offset === 'UTC' ? 'UTC+00:00' : offset,
    description,
    primarySearch: timezoneSearch([zone, name].join(' ')),
    search: timezoneSearch([zone, name, description, offset, format('shortOffset')].join(' ')),
  };
}
function timezoneSearch(value) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replaceAll('_', ' ')
    .replaceAll('gmt', 'utc');
}
function timezoneValue(info, escape) {
  return `<span class="timezone-value"><span class="timezone-city">${escape(info.name)}</span> <span class="timezone-id">${escape(info.zone)}</span></span> <span class="timezone-offset">${escape(info.offset)}</span>`;
}
function timezonePicker(zone, id, label = 'Time zone', escape = esc) {
  return `<div class="timezone-picker"><label id="${id}-label" for="${id}-trigger">${escape(label)}</label><input type="hidden" name="timezone" value="${escape(zone)}"><button id="${id}-trigger" class="timezone-trigger" type="button" popovertarget="${id}-menu" aria-haspopup="dialog" aria-expanded="false" aria-controls="${id}-menu" aria-labelledby="${id}-label ${id}-value"><span id="${id}-value" class="timezone-selection">${timezoneValue(timezoneInfo(zone), escape)}</span><svg class="timezone-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button><small class="timezone-note">Daylight saving adjusts automatically.</small><div id="${id}-menu" class="timezone-menu" popover="auto" role="dialog" aria-label="Choose ${escape(label.toLowerCase())}"><div class="timezone-search"><svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" stroke-width="1.5"/><path d="m13 13 4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg><input id="${id}-search" type="text" role="combobox" aria-label="Search time zones" aria-autocomplete="list" aria-expanded="true" aria-controls="${id}-options" placeholder="Search city, region or UTC offset…" autocomplete="off" spellcheck="false"></div><div id="${id}-options" class="timezone-options" role="listbox" aria-label="Time zones"></div><div class="timezone-footer"><span id="${id}-status" role="status" aria-live="polite"></span><span aria-hidden="true">↑ ↓ · Enter</span></div></div></div>`;
}
/** @param {HTMLElement | null} form @param {string[]} [zones] @param {(value: unknown) => string} [escape] */
function bindTimezonePicker(form, zones = Intl.supportedValuesOf('timeZone'), escape = esc) {
  const picker = form?.querySelector('.timezone-picker');
  if (!picker) return;
  const trigger = /** @type {HTMLButtonElement} */ (picker.querySelector('.timezone-trigger')),
    menu = /** @type {HTMLElement} */ (picker.querySelector('.timezone-menu')),
    search = /** @type {HTMLInputElement} */ (picker.querySelector('.timezone-search input')),
    value = /** @type {HTMLInputElement} */ (picker.querySelector('[name="timezone"]')),
    selection = picker.querySelector('.timezone-selection'),
    list = picker.querySelector('.timezone-options'),
    status = picker.querySelector('.timezone-footer [role="status"]'),
    deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
    suggested = new Set([
      deviceZone,
      'UTC',
      'Europe/Berlin',
      'Europe/London',
      'America/New_York',
      'America/Los_Angeles',
    ]);
  let entries,
    matches = [],
    active = -1;
  const isSuggested = (entry) => entry.zone === value.value || suggested.has(entry.zone);
  const activate = (index, scroll = true) => {
    active = index;
    list.querySelector('.is-active')?.classList.remove('is-active');
    const option = list.querySelector(`[data-timezone-index="${index}"]`);
    if (!option) {
      search.removeAttribute('aria-activedescendant');
      return;
    }
    option.classList.add('is-active');
    search.setAttribute('aria-activedescendant', option.id);
    if (scroll) option.scrollIntoView({ block: 'nearest' });
  };
  const renderOptions = () => {
    const terms = timezoneSearch(search.value.trim()).split(/\s+/).filter(Boolean);
    matches = entries.filter((entry) => terms.every((term) => entry.search.includes(term)));
    if (terms.length) {
      const rank = (entry) => (terms.every((term) => entry.primarySearch.includes(term)) ? 0 : 1);
      matches.sort((a, b) => rank(a) - rank(b));
    } else
      matches = [...matches.filter(isSuggested), ...matches.filter((entry) => !isSuggested(entry))];
    let group = '';
    list.innerHTML =
      matches
        .map((entry, index) => {
          const nextGroup = terms.length
              ? 'Matches'
              : isSuggested(entry)
                ? 'Suggested'
                : 'All time zones',
            heading =
              group === nextGroup
                ? ''
                : `<div class="timezone-group" role="presentation">${nextGroup}</div>`;
          group = nextGroup;
          return `${heading}<div id="${list.id}-option-${index}" class="timezone-option" role="option" aria-selected="${entry.zone === value.value}" data-timezone-index="${index}">${timezoneValue(entry, escape)}<span class="timezone-check" aria-hidden="true">${entry.zone === value.value ? '✓' : ''}</span></div>`;
        })
        .join('') ||
      '<p class="timezone-empty">No matching time zones. Try a city, region or UTC offset.</p>';
    status.textContent = `${matches.length} time zone${matches.length === 1 ? '' : 's'} · current offsets`;
    activate(terms.length ? 0 : matches.findIndex((entry) => entry.zone === value.value), false);
    list.scrollTop = 0;
  };
  const update = (zone) => {
    value.value = zone;
    selection.innerHTML = timezoneValue(timezoneInfo(zone), escape);
  };
  const choose = (index) => {
    const entry = matches[index];
    if (!entry) return;
    if (entry.zone !== value.value) {
      update(entry.zone);
      value.dispatchEvent(new Event('change', { bubbles: true }));
    }
    menu.hidePopover();
    /** @type {HTMLElement} */ (trigger).focus();
  };
  menu.addEventListener('beforetoggle', (event) => {
    if (/** @type {ToggleEvent} */ (event).newState !== 'open') return;
    // Recompute offsets when opening so they reflect today's daylight-saving rules.
    const at = new Date();
    entries = [...new Set(['UTC', value.value, ...zones])].map((zone) => timezoneInfo(zone, at));
    search.value = '';
    renderOptions();
    const bounds = trigger.getBoundingClientRect(),
      width = Math.min(Math.max(bounds.width, 360), window.innerWidth - 24),
      below = window.innerHeight - bounds.bottom - 20,
      above = bounds.top - 20,
      openBelow = below >= 300 || below >= above,
      height = Math.min(426, openBelow ? below : above);
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(12, Math.min(bounds.left, window.innerWidth - width - 12))}px`;
    menu.style.top = `${openBelow ? bounds.bottom + 8 : Math.max(12, bounds.top - height - 8)}px`;
    menu.style.setProperty('--timezone-list-height', `${Math.max(80, height - 90)}px`);
  });
  menu.addEventListener('toggle', (event) => {
    const open = /** @type {ToggleEvent} */ (event).newState === 'open';
    trigger.setAttribute('aria-expanded', String(open));
    if (open) search.focus({ preventScroll: true });
  });
  menu.addEventListener('focusout', (event) => {
    if (!menu.contains(/** @type {Node} */ (event.relatedTarget))) menu.hidePopover();
  });
  search.addEventListener('input', renderOptions);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length)
        activate((active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(active);
    }
  });
  trigger.addEventListener('keydown', (event) => {
    if (/** @type {KeyboardEvent} */ (event).key === 'ArrowDown') {
      event.preventDefault();
      menu.showPopover();
    }
  });
  list.addEventListener('pointerdown', (event) => event.preventDefault());
  list.addEventListener('click', (event) => {
    const option = /** @type {HTMLElement} */ (event.target).closest('[data-timezone-index]');
    if (option) choose(Number(/** @type {HTMLElement} */ (option).dataset.timezoneIndex));
  });
  return update;
}
function keepNotifications(key, answer) {
  const data = notificationData(answer);
  notificationsChecked.set(data, new Date().toISOString());
  notificationsCache.set(key, data);
}
/** The customer page as the shared destination dialogs see it. */
function customerNotifications() {
  const key = notificationScopeKey(),
    directoryId = state.tenant.directoryId || null;
  return {
    key,
    hub: false,
    path: `/tenants/${tenantId}/notifications`,
    expected: { expectedDirectoryId: directoryId },
    data: () => notificationsCache.get(key),
    current: () => page === 'notifications' && key === notificationScopeKey(),
    store: (data) => {
      if (data.directoryId !== directoryId || key !== notificationScopeKey()) return;
      const focused = /** @type {HTMLElement|null} */ (document.activeElement)?.dataset
        ?.notificationTest;
      keepNotifications(key, data);
      // The usual redraw restores the test button. It can disappear on a refusal.
      if (focused)
        Promise.resolve().then(() => {
          if (
            page !== 'notifications' ||
            key !== notificationScopeKey() ||
            document.activeElement !== document.body
          )
            return;
          const row = document
            .querySelector(`[data-notification-state="${CSS.escape(focused)}"]`)
            ?.closest?.('tr');
          const control = document.getElementById('notification-edit-' + focused);
          if (control) control.focus();
          else {
            const fallback = /** @type {HTMLElement|null} */ (
              row ||
                document
                  .querySelector('.notification-destinations')
                  ?.closest('.panel')
                  ?.querySelector('h2') ||
                document.querySelector('.page-title h1')
            );
            if (fallback) {
              fallback.tabIndex = -1;
              fallback.focus();
            }
          }
        });
    },
    reload: loadNotifications,
    history: () => notificationHistoryMarkup(notificationsCache.get(key)),
    microsoft365: () => (directoryId ? { sender: '' } : null),
  };
}
function notificationsView() {
  const data = /** @type {BrowserNotificationData} */ (
      notificationsCache.get(notificationScopeKey())
    ),
    c = data?.config,
    admin = currentUser.role === 'admin';
  const heading = title(
    'CUSTOMER OPERATIONS',
    'Notifications',
    'Get a message by email, Teams, Slack or webhook when something happens for this customer.',
    adminChecked(
      notificationsChecked.get(data),
      '<button type="button" id="notifications-refresh" class="link-button">Refresh</button>',
    ),
  );
  if (!c)
    return (
      heading +
      '<section class="panel"><p id="notifications-status" role="status">Loading notification settings…</p></section>'
    );
  const settings = [
    notificationHeadMarkup(c, admin),
    c.destinations.length ? notificationDestinationsMarkup(customerNotifications(), admin) : '',
    notificationRulesPanel(data, admin),
    admin
      ? `<section class="panel">${notificationSettingRow('Mail server', notificationMailServerText(), 'notification-mail-server', notificationMailServer.configured ? 'Edit' : 'Set up', 'mail server')}</section>`
      : '',
  ];
  return `${heading}<div data-notification-tab="settings">${settings.join('')}</div><div data-notification-tab="history"><section class="panel"><h2>Delivery history</h2><div id="notification-history">${notificationHistoryMarkup(data)}</div></section></div>`;
}
/** @param {BrowserNotificationData} data */
function notificationHistoryMarkup(data) {
  const pending = Number(data.pendingDigest),
    notes = [
      pending ? `${consoleCount(pending, 'event')} waiting for the next digest.` : '',
      data.history.length
        ? 'The latest 200 messages. Accepted means the service took the message. Messages that could not be sent yet are tried again for up to 24 hours.'
        : '',
    ].filter(Boolean);
  return `${notes.length ? `<p>${notes.join(' ')}</p>` : ''}${
    data.history.length
      ? `<div class="table-scroll"><table class="notification-history"><thead><tr><th>Created</th><th>Event</th><th>Destination</th><th>Status</th><th>Attempts</th><th>Detail</th></tr></thead><tbody>${data.history.map((r) => `<tr><td data-sort-value="${Date.parse(r.createdAt) || 0}">${date(r.createdAt)}</td><td>${esc(notificationDeliveryLabel(r))}<small>${esc(r.eventId)}</small></td><td>${esc(r.destinationName)}<small>${esc(notificationTransports[r.destinationType] || r.destinationType)}</small></td><td>${badge(r.status)}</td><td>${Number(r.attempts)}</td><td>${esc(r.error || r.detail || '')}${r.status === 'pending' && r.nextAttemptAt != null ? `<small>Next attempt ${date(new Date(r.nextAttemptAt).toISOString())}</small>` : ''}</td></tr>`).join('')}</tbody></table></div>`
      : empty('No deliveries yet', 'Messages and tests appear here after they are sent.')
  }`;
}
async function loadNotifications() {
  const scope = tenantId,
    key = notificationScopeKey(),
    directoryId = state.tenant.directoryId || null;
  if (notificationsLoads.has(key)) return notificationsLoads.get(key);
  const pending = (async () => {
    try {
      const data = await readNotifications({
        path: `/tenants/${scope}/notifications`,
        data: () => notificationsCache.get(key),
      });
      if (data.directoryId !== directoryId || key !== notificationScopeKey()) return;
      keepNotifications(key, data);
      if (page === 'notifications') redrawNotifications();
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (key === notificationScopeKey() && $('#notifications-status'))
        $('#notifications-status').textContent = e.message;
      throw e;
    } finally {
      notificationsLoads.delete(key);
    }
  })();
  notificationsLoads.set(key, pending);
  return pending;
}
function bindNotifications() {
  if (page !== 'notifications') return;
  if (!notificationsCache.has(notificationScopeKey())) loadNotifications().catch(() => {});
  const data = notificationsCache.get(notificationScopeKey());
  if (data) {
    const target = customerNotifications();
    // The customer tests directly from the row. Give redrawNotifications a stable
    // focus target and retire the previous status when a new test starts.
    document.querySelectorAll('[data-notification-test]').forEach((element) => {
      const button = /** @type {HTMLButtonElement} */ (element);
      button.id = 'notification-test-' + button.dataset.notificationTest;
      button.addEventListener('click', () => {
        const refused = (entry) =>
          entry &&
          !entry.error &&
          (!entry.customerId || entry.customerId === tenantId) &&
          entry.message.endsWith(
            'was changed in the meantime, so no test was sent. The page shows the current settings now.',
          );
        if (typeof queuedToasts !== 'undefined')
          for (let index = queuedToasts.length - 1; index >= 0; index--)
            if (refused(queuedToasts[index])) queuedToasts.splice(index, 1);
        if (refused(shownToast)) dismissToast();
      });
    });
    bindNotificationDestinations(target);
    bindNotificationRulesForm(target);
    $('#notification-mail-server')?.addEventListener('click', () =>
      perform(() => openMailServer(target)),
    );
  }
  const scope = tenantId,
    key = notificationScopeKey();
  $('#notifications-refresh')?.addEventListener('click', () => perform(loadNotifications));
  $('#notification-preview')?.addEventListener('click', () => {
    modal(
      '<h2>Email preview</h2><p>Uses this customer’s saved company name, PNG logo and accent. This preview sends nothing.' +
        (currentUser.role === 'viewer' ? '' : ' Save branding in Settings to change it.') +
        '</p><label>Event<select id="notification-preview-type">' +
        [...new Set(['test', ...data.eventTypes, 'digest', 'customer.report'])]
          .map(
            (type) => `<option value="${esc(type)}">${esc(notificationEventLabel(type))}</option>`,
          )
          .join('') +
        '</select></label><p id="notification-preview-subject" role="status"></p><iframe id="notification-preview-frame" title="Notification email preview" sandbox="allow-same-origin" referrerpolicy="no-referrer" class="notification-email-preview"></iframe>',
      { wide: true },
    );
    let request = 0;
    const load = async () => {
      const generation = ++request,
        type = $('#notification-preview-type').value;

      const data = /** @type {BrowserNotificationData} */ (
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/notifications/preview?type=${string}`>>} */ (
          api('/tenants/' + scope + '/notifications/preview?type=' + encodeURIComponent(type))
        )
      );
      if (
        generation !== request ||
        key !== notificationScopeKey() ||
        !$('#notification-preview-frame')
      )
        return;
      $('#notification-preview-subject').textContent = 'Subject: ' + data.subject;
      /** @type {HTMLImageElement} */ ($('#notification-preview-frame')).src =
        '/api/tenants/' +
        encodeURIComponent(scope) +
        '/notifications/preview/html?type=' +
        encodeURIComponent(type);
    };
    $('#notification-preview-type').onchange = () => perform(load);
    perform(load);
  });
}
