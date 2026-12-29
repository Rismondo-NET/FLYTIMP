# Release 0.41.3

> Historical release, validation or design record. Use the [current documentation](README.md) for operating instructions; dated claims describe the recorded environment and evidence.

This release cleans up assignments left on older versions when an update policy
already removes previous-version assignments, moves Jobs into a sidebar and makes
live platform work visible when it blocks installation. Jobs also restores
dismissal and source issue review for installation-context failures. The formatting
check runs in the same place as tests and release builds. No
package generator or build-key inputs changed, so there is no rebuild wave. Read
[Upgrade notes](#upgrade-notes), the
[management and update guide](MANAGEMENT-AND-UPDATES.md#catch-up-removal-of-older-assignments)
and the [platform update guide](PLATFORM-UPDATES.md) before upgrading.

## Catch-up removal of older assignments

- **Older assignments left behind:** **Remove assignments from the previous
  version once the new version has them** previously acted only on the immediately
  previous version during a new version's hand-over. Versions published before
  the option was enabled, or left after a skipped hand-over, could stay assigned
  and leave several versions of an application visible in the Company Portal.
  A background sweep now revisits older versions for each deployment line the
  policy manages and removes their assignments when the current source fully
  covers them. Groups, filters, inclusion/exclusion targets and intent must match;
  timing and notification settings may differ.
- **Eligible policies and sources:** the option must be on, the policy enabled and
  not paused, with automatic publication and assignment inheritance in the
  customer's connected directory. The current source must be live, fully
  configured and have confirmed inherited assignments; older candidates must also
  be live and fully configured. The sweep rechecks policy, source, replacement
  content and live assignments before each removal.
- **Protected deployments:** the sweep never touches the current source, an app
  another policy uses as its source, an app shared with another profile, an
  Installation app feeding an Update-only line, lines the policy does not manage,
  or rows the current version does not cover. It never creates supersedence.
  Versions whose scope tags, categories or Enrollment Status Page membership
  would first need configuration are kept with an explanation.
- **Bounded background work:** checks run at most once per five minutes, with at
  most three jobs per pass and one unfinished catch-up job per application line.
  Busy checks retry on the next pass; other outcomes wait six hours before another
  live check. Failed or skipped sweeps never block a new version, a guided
  deployment, a removal or retention.
- **Operator visibility:** the update policy panel shows a sentence and compact
  list of older versions, explaining pending removal, a paused policy, different
  targeting or configuration references. This list uses saved publication
  records; the sweep reads live assignments before acting. Progress appears in
  **Jobs**, the audit log and **Cleanup history**.

## Jobs sidebar

- **Header access:** the bottom Jobs dock is replaced by a **Jobs** button in the
  workspace header. Its badge counts items needing attention, or active work when
  none need attention. The button opens a right-hand sidebar on every workspace
  page, with attention items first, then active work, short outcomes and elapsed
  time. Recent completions appear under **Recent jobs**.
- **Details and layout:** expand a row for **Details** and, where a package exists,
  **View package**. **Job history** opens the full history. The open state is
  remembered; the close button or Escape while focused in the sidebar closes it.
  Wide screens keep the application workspace beside Jobs; smaller screens use
  an overlay.

## Platform work and update blockers

- **Live platform work:** administrators see package worker activity, deployment
  scheduling, storage maintenance and configuration changes as Jobs entries,
  labelled with the work currently running. The **Platform updates** page names
  that work when it blocks installation. Live entries disappear when the work
  finishes. The package worker is not shown twice for a customer whose own running
  job is already listed.
- **Scheduled source checks:** repeat checks of a source issue are recorded as
  running jobs while the source is read, then removed if the issue is unchanged.
  A manual check requested while that scheduled check is still running keeps the
  manual request and its reportable outcome.

## Review installation-context failures

Failed or interrupted jobs caused by an installation-context change again offer
**Dismiss failed job** in Jobs details, alongside the existing recovery evidence.
Dismissed failures can be restored with **Restore to jobs**. Failed or interrupted
source-check jobs with a profile reference and either saved source issue evidence
or an installation-context error code also offer **Review source issue**. It opens
the current issue or explains that it has cleared. Operators and administrators
can use these actions; viewers retain the recovery evidence without dismissal,
restoration or source issue review actions.

## Maintenance

The formatting check now runs in the same place as the test suite and release
builds, with the same guard.

## Upgrade notes

- **No rebuild wave:** nothing under the package generator or catalogue, and no
  build-key input definition, changed in 0.41.3. Existing packages do not need a
  release-wide rebuild merely because the platform version changed.
- **Automatic catch-up after installation:** the first passes automatically remove
  eligible leftovers for policies that already have the removal option on. Watch
  those passes in **Jobs**, the audit log and **Cleanup history**. Turn off
  **Remove assignments from the previous version once the new version has them**
  or pause the policy to stop further removals; queued jobs recheck the policy
  before acting.
- **Updater progress starts here:** installing 0.41.3 from 0.41.2 runs the previously
  installed updater and is the first update to show that updater's own six-step
  progress on **Platform updates**: **Download**, **Verify**, **Back up**,
  **Install**, **Health check** and **Restart**. Updates from 0.41.3 onward retain
  this reporting. Existing operations without reported steps remain readable with
  the installation-in-progress explanation in the platform update guide.

## Verification and limits

- **Policy limits:** policies whose removal option is off are never swept; turn it
  on to clean up eligible older assignments. A deployment line the policy does
  not manage is not swept; choose **Update all existing Install and Update
  deployments** to include it. Candidates kept as `referenced` or `differs` need a
  manual decision. The sweep does not repair configuration and never deletes
  Intune apps; retention controls app deletion.
- **Device and tenant acceptance remains pending:** the sweep's Graph interactions
  are tested against fakes, not real Intune assignments. Repository checks do not
  establish live assignment removal or device behaviour. Watch the first
  production passes in **Jobs**, the audit log and **Cleanup history**; live
  platform replacement and updater progress also remain acceptance work.
