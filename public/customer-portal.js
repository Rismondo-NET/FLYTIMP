(() => {
  /** @param {unknown} value @returns {string} */
  const esc = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  /** @template {string} S @param {S} s @returns {BrowserElement<S>} */
  const $ = (s) => /** @type {BrowserElement<S>} */ (document.querySelector(s));
  const periodForm = $('#portal-period');
  $('#portal-timezone').innerHTML = timezonePicker('UTC', 'portal-timezone', 'Time zone', esc);
  const setTimezone = bindTimezonePicker(periodForm, undefined, esc);
  const portalDate = (value) =>
    value
      ? new Date(value).toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : 'Not yet';
  let portalCsrf = '',
    portalCustomer = '',
    portalSelectionRevision = 0;
  /** @template {string} P @template [T=BrowserApiResult<P>] @param {P} path @param {string} [method] @returns {Promise<T>} */
  async function portalApi(path, method = 'GET') {
    const r = await fetch('/api' + path, { method, headers: { 'x-csrf-token': portalCsrf } });
    if (r.status === 401) {
      location.replace('/');
      throw Error('Sign in to continue');
    }
    const data = /** @type {BrowserHttpErrorBody} */ (await r.json());
    if (!r.ok) throw Error(data.error || 'Report unavailable');
    return /** @type {T} */ (/** @type {unknown} */ (data));
  }
  async function portalLoad(period) {
    const id = portalCustomer;
    $('#portal-status').textContent = 'Loading customer evidence…';
    $('#portal-report').replaceChildren();
    try {
      const data =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/customer-reports${string}`>>} */ (
          portalApi(
            '/tenants/' +
              encodeURIComponent(id) +
              '/customer-reports' +
              (period ? '?' + new URLSearchParams(period) : ''),
          )
        );
      if (id !== portalCustomer) return;
      describeLinkedCustomerReport($('#portal-report-landing'), data.reports, portalDate);
      $('#portal-report').innerHTML = customerReportBody(
        data,
        '/api/tenants/' + encodeURIComponent(id) + '/customer-reports',
        esc,
        portalDate,
      );
      const { startDate, endDate, timezone } = data.report.period;
      periodForm.elements.startDate.value = startDate;
      periodForm.elements.endDate.value = endDate;
      setTimezone(timezone);
      $('#portal-status').textContent = 'Read-only report. No deployment changes can be made here.';
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      $('#portal-status').textContent = e.message;
    }
  }
  $('#portal-customer').onchange = (e) => {
    portalSelectionRevision++;
    $('#portal-report-landing').hidden = true;
    $('#portal-report-landing').replaceChildren();
    delete $('#portal-report-landing').dataset.reportId;
    portalCustomer = /** @type {HTMLInputElement} */ (e.target).value;
    portalLoad();
  };
  periodForm.onsubmit = (e) => {
    e.preventDefault();
    portalLoad(
      /** @type {import('../types/wire.js').JsonObject} */ (
        /** @type {unknown} */ (
          Object.fromEntries(new FormData(/** @type {BrowserForm} */ (e.target)))
        )
      ),
    );
  };
  $('#portal-logout').onclick = async () => {
    await portalApi('/logout', 'POST');
    location.replace('/');
  };
  (async () => {
    try {
      const session = await portalApi('/session');
      portalCsrf = session.csrf;

      const customers = await portalApi('/tenants');
      $('#portal-customer').innerHTML = customers
        .map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`)
        .join('');
      $('#portal-customer-field').hidden = customers.length <= 1;
      const target = takeNotificationNavigation(customers);
      portalCustomer = target && 'customer' in target ? target.customer : customers[0]?.id;
      $('#portal-customer').value = portalCustomer || '';
      if (target?.denied)
        throw Error('You do not have access to the customer linked in this email.');
      if (target && 'customer' in target && target.report) {
        const root = $('#portal-report-landing'),
          revision = portalSelectionRevision;
        openLinkedCustomerReport(
          { customer: target.customer, report: target.report },
          root,
          () => revision === portalSelectionRevision && root.isConnected,
        );
      }
      if (portalCustomer) await portalLoad();
      else $('#portal-status').textContent = 'No customers assigned to this account.';
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      $('#portal-status').textContent = e.message;
    }
  })();
})();
