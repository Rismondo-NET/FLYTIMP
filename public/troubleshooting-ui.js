function investigationEvidenceData(evidence) {
  const data = evidence.data;
  let facts;
  if (evidence.kind === 'update-waiting') {
    facts = {
      Version: data.version,
      'Waiting since': data.since && date(data.since),
      Reason: data.reason,
    };
  } else if (evidence.kind === 'failure-class') {
    facts = {
      Classification: data.title || consoleLabel(data.class),
      Explanation: data.explanation,
      'Suggested response': consoleLabel(data.remedy),
      Basis: consoleLabel(data.basis),
    };
  } else if (evidence.kind === 'remediation-marker') {
    facts = {
      State: consoleLabel(data.state),
      Phase: consoleLabel(data.phase),
      Version: data.version,
      Attempts: data.attempts,
      'Exit code': data.exitCode,
      'Last attempt': data.lastAttemptAt && date(data.lastAttemptAt),
      'Last success': data.lastSuccessAt && date(data.lastSuccessAt),
      Classification: data.classification?.title,
      Explanation: data.classification?.explanation,
    };
  }
  const raw = `<pre class="evidence-pre">${esc(JSON.stringify(data, null, 2))}</pre>`;
  return facts
    ? `<dl class="status-facts">${Object.entries(facts)
        .map(
          ([label, value]) =>
            `<div><dt>${esc(label)}</dt><dd>${esc(value ?? 'Unknown') || 'Unknown'}</dd></div>`,
        )
        .join('')}</dl><details><summary>Raw evidence</summary>${raw}</details>`
    : raw;
}
function investigationMarkup(data) {
  const levels = {
    confirmed: 'Confirmed observations',
    hypothesis: 'Hypotheses to investigate',
    unavailable: 'Evidence gaps',
  };
  return `<h2>Why has this device not updated?</h2><p>${esc(data.name || data.appId)} · <span class="mono">${esc(data.deviceId)}</span></p><p>Investigated ${date(data.generatedAt)}. Confirmed observations describe their source and time; they are not all confirmed root causes.</p><div class="actions"><button id="investigation-report">App report</button>${currentUser.role !== 'viewer' ? '<button id="investigation-inspect">Refresh Intune configuration</button><button id="investigation-support">Prepare scoped support request</button>' : ''}</div><p id="investigation-error" class="error-text" role="alert"></p>${Object.entries(
    levels,
  )
    .map(
      ([level, label]) =>
        `<section class="panel"><h3>${label}</h3>${
          data.findings
            .filter((f) => f.level === level)
            .map(
              (f) =>
                `<article><h4>${esc(f.title)}</h4><p>${esc(f.explanation)}</p><p><strong>Next diagnostic step:</strong> ${esc(f.nextStep)}</p><p><strong>Expected effect:</strong> ${esc(f.effect)}</p><p>Evidence: ${f.evidence.map((id) => `<button type="button" data-investigation-evidence="${esc(id)}">${esc(id)}</button>`).join(' ')}${f.documentation ? ` · <a href="${esc(f.documentation)}" target="_blank" rel="noreferrer">Microsoft documentation</a>` : ''}</p></article>`,
            )
            .join('') || '<p>No conclusions in this category.</p>'
        }</section>`,
    )
    .join(
      '',
    )}<section class="panel"><h3>Evidence records</h3>${data.evidence.map((e) => `<details id="investigation-${esc(e.id)}"><summary>${esc(e.id)} · ${esc(e.kind)} · ${date(e.at)} · ${esc(e.freshness)}</summary><p>Source record: <span class="mono">${esc(e.recordId || 'Collection coverage')}</span></p>${investigationEvidenceData(e)}</details>`).join('')}</section>${currentUser.role !== 'viewer' ? `<section class="panel"><h3>Scoped support requests</h3><p>Manual, app-specific offline collection. Requests and observations expire automatically. No endpoint agent or remote collection is installed.</p>${data.supportRequests.map((r) => `<p>${esc(r.status)} · expires ${date(r.expiresAt)} · <span class="mono">${esc(r.id)}</span> ${r.status === 'awaiting-upload' ? `<button data-support-upload="${esc(r.id)}">Review structured bundle</button>` : ''} <button data-support-remove="${esc(r.id)}">Remove request and evidence</button></p>`).join('') || '<p>No active requests.</p>'}</section>` : ''}`;
}
async function troubleshootingForm(appId, deviceId, receipt = '') {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    base = `/troubleshooting/${encodeURIComponent(appId)}/devices/${encodeURIComponent(deviceId)}`;
  const current = () => scope === tenantId && directory === state.tenant.directoryId;

  const pending = modalCheckpoint(true);
  const data =
    await /** @type {Promise<BrowserApiResult<`/tenants/${string}/troubleshooting/${string}/devices/${string}`>>} */ (
      scoped(base)
    );
  if (!current()) return;
  if (!pending()) {
    if (receipt) toast(receipt, false, scope);
    return;
  }
  modal(investigationMarkup(data), { wide: true });
  const stillCurrent = modalCheckpoint();
  const action = async (button, work) => {
    button.disabled = true;
    try {
      await work();
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (stillCurrent() && current()) $('#investigation-error').textContent = e.message;
      else toast(e.message, true, scope);
    } finally {
      button.disabled = false;
    }
  };
  $('#investigation-report').onclick = () => perform(() => deviceReportingForm(appId));
  $('#investigation-inspect')?.addEventListener('click', (e) =>
    action(e.currentTarget, async () => {
      if (!current()) return;
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/troubleshooting/${string}/devices/${string}/inspect`>>} */ (
        scoped(base + '/inspect', 'POST', { expectedDirectoryId: directory })
      );
      if (current() && stillCurrent())
        await troubleshootingForm(appId, deviceId, 'Investigation updated.');
      else if (current()) toast('Investigation updated.', false, scope);
    }),
  );
  $('#investigation-support')?.addEventListener('click', () => supportRequestForm(appId, deviceId));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-investigation-evidence]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        const target = $('#investigation-' + b.dataset.investigationEvidence);
        /** @type {HTMLDetailsElement} */ (target).open = true;
        /** @type {HTMLElement} */ (target.querySelector('summary')).focus();
        target.scrollIntoView({ block: 'center' });
      }),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-support-upload]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        supportUploadForm(data.supportRequests.find((r) => r.id === b.dataset.supportUpload))),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-support-remove]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        action(b, async () => {
          if (!current()) return;
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/troubleshooting/support/${string}`>>} */ (
            scoped(
              '/troubleshooting/support/' + encodeURIComponent(b.dataset.supportRemove),
              'DELETE',
            )
          );
          if (current() && stillCurrent())
            await troubleshootingForm(appId, deviceId, 'Investigation updated.');
          else if (current()) toast('Investigation updated.', false, scope);
        })),
  );
}
function supportRequestForm(appId, deviceId) {
  const scope = tenantId,
    directory = state.tenant.directoryId;
  modal(
    `<h2>Prepare a scoped support request</h2><p>Designated device: <span class="mono">${esc(deviceId)}</span>. Application: <span class="mono">${esc(appId)}</span>.</p><p>Manually review only this application’s IME, PSADT or installer diagnostics on the designated device or lab. Enter structured results and artifact hashes into the supplied JSON template. Do not copy raw logs, user data, file paths, registry values or credentials. This action records a request; it runs nothing on the device.</p><form id="support-request-form"><label>Expire after hours<input name="expiresHours" type="number" min="1" max="168" value="24" required></label><label><input name="confirm" type="checkbox" required>I authorize this scoped offline evidence request.</label><p class="error-text" role="alert" id="support-error"></p><div class="dialog-footer"><button type="button" id="support-cancel">Back to investigation</button><button type="submit" class="primary">Create request</button></div></form>`,
  );
  $('#support-cancel').onclick = () => perform(() => troubleshootingForm(appId, deviceId));
  $('#support-request-form').onsubmit = async (e) => {
    e.preventDefault();
    if (scope !== tenantId || directory !== state.tenant.directoryId) return;
    const f = e.currentTarget,
      b = /** @type {HTMLButtonElement} */ (
        /** @type {BrowserForm} */ (f).querySelector('[type=submit]')
      );
    const stillCurrent = modalCheckpoint();
    b.disabled = true;
    try {
      const r = await scoped(
        `/troubleshooting/${encodeURIComponent(appId)}/devices/${encodeURIComponent(deviceId)}/support`,
        'POST',
        {
          expectedDirectoryId: directory,
          expiresHours: Number(/** @type {BrowserForm} */ (f).elements.expiresHours.value),
          confirm: /** @type {BrowserForm} */ (f).elements.confirm.checked,
        },
      );
      if (scope !== tenantId || directory !== state.tenant.directoryId) return;
      if (stillCurrent()) supportUploadForm(r);
      else toast('Support request created.', false, scope);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (stillCurrent() && scope === tenantId && directory === state.tenant.directoryId)
        $('#support-error').textContent = e.message;
      else toast(e.message, true, scope);
    } finally {
      b.disabled = false;
    }
  };
}
function supportUploadForm(request) {
  const scope = tenantId,
    directory = state.tenant.directoryId;

  let preview = null;
  const sample = {
    schemaVersion: 1,
    requestId: request.id,
    appId: request.appId,
    deviceId: request.deviceId,
    collectedAt: new Date().toISOString(),
    observations: [
      {
        kind: 'detection',
        observedAt: new Date().toISOString(),
        source: 'ime-log',
        result: 'unknown',
      },
    ],
  };
  modal(
    `<h2>Review structured support evidence</h2><p>${esc(request.scope)}. Expires ${date(request.expiresAt)}.</p><p>Replace the template with actual observations. This is operator-supplied evidence, not an automatically verified endpoint result. Maximum JSON size: 64 KiB; up to 100 observations. Optional observation fields: errorHex, exitCode, version, artifactSha256. Other fields are discarded.</p><form id="support-upload-form"><label>Structured observations<textarea name="bundle" rows="13" required spellcheck="false">${esc(JSON.stringify(sample, null, 2))}</textarea></label><button type="button" id="support-preview">Preview retained fields</button><div id="support-preview-result"></div><label><input name="confirm" type="checkbox" required disabled>I reviewed the retained fields and confirm their device, application, source and timestamps.</label><p id="support-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="support-back">Back to investigation</button><button type="submit" class="primary" disabled>Store reviewed evidence</button></div></form>`,
  );
  const stillCurrent = modalCheckpoint();
  const f = $('#support-upload-form'),
    submit = /** @type {HTMLButtonElement} */ (f.querySelector('[type=submit]')),
    current = () => stillCurrent() && scope === tenantId && directory === state.tenant.directoryId;
  f.elements.bundle.oninput = () => {
    preview = null;
    submit.disabled = true;
    f.elements.confirm.disabled = true;
    f.elements.confirm.checked = false;
    $('#support-preview-result').textContent = 'Preview the changed observations again.';
  };
  $('#support-back').onclick = () =>
    perform(() => troubleshootingForm(request.appId, request.deviceId));
  $('#support-preview').onclick = async () => {
    const b = $('#support-preview');
    b.disabled = true;
    try {
      if (!current()) return;
      if (new TextEncoder().encode(f.elements.bundle.value).length > 65536)
        throw Error('Support bundle exceeds 64 KiB');

      const original = f.elements.bundle.value,
        input = JSON.parse(original),
        result =
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/troubleshooting/support/${string}/preview`>>} */ (
            scoped(
              '/troubleshooting/support/' + encodeURIComponent(request.id) + '/preview',
              'POST',
              input,
            )
          );
      if (!current() || f.elements.bundle.value !== original) return;
      preview = result;
      $('#support-preview-result').innerHTML =
        `<p>${esc(result.redaction)}</p><pre class="evidence-pre">${esc(JSON.stringify(result.bundle, null, 2))}</pre>`;
      submit.disabled = false;
      f.elements.confirm.disabled = false;
      $('#support-error').textContent = '';
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      preview = null;
      submit.disabled = true;
      if (current()) $('#support-error').textContent = e.message;
    } finally {
      b.disabled = false;
    }
  };
  f.onsubmit = async (e) => {
    e.preventDefault();
    if (!preview || !current()) return;
    submit.disabled = true;
    try {
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/troubleshooting/support/${string}/upload`>>} */ (
        scoped('/troubleshooting/support/' + encodeURIComponent(request.id) + '/upload', 'POST', {
          bundle: preview.bundle,
          revision: preview.revision,
          confirm: f.elements.confirm.checked,
        })
      );
      if (current()) await troubleshootingForm(request.appId, request.deviceId, 'Evidence saved.');
      else if (scope === tenantId && directory === state.tenant.directoryId)
        toast('Evidence saved.', false, scope);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (current()) $('#support-error').textContent = e.message;
      else toast(e.message, true, scope);
      submit.disabled = false;
    }
  };
}
