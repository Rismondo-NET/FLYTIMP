// Diagnostics describe the route shape, never customer identifiers or query values.
const routeSegments = new Set([
  'deviceAppManagement',
  'mobileApps',
  'assignments',
  'categories',
  'mobileAppCategories',
  'deviceManagement',
  'deviceEnrollmentConfigurations',
  'roleScopeTags',
  'relationships',
  'updateRelationships',
  'assign',
  '$ref',
  'groups',
  'members',
  'contentVersions',
  'files',
]);
const collections = new Set([
  'mobileApps',
  'assignments',
  'categories',
  'mobileAppCategories',
  'deviceEnrollmentConfigurations',
  'roleScopeTags',
  'relationships',
  'groups',
  'members',
  'contentVersions',
  'files',
]);
export function graphPathTemplate(url) {
  let identifier = false;
  return (
    '/' +
    url.pathname
      .replace(/^\/(?:beta|v1\.0)\//, '')
      .split('/')
      .filter(Boolean)
      .map((part) => {
        if (identifier && part !== '$ref') {
          identifier = false;
          return '{id}';
        }
        identifier = collections.has(part);
        return routeSegments.has(part) ? part : '{id}';
      })
      .join('/')
  );
}

export function configurationFailureClass(error, guardFailed = false) {
  const status = error.code === 'GRAPH_NON_JSON' ? error.httpStatus : error.status;
  // Throttling is the explicit 4xx exception; authorization and validation need review.
  if (status >= 400 && status < 500 && status !== 429) return guardFailed ? 'guard' : 'permanent';
  if (
    status === 429 ||
    (status >= 500 && status <= 599) ||
    error.name === 'TimeoutError' ||
    ['GRAPH_TIMEOUT', 'GRAPH_NETWORK'].includes(error.code) ||
    [
      'ECONNRESET',
      'ECONNABORTED',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EPIPE',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'UND_ERR_SOCKET',
    ].includes(error.code || error.cause?.code)
  )
    return 'transient';
  if (guardFailed) return 'guard';
  return 'unknown';
}
