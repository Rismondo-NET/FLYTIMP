# FLYTIMP · MSP desired configuration contract

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

All records use the existing SQLite `records` store. A shared revision never carries customer upload IDs, local content paths or credentials.

- `library` and `appSet` are mutable heads with increasing integer `revision`.
- `libraryRevision` uses ID `${libraryId}:${revision}` and includes `libraryId`, normalized `recipe`, optional `sourcePolicy`, optional `intuneConfigurationIntent`, `mappingIntent`, `digest`, and `recordedAt`.
- `appSetRevision` uses ID `${appSetId}:${revision}` and includes pinned `entries: [{entryId, libraryId, libraryRevision, profileName}]`. Library updates do not advance pinned entries.
- `mspCustomerBinding` uses ID `${tenantId}:${entryId}`. It contains `tenantId`, `directoryId`, increasing `revision`, optional local `recipeId`, `customSourceId` / `customSourceVersionId`, logical-key maps `groups`, `filters`, `dependencies`, and optional explicit `intuneConfiguration`.
- `enrollment` uses ID `${tenantId}:${appSetId}:${entryId}`. It carries the effective desired baseline and ownership data described below. Existing IDs are preserved when their legacy entry ID equals the library ID.

Enrollment configuration fields:

| Field | Meaning |
| --- | --- |
| `desiredRecipe` | Normalized shared recipe with customer-local source binding and selected profile name, before retained overrides |
| `desiredLibraryRevision` | Pinned shared library revision selected by the reviewed application set |
| `appliedConfigurationRevision` | Shared revision used when committing the local effective recipe; not evidence of a package, upload or installation |
| `desiredConfigurationHash`, `appliedConfigurationHash` | Canonical SHA256 of `{recipe, settings}` for the effective recipe including preserved overrides |
| `overrides` | Changed paths `[{path, before, after}]` retained from customer edits relative to the prior shared baseline |
| `fieldOwnership` | Top-level field map `{owner: 'shared'|'customer', sourceRevision, lastAppliedValue}`. Any retained nested override makes its containing field customer-owned; reconciliation must preserve its siblings using the override paths. |
| `mappingHash` | Canonical hash of the approved customer content/resource binding, Intune configuration and captured rings |
| `status`, `deliveryStage`, `lastSuccessfulStage` | Local configuration, package build, confirmed publication and finished rollout are tracked separately |

`campaignPlan` is the actor-bound, expiring preview. `campaignTarget` is durable execution state. Checkpoints contain actual job IDs, build results, publication identity or rollout ID. The coordinator does not mark an enrollment delivered until its requested stage finishes. Failed child jobs require a reviewed resume; completed siblings are never requeued. An uncertain upload with no reconciled publication cannot be retried blindly.

`appliedConfigurationRevision` records local configuration only. Remote compliance requires separate evidence. Treat preexisting enrollments without these fields as unknown. Read the pinned immutable snapshot, overlay retained customer overrides, then resolve the stored directory-bound mappings. Importing live settings as an override must preserve the shared baseline and the independently tracked delivery milestones.
