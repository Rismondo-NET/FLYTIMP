# FLYTIMP 0.45.1

[Documentation home](README.md) · [Assignment controls](ASSIGNMENT-CONTROLS.md) · [Update health](UPDATE-HEALTH.md)

This patch release combines Intune assignment confirmation and Update health script reconciliation fixes with automatic source recovery, consistent job attention and delivering-only content refresh scope.

## Intune assignment confirmation

On 2026-10-07, Intune took more than 25 minutes to show an accepted assignment.

Copying assignments to a new version no longer reports Intune's propagation delay as a failure. After writing the assignments, the console reads the destination back for about a minute. If Intune has not reported the assignments yet, the job shows **Waiting for Intune to confirm**. It stays out of failed jobs and **Needs attention**. The console checks again automatically, read-only, with back-off after 1, 2 and 5 minutes, then every 10 minutes until 90 minutes after the write. It never writes the assignments a second time while waiting.

When Intune reports the planned assignments, the job completes as before: it advances the source and retires the previous version when enabled. If Intune still has not confirmed them at the deadline, the job fails and states the last observed assignment count, or that no confirmation read succeeded. **Retry inheritance** keeps the same plan and can send it again if Intune still shows no assignments. It refuses to overwrite differing assignments. Job details show **What Intune returned** next to the plan.

The console also re-checks eligible failed jobs that ended with "Intune has not confirmed the inherited assignments" in the previous 14 days. It checks read-only every five minutes, at most three jobs per pass, and completes them automatically when Intune now reports the planned assignments and the policy still permits inheritance. Confirmation reads never overwrite differing assignments. A healed job can queue retirement that removes the previous version's assignments when the policy enables it. Dismissed failures are included: unconfirmed observations retain the operator’s dismissal, while confirmed assignments complete the job and clear it. Deleted jobs remain deleted even if a confirmation read was already in progress.

If an app is being edited or a confirmation read encounters a temporary Graph or connection failure, a waiting job checks again after one minute, bounded by the original deadline. Policy and identity changes still stop the job. Earlier failed attempts become recovered only when the retry confirms the assignments.

## Update health scripts read-back

Intune can return `runRemediationScript: false` for an assignment requested as true. This could make reconciliation fail with "The script assignments read back from Graph do not match the requested set", keep Update health scripts in **Error** with back-off up to six hours and stall health collection.

Once the console verifies the published script bytes, the repair flag no longer takes part in the read-back comparison. Targets, filters, schedule and count still must match. The published bytes enforce the mode: **Report only** publishes an inert remediation script that reports `skipped` (`report-only`) and cannot request a restart; **Report and repair** restores the pinned repair script. Existing rows from older versions migrate without a failure loop. The console replaces the remediation script while the package is unassigned.

**Update health > Settings** now shows the saved reconciliation error text, redacted by the server, instead of generic help.

Refused first assignments honor their saved retry deadline even when mode metadata is missing. For those first assignments, licence, approval, request and permission failures wait for the normal six-hour reconcile; temporary errors use their saved back-off. Settings or application-list changes still trigger reconciliation.

## Source checks recover on their own

WinGet manifest and GitHub release metadata reads share pacing, short request retries and Retry-After handling. Failures carry typed classes for temporary outages, rate limits, upstream content, installer decisions, configuration and unclassified errors. Host outage pauses are shared; credential quota pauses are scoped to the credential, so one customer's token limit does not pause another customer's credential. Anonymous quota limits share an anonymous scope. Evergreen reports available exception facts but does not have shared request-level pacing.

Plain source checks retry after 5, 15 and 45 minutes, with up to 20% jitter, within a six-hour window. Upstream retry times and host pauses are lower bounds; a hold beyond the deadline exhausts the check without another read. Missing or invalid source content gets one retry after catalogue refresh. After exhaustion, one source issue per profile owns the condition. Installer-choice and configuration issues appear immediately; other conditions appear after two failed scheduled checks and 24 hours without verified success, or after 72 hours regardless of count. A later verified successful check clears the issue and recovers earlier source failures for the same customer, profile and discovery configuration.

**Check now** clears the retry delay, but respects active host pauses and the catalogue-refresh guard. It requests a read as soon as both allow without renewing the attempt budget. **Build now**, **Rebuild**, guided deployments and campaigns retain operator recovery: this source policy never automatically retries their work or hides their failures behind a source issue. Builds, uploads and assignments keep their own recovery rules. See [Application sources](APPLICATION-SOURCES.md#refresh-and-source-recovery) for retry boundaries, source evidence and review actions.

## One Needs attention rule

The Jobs sidebar, Home and platform updates use the same job attention rule: unresolved, undismissed failed or interrupted work needs review unless a source issue owns it or it is an assignment cleanup sweep. Retrying checks, waiting for Intune and source pauses are waiting states, not failures. A source issue appears once after its visibility rule is met, without a second item for its owned jobs.

**Dismiss failed job** hides one job; **Clear failed jobs** clears the reviewed customer's failed/interrupted jobs in batches of up to 1,000. Both preserve the original outcome and recovery protections, including uncertain uploads. Dismissed jobs remain available through the history filter and can be restored; new failures remain visible. Source-issue dismissal applies to its exact evidence, and changed evidence reopens it. See [Jobs and clearing failures](MANAGEMENT-AND-UPDATES.md#clear-failed-jobs).

## Update health and content refresh

Published-content attention and bulk refresh reviews count only apps being delivered, including apps whose delivery state is unknown. Newest deployment-line apps, reviewed assignment sources and retained one-hop dependency or supersedence evidence keep relevant content in scope. Older apps with positively known empty assignments and no delivery relationship appear under **Not delivered to devices; no refresh needed.** The comparison uses saved evidence without an extra Graph read; stale or incomplete evidence stays conservative. See [Content refresh](CONTENT-REFRESH.md) for scope and explicit publication review.

Update health explains `0x80070005` as **Access denied (0x80070005)**. Intune also uses this form for installer exit code 5; the code alone does not identify what was denied or prove a cause. Raw installer exit code `5` remains uncatalogued. The cause stays unknown and requires investigation, without an automatic code-based fix. Notifications include the failure class, failing reporting-device count, Intune/device evidence labels and available device-evidence time; eligible unknown-code issues also include the code meaning. See [Update health evidence](UPDATE-HEALTH.md#evidence-and-classes).

## Upgrading

Installing this release preserves saved customer settings. The console can change Intune automatically after the upgrade. For existing Report-only packages that still contain repair code, it unassigns the package, replaces the remediation body and reassigns it to the configured targets. Existing Repair rows without saved assignment mode metadata send their assignment again once when reconciliation is due. Failed **Copy assignments to new version** jobs of the kind described above can complete on their own at a later check once Intune reports the planned assignments. Update health errors caused by repair flag read-back can clear at the next reconcile. Saved back-off still delays exposure increases; Report-only content replacement and other exposure reductions can run before it expires. Packages whose identity was changed in Intune still require administrator review.

A bounded local repair pass runs automatically after installation, processing up to 100 jobs every five minutes and reclassifying up to 100 older source issues per pass. Stored evidence can recover older failed discovery jobs when a later successful check proves recovery. It also makes non-dismissed failed **Build now**, **Rebuild** and workflow jobs visible again when an older source-ownership marker hid them. Dismissals are preserved. Operators may see older failures disappear or return to Needs attention over several passes; the pass does not perform source reads or retry operator work.

These source and content changes cause no package rebuild or content refresh: none of the 25 build-key inputs changed from the earlier candidate, and packaging generation scripts are unchanged. The metadata bridge change only reports source failure facts. Existing content-refresh approval rules still apply.

## Downgrade note

Persisted additions are additive fields. In the fixture downgrade check, the previous released version, v0.45.0, opened the database, recovered jobs and ran worker ticks without errors. It ignores `notBefore` and `verification.state`: a retry-waiting source check runs immediately, and hidden source issues appear as **Source needs review**. A **Waiting for Intune to confirm** copy-assignments job runs immediately and re-sends the saved plan once if Intune still shows no assignments. If the read-back still does not match, it fails with "Intune has not confirmed the inherited assignments" and appears in **Needs attention**. If Intune already reports the saved plan, the job completes without an assignment write. The fixture check observed no crashes, notifications or Graph writes beyond that one re-send.

Let waiting confirmation jobs finish before rolling back, or retry affected jobs afterward. This check does not establish full installed-server rollback acceptance.

## Known limits

While a profile has an open or dismissed installer-choice or configuration issue, a source outage shows exhausted failed jobs immediately; these clear at the next completed source read for that configuration. Older failures recorded without a source code remain separate failed jobs until the next successful check. The queue-time host-pause check knows a host only from the profile's earlier jobs or its issue. Repeated wordings of one outage are folded into one condition rather than each retained as a job. See [Application sources](APPLICATION-SOURCES.md#refresh-and-source-recovery) for the matching and recovery limits.

## Verification and limits

Intune propagation, script read-back and upstream failures were simulated. Validation did not cover live Intune or live upstream hosts.
