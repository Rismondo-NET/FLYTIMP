# 0.18.7 — Inheritance recovery and retries

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release fixes defects found in a review of automatic assignment inheritance and its integration with publishing, retries, recovery and cleanup. Inheritance behavior, customer data, existing assignments and subscription settings are unchanged.

## Fixes

- **Uploads that never started no longer block inheritance.** An automatic upload that failed before uploading, for example after a temporary Graph error while reading the source app's assignments, was counted as unresolved inheritance work. Every later version then failed with "Resolve the previous inherited publication/assignment job", and that job could be neither retried nor reconciled. Only work that reached Intune now blocks the next version.
- **Retries resolve every earlier attempt.** A successful retry used to recover only the job it retried. After a retry of a retry, or two retries of the same failed job, an older failed job stayed open and blocked the next version. All failed inheritance attempts for the same new app and policy are now resolved in the same transaction that advances the source app. Build, assignment and upload retries recover their whole retry chain. An uncertain upload is never marked recovered this way.
- **"Upload did not start" is kept.** For inheritance uploads, the failure handler replaced PowerShell's "upload did not start" result with an uncertain upload. That blocked cleanup, manual publishing and profile removal, and asked the operator to find an upload that never existed.
- **Automatic uploads that did not start can be retried.** Job details offer **Retry automatic upload**. The retry uses the same package with the application's current automation and assignment settings. It is refused if automatic publishing is off, another version is now current, or an upload of the package is queued, running or unresolved. Retrying a failed automatic build keeps it automatic, so the package continues to automatic publishing.
- **Recovery keeps the automation policy.** Linking a found upload to its job used to drop the publication's automatic flag, assignment mode and validation decision, and skipped the automatic direct assignment. Reconciling now records the same facts and queues the same assignment follow-ups as a verified upload. Retrying publication configuration also finishes the upload job that stopped at configuration.
- **Reused uploads are not reassigned.** When an upload resolves to an existing publication, inheritance is not queued for the source app itself or for an app whose assignments were already inherited. Existing publication fields are preserved.
- **Retention waits for inheritance.** Automatic retention accepts a newer inheriting publication as the replacement for an older app only after its assignments were inherited or it was reviewed as the inheritance source. This matches the existing rule for update rings.
- A new app removed before its assignments were copied is now reported as the new app instead of as the source.

## Development and versioning

The [release packager](VERSIONING.md) refuses uncommitted source and records the commit in `release-manifest.json`. Authentication tests generate TLS and SAML credentials in memory.

Graph behavior for assignment writes is unchanged and was tested only in simulation.
