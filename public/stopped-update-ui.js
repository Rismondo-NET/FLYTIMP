/** @param {BrowserStoppedUpdate['next']} next */
const nextStageTime = ({ approval, due }) =>
  (approval ? 'after its approval' : due ? 'after its delay' : 'now') +
  (due ? `, not before ${date(due)}` : '');
/** @param {string} update @param {NonNullable<BrowserStoppedUpdate['next']>} next */
const nextStageEffect = (update, next) =>
  ({
    sent: `The rest of “${next.name}” gets ${update} ${nextStageTime(next)}.`,
    unconfirmed: `FLYTIMP checks which part of “${next.name}” already has ${update} and sends only what is missing, ${nextStageTime(next)}.`,
  })[next.part] || `“${next.name}” gets ${update} ${nextStageTime(next)}.`;
/** @param {BrowserStoppedUpdate} data */
const stoppedUpdateChoices = ({ update, next, last }) => ({
  continue: {
    label: 'Continue the update',
    effect: next
      ? `${nextStageEffect(update, next)} ${last ? 'It is the last stage.' : 'FLYTIMP checks its results before the stage after it.'}`
      : `No further stage follows. The update to ${update} is complete.`,
  },
  stop: {
    label: 'Keep it stopped',
    effect: `FLYTIMP sends no further assignments of ${update}. Those already sent stay in effect, and their devices can still install it. A later version starts normally.`,
  },
});

/** @param {BrowserStoppedUpdate} data */
function stoppedUpdateMarkup(data) {
  const choices = stoppedUpdateChoices(data);
  return `<section class="delivery-dialog stopped-update">
    <header class="delivery-dialog-header"><h2 tabindex="-1">${esc(data.title)}</h2><p>${esc(state.tenant.name)}</p></header>
    <form><div class="delivery-dialog-body">
      <p>${esc(data.detail)}</p>
      ${
        data.rows.length
          ? `<div class="table-scroll" role="region" aria-label="Failed devices" tabindex="0">
        <table data-sort="off"><thead><tr><th scope="col">Device</th><th scope="col">User</th><th scope="col">What happened</th></tr></thead>
        <tbody>${data.rows.map((row) => `<tr><th scope="row">${esc(row.device)}</th><td>${esc(row.user)}</td><td><strong>${esc(row.title)}</strong>${row.code && !row.title.includes(row.code) ? ` <span class="muted">${esc(row.code)}</span>` : ''}<br>${esc(row.explanation)}</td></tr>`).join('')}</tbody></table>
      </div>`
          : ''
      }
      ${
        data.canContinue
          ? `<fieldset data-modal-filter><legend>What should happen next?</legend>
        ${Object.entries(choices)
          .map(
            ([key, choice]) =>
              `<label><input type="radio" name="decision" value="${key}" required><span><strong>${esc(choice.label)}</strong><small>${esc(choice.effect)}</small></span></label>`,
          )
          .join('')}
      </fieldset>`
          : `<p>This update cannot continue. ${esc(data.note)}</p><p>${esc(choices.stop.label)}: ${esc(choices.stop.effect)}</p>`
      }
      <p class="error-text" role="alert" tabindex="-1" hidden></p>
    </div><div class="dialog-footer"><button type="button">Decide later</button><button type="submit" class="primary"${data.canContinue ? ' disabled>Choose an option' : `>${esc(choices.stop.label)}`}</button></div></form>
  </section>`;
}

async function stoppedUpdateDialog(id) {
  if (currentUser.role === 'viewer') return;
  const scope = tenantId,
    directory = state.tenant.directoryId,
    trigger = /** @type {HTMLElement} */ (document.activeElement),
    dialog = $('#modal'),
    body = $('#modal-body'),
    url = /** @type {const} */ (
      `/tenants/${encodeURIComponent(scope)}/stopped-updates/${encodeURIComponent(id)}`
    );
  let saving = false;
  const returnFocus = () => {
    if (trigger?.isConnected) return trigger.focus();
    const heading = /** @type {HTMLElement} */ (document.querySelector('#main h1'));
    heading?.setAttribute('tabindex', '-1');
    heading?.focus();
  };
  const dismiss = () => {
    if (saving) return;
    closeModal();
    returnFocus();
  };
  modal(
    '<h2>Review update</h2><p role="status">Loading device results…</p><div class="dialog-footer"><button type="button">Decide later</button></div>',
    { wide: true, onDismiss: dismiss },
  );
  const loading = body.querySelector('button');
  loading.onclick = dismiss;
  const alive = (node) =>
    node.isConnected && dialog.open && scope === tenantId && directory === state.tenant.directoryId;
  /** @type {BrowserStoppedUpdate} */
  let data;
  try {
    data = await api(url);
  } catch (error) {
    if (alive(loading)) body.querySelector('p').textContent = error.message;
    return;
  }
  if (!alive(loading)) return;
  body.innerHTML = stoppedUpdateMarkup(data);
  updateModalName();
  body.querySelector('h2').focus();
  const form = body.querySelector('form'),
    primary = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')),
    controls = /** @type {NodeListOf<HTMLButtonElement>} */ (form.querySelectorAll('input,button')),
    choices = stoppedUpdateChoices(data),
    selected = () =>
      data.canContinue
        ? /** @type {HTMLInputElement} */ (form.querySelector('input:checked'))?.value
        : 'stop';
  form.onchange = () => {
    primary.disabled = false;
    primary.textContent = choices[selected()].label;
  };
  form.querySelector('button').onclick = dismiss;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const action = selected();
    if (!alive(form) || saving || !action) return;
    const busy = (value) => {
      saving = value;
      form.setAttribute('aria-busy', String(value));
      controls.forEach((node) => (node.disabled = value));
    };
    busy(true);
    try {
      await api(url, 'POST', { action, revision: data.revision });
    } catch (error) {
      if (!alive(form)) return;
      busy(false);
      const message = /** @type {HTMLElement} */ (form.querySelector('[role=alert]'));
      message.hidden = false;
      message.textContent = error.message;
      message.focus();
      return;
    }
    if (!alive(form)) return;
    saving = false;
    closeModal();
    toast(choices[action].effect);
    await perform(() => refresh());
    if (!dialog.open) returnFocus();
  };
}
