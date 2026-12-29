# Package Factory Console 0.18.3

13 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Publishing uses the architecture selected in the built application profile, checked against its architecture evidence, rather than passing installer-feed `neutral` to Intune. x64 stays x64, x86 permits x86/x64 devices, and ARM64 stays ARM64. The app name displays that target architecture. WinGet discovery now stores source architecture separately from the selected application architecture; existing verified neutral-feed builds can still be published without modifying their artifacts.

The upload bridge distinguishes a local parameter-preparation failure after a completed empty publication lookup from failures that may have created an app. Confirmed preparation failures display “Upload did not start” and can resume through the existing guided-deployment checkpoint. Network, upload and unknown worker failures remain uncertain and require reconciliation. Changes to customer settings, the recipe or assignments still require a new review.

The narrowly scoped `tools/repair-neutral-upload.mjs` utility checks a failed neutral-architecture job, its captured build architecture and the exact publication marker in live Intune. It can back up and reclassify the job as not started, with an audit record. It never creates, uploads or assigns an app and does not bypass changed-settings review. Use without `--apply` for a preview.
