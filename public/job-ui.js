// Job outcomes describe server work, separately from installation on devices.
let jobView = { tenant: null, query: '', status: 'all', limit: 50 };
/** @param {BrowserJob} job */
function jobRetryOwner(job) {
  if (job.retryWorkflow) return job.retryWorkflow;
  if (job.payload?.guidedId) return 'deployment workflow';
  return job.payload?.managedCampaign || job.payload?.mspBulkTargetId ? 'Application sets' : null;
}
/** @param {BrowserJob} job */
const jobCanOpenDeployment = (job) =>
  jobRetryOwner(job) === 'deployment workflow' &&
  !!job.payload?.guidedId &&
  ['active', 'attention'].includes(job.deploymentWorkflow?.status);
/** @param {BrowserJob} job */
const jobDeploymentClosed = (job) =>
  ['cancelled', 'completed'].includes(job.deploymentWorkflow?.status);
/** @param {BrowserJob} job */
function jobWorkflowOutcome(job) {
  if (!['failed', 'interrupted'].includes(job.status)) return '';
  const workflow = jobRetryOwner(job);
  if (!workflow) return '';
  if (workflow === 'Application sets')
    return 'Continue from the reviewed checkpoint in Application sets.';
  const status = job.deploymentWorkflow?.status;
  if (status === 'unavailable') return 'This deployment workflow is no longer available.';
  if (!jobDeploymentClosed(job))
    return 'Open the deployment workflow in Deployment progress to continue from its last checkpoint.';
  const noUpload =
    job.kind === 'publish' && job.uploadAttempted === false && !job.result?.publicationId;
  const delivered = job.laterDelivery;
  return [
    `The deployment workflow was ${status}.`,
    noUpload && 'Nothing was uploaded by this job.',
    delivered && `${delivered.application} ${delivered.version} was delivered afterwards.`,
  ]
    .filter(Boolean)
    .join(' ');
}
function jobContextOptions(job) {
  return {
    recipeId: job.payload?.recipeId,
    appId:
      job.payload?.replacement?.appId ||
      job.payload?.appId ||
      job.payload?.externalApp?.appId ||
      job.stagedUpdate?.appId ||
      job.result?.appId ||
      state.publication?.find((p) => p.id === job.payload?.publicationId)?.appId,
  };
}
/** @param {BrowserJob & {errorCode?: string | number, hasValidationOverride?: boolean}} job
 * @param {BrowserBuild & {patchOnly?: boolean, updatesSupported?: boolean}} [build] */
function jobUploadState(job, build) {
  if (
    job?.kind !== 'publish' ||
    !['failed', 'interrupted'].includes(job.status) ||
    job.resolution ||
    job.payload?.replacement
  )
    return null;
  const payload =
      /** @type {BrowserJobPayload & {automatic?: boolean, updatesOnly?: boolean, allowDuplicate?: boolean, overrideId?: string, hasValidationOverride?: boolean}} */ (
        job.payload || {}
      ),
    { buildId, recipeId, updatesOnly, allowDuplicate, campaignId } = payload,
    workflow = jobRetryOwner(job),
    code = String(job.errorCode ?? job.code ?? ''),
    message = job.error || '',
    title = job.uploadAttempted === false ? 'Upload didn’t start' : 'Upload needs verification';
  const next = (action, handler, control = 'job-upload-action', explanation = '') => ({
    title,
    action,
    handler,
    control,
    explanation,
    contextError: null,
  });
  if (state.removedRecipe?.some((recipe) => recipe.id === recipeId)) return next(null, null);
  if (jobDeploymentClosed(job) && job.uploadAttempted === false) return next(null, null);
  const contextError = { ...job, code };
  const context = installationContextError(contextError)
    ? contextError
    : installationContextError(job)
      ? job
      : null;
  if (context) {
    const options = jobContextOptions(job);
    const recovery = installationContextRecoveryAction(context, options);
    return {
      ...next(
        recovery?.label,
        recovery &&
          (({ scope }) =>
            perform(() => runInstallationContextRecovery(recovery.action, { ...options, scope }))),
        'context-recovery',
      ),
      contextError: context,
    };
  }
  if (workflow && job.result?.publicationId)
    return {
      ...next(null, null, undefined, 'Review the linked app’s configuration in Deployments.'),
      title: 'Upload configuration needs attention',
    };
  if (job.uploadAttempted !== false)
    return next(
      'Verify now',
      ({ act, button }) => act(button, 'find-upload', {}, 'Existing upload verified and linked.'),
      'job-find-upload',
      'Verify the existing upload and its committed content in Intune.',
    );
  if (workflow === 'deployment workflow' || (workflow && !campaignId)) return next(null, null);
  build ||= state.build?.find((item) => item.id === buildId);
  if (
    build?.artifactsDeletedAt ||
    [
      '410',
      'HTTP_410',
      'LOCAL_FILES_REMOVED',
      'PACKAGE_FILES_REMOVED',
      'BUILD_FILES_REMOVED',
      'ARTIFACTS_REMOVED',
      'ARTIFACTS_DELETED',
      'BUILD_NOT_FOUND',
    ].includes(code) ||
    /local (?:package )?files were removed|build not found in this deployment profile|package or generated script integrity failed/i.test(
      message,
    )
  )
    return next(
      'Build again',
      () => perform(() => showRebuildForm(recipeId)),
      undefined,
      'Build a fresh package before uploading.',
    );
  if (
    jobNeedsRecipeEdit(job) ||
    code === 'UPDATE_PURPOSE_UNSUPPORTED' ||
    (updatesOnly === true && build?.updatesSupported === false) ||
    /configure a version probe or custom update requirement before update publishing/i.test(message)
  )
    return next(
      'Edit recipe',
      () => perform(() => applicationForm(recipeId)),
      undefined,
      'Review the application’s installation, detection and update settings before building again.',
    );
  if (
    [
      'DUPLICATE_PUBLICATION',
      'PUBLICATION_EXISTS',
      'DUPLICATE_INTUNE_APP',
      'APP_ALREADY_EXISTS',
    ].includes(code) ||
    /(?:this (?:app )?version|matching app) already exists in intune/i.test(message)
  )
    return next(
      'Review deployments',
      () => {
        closeModal();
        location.hash = 'deployments';
      },
      undefined,
      'Review the existing Intune app before uploading another copy.',
    );
  const reviewPublish =
    (reviewOverride, purpose = updatesOnly) =>
    () =>
      perform(() => showPublishForm(buildId, undefined, { updatesOnly: purpose, reviewOverride }));
  if (
    ['PATCH_PURPOSE', 'PATCH_PURPOSE_INVALID', 'PATCH_UPDATE_ONLY'].includes(code) ||
    (updatesOnly === false && (build?.patchOnly || build?.release?.type === 'msp')) ||
    /patch .*can only be published as an update-only app/i.test(message)
  )
    return next(
      'Review upload purpose',
      reviewPublish(false, true),
      undefined,
      'This patch can only update existing installations.',
    );
  if (campaignId)
    return next('Open campaign', () => perform(() => managedCampaignDetail(campaignId)));
  if (
    payload.overrideId ||
    payload.hasValidationOverride ||
    job.hasValidationOverride ||
    ['VALIDATION_OVERRIDE_USED', 'VALIDATION_OVERRIDE_REQUIRED', 'VALIDATION_BLOCKED'].includes(
      code,
    ) ||
    /publication validation blocked|validation override/i.test(message)
  )
    return next(
      'Review validation override',
      reviewPublish(true),
      undefined,
      'Review the validation evidence and choose an eligible override if needed.',
    );
  if (payload.automatic)
    return next(
      'Retry upload',
      ({ act, button }) => act(button, 'retry', {}, 'Upload queued.'),
      'job-retry',
      'Retry queues the package with the current update policy.',
    );
  if (!buildId)
    return next(
      'Review upload details',
      null,
      undefined,
      'The package reference is unavailable. Check Built packages for this application.',
    );
  return next(
    'Retry upload',
    ({ act, button, scope, full }) => {
      if (!full) return perform(() => openUploadRecovery(job.id));
      if (typeof updatesOnly !== 'boolean') return reviewPublish(false)();
      const base = `/tenants/${encodeURIComponent(scope)}`;
      return act(button, 'retry-upload', {}, 'Upload queued.', () =>
        api(`${base}/builds/${encodeURIComponent(buildId)}/publish`, 'POST', {
          updatesOnly,
          allowDuplicate,
        }),
      );
    },
    'job-retry-upload',
  );
}
function packageUploadJob(buildId) {
  const jobs = (state.job || [])
    .filter(
      (job) =>
        job.kind === 'publish' && !job.payload?.replacement && job.payload?.buildId === buildId,
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return jobUploadState(jobs[0]) ? jobs[0] : null;
}
async function openUploadRecovery(id) {
  const scope = tenantId,
    directory = state.tenant.directoryId;
  const job = await api(`/tenants/${encodeURIComponent(scope)}/jobs/${encodeURIComponent(id)}`);
  if (scope === tenantId && directory === state.tenant.directoryId)
    return showJobDetails(id, true, job, true);
}
const jobKindLabel = (j) =>
  j.payload?.inheritance && j.kind === 'assign'
    ? 'Copy assignments to new version'
    : j.payload?.replacement
      ? 'Update Intune package'
      : jobUploadState(j)?.title ||
        {
          'platform-update': 'Update platform',
          'platform-work': 'Platform work',
          discover: 'Check for new version',
          build: 'Build package',
          publish: 'Upload to Intune',
          assign: 'Assign application',
          retire: 'Remove previous version’s assignments',
          handover: 'Hand over to new version',
        }[j.kind] ||
        j.kind;
const jobWaitingForIntune = (j) =>
  j.kind === 'assign' &&
  j.payload?.inheritance &&
  ['queued', 'running'].includes(j.status) &&
  ['waiting', 'checking'].includes(j.verification?.state);
const sourceRetryTime = (at) =>
  at && Number.isFinite(Date.parse(at))
    ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : 'now';
// The refusal that stopped the deployment of a failed job says more than the job's own error.
const jobStoppedError = (job) =>
  ['failed', 'interrupted'].includes(job.status) && job.deploymentWorkflow?.stoppedError;
function jobErrorMessage(job, shown = undefined) {
  const stopped = jobStoppedError(job);
  if (!stopped && job.sourceHold && !job.sourceDeferred)
    return `${job.sourceHold.host} is paused until ${date(job.sourceHold.until)}. ${job.error?.match(/(?:Retry from Jobs|Run that step again).*$/i)?.[0] || 'Retry from Jobs when it has passed.'}`;
  shown ??= failureText(stopped || job.error);
  return stopped
    ? `${job.deploymentWorkflow.status === 'attention' ? 'The deployment needs attention' : 'The deployment ended'} because FLYTIMP reported “${shown}”`
    : shown;
}
// One explanation per failure code, shared by history, the sidebar and Details.
const graphFailureNext =
  'Review the failed request in Job details. Check whether Intune accepted the change before retrying a write.';
const jobFailureCauses = {
  CONFIGURATION_OPERATION_PENDING: {
    cause: 'Blocked by unfinished Intune configuration.',
    next: 'Idle hand-over attempts close automatically. Eligible automatic jobs retry once; other operations need review.',
  },
  GRAPH_TIMEOUT: {
    cause: 'Microsoft Graph did not answer in time.',
    next: graphFailureNext,
  },
  GRAPH_NETWORK: {
    cause: 'The connection to Microsoft Graph failed.',
    next: graphFailureNext,
  },
  INTUNE_ASSIGNMENT_CONFIRMATION_TIMEOUT: {
    cause: 'Intune has not confirmed the copied assignments.',
    next: 'FLYTIMP checks for confirmation automatically. Retry inheritance also verifies the saved plan first.',
  },
};
// A source failure carries its class and the catalogue's summary; the next step follows the class.
// The way to retry differs per workflow and is named by the recovery text, not here.
const sourceFailureNextSteps = {
  decision:
    'This job is not retried automatically. Review the installer choice for this application.',
  configuration: 'This job is not retried automatically. Update the source setup.',
  unclassified: 'This job is not retried automatically. Review the recorded error.',
};
function publishDuplicateExplanation(job) {
  const matches = Array.isArray(job.details?.duplicates) ? job.details.duplicates : [];
  const requested = job.details?.requestedLine || (job.payload?.updatesOnly ? 'update' : 'install');
  // The same words as the deployment purpose choices.
  const purpose = (line) =>
    line === 'update'
      ? 'Update existing installations'
      : 'Required installation or Available in Company Portal';
  const describe = (match) =>
    `${match.name || 'An app'}${match.version ? ' ' + match.version : ''}`.trim();
  const same = matches.find((match) => match.line === requested);
  if (same)
    return {
      cause: `Nothing was uploaded: ${describe(same)} already exists in Intune for this application (${purpose(requested)}).`,
      next: `To use it, review or assign it in Deployments. To add the other kind instead, start a new deployment and choose ${purpose(requested === 'update' ? 'install' : 'update')}. Dismissing this job changes nothing in Intune.`,
    };
  const unlinked = matches.find((match) => match.line === 'unlinked');
  if (unlinked)
    return {
      cause: `Nothing was uploaded: Intune already has ${describe(unlinked)}, which is not linked to FLYTIMP.`,
      next: 'Open Deployments to link that app to this application, or publish this package separately from its package details. Dismissing this job changes nothing in Intune.',
    };
  const other = matches.find((match) => match.line === 'other');
  if (other)
    return {
      cause: `Nothing was uploaded: Intune already has ${describe(other)}, which belongs to another application in FLYTIMP.`,
      next: 'Open Deployments to review that app before publishing this package separately. Dismissing this job changes nothing in Intune.',
    };
  return {
    cause: 'Nothing was uploaded: Intune already has an app with this name and version.',
    next: 'Review the matching app in Deployments before publishing again. Dismissing this job changes nothing in Intune.',
  };
}
// The build's guard reports only that the architectures differ. The job's own payload names both.
// History rows carry no payload, so they show the general explanation; Details loads the full job.
const msixArchitectureRefusal = (job) =>
  job.kind === 'build' && job.error === 'MSIX manifest architecture differs from the recipe';
const concreteArchitectures = ['x86', 'x64', 'arm64'];
function msixArchitectureExplanation(job) {
  const profile = job.payload?.recipe?.architecture,
    picked = job.payload?.release?.sourceArchitecture;
  let file =
    String(job.payload?.release?.uri ?? '').match(
      /^https?:\/\/[^?#]*\/([^/?#]+)(?:[?#].*)?$/i,
    )?.[1] || '';
  try {
    file = decodeURIComponent(file);
  } catch {}
  // Only a concrete architecture the source declared for this download names the culprit.
  const known =
    concreteArchitectures.includes(profile) &&
    concreteArchitectures.includes(picked) &&
    profile !== picked;
  // The way to retry differs per workflow and is named by the recovery text, not here.
  return known
    ? {
        cause: `The source check picked the ${picked} installer${file ? ` (${file})` : ''}, but this profile installs ${profile}. The build stopped before packaging it.`,
        // Workflow checkpoints can reuse the saved release, so this names the requirement, not a mechanism.
        next: `A build that reuses this saved release fails the same way; the installer has to be looked up again. If a new source check still picks the ${picked} installer, review the profile’s architecture and filters.`,
      }
    : {
        cause:
          'The downloaded MSIX package is built for a different architecture than this profile installs. The build stopped before packaging it.',
        next: 'Review the profile’s architecture and its installer source. A retry downloads the same installer unless the source offers a different one.',
      };
}
function jobFailureExplanation(job) {
  if (job.code === 'PUBLISH_DUPLICATE') return publishDuplicateExplanation(job);
  if (msixArchitectureRefusal(job)) return msixArchitectureExplanation(job);
  if (jobFailureCauses[job.code]) return jobFailureCauses[job.code];
  const failure = job.sourceFailure;
  if (!failure || typeof failure.summary !== 'string' || !failure.summary) return null;
  return {
    cause: failure.summary,
    next:
      sourceFailureNextSteps[failure.class] ||
      'No further automatic retry is scheduled for this job.',
  };
}
function jobFailureCauseMarkup(job) {
  const explanation = jobFailureExplanation(job);
  return explanation &&
    ['failed', 'interrupted'].includes(job.status) &&
    !job.resolution &&
    !job.dismissedAt
    ? `<small class="job-cause">${esc(explanation.cause)}</small><small class="job-next">${esc(explanation.next)}</small>`
    : '';
}
function blockingJobId(job) {
  const id =
    job.details?.blockingJobId ||
    (job.code === 'CONFIGURATION_OPERATION_PENDING' && job.details?.owningJobId);
  return typeof id === 'string' ? id : '';
}
function jobDiagnosticsMarkup(job) {
  const waiting = job.status === 'queued';
  const ownerId = blockingJobId(job);
  const action = blockingOperationAction(job);
  if (
    !['failed', 'interrupted'].includes(job.status) &&
    !(waiting && (ownerId || action || blockingRetentionPlanId(job)))
  )
    return '';
  const stoppedCode = job.deploymentWorkflow?.stoppedCode;
  if (!job.code && !job.details && !stoppedCode) return '';
  const labels = {
    operationId: 'Blocking operation',
    planId: 'Blocking retention plan',
    origin: 'Origin',
    status: 'Operation status',
    updatedAt: 'Operation last updated',
    failureClass: 'Failure class',
    owningJobId: 'Owning job',
    blockingJobId: 'Blocking job',
    method: 'HTTP method',
    path: 'Graph path',
    phase: 'Hand-over phase',
  };
  const fields = Object.entries(job.details || {})
    .map(
      ([key, value]) =>
        `<div><dt>${esc(labels[key] || key.replace(/([A-Z])/g, ' $1'))}</dt><dd>${esc(value && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value ?? 'Not recorded'))}</dd></div>`,
    )
    .join('');
  const owner = ownerId && state.job.find((j) => j.id === ownerId);
  return `<section class="job-diagnostics"><h3>${waiting ? 'Blocking operation' : 'Failure details'}</h3><dl class="package-facts">${job.code ? `<div><dt>${waiting ? 'Wait code' : 'Failure code'}</dt><dd>${esc(job.code)}</dd></div>` : ''}${stoppedCode && stoppedCode !== job.code ? `<div><dt>Workflow stopping code</dt><dd>${esc(stoppedCode)}</dd></div>` : ''}${fields}</dl>${
    owner
      ? `<p>Blocking job: ${esc(jobApplication(owner))} · ${esc(jobKindLabel(owner))} · ${esc(jobStatusLabel(owner))} · ${esc(date(owner.startedAt || owner.createdAt))}.</p>`
      : ''
  }${ownerId ? '<button type="button" id="job-blocking">Open blocking job</button>' : ''}${action ? `<button type="button" id="job-blocking-operation">${action.label}</button>` : ''}</section>`;
}
function blockingOperationAction(job) {
  const details = job.details || {};
  if (typeof details.rolloutId === 'string')
    return {
      label: 'Open blocking rollout',
      run: () => {
        closeModal();
        location.hash = 'rings?rollout=' + encodeURIComponent(details.rolloutId);
      },
    };
  if (typeof details.transitionId === 'string')
    return { label: 'Open version transition', run: () => transitionDetail(details.transitionId) };
  const flow = details.flowId || details.workflowId;
  if (typeof flow === 'string')
    return details.campaignId
      ? {
          label: 'Open blocking campaign',
          run: () => managedCampaignDetail(details.campaignId),
        }
      : { label: 'Open deployment workflow', run: () => showDeploymentProgress(flow) };
  if (job.code === 'DESIRED_CONFIGURATION_PENDING' && typeof details.appId === 'string')
    return {
      label: 'Review desired configuration',
      run: () => showBlockingDesiredPlan(details.appId, details.planId),
    };
  if (typeof details.operationId === 'string')
    return {
      label: 'Open Intune configuration',
      run: () => {
        closeModal();
        location.hash = 'intune-configuration?operation=' + encodeURIComponent(details.operationId);
      },
    };
  if (typeof details.publicationId === 'string' && job.payload?.recipeId)
    return {
      label: 'Open blocking publication',
      run: () => {
        closeModal();
        location.hash =
          'application/' +
          encodeURIComponent(job.payload.recipeId) +
          '/versions?publication=' +
          encodeURIComponent(details.publicationId);
      },
    };
  return null;
}
function blockingRetentionPlanId(job) {
  return job.code === 'RETENTION_PLAN_PROTECTED' &&
    typeof job.details?.planId === 'string' &&
    ['queued', 'failed', 'interrupted'].includes(job.status)
    ? job.details.planId
    : '';
}
function sourceCheckMessage(job) {
  if (job.waitReason === 'source-hold')
    return `Source checks delayed - retrying at ${sourceRetryTime(job.notBefore)}.`;
  if (job.waitReason === 'catalogue-refresh')
    return `Waiting for the catalogue refresh - next try ${sourceRetryTime(job.notBefore)}.`;
  if (job.retry?.state === 'waiting')
    return `Waiting to retry - next try ${sourceRetryTime(job.notBefore)}. FLYTIMP keeps retrying and clears this when a check succeeds.`;
  return job.message || '';
}
/** @param {BrowserJob} job */
const jobWaitingForDelivery = (job) =>
  ['queued', 'running'].includes(job.status) &&
  (job.deliveryDeferred || job.waitReason === 'deliveryDeferred');
const jobStatusLabel = (j) =>
  j.resolution?.reason === 'obsoleteCopy'
    ? 'Skipped'
    : jobWaitingForDelivery(j)
      ? 'Waiting'
      : ['discover', 'build'].includes(j.kind) &&
          j.retry?.state === 'waiting' &&
          j.status === 'queued'
        ? `Waiting to retry - next try ${sourceRetryTime(j.notBefore)}`
        : jobWaitingForIntune(j)
          ? 'Waiting for Intune to confirm'
          : {
              waiting: 'Awaiting approval',
              queued: 'Queued',
              running: 'In progress',
              succeeded: 'Completed',
              failed: 'Failed',
              interrupted: 'Interrupted',
              recovered: 'Recovered',
              cancelled: 'Cancelled',
            }[j.status] || j.status;
const jobApplication = (j) =>
  ['platform-update', 'platform-work'].includes(j.kind)
    ? j.application
    : j.payload?.externalApp?.name ||
      j.application ||
      recipeName(j.payload?.recipeId) ||
      'Application unavailable';
/** @param {BrowserJob} job */
function platformWorkGuidance(job) {
  const schedule = job.scheduled ? 'FLYTIMP runs this step on its own schedule. ' : '';
  return (
    schedule +
    'No action is needed while this runs. For a prepared update, Review installation becomes available automatically when all blockers clear.'
  );
}
const jobNeedsRecipeEdit = (j) =>
  ['build', 'discover', 'publish'].includes(j.kind) &&
  ['failed', 'interrupted'].includes(j.status) &&
  (['RECIPE_INCOMPLETE', 'RECIPE_NEEDS_CONFIGURATION'].includes(j.errorCode ?? j.code) ||
    /^(EXE recipe is incomplete:|Recipe needs configuration:)/.test(j.error || ''));
// Compare the result fields carried by /state when the initial record is a summary.
// Full-only result metadata must not reset focus or expanded evidence on the first poll.
const jobOutcomeRevision = (j, summarizeResult = false) =>
  JSON.stringify([
    j.status,
    j.startedAt,
    j.finishedAt,
    j.application,
    j.message,
    j.error,
    j.code,
    j.details,
    j.verification,
    j.uploadAttempted,
    summarizeResult
      ? [
          'version',
          'buildJobId',
          'assignmentJobId',
          'buildId',
          'publicationId',
          'alreadyUpToDate',
          'reused',
          'assignmentCount',
          'removed',
          'previousRemoved',
          'espProfiles',
          'supersedes',
          'warnings',
          'iconFallback',
          'patchNote',
          'updaterControl',
        ].map((key) => j.result?.[key])
      : j.result,
    j.stagedUpdate?.contentVersion,
    j.recoveredAt,
    j.dismissedAt,
    j.restoreExpired,
    j.recoveryReason,
    j.retry,
    j.notBefore,
    j.waitReason,
    j.deliveryDeferred,
    j.cancellable,
    !!j.payload?.buildAfterDiscovery,
    j.retryWorkflow,
    j.deploymentWorkflow,
    j.laterDelivery,
    j.needsAttention,
    j.resolution,
    j.sourceIssueId,
    j.sourceIssueFingerprint,
    j.sourceIssueExists,
    j.sourceHold,
  ]);
// The vendor updater setting a build wrote into the package, named so it can be checked against the profile.
const jobUpdaterNote = (u) =>
  u
    ? `Built-in updates ${u.mode === 'enable' ? 'enabled' : 'disabled'} with ${u.policy === 'profile' ? 'custom settings' : 'the ' + u.name + ' policy'}.`
    : '';
// What a running job does right now. The server names the step; the words are here.
/** @type {Record<string, [action: string, name: string]>} */
const jobActions = {
  prepare: ['Preparing the package', 'Prepare'],
  download: ['Downloading the installer', 'Download'],
  verify: ['Verifying the installer', 'Verify'],
  assemble: ['Adding scripts and icon', 'Scripts and icon'],
  sign: ['Signing the scripts', 'Sign'],
  package: ['Creating the Intune package', 'Package'],
  check: ['Checking the package', 'Check'],
  connect: ['Connecting to Intune', 'Connect'],
  create: ['Creating the app in Intune', 'Create app'],
  upload: ['Uploading to Intune', 'Upload'],
  finish: ['Finishing the upload in Intune', 'Finish'],
  confirm: ['Confirming the upload in Intune', 'Confirm'],
  configure: ['Applying the app settings in Intune', 'Settings'],
};
/** @param {string | undefined} start @param {string | number | undefined} end */
function durationText(start, end) {
  const seconds = Math.floor(
    ((typeof end === 'number' ? end : Date.parse(end)) - Date.parse(start)) / 1000,
  );
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const hours = Math.floor(seconds / 3600),
    minutes = Math.floor(seconds / 60) % 60,
    remainder = seconds % 60;
  const parts = [];
  if (hours) parts.push(hours + ' h');
  if (minutes) parts.push(minutes + ' min');
  if (!hours && (remainder || !minutes)) parts.push(remainder + ' s');
  return parts.join(' ');
}
/** Earlier runs vary, so their median is shown without false precision. @param {number} [ms] */
function usualDuration(ms) {
  if (!ms) return '';
  const tens = Math.max(1, Math.round(ms / 10000)) * 10;
  return (
    'about ' + durationText('1970-01-01', tens < 60 ? tens * 1000 : Math.round(ms / 6e4) * 6e4)
  );
}
/** A bar needs both numbers, and more than one part.
 * @param {BrowserJob['progress']} [progress] */
const jobProgressMeasured = (progress) =>
  progress?.done !== undefined && progress.total > (progress.step === 'upload' ? 1 : 0);
/** @param {BrowserJob['progress']} [progress] */
function jobProgressAmount(progress) {
  const measured = jobProgressMeasured(progress);
  if (progress?.done === undefined || (progress.total !== undefined && !measured)) return '';
  const { step, done, total } = progress;
  // Intune's module names the part it sends, not its size.
  if (step === 'upload') return measured ? `part ${Math.min(done + 1, total)} of ${total}` : '';
  const whole = measured ? total : done,
    [unit, name] = [
      /** @type {const} */ ([1024 ** 3, 'GB']),
      /** @type {const} */ ([1024 ** 2, 'MB']),
    ].find(([size]) => whole >= size) || [1024, 'KB'],
    // Rounded down, so that nothing reads as complete before it is.
    shown = (bytes, digits) =>
      (Math.floor((bytes / unit) * 10 ** digits) / 10 ** digits).toFixed(digits),
    digits = name === 'GB' ? 1 : 0;
  if (!measured) return `${shown(done, digits)} ${name}`;
  const tells = (precision) => done === total || shown(done, precision) !== shown(total, precision),
    precision = tells(digits) ? digits : digits + 1;
  return `${tells(precision) ? shown(done, precision) + ' of ' : ''}${shown(total, precision)} ${name}`;
}
/** The current action without its amount, so that only a new step reads as a change.
 * @param {BrowserJob} job */
function jobAction(job) {
  const running = job.status === 'running',
    action = running && jobActions[job.progress?.step]?.[0];
  if (action) return action;
  if (['waiting', 'checking'].includes(job.verification?.state) && !jobWaitingForIntune(job))
    return 'Waiting for Intune to confirm the assignments.';
  const outcome = jobOutcome(job);
  return job.message && (running || outcome === jobWaitingText(job)) ? job.message : outcome;
}
/**
 * The same block in every place that shows one queued or running job. Amounts and times are filled
 * in by drawJobProgress, so the block is only replaced when the step changes.
 * @param {BrowserJob} job
 */
function jobProgressMarkup(job) {
  const running = job.status === 'running',
    progress = running && jobActions[job.progress?.step] ? job.progress : undefined,
    at = progress ? progress.steps.indexOf(progress.step) : -1,
    action = jobAction(job);
  return `<div class="job-progress"><p class="job-progress-action"><strong>${esc(action)}</strong><span data-job-amount></span></p>${
    !progress
      ? ''
      : jobProgressMeasured(progress)
        ? `<progress max="${progress.total}" aria-label="${esc(action)}"></progress>`
        : progress.steps.length < 2
          ? ''
          : `<ol class="job-progress-steps" role="list">${progress.steps
              .map(
                (step, i) =>
                  `<li${i === at ? ' aria-current="step"' : i < at ? ' class="done"' : ''}>${i < at ? '<span aria-hidden="true">✓</span>' : ''}${esc(jobActions[step]?.[1] || step)}${i < at ? '<span class="visually-hidden">, done</span>' : ''}</li>`,
              )
              .join('')}</ol>`
  }${progress && job.message ? `<p>${esc(job.message)}</p>` : ''}${running ? '<p class="job-progress-time" data-job-time></p>' : ''}</div>`;
}
/** @param {Element} root @param {BrowserJob} job */
function drawJobProgress(root, job, now = Date.now()) {
  const amount = root.querySelector('[data-job-amount]'),
    bar = root.querySelector('progress'),
    time = root.querySelector('[data-job-time]');
  const write = (element, text) => {
    if (element && element.textContent !== text) element.textContent = text;
  };
  const size = job.status === 'running' ? jobProgressAmount(job.progress) : '',
    elapsed = durationText(job.startedAt, now),
    usual = usualDuration(job.usualMs);
  write(amount, size && ' · ' + size);
  if (bar) bar.value = job.progress.done;
  write(time, [elapsed, usual && 'usually ' + usual].filter(Boolean).join(' · '));
}
/** @param {BrowserJob} job */
function jobWaitingText({ waitingFor }) {
  if (!waitingFor) return 'Waiting for the packaging worker.';
  const { application, customer } = waitingFor;
  return `Waiting for the packaging worker, which is busy with ${application || 'another job'}${customer ? ' for ' + customer : ''}.`;
}
function jobOutcome(j) {
  if (j.resolution?.reason === 'obsoleteCopy')
    return `${j.kind === 'assign' ? 'Assignment copy' : 'Upload'} skipped: the assignment source already had version ${j.resolution.sourceVersion}. No assignments changed.`;
  if (j.resolution?.reason === 'applicationRemoved')
    return 'Resolved: the application was removed from the platform. This job is kept in the history only.';
  if (j.resolution)
    return `Resolved: a later build of version ${j.resolution.version} succeeded ${date(j.resolution.finishedAt)}.`;
  if (jobWaitingForDelivery(j)) {
    const reason =
      failureText(j.message || j.error) || 'Waiting for delivery work to become available.';
    return Number.isFinite(Date.parse(j.notBefore))
      ? `${reason} Next try ${sourceRetryTime(j.notBefore)}.`
      : reason;
  }
  if (j.sourceHold && ['failed', 'interrupted'].includes(j.status)) return jobErrorMessage(j);
  if (j.kind === 'build' && j.retry?.state === 'waiting' && j.status === 'queued')
    return `${j.message || 'Retrying the build.'} Next try ${sourceRetryTime(j.notBefore)}.`;
  if (j.kind === 'discover' && j.retry?.state === 'waiting' && j.status === 'queued')
    return sourceCheckMessage(j);
  if (j.kind === 'discover' && j.status === 'recovered')
    return (
      {
        configurationChanged: 'Superseded - the source configuration changed.',
        evidenceChanged: 'Superseded - newer source evidence for the same problem.',
        laterRead: 'Recovered automatically - a later source read completed.',
      }[j.recoveryReason] || 'Recovered automatically - a later source check succeeded.'
    );
  if (jobWaitingForIntune(j))
    return `Intune accepted the assignments but has not reported them yet. FLYTIMP checks again automatically until ${date(j.verification.deadline)}.`;
  const workflow = jobWorkflowOutcome(j);
  if (workflow && jobDeploymentClosed(j)) return workflow;
  const contextError = installationContextError(j);
  if (contextError && ['failed', 'interrupted'].includes(j.status)) return contextError.explanation;
  if (workflow) return workflow;
  if (j.kind === 'platform-update')
    return failureText(j.message) || 'Open Platform updates for the operation status.';
  if (j.kind === 'platform-work')
    return j.detail ? `${j.detail} ${platformWorkGuidance(j)}` : j.message;
  if (
    (j.status === 'succeeded' && j.result?.alreadyUpToDate) ||
    (j.status === 'recovered' && j.recoveryReason === 'alreadyUpToDate')
  )
    return `Already up to date${j.result?.version ? ' · ' + j.result.version : ''}. Existing Intune publication verified.`;
  if (j.payload?.inheritance && j.kind === 'assign' && j.status === 'succeeded')
    return `Copied ${j.result?.assignmentCount ?? 0} assignments. This version is now the source for the next one.`;
  if (j.kind === 'handover' && j.status === 'succeeded')
    return j.result?.previousRemoved
      ? 'The previous version was already removed.'
      : [
          j.result?.espProfiles
            ? `Moved ${j.result.espProfiles} Enrollment Status Page profile${j.result.espProfiles === 1 ? '' : 's'}`
            : '',
          j.result?.supersedes ? 'Supersedes the previous version' : '',
          ...(j.result?.warnings || []),
        ]
          .filter(Boolean)
          .join('. ') || 'Nothing needed moving.';
  if (j.kind === 'retire' && j.status === 'succeeded')
    return j.result?.previousRemoved
      ? 'The previous version was already removed.'
      : `Removed ${j.result?.removed ?? 0} assignments from the previous version.`;
  if (
    j.payload?.inheritance &&
    j.kind === 'publish' &&
    j.status === 'succeeded' &&
    j.result?.assignmentJobId
  )
    return 'App uploaded. Current Intune assignments are being inherited in a separate assignment job.';
  if (j.payload?.replacement) {
    if (j.status === 'succeeded')
      return 'Package updated on the existing Intune app. Assignments retained.';
    if (['failed', 'interrupted'].includes(j.status))
      return 'Package update needs attention. Continue it, or cancel it if it is not active in Intune yet.';
  }
  if (j.status === 'queued') return jobWaitingText(j);
  if (j.status === 'running')
    return (
      {
        'platform-update': 'Update platform',
        discover: 'Checking the application source.',
        build: 'Creating the installation package.',
        publish: 'Uploading and verifying Intune content.',
        assign: 'Saving assignments to Intune.',
      }[j.kind] || 'The worker is processing this job.'
    );
  if (j.status === 'succeeded')
    return (
      {
        discover: j.result?.version ? `Source checked · ${j.result.version}` : 'Source checked.',
        build: j.result?.reused
          ? 'Existing package reused.'
          : [
              'Package ready.',
              j.result?.iconFallback,
              j.result?.patchNote,
              jobUpdaterNote(j.result?.updaterControl),
            ]
              .filter(Boolean)
              .join(' '),
        publish: j.result?.reused ? 'Existing Intune app reused.' : 'App uploaded to Intune.',
        assign: 'Assignments saved to Intune.',
      }[j.kind] || 'Job completed.'
    );
  if (j.status === 'recovered')
    return j.kind === 'assign'
      ? 'Assignment retry succeeded.'
      : j.kind === 'publish'
        ? 'Upload recovery succeeded.'
        : 'Package rebuild succeeded.';
  if (j.status === 'cancelled')
    return j.cancelledBy ? j.error : 'Job cancelled. Open details for the reason.';
  if (jobNeedsRecipeEdit(j)) return 'Complete the application recipe, then build again.';
  const upload = jobUploadState(j);
  if (upload) return upload.title + '.';
  return j.kind === 'assign'
    ? 'Review the error, then retry the assignment.'
    : 'Review the error, then check the source and retry.';
}
function jobsMatching(jobs, view) {
  const q = view.query.trim().toLowerCase();
  const statuses = {
    progress: ['queued', 'running'],
    finished: ['succeeded', 'recovered', 'cancelled'],
  };
  return jobs
    .filter(
      (j) =>
        (!view.kind || view.kind === 'all' || j.kind === view.kind) &&
        (!view.period ||
          view.period === 'all' ||
          j.kind === 'platform-work' ||
          Date.parse(j.createdAt) >= Date.now() - Number(view.period) * 86400000) &&
        (view.status === 'dismissed'
          ? !!j.dismissedAt
          : !j.dismissedAt &&
            (view.status === 'all' ||
              (view.status === 'attention'
                ? j.needsAttention || (j.kind === 'platform-update' && j.status === 'waiting')
                : statuses[view.status]?.includes(j.status)))) &&
        [jobApplication(j), jobKindLabel(j), j.id, j.error].join(' ').toLowerCase().includes(q),
    )
    .sort((a, b) => {
      const recent = (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
      return view.sort === 'oldest'
        ? -recent
        : view.sort === 'application'
          ? jobApplication(a).localeCompare(jobApplication(b), undefined, {
              numeric: true,
              sensitivity: 'base',
            }) || recent
          : view.sort === 'status'
            ? jobStatusLabel(a).localeCompare(jobStatusLabel(b)) || recent
            : recent;
    });
}
function jobDuration(j) {
  if (j.kind === 'platform-update' && j.status === 'waiting') return 'Awaiting installation';
  if (!j.startedAt)
    return ['platform-update', 'platform-work'].includes(j.kind)
      ? 'Timing unavailable'
      : j.status === 'queued'
        ? 'Waiting to start'
        : 'Not recorded';
  const end = Date.parse(j.finishedAt || new Date().toISOString()),
    seconds = Math.max(0, Math.round((end - Date.parse(j.startedAt)) / 1000));
  return Number.isFinite(seconds)
    ? (seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's') +
        (j.status === 'running' ? ' elapsed' : ' execution')
    : '';
}
function jobRowsMarkup() {
  const jobs = jobsMatching(state.job, jobView),
    visible = jobs.slice(0, jobView.limit),
    rows = visible.map((job) => ({ job, duration: jobDuration(job) }));
  const showDuration = rows.some(({ duration }) => duration && duration !== 'Not recorded');
  return `<p class="muted" id="job-result-count" role="status">${jobs.length ? `Showing ${visible.length} of ${jobs.length} matching jobs` : 'No matching jobs'}</p>${rows.length ? `<div class="table-wrap"><table class="job-history-table" aria-label="Job results"><thead><tr><th>Application / task</th><th>Status</th><th>${showDuration ? 'Started / duration' : 'Started'}</th><th>Outcome</th><th class="row-action-heading">Actions</th></tr></thead><tbody>${rows.map(({ job: j, duration }) => `<tr><td><strong>${esc(jobApplication(j))}</strong><small>${esc(jobKindLabel(j))}</small></td><td>${badge(j.resolution?.reason === 'obsoleteCopy' ? 'cancelled' : j.status, jobStatusLabel(j))}</td><td data-sort-value="${Date.parse(j.startedAt || j.createdAt) || 0}">${date(j.startedAt || j.createdAt)}${duration && duration !== 'Not recorded' ? `<small>${esc(duration)}</small>` : ''}</td><td class="job-outcome">${esc(jobOutcome(j))}${jobFailureCauseMarkup(j)}${j.error && !j.cancelledBy && j.resolution?.reason !== 'obsoleteCopy' && !jobWaitingForDelivery(j) ? `<small class="error-text">${esc(jobErrorMessage(j))}</small>` : ''}</td><td><button type="button" class="quiet-action job-details" data-job-detail="${esc(j.id)}" aria-label="Details for ${esc(jobKindLabel(j))}: ${esc(jobApplication(j))}">Details</button></td></tr>`).join('')}</tbody></table></div>` : '<p>Try another application name or status filter.</p>'}${visible.length < jobs.length ? '<button type="button" id="jobs-more">Show 50 more</button>' : ''}`;
}
function jobHistoryNotice(days = state.jobHistoryDays ?? 30) {
  return `<p class="muted">Finished jobs are cleared from this list after ${esc(days)} days.</p>`;
}
function emptyJobHistory() {
  return `<p class="muted">No jobs in the last ${esc(state.jobHistoryDays ?? 30)} days.</p>`;
}
function jobHistoryMarkup() {
  if (jobView.tenant !== tenantId)
    jobView = { tenant: tenantId, query: '', status: 'all', limit: 50 };
  const failedCount = acknowledgeableFailedJobs().length;
  return `<section class="panel job-history"><div class="panel-title"><h2>Job history</h2>${currentUser.role !== 'viewer' && failedCount ? `<button type="button" id="jobs-clear">${acknowledgeFailedJobsLabel(failedCount)}</button>` : ''}</div>${jobHistoryNotice()}${deploymentFlowsMarkup()}<div class="job-status-filters" aria-label="Quick status filters">${[
    ['all', 'All jobs'],
    ['progress', 'In progress'],
    ['attention', 'Needs attention'],
    ['finished', 'Finished'],
    ['dismissed', 'Dismissed jobs'],
  ]
    .map(
      ([value, label]) =>
        `<button data-job-status="${value}" aria-pressed="${jobView.status === value}">${label} <span>${jobsMatching(state.job, { query: '', status: value }).length}</span></button>`,
    )
    .join(
      '',
    )}</div><p class="muted">For device installation results, open <a href="#reporting">Deployment reporting</a>.</p><div class="toolbar job-toolbar"><label>Search jobs<input id="job-search" type="search" placeholder="Application, task, error or job ID" value="${esc(jobView.query)}"></label><label>Task<select id="job-kind">${[
    ['all', 'All tasks'],
    ['discover', 'Source checks'],
    ['build', 'Builds'],
    ['publish', 'Uploads'],
    ['assign', 'Assignments'],
    ...(currentUser.role === 'admin'
      ? [
          ['platform-update', 'Platform updates'],
          ['platform-work', 'Platform work'],
        ]
      : []),
  ]
    .map(
      ([v, t]) =>
        `<option value="${v}" ${(jobView.kind || 'all') === v ? 'selected' : ''}>${t}</option>`,
    )
    .join('')}</select></label><label>When<select id="job-period">${[
    ['all', 'Any time'],
    ['1', 'Last 24 hours'],
    ['7', 'Last 7 days'],
    ['30', 'Last 30 days'],
  ]
    .map(
      ([v, t]) =>
        `<option value="${v}" ${(jobView.period || 'all') === v ? 'selected' : ''}>${t}</option>`,
    )
    .join('')}</select></label><label>Sort by<select id="job-sort">${[
    ['newest', 'Newest first'],
    ['oldest', 'Oldest first'],
    ['application', 'Application A–Z'],
    ['status', 'Status A–Z'],
  ]
    .map(
      ([value, label]) =>
        `<option value="${value}" ${(jobView.sort || 'newest') === value ? 'selected' : ''}>${label}</option>`,
    )
    .join(
      '',
    )}</select></label></div><div id="job-results">${state.job.length ? jobRowsMarkup() : emptyJobHistory()}</div></section>`;
}
async function showBlockingDesiredPlan(appId, planId) {
  await desiredConfigurationForm(appId);
  const control = [
    ...document.querySelectorAll('[data-desired-start], [data-desired-cancel]'),
  ].find(
    (element) =>
      element.getAttribute('data-desired-start') === planId ||
      element.getAttribute('data-desired-cancel') === planId,
  );
  if (control instanceof HTMLElement) {
    control.scrollIntoView({ block: 'center' });
    control.focus();
  }
}
function bindJobHistory() {
  if (page === 'appsets' || page.startsWith('application/')) {
    const query = new URLSearchParams(location.hash.split('?')[1]);
    const campaign = query.get('campaign');
    if (page === 'appsets' && campaign) {
      history.replaceState(history.state, '', '#customers/app-sets');
      perform(() => managedCampaignDetail(campaign));
    }
    if (page === 'appsets' && query.get('bulk') === 'results') {
      history.replaceState(history.state, '', '#customers/app-sets');
      perform(() => managedBulkHistory());
    }
    const publication = query.get('publication');
    if (page.startsWith('application/') && publication) {
      const control = [
        ...document.querySelectorAll('[data-action="retry-publication-configuration"]'),
      ].find((element) => element.getAttribute('data-id') === publication);
      if (control instanceof HTMLElement) focusConsoleOperation(control);
    }
  }
  if (page === 'recovery') {
    const planId = new URLSearchParams(location.hash.split('?')[1]).get('plan');
    if (planId) retentionPlanTarget = { tenantId, planId };
  }
  if (page === 'deployments' || page === 'transitions') {
    const query = new URLSearchParams(location.hash.split('?')[1]);
    const app = query.get('app');
    const plan = query.get('desired-plan');
    const transition = query.get('transition');
    if (page === 'deployments' && app && plan) {
      history.replaceState(history.state, '', '#deployments');
      perform(() => showBlockingDesiredPlan(app, plan));
    }
    if (page === 'transitions' && transition) {
      history.replaceState(history.state, '', '#transitions');
      perform(() => transitionDetail(transition));
    }
  }
  const search = $('#job-search');
  if (!search) return;
  $('#jobs-clear')?.addEventListener('click', () => perform(() => clearFailedJobs()));
  const results = $('#job-results');
  const bindRows = () => {
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      results.querySelectorAll('[data-job-detail]')
    ).forEach((el) => (el.onclick = () => showJobDetails(el.dataset.jobDetail)));
    const more = $('#jobs-more');
    if (more)
      more.onclick = () => {
        jobView.limit += 50;
        draw();
        $('#job-result-count').tabIndex = -1;
        $('#job-result-count').focus();
      };
  };
  const draw = () => {
    results.innerHTML = jobRowsMarkup();
    bindRows();
    if (typeof uxTables === 'function') uxTables(results);
  };
  search.oninput = () => {
    jobView.query = search.value;
    jobView.limit = 50;
    draw();
  };
  $('#job-sort').onchange = (e) => {
    jobView.sort = /** @type {HTMLInputElement} */ (e.target).value;
    jobView.limit = 50;
    draw();
  };
  const setStatus = (value) => {
    jobView.status = value;
    jobView.limit = 50;
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll('[data-job-status]')
    ).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.jobStatus === value)));
    draw();
  };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-job-status]')
  ).forEach((b) => (b.onclick = () => setStatus(b.dataset.jobStatus)));
  for (const key of ['kind', 'period'])
    $('#job-' + key).onchange = (e) => {
      jobView[key] = /** @type {HTMLInputElement} */ (e.target).value;
      jobView.limit = 50;
      draw();
    };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-open-flow]')
  ).forEach((b) => (b.onclick = () => showDeploymentProgress(b.dataset.openFlow)));
  bindRows();
}
function jobInheritanceMarkup(j) {
  const plan = j.payload?.inheritancePlan,
    v = j.verification;
  if (j.kind !== 'assign' || !j.payload?.inheritance || (!plan && !v?.checkedAt)) return '';
  const summary = !v?.checkedAt
    ? 'No verification read recorded yet.'
    : v.state === 'confirmed'
      ? 'Intune reported the planned assignments.'
      : v.observedCount
        ? v.observedCount + ' assignment(s) found that differ from the plan.'
        : 'No assignments found.';
  const targets = {
    'microsoft.graph.groupAssignmentTarget': 'Group',
    'microsoft.graph.exclusionGroupAssignmentTarget': 'Excluded group',
    'microsoft.graph.allDevicesAssignmentTarget': 'All devices',
    'microsoft.graph.allLicensedUsersAssignmentTarget': 'All users',
  };
  return (
    '<section class="job-inheritance-evidence"><h3>Assignment plan</h3><p>' +
    esc(v?.expectedCount ?? plan?.assignments?.length ?? 0) +
    ' assignment(s) planned.</p><h3>What Intune returned</h3><p>' +
    esc(summary) +
    (v?.checkedAt && v.state !== 'confirmed' && v.differences?.length
      ? '<br><span class="muted">Differs in: ' + esc(v.differences.join(', ')) + '</span>'
      : '') +
    '</p>' +
    (v?.checkedAt
      ? '<p class="muted">Last checked ' +
        date(v.checkedAt) +
        ' · ' +
        esc(v.attempts) +
        ' check(s)' +
        (v.deadline ? ' · Confirmation deadline ' + date(v.deadline) : '') +
        '</p>'
      : '') +
    (v?.observed?.length
      ? '<ul>' +
        v.observed
          .map(
            (row) =>
              '<li>' +
              esc(
                { required: 'Required', available: 'Available', uninstall: 'Uninstall' }[
                  row.intent
                ] || 'Unsupported intent',
              ) +
              ' · ' +
              esc(targets[row.targetType] || 'Unsupported target') +
              (row.groupId ? ' · ' + esc(row.groupId) : '') +
              (row.filterType ? ' · Filter: ' + esc(row.filterType) : '') +
              '</li>',
          )
          .join('') +
        '</ul>'
      : '') +
    (v?.observedCount > 20
      ? '<p class="muted">Showing the first 20 returned assignments.</p>'
      : '') +
    '</section>'
  );
}
// Only the server decides whether a waiting job can be cancelled. Otherwise the dialog names what
// owns the work and opens it. A guided deployment opens with the dialog’s own button.
function jobCancellation(j) {
  const { recipeId, guidedId, campaignId, managedCampaign, mspBulkTargetId, ...payload } =
      j.payload || {},
    page = (path, label) => ({ type: 'page', page: path, label });
  if (j.status === 'cancelled' && j.cancelledBy)
    return {
      text: 'Nothing was changed; you can start this again in the application.',
      action: { type: 'application', id: recipeId, label: 'Open application' },
    };
  if (j.status !== 'queued' || payload.replacement || j.cancellable) return null;
  if (guidedId)
    return { text: 'This job is a step of a guided deployment, which is cancelled as a whole.' };
  if (campaignId)
    return {
      text: 'This job is a step of a campaign, which is cancelled in Application sets.',
      action: page(
        'customers/app-sets' +
          (managedCampaign ? '?campaign=' + encodeURIComponent(campaignId) : ''),
        'Open campaign',
      ),
    };
  if (mspBulkTargetId)
    return {
      text: 'This job belongs to a bulk assignment, which is managed in Application sets.',
      action: page('customers/app-sets?bulk=results', 'Open bulk results'),
    };
  if (recipeId && (j.origin === 'automatic' || payload.automatic))
    return {
      text: 'This job was queued automatically and can’t be cancelled here; the update policy decides what runs on its own.',
      action: { type: 'update-policy', id: recipeId, label: 'Review update policy' },
    };
  return { text: 'This job can’t be cancelled; it runs when its turn comes.' };
}
function jobCancellationAction(j, view = jobCancellation(j)) {
  const action = view?.action;
  if (!action || !canOpenAttentionAction(action)) return null;
  if (action.type !== 'page') return state.recipe?.some((r) => r.id === action.id) ? action : null;
  return action.page.startsWith('customers/') && !isMsp() ? null : action;
}
function jobCancellationMarkup(j) {
  if (currentUser.role === 'viewer') return '';
  if (j.cancellable)
    return `<p>This job hasn’t started; if you cancel it, ${j.payload?.buildAfterDiscovery ? 'neither the source check nor the build that follows it runs' : 'it never runs'} and nothing changes in Intune.</p><div class="actions"><button type="button" id="job-cancel">Cancel job</button></div>`;
  const view = jobCancellation(j),
    action = jobCancellationAction(j, view);
  return view
    ? `<p>${esc(view.text)}</p>${action ? `<div class="actions"><button type="button" id="job-owner">${esc(action.label)}</button></div>` : ''}`
    : '';
}
function jobRecoveryMarkup(j) {
  const removed = state.removedRecipe?.some((r) => r.id === j.payload?.recipeId);
  const removedMessage =
    '<p>This application profile was removed from the platform. Its job history is retained; add a profile in Applications to start new work.</p>';
  if (
    j.payload?.replacement &&
    ['queued', 'running', 'waiting', 'failed', 'interrupted'].includes(j.status)
  ) {
    if (j.cancelRequestedAt)
      return '<p>Cancellation requested. The package update will stop at its next check.</p>';
    const stopped = ['failed', 'interrupted'].includes(j.status);
    const cancel =
      currentUser.role === 'viewer'
        ? ''
        : '<button type="button" id="job-cancel-update">Cancel package update</button>';
    if (stopped && removed) return removedMessage + cancel;
    if (stopped && !jobDeploymentClosed(j) && installationContextError(j))
      return installationContextRecovery(j, jobContextOptions(j)) + cancel;
    const explanation = j.replacementRecovery?.verificationOnly
      ? 'FLYTIMP is checking which package is active in Intune.'
      : stopped
        ? 'Continue with the existing content checkpoint or cancel to close this update. If the reviewed package is already active, Cancel verifies it.'
        : '';
    return (
      (explanation ? '<p>' + explanation + '</p>' : '') +
      (currentUser.role === 'viewer'
        ? ''
        : '<div class="actions">' +
          (stopped && !j.resolution && !jobRetryOwner(j)
            ? '<button id="job-continue-update" class="primary">Continue package update</button>'
            : '') +
          cancel +
          '</div>')
    );
  }
  if (j.resolution) return '';
  if (removed && (j.cancelledBy || ['failed', 'interrupted'].includes(j.status)))
    return removedMessage;
  if (!['failed', 'interrupted'].includes(j.status)) return jobCancellationMarkup(j);
  const upload = jobUploadState(j);
  const context =
    !jobDeploymentClosed(j) && (upload?.contextError || (installationContextError(j) ? j : null));
  if (context) return installationContextRecovery(context, jobContextOptions(j));
  if (upload) {
    const description = upload.explanation ? '<p>' + esc(upload.explanation) + '</p>' : '';
    if (currentUser.role === 'viewer' || !upload.handler) return description;
    return (
      description +
      `<button type="button" id="${upload.control}" class="primary">${esc(upload.action)}</button>` +
      (upload.control === 'job-find-upload'
        ? '<details><summary>Enter an app ID manually</summary><form id="job-reconcile"><label>Intune app ID<input name="appId" required autocomplete="off" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"></label><button class="primary" type="submit">Verify existing upload</button></form></details>'
        : '')
    );
  }
  if (jobRetryOwner(j)) return '';
  if (j.payload?.inheritance && j.kind === 'assign')
    return (
      '<p>Retry verifies any completed assignment write. If this app is still unassigned, it reads the current source again. Existing conflicting destination assignments are never overwritten.</p>' +
      (currentUser.role !== 'viewer'
        ? '<button id="job-retry" class="primary">Retry inheritance</button>'
        : '')
    );
  if (j.kind === 'handover')
    return (
      '<p>Retry hand-over checks scope tags, categories, Enrollment Status Page membership and any configured supersedence in Intune. It continues from the confirmed changes.</p>' +
      (currentUser.role !== 'viewer'
        ? '<button id="job-retry" class="primary">Retry hand-over</button>'
        : '')
    );
  if (j.kind === 'retire')
    return (
      '<p>The previous version keeps any assignments that were not removed. Retry removes only assignments that were copied to the new version; anything added or changed since stops the job without changes. You can also remove them in Intune yourself.</p>' +
      (currentUser.role !== 'viewer'
        ? '<button id="job-retry" class="primary">Retry removal</button>'
        : '')
    );
  if (jobNeedsRecipeEdit(j))
    return `<p>Checking the source again cannot fill in missing install, uninstall or detection settings. Edit and save the application recipe, then build again.</p>${currentUser.role !== 'viewer' && state.recipe?.some((r) => r.id === j.payload?.recipeId) ? '<button type="button" id="job-edit-recipe" class="primary">Edit recipe</button>' : '<p class="muted">An operator with access to this application can edit its recipe in Applications.</p>'}`;
  if (j.kind !== 'publish')
    return `<p>A retry creates a new job. ${j.kind === 'assign' ? 'Existing assignment settings are rechecked before retrying.' : 'The application source is checked again first.'}</p>${currentUser.role !== 'viewer' ? '<button type="button" id="job-retry" class="primary">' + (j.kind === 'assign' ? 'Retry assignment' : 'Check source & retry') + '</button>' : '<p class="muted">An operator can retry this job.</p>'}`;
  return '';
}
/**
 * Drawing the dialog again closes its sections and moves the focus. This remembers both and returns
 * a function that restores them.
 */
function jobDialogPlace() {
  const body = $('#modal-body'),
    scrollers = [$('#modal'), body],
    scrolled = scrollers.map((element) => element.scrollTop),
    summaries = () => Array.from(body.querySelectorAll('summary')),
    opened = summaries()
      .filter((summary) => summary.closest('details').open)
      .map((summary) => summary.textContent),
    focused = document.activeElement,
    focusedSummary = focused?.closest('summary')?.textContent,
    action = () => $('.job-progress-action strong')?.textContent,
    earlier = action();
  return () => {
    for (const summary of summaries())
      if (opened.includes(summary.textContent)) summary.closest('details').open = true;
    const target =
      (focused?.id && document.getElementById(focused.id)) ||
      summaries().find((summary) => summary.textContent === focusedSummary);
    target?.focus({ preventScroll: true });
    scrollers.forEach((element, i) => (element.scrollTop = scrolled[i]));
    // The focus stayed, so nothing has told a screen reader that the job started. A status region is
    // read only when it changes after it was added.
    const status = $('#job-progress-status');
    if (action() === earlier) return;
    setTimeout(() => {
      if (status.isConnected && !status.textContent) status.textContent = action();
    }, 250);
  };
}
/**
 * @param {string} id
 * @param {boolean} [full]
 * @param {BrowserJob} [detail]
 * @param {boolean} [recoverUpload]
 */
function showJobDetails(id, full = false, detail, recoverUpload = false, application = '') {
  if (id == null) return;
  const job = detail || state.job.find((j) => j.id === id);
  if (
    !job ||
    (!full &&
      (installationContextError(job) ||
        job.dismissedAt ||
        (job.kind === 'assign' && job.payload?.inheritance && !job.payload.inheritancePlan) ||
        (msixArchitectureRefusal(job) && !job.payload?.release)))
  ) {
    const scope = tenantId;
    modal(
      `<h2 tabindex="-1" autofocus>${application ? esc(application) + ': reading job details' : 'Reading job details'}</h2><p role="status">Loading this job’s saved details…</p><div class="dialog-footer"><button type="button" id="job-done">Done</button></div>`,
      { wide: true },
    );
    const heading = $('#modal-body h2');
    $('#job-done').onclick = closeModal;
    return api(`/tenants/${encodeURIComponent(scope)}/jobs/${encodeURIComponent(id)}`)
      .then((fresh) => {
        if (
          scope !== tenantId ||
          !heading.isConnected ||
          !$('#modal').open ||
          $('#shell')?.hidden ||
          fresh.id !== id
        )
          return;
        state.job = state.job.map((j) => (j.id === id ? fresh : j));
        showJobDetails(id, true, fresh);
      })
      .catch((e) => {
        if (scope !== tenantId || !heading.isConnected || !$('#modal').open || $('#shell')?.hidden)
          return;
        modal(
          `<h2 tabindex="-1" autofocus>${application ? esc(application) + ': unable to load job' : 'Unable to load job'}</h2><p class="error-text" role="alert">${esc(e.message)}</p><div class="dialog-footer"><button type="button" id="job-done">Done</button></div>`,
        );
        $('#job-done').onclick = closeModal;
      });
  }
  if (job.kind === 'platform-update') return showPlatformUpdateJob(job);
  if (job.kind === 'platform-work') {
    modal(
      `<h2 tabindex="-1" autofocus>${esc(job.application)}</h2><p class="muted">Platform · all customers${job.startedAt ? ` · ${esc(jobDuration(job))}` : ''}</p><div class="platform-work-description"><p class="job-outcome-lead">${esc(job.detail || job.message)}</p>${job.detail ? `<p>${esc(platformWorkGuidance(job))}</p>` : ''}</div><div class="dialog-footer"><button type="button" id="job-done">Done</button></div>`,
      { wide: true },
    );
    $('#job-done').onclick = closeModal;
    return;
  }
  const scope = tenantId,
    retentionPlanId = blockingRetentionPlanId(job),
    publisherMismatch = !!publisherMismatchEvidence(job),
    openPublisherMismatch = publisherMismatchOpen(job),
    build = state.build.find(
      (b) => b.id === (job.result?.buildId || job.payload?.buildId || job.id),
    );
  const fact = (label, value) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`;
  const canReviewSourceIssue =
    currentUser.role !== 'viewer' &&
    job.kind === 'discover' &&
    ['failed', 'interrupted'].includes(job.status) &&
    job.payload?.recipeId &&
    (job.sourceIssueId || job.sourceIssueFingerprint) &&
    job.sourceIssueExists;
  const canChangeVisibility = job.dismissedAt
    ? !job.restoreExpired
    : closedReplacement(job) ||
      (['failed', 'interrupted'].includes(job.status) && state.job.some((j) => j.id === id));
  const liveJob = ['queued', 'running'].includes(job.status);
  const uploadRecovery = jobUploadState(job);
  const contextFailure =
    !jobDeploymentClosed(job) && (uploadRecovery?.contextError || installationContextError(job));
  const errorSource = jobStoppedError(job) || job.error,
    errorText = failureText(errorSource),
    message = jobErrorMessage(job, errorText);
  // Dismissing is the completing action once the package is delivered later; then it follows Done.
  const dismissCompletes = !!job.laterDelivery && !job.dismissedAt,
    dismissButton =
      currentUser.role !== 'viewer' && canChangeVisibility
        ? `<button type="button" id="job-dismiss"${dismissCompletes ? ' class="primary"' : ''}>${job.dismissedAt ? 'Restore to jobs' : closedReplacement(job) ? 'Dismiss package update' : 'Dismiss failed job'}</button>`
        : '';
  modal(
    `<h2 tabindex="-1" autofocus>Job · ${esc(jobKindLabel(job))} · ${esc(jobApplication(job))}</h2><p class="muted">${esc(state.tenant.name)} · Jobs</p><p>${badge(job.resolution?.reason === 'obsoleteCopy' ? 'cancelled' : job.status, jobStatusLabel(job))}</p>${!job.resolution && contextFailure && ['failed', 'interrupted'].includes(job.status) ? '' : `${liveJob ? `<div id="job-progress">${jobProgressMarkup(job)}</div><span id="job-progress-status" class="visually-hidden" role="status"></span>` : `<p class="job-outcome-lead">${esc(openPublisherMismatch ? 'Review the installer’s publisher identity.' : jobOutcome(job))}</p>`}`}${job.kind === 'assign' && job.status === 'succeeded' ? '<p class="muted">This confirms that Intune accepted the assignments. Devices report their installation results separately.</p>' : ''}${job.kind === 'publish' && job.status === 'succeeded' ? '<p class="muted">The app is available in Intune. Review its assignments to control deployment to devices.</p>' : ''}${job.cancelledBy ? `<p class="muted">${date(job.finishedAt)}</p>` : ''}${!publisherMismatch && message && !job.cancelledBy && !jobWaitingForDelivery(job) ? `<section class="job-failure"><h3>${job.status === 'recovered' ? 'Original error' : 'Job message'}</h3><p>${esc(message)}</p></section>` : ''}${job.status === 'succeeded' && job.retry?.lastError ? failureMarkup(job.retry.lastError, { label: 'Earlier attempt: ', className: 'muted' }) : ''}${job.dismissedAt ? '<p class="muted">Dismissed ' + date(job.dismissedAt) + '. Original outcome and recovery evidence retained.</p>' : ''}${jobFailureCauseMarkup(job)}${publisherMismatch ? publisherMismatchMarkup(job) : jobDiagnosticsMarkup(job)}${jobInheritanceMarkup(job)}${publisherMismatch ? '' : jobRecoveryMarkup(job)}<p id="job-action-error" class="error-text" role="alert" tabindex="-1" hidden></p>${publisherMismatch ? '' : originalErrorMarkup(errorSource, errorText)}<details class="technical-evidence"><summary>Job reference & timing</summary><dl class="package-facts">${fact('Queued', date(job.createdAt))}${fact('Started', job.startedAt ? date(job.startedAt) : 'Not recorded')}${fact('Finished', job.finishedAt ? date(job.finishedAt) : 'Not recorded')}${job.recoveredAt ? fact('Recovered', date(job.recoveredAt)) : ''}</dl><p class="mono">${esc(job.id)}</p>${job.recoveredBy ? `<p>Recovered by ${esc(job.recoveredBy)}</p>` : ''}</details><div class="dialog-footer"><div class="footer-secondary" id="job-other-actions">${contextFailure ? '' : `${jobCanOpenDeployment(job) ? '<button id="job-workflow">Back to deployment</button>' : ''}${build ? '<button type="button" id="job-package">View package</button>' : ''}${job.kind === 'publish' ? '<button type="button" id="job-deployments">View deployments</button>' : ''}${job.kind === 'assign' ? '<button type="button" id="job-reporting">Device reporting</button>' : ''}`}${canReviewSourceIssue ? '<button type="button" id="job-source-issue">Review source issue</button>' : ''}${dismissCompletes ? '' : dismissButton}</div><button type="button" id="job-done">Done</button>${dismissCompletes ? dismissButton : ''}</div>`,
    { wide: true },
  );
  if (contextFailure) bindInstallationContextRecovery({ ...jobContextOptions(job), scope });
  const heading = $('#modal-body h2'),
    error = $('#job-action-error');
  $('#job-done').onclick = closeModal;
  if (publisherMismatch) bindPublisherTrust(job);
  let retentionPlanButton;
  function showRetentionPlan(planId) {
    if (!retentionPlanButton) {
      retentionPlanButton = document.createElement('button');
      retentionPlanButton.type = 'button';
      retentionPlanButton.textContent = 'View retention plan';
      $('#job-other-actions').append(retentionPlanButton);
    }
    retentionPlanButton.onclick = () => openRetentionPlan(planId, scope);
  }
  if (retentionPlanId) showRetentionPlan(retentionPlanId);
  let blockerButton = /** @type {HTMLButtonElement | null} */ ($('#job-blocking'));
  function showBlockingJob(blockerId) {
    if (!blockerButton) {
      blockerButton = document.createElement('button');
      blockerButton.type = 'button';
      blockerButton.textContent = 'Open blocking job';
      $('#job-done').before(blockerButton);
    }
    blockerButton.onclick = () => scope === tenantId && perform(() => openActivityJob(blockerId));
  }
  if (blockerButton) showBlockingJob(blockingJobId(job));
  const blockerOperation = $('#job-blocking-operation');
  if (blockerOperation)
    blockerOperation.onclick = () =>
      scope === tenantId && perform(blockingOperationAction(job).run);
  if (job.result?.assignmentJobId) {
    const next = document.createElement('button');
    next.textContent = 'Follow assignment inheritance';
    next.className = 'primary';
    next.onclick = () => scope === tenantId && openActivityJob(job.result.assignmentJobId);
    $('#job-done').after(next);
  }
  if (job.result?.buildJobId) {
    const next = document.createElement('button');
    next.textContent = 'Follow package build';
    next.className = 'primary';
    next.onclick = () => scope === tenantId && openActivityJob(job.result.buildJobId);
    $('#job-done').after(next);
  }
  $('#job-workflow')?.addEventListener('click', () => showDeploymentProgress(job.payload.guidedId));
  const dismiss = $('#job-dismiss');
  dismiss?.addEventListener('click', () =>
    perform(() => (job.dismissedAt ? restoreDismissedJob(job, dismiss) : clearFailedJobs(id, job))),
  );
  $('#job-source-issue')?.addEventListener('click', () => {
    if (tenantId !== scope) return;
    return perform(() => showSourceIssue(job.payload.recipeId));
  });
  const editRecipe = $('#job-edit-recipe');
  if (editRecipe)
    editRecipe.onclick = () => {
      if (tenantId !== scope) return;
      perform(() => applicationForm(job.payload.recipeId));
    };
  if ($('#job-package'))
    $('#job-package').onclick = () => perform(() => showBuildDetails(build.id));
  if (
    job.kind === 'build' &&
    job.status === 'succeeded' &&
    build &&
    scope !== 'local' &&
    currentUser.role !== 'viewer'
  ) {
    const upload = packageUploadJob(build.id);
    const next = document.createElement('button');
    next.textContent = upload
      ? jobUploadState(upload, build).action || 'Open job'
      : 'Upload to Intune';
    next.className = 'primary';
    next.onclick = () => (upload ? openUploadRecovery(upload.id) : showPackageDelivery(build.id));
    $('#job-done').after(next);
  }
  for (const [selector, destination] of [
    ['#job-deployments', 'deployments'],
    ['#job-reporting', 'reporting'],
  ])
    if ($(selector))
      $(selector).onclick = () => {
        closeModal();
        location.hash = destination;
      };
  let pending = false;
  async function act(
    button,
    path,
    data,
    message,
    request = () => api(`/tenants/${scope}/jobs/${id}/${path}`, 'POST', data),
  ) {
    if (pending) return;
    pending = true;
    let accepted = false;
    button.disabled = true;
    error.hidden = true;
    try {
      const outcome = await request();
      accepted = true;
      if (tenantId !== scope) return;
      const receipt =
        path === 'cancel-update' && outcome?.status === 'recovered'
          ? 'Active package verified and update completed.'
          : path === 'cancel-update' && outcome?.status !== 'cancelled'
            ? 'Cancellation requested.'
            : message;
      if (!heading.isConnected) return toast(receipt, false, scope);
      if (!job.payload?.guidedId) closeModal();
      let refreshError;
      try {
        await refresh();
      } catch (caught) {
        refreshError = /** @type {Error} */ (caught).message || 'Request failed.';
      }
      if (tenantId !== scope) return;
      if (refreshError) toast(`${receipt} Couldn’t refresh the workspace. ${refreshError}`, true);
      else toast(receipt);
      if (job.payload?.guidedId && heading.isConnected && $('#modal').open)
        await showDeploymentProgress(job.payload.guidedId);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (heading.isConnected && tenantId === scope) {
        error.textContent = e.message;
        error.hidden = false;
        if (e.code === 'RETENTION_PLAN_PROTECTED' && typeof e.details?.planId === 'string')
          showRetentionPlan(e.details.planId);
        if (typeof e.details?.blockingJobId === 'string') showBlockingJob(e.details.blockingJobId);
        error.focus();
      }
    } finally {
      pending = accepted;
      button.disabled = accepted;
    }
  }
  const retry = $('#job-retry');
  if (retry && !uploadRecovery)
    retry.onclick = () =>
      act(
        retry,
        'retry',
        {},
        ['assign', 'retire', 'handover'].includes(job.kind)
          ? 'Retry queued.'
          : job.kind === 'publish'
            ? 'Upload queued.'
            : job.kind === 'build'
              ? 'Source check queued. The package is rebuilt after discovery succeeds.'
              : 'Source check queued.',
      );
  $('#job-cancel')?.addEventListener('click', (e) =>
    act(e.currentTarget, 'cancel', {}, 'Job cancelled.'),
  );
  $('#job-owner')?.addEventListener('click', () => {
    if (tenantId !== scope) return;
    const action = jobCancellationAction(job);
    closeModal();
    perform(() => runAttentionAction({ action }));
  });
  $('#job-continue-update')?.addEventListener('click', (e) =>
    act(e.currentTarget, 'continue-update', {}, 'Package update continued.'),
  );
  $('#job-cancel-update')?.addEventListener('click', (e) =>
    act(e.currentTarget, 'cancel-update', {}, 'Package update closed.'),
  );
  const uploadButton = uploadRecovery?.control ? $('#' + uploadRecovery.control) : null;
  const runUpload = () => uploadRecovery.handler({ act, button: uploadButton, full, scope });
  if (uploadButton && uploadRecovery.handler && currentUser.role !== 'viewer')
    uploadButton.onclick = runUpload;
  const current = () =>
    heading.isConnected && $('#modal').open && scope === tenantId && !$('#shell')?.hidden;
  let shown = job,
    markup = liveJob && jobProgressMarkup(job),
    announced = jobAction(job);
  function drawProgress() {
    const block = $('#job-progress'),
      next = jobProgressMarkup(shown);
    if (next !== markup) {
      block.innerHTML = markup = next;
    }
    // Only a new step is announced: not an amount, nor a list that turns into a bar.
    const action = jobAction(shown);
    if (action !== announced) $('#job-progress-status').textContent = announced = action;
    drawJobProgress(block, shown);
  }
  // A compact terminal record still needs one successful detail read.
  if (!full || liveJob) {
    const poll = async () => {
      if (!current()) return;
      try {
        if (!pending) {
          const fresh = await api(
            `/tenants/${encodeURIComponent(scope)}/jobs/${encodeURIComponent(id)}`,
          );
          if (!current()) return;
          const latest = { ...fresh, application: fresh.application || job.application };
          if (latest.id !== id) throw Error('Unexpected job details');
          const buildId =
            latest.result?.buildId ||
            latest.payload?.buildId ||
            (latest.kind === 'build' && latest.status === 'succeeded' ? latest.id : null);
          let newBuild;
          if (buildId && !state.build.some((b) => b.id === buildId)) {
            try {
              newBuild = await api(
                `/tenants/${encodeURIComponent(scope)}/builds/${encodeURIComponent(buildId)}`,
              );
            } catch {}
          }
          if (!current()) return;
          if (!pending) {
            const addedBuild =
              newBuild?.id === buildId && !state.build.some((b) => b.id === buildId);
            if (addedBuild) state.build = [newBuild, ...state.build];
            if (
              addedBuild ||
              jobOutcomeRevision(latest, !full) !== jobOutcomeRevision(job, !full)
            ) {
              state.job = state.job.map((j) => (j.id === id ? latest : j));
              const keepPlace = latest.status === 'running' && jobDialogPlace();
              showJobDetails(id, true, latest);
              if (keepPlace) keepPlace();
              return;
            }
            if (!liveJob) return;
            shown = latest;
            drawProgress();
          }
        }
      } catch {}
      if (current()) setTimeout(poll, 2500);
    };
    setTimeout(poll, 2500);
  }
  if (liveJob) {
    const tick = () => {
      if (!current()) return;
      drawProgress();
      setTimeout(tick, 1000);
    };
    drawProgress();
    if (job.status === 'running') setTimeout(tick, 1000);
  }
  const reconcile = $('#job-reconcile');
  if (reconcile)
    reconcile.onsubmit = (e) => {
      e.preventDefault();
      act(
        /** @type {HTMLButtonElement} */ (reconcile.querySelector('button')),
        'reconcile',
        { appId: reconcile.elements.appId.value.trim() },
        'Existing upload verified and linked.',
      );
    };
  if (
    recoverUpload &&
    uploadRecovery?.handler &&
    !publisherMismatch &&
    currentUser.role !== 'viewer'
  )
    return runUpload();
}

function loadedJobRecords() {
  const jobs = new Map(state.job.map((job) => [job.id, job]));
  if (typeof activityScope !== 'undefined' && activityScope === tenantId)
    for (const job of activityJobs) {
      const saved = jobs.get(job.id);
      if (!saved || (job.updatedAt || '') >= (saved.updatedAt || '')) jobs.set(job.id, job);
    }
  return [...jobs.values()];
}
function patchJobVisibility(changes, restore = false) {
  // Returning to this customer may still be loading its workspace. Do not invalidate
  // that reload or render the previous customer's records under the new selection.
  if (state.tenant?.id && state.tenant.id !== tenantId) return false;
  const fleetReady = typeof fleet !== 'undefined' && consoleDetailReady('fleet');
  const records = loadedJobRecords(),
    latest = new Map(records.map((job) => [job.id, job]));
  if (fleetReady)
    for (const job of fleet.jobs) {
      if (job.tenantId !== tenantId) continue;
      const saved = latest.get(job.id);
      if (!saved || (job.updatedAt || '') > (saved.updatedAt || '')) latest.set(job.id, job);
    }
  const byId = new Map(
    changes
      .filter((change) => {
        const saved = latest.get(change.id);
        return !saved?.updatedAt || !change.updatedAt || change.updatedAt >= saved.updatedAt;
      })
      .map((j) => [j.id, j]),
  );
  if (!byId.size) return true;
  const patch = (job) => {
    const change = byId.get(job.id);
    if (!change) return job;
    if (restore) {
      const { dismissedAt, dismissedBy, ...rest } = change.record || job;
      return {
        ...rest,
        application: rest.application || job.application,
        updatedAt: change.updatedAt,
        needsAttention: change.needsAttention,
        resolution: change.resolution,
        sourceIssueExists: change.sourceIssueExists,
      };
    }
    return { ...job, ...change };
  };
  if (fleetReady) {
    let delta = 0;
    for (const job of records) {
      if (!byId.has(job.id)) continue;
      const previous = fleet.jobs.find((j) => j.id === job.id && j.tenantId === tenantId) || job;
      delta +=
        Number(!!patch(previous).needsAttention) -
        Number(!!previous.needsAttention && !previous.dismissedAt);
    }
    fleet.counts.failed = Math.max(0, (fleet.counts.failed || 0) + delta);
    const customer = fleet.customers.find((t) => t.id === tenantId);
    if (customer) customer.failed = Math.max(0, (customer.failed || 0) + delta);
    fleet.jobs = fleet.jobs.map((job) => (job.tenantId === tenantId ? patch(job) : job));
  }
  state.job = records.map(patch);
  if (typeof refreshGeneration !== 'undefined') refreshGeneration++;
  if (typeof refreshOutstandingFleet === 'function') refreshOutstandingFleet();
  if (typeof activityScope !== 'undefined' && activityScope === tenantId) {
    activityJobs = activityJobs.map(patch);
    activityRevision++;
  }
  if (!restore) hideDismissedJobAttention(new Set(byId.keys()));
  return true;
}
const finishedJobDismissals = new Set();
function canDismissFinishedJob(job) {
  return (
    job.kind !== 'platform-work' &&
    (job.kind !== 'platform-update' || currentUser.role === 'admin') &&
    !job.dismissedAt &&
    // A failure that a later run resolved no longer needs a decision, so it clears with finished work.
    (['succeeded', 'recovered', 'cancelled'].includes(job.status) ||
      (['failed', 'interrupted'].includes(job.status) && job.needsAttention === false))
  );
}
function finishedJobsForClear() {
  const jobs =
    typeof activityScope !== 'undefined' && activityScope === tenantId ? activityJobs : state.job;
  return jobs.filter(canDismissFinishedJob);
}
async function dismissFinishedJobs(button) {
  const scope = tenantId;
  if (currentUser.role === 'viewer' || button?.disabled || finishedJobDismissals.has(scope)) return;
  const jobs = finishedJobsForClear();
  if (!jobs.length) return;
  finishedJobDismissals.add(scope);
  if (button) button.disabled = true;
  let dismissed = 0;
  // Platform updates belong to the whole platform, so they have their own administrator endpoint.
  const platformJobs = jobs.filter((j) => j.kind === 'platform-update'),
    packageJobs = jobs.filter((j) => j.kind !== 'platform-update');
  const selection = (list) => list.map((j) => ({ id: j.id, expectedUpdatedAt: j.updatedAt }));
  try {
    for (let offset = 0; offset < packageJobs.length; offset += 1000) {
      if (scope !== tenantId) return;
      const result =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/jobs/dismiss`>>} */ (
          api('/tenants/' + encodeURIComponent(scope) + '/jobs/dismiss', 'POST', {
            finished: true,
            jobs: selection(packageJobs.slice(offset, offset + 1000)),
          })
        );
      if (scope !== tenantId) return;
      dismissed += result.dismissed;
      const workspaceReady = patchJobVisibility([
        ...result.jobs,
        ...(result.alreadyDismissedJobs || []),
        ...(result.unchangedJobs || []),
      ]);
      if (workspaceReady) render();
    }
    if (platformJobs.length) {
      if (scope !== tenantId) return;
      const result = await api('/platform-updates/jobs/dismiss', 'POST', {
        jobs: selection(platformJobs.slice(0, 1000)),
      });
      if (scope !== tenantId) return;
      dismissed += result.dismissed;
      if (patchJobVisibility(result.jobs)) render();
    }
    toast(`${dismissed} job${dismissed === 1 ? '' : 's'} dismissed`);
    refreshAttention({ renderAfter: state.tenant?.id === undefined || state.tenant.id === scope });
  } finally {
    finishedJobDismissals.delete(scope);
    if (button) button.disabled = false;
    if (scope === tenantId && typeof renderActivity === 'function') renderActivity();
  }
}
function acknowledgeableFailedJobs() {
  return loadedJobRecords()
    .filter((j) => j.kind !== 'platform-update' && !j.dismissedAt && j.needsAttention)
    .slice(0, 1000);
}
function acknowledgeFailedJobsLabel(count) {
  return `Acknowledge ${count} failed job${count === 1 ? '' : 's'}`;
}
const closedReplacement = (job) =>
  job?.status === 'cancelled' && !!job.payload?.replacement && !!job.error;
async function clearFailedJobs(id, detail = undefined) {
  const scope = tenantId,
    customer = state.tenant.name;
  const completed = id && closedReplacement(detail);
  const jobs = completed
    ? [detail]
    : id
      ? [loadedJobRecords().find((j) => j.id === id) || detail].filter(
          (j) =>
            j &&
            j.kind !== 'platform-update' &&
            !j.dismissedAt &&
            j.id === id &&
            ['failed', 'interrupted'].includes(j.status),
        )
      : acknowledgeableFailedJobs();
  if (!jobs.length) {
    toast('No failed jobs to acknowledge.');
    return;
  }
  const single = jobs.length === 1,
    label = completed
      ? 'Dismiss package update'
      : single
        ? 'Acknowledge failed job'
        : acknowledgeFailedJobsLabel(jobs.length);
  modal(
    `<h2>${label}?</h2><p>${esc(customer)} · ${completed ? 'Closed package update' : `${jobs.length} failed or interrupted job${single ? '' : 's'}`}</p><p>Remove ${single ? 'this job' : 'these jobs'} from the jobs panel and attention lists. You can find or restore ${single ? 'it' : 'them'} under <strong>Job history → Dismissed jobs</strong>. Original errors, package files and upload recovery checks are retained. Automation settings stay as configured. Nothing changes in Intune, and a deployment a job belongs to keeps its status: open it from the job’s details to continue or cancel it.</p><details><summary>Selected job${single ? '' : 's'}</summary>${jobs.map((j) => `<p>${esc(jobApplication(j))} · ${esc(jobKindLabel(j))} · ${date(j.createdAt)}</p>`).join('')}</details><p id="clear-jobs-error" role="alert" class="error-text"></p><div class="dialog-footer"><button id="clear-jobs-cancel">Cancel</button><button id="clear-jobs-confirm" class="primary">${label}</button></div>`,
  );
  $('#clear-jobs-cancel').onclick = closeModal;
  $('#clear-jobs-confirm').onclick = async (e) => {
    const button = e.currentTarget,
      error = $('#clear-jobs-error');
    if (scope !== tenantId || /** @type {HTMLButtonElement} */ (button).disabled) return;
    /** @type {HTMLButtonElement} */ (button).disabled = true;
    try {
      const result =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/jobs/dismiss`>>} */ (
          api('/tenants/' + encodeURIComponent(scope) + '/jobs/dismiss', 'POST', {
            ...(completed ? { finished: true } : id ? {} : { attentionOnly: true }),
            jobs: jobs.map((j) => ({ id: j.id, expectedUpdatedAt: j.updatedAt })),
          })
        );
      if (scope !== tenantId) return;
      const workspaceReady = patchJobVisibility([
        ...result.jobs,
        ...(result.alreadyDismissedJobs || []),
        ...(result.unchangedJobs || []),
      ]);
      if (workspaceReady && error.isConnected && $('#modal').open) closeModal();
      if (workspaceReady) render();
      toast(`${result.dismissed} failed job${result.dismissed === 1 ? '' : 's'} acknowledged.`);
      refreshAttention({ renderAfter: workspaceReady });
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (scope === tenantId && error.isConnected) {
        error.textContent = e.message;
        /** @type {HTMLButtonElement} */ (button).disabled = false;
      }
    }
  };
}
async function restoreDismissedJob(job, button) {
  const scope = tenantId,
    heading = $('#modal-body h2');
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    const result =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/jobs/${string}/restore`>>} */ (
        api(
          '/tenants/' +
            encodeURIComponent(scope) +
            '/jobs/' +
            encodeURIComponent(job.id) +
            '/restore',
          'POST',
          { expectedUpdatedAt: job.updatedAt },
        )
      );
    if (scope !== tenantId) return;
    const workspaceReady = result.job
      ? patchJobVisibility(
          [
            {
              ...result.job,
              record: result.currentJob,
            },
          ],
          true,
        )
      : !state.tenant?.id || state.tenant.id === scope;
    if (workspaceReady && heading.isConnected && $('#modal').open) closeModal();
    if (workspaceReady) render();
    toast('Job restored to the jobs list.');
    refreshAttention({ renderAfter: workspaceReady });
  } finally {
    if (button && scope === tenantId && heading.isConnected && $('#modal').open)
      button.disabled = false;
  }
}

function showPlatformUpdateJob(job) {
  modal(
    `<h2 tabindex="-1" autofocus>Update platform</h2><p>${esc(jobApplication(job))} · Platform · all customers</p><p>${badge(job.status, jobStatusLabel(job))}</p><p class="job-outcome-lead">${esc(jobOutcome(job))}</p><p>Platform updates run independently so they can restart the console. Review installation and any failure in Platform updates.</p><dl class="package-facts"><div><dt>Started</dt><dd>${date(job.startedAt || job.createdAt)}</dd></div><div><dt>Last updated</dt><dd>${date(job.updatedAt)}</dd></div>${job.finishedAt ? `<div><dt>Finished</dt><dd>${date(job.finishedAt)}</dd></div>` : ''}</dl>${job.dismissedAt ? `<p class="muted">Dismissed ${date(job.dismissedAt)}. The update history is retained.</p>` : ''}<details><summary>Job reference</summary><p class="mono">${esc(job.id)}</p></details><p id="job-action-error" class="error-text" role="alert" hidden></p><div class="dialog-footer"><button id="job-platform-updates">Platform updates</button>${job.dismissedAt && currentUser.role === 'admin' ? '<button type="button" id="job-restore">Restore to jobs</button>' : ''}<button id="job-done">Done</button></div>`,
  );
  const heading = $('#modal-body h2'),
    scope = tenantId;
  $('#job-done').onclick = closeModal;
  const restore = /** @type {HTMLButtonElement | null} */ ($('#job-restore'));
  if (restore)
    restore.onclick = () =>
      perform(async () => {
        if (restore.disabled) return;
        restore.disabled = true;
        try {
          const result = /** @type {{restored: boolean, job: any}} */ (
            await api(
              '/platform-updates/jobs/' + encodeURIComponent(job.id) + '/restore',
              'POST',
              {},
            )
          );
          if (scope !== tenantId) return;
          const ready = patchJobVisibility([{ ...result.job, record: result.job }], true);
          if (ready && heading.isConnected && $('#modal').open) closeModal();
          if (ready) render();
          toast('Job restored to the jobs list.');
        } catch (caughtError) {
          const error = $('#job-action-error');
          if (heading.isConnected && error) {
            error.textContent = /** @type {BrowserServiceError} */ (caughtError).message;
            error.hidden = false;
            restore.disabled = false;
          }
        }
      });
  $('#job-platform-updates').onclick = () => {
    closeModal();
    location.hash = 'platform-updates';
  };
  const poll = async () => {
    if (!heading.isConnected || !$('#modal').open || scope !== tenantId) return;
    try {
      const data = await api('/platform-updates');
      if (!heading.isConnected || scope !== tenantId) return;
      const latest = data.jobs?.find((j) => j.id === job.id);
      if (latest && JSON.stringify(latest) !== JSON.stringify(job)) {
        showPlatformUpdateJob(latest);
        return;
      }
    } catch {}
    if (heading.isConnected) setTimeout(poll, 2500);
  };
  if (['running', 'waiting'].includes(job.status)) setTimeout(poll, 2500);
}
