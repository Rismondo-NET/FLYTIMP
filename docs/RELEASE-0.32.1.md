# FLYTIMP 0.32.1

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Fixes delayed update-policy interactions and the deployment report's oversized, unreadable evidence warning.

## Policy changes and workspace performance

Saving, pausing or resuming an update policy refreshes the current workspace and attention data, instead of waiting for nine unrelated datasets. A successful save is confirmed immediately. A later refresh failure is reported separately, so an already saved policy is not presented as a failed save. Duplicate submissions are suppressed, and a delayed response cannot replace a newer policy dialog.

Readiness assessments evaluate each build once, reuse current build inputs within one synchronous assessment and group validation evidence by build. Source files and runtime configuration are read again on the next request; this does not introduce a persistent readiness cache or change build identities, publication gates or assignment-review requirements.

Live Intune assignment checks still run when required.

## Deployment report

The evidence warning no longer inherits the navigation sidebar's full-screen height, flex layout and pale text. It sizes to its content and uses readable theme colours. A failed collection's primary action opens **Errors / issues**, rather than an empty failed-device filter.

Reports without usable device data show **No usable device data** and are excluded from the Fresh count. Existing usable saved observations keep their actual freshness when a later collection attempt fails. Unavailable counts remain unavailable, not zero. This patch corrects presentation and navigation; it does not bypass or conceal Intune collection errors.

Changed build scripts invalidate the next readiness assessment.

Install through **Settings → Platform updates**.
