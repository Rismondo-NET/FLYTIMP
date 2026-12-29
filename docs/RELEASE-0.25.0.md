# 0.25.0 — a deployment is copied from the app that carries its assignments

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Keep up to date now copies each deployment's assignments from the app that actually holds them, gives a
version that is already in Intune its assignments instead of waiting for the next vendor release, and applies
a saved policy straight away. See **What operators should do** for affected deployments.

## What was wrong

An application can have an installation app and an update-only app in Intune. Keep up to date copies each
one's assignments to its new version and then removes them from the version it replaces. Which app it copies
from — the *source* — is set when the policy is reviewed.

The review took the **newest** app of each deployment as its source. That is usually the app carrying the
assignments, but not after versions have been uploaded without assignments: under upload-only, or before the
upload choice existed, the daily check put new unassigned apps on top of the one that really delivers. The
review then chose an app with nothing to copy. Its preview did say "This version has no assignments", but
nothing said that an older version of the same deployment still had them.

From there the deployment could not recover on its own:

- The current version was already in Intune, so the daily check treated that deployment as done. Assignments
  were only ever copied as the follow-up of an upload, so a version uploaded earlier was never assigned.
- Every later version would copy from the unassigned source and arrive unassigned too.
- The app that carried the assignments was never the source, so it was never retired. It kept delivering the
  old version.

Separately, saving a policy changed nothing until the next scheduled check, up to a day later.

## What changed

**Each deployment's source is its newest app that has assignments.** The review reads each deployment's apps
from newest to oldest in Intune and takes the first with assignments, falling back to the newest when none has
any. The preview names newer apps it skips and explains when the current version will receive assignments. An older app that cannot
be a source — removed, or with unfinished configuration — is skipped rather than stopping the review.

**A version already in Intune receives its deployment's assignments.** When the daily check finds the current
version already uploaded on a deployment, and that app has not received the deployment's assignments while
the source is an older app, it queues the same assignment job an upload would have queued. Every live check
of that job applies unchanged: the source is re-read immediately before writing, a destination that already
has assignments is never overwritten, and the source is retired afterwards only when the policy says so. It
is only done for apps that automation uploaded — a version someone published by hand stays theirs to assign —
and never for a version older than the source, one that already inherited, an app the last Intune read shows
as assigned, or while earlier work on that deployment is unresolved.

**Home reports a source without assignments.** When a Keep up to date deployment's source has no assignments
while an older app of the same deployment does, Home shows *"New update-only versions arrive without
assignments"*, names both versions, and opens the update policy.

**Saving a policy that publishes checks the current version straight away**, as resuming updates already did.
With the two changes above, a corrected policy delivers within minutes of saving instead of the next day.

## What operators should do

For each affected application on Home, open **Applications → Update policy**. Check that the preview names the older app with assignments. Save the policy to queue a check that copies those assignments to the current update-only app. The older app loses them only if the policy calls for retirement.

No saved policy is changed by installing this release. A source is only chosen when an operator reviews and
saves a policy, as before.

## Limits

A deployment whose apps all lack assignments still copies nothing; its newest app remains the source. When
several unassigned versions sit on top of the assigned one, only the current version is given the assignments;
the versions in between stay unassigned until retention removes them. Graph offers no transaction spanning two
applications, so an external Intune change between the final read and the write remains possible. Tests use
isolated fixtures and mocked Graph responses; they do not establish endpoint installation behaviour.
