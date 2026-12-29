function signingSettings() {
  const s = state.tenant.settings.codeSigning || {
      enabled: false,
      certificateThumbprint: '',
      timestampServer: 'http://timestamp.digicert.com',
    },
    admin = currentUser.role === 'admin';
  return `<form id="signing-form" class="panel"><div class="panel-title"><h2>Code signing</h2>${badge(s.enabled ? 'enabled' : 'disabled')}</div><p class="muted">Optional for this customer. Signs generated PSADT files, detection and update requirement scripts with SHA256 and a verified timestamp.</p><fieldset ${admin ? '' : 'disabled'}><div class="field-grid signing-fields"><div><label class="check-row"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}>Sign new packages</label><div class="signing-certificate"><label>Certificate on the Windows worker<select name="certificateThumbprint" aria-describedby="signing-certificate-help"><option value="">Select a certificate</option>${s.certificateThumbprint ? `<option selected value="${esc(s.certificateThumbprint)}">${esc(s.certificateThumbprint)}</option>` : ''}</select></label><button type="button" id="signing-refresh">Load certificates</button><small id="signing-certificate-help" class="muted">Local Computer → Personal. The worker account needs access to the private key.</small></div></div><div><label>Timestamp server<input name="timestampServer" type="url" value="${esc(s.timestampServer)}" required><small>PowerShell requires an HTTP Authenticode timestamp endpoint. Missing timestamps stop the build.</small></label></div></div><div id="signing-status" role="status" aria-live="polite"></div><div class="actions signing-save"><p class="muted">${admin ? 'Deploy the signing certificate to client Trusted Publishers and its CA chain to the appropriate trust stores before using signed packages. Intune script signature enforcement is enabled for signed builds.' : 'Only platform administrators can change the signing certificate or policy.'} Existing builds keep their original signing policy.</p><div class="actions"><button type="button" id="signing-validate">Validate certificate</button><button class="primary">Save signing policy</button></div></div></fieldset></form>`;
}
function bindSigning() {
  const form = $('#signing-form');
  if (!form || currentUser.role !== 'admin') return;
  const profile = () => ({
    enabled: form.elements.enabled.checked,
    certificateThumbprint: form.elements.certificateThumbprint.value,
    timestampServer: form.elements.timestampServer.value,
  });
  $('#signing-refresh').onclick = () =>
    perform(async () => {
      const select = form.elements.certificateThumbprint,
        chosen = select.value,
        tenant = tenantId;
      $('#signing-status').textContent = 'Reading certificate store…';

      const result = await scoped('/signing/certificates');
      if (!form.isConnected || tenant !== tenantId) return;
      select.innerHTML =
        '<option value="">Select a certificate</option>' +
        result.certificates
          .map(
            (c) =>
              `<option value="${esc(c.thumbprint)}" ${c.thumbprint === chosen ? 'selected' : ''} ${!c.validNow || !c.hasPrivateKey ? 'disabled' : ''}>${esc(c.subject)} · expires ${esc(new Date(c.notAfter).toLocaleDateString())} · ${esc(c.thumbprint.slice(-8))}${!c.hasPrivateKey ? ' · no private key' : !c.validNow ? ' · outside validity period' : ''}</option>`,
          )
          .join('');
      if (chosen && !result.certificates.some((c) => c.thumbprint === chosen))
        select.insertAdjacentHTML(
          'beforeend',
          `<option selected value="${esc(chosen)}">Configured certificate missing: ${esc(chosen)}</option>`,
        );
      $('#signing-status').textContent = result.certificates.length
        ? `${result.certificates.length} code signing certificates found.`
        : 'No code signing certificates found. Import a certificate with its private key on the Windows worker, then reload.';
    });
  $('#signing-validate').onclick = () =>
    perform(async () => {
      const result = await scoped('/signing/validate', 'POST', profile());
      if (form.isConnected) $('#signing-status').textContent = result.message;
    });
  form.onsubmit = (e) => {
    e.preventDefault();
    const scope = tenantId;
    perform(async () => {
      await scoped('/signing', 'PUT', profile());
      await refresh();
      toast('Signing policy saved for new builds.', false, scope);
    });
  };
}
