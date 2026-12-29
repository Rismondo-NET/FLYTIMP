// A per-user app that Intune skips because no work account is signed in is one condition, although
// every version is an app and an issue of its own. The issues share a condition id for as long as
// the skipped devices stay within the ones already known.
const day = 86400000;
export const skippedAppClass = 'no-signed-in-user';
// A replacement needs its own report and a day of grace before the same skip shows up again.
export const skipConditionGapMs = 14 * day;
const maxDevices = 200;

/** Above the limit the list is unknown, and every version is a condition of its own. */
export function skippedDeviceList(rows) {
  const ids = [...new Set(rows.map((row) => row.deviceId))].sort();
  return ids.length > maxDevices ? null : ids;
}
export function skipWithin(devices, known) {
  if (!devices?.length || !known) return false;
  const ids = new Set(known);
  return devices.every((id) => ids.has(id));
}
export const skipConditionId = (issue) => issue.conditionId || issue.incidentId || issue.id;
const sameApplication = (a, b) =>
  a.class === skippedAppClass &&
  b.class === skippedAppClass &&
  !!a.recipeId &&
  a.recipeId === b.recipeId;

/** The latest decision about a continuing condition counts. */
export function continuedCondition(issues, matches) {
  return (
    issues
      .filter(matches)
      .sort((a, b) =>
        ['statusChangedAt', 'dismissedAt', 'lastSeenAt'].reduce(
          (order, key) => order || String(b[key] || '').localeCompare(String(a[key] || '')),
          0,
        ),
      )[0] || null
  );
}
/** The issue a newly skipped version continues. */
export function continuedSkip(issues, recipeId, devices, now) {
  return continuedCondition(
    issues,
    (issue) =>
      sameApplication(issue, { class: skippedAppClass, recipeId }) &&
      now - Date.parse(issue.lastSeenAt) <= skipConditionGapMs &&
      skipWithin(devices, issue.skippedDevices),
  );
}
/** Open issues of the same application that a decision about this one covers as well. */
export const sameSkips = (issues, issue) =>
  issues.filter(
    (other) =>
      other.id !== issue.id &&
      other.status === 'open' &&
      sameApplication(other, issue) &&
      skipWithin(other.skippedDevices, issue.skippedDevices),
  );
/** Issues that another shown issue already represents. Decided from the shown issues only. */
export function repeatedSkips(shown, isCurrent) {
  const ordered = shown
    .filter((issue) => issue.class === skippedAppClass)
    .map((issue) => ({ issue, current: isCurrent(issue) }))
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        (b.issue.skippedDevices?.length || 0) - (a.issue.skippedDevices?.length || 0) ||
        String(a.issue.firstSeenAt || '').localeCompare(String(b.issue.firstSeenAt || '')) ||
        String(a.issue.id).localeCompare(String(b.issue.id)),
    )
    .map((row) => row.issue);
  return new Set(
    ordered
      .filter((issue, index) =>
        ordered
          .slice(0, index)
          .some(
            (earlier) =>
              sameApplication(earlier, issue) &&
              skipWithin(issue.skippedDevices, earlier.skippedDevices),
          ),
      )
      .map((issue) => issue.id),
  );
}
