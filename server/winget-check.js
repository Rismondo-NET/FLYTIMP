export const wingetWait = 'Waiting for the WinGet list.';

export function waitingForWinget(catalogue, recipe) {
  return !!catalogue?.wingetPending && (recipe?.source === 'winget' || !!recipe?.wingetId);
}

export function assertDiscoveryReady(catalogue, recipe) {
  if (waitingForWinget(catalogue, recipe))
    throw Object.assign(
      Error('The WinGet list is still loading. Try again when it is available.'),
      {
        status: 409,
        code: 'WINGET_LOADING',
      },
    );
}

export function leaveCheckDue(store, tenantId, recipeId) {
  for (const sub of store.all('subscription', tenantId))
    if (sub.recipeId === recipeId && sub.lastCheckedAt)
      store.put('subscription', { ...sub, lastCheckedAt: undefined });
}

// A save can finish without a source check. Only enabled subscriptions run on the next schedule.
export function queueFollowupCheck(worker, tenantId, recipeId, options = {}, origin = 'operator') {
  if (
    worker.catalogue?.wingetPending &&
    waitingForWinget(worker.catalogue, worker.store.get('recipe', recipeId, tenantId))
  ) {
    leaveCheckDue(worker.store, tenantId, recipeId);
    return false;
  }
  worker.queueDiscovery(tenantId, recipeId, options, origin);
  return true;
}
