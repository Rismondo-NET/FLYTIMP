// This summary reads saved state only. Eligibility still requires the cleanup preview.
import {
  intunePolicyContext,
  customerIntuneAuthorization,
  retentionAuthorizationMatches,
  pendingCustomerIntuneStatus,
} from './intune-retention-policy.js';

export function retentionReasonSentence(reason) {
  const text = String(reason).trim();
  return /[.!?]$/.test(text) ? text : text + '.';
}

export function retentionStatus(store, tenant, recipe, { intune = false, now = store.now() } = {}) {
  const id = tenant.id + ':' + recipe.id,
    own = store.get('profileRetention', id, tenant.id);
  const context = intunePolicyContext(store, tenant, recipe.id),
    customer = intune && context.policy.source === 'customer';
  const separateApplies = intune && !context.combined;
  const global = store.get('storagePolicy', 'global') || {
    enabled: false,
    keepVersions: 2,
    maxAgeDays: 30,
  };
  const policy = intune ? context.combined || context.policy : own || global;
  const combined = intune && !!context.combined;
  const schedule = store.get(
    intune && separateApplies ? 'intuneRetentionAutomation' : 'retentionAutomation',
    id,
    tenant.id,
  );
  const customerAuthorization = customerIntuneAuthorization(store, tenant);
  const inherited = !intune && !own;
  const policyEnabled =
    !!policy.enabled &&
    (!intune || separateApplies || !!policy.intuneApps) &&
    (intune || inherited || policy.localArtifacts !== false);
  const authorized = retentionAuthorizationMatches(store, tenant, policy, schedule, {
      intune: intune && !combined,
    }),
    customerDisabled =
      customer &&
      customerAuthorization.enabled === false &&
      store.get('customerIntuneRetentionAutomation', tenant.id, tenant.id)?.enabled === false;
  const pending = pendingCustomerIntuneStatus(store, tenant, policy, schedule, {
    intune: intune && !combined,
  });
  const job = schedule?.lastJobId && store.get('lifecycleJob', schedule.lastJobId, tenant.id);
  const action = intune ? 'retirement' : 'cleanup';
  let status = 'off',
    detail = `Automatic ${action} is off.`,
    attention = false;
  if (inherited) {
    status = policyEnabled ? 'scheduled' : 'off';
    detail = policyEnabled
      ? 'Follows the server policy; local files are checked hourly.'
      : 'The server’s automatic cleanup is off.';
  } else if (!policyEnabled) {
    detail = intune
      ? 'Automatic retirement is off.'
      : 'Automatic cleanup is off under this application’s rule.';
  } else if (customerDisabled) {
    detail = 'Customer automatic retirement was disabled.';
  } else if (pending) {
    status = pending.status;
    detail = pending.detail;
  } else if (!authorized) {
    status = schedule?.enabled ? 'review-required' : 'automation-off';
    detail = schedule?.enabled
      ? `The rule or customer directory changed. Review and enable ${action} again.`
      : `Rule saved, automatic ${action} off. Review and enable it, or follow the ${intune ? 'customer default' : 'server policy'}.`;
    attention = true;
  } else if (
    job &&
    !['completed', 'cancelled'].includes(job.status) &&
    !['approved', 'running'].includes(job.status)
  ) {
    status = 'blocked';
    detail = job.error || `The previous ${action} job needs review.`;
    attention = true;
  } else if (schedule.status === 'blocked') {
    status = 'blocked';
    detail = schedule.lastError || `Automatic ${action} is blocked.`;
    attention = true;
  } else if (job?.status === 'completed') {
    status = 'completed';
    detail = `The last ${action} job completed. The next check remains scheduled.`;
  } else if (job?.status === 'running') {
    status = 'running';
    detail = `The reviewed ${action} job is running.`;
  } else if (job?.status === 'cancelled') {
    status = 'scheduled';
    detail =
      job.closedBy === 'automatic' && job.error
        ? `${retentionReasonSentence(job.error)} ${intune ? 'Automatic retirement' : 'Cleanup'} will check again with fresh evidence.`
        : 'The previous job was cancelled. Automatic checks remain enabled.';
  } else {
    status = schedule.status || 'scheduled';
    detail =
      status === 'no-eligible-targets'
        ? 'Last check found no eligible versions.'
        : status === 'queued'
          ? `Automatic ${action} has been queued.`
          : `Automatic ${action} is enabled.`;
  }
  const lastRun = inherited ? store.get('storageRun', 'last')?.at : schedule?.lastAttemptAt;
  const nextRunAt =
    pending?.nextRunAt ??
    (inherited
      ? policyEnabled
        ? lastRun
          ? Date.parse(lastRun) + 3600000
          : now
        : null
      : authorized && policyEnabled
        ? schedule.nextRunAt
        : null);
  if (customer)
    detail =
      pending?.detail ||
      (customerDisabled
        ? 'Follows the customer default; customer automatic retirement is off.'
        : authorized
          ? 'Follows the customer default. ' + detail
          : policyEnabled
            ? 'Customer default saved; automatic retirement is off. Review and enable the customer policy.'
            : 'Follows the customer default; Intune retirement is off.');
  return {
    source: customer
      ? 'customer'
      : inherited
        ? 'server'
        : intune && !combined
          ? 'intune'
          : combined
            ? 'combined'
            : 'application',
    enabled: inherited ? policyEnabled : !!pending || (policyEnabled && authorized),
    status,
    detail,
    attention,
    keepVersions: policy.keepVersions,
    minAgeDays: policy.minAgeDays ?? policy.maxAgeDays,
    lastRunAt: lastRun || null,
    nextRunAt: nextRunAt ? new Date(nextRunAt).toISOString() : null,
    lastEligibleCount: schedule?.lastEligibleCount ?? null,
    policyRevision: policy.revision || 0,
  };
}
