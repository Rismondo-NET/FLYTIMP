# FLYTIMP 0.33.3

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Deployment reports for applications without any device install status now finish immediately instead of timing out. A failed upload whose Intune app was deleted outside the console now says exactly how to resolve it.

## Empty deployment reports

Collection used to create two Intune export jobs per application and wait up to ten minutes for each. On some tenants, an export with no rows never leaves *in progress*. Applications that no device had reported on yet, for example because no enrolled device had checked in, therefore always ended in **Collection timed out**, even though Intune had nothing to report.

Before creating each export, collection now asks the matching synchronous status report how many rows exist for the application. Devices use `retrieveDeviceAppInstallationStatusReport` (v1.0) and users use `getUserInstallStatusReport` (beta). When Intune reports zero rows, that part is saved as a complete, empty result and no export is created. The report then shows **No device observations**, which still confirms nothing about installation. With any rows, or if the status report fails or answers unexpectedly, the export runs exactly as before. A resumed collection keeps polling its saved export IDs. The empty-report text now reads "Intune reported no install status for this app".

## Uploads whose Intune app was deleted

An upload job that failed after its publication was recorded blocks further uploads of the same package until it is resolved. If its Intune app was deleted outside the console, **Find existing upload** could only report that nothing matched. Guided deployments kept asking the operator to find that upload.

When the recorded app no longer exists, these three places now name the app ID and version:

- the guided deployment
- manual publishing
- **Find existing upload**

They direct the operator to **Delete from Intune** for that version under **Applications → Packages & jobs → Published to Intune**. That clears the records and the failed job, as 0.33.2 introduced for already-missing apps. While the app still exists, the previous guidance is unchanged.

## Updating

Install through **Settings → Platform updates**, then choose **Collect from Intune** for affected reports. Reports for apps that devices have reported on continue to use the exports.
