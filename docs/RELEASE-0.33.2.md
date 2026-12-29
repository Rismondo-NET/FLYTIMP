# FLYTIMP 0.33.2

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Guided deployments no longer stop after uploading a new version. Uploads that stopped this way no longer block later deployments of the same package.

## Guided publication configuration

Since 0.33.0, a guided deployment checked that it was still current before each configuration write for its new publication. That check used the full application lifecycle guard. That guard refuses changes while any publication of the application awaits configuration, and the new publication is marked as awaiting configuration while it is configured. The deployment therefore refused its own publication. The upload was committed and verified, but the job failed with "Upload is committed, but publication configuration needs recovery: Finish or retry publication configuration before changing this application or profile."

During configuration, the guided check now uses the configuration guard that the dependency, installer-setting and Intune configuration steps already use. It still verifies that the application, branding, customer and automation settings are unchanged. It still stops for conflicting version transitions, retention recovery and desired-configuration work. Outside configuration, guided deployments keep the full lifecycle guard.

## Recovering stopped uploads

- **Retry configuration** on a publication now also finishes a guided upload that stopped at configuration. **Continue deployment** then proceeds to its assignments without another upload. Automation campaign uploads are still completed through their campaign.
- **Delete from Intune** for an app that is already missing now resolves the failed upload job that recorded its publication. Previously the job was matched only through the app's notes, which cannot be read once the app is gone. The job remained unresolved, and later deployments of the same package stopped with "An earlier upload is unresolved." The deletion records the job as cancelled because its app was explicitly deleted, as it already did for apps that still existed.

## Updating

Install through **Settings → Platform updates**. For a guided deployment that stopped on 0.33.0 or 0.33.1:

- **The Intune app still exists:** choose **Find existing upload** on the failed job, then **Continue deployment**.
- **The app was deleted outside the console:** choose **Delete from Intune** for its publication and confirm the app ID. Then choose **Continue deployment** on the deployment needing attention, or start a new one.
