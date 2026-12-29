# 0.26.1 — Intune updates name the type they change

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Defect fix. What the console changes in Intune is unchanged; what changed is how the change is sent, so that
Intune accepts it. No stored data changes.

## What was wrong

Intune reads the body of an update as the object's base type unless the body names the derived type. It then
rejects any property the base type lacks with *ModelValidationFailure — Exception has been thrown by the target
of an invocation*. Several updates did not name their type:

- adding or replacing apps in an **Enrollment Status Page** profile — `selectedMobileAppIds` belongs to
  `windows10EnrollmentCompletionPageConfiguration`, not to the base enrollment configuration. This covers the
  hand-over introduced in 0.26.0, an application's Intune configuration, version transitions and restoring
  desired configuration;
- saving an app's **installer settings** (restart behaviour, return codes, Company Portal uninstall), which
  belong to `win32LobApp`, from the app's settings, after an upload and when restoring desired configuration.

Updating an ESP profile could fail with *Graph 400: ModelValidationFailure* after the scope tag step completed.

The stopped hand-over also left its Intune configuration operation open. A retry would have started a new one
beside it, and the open operation would have kept retention away from both versions for good.

## What changed

**Every update names the type it changes**: `#microsoft.graph.windows10EnrollmentCompletionPageConfiguration`
for ESP profiles and the app's own type, normally `#microsoft.graph.win32LobApp`, for installer settings, as
Microsoft's documented requests do. Scope tag updates, which Intune accepted because scope tags belong to every
app, name the type too. Uploads and package updates already did.

**A hand-over that stopped part-way starts again from the current state.** Its unfinished operation is closed
and the hand-over previews Intune again; every step reads what is in place before writing, so completed parts
are not repeated. Operations that a version transition or an application's publication owns are left to them.

## What operators should do

An unfinished configuration operation can block installation. Review the stopped operation first. **Cancel** keeps changes already applied and records the cancellation in the audit log.

On **Home**, open *New version not handed over* for the affected application and choose **Retry hand-over**. Its next version is held back until then. Hand-overs queued after the fix proceed automatically.
