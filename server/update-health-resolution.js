export const resolveHoldMs = 24 * 3600000;

// The caller checks the hold and owns the transaction.
export function resolveInactiveUpdateHealthIssue(store, issue, reason, at) {
  store.put('updateHealthIssue', {
    ...issue,
    status: 'resolved',
    ...(reason === 'unpublished' ? {} : { evidenceStale: true }),
    ...(!['unpublished', 'expired', 'updates-paused'].includes(reason)
      ? { assignmentResolvedAt: at }
      : {}),
    resolutionReason: reason,
    resolvedAt: at,
    statusChangedAt: at,
    lastEvaluatedAt: at,
  });
  store.audit('scheduler', issue.tenantId, 'updateHealth.issue.resolved', {
    issueId: issue.id,
    class: issue.class,
    version: issue.version,
    reason,
  });
}
