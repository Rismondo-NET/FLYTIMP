// Store only an allow-listed destination, never an arbitrary return URL or credentials.
const notificationNavigationKey = 'flytimp-notification-navigation';
const notificationRoutes = new Set([
  'builds',
  'rings',
  'transitions',
  'customers',
  'settings',
  'notifications',
  'customer-reports',
  'update-health',
]);
const notificationReportId = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const notificationScheduledReportId = /^[a-f0-9]{64}$/;
const notificationCustomerId = /^[a-z\d_-][a-z\d._-]{0,199}$/i;

function notificationReportPath(customer, report) {
  if (
    typeof customer !== 'string' ||
    typeof report !== 'string' ||
    !notificationCustomerId.test(customer) ||
    !(notificationReportId.test(report) || notificationScheduledReportId.test(report))
  )
    return null;
  return `/api/tenants/${encodeURIComponent(customer)}/customer-reports/${encodeURIComponent(report)}/artifact/pdf`;
}

function rememberNotificationNavigation() {
  const query = new URLSearchParams(location.search),
    customer = query.get('customer'),
    route = location.hash.slice(1);
  if (
    query.get('notification') !== '1' ||
    !customer ||
    customer.length > 200 ||
    !notificationRoutes.has(route)
  )
    return;
  const reports = query.getAll('report');
  const report =
    route === 'customer-reports' &&
    reports.length === 1 &&
    notificationReportPath(customer, reports[0])
      ? reports[0]
      : undefined;
  try {
    sessionStorage.setItem(
      notificationNavigationKey,
      JSON.stringify({ customer, route, report, expires: Date.now() + 30 * 60 * 1000 }),
    );
  } catch {}
}
/** @returns {{denied: true} | {denied: false, customer: string, route: string, expires: number, report?: string} | null} */
function takeNotificationNavigation(available) {
  try {
    const value = JSON.parse(sessionStorage.getItem(notificationNavigationKey) || 'null');
    sessionStorage.removeItem(notificationNavigationKey);
    if (
      !value ||
      !Number.isFinite(value.expires) ||
      value.expires < Date.now() ||
      !notificationRoutes.has(value.route)
    )
      return null;
    if (typeof history !== 'undefined') {
      const clean = new URL(location.href);
      clean.searchParams.delete('notification');
      clean.searchParams.delete('customer');
      clean.searchParams.delete('report');
      history.replaceState(null, '', clean.pathname + clean.search + clean.hash);
    }
    if (!available.some((t) => t.id === value.customer)) return { denied: true };
    const { customer, route, expires, report } = value;
    return {
      denied: false,
      customer,
      route,
      expires,
      ...(route === 'customer-reports' && notificationReportPath(customer, report)
        ? { report }
        : {}),
    };
  } catch {
    return null;
  }
}
rememberNotificationNavigation();
