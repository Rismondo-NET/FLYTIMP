/** @template {string} S @param {S} selector @returns {BrowserElement<S>} */
const $ = (selector) => /** @type {BrowserElement<S>} */ (document.querySelector(selector));
/** @param {unknown} value @returns {string} */
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
let csrf = '',
  tenants = /** @type {BrowserTenant[]} */ ([]),
  tenantId = 'local',
  state = /** @type {BrowserState & {validationPolicyEnabled?: boolean}} */ ({}),
  page = 'discover',
  toastTimer;
let workspaceReady = false,
  startupGeneration = 0,
  sessionEstablished = false,
  sessionEnding = false;
/**
 * @template {string} P
 * @template [T=BrowserApiResult<P>]
 * @param {P} path
 * @param {string} [method]
 * @param {unknown} [data]
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<T>}
 */
const api = async (path, method = 'GET', data, options) => {
  // Every failure of this request, also one without an answer, says whom its message is about.
  const about = /^\/(?:tenants|auth\/providers)\//.test(path) ? tenantId : true;
  // The body counts too: a large answer can still be on its way after its first bytes.
  const answered = trackRequest(method === 'GET');
  let response, body;
  try {
    response = await fetch('/api' + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: options?.signal,
    });
    // Only the session middleware marks SESSION_INVALID. A 401 from an operation the console
    // performs on the operator's behalf, such as a directory test sign-in, must not sign them out.
    body = /** @type {BrowserHttpErrorBody} */ (
      await response.json().catch((error) => {
        if (response.ok) throw error;
        return {};
      })
    );
  } catch (error) {
    throw Object.assign(/** @type {Error} */ (error), { about });
  } finally {
    answered();
  }
  if (!response.ok) {
    if (response.status === 401 && body.code === 'SESSION_INVALID' && !$('#shell').hidden)
      showLogin();
    const { error: message = 'Request failed', code, details, ...fields } = body;
    // An answer about one customer names its groups and apps; any other keeps the IDs.
    const customer = /^\/tenants\/([^/?]+)/.exec(path)?.[1] || '';
    throw Object.assign(new Error(failureText(message, customer) || 'Request failed'), {
      original: message,
      about,
      status: response.status,
      ...(typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? { code } : {}),
      details: { ...(details && typeof details === 'object' ? details : {}), ...fields },
    });
  }
  return /** @type {T} */ (/** @type {unknown} */ (body));
};
// A read that takes long says so, but only when somebody waits for it: polls and background
// refreshes stay silent. Somebody waits from an action until a second after its last request.
// The server gives up by itself after two minutes.
const slowAfterMs = 8000;
/** @type {Set<{slow: boolean, late: () => void, timer: number}>} */
const openReads = new Set();
let openRequests = 0,
  somebodyWaits = true,
  waitingEnds = 0;
function showSlowNotice() {
  const notice = $('#slow-notice');
  if (!notice) return;
  const slow = [...openReads].some((read) => read.slow);
  notice.hidden = !slow;
  notice.textContent = slow
    ? 'The server is taking long to answer. You can keep working on other pages.'
    : '';
}
function endWaiting() {
  clearTimeout(waitingEnds);
  waitingEnds = setTimeout(() => {
    if (!openRequests) somebodyWaits = false;
  }, 1000);
}
/** An action can also wait for a read that a poll has started. */
function noteAction() {
  if (!somebodyWaits)
    for (const read of openReads) {
      clearTimeout(read.timer);
      read.timer = setTimeout(read.late, slowAfterMs);
    }
  somebodyWaits = true;
  endWaiting();
}
for (const type of ['click', 'keydown', 'input', 'change'])
  document.addEventListener?.(type, noteAction, { capture: true, passive: true });
window.addEventListener('popstate', noteAction);
/** @param {boolean} read @returns {() => void} Call it once the answer is complete. */
function trackRequest(read) {
  const late = () => {
      entry.slow = somebodyWaits;
      showSlowNotice();
    },
    entry = { slow: false, late, timer: read ? setTimeout(late, slowAfterMs) : 0 };
  openRequests++;
  if (read) openReads.add(entry);
  return () => {
    openRequests--;
    clearTimeout(entry.timer);
    openReads.delete(entry);
    if (entry.slow) showSlowNotice();
    if (!openRequests) endWaiting();
  };
}
/** What an action does before a request, such as reading a large file or loading a module: the wait
 * goes on.
 * @template T @param {Promise<T>} work @returns {Promise<T>} */
async function whileWaiting(work) {
  const done = trackRequest(false);
  try {
    return await work;
  } finally {
    done();
  }
}
/**
 * @template {string} P
 * @template [T=BrowserApiResult<P>]
 * @param {P} path
 * @param {string} [method]
 * @param {unknown} [data]
 * @returns {Promise<T>}
 */
const scoped = (path, method = 'GET', data) =>
  /** @type {Promise<T>} */ (api(`/tenants/${tenantId}${path}`, method, data));
// showModal() puts the dialog in the browser's top layer, which no z-index can reach, so the
// toast is shown as a popover (top layer too, and re-shown so it stacks above an open dialog).
/** @typedef {{ message: string; error: boolean; customerId: string }} ConsoleToast */
/** @type {ConsoleToast[]} */
const queuedToasts = [];
let shownToast = /** @type {ConsoleToast | null} */ (null);
function placeToast() {
  const toastElement = $('#toast');
  if (toastElement.hidden) return;
  const host = [...document.querySelectorAll('dialog:modal')].at(-1) || document.body;
  if (toastElement.matches(':popover-open')) toastElement.hidePopover();
  if (toastElement.parentElement !== host) host.append(toastElement);
  toastElement.showPopover?.();
}
function dismissToast() {
  const toastElement = $('#toast');
  clearTimeout(toastTimer);
  toastElement.hidePopover?.();
  toastElement.hidden = true;
  shownToast = null;
  document.body.append(toastElement);
  for (let next; !shownToast && (next = queuedToasts.shift());)
    toast(next.message, next.error, next.customerId || true);
}
/** Whether a message or dialog is about a customer who is no longer selected.
 * @param {string | true | undefined} about */
const customerLeft = (about) => typeof about === 'string' && about !== tenantId;
/** @param {string} message @param {boolean} [error]
 * @param {string | true} [about] The customer the action was started for: pass it after anything
 *   that was awaited. The message is not shown once another is selected. `true` is for the
 *   installation, whichever customer is selected. */
function toast(message, error = false, about = tenantId) {
  // While another customer loads, the previous one is still on screen and stays if loading fails.
  if (customerLeft(about) && about !== state.tenant?.id) return;
  const el = $('#toast'),
    entry = { message, error, customerId: about === true ? '' : about };
  if (!el.hidden && el.classList.contains('error')) {
    queuedToasts.push(entry);
    return;
  }
  shownToast = entry;
  clearTimeout(toastTimer);
  el.innerHTML =
    '<span></span><button type="button" class="toast-close" aria-label="Dismiss message"><svg class="activity-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="/icons/jobs.svg#x"></use></svg></button>';
  el.querySelector('span').textContent = message;
  el.querySelector('button').onclick = dismissToast;
  el.className = 'toast' + (error ? ' error' : '');
  el.setAttribute('role', error ? 'alert' : 'status');
  el.removeAttribute('aria-live');
  el.hidden = false;
  placeToast();
  if (!error) toastTimer = setTimeout(dismissToast, 5000);
}
/** Shows another state of the workspace. Messages about a customer who was left go with it.
 * @param {typeof state} nextState */
function showWorkspaceState(nextState) {
  state = nextState;
  const stays = (/** @type {ConsoleToast} */ entry) =>
    !entry.customerId || entry.customerId === state.tenant?.id;
  queuedToasts.splice(0, queuedToasts.length, ...queuedToasts.filter(stays));
  if (shownToast && !stays(shownToast)) dismissToast();
}
/** @param {boolean} ready */
function workspaceAvailability(ready) {
  workspaceReady = ready;
  $('#customer-picker').disabled = !ready;
  if (!ready) closeCustomerMenu();
  $('#console-search').toggleAttribute('disabled', !ready);
  $('#add-customer').disabled = !ready;
  if ($('#activity-toggle')) $('#activity-toggle').disabled = !ready;
  $('#shell nav').inert = !ready;
}
function showLogin() {
  startupGeneration++;
  refreshGeneration++;
  if (typeof cancelLinkedCustomerReport === 'function') cancelLinkedCustomerReport();
  workspaceAvailability(false);
  // The dialog lives outside the shell; hiding the workspace does not release its modal input lock.
  closeModal();
  for (const dialog of document.querySelectorAll('dialog[open]'))
    /** @type {HTMLDialogElement} */ (dialog).close();
  state = {};
  $('#shell').hidden = true;
  $('#login').hidden = false;
  if (sessionEstablished) {
    if (!sessionEnding) {
      sessionEnding = true;
      // The next sign-in on this computer starts with the last customer, if that account may see it.
      rememberWorkspace(null, ['sessionStorage']);
      location.replace('/' + location.search);
    }
    return;
  }
  renderLoginMethods();
}
/** @param {string | number | Date} value @returns {string} */
const date = (value) =>
  value
    ? new Date(value).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : 'Not yet';
/** @param {string} value @param {string} [label] @returns {string} */
const badge = (value, label) => {
  const status = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  let text = label ?? value;
  if (label === undefined && !/\d/.test(value))
    text =
      value === value.toLowerCase()
        ? value.replace(/[-_]+/g, ' ').replace(/^\p{Ll}/u, (first) => first.toUpperCase())
        : value.replaceAll('_', ' ');
  return `<span class="badge ${status}">${esc(text)}</span>`;
};
/** @param {string} id @returns {string} */
const recipeName = (id) =>
  profileLabel(
    state.recipe?.find((x) => x.id === id) || state.removedRecipe?.find((x) => x.id === id),
  );
/** @param {string} label @param {string} action @param {string} [id] @param {string} [className] @returns {string} */
const button = (label, action, id = '', className = 'small') =>
  `<button class="${esc(className)}" data-action="${esc(action)}" data-id="${esc(id)}">${esc(label)}</button>`;
/** Use button() or action links in actionsHtml. Mark the main action `primary`.
 * The first primary and up to two secondary actions stay visible; the rest go into More.
 * @param {string} eyebrow @param {string} heading @param {string} description @param {string} [actionsHtml] @returns {string} */
const title = (eyebrow, heading, description, actionsHtml = '') =>
  `<div class="page-title"><div><h1>${esc(heading)}</h1>${description ? `<p>${esc(description)}</p>` : ''}</div><div class="actions page-title-actions">${actionsHtml}</div></div>`;
/** @param {string} heading @param {string} text @returns {string} */
const empty = (heading, text) =>
  `<div class="empty"><strong>${esc(heading)}</strong>${esc(text)}</div>`;
/** @param {BrowserRecipe} recipe @returns {string} */
const icon = (recipe) => {
  const built = state.build?.find(
      (b) => b.recipeId === recipe.id && b.hasIcon && !b.artifactsDeletedAt,
    ),
    src = recipe.iconBase64
      ? 'data:image/png;base64,' + recipe.iconBase64
      : recipe.iconSource === 'installer' && built
        ? '/api/tenants/' + tenantId + '/builds/' + built.id + '/icon'
        : recipe.iconUrl;
  return src
    ? '<img class="app-icon" src="' + esc(src) + '" alt="">'
    : '<span class="app-glyph" title="Installer logo will appear after packaging">▦</span>';
};
// Most dialogs are short forms. A wide one holds settings with two-column fields, rule rows and long identifiers.
let modalDismissHandler = /** @type {(() => void) | undefined} */ (undefined);
let modalDirty = false;
let modalVersion = 0;

// Closing leaves the body connected. Replacing it leaves the same dialog open.
// Only competing openers supersede each other. A save still belongs to its original dialog.
let modalOpening = 0;
function modalCheckpoint(opening = false) {
  const request = opening ? ++modalOpening : 0;
  const version = modalVersion,
    open = $('#modal').open;
  return () =>
    (!opening || request === modalOpening) && version === modalVersion && open === $('#modal').open;
}

/** A refused write is reported in its form, or as a message once that dialog is closed or replaced.
 * @param {Element} form @param {string} field @param {string} message @param {string | true} about */
function reportRefusal(form, field, message, about) {
  if (form.isConnected && $('#modal').open) $(field).textContent = message;
  else toast(message, true, about);
}

function updateModalName() {
  const dialog = $('#modal');
  const heading = /** @type {HTMLElement | null} */ (
    $('#modal-body').querySelector('h1,h2,h3,h4,h5,h6')
  );
  if (heading) {
    heading.id ||= 'modal-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.removeAttribute('aria-label');
  } else {
    dialog.removeAttribute('aria-labelledby');
    dialog.setAttribute('aria-label', 'FLYTIMP dialog');
  }
}
/** @param {Event} event */
function trackModalEdit(event) {
  const control = /** @type {HTMLElement | null} */ (event.target),
    // The time zone picker reports a choice from its hidden field.
    picked = event.type === 'change' && control?.matches('.timezone-picker input[type=hidden]');
  if (!(event.isTrusted || picked) || !$('#modal').open) return;
  // Most saved fields belong to a form. Older button-driven dialogs opt in with data-modal-edit.
  if (
    (picked ||
      control?.matches(
        'input:not([type=search],[type=hidden],[type=button],[type=submit],[type=reset],[type=image],[readonly]), textarea:not([readonly]), select',
      )) &&
    !control.closest('[data-modal-filter]') &&
    control.closest('form, [data-modal-edit]')
  )
    modalDirty = true;
}
/** Editors that change saved state from buttons (add or remove a row) call this, since no field event fires. */
function markModalEdited() {
  if ($('#modal').open) modalDirty = true;
}
/** @param {string} content @param {{wide?: boolean; onDismiss?: () => void}} [options] */
function modal(content, { wide = false, onDismiss } = {}) {
  modalVersion++;
  modalDismissHandler = onDismiss;
  modalDirty = false;
  lockModal(false);
  const dialog = $('#modal');
  dialog.classList.remove('application-dialog', 'deployment-dialog', 'report-dialog');
  dialog.classList.toggle('wide-dialog', wide);
  $('#modal-body').innerHTML = content;
  updateModalName();
  dialog.showModal();
  finishModal();
  placeToast();
}
function closeModal() {
  modalDismissHandler = undefined;
  modalDirty = false;
  lockModal(false);
  $('#modal').close();
}
/** A locked dialog cannot be left with Close, Escape or a click beside it. */
function lockModal(locked) {
  $('#close-modal').disabled = locked;
  // Browsers do not announce every Escape, so refusing the event is not enough.
  $('#modal').setAttribute('closedby', locked ? 'none' : 'closerequest');
}
function dismissModal() {
  if ($('#close-modal').disabled) return;
  if (modalDismissHandler) modalDismissHandler();
  else if (!modalDirty || confirm('Discard unsaved changes?')) closeModal();
}
/** @param {BrowserConfirmOptions & {destructive?: boolean}} options @returns {Promise<boolean>} */
function confirmAction({
  heading,
  description,
  detailsHtml = '',
  confirmValue,
  confirmLabel = 'Confirm',
  destructive = false,
}) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'confirm-dialog';
    dialog.setAttribute('aria-label', heading);
    dialog.innerHTML = `<h2>${esc(heading)}</h2><p>${esc(description)}</p>${detailsHtml}<form><label ${confirmValue === undefined ? 'hidden' : ''}>Type ${esc(confirmValue)} to confirm<input name="confirmation" autocomplete="off" ${confirmValue === undefined ? '' : 'required'}></label><p class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" ${destructive ? 'autofocus' : ''}>Cancel</button><button class="${destructive ? 'danger' : 'primary'}" type="submit">${esc(confirmLabel)}</button></div></form>`;
    const form = /** @type {BrowserForm} */ (dialog.querySelector('form'));
    form.onsubmit = (e) => {
      e.preventDefault();
      if (confirmValue !== undefined && form.elements.confirmation.value !== confirmValue) {
        /** @type {HTMLElement} */ (form.querySelector('[role=alert]')).textContent =
          'Enter the exact value shown above.';
        return;
      }
      dialog.close('confirmed');
    };
    /** @type {HTMLButtonElement} */ (form.querySelector('[type=button]')).onclick = () =>
      dialog.close();
    dialog.addEventListener(
      'close',
      () => {
        const confirmed = dialog.returnValue === 'confirmed';
        placeToast();
        dialog.remove();
        resolve(confirmed);
      },
      { once: true },
    );
    document.body.append(dialog);
    dialog.showModal();
    placeToast();
  });
}
$('#modal-body').addEventListener('input', trackModalEdit, true);
$('#modal-body').addEventListener('change', trackModalEdit, true);
new MutationObserver(() => {
  if ($('#modal').open) updateModalName();
}).observe($('#modal-body'), { childList: true, subtree: true });
$('#close-modal').onclick = dismissModal;
$('#modal').addEventListener('close', placeToast);
/** @param {MouseEvent} event */
function outsideModal(event) {
  const dialog = $('#modal');
  if (event.target !== dialog) return false;
  const { left, right, top, bottom } = dialog.getBoundingClientRect();
  return (
    event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom
  );
}
let backdropPress = false;
$('#modal').addEventListener('pointerdown', (event) => {
  backdropPress = outsideModal(event);
});
$('#modal').addEventListener('click', (event) => {
  const outside = backdropPress && outsideModal(event);
  backdropPress = false;
  if (outside && event.detail === 1) dismissModal();
});

// Keep the original opener across replacements in the same native dialog.
let modalReturnFocus = /** @type {(() => void) | undefined} */ (undefined);
$('#modal').addEventListener('beforetoggle', (event) => {
  if (/** @type {ToggleEvent} */ (event).newState !== 'open') return;
  const opener = /** @type {HTMLElement} */ (document.activeElement);
  const scope = tenantId,
    route = location.hash;
  const row = opener.closest('tr,li,[role=row]');
  const group = opener.closest('section,article,.panel');
  const heading = group?.querySelector('h2,h3,h4');
  const headingName = heading?.textContent.trim();
  const attr = (name, value) => '[' + CSS.escape(name) + '="' + CSS.escape(value) + '"]';
  const identity = row?.querySelector('[data-id],[data-job-detail],[data-select-intune]');
  const rowKey = row?.getAttribute('data-package-row')
    ? attr('data-package-row', row.getAttribute('data-package-row'))
    : row?.getAttribute('data-reporting-row')
      ? attr('data-reporting-row', row.getAttribute('data-reporting-row'))
      : row?.getAttribute('data-overview-item')
        ? attr('data-overview-item', row.getAttribute('data-overview-item'))
        : '';
  const rowControl =
    identity &&
    ['data-id', 'data-job-detail', 'data-select-intune'].find((name) =>
      identity.getAttribute(name),
    );
  const rowSelector =
    rowKey || (rowControl ? attr(rowControl, identity.getAttribute(rowControl)) : '');
  const menu = opener.getAttribute('popovertarget');
  // Generated menu counters and numeric list positions are reassigned on redraw.
  const data = Array.from(opener.attributes).filter(
    (a) =>
      a.name.startsWith('data-') &&
      a.value &&
      (!/^\d+$/.test(a.value) || ['data-id', 'data-job-detail'].includes(a.name)),
  );
  const selector = menu
    ? menu.startsWith('console-action-menu-')
      ? '.row-menu-trigger'
      : attr('popovertarget', menu)
    : opener.id
      ? '#' + CSS.escape(opener.id)
      : data.length
        ? opener.localName + data.map((a) => attr(a.name, a.value)).join('')
        : rowKey && opener.hasAttribute('data-attention-index')
          ? 'button[data-attention-index]'
          : '';
  const visible = (node) =>
    node instanceof HTMLElement && node.checkVisibility() && !node.matches(':disabled');
  const unique = (nodes) => (nodes.length === 1 ? nodes[0] : null);
  function returnTarget() {
    if (visible(opener) && opener !== document.body) return opener;
    const rows = rowSelector
      ? [
          ...new Set(
            [...document.querySelectorAll(rowSelector)]
              .map((n) => n.closest('tr,li,[role=row]'))
              .filter(Boolean),
          ),
        ]
      : [];
    const currentRow = unique(rows);
    const root = currentRow || (!rowSelector && document);
    const matches = root && selector ? [...root.querySelectorAll(selector)] : [];
    const same = unique(matches.filter(visible));
    if (same) return same;
    const closed = unique(matches)?.closest('details:not([open])');
    const summary = closed?.querySelector(':scope > summary');
    if (visible(summary)) return summary;
    const first =
      currentRow &&
      [...currentRow.querySelectorAll('button,a[href],input,select,summary')].find(visible);
    if (first) return first;
    const nearby =
      headingName &&
      unique(
        [...document.querySelectorAll('#main h2,#main h3,#main h4')].filter(
          (n) => visible(n) && n.textContent.trim() === headingName,
        ),
      );
    return nearby || $('#main h1') || $('#main');
  }
  let target = opener;
  function restore() {
    if (document.querySelector('dialog[open]') || route !== location.hash || scope !== tenantId)
      return;
    const lost = () =>
      document.activeElement === document.body || $('#modal').contains(document.activeElement);
    if (document.activeElement !== target && !lost()) return;
    if (lost()) {
      const control = returnTarget();
      if (control.matches('h1,h2,h3,h4,main')) control.tabIndex = -1;
      control.focus({ preventScroll: true });
      if (lost()) {
        const heading = $('#main h1') || $('#main');
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
      target = /** @type {HTMLElement} */ (document.activeElement);
    }
    // A job action can close the dialog before its refresh replaces the focused row.
    target.addEventListener(
      'blur',
      () => {
        queueMicrotask(() => {
          if (!target.isConnected && modalReturnFocus === restore) restore();
        });
      },
      { once: true },
    );
  }
  modalReturnFocus = restore;
});
$('#modal').addEventListener('close', () => {
  if (!$('#modal').open) modalReturnFocus?.();
});
$('#modal').addEventListener('cancel', (e) => {
  e.preventDefault();
  dismissModal();
});
$('#logout').onclick = async () => {
  try {
    await api('/logout', 'POST', {});
    showLogin();
  } catch {
    if (!sessionEnding) toast('Could not sign out. Try again.', true, true);
  }
};
$('#add-customer').onclick = () => {
  closeCustomerMenu();
  customerForm();
};
$('#find-by-tag').onclick = () => {
  closeCustomerMenu();
  openFleetCustomerSwitcher();
};
async function selectWorkspace(customer, options) {
  try {
    return await loadCustomerWorkspace(customer, options);
  } catch (caughtError) {
    toast(/** @type {BrowserServiceError} */ (caughtError).message, true);
    return false;
  }
}
function readConsoleRoute(hash = location.hash) {
  const separator = hash.indexOf('?'),
    requested = hash.slice(1, separator < 0 ? undefined : separator) || 'overview',
    query = separator < 0 ? '' : hash.slice(separator);
  const legacy = {
    recovery: 'catalog/retention',
    'cleanup-history': 'catalog/cleanup-history',
    'storage-retention': 'settings/storage',
    risk: 'reporting/risk',
    appsets: 'customers/app-sets',
  };
  const path = Object.hasOwn(legacy, requested) ? legacy[requested] : requested;
  const [section, tab, storageTab] = path.split('/');
  const views = {
    'catalog/retention': 'recovery',
    'catalog/cleanup-history': 'cleanup-history',
    'reporting/risk': 'risk',
    'reporting/device-lookup': 'device-lookup',
    'customers/app-sets': 'appsets',
    'customers/binding-readiness': 'binding-readiness',
    'customers/onboarding': 'onboarding',
    'customers/fleet': 'msp-fleet',
    'customers/notification-hub': 'notification-hub',
  };
  const view = Object.hasOwn(views, path)
    ? views[path]
    : section === 'settings' && tab === 'storage'
      ? 'storage-retention'
      : ['builds', 'update-health', 'settings', 'notifications'].includes(section)
        ? section
        : path;
  return {
    page: view,
    tab: view === 'storage-retention' ? storageTab : tab,
    query,
    path,
    requested,
  };
}
let focusedConsoleOperation = '';
let focusedConsoleControl = null;
let consoleOperationRoute = '';
function preserveConsoleOperationFocus() {
  // Replacing the workspace detaches its focused control. Restore it only if the operator stayed there.
  if (focusedConsoleControl && document.activeElement === focusedConsoleControl)
    focusedConsoleOperation = '';
  focusedConsoleControl = null;
}
function focusConsoleOperation(node) {
  const key = JSON.stringify([location.hash, tenantId, state.tenant?.directoryId]);
  if (!node || key === focusedConsoleOperation) return;
  focusedConsoleOperation = key;
  focusedConsoleControl = node;
  node.focus();
}
function syncConsoleRoute() {
  const route = readConsoleRoute();
  if (route.path !== route.requested)
    history.replaceState(null, '', '#' + route.path + route.query);
  const nextOperationRoute = route.path + route.query;
  if (nextOperationRoute !== consoleOperationRoute) {
    focusedConsoleOperation = '';
    consoleOperationRoute = nextOperationRoute;
  }
  page = route.page;
  if (typeof discardLinkedCustomerReportOutsideScope === 'function')
    discardLinkedCustomerReportOutsideScope();
  if (page === 'builds')
    packageSection = Math.max(0, ['packages', 'publications', 'jobs'].indexOf(route.tab));
  if (page === 'update-health')
    updateHealthTab = ['content', 'settings'].includes(route.tab) ? route.tab : 'issues';
  if (page === 'storage-retention')
    storageSection = ['intune', 'maintenance'].includes(route.tab) ? route.tab : 'local';
  return route;
}
function setConsoleTab(path) {
  if (readConsoleRoute().path !== path) history.pushState(null, '', '#' + path);
}
// A search link may open in a tab with an inherited sessionStorage or be pasted into this one.
function readWorkspaceRoute() {
  const route = readConsoleRoute(),
    params = new URLSearchParams(route.query);
  if (!params.has('workspace')) return null;
  const id = params.get('workspace');
  if (!tenants.some((customer) => customer.id === id)) {
    history.replaceState(null, '', '#overview');
    toast('You no longer have access to that customer.', true, true);
    return null;
  }
  params.delete('workspace');
  return {
    id,
    original: location.hash,
    hash: '#' + route.path + (params.size ? '?' + params : ''),
  };
}
// Keep the address scoped until a successful read so Retry and reload cannot change customer.
function finishWorkspaceRoute(workspace) {
  if (workspace && location.hash === workspace.original)
    history.replaceState(null, '', workspace.hash);
}
window.addEventListener('hashchange', async (event) => {
  const workspace = workspaceReady && readWorkspaceRoute();
  if (workspace) {
    setWorkspaceMenu(false);
    const previousHash = event?.oldURL ? new URL(event.oldURL).hash : '#overview',
      // A confirmation is about the customer on screen and is answered first.
      confirming = () => !!document.querySelector('dialog[open]:not(#modal)');
    if ($('#modal').open || confirming()) {
      if (!confirming()) dismissModal();
      if ($('#modal').open || confirming()) {
        history.replaceState(null, '', previousHash || '#overview');
        return;
      }
    }
    syncConsoleRoute();
    if (await selectWorkspace(workspace.id, { customerHome: true, previousHash }))
      finishWorkspaceRoute(workspace);
    return;
  }
  // A dialog that is saving belongs to the page that was left.
  if ($('#close-modal').disabled) closeModal();
  syncConsoleRoute();
  consoleStaticContext();
  if (workspaceReady && state.tenant?.id === tenantId) {
    render();
    loadVisibleConsoleData();
  }
});
async function start() {
  const generation = ++startupGeneration;
  refreshGeneration++;
  workspaceAvailability(false);
  state = {};

  const session = /** @type {BrowserSession} */ (await api('/session'));
  if (generation !== startupGeneration) return;
  csrf = session.csrf;
  currentUser = session;
  sessionEstablished = true;
  if (session.portalOnly) {
    location.replace('/customer-portal.html');
    return;
  }
  // Session identity is known before workspace data. Never show the HTML's old demo identity
  // or a previous account's workspace while the initial requests are still in flight.
  updateConsoleAccount();
  $('#add-customer').hidden = currentUser.role !== 'admin';
  showPickerCustomer({ id: '', name: 'Loading workspace…' });
  $('#workspace-page-name').textContent = '';
  $('#customer-options').innerHTML = '';
  $('#main').innerHTML = '<section class="panel"><p role="status">Loading workspace…</p></section>';
  $('#main').setAttribute('aria-busy', 'true');
  $('#login').hidden = true;
  $('#shell').hidden = false;
  syncConsoleRoute();
  try {
    const [nextTenants, nextSetup] = await Promise.all([
      /** @type {Promise<BrowserTenant[]>} */ (api('/tenants')),
      typeof loadSetupState === 'function' ? loadSetupState() : null,
    ]);
    if (generation !== startupGeneration) return;
    tenants = nextTenants;
    const workspace = readWorkspaceRoute(),
      tabWorkspace = savedWorkspace('sessionStorage'),
      notificationTarget =
        typeof takeNotificationNavigation === 'function'
          ? takeNotificationNavigation(tenants)
          : null;
    tenantId = workspace?.id || tabWorkspace || savedWorkspace('localStorage') || 'local';
    if (!workspace && notificationTarget && 'customer' in notificationTarget) {
      tenantId = notificationTarget.customer;
      // The link can be read only once, so Retry and reload find its customer here.
      rememberWorkspace(tenantId, ['sessionStorage']);
      history.replaceState(
        null,
        '',
        location.pathname + location.search + '#' + notificationTarget.route,
      );
      if (notificationTarget.report && typeof queueLinkedCustomerReport === 'function')
        queueLinkedCustomerReport(
          { customer: notificationTarget.customer, report: notificationTarget.report },
          generation,
        );
    }
    syncConsoleRoute();
    const authResult = new URLSearchParams(location.search),
      testOutcome = authResult.get('auth_test'),
      testProvider = authResult.get('auth_provider');
    if (
      !workspace &&
      nextSetup?.status === 'active' &&
      (!location.hash || location.hash === '#' || page === 'setup') &&
      !(notificationTarget && 'customer' in notificationTarget) &&
      !testOutcome
    ) {
      tenantId = tabWorkspace || nextSetup.tenantId;
      page = 'setup';
      history.replaceState(null, '', location.pathname + location.search + '#setup');
    }
    if (!tenants.some((t) => t.id === tenantId)) tenantId = tenants[0]?.id;
    if (!tenantId)
      throw new Error('No workspace is available for this account. Contact your administrator.');
    showPickerCustomer(tenants.find((t) => t.id === tenantId));
    // Settings opens on its first tab, so a provider test would otherwise return the
    // administrator to package defaults instead of the authentication settings they left.
    if (testOutcome) {
      history.replaceState(null, '', location.pathname + location.search + '#settings/access');
      syncConsoleRoute();
    }
    await refresh();
    if (generation !== startupGeneration) return;
    rememberWorkspace(tenantId);
    finishWorkspaceRoute(workspace);
    $('#main').setAttribute('aria-busy', 'false');
    workspaceAvailability(true);
    if (notificationTarget?.denied)
      toast('The email links to a customer you cannot access with this account.', true, true);
    if (testOutcome || authResult.has('auth_error')) {
      history.replaceState(null, '', location.pathname + location.hash);
      // A test sign-in leaves the console for the identity provider, so the administrator comes
      // back to a freshly loaded page. Reopen the provider that was tested, showing its result.
      const tested =
        testProvider &&
        authSettings.providers.find((x) => x.id === testProvider && x.tenantId === tenantId);
      if (tested) authProviderForm(tested.id);
      const about = !(testOutcome && tested) || tenantId;
      if (testOutcome === 'success')
        toast(
          'Test sign-in succeeded. Check the identity it returned, then enable the provider.',
          false,
          about,
        );
      else {
        const reason = testOutcome === 'failed' && authFailureLabels[tested?.lastFailure?.code],
          message = reason
            ? `Test sign-in failed: ${reason}.`
            : 'Provider sign-in failed. Check issuer, callback URL, credentials, signing certificate and access rules.';
        // An error toast stays until dismissed and would cover the button that saves the correction.
        if (!tested || !authFormError(message)) toast(message, true, about);
      }
    }
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (generation !== startupGeneration) return;
    // A workspace request failing does not mean Entra authentication failed. Keep the verified
    // identity visible and offer a retry; SESSION_INVALID still returns to sign-in via api().
    workspaceAvailability(false);
    $('#main').setAttribute('aria-busy', 'false');
    $('#main').innerHTML =
      `<section class="panel"><h1>Unable to load workspace</h1><p role="alert" class="error-text">${esc(error.message)}</p><button id="startup-retry" class="primary">Try again</button></section>`;
    $('#startup-retry').onclick = () => start().catch(() => showLogin());
  }
}
let refreshGeneration = 0,
  pendingWorkspaceRefreshes = 0;
/** @typedef {'fleet' | 'readiness'} ConsoleDetailName */
/** @typedef {{loaded: boolean, shown: boolean, pending: Promise<void> | null, error: Error | null}} ConsoleDetail */
/** @type {{scope: string, session: number, fleet: ConsoleDetail, readiness: ConsoleDetail} | null} */
let consoleDetails = null;

function currentConsoleDetails() {
  return consoleDetails?.scope === tenantId && consoleDetails.session === startupGeneration
    ? consoleDetails
    : null;
}
function consoleDetailsForCustomer() {
  if (!currentConsoleDetails()) {
    const detail = () => ({ loaded: false, shown: false, pending: null, error: null });
    consoleDetails = {
      scope: tenantId,
      session: startupGeneration,
      fleet: detail(),
      readiness: detail(),
    };
  }
  return consoleDetails;
}
/** @param {ConsoleDetailName} name */
function consoleDetailReady(name) {
  return currentConsoleDetails()?.[name].loaded === true;
}
/** @param {ConsoleDetailName} name */
async function waitForConsoleDetail(name) {
  const details = currentConsoleDetails();
  if (!details) return false;
  const detail = details[name];
  // An action always waits for a reload in flight, so it never acts on the data it replaces.
  while (details === currentConsoleDetails() && detail.pending) await detail.pending;
  // A failed latest read leaves only older data, which an action must not rely on. The
  // action reads again itself instead of repeating the earlier error.
  if (details === currentConsoleDetails() && detail.error) {
    loadConsoleDetailsAfterPaint(details, [name]);
    while (details === currentConsoleDetails() && detail.pending) await detail.pending;
  }
  if (details !== currentConsoleDetails()) return false;
  if (detail.error) throw detail.error;
  return detail.loaded;
}
function afterConsolePaint() {
  if (typeof window.requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve(undefined)));
  });
}
/** @param {NonNullable<typeof consoleDetails>} details @param {ConsoleDetailName[]} [names] */
function loadConsoleDetailsAfterPaint(details, names = ['fleet', 'readiness']) {
  const painted = afterConsolePaint();
  const readers = {
    fleet: async (current, options) => {
      const data = await api('/msp', undefined, undefined, options);
      if (current()) fleet = data;
    },
    readiness: async (current, options) => {
      const data = await api(`/tenants/${details.scope}/readiness`, undefined, undefined, options);
      if (current()) readinessSummary = data;
    },
  };
  for (const name of names) {
    const detail = details[name];
    detail.error = null;
    const current = () => details === currentConsoleDetails() && detail.pending === pending;
    const pending = painted.then(async () => {
      if (!current()) return;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller && setTimeout(() => controller.abort(), 30000);
      try {
        await readers[name](current, { signal: controller?.signal });
        if (current()) detail.loaded = true;
      } catch (error) {
        if (current()) detail.error = /** @type {Error} */ (error);
      } finally {
        if (timer) clearTimeout(timer);
        if (current()) {
          detail.pending = null;
          detail.shown = false;
          renderLoadedConsoleDetail();
        }
      }
    });
    detail.pending = pending;
  }
  return painted;
}
function refreshOutstandingFleet() {
  const details = currentConsoleDetails();
  if (details?.fleet.pending) loadConsoleDetailsAfterPaint(details, ['fleet']);
}
/** @param {ConsoleDetailName} name @param {string} heading */
function consoleDetailLoading(name, heading) {
  if (!currentConsoleDetails()?.[name].error) return consoleStaticLoading(heading);
  return (
    title('', heading, '', button('Refresh', 'refresh')) +
    '<section class="panel"><p role="alert">Unable to load this view. Try refreshing.</p></section>'
  );
}
/** @returns {ConsoleDetailName | null} */
function visibleConsoleDetail() {
  if (page === 'msp' || (page === 'appsets' && isMsp())) return 'fleet';
  if (['catalog', 'discover', 'settings'].includes(page) || page.startsWith('application/'))
    return 'readiness';
  return null;
}
function markVisibleConsoleDetailShown() {
  const name = visibleConsoleDetail();
  const detail = name && currentConsoleDetails()?.[name];
  if (detail) detail.shown = detail.loaded || !!detail.error;
}
function renderLoadedConsoleDetail() {
  const name = visibleConsoleDetail();
  const detail = name && currentConsoleDetails()?.[name];
  if (!detail || detail.shown || (!detail.loaded && !detail.error)) return;
  if (page === 'settings') {
    const status = $('#validation-policy-status');
    if (status) status.innerHTML = validationPolicyStatus();
  } else {
    if (!consoleCanReplaceView()) return;
    if (page === 'appsets' && !consoleStaticReady('/library', '/app-sets')) return;
    if (page === 'discover') perform(loadCatalogue);
    else {
      render();
      markVisibleConsoleDataShown();
    }
  }
  markVisibleConsoleDetailShown();
}
// Idle polling asks for a cheap revision before it downloads anything. A full refresh is only
// worth running when the revision moved since the last completed one, or when it is old enough
// that time-dependent content (ageing in attention) may have changed on its own.
const consoleFullRefreshCeiling = 120000,
  consoleRevisionTimeout = 4000;
/** @type {{scope: string, revision: string | null, at: number}} */
let lastFullRefresh = { scope: '', revision: null, at: 0 };
/** @type {{scope: string, revision: string | null, at: number} | null} */
let consoleRevisionRead = null;
/** @type {{scope: string, promise: Promise<string | null>} | null} */
let consoleRevisionPending = null;
/**
 * Current console revision for a customer, or null when it cannot be read: callers treat
 * null as "assume changed". A read newer than maxAge milliseconds is reused, and
 * concurrent callers share one request.
 * @param {string} scope
 * @param {number} [maxAge]
 * @returns {Promise<string | null>}
 */
function consoleRevision(scope, maxAge = 1000) {
  if (consoleRevisionRead?.scope === scope && Date.now() - consoleRevisionRead.at < maxAge)
    return Promise.resolve(consoleRevisionRead.revision);
  if (consoleRevisionPending?.scope === scope) return consoleRevisionPending.promise;
  // A read that never answers (dropped connection) is abandoned after the timeout and counts as
  // unknown, so neither a poll nor a refresh after a user action can wait longer than that.
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  const read = /** @type {Promise<BrowserApiResult<`/tenants/${string}/console-revision`>>} */ (
    api(
      '/tenants/' + encodeURIComponent(scope) + '/console-revision',
      'GET',
      undefined,
      controller ? { signal: controller.signal } : undefined,
    )
  )
    .then((result) => (typeof result?.revision === 'string' ? result.revision : null))
    .catch(() => null);
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller?.abort();
      resolve(null);
    }, consoleRevisionTimeout);
  });
  /** @type {{scope: string, promise: Promise<string | null>}} */
  const pending = {
    scope,
    promise: Promise.race([read, timeout]).then((revision) => {
      clearTimeout(timer);
      if (consoleRevisionPending === pending) consoleRevisionPending = null;
      // Stamped when the response arrives; the revision itself is no newer than the request.
      if (revision !== null) consoleRevisionRead = { scope, revision, at: Date.now() };
      return revision;
    }),
  };
  consoleRevisionPending = pending;
  return pending.promise;
}
/** Whether a quiet console has anything new to show for the customer.
 * @param {string} scope
 * @param {{scope: string, revision: string | null, at: number}} seen
 * @returns {Promise<boolean>} */
async function consoleChangedSince(scope, seen) {
  if (seen.scope !== scope || Date.now() - seen.at >= consoleFullRefreshCeiling) return true;
  const revision = await consoleRevision(scope);
  return revision === null || revision !== seen.revision;
}
/** @typedef {{scope: string, path: string, session: number}} ConsoleStaticView */
/** @type {Map<string, {scope: string, session: number, revision: string | null, order: number, shown: boolean}>} */
const consoleStaticReads = new Map();
/** @type {Map<string, {view: ConsoleStaticView, revision: string | null, promise: Promise<boolean>}>} */
const consoleStaticPending = new Map();
let consoleStaticView = /** @type {ConsoleStaticView | null} */ (null),
  consoleStaticOrder = 0;
function consoleStaticContext() {
  const scope = tenantId,
    path = readConsoleRoute().path,
    session = startupGeneration;
  if (
    !consoleStaticView ||
    consoleStaticView.scope !== scope ||
    consoleStaticView.path !== path ||
    consoleStaticView.session !== session
  )
    consoleStaticView = { scope, path, session };
  return consoleStaticView;
}
function consoleStaticSources(view, tab) {
  if (view === 'curated') return ['/curated'];
  if (view === 'discover' && isMsp()) return ['/library'];
  if (view === 'appsets' && isMsp()) return ['/library', '/app-sets'];
  if (view === 'binding-readiness' && isMsp()) return ['/app-sets'];
  if (currentUser.role === 'admin') {
    if (view === 'operators') return ['/users'];
    if (view === 'onboarding') return ['/app-sets'];
    if (view === 'setup' || (view === 'settings' && tab === 'access')) return ['/auth/settings'];
  }
  return [];
}
function consoleStaticReady(...paths) {
  return paths.every((path) => {
    const previous = consoleStaticReads.get(path);
    return previous?.scope === tenantId && previous.session === startupGeneration;
  });
}
function consoleStaticLoading(heading) {
  return (
    title('', heading, '', button('Refresh', 'refresh')) +
    '<section class="panel"><p role="status">Loading this view…</p></section>'
  );
}
/** @param {ReturnType<typeof consoleStaticSources>} paths @param {ConsoleStaticView} view
 * @param {string | null} revision @param {{signal?: AbortSignal}} [options] */
async function loadConsoleStatic(paths, view, revision, options) {
  const read = (path, apply, load = (limit) => api(path, undefined, undefined, limit)) => {
    if (view !== consoleStaticContext()) return false;
    if (
      revision !== null &&
      consoleStaticReady(path) &&
      consoleStaticReads.get(path).revision === revision
    )
      return false;
    const pending = consoleStaticPending.get(path);
    if (pending?.view === view && pending.revision === revision) return pending.promise;
    const order = ++consoleStaticOrder,
      controller =
        !options?.signal && typeof AbortController === 'function' ? new AbortController() : null,
      timer = controller && setTimeout(() => controller.abort(), 30000);
    const request = {
      view,
      revision,
      promise: load(controller ? { signal: controller.signal } : options)
        .then((data) => {
          if (view !== consoleStaticContext()) return false;
          // A newer read may have landed during this request. Keep its data on screen.
          if (consoleStaticReads.get(path)?.order > order) return true;
          // The settings of the console draw themselves and leave a form that is being edited alone.
          const shown = apply(data) === true;
          consoleStaticReads.set(path, {
            scope: view.scope,
            session: view.session,
            revision,
            order,
            shown,
          });
          return true;
        })
        .finally(() => {
          if (timer) clearTimeout(timer);
          if (consoleStaticPending.get(path) === request) consoleStaticPending.delete(path);
        }),
    };
    consoleStaticPending.set(path, request);
    return request.promise;
  };
  const readers = {
    '/curated': () => read('/curated', (data) => (curatedApps = data)),
    '/library': () => read('/library', (data) => (sharedLibrary = data)),
    '/app-sets': () => read('/app-sets', (data) => (applicationSets = data)),
    '/users': () => read('/users', (data) => (operators = data)),
    '/auth/settings': () => read('/auth/settings', (shown) => shown, readAuthSettings),
  };
  const loaded = await Promise.all(paths.map((path) => readers[path]()));
  return loaded.some(Boolean);
}
async function loadVisibleConsoleData(focusId = '') {
  const view = consoleStaticContext(),
    paths = consoleStaticSources(page, readConsoleRoute().tab);
  if (!paths.length) return;
  const stillHere = () => view === consoleStaticContext();
  try {
    const revision = await consoleRevision(view.scope);
    if (!stillHere()) return;
    await loadConsoleStatic(paths, view, revision);
    // Catalogue uses the library in its editor. Loading it leaves the browse controls in place.
    if (
      stillHere() &&
      page !== 'discover' &&
      paths.some((path) => !consoleStaticReads.get(path)?.shown)
    ) {
      const restoreFocus = focusId && document.activeElement?.id === focusId;
      render();
      markVisibleConsoleDataShown();
      if (restoreFocus) document.getElementById(focusId)?.focus();
    }
  } catch (error) {
    if (stillHere()) {
      const { message, about } = /** @type {BrowserServiceError} */ (error);
      toast(message, true, about);
    }
  }
}
function markVisibleConsoleDataShown() {
  for (const path of consoleStaticSources(page, readConsoleRoute().tab)) {
    if (consoleStaticReady(path)) consoleStaticReads.get(path).shown = true;
  }
}
/** @param {ConsoleStaticView} view */
async function loadConsoleEditorLibrary(view) {
  if (!isMsp()) return false;
  const revision = await consoleRevision(view.scope, 0);
  if (view !== consoleStaticContext()) return false;
  await loadConsoleStatic(['/library'], view, revision);
  return view === consoleStaticContext() && consoleStaticReady('/library');
}
/** @param {{workspaceOnly?: boolean, background?: boolean}} [options] */
async function refresh(options) {
  if (typeof discardLinkedCustomerReportOutsideScope === 'function')
    discardLinkedCustomerReportOutsideScope();
  pendingWorkspaceRefreshes++;
  const controller = options?.background ? new AbortController() : null;
  const timer = controller && setTimeout(() => controller.abort(), 30000);
  const requestOptions = controller ? { signal: controller.signal } : undefined;
  try {
    if (state.tenant?.id && state.tenant.id !== tenantId && location.hash.startsWith('#overview?'))
      history.replaceState(null, '', '#overview');
    await refreshWorkspace(options, requestOptions);
  } finally {
    if (timer) clearTimeout(timer);
    controller?.abort();
    pendingWorkspaceRefreshes--;
  }
}
/** @param {{workspaceOnly?: boolean, background?: boolean}} [options] @param {{signal?: AbortSignal}} [requestOptions] */
async function refreshWorkspace(
  { workspaceOnly = false, background = false } = {},
  requestOptions,
) {
  consoleStaticContext();
  const details = consoleDetailsForCustomer();
  if (state.tenant && typeof resetIntuneSelection === 'function') resetIntuneSelection();
  const scope = tenantId,
    generation = ++refreshGeneration,
    workspaceStatePath = `/tenants/${scope}/state${page === 'catalog' && typeof applicationHasOptionalColumns === 'function' && applicationHasOptionalColumns() ? '?applicationFacts=1' : ''}`;
  if (workspaceOnly) {
    const [nextState, attention] = await Promise.all([
      api(workspaceStatePath, undefined, undefined, requestOptions),
      readCustomerAttention(scope, requestOptions),
    ]);
    if (scope !== tenantId || generation !== refreshGeneration) return;
    showWorkspaceState(nextState);
    applyCustomerAttention(attention);
    render();
    markVisibleConsoleDataShown();
    return;
  }
  // Captured before any read starts: a write landing meanwhile makes the next poll refresh again.
  const revisionBefore = await consoleRevision(scope, 0);
  if (scope !== tenantId || generation !== refreshGeneration) return;
  const [nextState, attention] = await Promise.all([
    api(workspaceStatePath, undefined, undefined, requestOptions),
    readCustomerAttention(scope, requestOptions),
    loadConsoleStatic(
      consoleStaticSources(page, readConsoleRoute().tab),
      consoleStaticContext(),
      revisionBefore,
      requestOptions,
    ),
  ]);
  if (
    scope !== tenantId ||
    generation !== refreshGeneration ||
    (background && !consoleCanPollRefresh())
  )
    return;
  lastFullRefresh = { scope, revision: revisionBefore, at: Date.now() };
  showWorkspaceState(nextState);
  applyCustomerAttention(attention);
  showPickerCustomer(state.tenant);
  $('#add-customer').hidden = currentUser.role !== 'admin';
  const visibleDetail = visibleConsoleDetail();
  // Starting the deferred reads clears an earlier failure, so a retry renders as loading.
  // The reads themselves still wait until after this render is painted.
  const painted = loadConsoleDetailsAfterPaint(details);
  // An already visible view can draw fresh workspace and supplemental data together.
  if (!background || !visibleDetail || !consoleDetailReady(visibleDetail)) {
    render();
    markVisibleConsoleDataShown();
  }
  if (homeScope === 'all' && page === 'overview')
    painted.then(() => {
      if (details === currentConsoleDetails() && homeScope === 'all' && page === 'overview')
        loadAllAttention();
    });
}
/** Whether a background refresh may replace what the operator is looking at. */
function consoleCanReplaceView() {
  const main = $('#main'),
    focused = /** @type {HTMLElement | null} */ (document.activeElement);
  return (
    workspaceReady &&
    !document.hidden &&
    !$('#shell').hidden &&
    !$('#modal').open &&
    !$('#customer-menu').matches(':popover-open') &&
    !main.querySelector(
      'details:is(.app-options, .row-options)[open], [popover]:popover-open, [role=menu][open]',
    ) &&
    !(
      main.contains(focused) &&
      (focused.isContentEditable ||
        focused.closest('input, textarea, select') ||
        focused.closest('details[open] > summary') === focused)
    )
  );
}
function consoleCanPollRefresh() {
  return (
    consoleCanReplaceView() &&
    (['msp', 'overview', 'builds', 'rings', 'appsets', 'catalog', 'reporting'].includes(page) ||
      page.startsWith('application/'))
  );
}
async function pollConsole() {
  if (typeof flushApplicationInventoryView === 'function') flushApplicationInventoryView();
  if (typeof pollPendingIntuneInventory === 'function') pollPendingIntuneInventory();
  renderLoadedConsoleDetail();
  if (allAttentionUndrawn) drawAllAttention();
  if (customersUndrawn) drawCustomers();
  if (pendingWorkspaceRefreshes || !consoleCanPollRefresh()) return;
  const generation = refreshGeneration;
  const details = currentConsoleDetails(),
    failedDetail =
      details &&
      // A failed reload is retried on the next poll, also when older data is still loaded.
      [details.fleet, details.readiness].some((detail) => detail.error),
    lists = consoleStaticSources(page, readConsoleRoute().tab),
    staleLists = lists.some(
      (path) =>
        !consoleStaticReady(path) ||
        !consoleStaticReads.get(path).shown ||
        consoleStaticReads.get(path).revision !== lastFullRefresh.revision,
    );
  if (
    (!failedDetail && !staleLists && !(await consoleChangedSince(tenantId, lastFullRefresh))) ||
    pendingWorkspaceRefreshes ||
    generation !== refreshGeneration ||
    !consoleCanPollRefresh()
  )
    return;
  refresh({ background: true }).catch(() => {});
}
function render() {
  preserveConsoleOperationFocus();
  if (state.tenant && typeof resetIntuneSelection === 'function') resetIntuneSelection();
  const views = {
    https: httpsView,
    'storage-retention':
      typeof storageRetentionView === 'function' ? storageRetentionView : homeView,
    setup:
      typeof setupView === 'function'
        ? () =>
            currentUser.role === 'admin' && !consoleStaticReady('/auth/settings')
              ? consoleStaticLoading('Setup guide')
              : setupView()
        : homeView,
    'platform-updates': typeof platformUpdatesView === 'function' ? platformUpdatesView : homeView,
    risk: riskView,
    'automation-api': automationView,
    'customer-reports': customerReportsView,
    'health-gates': healthGatesView,
    'update-health': updateHealthView,
    'vm-validation': vmValidationView,
    'custom-sources': customSourcesView,
    'intune-configuration': intuneConfigurationView,
    transitions: versionTransitionsView,
    recovery: retentionRecoveryView,
    'cleanup-history': cleanupHistoryView,
    notifications: notificationsView,
    'notification-hub': typeof notificationHubView === 'function' ? notificationHubView : homeView,
    software: installedSoftware,
    reporting: deviceReportingView,
    'device-lookup': typeof deviceLookupView === 'function' ? deviceLookupView : homeView,
    'msp-fleet': typeof mspFleetView === 'function' ? mspFleetView : homeView,
    'binding-readiness':
      typeof bindingReadinessView === 'function' ? bindingReadinessView : homeView,
    onboarding: typeof onboardingView === 'function' ? onboardingView : homeView,
    curated: () =>
      consoleStaticReady('/curated') ? curatedView() : consoleStaticLoading('Maintained recipes'),
    overview: homeView,
    catalog,
    builds,
    rings,
    customers,
    settings,
    deployments,
    msp: mspBoard,
    discover: sourceCatalogue,
    appsets: () =>
      isMsp() && !consoleStaticReady('/library', '/app-sets')
        ? consoleStaticLoading('App sets & campaigns')
        : appSets(),
    operators: () =>
      currentUser.role === 'admin' && !consoleStaticReady('/users')
        ? consoleStaticLoading('Operators')
        : operatorsView(),
  };
  $('#main').innerHTML =
    storageAlert() +
    (page.startsWith('application/') ? applicationPage : views[page] || homeView)();
  enhanceWorkspace();
  bind();
  bindHttps();
  bindHome();
  if (typeof bindSetupOptional === 'function' && page === 'overview') bindSetupOptional();
  bindApplicationPage();
  bindRisk();
  bindMsp();
  bindSigning();
  bindInventory();
  bindProfiles();
  bindSoftwareDiscovery();
  bindDeviceReporting();
  if (typeof bindDeviceLookup === 'function') bindDeviceLookup();
  if (typeof bindMspFleet === 'function') bindMspFleet();
  if (typeof bindBindingReadiness === 'function') bindBindingReadiness();
  if (typeof bindOnboarding === 'function') bindOnboarding();
  bindVersionTransitions();
  bindRetentionRecovery();
  bindNotifications();
  if (typeof bindNotificationHub === 'function') bindNotificationHub();
  bindIntuneConfiguration();
  bindCustomSources();
  bindVmValidation();
  bindCustomerReports();
  bindAutomation();
  if (page === 'rings') {
    const target = new URLSearchParams(readConsoleRoute().query).get('rollout');
    const summary =
      target &&
      [...document.querySelectorAll('[data-rollout-id]')]
        .find((row) => row.getAttribute('data-rollout-id') === target)
        ?.querySelector('summary');
    if (summary) focusConsoleOperation(summary);
  }
  finishWorkspace();
  if (typeof bindStorageRetention === 'function') bindStorageRetention();
  if (typeof bindCleanupHistory === 'function') bindCleanupHistory();
  if (typeof bindSetup === 'function') bindSetup();
  if (typeof bindPlatformUpdates === 'function') bindPlatformUpdates();
  activityScope = tenantId;
  activityJobs = state.job || [];
  renderActivity();
  markVisibleConsoleDetailShown();
}
function catalog() {
  return applicationLibrary();
}
function builds() {
  const visibleBuilds = state.build.filter((b) => showRemovedPackages || !b.artifactsDeletedAt),
    visiblePublications = state.publication.filter((p) => showRemovedPackages || !p.deletedAt);
  return (
    title(
      'PACKAGE PIPELINE',
      'Packages & jobs',
      'Find packages, manage Intune publications and follow background jobs.',
      button('Refresh', 'refresh'),
    ) +
    packageListMarkup('build', visibleBuilds) +
    packageListMarkup('publication', visiblePublications) +
    jobHistoryMarkup()
  );
}

function rings() {
  return ringPageMarkup();
}

function customers() {
  return (
    title(
      'CUSTOMER MANAGEMENT',
      'Customers',
      'Select a customer to manage its recipes, builds, settings and deployments. Credentials, groups and rings are isolated per customer; operator roles decide which customers are visible.',
      button('Connect customer', 'add-customer', '', 'primary'),
    ) +
    `<section class="panel"><div class="table-wrap"><table><thead><tr><th>Customer</th><th>Directory</th><th>Authentication</th><th>Connection</th><th>Actions</th></tr></thead><tbody>${tenants.map((t) => `<tr><td><strong>${esc(t.name)}</strong>${t.id === 'local' ? '<small>Local builds</small>' : ''}</td><td class="mono">${esc(t.directoryId || 'Offline workspace')}</td><td>${esc({ certificate: 'Certificate', secret: 'Client secret', none: 'Not set' }[t.authType] || t.authType || 'Not set')}</td><td>${badge(t.connectionStatus)}</td><td>${t.id === 'local' ? '<span class="muted" aria-label="No actions">—</span>' : `<div class="actions">${t.authType === 'secret' ? button('Enter new secret', 'new-secret', t.id) : ''}${button('Edit connection', 'edit-customer', t.id)}</div>`}</td></tr>`).join('')}</tbody></table></div></section>` +
    permissionsPanel() +
    (tenantId !== 'local'
      ? `<section class="panel"><div class="panel-title"><h2>${esc(state.tenant.name)} · groups</h2><div class="actions">${button('Test connection', 'test-connection')}${button('Sync groups', 'sync-groups')}</div></div><p class="muted" id="customer-group-status">${groupStatusText()}</p>${softwareDiscoveryConnectionStatus(state.softwareDiscoverySync)}${state.tenant.connectionStatus === 'error' && state.tenant.connectionError ? failureMarkup(state.tenant.connectionError) : ''}</section>`
      : '')
  );
}
function settings() {
  const s = state.tenant.settings;
  return (
    title(
      'WORKSPACE CONFIGURATION',
      'Workspace settings',
      'Manage package defaults, deployment policies, access and file locations.',
    ) +
    (currentUser.role === 'admin' && !consoleStaticReady('/auth/settings')
      ? '<section class="panel authentication-panel"><h2>Authentication</h2><p role="status">Loading authentication settings…</p><button data-action="refresh">Refresh</button></section>'
      : authenticationSettings()) +
    `<div class="settings-grid"><form id="settings-form" class="panel"><h2>PSAppDeployToolkit</h2><p class="settings-build-impact">Changes apply to newly queued builds. Existing packages and Intune apps keep their captured settings. A changed effective configuration prevents reuse of an older package. Automatic updates follow vendor versions; rebuild and publish explicitly to apply branding to an already-published version. Profile overrides still take precedence.</p><div class="field-grid">${[
      ['companyName', 'Company name'],
      ['logPath', 'Toolkit log folder'],
      ['msiLogPath', 'MSI log folder'],
      ['cachePath', 'Package cache folder'],
    ]
      .map(
        ([key, label]) =>
          `<label class="${key === 'companyName' ? 'full-width' : ''}">${label}<input name="${key}" value="${esc(s[key])}" required></label>`,
      )
      .join(
        '',
      )}<label>Default install UI mode<select name="deployMode">${['Silent', 'Auto', 'Interactive', 'NonInteractive'].map((v) => `<option ${s.deployMode === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label><label>Default uninstall UI mode<select name="uninstallDeployMode"><option value="">Automatic (running-app policy)</option>${['Silent', 'Auto', 'Interactive', 'NonInteractive'].map((v) => `<option value="${v}" ${s.uninstallDeployMode === v ? 'selected' : ''}>${v}</option>`).join('')}</select><small>Automatic uses Auto when uninstall prompts are enabled; otherwise Silent.</small></label><label>Minimum client Windows version<select name="minimumWindowsRelease">${['W10_22H2', 'W11_21H2', 'W11_22H2'].map((v) => `<option ${v === (s.minimumWindowsRelease || 'W11_22H2') ? 'selected' : ''}>${v}</option>`).join('')}</select></label><label>Keep log history<input name="logMaxHistory" type="number" min="1" max="100" value="${s.logMaxHistory}"></label><label>Maximum log size (MB)<input name="logMaxSize" type="number" min="1" max="100" value="${s.logMaxSize}"></label><label>Discovery interval (hours)<input name="catalogIntervalHours" type="number" min="1" max="168" value="${s.catalogIntervalHours}"></label><label><input name="compressLogs" type="checkbox" ${s.compressLogs ? 'checked' : ''}>Compress deployment logs</label></div>${psadtBrandingFields(s)}<button type="submit" class="primary">Save package defaults</button></form>
  <div>${installationContextSettings()}${typeof runningAppSettingsSummary === 'function' ? runningAppSettingsSummary() : ''}${validationPolicySettings()}${signingSettings()}<section class="panel file-locations-panel"><h2>Where files live</h2><p class="muted">Client log paths are set in <a href="#settings/package-defaults">Package defaults › Paths &amp; logging</a> and embedded in PSADT packages. Server jobs, manifests and artifacts live in the installation's data folder.</p><p class="mono">data/factory.sqlite<br>data/artifacts/&lt;build-id&gt;/<br>runtime/PSADT/</p><p class="muted">A portable installation includes the application, data, runtime and protected encryption key. See <a href="#settings/storage/maintenance">Backup and recovery</a> for what to protect.</p></section><form id="password-form" class="panel" ${currentUser.providerId && currentUser.providerId !== 'local' ? 'hidden' : ''}><h2>Operator password</h2>${passwordFields(true, '<button>Change password</button>')}</form></div></div>`
  );
}
function customerForm(id) {
  return customerConnectionForm(id);
}

function applicationFormTitle(id, imported, target) {
  if (target === 'library') return id ? 'Edit shared recipe' : 'Create shared recipe';
  return id
    ? 'Edit application'
    : !imported && page === 'discover'
      ? 'Add application manually'
      : 'Add application';
}
/** @param {BrowserForm} form @param {BrowserRecipe} base @param {string} target
 * @param {string[]} clearableRecipeFields
 * @param {typeof import('./installer-ui.js').readUpdateResilienceField} readUpdateResilienceField */
function collectApplicationRecipe(
  form,
  base,
  target,
  clearableRecipeFields,
  readUpdateResilienceField,
) {
  const data = /** @type {import('../types/wire.js').JsonObject} */ (
    /** @type {unknown} */ (Object.fromEntries(new FormData(form)))
  );
  if (target !== 'library') readProfileFields(form, data, base);
  data.filters = JSON.parse(String(data.filters));
  data.allowedHosts = String(data.allowedHosts)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  data.requireSignature = form.requireSignature.checked;
  Object.assign(data, readRecipeShortcutFields(form), readRecipeRunningAppFields(form));
  readUpdateResilienceField(form, data);
  data.installerArchitecture = data.installerArchitecture || null;
  const msixDependencies = JSON.parse(String(data.msixDependencies || '[]'));
  if (!Array.isArray(msixDependencies)) throw Error('MSIX dependencies must be a JSON array.');
  if (msixDependencies.length) data.msixDependencies = msixDependencies;
  else delete data.msixDependencies;
  data.installerPolicy = readInstallerPolicy(form);
  readUpdaterFields(form, data);
  const applyDetails = readRecipeAppDetails(form, data);
  readRecipeInstallationContext(form, data, base);
  if (data.uninstallMode === 'automatic') data.uninstallArgs = '';
  if (data.uninstallMode !== 'registry') delete data.uninstallRegistryKey;
  if (data.uninstallMode !== 'executable') data.uninstallFile = '';
  readGithubRecipeFields(form, data);
  if (base.source === 'vendor' && data.source === 'vendor') data.vendorFeed = base.vendorFeed;
  if (base.source === 'custom') {
    data.source = 'custom';
    data.customSourceId = base.customSourceId;
    data.customSourceVersionId = base.customSourceVersionId;
  }
  if (base.iconBase64 && !data.removeIcon) data.iconBase64 = base.iconBase64;
  delete data.removeIcon;
  if (base.patch && data.source === 'evergreen') data.patch = true;
  // An emptied optional field is sent as null so the save removes the stored value; the server keeps
  // only the fields the request does not mention. Removing the uploaded icon sends iconBase64: null.
  // The shared library keeps its own save contract, which has no null: there an empty field is left out.
  for (const key of clearableRecipeFields)
    if (!data[key]) {
      if (target === 'library') delete data[key];
      else data[key] = null;
    }
  return { data, applyDetails };
}
/** Settings a reused profile did not take over, once no form is left to show them in. */
function reportReusedProfile(saved, scope) {
  toast(
    `This application already has the profile ${saved.profileName || 'Default'}. Your changes were not saved.`,
    true,
    scope,
  );
}
async function applicationForm(
  id,
  imported,
  target = 'customer',
  onSaved,
  onCancel,
  saveNewRecipe,
  reusedProfile,
) {
  if (currentUser.role === 'viewer') return;
  const formScope = tenantId;
  const opening = modalCheckpoint(true);
  const formTitle = applicationFormTitle(id, imported, target);
  const libraryView = target === 'library' ? consoleStaticContext() : null;
  const {
    bindRecipePreflight,
    matchUpdaterPolicy,
    clearableRecipeFields,
    recipeBuildInputSnapshot,
  } = await whileWaiting(import('./recipe-validation.js'));
  const { installerFields, bindInstallerFields, readUpdateResilienceField } = await whileWaiting(
    import('./installer-ui.js'),
  );
  const [
    starters,
    shortcutProfiles,
    updaterPolicies,
    runningAppProfiles,
    contextCapability,
    libraryReady,
  ] = await Promise.all([
    scoped('/starter-recipes'),
    api('/desktop-shortcut-profiles'),
    api('/updater-policies'),
    api('/running-app-profiles'),
    scoped('/installation-context/capability'),
    libraryView ? loadConsoleEditorLibrary(libraryView) : true,
  ]);
  if (
    !opening() ||
    formScope !== tenantId ||
    !libraryReady ||
    (libraryView && libraryView !== consoleStaticContext())
  )
    return;
  updaterCatalogue = { policies: updaterPolicies, match: matchUpdaterPolicy };
  const libraryEntry = target === 'library' ? sharedLibrary.find((x) => x.id === id) : null;
  const blank = { architecture: 'x64', iconSource: 'installer', requireSignature: true };
  const original = id
    ? target === 'library'
      ? libraryEntry?.recipe
      : state.recipe.find((x) => x.id === id)
    : imported || blank;
  if (!original) throw Error('This application is no longer available.');
  if (target === 'customer' && id && state.tenant.directoryId && !installationContextLocked(id)) {
    const inventory = /** @type {BrowserInventory} */ (await scoped('/deployments'));
    if (!opening() || formScope !== tenantId) return;
    state.inventory = inventory;
  }
  let base = original;
  if (
    target === 'customer' &&
    id &&
    original.source === 'custom' &&
    original.customSourceVersionId
  ) {
    const scope = customSourceScope();
    const sources = await api(`/tenants/${formScope}/custom-sources`);
    if (!opening() || scope !== customSourceScope()) return;
    const version = sources.versions.find(
      (v) => v.id === original.customSourceVersionId && v.sourceId === original.customSourceId,
    );
    if (version)
      base = { ...original, installerIconVerified: version.verification?.installerIconVerified };
  }
  const dependencyModel = {
    tenantId: formScope,
    directoryId: state.tenant.directoryId,
    recipeId: id,
  };
  const liveApps =
    target === 'customer' && id
      ? new Set(
          (state.publication || [])
            .filter((p) => p.recipeId === id && p.appId && !p.deletedAt)
            .map((p) => p.appId),
        ).size
      : 0;
  const formCapability = {
    ...contextCapability,
    reason: contextCapability.enabled
      ? contextCapability.reason
      : 'Per-user installs are off for this installation',
  };
  const fields = (r) =>
    `${installationContextFields(r, { id: target === 'customer' ? id : null, capability: formCapability })}${
      target !== 'library'
        ? profileFields(r)
        : managedLibraryFields(
            r,
            sharedLibrary.find((l) => l.id === id),
          )
    }<div class="field-grid"><label>Application name<input name="name" value="${esc(r.name)}" required></label><label>Publisher<input name="publisher" value="${esc(r.publisher)}" required></label><label>Source<select name="source"><option value="evergreen" ${!r.source || r.source === 'evergreen' ? 'selected' : ''}>Evergreen</option>${r.source === 'vendor' ? '<option value="vendor" selected>Vendor feed</option>' : ''}<option value="github" ${r.source === 'github' ? 'selected' : ''}>GitHub Releases</option><option value="custom" ${r.source === 'custom' ? 'selected' : ''}>Custom source</option><option value="manual" ${r.source === 'manual' ? 'selected' : ''}>Manual HTTPS installer</option><option value="winget" ${r.source === 'winget' ? 'selected' : ''}>WinGet manifest</option></select></label><label>Evergreen application name<input name="evergreenName" value="${esc(r.evergreenName)}"></label><label>WinGet package ID<input name="wingetId" value="${esc(r.wingetId)}"><small>Optional for other sources: reuse silent settings only when the downloaded file’s SHA256 matches this package.</small></label><label>Architecture<select name="architecture">${['x64', 'x86', 'arm64'].map((a) => `<option ${r.architecture === a ? 'selected' : ''}>${a}</option>`).join('')}</select></label><label>Publisher certificate identity<input name="signerPattern" value="${esc(r.signerPattern)}" required><small>Exact CN and O values from the verified certificate. Wildcard matching is not used.</small>${r.signerPattern === '*' ? '<small class="warning">Trust relies on the source SHA256. Disable signature verification to use this setting.</small>' : ''}</label><label>Certificate issuer pin<input name="signerIssuer" value="${esc(r.signerIssuer || '')}"><small>Optional: copy the issuer from the reviewed build certificate to require the same issuer on future builds.</small></label><label class="full-width">Source filters (JSON object)<textarea name="filters" rows="2">${esc(JSON.stringify(r.filters || {}, null, 2))}</textarea><small>Exact metadata values, such as Channel and Language. MSI is preferred within these filters.</small></label>${downloadPolicyFields(r)}<label class="full-width">Approved download hosts<input name="allowedHosts" value="${esc(r.allowedHosts?.join(', '))}" ${['custom', 'vendor'].includes(r.source) ? '' : 'required'}><small data-download-host-help>Comma-separated hostnames. Include the vendor's redirect destinations.</small></label><label>Icon source<select name="iconSource"><option value="url">PNG URL / upload</option><option value="installer" ${r.iconSource === 'installer' ? 'selected' : ''}>Extract from installer</option></select>${r.iconBase64 ? '<small class="warning">An uploaded icon is in use and takes precedence over this setting and the PNG URL. Remove the uploaded icon below to use them.</small>' : ''}</label><label class="full-width">PNG icon URL<input name="iconUrl" type="url" value="${esc(r.iconUrl)}"><small>GitHub / raw.githubusercontent.com URLs supported, or upload a PNG below.</small></label><label class="full-width">Replace icon with PNG<input id="icon-file" type="file" accept="image/png"><small>Maximum 1 MB, up to 2048 × 2048 pixels.</small></label>${r.iconBase64 ? '<label><input name="removeIcon" type="checkbox">Remove uploaded icon<small>Uses the icon source and PNG URL above after saving. Choosing a new PNG above replaces the uploaded icon instead.</small></label>' : ''}<label><input name="requireSignature" type="checkbox" ${r.requireSignature ? 'checked' : ''}>Require a valid publisher signature<small>Unsigned installers need a known SHA256.</small></label></div>${installerFields(r)}<details><summary>Manual installer source</summary><div class="field-grid"><label class="full-width">HTTPS download URL<input name="manualUrl" value="${esc(r.manualUrl)}"></label><label>Version<input name="manualVersion" value="${esc(r.manualVersion)}" placeholder="1.2.3"></label><label>Installer type<select name="manualType"><option value="msi">MSI</option><option value="exe" ${r.manualType === 'exe' ? 'selected' : ''}>EXE</option><option value="msix" ${r.manualType === 'msix' ? 'selected' : ''}>MSIX</option><option value="appx" ${r.manualType === 'appx' ? 'selected' : ''}>APPX</option><option value="zip" ${r.manualType === 'zip' ? 'selected' : ''}>ZIP with MSI/EXE</option><option value="msp" ${r.manualType === 'msp' ? 'selected' : ''}>MSP update patch · update-only</option></select></label><label class="full-width">Known SHA256<input name="manualSha256" value="${esc(r.manualSha256)}"></label></div></details>${githubRecipeFields(r)}${recipeShortcutFields(r)}<details><summary>Installer architecture</summary><p>The installer process can differ from the installed application. An explicit declaration validates the installer bytes; it does not change device targeting. ARM64 bootstrapper packages also need a verified installed-executable detection path.</p><label>Installer process architecture<select name="installerArchitecture"><option value="">Automatic / no bootstrapper declaration</option>${['x86', 'x64', 'arm64', 'neutral'].map((a) => `<option value="${a}" ${r.installerArchitecture === a ? 'selected' : ''}>${a === 'neutral' ? 'Managed AnyCPU / neutral' : a}</option>`).join('')}</select></label></details>${recipeInstallerFields(r)}${recipeAppDetailsFields(r, liveApps)}${recipeRunningAppFields(r)}${recipeScriptFields(r)}${recipeDependencyFields(target !== 'library' && !!state.tenant.directoryId)}`;
  modal(
    `<div class="application-form-header"><h2>${formTitle}</h2>${!id && !imported ? `<label>Optional template<select id="starter" data-modal-edit><option value="">Start blank</option>${starters.map((s, i) => `<option value="${i}">${esc(s.name)}</option>`).join('')}</select></label>` : ''}</div>${original?.patch ? '<p class="notice">This application is an update patch. New versions are published as update-only apps for devices that already have the product, so choose a PNG icon and leave installing the product to its own package.</p>' : ''}<form id="application-form"><div id="recipe-fields">${fields(original)}</div><section id="recipe-conflict" class="notice problem" role="alert" tabindex="-1" hidden></section><section id="recipe-preflight" role="status" tabindex="-1"></section><div class="dialog-footer"><button class="primary">Save recipe</button></div></form>`,
    {
      wide: true,
      onDismiss: onCancel
        ? () => {
            if (!modalDirty || confirm('Discard unsaved changes?')) perform(() => onCancel());
          }
        : undefined,
    },
  );
  const editableBuild = target === 'customer' && !onSaved,
    packageSettings = state.tenant.settings,
    runningAppMode = state.runningAppSettings?.setting.mode || 'prompt';
  bindRecipeScripts(base);
  bindDownloadPolicy($('#application-form'));
  bindRecipeShortcuts(shortcutProfiles);
  bindRecipeRunningApp(runningAppProfiles);
  bindInstallerFields($('#application-form'));
  bindUpdaterFields($('#application-form'));
  bindProfileFields($('#application-form'));
  bindRecipeDependencies($('#application-form'), dependencyModel);
  bindRecipeInstallationContext($('#application-form'), base, {
    id,
    shortcutProfiles,
    sourceType: state.release.find((r) => r.recipeId === id)?.type || base.customSourceType,
  });
  applicationWizard({
    build: editableBuild,
    editing: !!id,
    buildInputs:
      id && editableBuild
        ? () => {
            const form = $('#application-form');
            const { data } = collectApplicationRecipe(
              form,
              base,
              target,
              clearableRecipeFields,
              readUpdateResilienceField,
            );
            return (
              recipeBuildInputSnapshot(data, packageSettings, runningAppMode) +
              String(!!$('#icon-file').files[0])
            );
          }
        : undefined,
    recipeId: target === 'customer' ? id : undefined,
    returnOnCancel: !!onCancel,
  });
  const bindPreflight = () => {
    const form = $('#application-form');
    bindRecipePreflight(
      form,
      base,
      target === 'customer' ? state.release.find((r) => r.recipeId === id) : undefined,
      form.wizardController?.signal,
    );
  };
  bindPreflight();
  if ($('#starter'))
    $('#starter').onchange = (e) => {
      const template = /** @type {HTMLSelectElement} */ (e.target).value;
      base = template === '' ? blank : starters[Number(template)];
      $('#recipe-fields').innerHTML = fields(base);
      bindRecipeScripts(base);
      bindDownloadPolicy($('#application-form'));
      bindRecipeShortcuts(shortcutProfiles);
      bindRecipeRunningApp(runningAppProfiles);
      bindInstallerFields($('#application-form'));
      bindUpdaterFields($('#application-form'));
      bindProfileFields($('#application-form'));
      bindRecipeDependencies($('#application-form'), dependencyModel);
      bindRecipeInstallationContext($('#application-form'), base, {
        id,
        shortcutProfiles,
        sourceType: state.release.find((r) => r.recipeId === id)?.type || base.customSourceType,
      });
      applicationWizard({ build: target === 'customer' && !onSaved, returnOnCancel: !!onCancel });
      bindPreflight();
    };
  // The operator's entries stay in the form; reloading is their choice and discards them.
  const showRecipeConflict = () => {
    const box = $('#recipe-conflict');
    box.hidden = false;
    box.innerHTML =
      '<p><strong>This application changed while you were editing it.</strong> Nothing was saved. Your entries are still in this form. Reload to start from the latest saved version; your unsaved entries are discarded.</p><div class="actions"><button type="button" id="recipe-conflict-reload">Reload latest version</button></div>';
    $('#recipe-conflict-reload').onclick = () =>
      perform(async () => {
        const stillOpen = modalCheckpoint();
        await refresh();
        if (!stillOpen()) return;
        closeModal();
        await applicationForm(id, imported, target, onSaved, onCancel, saveNewRecipe);
      });
    box.focus();
  };
  const showReusedProfile = (saved) => {
    const box = $('#recipe-conflict');
    box.hidden = false;
    box.innerHTML = `<p>This application already has the profile <strong>${esc(saved.profileName || 'Default')}</strong>, so your changes were not saved. Your entries are still in this form. Editing the saved profile discards them.</p><div class="actions"><button type="button" id="recipe-edit-existing">Edit saved profile</button><button type="button" id="recipe-choose-name">Save under another name</button></div>`;
    $('#recipe-edit-existing').onclick = () =>
      perform(async () => {
        if (formScope !== tenantId || !box.isConnected) return;
        if (modalDirty && !confirm('Discard unsaved changes?')) return;
        const stillOpen = modalCheckpoint();
        await refresh();
        if (formScope === tenantId && stillOpen())
          await applicationForm(saved.id, null, target, onSaved, onCancel);
      });
    $('#recipe-choose-name').onclick = () => {
      $('#application-tab-0').click();
      const name = $('#application-form').profileName;
      name.focus();
      name.select();
      box.hidden = true;
    };
    box.focus();
  };
  if (reusedProfile) showReusedProfile(reusedProfile);
  $('#application-form').onsubmit = async (e) => {
    e.preventDefault();
    if (currentUser.role === 'viewer' || formScope !== tenantId) return;
    const build =
      target === 'customer' &&
      !onSaved &&
      /** @type {HTMLButtonElement} */ (e.submitter)?.value === 'build' &&
      !(/** @type {HTMLButtonElement} */ (e.submitter).hidden);
    await perform(async () => {
      const form = /** @type {BrowserForm} */ (e.target);
      const { data, applyDetails } = collectApplicationRecipe(
        form,
        base,
        target,
        clearableRecipeFields,
        readUpdateResilienceField,
      );
      const file = $('#icon-file').files[0];
      if (file) {
        if (file.size > 1048576) throw new Error('Icon must be no larger than 1 MB');
        const buffer = new Uint8Array(await whileWaiting(file.arrayBuffer()));
        let binary = '';
        for (const b of buffer) binary += String.fromCharCode(b);
        data.iconBase64 = btoa(binary);
      }
      // The version the editor loaded, so a save over a newer version is refused rather than overwriting it.
      if (target === 'customer' && id && original?.updatedAt)
        data.loadedUpdatedAt = original.updatedAt;
      const dependencyPolicy = readRecipeDependencies(/** @type {BrowserForm} */ (e.target));
      if (dependencyPolicy) data.dependencyPolicy = dependencyPolicy;
      // Enabled is represented by absence in stored recipes. Mark an explicit editor choice
      // only for creation, so a plain API omission still means "no preference".
      if (!id && target === 'customer' && data.updateResilience === undefined)
        data.recordUpdateFailures = true;
      let saved;
      try {
        if (target === 'library')
          saved = await /** @type {Promise<BrowserApiResult<`/library${string}`>>} */ (
            api(
              '/library' + (id ? '/' + id : ''),
              id ? 'PUT' : 'POST',
              managedLibraryInput(/** @type {BrowserForm} */ (e.target), data, libraryEntry),
            )
          );
        else if (!id && saveNewRecipe) saved = await saveNewRecipe(data);
        else
          saved =
            await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes${string}`>>} */ (
              scoped('/recipes' + (id ? '/' + id : ''), id ? 'PUT' : 'POST', data)
            );
      } catch (caughtError) {
        const error = /** @type {BrowserServiceError} */ (caughtError);

        if (showInstallationContextFailure(error, { recipeId: id, scope: formScope })) return;
        // The library API returns a 409 with this message for either revision check.
        const libraryChanged =
          target === 'library' &&
          error.status === 409 &&
          error.original?.startsWith('Shared recipe changed');
        if (id && (error.code === 'RECIPE_CHANGED' || libraryChanged)) {
          showRecipeConflict();
          return;
        }
        throw error;
      }
      if (saved?.unappliedSettings?.length) {
        if (formScope === tenantId && form.isConnected && $('#modal').open)
          showReusedProfile(saved);
        else reportReusedProfile(saved, formScope);
        return;
      }
      let note = '';
      if (applyDetails && target === 'customer' && saved?.id && !saved.reused) {
        try {
          note = appDetailsSummary(
            await scoped(`/recipes/${saved.id}/app-details/apply`, 'POST', {}),
          );
        } catch (caughtError) {
          const error = /** @type {BrowserServiceError} */ (caughtError);

          note = 'Recipe saved, but the existing Intune apps were not updated: ' + error.message;
        }
      }
      closeModal();
      await refresh();
      if (build && saved?.id && formScope === tenantId && currentUser.role !== 'viewer') {
        await showRebuildForm(saved.id);
        if (formScope === tenantId && currentUser.role !== 'viewer')
          $('#rebuild-form')?.requestSubmit();
        if (note) toast(note, false, formScope);
        return;
      }
      if (onSaved) {
        if (formScope === tenantId) await onSaved(saved);
        if (note) toast(note, false, formScope);
        return;
      }
      if (target === 'customer' && id && formScope === tenantId) {
        showSavedApplication(saved, note);
        return;
      }
      if (note) {
        toast(note, false, formScope);
        return;
      }
      toast(
        saved.reused
          ? 'Already in this library. Existing recipe and customizations kept.'
          : target === 'library'
            ? 'Shared recipe saved. Discovery starts when added to a customer.'
            : id
              ? 'Recipe saved. Changed sources are checked automatically.'
              : 'Application added. Discovery is queued automatically.',
        false,
        target === 'library' || formScope,
      );
    });
  };
}
function importForm() {
  modal(
    '<h2>Import application manifest</h2><p class="muted">Choose an App.json file to review its source filters, publisher checks and hosts in the recipe editor. The import skips custom scripts and assignments.</p><form id="manifest-form"><label>App.json<input id="manifest-file" type="file" accept=".json,application/json" required></label><p id="manifest-error" class="error-text" role="alert"></p><div class="dialog-footer"><button id="manifest-cancel" type="button">Cancel</button><button class="primary" type="submit">Import</button></div></form>',
    { onDismiss: closeModal },
  );
  const form = $('#manifest-form'),
    input = /** @type {HTMLInputElement} */ ($('#manifest-file')),
    error = $('#manifest-error');
  $('#manifest-cancel').onclick = closeModal;
  input.onchange = () => {
    error.textContent = '';
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const file = input.files[0],
      submit = /** @type {HTMLButtonElement} */ (event.submitter);
    if (!file || submit.disabled) return;
    error.textContent = '';
    submit.disabled = true;
    try {
      if (file.size > 1048576) throw new Error('Choose an App.json file up to 1 MiB.');
      const manifest = JSON.parse(await whileWaiting(file.text()));
      if (!form.isConnected || !$('#modal').open) return;
      const app = manifest.Application,
        info = manifest.Information,
        pkg = manifest.PackageInformation;
      if (!app?.Name || !info?.Publisher || !pkg?.IconFile)
        throw new Error(
          'Expected Application.Name, Information.Publisher and PackageInformation.IconFile',
        );
      const detection = manifest.DetectionRule?.find((d) => d.Type === 'File');
      closeModal();
      await perform(() =>
        applicationForm(null, {
          name: app.Title || app.Name,
          publisher: info.Publisher,
          evergreenName: app.Name,
          source: 'evergreen',
          architecture: app.Architecture || 'x64',
          filters: {},
          allowedHosts: [],
          iconUrl: pkg.IconFile,
          installArgs: '',
          uninstallFile: '',
          uninstallArgs: '',
          detectionPath: detection?.Path || '',
          detectionFile: detection?.FileOrFolder || '',
          signerPattern: info.Publisher
            ? `CN="${String(info.Publisher).replaceAll('"', '""')}", O="${String(info.Publisher).replaceAll('"', '""')}"`
            : '',
          requireSignature: true,
          companyPortal: {
            description: String(info.Description || '').slice(0, 10000),
            informationUrl: portalLink(info.InformationURL),
            privacyUrl: portalLink(info.PrivacyURL),
            developer: String(info.Developer || '').slice(0, 200),
            owner: String(info.Owner || '').slice(0, 200),
            featured: false,
          },
        }),
      );
    } catch (caught) {
      error.textContent =
        caught instanceof SyntaxError
          ? 'App.json must contain valid JSON.'
          : /** @type {Error} */ (caught).message;
    } finally {
      submit.disabled = false;
    }
  };
}
function groupStatusText() {
  const sync = state.groupSync || {};
  return (
    esc(
      state.group.length +
        ' groups · ' +
        (sync.syncedAt ? 'refreshed ' + date(sync.syncedAt) : 'not refreshed yet') +
        (sync.complete ? ' · all pages loaded' : '') +
        (sync.pages ? ' (' + sync.pages + ' pages)' : '') +
        (sync.stale ? ' · refresh due' : '') +
        (sync.error ? ' · last refresh failed: ' + failureText(sync.error) : ''),
    ) +
    '<br>Refreshed automatically every 15 minutes and when opening the selector if stale. Selected group IDs are checked live before assignment.'
  );
}
async function ringForm(publicationId, profileId, returnToPolicy = undefined) {
  return showRingForm(publicationId, profileId, returnToPolicy);
}

/** @param {() => unknown | Promise<unknown>} fn @returns {Promise<void>} */
async function perform(fn) {
  const customer = tenantId;
  try {
    await fn();
  } catch (caughtError) {
    const e = /** @type {BrowserServiceError} */ (caughtError);

    if (!showInstallationContextFailure(e)) toast(e.message, true, e.about ?? customer);
  }
}
/** @param {Document | HTMLElement} [root] */
function bindConsoleActions(root = document) {
  /** @type {NodeListOf<HTMLButtonElement>} */ (root.querySelectorAll('[data-action]')).forEach(
    (el) =>
      (el.onclick = () =>
        perform(async () => {
          const action = el.dataset.action,
            id = el.dataset.id,
            customer = tenantId;
          if (await handleAuthentication(action, id)) return;
          if (await handleRiskActions(action)) return;
          if (await handlePermissionActions(action)) return;
          if (await handleApplicationActions(action, id)) return;
          if (await handleMsp(action, id, el)) return;
          if (await handleLifecycle(action, id)) return;
          if (await handleReadiness(action, id)) return;
          if (action === 'deployment-assign') {
            const pending = modalCheckpoint(true);
            const scope = tenantId,
              data = await scoped(`/deployments/${id}`);
            if (pending() && scope === tenantId)
              await directAssignmentForm(null, {
                ...data.binding,
                appId: id,
                name: data.app.displayName,
                version: data.version,
              });
            return;
          }
          if (action === 'report-config') return await customerReportSettings();
          if (action === 'report-exception') return await customerReportException();
          if (action === 'guided-deploy') {
            await guidedDeploymentForm(id);
            return;
          }
          if (action === 'rebuild' || action === 'build') {
            if (action === 'build') {
              const pending = modalCheckpoint(true);
              if (!(await waitForConsoleDetail('readiness')) || !pending()) return;
              const check = recipeReadinessCheck(id);
              if (check?.sourceDiscovered && !check.recipeComplete)
                throw Error(check.issues.join(' ') || 'Configure recipe first');
            }
            await showRebuildForm(id);
            return;
          }
          if (action === 'device-report') {
            await deviceReportingForm(id);
            return;
          }
          if (action === 'device-report-collect') {
            if (el.disabled || currentUser.role === 'viewer' || tenantId === 'local') return;
            el.disabled = true;
            try {
              await deviceReportingForm(id, true);
            } finally {
              el.disabled = false;
            }
            return;
          }
          if (action === 'add-customer') return customerForm();
          if (action === 'edit-customer') return customerForm(id);
          if (action === 'new-secret') return customerSecretForm(id);
          if (action === 'package-to-shared') return packageTransferForm(id);
          if (action === 'package-to-customer') return packageTransferForm(id, true);
          if (action === 'profile-rings') return ringForm(null, id);
          if (action === 'clone-profile') return profileForm(id, true);
          if (action === 'rename-profile') return profileForm(id, false);
          if (action === 'profile-targeting') return showProfileTargeting(id);
          if (action === 'track-github') return githubTrackForm();
          if (action === 'add-app') return applicationForm();
          if (action === 'edit-app') return applicationForm(id);
          if (action === 'import-app') return importForm();
          if (action === 'retry-publication-configuration') {
            await /** @type {Promise<BrowserApiResult<`/tenants/${string}/publications/${string}/configuration/retry`>>} */ (
              scoped('/publications/' + id + '/configuration/retry', 'POST', {})
            );
            await refresh();
            toast('Publication configuration completed.', false, customer);
            return;
          }
          if (action === 'delete-ring-template') return deleteRingForm();
          if (action === 'delete-rollout') return deleteRingForm(id);
          if (action === 'configure-rings') return ringForm();
          if (action === 'start-rollout') return ringForm(id);
          if (action === 'assign-direct') return directAssignmentForm(id);
          if (action === 'dependencies') return dependencyForm(id);
          if (action === 'open-application') {
            location.hash = 'application/' + encodeURIComponent(id);
            return;
          }
          if (action === 'open-deployments') {
            location.hash = 'deployments';
            return;
          }
          if (action === 'inventory-refresh') return loadDeployments();
          if (action === 'deployment-edit') return deploymentForm(id);
          if (action === 'desired-configuration') return desiredConfigurationForm(id);
          if (action === 'installation-context-policy') return installationContextPolicyForm();
          if (action === 'context-msi-scan') return installationContextMsiScan();
          if (action === 'context-reread') return rereadInstallationContext(id);
          if (action === 'refresh') return refresh();
          if (action === 'build-detail') return showBuildDetails(id);
          if (action === 'publish') return showPackageDelivery(id);
          if (action === 'upload-recovery') return openUploadRecovery(id);
          if (action === 'reconcile') {
            modal(
              '<h2>Reconcile an upload</h2><p>Find the app created by this job in Intune and enter its app ID. The server checks its publication marker and committed content before accepting it.</p><form id="reconcile-form"><label>Intune app ID<input name="appId" required></label><button class="primary">Verify publication</button></form>',
            );
            $('#reconcile-form').onsubmit = async (e) => {
              e.preventDefault();
              await perform(async () => {
                const stillCurrent = modalCheckpoint();
                await scoped(`/jobs/${id}/reconcile`, 'POST', {
                  appId: /** @type {BrowserForm} */ (e.target).appId.value,
                });
                if (stillCurrent()) closeModal();
                await refresh();
                toast('Publication reconciled.', false, customer);
              });
            };
            return;
          }
          if (action === 'report') {
            const pending = modalCheckpoint(true);
            const report = await scoped(`/publications/${id}/report`);
            if (!pending()) return;
            return modal(
              `<h2>Intune installation summary</h2><p class="muted">Application-wide reporting from Intune. This summary is not filtered to an individual ring.</p><pre>${esc(JSON.stringify(report, null, 2))}</pre>`,
            );
          }
          if (action === 'stopped-update') return stoppedUpdateDialog(id);
          if (action === 'cancel') return cancelRolloutForm(id);
          el.disabled = true;
          try {
            if (action === 'discover') {
              await scoped(`/recipes/${id}/discover`, 'POST', {});
              toast(
                'Checking for a new release. Application details update when the check finishes.',
                false,
                customer,
              );
            }
            if (action === 'test-connection') {
              const checked = await scoped('/connection-test', 'POST', {});
              tenants = await api('/tenants');
              toast(
                checked.permissions?.error
                  ? permissionReadWarning
                  : 'Intune and group access confirmed.',
                !!checked.permissions?.error,
                customer,
              );
            }
            if (action === 'sync-groups') {
              const r = await scoped('/groups/sync', 'POST', {});
              toast(`${r.count} groups synchronized.`, false, customer);
            }
            if (action === 'retry') {
              await scoped(`/jobs/${id}/retry`, 'POST', {});
              toast('New job queued.', false, customer);
            }
            if (['pause', 'resume'].includes(action)) {
              await scoped(`/rollouts/${id}/${action}`, 'POST', {});
              toast('Rollout updated. Existing assignments are retained.', false, customer);
            }
            if (action === 'approve') {
              const [rid, index] = id.split(':');
              await scoped(`/rollouts/${rid}/approve`, 'POST', { index: Number(index) });
              toast(
                'Approval recorded. The scheduler will also check the ring delay.',
                false,
                customer,
              );
            }
            // Another customer can be on screen by now, with something half entered.
            if (!customerLeft(customer)) await refresh();
          } finally {
            el.disabled = false;
          }
        })),
  );
}
/** Replace list content without moving its toolbar, or losing its table scroll position. */
function replaceConsoleResults(root, markup) {
  const scroll = root.querySelector('.table-wrap'),
    left = scroll?.scrollLeft || 0,
    top = scroll?.scrollTop || 0;
  root.innerHTML = markup;
  bindConsoleActions(root);
  bindConsolePermissions(root);
  uxTables(root);
  if (left || top) {
    const table = root.querySelector('.table-wrap');
    if (table) {
      if (left) table.scrollLeft = left;
      if (top) table.scrollTop = top;
    }
  }
}
function bind() {
  bindHealthGates();
  bindUpdateHealth();
  bindContentRefresh();
  bindJobHistory();
  bindAuthentication();
  if (page === 'settings' && typeof bindRunningAppSettings === 'function') bindRunningAppSettings();
  if (
    page === 'customers' &&
    tenantId !== 'local' &&
    (state.groupSync?.stale || !state.groupSync?.syncedAt) &&
    !state.groupSync?.syncing
  ) {
    const scope = tenantId;
    scoped('/groups')
      .then((result) => {
        if (scope !== tenantId || page !== 'customers') return;
        state.group = result.groups;
        state.groupSync = result.sync;
        const status = $('#customer-group-status');
        if (status) status.innerHTML = groupStatusText();
      })
      .catch(() => {});
  }

  bindConsoleActions();
  /** @type {NodeListOf<HTMLElement>} */ (
    document.querySelectorAll('[data-subscription],[data-auto-build],[data-auto-publish]')
  ).forEach(
    (el) =>
      (el.onchange = () =>
        perform(async () => {
          const id = el.dataset.subscription || el.dataset.autoBuild || el.dataset.autoPublish,
            sub = state.subscription.find((s) => s.recipeId === id);
          await scoped(`/recipes/${id}/subscription`, 'PUT', {
            enabled: el.dataset.subscription
              ? /** @type {HTMLInputElement} */ (el).checked
              : !!sub?.enabled,
            autoBuild: el.dataset.autoBuild
              ? /** @type {HTMLInputElement} */ (el).checked
              : !!sub?.autoBuild,
            autoPublish: el.dataset.autoPublish
              ? /** @type {HTMLInputElement} */ (el).checked
              : (el.dataset.subscription || el.dataset.autoBuild) &&
                  !(/** @type {HTMLInputElement} */ (el).checked)
                ? false
                : !!sub?.autoPublish,
            assignmentMode: sub?.assignmentMode || (sub?.autoPublish ? 'rings' : 'none'),
          });
          await refresh();
        })),
  );
  bindPsadtBranding($('#settings-form'));
  if ($('#settings-form'))
    $('#settings-form').onsubmit = async (e) => {
      e.preventDefault();
      await perform(async () => {
        const data = /** @type {import('../types/wire.js').JsonObject} */ (
          /** @type {unknown} */ (
            Object.fromEntries(new FormData(/** @type {BrowserForm} */ (e.target)))
          )
        );
        for (const k of ['logMaxHistory', 'logMaxSize', 'catalogIntervalHours'])
          data[k] = Number(data[k]);
        data.compressLogs = /** @type {BrowserForm} */ (e.target).compressLogs.checked;
        data.uninstallDeployMode = data.uninstallDeployMode || null;
        const scope = readPsadtBranding(/** @type {BrowserForm} */ (e.target), data);
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/settings`>>} */ (
          api('/tenants/' + scope + '/settings', 'PUT', data)
        );
        if (scope === tenantId) {
          await refresh();
          showSavedPackagingSettings();
        }
      });
    };
  if ($('#password-form')) {
    bindPasswordVisibility($('#password-form'));
    $('#password-form').onsubmit = async (e) => {
      e.preventDefault();
      await perform(async () => {
        await api(
          '/password',
          'PUT',
          /** @type {import('../types/wire.js').JsonObject} */ (
            /** @type {unknown} */ (
              Object.fromEntries(new FormData(/** @type {BrowserForm} */ (e.target)))
            )
          ),
        );
        /** @type {BrowserForm} */ (e.target).reset();
        toast('Password updated.', false, true);
      });
    };
  }
}
setInterval(pollConsole, 15000);
// Timers are throttled while hidden and nothing polls then; check once on return.
for (const type of ['focusin', 'click', 'keydown'])
  document.addEventListener?.(type, (event) => connectRowMenu(event), { capture: true });
document.addEventListener?.('visibilitychange', () => {
  if (document.hidden) return;
  pollConsole();
  if (typeof pollActivity === 'function') pollActivity();
});
readableErrorsReady.then(start).catch(() => showLogin());
async function checkConsoleVersion() {
  try {
    const remote = await api('/health'),
      current = /** @type {HTMLMetaElement} */ (
        document.querySelector('meta[name=factory-version]')
      )?.content;
    if (current && remote.version !== current && !$('#update-available')) {
      const banner = document.createElement('div');
      banner.id = 'update-available';
      banner.className = 'update-available';
      banner.setAttribute('role', 'status');
      banner.innerHTML =
        '<span>A console update is available. Save any open form, then reload to use the latest features.</span><button type="button">Reload console</button>';
      /** @type {HTMLButtonElement} */ (banner.querySelector('button')).onclick = () =>
        location.reload();
      $('.workspace').prepend(banner);
    }
  } catch {}
}
setInterval(checkConsoleVersion, 60000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkConsoleVersion();
});
