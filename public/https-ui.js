let httpsConfiguration = /** @type {BrowserHttpsData} */ (null),
  httpsLoading = false,
  httpsCheckedAt = '',
  httpsLoadError = '';
function httpsView() {
  if (currentUser.role !== 'admin')
    return empty(
      'Administrator access required',
      'Only platform administrators can inspect HTTPS configuration.',
    );
  const data = httpsConfiguration;
  let html = title(
    'PLATFORM SECURITY',
    'HTTPS',
    data?.configured
      ? data.supported
        ? 'Review or renew the console certificate.'
        : 'Review the certificate securing this console.'
      : data
        ? 'Check whether this installation manages its HTTPS listener.'
        : 'Check the console’s HTTPS configuration.',
    adminChecked(httpsCheckedAt, '<button id="https-refresh" class="link-button">Refresh</button>'),
  );
  if (httpsLoadError)
    return html + '<p class="error-text" role="alert">' + esc(httpsLoadError) + '</p>';
  if (!httpsConfiguration) return html + '<p role="status">Loading certificate…</p>';
  if (!data.configured)
    return (
      html +
      empty(
        'HTTPS is not configured here',
        'This console has no managed HTTPS listener. The Windows installer configures HTTPS during installation.',
      )
    );
  const cert = data.certificate;
  html += `<section class="panel"><h2>Console certificate</h2><p>${esc(data.publicUrl || 'Console address has not been saved')} · Port ${Number(data.port)}</p><p>${cert.daysRemaining < 0 ? 'Expired' : cert.daysRemaining + ' days remaining'}</p><dl class="package-facts"><dt>Subject</dt><dd>${esc(cert.subject)}</dd><dt>Issuer</dt><dd>${esc(cert.issuer)}</dd><dt>Names</dt><dd>${esc(cert.names)}</dd><dt>Valid until</dt><dd>${date(cert.validTo)}</dd><dt>SHA-256 fingerprint</dt><dd class="mono">${esc(cert.fingerprint)}</dd></dl></section>`;
  if (data.operation)
    html +=
      '<section class="panel"><h2>Renewal outcome</h2><p>' +
      esc(data.operation.phase) +
      ' · ' +
      esc(data.operation.message) +
      '</p>' +
      (data.operation.rollback ? '<p>Rollback: ' + esc(data.operation.rollback) + '</p>' : '') +
      '</section>';
  if (data.supported)
    html +=
      '<section class="panel"><h2>Replace or renew the certificate</h2><p>Upload a PFX for this hostname. The console checks it and uses it for new connections. Running work and sign-ins continue. If the check fails, the previous certificate stays in use.</p><p class="muted">To renew it automatically, create an automation credential with <strong>Read the console certificate</strong> and <strong>Replace the console certificate</strong>.</p><button id="https-renew" ' +
      (data.operation?.phase === 'installing' ? 'disabled' : '') +
      '>Renew certificate</button></section>';
  return html;
}
function bindHttps() {
  if (page !== 'https' || currentUser.role !== 'admin') return;
  const load = async () => {
    httpsLoading = true;
    httpsLoadError = '';
    try {
      httpsConfiguration = await api('/https-settings');
      httpsCheckedAt = new Date().toISOString();
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      httpsLoadError = error.message;
    } finally {
      httpsLoading = false;
      if (page === 'https') render();
    }
  };
  if (!httpsConfiguration && !httpsLoading && !httpsLoadError) load();
  $('#https-refresh')?.addEventListener('click', load);
  $('#https-renew')?.addEventListener('click', httpsRenewalForm);
}

async function certificateFilePayload(file) {
  if (!file || !/\.(pfx|p12)$/i.test(file.name) || !file.size || file.size > 1024 ** 2)
    throw Error('Choose a PFX or P12 file of at most 1 MiB.');
  return {
    fileName: file.name,
    pfx: btoa(
      Array.from(new Uint8Array(await whileWaiting(file.arrayBuffer())), (c) =>
        String.fromCharCode(c),
      ).join(''),
    ),
  };
}
function httpsRenewalForm() {
  if (currentUser.role !== 'admin') return;
  const hostname = new URL(httpsConfiguration.publicUrl).hostname;
  modal(
    '<h2>Renew certificate · ' +
      esc(hostname) +
      '</h2><p>The PFX must contain the private key and the issuing certificates. Confirm the hostname to replace the certificate.</p><form id="https-renew-form"><div class="field-grid"><label>PFX certificate<input name="certificate" type="file" accept=".pfx,.p12" required></label><label>PFX password<input name="password" type="password" autocomplete="new-password"></label><label class="full-width">Type ' +
      esc(hostname) +
      ' to confirm<input name="confirmHostname" required autocomplete="off"></label></div><p id="https-renew-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="https-renew-cancel">Cancel</button><button class="primary">Renew certificate</button></div></form>',
    { wide: true },
  );
  const form = $('#https-renew-form');
  let pending = false;
  $('#https-renew-cancel').onclick = closeModal;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (pending) return;
    pending = true;
    try {
      const stillCurrent = modalCheckpoint();
      const payload = await certificateFilePayload(form.elements.certificate.files[0]);
      payload.password = form.elements.password.value;
      payload.confirmHostname = form.elements.confirmHostname.value;
      httpsConfiguration = await api('/https-settings/renew', 'POST', payload);
      form.elements.password.value = '';
      if (stillCurrent()) closeModal();
      render();
      toast(
        httpsConfiguration.operation?.phase === 'completed'
          ? 'Certificate replaced.'
          : 'The certificate was not replaced. Review the renewal outcome.',
        false,
        true,
      );
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(form, '#https-renew-error', error.message, true);
    } finally {
      pending = false;
    }
  };
}
setInterval(async () => {
  if (
    page !== 'https' ||
    currentUser.role !== 'admin' ||
    httpsConfiguration?.operation?.phase !== 'installing' ||
    $('#modal')?.open
  )
    return;
  try {
    httpsConfiguration = await api('/https-settings');
    render();
  } catch {}
}, 5000);
