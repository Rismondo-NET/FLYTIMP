# Version 0.11.7 — job history and recovery

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

11 September 2026

Job history now searches the full collection before pagination, offers status filters, retains the total job count and reveals older entries with Show 50 more. Outcomes distinguish server-side packaging, publication and assignment from device installation. Recovery dialogs prioritize the outcome, error and next action, with timestamps and references collapsed. Uncertain uploads use existing-content verification; pre-upload failures explain how to return to publishing. Retry requests are guarded against duplicate submission, and errors remain inline without clearing input. Viewer controls remain read-only.

The only backend change is the health version string. Assignment, ring progression, first customer connection and secondary administration still need review.
