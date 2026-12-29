# FLYTIMP 0.46.4

[Documentation home](README.md) · [Application sources](APPLICATION-SOURCES.md#refresh-and-source-recovery) · [Management and updates](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) · [Platform updates](PLATFORM-UPDATES.md)

This patch release retries builds after structured download failures and warns when a known newer application version has not reached automatic publication for an unexplained reason. Upgrading causes **no package rebuild wave**, content refresh or assignment change.

## Why this release

Before this release, source checks retried automatically but failed builds did not. A one-off network interruption during an installer download could leave a build failed until the next scheduled source check, a full day later at the default 24-hour interval. An administrator also had no specific warning when a known update failed to reach publication for a reason outside the existing checks.

## Automatic retry of failed builds

FLYTIMP retries a build when the server's own download or build operation supplies structured facts that identify a retryable transport interruption, timeout, HTTP outage or rate limit. The failure catalogue must classify the failure as retryable and either transient or rate-limited. The Node-based downloaders preserve these facts, including failures while reading the response body. HTTP 5xx responses qualify; HTTP 429 qualifies, and HTTP 403 qualifies only with rate-limit evidence. HTTP 503 with a request to wait counts as a rate limit. A local service status or error message alone does not establish an upstream failure.

The three retry delays start at **5, 15 and 45 minutes**, with up to 20% jitter. This permits the initial attempt and at most three retries within a fixed **six-hour window from the first failure**. The source's Retry-After or quota-reset time and active source holds set lower bounds; FLYTIMP does not shorten a long request to wait to fit the window. A retry slot or hold reaching or passing the deadline closes the retry immediately. Pickup at or after the deadline also stops without another download.

Retries continue the same job and build with the original application profile, release and build key. FLYTIMP does not enqueue a second build. Concurrent work for that same build key is guarded, partial attempt output is retained, and changed build inputs stop the continuation for review. A waiting retry survives a service restart. A restart during a running retry charges that interrupted attempt once and requeues the job with the next delay only while the original attempt budget and deadline allow; otherwise it becomes interrupted and needs attention.

Jobs shows **Waiting to retry - next try** with the next attempt time and one of these explanations, using the actual wait in minutes:

- **Retrying in [minutes] minutes after a network interruption.**
- **Retrying in [minutes] minutes because the source asked us to wait.**
- **Retrying in [minutes] minutes because the source is temporarily unavailable.**
- **Retrying in [minutes] minutes after the service restarted.**

A local hold deferral that sends no request spends no attempt. A successful continuation records recovery, clears its active wait and error, and needs no attention; automatic publication can then continue under the existing policy. Exhaustion leaves a failed or interrupted job needing attention.

Configuration and installer-choice decisions, incorrect source content including an installer-version mismatch, checksum mismatch, certificate-trust problems, a full disk or other storage-policy failure, recipe preflight and installation-context failures do not qualify. Per-user installation restrictions remain in force. Errors after building, during publication planning or delivery, retain their existing recovery controls.

The older PowerShell downloader returns only message text for some download failures. Those failures do not receive these build retries, even if the message mentions a timeout or HTTP status. They remain failed until the next scheduled source check queues fresh work with build automation enabled and unpaused, or an administrator retries.

## Stalled-update watchdog

Home shows a warning titled **Update has not been published**. Home and the application's row in Applications show the same explanation and an **Open application** action:

> [application]: version [version] was found [days] days ago but has not been published, and nothing in FLYTIMP explains why.

The warning appears only after **strictly more than 48 hours**, not at the 48-hour boundary. A newer version must come from a successful source check for the application's current discovery configuration. Versions must have an unambiguous numeric ordering. Age starts at the earliest retained successful check of that same version and configuration, or the current successful release-check time when no earlier reliable evidence remains. Repeated checks of the same version do not restart that clock.

Publication means the latest nondeleted publication with an application ID on each existing Installation or Update-only deployment line covered by the saved automatic policy. Reviewed inheritance sources determine that policy's coverage. At least one covered line must still have an older version; publishing on an unrelated line does not clear the warning. These are recorded publication facts, not proof of assignment or successful device installation. The watchdog changes neither assignments nor reviewed sources.

The watchdog stays silent when a known cause explains the delay:

- Queued or running source checks, builds, uploads, assignments, hand-overs or retirements, including queued retry waits; an active hold on an unresolved source-check job; or a failed/interrupted source check at or after the latest successful release check, or without a reliable time.
- A remaining source issue, including dismissed or not-yet-visible issues; incomplete or failed publication configuration; or an unresolved installer-version mismatch for the current source without a later matching passing build. Missing mismatch dates also prevent an unexplained-stall claim.
- A failed or interrupted build or upload for the current version and source without a later successful job of the same kind, version and deployment purpose. An ambiguous failure with no comparable version also explains the delay when recent or undated. A failed or interrupted assignment, hand-over or retirement since this version became known, or without a reliable time, also suppresses it.
- A rollout, guided deployment, version transition, campaign target or lifecycle recovery whose status is not completed, cancelled, skipped or disabled.
- Existing application attention for signing, configuration, deployment flows, rollouts, approval, version transition, an Installation or Update-only line left behind, inherited deadlines, an unassigned publication or assignment source, or retention.
- A missing customer directory, an explicit connection state other than connected, or customer-wide connection, permission or configuration attention.
- A manual source, disabled or incomplete build-and-publish automation, paused updates or an installation-context block. Missing or invalid Required rings, rings with another intent, missing direct-assignment settings, an unknown assignment mode, or missing reviewed inheritance policy/sources or a changed reviewed directory also exclude evaluation.

Missing, invalid or future discovery times, stale discovery configuration, contradictory later discovery results, duplicate subscriptions or release records, no established covered publication line, missing/nonnumeric versions, invalid publication dates or equal-date publications with conflicting versions prevent a warning. Unrelated older failures and demonstrably obsolete source failures do not explain the current update; stale retry metadata on a nonqueued job is not active work.

Applications outside this conservative evaluation keep the earlier **Update available** notice under exactly its existing rules, including the 24-hour quiet-source grace period and queued/running-job suppression for automatic policies. Evaluated policies use the watchdog instead. The warning clears by itself when publication catches up or a known explanation appears. It is derived from existing records and writes no watchdog state, timers or settings.

## Limits

Message-only legacy-downloader failures are not retried. The watchdog can miss a real stall when it cannot prove discovery age, version ordering or policy coverage. A failure that stays unexplained needs a person to inspect the application and its jobs; the watchdog does not repair unknown causes.

## Packaging

None of the 28 build-key source files changed relative to v0.46.3: SHA-256 and direct byte comparisons confirm that all 28 are identical. No endpoint script or generated package content changed. Existing packages stay current; upgrading causes no package rebuild wave, content refresh or assignment change.

## What was tested

No endpoint script or package content changed. Fresh-server upgrades and downgrades remain unverified.

## Upgrading

Upgrading from 0.46.3 is migration-free. Build job records can now carry an optional retry object containing state, attempts, class, code, slotAt, host, retryAfterUntil, firstFailedAt, lastFailedAt, deadline and lastError. They can also carry the optional scheduling and presentation fields notBefore, message, waitReason and sourceHold (host and until), and recoveredAt on success. These reuse fields already used by other job workflows; no database migration or operator repair is required. The watchdog derives its result from existing records. The upgrade requires no package rebuild, content refresh or assignment change.

## Downgrade note

Downgrade to 0.46.3 requires no data migration. That worker still selects a queued job when its notBefore time is due, but has no bounded build-retry continuation or restart recovery for it. It uses the original build output directory, so retained partial output can prevent that attempt. A build running when the older worker recovers becomes interrupted. On 0.46.3, failed or interrupted build jobs that still carry a waiting retry stay out of Needs attention on Home, the Jobs badge and the Needs attention filter; they remain in Job history. Before downgrading, administrators should ensure waiting build retries have finished or been cancelled, then check Job history for failed or interrupted builds afterwards. These jobs become visible in Needs attention again after upgrading back to 0.46.4. The older version also lacks the stalled-update watchdog. Build-key inputs remain unchanged, so downgrade causes no rebuild wave. A live downgrade was not performed for this release.
