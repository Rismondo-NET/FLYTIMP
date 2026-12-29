# FLYTIMP 0.46.2

[Documentation home](README.md) · [Management and updates](MANAGEMENT-AND-UPDATES.md#clear-failed-jobs) · [Platform updates](PLATFORM-UPDATES.md)

This patch release clears stale build alerts when a later build proves recovery, and prevents Applications bulk Retry from repeating work that has succeeded. It causes **no package rebuild wave**, content refresh or assignment change.

## Why this release

A failed build could stay in **Needs attention** in the Jobs sidebar, Home and per-customer failed counts until someone dismissed it, even after the application had recovered. For example, a one-off network disconnect during an installer download could fail a build; the next scheduled source check could rebuild the same version a day later, while the old failure still appeared to need attention a week later.

## Resolved build alerts

A failed build leaves **Needs attention** when a build of the same application deployment profile in the same customer succeeds or recovers, with the same or a newer version and a strictly later recorded finish time. Both builds must have recorded versions and valid finish times. The same rule covers an interrupted build if it has a recorded finish time; service-restart interruptions do not have one.

The failed job stays in job history with its original status and error text. The job dialog and **Recent jobs** show **Resolved: a later build of version [version] succeeded [time].** using local time, without retry guidance. Existing limits on the number of Recent jobs still apply. Home's failed-attempt count includes only unresolved attempts, and Jobs and per-customer counts use the same rule.

A later success of an older version, another application profile or another customer does not resolve the failure. A later failure does not resolve it either, and failures after a successful build still need attention.

The console derives resolution from existing history without writing stored fields or dismissing jobs. Installing this release therefore clears already-stale alerts without a repair step. **Clear failed jobs** skips resolved jobs, including a job that resolves after its confirmation opens. Single-job dismissal and restore keep their existing behavior, including explicit dismissal of a resolved job. **Dismissed jobs** still lists only jobs a person dismissed.

## Applications bulk Retry

Applications bulk **Retry** skips build failures that a later build has resolved. If no eligible failure remains, it reports **Nothing to retry**. Unresolved failures retain the existing retry behavior.

## Limits

Only build jobs gain this resolution rule. Uploads that need verification, assignments, retirements and hand-overs keep their existing handling.

A build interrupted by a service restart has no recorded finish time and is not resolved automatically. Inspect it, then retry or dismiss it.

Automatic retry of a failed build still relies on the next successful scheduled source check with build automation enabled and unpaused. That check can be a day later with the default 24-hour interval. This release does not add faster automatic build retries.

## Packaging

None of the 28 `buildKeySourceFiles` changed relative to `v0.46.1`: SHA-256 and direct byte comparisons confirm that all 28 are identical. No endpoint script or generated package content changed. Existing packages stay current; this release causes no package rebuild wave, content refresh or assignment change.

## What was tested

No endpoint script or package content changed. Fresh-server upgrades and downgrades remain unverified.

## Upgrading

Upgrading from 0.46.1 is migration-free and adds no stored fields. Resolution uses the existing job history as soon as the new version runs. No package rebuild, content refresh, assignment change or manual repair step is required.

## Downgrade note

Downgrade to 0.46.1 is possible without a data migration. The older version shows the old alerts again because it does not derive these resolutions. Build-key inputs remain unchanged, so downgrade causes no rebuild wave. A live downgrade was not performed for this release.
