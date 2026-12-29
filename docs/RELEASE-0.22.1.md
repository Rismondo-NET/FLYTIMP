# 0.22.1 — assignment inheritance recovery and retirement safety

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This version was not accepted or tagged as a release. [0.22.2](RELEASE-0.22.2.md) replaces it.

## Review findings and fixes

The existing implementation saved assignment plans before writing, verified the inherited set before advancing the source, reconciled lost upload responses, and protected the selected inheritance source. Review found gaps at retirement and recovery boundaries. Eight new regression tests reproduced failures against 0.22.0 before the fixes.

- Retirement could delete an exclusion before its inclusion and used source rows read before the deletion loop. It now removes inclusions first, keeps exclusions through partial failures, and rechecks the remaining source assignments and complete replacement set immediately before each write, including after token acquisition and throttling. Customer edits stop further deletion.
- Retirement locked only the previous app. Both apps are now locked; publication state, committed replacement content, purpose, directory, policy, lifecycle work, and shared profile references are checked. Interrupted deletion resumes using the remaining copied rows.
- Unfinished retirement could be overtaken by another inherited version. Pending or failed retirement now blocks the next publication in that deployment line until resolved. Install and Update lines remain independent.
- Failed inheritance and retirement jobs could lose their cleanup protection after a policy change. Their source, destination, successor, and package references now remain protected until the job is resolved. Dismissing an error does not release this protection. Queued retirement also blocks recovery approval.
- A policy change could queue both inherited and direct assignments for the same recovered upload. An inherited upload keeps its original assignment path and publication metadata; a revoked inheritance policy prevents the queued assignment from writing. Publishing checks inheritance authorization again after asynchronous preparation.
- Retrying an uncertain assignment write with an empty destination could discard its durable plan. The plan now records whether a write was attempted. Only a plan known never to have been sent can be refreshed from the current source. Older checkpoints without this evidence remain conservative.
- Reusing an existing publication no longer changes its creation time, preserving source ordering and retention age. Aliases of the same Intune app cannot be used as both inheritance source and destination.

These are general fixes. No application-specific conditions, customer policy migrations, or changes to existing assignment intents are included.

Tests use isolated databases, artifacts, and Graph fixtures. They do not prove endpoint installation behavior. Microsoft Graph has no transaction spanning both apps: an external administrator can still change assignments between the final remote read and write. Live checks narrow that interval; conflicts stop the job and preserve remaining assignments for review. Retirement can be partially completed after a failure and is explicitly retried.

Release deployment verifies the exact source manifest, backs up the installed application and customer database, and compares protected customer records and live managed-app assignment fingerprints before and after installation.

The HTML in 0.22.1 still identified 0.22.0. [Version 0.22.2](RELEASE-0.22.2.md) corrects that marker.
