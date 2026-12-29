# FLYTIMP 0.54.0

[Documentation home](README.md) · [FLYTIMP 0.53.3](RELEASE-0.53.3.md)

This release redesigns the reporting section and Risk insight around the versions that are actually
in use, and gives the console a dark mode with visible depth. It also names the background work that
holds a platform update and shows a deferred delivery as waiting instead of failed. Nothing in
packaging changes, so no package gets a new build key.

## Upgrade notes

- Install it like any platform update.
- No package needs a rebuild or content refresh, and no stored record kind is added.
- The first reporting tab is now called **App reports**. Saved links to the section keep working.
- While a deployment is still open, its reviewed update policy can't be changed. The console explains
  why and links to the deployment's progress. Finish or cancel the deployment first.

## Which versions are shown

- **Current versions by default.** App reports, Customer reports and Risk insight show the versions
  in use: every version on a deployment line that still holds assignments. During a ring rollout,
  that is both the Pilot version and the version Production still uses. When no version on a line
  holds assignments, the newest one still in Intune is shown.
- **Previous versions on request.** **Show previous versions** adds older copies that are still in
  Intune, labelled with the version that replaced them. App reports also lists a newer upload that
  isn't assigned yet as "Not assigned". Risk insight leaves such uploads out, because no device
  receives them.
- **Removed apps stay hidden.** Apps that FLYTIMP removed, or that Intune confirms are gone, no longer
  appear in either mode. Their saved reports are still kept for 7 days. If an app reappears in
  Intune, it is shown again.
- All three views use one shared classification, so they agree on which versions are current.

## App reports, Device lookup, Installed software and Customer reports

- **App reports** shows the outcome counts as columns: installed, failed, waiting or pending, not
  installed or unknown, and not applicable. Devices that haven't checked in for a while no longer
  count as needing review. Failures are grouped by error code in the app report, and the filtered
  table can be exported as CSV.
- **Automatic collection** shows its schedule, the last collection, and apps that keep failing, are
  overdue or exceed the app limit, next to the settings and the action that collects stale reports.
- **Device lookup** finds devices by the start of their name or by user principal name. Results link
  to the app report, Installed software links to Device lookup, and links between the tabs survive a
  reload.
- **Installed software** shows management counts, filters by platform, groups versions and pages
  long lists.
- **Customer reports** apply the same version rule, so a replaced or removed version is no longer
  reported as overdue. Period presets and searchable outstanding actions were added.

## Risk insight

- The page starts with the number of current versions that need action and an **Act now** filter,
  followed by counts for exploited (CISA KEV), out-of-support, incomplete and unmapped findings.
- CVE counts are the full totals, and each finding opens an evidence dialog with its CVEs, the
  matched version range, KEV due dates and the mapping used.
- A feed that is rate limited or failed is explained with the next step instead of raw error text.
- Each row has one main action and a menu. A pending ring approval is offered only when one is due.
- **Export CSV** exports the filtered findings. Cells that a spreadsheet could read as a formula are
  escaped.

## Dark mode

- The dark appearance uses a neutral graphite palette. Cards, raised panels and dialogs are
  measurably lighter than the page behind them, and separators, hover and selection are visible.
- Lime marks the primary action, the current selection and keyboard focus. Selection also has an
  indicator that doesn't rely on colour.
- With the system's increased-contrast setting, both appearances strengthen separators, control
  edges and secondary text. The light appearance is otherwise unchanged.

## Background work and deferred jobs

- When a platform update waits for background work, the console names that work in plain words,
  such as "Update health script" or "Saving platform changes", instead of an internal label.
- A delivery job that is waiting for an open deployment shows **Waiting**, the reason and the next
  retry time, instead of a failure.
- A failed job that belonged to a cancelled deployment no longer offers Retry. When the update was
  delivered afterwards, **Dismiss failed job** is the main action.
