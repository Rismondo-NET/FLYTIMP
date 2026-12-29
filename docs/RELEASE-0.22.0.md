# 0.22.0 — Updates for every deployment and separate Intune retention

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

An application with an Installation app and an Update-only app can now update both from one package build. Each deployment keeps its own purpose, assignment intents, groups, exclusions, filters and settings. An Available installation remains Available; a Required update remains Required.

## Update policy

Under **Application → Change policy → Keep up to date**, the default is **Update all existing Install and Update deployments**. The review shows the newest source and live assignments for each purpose. Each successful replacement advances only its own assignment source. An unresolved upload of one purpose does not suppress the other; uncertain uploads still require reconciliation before another object can be created.

The policy can remove copied assignments from each previous version after Intune confirms them on its replacement. Before each removal it checks that the replacement still has the copied assignment set. Changed assignments, a paused policy or a changed customer directory stop retirement. Removing assignments and deleting the old app object are separate operations.

The upload and ring policies' **Follow existing deployments** option also covers both existing purposes. Explicit Install-only and Update-only choices remain available. Existing single-source inheritance policies retain their saved scope until reviewed through the new form. A deployment purpose added later needs another source review.

## Intune retention

**Application → Settings → Old versions → Intune retention** controls remote objects independently of local package cleanup. Each application has its own version count and minimum age. The defaults shown in the form are two versions per purpose and seven days; automatic deletion starts off.

Saving an enabled policy opens a live preview. Enabling automatic retirement authorizes future eligible removals under those settings. The first check is after 24 hours, then daily, with at most 20 deletions per run. A policy edit invalidates the previous authorization. Once configured, the separate Intune policy also prevents an older combined retention policy from taking over when it is disabled. The disable action remains available while cleanup is running and stops subsequent deletions.

The latest Install and Update publications are retained independently. Assigned apps, shared apps, dependencies, supersedence, enrollment references, active work and unknown references prevent deletion. The worker verifies the replacement's committed content and completion of its assignment inheritance or rollout, then rechecks policy and references before each deletion. Deleting an Intune object does not uninstall software from endpoints.

## Installation reporting

Intune exports can include numeric `InstallState`, encoded `AppInstallState` and a readable `AppInstallState_loc`. The parser now uses recognized readable states and verified report-code fallbacks. Existing cached S1, S2 and SN1 rows are corrected when read; unrecognized or conflicting states remain unknown.

Application totals count distinct device IDs across the current Install and Update deployments. A device reported by both no longer increases the denominator twice. Per-deployment outcomes remain available, and failures are still shown even when another deployment reports that device installed. The application also shows both current versions and flags an update if either purpose is behind.

Installation on devices was not tested. The report parsing change does not fix Intune detection errors such as `0x87D1041C`.
