# 0.18.6 — Current Intune assignment inheritance

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Applications → Manage → Automatic assignments → Inherit current Intune assignments now opens a source review. Select a publication belonging to the same customer and application profile and choose one of two behaviors:

- Preserve assignment intents and app purpose: new versions use the source's installation/update purpose and retain Required, Available and Uninstall intents.
- Update installed apps only: new versions are update-only packages; Available becomes Required. Targets, exclusions, filters and delivery settings are retained. Uninstall assignments and conflicting Available/Required target conversions stop the job for review.

The guided deployment's Future versions selection exposes both behaviors too, using its successfully completed publication as the initial source. Existing automation modes are not migrated automatically. Selecting inheritance does not assign an existing app or publish a package by itself.

Each new version reads the current source app's assignments from Intune. After the complete assignment set is verified, the new publication becomes the source for the following version. Later changes made to that new app in Intune are picked up on the next release. Older apps and their assignments remain in place; this feature does not remove or supersede them.

The transfer preserves All Users, All Devices, group inclusions/exclusions, assignment filters, notification/delivery/restart settings and configured dates. Dates are copied exactly, including elapsed deadlines; they are not shifted to the new release date. An empty source produces an unassigned app. Missing sources, unsupported/policy-managed assignments, conflicting destination assignments, active rings/transition policies and changed tenant bindings stop work instead of selecting another source or widening targets.

Upload and assignment have separate jobs. The upload result links to the inheritance job. Inheritance writes the complete assignment set together, checks the destination first, and records a durable snapshot before writing. A lost response can be reconciled without another write. An explicit retry reads current source assignments again only when the destination is still empty; it does not overwrite unrelated assignments. The selected source is protected from cleanup. Disabling/changing automation blocks pending writes.

Assignment reads and writes across separate Intune apps are not a Graph transaction. The console serializes its own source/destination edits and rechecks before writing, but an administrator can still change Intune externally between the last read and write. Assignment completion is distinct from endpoint installation success.

Assignment preservation and conversion were tested with simulated Graph responses.

Protocol references: [Microsoft Graph app assignment operation](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileapp-assign?view=graph-rest-beta) and [Win32 assignment settings](https://learn.microsoft.com/en-us/graph/api/resources/intune-shared-win32lobappassignmentsettings?view=graph-rest-beta).
