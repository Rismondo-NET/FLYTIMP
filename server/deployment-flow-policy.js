// These fields change during routine checks and do not affect a deployment review.
const schedulerFields = new Set(['lastCheckedAt', 'updatedAt', 'installationContextBlock']);
export const reviewedSubscription = (subscription) =>
  subscription &&
  Object.fromEntries(Object.entries(subscription).filter(([key]) => !schedulerFields.has(key)));

export function openDeploymentFlow(store, tenantId, recipeId) {
  return store
    .all('deploymentFlow', tenantId)
    .find((flow) => flow.recipeId === recipeId && ['active', 'attention'].includes(flow.status));
}

export function deploymentPolicyBlocker(store, tenantId, recipeId) {
  const flow = openDeploymentFlow(store, tenantId, recipeId);
  if (!flow) return null;
  const name = flow.companionPhase ? 'Add update-only companion' : 'Deploy to Intune';
  return {
    flowId: flow.id,
    message: `The “${name}” workflow is open for this application. Finish it or cancel its remaining work in Deployment progress before changing the update policy.`,
  };
}

function refusePolicyChange(blocker) {
  throw Object.assign(Error(blocker.message), {
    status: 409,
    code: 'DEPLOYMENT_IN_PROGRESS',
    details: { flowId: blocker.flowId },
  });
}

export function assertDeploymentPolicyAvailable(store, tenantId, recipeId) {
  const blocker = deploymentPolicyBlocker(store, tenantId, recipeId);
  if (blocker) refusePolicyChange(blocker);
}

export function assertReviewedSubscriptionChange(store, before, next) {
  const blocker = deploymentPolicyBlocker(store, next.tenantId, next.recipeId);
  if (!blocker) return true;
  if (JSON.stringify(reviewedSubscription(before)) !== JSON.stringify(reviewedSubscription(next)))
    refusePolicyChange(blocker);
  return false;
}

export function saveReviewedSubscription(store, before, next) {
  return assertReviewedSubscriptionChange(store, before, next)
    ? store.put('subscription', next)
    : before;
}
