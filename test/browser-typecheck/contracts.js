// Compile-only cases: included by typecheck:browser, never executed by npm test.
function browserContractCases() {
  const recipe = /** @type {BrowserRecipe} */ ({});
  recipe.installContext = 'user';
  // @ts-expect-error Only normalized installation contexts are accepted.
  recipe.installContext = 'desktop';
  const query = $('#login-form');
  query.password.value = 'fixture';
  // @ts-expect-error A form query is not an input with a checked property.
  query.checked = true;
  // @ts-expect-error Unknown named controls do not use HTMLFormElement's any index signature.
  query.misspelledControl.value = 'fixture';
  const session = /** @type {BrowserApiResult<'/session'>} */ ({});
  session.csrf = 'token';
  session.user?.toUpperCase();
  // @ts-expect-error The session endpoint identifies the user with user, not id.
  session.id = 'operator';
  // @ts-expect-error A session CSRF token is a string.
  session.csrf = 12;
  const error = /** @type {BrowserServiceError} */ (new Error('fixture'));
  error.details = { expectedContext: 'system', deniedDestinations: [] };
  // @ts-expect-error Structured destinations cannot be a message string.
  error.details.deniedDestinations = 'wrong';
  const dismissed = /** @type {BrowserApiResult<'/tenants/customer/jobs/dismiss'>} */ ({});
  dismissed.alreadyDismissed.toFixed();
  dismissed.jobs[0].updatedAt.toUpperCase();
  dismissed.jobs[0].dismissedAt.toUpperCase();
  dismissed.jobs[0].dismissedBy?.toUpperCase();
  dismissed.jobs[0].needsAttention.valueOf();
  dismissed.jobs[0].sourceIssueExists.valueOf();
  dismissed.alreadyDismissedJobs?.[0].updatedAt.toUpperCase();
  dismissed.alreadyDismissedJobs?.[0].dismissedBy?.toUpperCase();
  // @ts-expect-error Dismissal revisions are server timestamps.
  dismissed.jobs[0].updatedAt = 12;
  const restored = /** @type {BrowserApiResult<'/tenants/customer/jobs/job/restore'>} */ ({});
  restored.restored.valueOf();
  restored.job?.updatedAt.toUpperCase();
  restored.job?.needsAttention.valueOf();
  restored.job?.sourceIssueExists.valueOf();
  restored.currentJob?.status.toUpperCase();
  // @ts-expect-error A restore response is not a job record.
  restored.status = 'failed';
}
