// Graph fakes that replace request() send each write they serve through this helper. It runs the
// write options in the same order as Graph.request(): beforeWrite, the assignment write guard,
// afterAssignmentGuard, finalGuard, then onDispatch just before the write is sent. A 4xx answer
// other than 408 calls the rejection callback onDispatch returned, so a refused write clears its
// dispatch record as it does in production.
export async function fakeGraphWrite(graph, tenant, path, method, options, send) {
  const { pathname } = new URL(
    path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
  );
  await options.beforeWrite?.();
  await graph.guardAssignmentWrite(tenant, pathname, method, options.versionTransitionId);
  await options.afterAssignmentGuard?.();
  options.finalGuard?.();
  const rejected = options.onDispatch?.();
  try {
    return await send();
  } catch (error) {
    const status = error.status ?? error.httpStatus;
    if (typeof rejected === 'function' && status >= 400 && status < 500 && status !== 408)
      rejected(status);
    throw error;
  }
}
