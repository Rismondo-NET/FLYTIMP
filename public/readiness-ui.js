/** @type {BrowserReadinessData} */
let readinessSummary = null,
  curatedApps = /** @type {BrowserCuratedApp[]} */ ([]);
function readinessLoadingText() {
  return currentConsoleDetails()?.readiness.error
    ? 'Package readiness unavailable. Refresh to try again.'
    : 'Loading package readiness…';
}
function recipeReadinessCheck(recipeId) {
  return consoleDetailReady('readiness')
    ? readinessSummary.recipes.find((r) => r.recipeId === recipeId)
    : undefined;
}
function recipeBuildAction(recipe, primary = true) {
  if (!consoleDetailReady('readiness'))
    return `<small role="status">${readinessLoadingText()}</small>`;
  const check = recipeReadinessCheck(recipe.id);
  return check?.sourceDiscovered && !check.recipeComplete
    ? `<div><button type="button" disabled>Configure recipe first</button><small class="error-text">${check.issues.map(esc).join(' ')}</small></div>`
    : button('Build package', 'build', recipe.id, primary ? 'small primary' : 'small');
}
const readinessLabel = (level) =>
  ({
    'not-discovered': 'Not discovered',
    'source-discovered': 'Source discovered',
    'recipe-complete': 'Recipe complete',
    'package-built': 'Package built',
    'endpoint-lifecycle-tested': 'Endpoint lifecycle tested',
  })[level] || level;
function recipeReadiness(r) {
  if (!consoleDetailReady('readiness')) return `<p role="status">${readinessLoadingText()}</p>`;
  const s = recipeReadinessCheck(r.id);
  return s
    ? `<section class="library-readiness"><h3>Package status</h3><p>${esc(readinessLabel(s.level))}</p>${s.issues.length ? `<p class="error-text">${s.issues.map(esc).join('; ')}</p>` : ''}${s.staleBuilds ? `<p class="muted">${s.packageSummary?.state === 'current' ? 'A package matches the current settings.' : s.staleBuilds + ' historical package' + (s.staleBuilds === 1 ? ' uses' : 's use') + ' earlier inputs. Build a package to use the current settings.'} Older build validation is available in Packages &amp; jobs.</p>` : ''}${readinessSummary.policy.enabled ? '<p>Endpoint validation is required before publication. Review the selected package’s validation results in Packages &amp; jobs.</p>' : ''}</section>`
    : '';
}
function validationPolicySettings() {
  return `<section class="panel"><h2>Publication validation</h2><p id="validation-policy-status" role="status">${validationPolicyStatus()}</p>${button(currentUser.role === 'admin' ? 'Configure validation policy' : 'View validation policy', 'validation-policy')}</section>`;
}
function validationPolicyStatus() {
  if (!consoleDetailReady('readiness')) return readinessLoadingText();
  return readinessSummary.policy.enabled
    ? 'Required endpoint scenarios: ' +
        readinessSummary.policy.requiredScenarios.map(esc).join(', ')
    : 'Optional validation policy is off. Existing publication behavior is preserved.';
}
function curatedView() {
  return (
    title(
      '',
      'Maintained recipes',
      consoleCount(curatedApps.length, 'maintained recipe') +
        ' from Catalogue. Historical builds record what was tested at the time.',
    ) +
    (curatedApps.length
      ? `<section class="panel recipe-evidence-panel"><table data-sort="off"><caption class="visually-hidden">Maintained recipes</caption><thead><tr><th scope="col">Application</th><th scope="col">Signer</th><th scope="col">Install command</th><th scope="col">Endpoint validation</th><th scope="col">Actions</th></tr></thead><tbody>${curatedApps.map(curatedRecipeRow).join('')}</tbody></table></section>`
      : empty('No maintained recipes', 'Maintained recipe defaults and evidence appear here.'))
  );
}
function curatedRecipeRow(c) {
  return `<tr><th scope="row"><strong>${esc(c.records[0]?.name || c.id)}</strong><details class="recipe-evidence"><summary aria-controls="recipe-evidence-${esc(c.id)}">Recipe and evidence</summary></details></th><td>${esc(c.publisherIdentity)}</td><td>${esc(c.switches)}</td><td>${/** @type {BrowserCuratedApp & { endpointLifecycleTested?: boolean }} */ (c).endpointLifecycleTested ? 'Endpoint lifecycle tested' : 'Not verified on endpoints'}</td><td><div class="actions" ${c.records.length > 1 ? `data-msp-overflow="More sources for ${esc(c.records[0]?.name || c.id)}"` : ''}>${c.records.map((r) => button('Inspect ' + ({ evergreen: 'Evergreen', winget: 'WinGet' }[r.provider] || r.provider), 'inspect-source', r.provider + ':' + r.id)).join('')}</div></td></tr><tr class="recipe-evidence-row" id="recipe-evidence-${esc(c.id)}"><td colspan="5"><p>${esc(c.limitations)}</p><h3>Recipe defaults · revision ${esc(c.revision)}</h3><pre class="code-block">${esc(JSON.stringify(c.recipeDefaults, null, 2))}</pre><small class="mono">${esc(c.defaultsRevision)}</small><h3>Historical validation evidence</h3>${c.history.map((h) => `<div>${badge(h.level)}<p>${esc([h.validationMode, h.testedOn, h.version, h.architecture].filter(Boolean).join(' · '))}</p><p>${esc(h.summary)}</p><pre class="code-block">${esc(JSON.stringify(h, null, 2))}</pre></div>`).join('')}<p>Imported from catalog/curated.json. These reports retain their original validation level and cannot approve a current build.</p><p>${c.documentation.map((url) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(new URL(url).hostname)}</a>`).join(' · ')}</p></td></tr>`;
}
function validationScenarioLabel(scenario) {
  const updateScenarios = {
    'update-absent': 'Update when absent',
    'update-older': 'Update when an older version is installed',
    'update-equal': 'Update when the same version is installed',
    'update-newer': 'Update when a newer version is installed',
  };
  return updateScenarios[scenario] || consoleLabel(scenario);
}
async function validationPolicyForm() {
  const pending = modalCheckpoint(true);
  const details = currentConsoleDetails();
  const data = consoleDetailReady('readiness')
    ? await scoped('/readiness')
    : (await waitForConsoleDetail('readiness')) && readinessSummary;
  if (!pending()) return;
  if (!data || details !== currentConsoleDetails()) return;
  const p = data.policy,
    disabled = currentUser.role !== 'admin';
  modal(
    `<h2>Publication validation policy</h2><p>Selected scenarios require passing endpoint evidence for the exact build. Simulated and local checks remain visible but cannot satisfy this policy. Applies to manual, scheduled and campaign uploads.</p><form id="validation-policy-form"><label class="check-row"><input name="enabled" type="checkbox" ${p.enabled ? 'checked' : ''} ${disabled ? 'disabled' : ''}>Require validation before publication</label><div class="field-grid">${data.scenarios.map((s) => `<label class="check-row"><input name="scenario" type="checkbox" value="${esc(s)}" ${p.requiredScenarios.includes(s) ? 'checked' : ''} ${disabled ? 'disabled' : ''}>${esc(validationScenarioLabel(s))}</label>`).join('')}</div><div class="dialog-footer"><button type="button" id="validation-policy-cancel">${disabled ? 'Done' : 'Cancel'}</button>${disabled ? '' : '<button class="primary" type="submit">Save validation policy</button>'}</div></form>`,
  );
  $('#validation-policy-cancel').onclick = closeModal;
  $('#validation-policy-form').onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      await scoped('/readiness/policy', 'PUT', {
        revision: p.revision,
        enabled: /** @type {BrowserForm} */ (e.target).enabled.checked,
        requiredScenarios: new FormData(/** @type {BrowserForm} */ (e.target)).getAll('scenario'),
      });
      if (stillCurrent()) closeModal();
      await refresh();
      toast('Publication validation policy saved.', false, details.scope);
    });
  };
}
async function readinessForm(id, receipt = '') {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    b = state.build.find((b) => b.id === id),
    s = await scoped(`/builds/${id}/readiness`),
    write = currentUser.role !== 'viewer';
  if (!pending()) {
    if (receipt) toast(receipt, false, scope);
    return;
  }
  modal(
    `<h2>${esc(b.recipe.name)} · readiness</h2><p>${badge(readinessLabel(s.level))} · Built ${date(s.builtAt)}</p><p>Endpoint lifecycle tested requires passing clean install, upgrade, uninstall, detection and all four update applicability scenarios. Each result is an authenticated operator attestation for the recorded environment.</p>${s.invalidation.length ? `<div class="notice">Evidence invalidation: ${s.invalidation.map(esc).join('; ')}</div>` : ''}<div class="table-wrap"><table><thead><tr><th>Scenario</th><th>Endpoint result</th><th>Tested at</th><th>Observations</th></tr></thead><tbody>${s.matrix.map((m) => `<tr><td>${esc(validationScenarioLabel(m.scenario))}</td><td>${badge(m.result)}</td><td data-sort-value="${Date.parse(m.testedAt) || 0}">${date(m.testedAt)}</td><td>${m.observations}</td></tr>`).join('')}</tbody></table></div>${b.signerIdentity ? `<details><summary>Installer signer certificate</summary><p>Review these CN, O and issuer values before pinning them in application settings.</p><pre>${esc(JSON.stringify(b.signerIdentity, null, 2))}</pre></details>` : ''}<details><summary>Exact build identity & revisions</summary><pre>${esc(JSON.stringify(s.identity, null, 2))}</pre></details><h3>Evidence history</h3>${s.evidence.length ? s.evidence.map((e) => `<details><summary>${esc(validationScenarioLabel(e.scenario))} · ${esc(e.result)} · ${esc(e.level)} · ${date(e.testedAt)}${e.stale ? ' · STALE' : ''}</summary><p>Recorded ${date(e.recordedAt)} by ${esc(e.actor)} · ${esc(e.origin)}${e.sharedFrom ? ' · explicitly shared' : ''}</p><p>${esc(e.environment)}</p><pre>${esc(e.notes)}</pre>${e.attachment ? `<p>${esc(e.attachment.name)}</p><pre>${esc(e.attachment.text)}</pre>` : ''}${currentUser.role === 'admin' ? `<button type="button" data-share-evidence="${esc(e.id)}">Share this evidence explicitly</button>` : ''}</details>`).join('') : '<p>No validation evidence attached. A successful build never implies endpoint testing.</p>'}${write && s.identity ? `<h3>Attach evidence</h3><form id="evidence-form"><div class="field-grid"><label>Scenario<select name="scenario">${s.matrix.map((m) => `<option value="${esc(m.scenario)}">${esc(validationScenarioLabel(m.scenario))}</option>`).join('')}</select></label><label>Result<select name="result"><option>not-tested</option><option>blocked</option><option>failed</option><option>passed</option></select></label><label>Validation level<select name="level"><option value="simulated">Simulated / mocked</option><option value="local">Local script or build check</option><option value="endpoint">Actual isolated endpoint</option></select></label><label>Test timestamp<input name="testedAt" type="datetime-local" required></label></div><label>Environment / OS / execution context<input name="environment" required minlength="3" maxlength="1000" placeholder="Lab VM, Windows version, SYSTEM/user context"></label><label>Observed behavior and limitations<textarea name="notes" required maxlength="20000"></textarea></label><label>Optional text log<input name="attachment" type="file" accept=".txt,.log,.json"></label><label><input name="verified" type="checkbox" required>I verified the exact hashes/revisions above; this level describes how this scenario was actually tested.</label></form><details><summary>Import an existing evidence JSON record</summary><p>Keep its original level, identityDigest, scenario, result and testedAt. Missing provenance cannot approve a build.</p><input id="evidence-import" type="file" accept=".json" aria-label="Import evidence JSON"></details><p><a href="/api/tenants/${encodeURIComponent(scope)}/builds/${encodeURIComponent(id)}/validation-request" target="_blank" rel="noopener">Open exact validation request JSON</a> · No VM runs automatically.</p>` : ''}<div class="dialog-footer">${currentUser.role === 'admin' && s.identity && !s.invalidation.length ? '<button type="button" class="footer-secondary" id="validation-override">Record scoped publication override</button>' : ''}<button type="button" id="readiness-done">${write && s.identity ? 'Cancel' : 'Done'}</button>${write && s.identity ? '<button type="submit" form="evidence-form" class="primary">Attach private evidence</button>' : ''}</div>`,
    { wide: true },
  );
  $('#readiness-done').onclick = closeModal;
  $('#evidence-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      const f = /** @type {BrowserForm} */ (e.target),
        body = {
          identityDigest: s.identity.digest,
          scenario: f.scenario.value,
          result: f.result.value,
          level: f.level.value,
          testedAt: new Date(f.testedAt.value).toISOString(),
          environment: f.environment.value,
          notes: f.notes.value,
        };
      const file = f.attachment.files[0];
      if (file) {
        if (file.size > 200000) throw Error('Text evidence must be at most 200 KB');
        body.attachment = { name: file.name, text: await whileWaiting(file.text()) };
      }
      await api(`/tenants/${scope}/builds/${id}/evidence`, 'POST', body);
      if (stillCurrent()) await readinessForm(id, 'Evidence saved.');
      else toast('Evidence saved.', false, scope);
    });
  });
  $('#evidence-import')?.addEventListener('change', (e) =>
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      const f = /** @type {HTMLInputElement} */ (e.target).files[0];
      if (!f) return;
      if (f.size > 250000) throw Error('Evidence JSON is too large');
      const input = JSON.parse(await whileWaiting(f.text()));
      await api(`/tenants/${scope}/builds/${id}/evidence`, 'POST', {
        ...input,
        origin: 'historical',
      });
      if (stillCurrent()) await readinessForm(id, 'Evidence saved.');
      else toast('Evidence saved.', false, scope);
    }),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-share-evidence]')
  ).forEach((el) => (el.onclick = () => shareEvidenceForm(el.dataset.shareEvidence)));
  $('#validation-override')?.addEventListener('click', () => overrideForm(id));
}
function shareEvidenceForm(id) {
  const scope = tenantId;
  modal(
    `<h2>Share private validation evidence</h2><p>This explicitly copies the complete report and attached log to the selected customer. Only an identical build identity is accepted.</p><form id="evidence-share-form"><label>Target customer<select name="tenantId">${tenants
      .filter((t) => t.id !== scope)
      .map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`)
      .join(
        '',
      )}</select></label><label>Exact target build ID<input name="buildId" required></label><label>Sharing reason<textarea name="reason" required minlength="10" maxlength="2000"></textarea></label><div class="dialog-footer"><button type="button" id="evidence-share-cancel">Cancel</button><button type="submit" class="primary">Share report and attachment</button></div></form>`,
  );
  $('#evidence-share-cancel').onclick = closeModal;
  $('#evidence-share-form').onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      await api(
        `/tenants/${scope}/evidence/${id}/share`,
        'POST',
        /** @type {import('../types/wire.js').JsonObject} */ (
          /** @type {unknown} */ (
            Object.fromEntries(new FormData(/** @type {BrowserForm} */ (e.target)))
          )
        ),
      );
      if (stillCurrent()) closeModal();
      toast('Evidence explicitly shared and audited.', false, scope);
    });
  };
}
function overrideForm(id) {
  const scope = tenantId;
  modal(
    '<h2>Scoped publication override</h2><p>An override applies only to this customer, exact build, policy revision and publication purpose. It does not change the validation results or endpoint-tested label.</p><form id="override-form"><label>Purpose<select name="purpose"><option value="update">Update only</option><option value="install">Installation</option></select></label><label>Reason<textarea name="reason" required minlength="10" maxlength="2000"></textarea></label><div class="dialog-footer"><button type="button" id="validation-override-cancel">Cancel</button><button type="submit" class="primary">Record override</button></div></form>',
  );
  $('#validation-override-cancel').onclick = closeModal;
  $('#override-form').onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      const o = await api(`/tenants/${scope}/builds/${id}/validation-overrides`, 'POST', {
        updatesOnly: /** @type {BrowserForm} */ (e.target).purpose.value === 'update',
        reason: /** @type {BrowserForm} */ (e.target).reason.value,
      });
      if (!stillCurrent()) return toast('Override recorded.', false, scope);
      modal(
        `<h2>Override recorded</h2><p>Paste this ID into the publication form for the selected purpose. It can authorize one publication.</p><pre>${esc(o.id)}</pre>`,
      );
    });
  };
}
async function handleReadiness(action, id) {
  if (action === 'readiness') {
    await readinessForm(id);
    return true;
  }
  if (action === 'validation-policy') {
    await validationPolicyForm();
    return true;
  }
  return false;
}
