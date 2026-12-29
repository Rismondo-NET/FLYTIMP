# Release 0.17.1

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Failed/interrupted jobs can now be cleared individually or in bulk from the selected customer's jobs panel and job history. Cleared jobs are excluded from active lists and attention counts. The Dismissed jobs filter retains access to original evidence and a restore action. New failures remain visible, and upload recovery protections continue to use the unchanged original job state.

The API enforces role, customer, CSRF and revision checks, validates the whole selection before changing visibility, and audits clear/restore actions. Queued/running jobs cannot be cleared. Local tests cover uncertain uploads, atomic selection validation, stale edits, restoration, tenant boundaries and dashboard counts. Desktop/mobile browser checks cover the actual individual/bulk/restore controls and a new failure after clearing.

See [management instructions](MANAGEMENT-AND-UPDATES.md#clear-failed-jobs).

Intune deletion reference scans now check up to four independent app relationships concurrently and reuse the target app/assignments/relationships already read within that preview. Every app is still checked; confirmation performs a fresh scan, and unknown references still block deletion. The UI shows reference-check and deletion progress instead of appearing unresponsive. The live tenant had 100 apps at inspection; its two recent remote DELETE operations completed in approximately 0.4 seconds each, with the expensive work in the preceding reference scans.

Confirmation still runs fresh checks before deletion. Live deletion and job dismissal were not tested.
