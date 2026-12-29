# FLYTIMP 0.51.0

[Documentation home](README.md) · [Application sources](APPLICATION-SOURCES.md) · [Device reporting](DEVICE-REPORTING.md) · [Update health](UPDATE-HEALTH.md) · [Retention and recovery](RETENTION-RECOVERY.md) · [Management and updates](MANAGEMENT-AND-UPDATES.md)

This minor release removes several ways in which work stopped or old information stayed on screen until an operator cleaned up by hand: a build that failed because the vendor changed its signing certificate, reports and update issues of apps that no longer deliver, automatic cleanup plans that blocked deployment work, and finished jobs that never left the lists. It adds optional columns to the Applications table. It adds two stored record kinds and new optional stored fields; existing data is kept and upgraded automatically.

**No packaging script changed: installing this release causes no rebuild wave and no content refresh.** Five automatic behaviours change: see [Behaviour changes](#behaviour-changes).

## Publisher trust

A build whose installer has a valid signature from a publisher other than the one stored in the application profile fails with the item **Installer publisher mismatch** on Overview and the action **Review publisher**.

- The failed job compares the expected and found common name (CN), organization (O) and, when one is pinned or differs, the issuer. Invisible and blank-looking characters in the found identity are written out as Unicode code points.
- An administrator can choose **Trust this publisher…**. The confirmation shows the exact CN and O every future build must match. When the pinned issuer differs, the same confirmation names the new issuer and its button reads **Replace issuer and …**. The change is saved to this customer's profile only and is audited with the job, the old and the new identity.
- The decision continues the work it belongs to. A build of a guided deployment or an Application sets campaign resumes that workflow at its build step. A build that an update policy started stays automatic, so its package is uploaded and assigned as the policy says. Any other build is queued again.
- The server refuses the decision when a later build has replaced the failure, when the profile or the installer changed after the failure, when the identity contains invisible or blank-looking characters or one of `*`, `?`, `[` and `]`, and for a legacy wildcard pattern. For invisible characters, wildcard characters and a legacy wildcard pattern, the job details offer **Edit application settings** to operators and administrators. Legacy campaigns and cross-customer bulk assignments have no build step to resume; the dialog says where to continue.
- An operator or viewer sees the comparison and that an administrator can approve the publisher. A failure that a later build resolved shows its normal outcome and keeps the comparison as evidence.
- New catalogue drafts take a proposed publisher pattern from `catalog/publisher-identities.json`, which maps four vendor display names to their exact certificate CN and O. Existing applications are not changed by it.

## Device reports of removed apps

- A saved device report of an app that is gone from Intune is removed after seven days, together with the app's report schedule and opt-out. Device status labels the app **Removed from Intune** with the date the report is kept until.
- An absence counts only when a complete, fresh Intune app list of the customer's current directory omits the app twice, at least 24 hours apart, and the list is trusted: at least half of the customer's deployment lines must be visible in it. A line is visible when any of its versions is listed. A report that shows the app as available overrides an absence. For an app FLYTIMP deleted itself, the seven days start when report clean-up first records the deletion, and no second app list is needed.
- Active collections, rollouts, version transitions and recent open update health issues hold the removal. Device status names the reason.
- Overview gains two warnings: report clean-up is on hold because the app list shows too few of the customer's deployment lines, naming the profiles; and removal of a saved report keeps failing.
- An app that returns keeps its report schedule and collection resumes.

## Update health

- An open issue on an older app resolves as **replaced** or **not assigned** when stored evidence confirms that the app has no assignments and a newer app of the same profile and purpose exists, after the usual 24-hour hold.
- Evidence older than 24 hours is shown with its age as a warning and is no longer presented as a current failure. Alerts go out for current, fresh failures only; a queued alert is cancelled when it no longer applies.
- The Freshness filter of Device status includes **Replaced** and **Not assigned**. Those reports stay available and are left out of the Stale, Failed and Needs review counts.

## Automatic cleanup

- Queued uploads, assignments, hand-overs, removals of old assignments and guided deployment jobs wait while an automatic cleanup plan for the same profile is approved or running. Update rings skip those applications for that pass.
- An automatic cleanup plan that cannot continue is closed instead of staying paused. It is planned again after an hour for temporary reasons such as queued work or an unfinished rollout; otherwise Overview shows **Local cleanup blocked** or **Intune retirement blocked** with the reason and it is retried at the configured interval.
- A job that a retention plan refused offers **View retention plan** in its details and in the Jobs sidebar.
- Plans an operator approved still pause on failure for review.

## Jobs

- Finished jobs leave the Jobs sidebar, Job history and application history after a period that administrators set under **Settings → File locations → Job history**: 30 days by default, 7 to 365 days, for all customers. The period starts when the job last finished, recovered or was dismissed.
- Jobs are hidden when a list is read, not deleted. Active jobs, failures that need attention and jobs without a usable outcome time stay visible. Job details and audit records remain available. A dismissed job can be restored within the period.

## Applications table

- **Columns** next to the filters shows or hides columns. Application and Actions are always visible. The choice is remembered per signed-in account in the browser and saved with **Save this view**.
- Optional columns: In Intune, Assignments, Last upload, Rollout, Failed devices, Jobs, Needs attention, Source, Architecture, Installation context, Vendor version and Last checked. The first six are read from stored data on request; no Microsoft Graph call is made for them.
- A background refresh no longer discards a refresh that is still loading.

## Behaviour changes

- **Saved reports are removed automatically** for apps confirmed gone from Intune, seven days after the absence is recorded. For apps that are already gone when this release is installed, the period starts at the first pass after the installation, and, for apps missing from the Intune app list, removal additionally needs a second app list 24 hours later.
- **Paused automatic cleanup plans are closed** at the first retention scheduler pass after the installation and planned again. The pass waits while the worker is busy or storage is locked.
- **Deployment work waits** for a running automatic cleanup of the same profile.
- **Finished jobs older than 30 days disappear from the lists** at the first read after the installation.
- **Update issues on replaced or unassigned older apps resolve** without an operator, and stale reports no longer raise critical attention or alerts.

## Packaging and rebuild wave

Every build-key input listed in `buildKeySourceFiles` (`server/reuse.js`) is byte-identical to v0.50.0. The only change under `catalog/` and `powershell/` is the new `catalog/publisher-identities.json`, which is not a build-key input. Installing this release marks no build stale and causes no rebuild wave and no content refresh. An installation that updates from 0.47.0 or earlier still gets the rebuild wave described in the [0.48.0 notes](RELEASE-0.48.0.md).

## Stored data

- New record kind `deploymentReportRetention`: what report clean-up has observed for an app. It is created automatically and cleared when the customer's directory changes.
- New record kind `jobHistoryPolicy`: the Job history period. A malformed stored value counts as 30 days.
- New optional fields: `directoryChangedAt` on customers; `appType` on device report telemetry; `assignmentResolvedAt` and two new resolution reasons on update health issues; `closedBy` and `reviewedAt` on cleanup plans (`cancelledAt` is now also set when a plan is closed automatically); `lastReviewedAt` on automatic cleanup schedules; `lastError` on report polling; `issueIncidentId` on notifications; `columns` on saved views.
- A failed build with a publisher mismatch stores the code `INSTALLER_PUBLISHER_MISMATCH` and the parsed certificate identities.

No migration step runs and no operator action is needed.

## API

- New: `GET` and `PUT /api/job-history/policy` (administrators); `POST /api/tenants/:tenantId/jobs/:id/trust-publisher` (administrators), answered with 202 and the job that continues the work, or 409 `PUBLISHER_TRUST_CHANGED` when the evidence changed.
- The workspace state and job activity answers carry `jobHistoryDays` and list only jobs within the period. Restoring a dismissed job outside the period is answered with 409.
- A refusal because of a retention plan carries the code `RETENTION_PLAN_PROTECTED` with the ID and status of the plan.

## What was tested

- The publisher comparison was tested with recorded failure messages. No build with a really re-signed installer was run, and the parsing of certificate subjects was checked against Windows PowerShell only for the cases in the tests.
- The trust rule for the Intune app list and the removal of saved reports were tested with fixtures. How they behave with the app list of a production tenant was not observed.
- The closing of paused automatic cleanup plans on upgrade was tested with fixtures only.
- The optional columns were not observed in a browser against a large application list.
- The seven days, the 24 hours between two app lists and the half of the deployment lines are chosen values.
- No fresh-server upgrade or downgrade was performed.

## Upgrading

- No rebuild wave when updating from 0.48.0 or later.
- Expect the first retention scheduler pass after the installation to close paused automatic cleanup plans, and the Jobs lists to become shorter.
- Set the Job history period first if finished jobs older than 30 days should stay visible; nothing is deleted either way.
- An open Intune configuration operation still blocks a platform update, as in earlier releases.

## Downgrade note

0.50.0 does not know the record kinds `deploymentReportRetention` and `jobHistoryPolicy`. Its release integrity check reports a database as failed when it contains records of either kind: one exists once report clean-up has recorded an absence, the other once an administrator has saved a Job history period. A database written by this release was not tested with 0.50.0, and a live downgrade was not performed. The new fields are optional and ignored by earlier versions. A publisher identity that was approved stays in the profile.

## Open items

- No installed-server or live-tenant verification exists for this release.
- After a publisher was approved and until the continued build has finished, a console that is reloaded offers the decision on the old failure again; the server refuses it and asks for a new build.
- A console request that never completes stops the background refresh of that browser tab until the page is reloaded.
- Whether an Application sets campaign always holds a release record fresh enough for a publisher approval was not established; if it does not, the approval is refused and the campaign is continued from Application sets.
- The device-side behaviour introduced in 0.48.0 is still not verified on an enrolled device.
