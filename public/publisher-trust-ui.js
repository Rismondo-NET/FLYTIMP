// @ts-check

// The same class as the server: also the spaces and fillers that render blank but are not the plain space.
const publisherInvisibleCharacters =
  /[\p{Cf}\p{Cc}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}   -   　ᅟᅠ⠀ㅤﾠ]/u;
// Jobs whose approval is being sent or was accepted; their row can outlive the request until the next poll.
const publisherTrustPending = new Set(),
  publisherTrustAccepted = new Set();

function visiblePublisherIdentity(value) {
  return Array.from(String(value), (character) =>
    publisherInvisibleCharacters.test(character)
      ? `[U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`
      : character,
  ).join('');
}

function publisherIdentityMarkup(value) {
  return `<bdi class="publisher-identity">${esc(visiblePublisherIdentity(value ?? '—'))}</bdi>`;
}

/** @param {BrowserJob} job */
function publisherWorkflowRestriction(job) {
  if (job.payload?.mspBulkTargetId) return 'Review this bulk assignment in Application sets.';
  if (job.payload?.campaignId && !job.payload.managedCampaign && !job.payload.guidedId)
    return 'Review the legacy campaign in Application sets, then start a new campaign with the current profile.';
  return '';
}

/** @param {BrowserJob} job */
function publisherMismatchEvidence(job) {
  const details = job?.details;
  if (job?.code !== 'INSTALLER_PUBLISHER_MISMATCH' || details?.signatureStatus !== 'Valid') return;
  const {
    actualCN,
    actualO,
    actualIssuer,
    expectedCN,
    expectedO,
    expectedPattern,
    expectedIssuer,
    mismatches,
  } = details;
  if (
    typeof actualCN !== 'string' ||
    typeof actualO !== 'string' ||
    typeof actualIssuer !== 'string' ||
    typeof expectedPattern !== 'string' ||
    typeof expectedIssuer !== 'string' ||
    !Array.isArray(mismatches)
  )
    return;
  return {
    actualCN,
    actualO,
    actualIssuer,
    expectedCN,
    expectedO,
    expectedPattern,
    expectedIssuer,
    mismatches,
  };
}

/** A mismatch that still waits for a decision; a resolved job keeps the comparison as evidence only. @param {BrowserJob} job */
function publisherMismatchOpen(job) {
  return !!publisherMismatchEvidence(job) && job.status === 'failed' && !job.resolution;
}

/** @param {BrowserJob} job */
const publisherProfileRemoved = (job) =>
  !!state.removedRecipe?.some((r) => r.id === job.payload?.recipeId);

/** @param {BrowserJob} job @param {ReturnType<typeof publisherMismatchEvidence>} evidence */
function canTrustPublisher(job, evidence) {
  return (
    evidence &&
    currentUser.role === 'admin' &&
    job.kind === 'build' &&
    job.status === 'failed' &&
    !job.resolution &&
    !!job.payload?.recipeId &&
    !publisherProfileRemoved(job) &&
    !publisherTrustAccepted.has(job.id) &&
    !publisherWorkflowRestriction(job) &&
    ![evidence.actualCN, evidence.actualO, evidence.actualIssuer].some((value) =>
      publisherInvisibleCharacters.test(value),
    ) &&
    [evidence.expectedPattern, evidence.actualCN, evidence.actualO].every(
      (value) => !/[*?\[\]]/.test(value),
    )
  );
}

/** @param {BrowserJob} job */
function publisherMismatchMarkup(job, sidebar = false) {
  const evidence = publisherMismatchEvidence(job);
  if (!evidence) return '';
  const row = (label, expected, found) =>
    `<tr><th scope="row">${label}</th><td>${publisherIdentityMarkup(expected)}</td><td>${publisherIdentityMarkup(found)}</td></tr>`;
  const {
    actualCN,
    actualO,
    actualIssuer,
    expectedCN,
    expectedO,
    expectedPattern,
    expectedIssuer,
    mismatches,
  } = evidence;
  const differences = [
    ...(mismatches.includes('CN') ? ['CN'] : []),
    ...(mismatches.includes('O') ? ['O'] : []),
    ...(mismatches.includes('issuer') ? ['issuer'] : []),
  ];
  const invisibleIdentity = [actualCN, actualO, actualIssuer].some((value) =>
    publisherInvisibleCharacters.test(value),
  );
  const open = publisherMismatchOpen(job),
    removed = publisherProfileRemoved(job),
    // The server refuses these as wildcards; the explanation already covers a wildcard in the stored pattern.
    wildcardIdentity =
      !mismatches.includes('pattern') &&
      [expectedPattern, actualCN, actualO].some((value) => /[*?\[\]]/.test(value)),
    needsSettings = invisibleIdentity || wildcardIdentity || mismatches.includes('pattern');
  const restriction = !open
    ? ''
    : removed
      ? 'This application profile was removed from the platform. Its job history is retained; add a profile in Applications to start new work.'
      : publisherTrustAccepted.has(job.id)
        ? 'Publisher saved. The work continues in Jobs.'
        : invisibleIdentity
          ? 'The certificate identity contains invisible characters. Review it in application settings.'
          : publisherWorkflowRestriction(job) ||
            (wildcardIdentity
              ? 'The certificate identity contains *, ?, [ or ], which cannot be approved here. Enter the exact CN and O in application settings.'
              : !needsSettings && currentUser.role !== 'admin'
                ? 'An administrator can approve this publisher.'
                : '');
  const editSettings =
    open &&
    !sidebar &&
    !removed &&
    needsSettings &&
    currentUser.role !== 'viewer' &&
    state.recipe?.some((r) => r.id === job.payload?.recipeId)
      ? '<button type="button" id="job-edit-recipe">Edit application settings</button>'
      : '';
  const explanation = mismatches.includes('pattern')
    ? `The stored pattern <code>${esc(visiblePublisherIdentity(expectedPattern))}</code> needs an exact CN and O. Review it in application settings.`
    : `The signature was valid. The certificate ${differences.join(' and ')} differed from the application settings.`;
  const action = canTrustPublisher(job, evidence)
    ? `<button type="button" ${sidebar ? `data-publisher-trust="${esc(job.id)}"` : 'id="job-publisher-trust"'}>Trust this publisher…</button>`
    : '';
  return `<section class="publisher-comparison"><h3>Publisher certificate</h3><p>${explanation}</p><table aria-label="Publisher certificate comparison"><thead><tr><th scope="col" data-sortable="false">Field</th><th scope="col" data-sortable="false">Expected</th><th scope="col" data-sortable="false">Found</th></tr></thead><tbody>${row('CN', expectedCN, actualCN)}${row('O', expectedO, actualO)}${expectedIssuer || mismatches.includes('issuer') || publisherInvisibleCharacters.test(actualIssuer) ? row('Issuer', expectedIssuer || 'Unpinned', actualIssuer) : ''}</tbody></table>${restriction ? `<p>${esc(restriction)}</p>` : ''}${action}${editSettings}</section>${!sidebar && job.error ? `<details class="technical-evidence"><summary>Original job message</summary><p>${esc(visiblePublisherIdentity(job.error))}</p></details>` : ''}`;
}

/** Leads to the publisher certificate in the open profile form. The warning can be older than the
 * profile, so its help is shown only for the publisher and the value it was about, and only while the
 * profile requires a signature: without that, no build compares the certificate.
 * @param {{publisher: string, current: string, suggestion?: string}} signer */
function showPublisherIdentityField({ publisher, current, suggestion }) {
  const form = /** @type {HTMLFormElement | null} */ (document.querySelector('#application-form')),
    input = /** @type {HTMLInputElement | null} */ (form?.elements.namedItem('signerPattern'));
  if (!input) return;
  const label = input.closest('label'),
    publisherInput = /** @type {HTMLInputElement} */ (form.elements.namedItem('publisher')),
    required = /** @type {HTMLInputElement} */ (form.elements.namedItem('requireSignature'));
  if (input.value === current) {
    const hint = document.createElement('div');
    hint.className = 'notice full-width publisher-identity-hint';
    label.after(hint);
    const show = () => {
      hint.hidden = !required.checked;
      const known = suggestion && publisherInput.value === publisher;
      hint.innerHTML = known
        ? `<p>The catalogue lists this certificate for the publisher: ${publisherIdentityMarkup(suggestion)}. The next build checks the installer against it.</p><button type="button">Use this identity</button>`
        : '<p>Copy both values from the installer in Windows: Properties, Digital Signatures, Details, View Certificate, Subject. Enter them as <code>CN="Name", O="Organization"</code>.</p>';
      if (known)
        hint.querySelector('button').onclick = () => {
          input.value = suggestion;
          markModalEdited();
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        };
    };
    publisherInput.addEventListener('input', show);
    required.addEventListener('change', show);
    show();
  }
  input.focus();
  label.scrollIntoView({ block: 'center' });
}

/** @param {BrowserJob} job */
function bindPublisherTrust(job) {
  const button = $('#job-publisher-trust');
  if (button) button.onclick = () => perform(() => confirmPublisherTrust(job));
}

/** @param {HTMLElement} dock @param {BrowserJob[]} jobs */
function bindSidebarPublisherTrust(dock, jobs) {
  const buttons = /** @type {NodeListOf<HTMLButtonElement>} */ (
    dock.querySelectorAll('[data-publisher-trust]')
  );
  for (const button of buttons)
    button.onclick = () =>
      perform(() =>
        confirmPublisherTrust(jobs.find((j) => j.id === button.dataset.publisherTrust)),
      );
}

/** @param {BrowserJob} job */
async function confirmPublisherTrust(job) {
  const evidence = publisherMismatchEvidence(job);
  if (!canTrustPublisher(job, evidence) || publisherTrustPending.has(job.id)) return;
  publisherTrustPending.add(job.id);
  try {
    await sendPublisherTrust(job, evidence);
  } finally {
    publisherTrustPending.delete(job.id);
  }
}

/** @param {BrowserJob} job @param {NonNullable<ReturnType<typeof publisherMismatchEvidence>>} evidence */
async function sendPublisherTrust(job, evidence) {
  // The server continues a deployment or campaign at its own build step instead of queuing a separate build.
  const next = job.payload?.guidedId
    ? {
        effect: 'continues the deployment from its build step',
        verb: 'continue deployment',
        done: 'Publisher saved. The deployment continues.',
      }
    : job.payload?.managedCampaign
      ? {
          effect: 'continues the campaign for this application',
          verb: 'continue campaign',
          done: 'Publisher saved. The campaign continues.',
        }
      : {
          effect: 'queues a new package build',
          verb: 'build again',
          done: 'Publisher saved. Build queued.',
        };
  const scope = tenantId,
    heading = $('#modal')?.open ? $('#modal-body h2') : null,
    { actualCN, actualO, actualIssuer, expectedPattern, expectedIssuer, mismatches } = evidence,
    replaceIssuer = !!expectedIssuer && mismatches.includes('issuer');
  const issuer = replaceIssuer
    ? `<dt>Replace pinned issuer with</dt><dd>${publisherIdentityMarkup(actualIssuer)}</dd>`
    : expectedIssuer
      ? `<dt>Keep pinned issuer</dt><dd>${publisherIdentityMarkup(expectedIssuer)}</dd>`
      : '';
  const confirmed = await confirmAction({
    heading: 'Trust this publisher?',
    description: `The installer for ${jobApplication(job)} had a valid signature. Every future build of this application profile must match the publisher identity below.`,
    detailsHtml: `<dl class="package-facts"><div><dt>Common name (CN)</dt><dd>${publisherIdentityMarkup(actualCN)}</dd></div><div><dt>Organization (O)</dt><dd>${publisherIdentityMarkup(actualO)}</dd></div>${issuer ? `<div>${issuer}</div>` : ''}</dl>${expectedIssuer ? '' : '<p>The issuer will stay unpinned.</p>'}<p>Confirming saves the publisher identity and ${next.effect}.</p>`,
    confirmLabel: replaceIssuer
      ? `Replace issuer and ${next.verb}`
      : `Trust publisher and ${next.verb}`,
  });
  if (!confirmed || scope !== tenantId || $('#shell')?.hidden || (heading && !heading.isConnected))
    return;
  await api(
    `/tenants/${encodeURIComponent(scope)}/jobs/${encodeURIComponent(job.id)}/trust-publisher`,
    'POST',
    {
      actualCN,
      actualO,
      actualIssuer,
      expectedPattern,
      expectedIssuer,
      replaceIssuer,
    },
  );
  publisherTrustAccepted.add(job.id);
  if (scope !== tenantId || $('#shell')?.hidden) return;
  if (heading?.isConnected) closeModal();
  toast(next.done);
  await refresh({ workspaceOnly: true });
}
