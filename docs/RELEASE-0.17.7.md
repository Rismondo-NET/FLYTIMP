# Release 0.17.7 — Intune upload locale fix

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

IntuneWin32App 1.5.0 converts typed token expiry dates to localized text, then parses that text using InvariantCulture in its access-token check and blob upload loop. With the de-AT locale, dates such as 13 September fail with the reported three-argument Parse exception; earlier days can be interpreted incorrectly.

The PowerShell bridge now runs only Publish and Token operations under invariant culture, restoring the caller's culture in a finally block. Authentication, upload chunks and token renewal use the same format. The dependency, package generation, build fingerprints and deployment settings are unchanged.

Existing failed jobs remain recorded until recovery is verified.

Upstream implementation: https://github.com/MSEndpointMgr/IntuneWin32App/blob/master/Public/Test-AccessToken.ps1 and https://github.com/MSEndpointMgr/IntuneWin32App/blob/master/Private/Invoke-AzureStorageBlobUpload.ps1.
