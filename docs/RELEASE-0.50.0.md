# FLYTIMP 0.50.0

[Documentation home](README.md) · [Management and updates](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) · [Customer reports](CUSTOMER-REPORTS.md) · [Device reporting](DEVICE-REPORTING.md) · [Version transitions](VERSION-TRANSITIONS.md)

This minor release corrects places where FLYTIMP reported or did something other than what was true: the age of an outstanding update in customer reports, the app that automatic version transitions and automatic device reporting follow, the order in which queued jobs run, and several console statements. It adds one stored record kind and new optional stored fields; existing data is kept and upgraded automatically.

**No packaging script changed: installing this release causes no rebuild wave and no content refresh.** Four automatic behaviours change: see [Behaviour changes](#behaviour-changes).

## Why this release

In 0.49.0, the console could give misleading information or stop work without warning.

- A device that had failed the same required version for 45 days was reported as 14 days outstanding against a 30-day target, because frequent collection removed the snapshot that started the clock.
- Automatic version transitions took the newest other app as their source, whether or not it had assignments.
- Automatic device reporting moved to a new upload and stopped collecting from the app that still held the assignments.
- Background refresh did not run on the main pages after navigation.
- Queued jobs ran in customer order, not arrival order.
- Saving a customer ring template with a ring that is not Required stopped automatic rollouts without a message.
- A programming error was answered as an input error with its raw text, and logged nowhere.

## Assignment source

The source of a deployment line is the newest app that has assignments. Two schedulers now follow that rule from stored evidence, without new Microsoft Graph calls.

- **Automatic version transitions** take the newest other app of the same application and purpose that has assignments. When no other app has assignments, nothing is planned and no planning failure is recorded. When the evidence is missing or stale, the pass is skipped and retried at the usual interval.
- **Automatic device reporting** collects from the app that holds the assignments and from the newest upload when that is a different app. An older app stops being collected only when evidence confirms it has no assignments, or when a complete and fresh app list no longer contains it. At the limit of 100 apps, apps with confirmed assignments come first, then apps already scheduled automatically whose assignments are unknown, then the newest upload of each line. As before, an app also leaves automatic collection when it is removed, deleted, has pending or failed configuration, or falls outside that limit.

Evidence is the stored Intune app list or the stored device report of the same directory, complete and at most 24 hours old. An app list counts for an application only when it was read at least 30 minutes after the last assignment change; a device report counts when its collection started after that change. Manual report schedules and opt-outs are unchanged.

## Customer reports

The patch-target clock of a device now starts at the first time its required version was seen for that customer, directory and app. That date is stored on its own and is kept when older snapshots are removed.

An installation that updates has no such record yet. On the first collection or report, the date is taken from the oldest snapshot still stored. When older snapshots may already have been removed, the report states the age as **at least N days** in the console, the customer portal, HTML, PDF and CSV. Reports that were saved before the update render unchanged.

## Jobs and the queue

- **Order.** Work an operator starts runs before automatic work. For each customer, the queued jobs of one application that are ready to run do so in the order they arrived, so an operator action on an application first runs that application's older queued work. A job that is deferred or held does not hold back the jobs after it. Within a priority, customers take turns. Automatic work that has been ready for 30 minutes is treated like operator work, ranked from that moment, so it cannot be held back indefinitely.
- **Origin.** Each job records whether an operator or automation queued it; a follow-up job inherits it. Jobs stored before the update count as automatic, except jobs of guided deployments, campaigns and cross-customer bulk operations.
- **Clearing.** The Jobs sidebar has **Clear N finished jobs**, which hides succeeded, recovered and cancelled jobs and failures a later run resolved, and **Acknowledge N failed jobs**, which asks for confirmation. When finished jobs are cleared, the server leaves any failure that still needs attention in place, also for a console page loaded before the update. These two actions replace **Dismiss all**, which hid such failures, and **Clear failed jobs**.
- **Build timeout.** A packaging action that exceeds its time or output limit ends with every process it started. If ending the process tree fails, only the packaging process itself is ended, as before.

## Update rings

- Saving the customer ring template is refused when a ring is not Required and an application with an automatic rings policy inherits the template. The message names how many applications are affected. Enabling automatic publishing, also from an application set, applies the same check. Saving an application's own rings applies it to enabled policies only, including policies saved before assignment modes were stored.
- A version that is uploaded under a rings policy and gets no rollout because of its rings raises the item **Automatic rollout blocked by update rings** on Overview. It names the application, says where to change the rings, names any other condition that also holds the rollout back, and disappears when the rings are valid.

## Errors

A programming error in a request is answered with HTTP 500 and a short reference; the server log holds one entry with that reference, the route, the customer and the stack, without the error text or request data. Messages for invalid input, refused actions and network failures are unchanged. A token request to Microsoft that fails or times out is reported as a network error. A proxy page in place of its answer is reported as a non-JSON answer with its HTTP status. Neither is reported as an internal error.

## Console

- Background refresh runs again after navigation. It waits while a field is being edited, a menu of actions is open, a dialog is open or the page is hidden.
- Email links for Update health and content refresh open the customer they name.
- The permissions summary shows granted, missing and not-checked counts. It adds **Check failed** when the check ended with an error and **Check incomplete** when a permission in use was not checked or no check has run. It says all permissions in use are granted only when every one was confirmed.
- The review step of **Save and build** states that the build becomes eligible for upload at the next source check when the application has an automatic update policy, and that nothing is uploaded while the policy is paused.
- Closing a dialog with Escape, the backdrop or the close button asks before discarding edits. Dialogs that only show or filter data close without asking.
- Dialogs carry their heading as accessible name.
- Switching the customer on an application page opens the Applications list of the new customer.
- Overview loads for a customer that is not connected yet.
- The app registration guide states the number of permissions from its own list.

## Behaviour changes

- **Version transitions.** An automatic transition policy that was planning from an app without assignments plans from the app that has them at its next pass, or plans nothing when no other app has assignments.
- **Device reporting.** Automatic report schedules are added for apps that still hold assignments and removed for apps a complete app list no longer contains. Expect additional scheduled collections for applications in hand-over.
- **Queue order.** Jobs no longer run in customer order.
- **Ring template.** A template save that was accepted before can be refused, as described above.

## Packaging and rebuild wave

All 28 build-key inputs listed in `buildKeySourceFiles` (`server/reuse.js`) are byte-identical to v0.49.0. Installing this release marks no build stale and causes no rebuild wave. An installation that updates from 0.47.0 or earlier still gets the rebuild wave described in the [0.48.0 notes](RELEASE-0.48.0.md).

## Stored data

- New record kind `deploymentVersionObservation`: the first observation of a required version per customer, directory and app. It is created automatically, removed with the app's reporting data, and listed under report schedules and history in the directory-change preview.
- New optional field `origin` on jobs, Automation API jobs and content refresh operations.
- New optional field `rolloutRingsBlockedAt` on publications.

No migration step runs and no operator action is needed.

## What was tested

- The assignment evidence rules were tested with fixtures. How they behave with the app list of a production tenant was not observed.
- The upgrade of an existing database, including seeding first observations from stored snapshots, was tested with fixtures only.
- Ending the process tree of a timed-out build was tested with a test process, not with a real installer.
- The 30-minute promotion of automatic work is a chosen value.
- No fresh-server upgrade or downgrade was performed.

## Upgrading

- No rebuild wave when updating from 0.48.0 or 0.49.0.
- Customer reports can show **at least N days** for updates that were already outstanding before the update. The exact age is shown for versions first seen afterwards.
- A customer ring template that already contains a ring that is not Required keeps its content. An application whose newest automatic upload gets no rollout because of these rings shows the Overview item until the rings are set to Required.
- An open Intune configuration operation still blocks a platform update, as in earlier releases.

## Downgrade note

0.49.0 does not know the record kind `deploymentVersionObservation`. The 0.49.0 release integrity check reports a database written by this release as failed because of the unknown record kind. Report removal in 0.49.0 leaves these records in place; after updating again they still set the first-observation date. A database written by this release was not tested with 0.49.0, and a live downgrade was not performed. The new fields are optional and ignored by earlier versions.

## Open items

- No installed-server or live-tenant verification exists for this release.
- An operator request that joins an automatic check or build that is already running does not raise the priority of its follow-up jobs.
- Between customers, a customer served less recently takes its turn before another customer's older operator job of the same priority.
- The device-side behaviour introduced in 0.48.0 is still not verified on an enrolled device.
