# FLYTIMP 0.33.1

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Automatic detection now uses exact registration product codes and manifest bundle upgrade codes alongside product names when catalogue and installed publisher names differ. Without stronger identifiers, matching still requires the publisher. No application-specific names, paths or vendor overrides were added.

For WiX Burn bundles, the detector follows machine dependency registrations to installed MSI products instead of inferring application architecture from the cached setup launcher. The application MSI must match the bundle's product name and publisher, be installed for all users, have readable cached architecture evidence, and meet the target version. Drivers, runtimes, absent/advertised products and per-user installations cannot satisfy detection. Bundles without a verifiable matching MSI remain undetected by this mechanism.

The automatic uninstall generator includes the additional detection helpers while retaining its exact selection rules. Application dependency configuration and the other 0.33.0 features are preserved.

Install through **Settings → Platform updates**, then rebuild affected applications and choose **Update existing Intune app**. Existing app IDs, assignments and relationships remain intact. Updating the platform alone does not replace previously published detection scripts; device status changes after endpoint reevaluation and report collection.

On the one affected device, the corrected detector works under SYSTEM in both PowerShell architectures and rejects a higher target version. Installed-host and publication verification remain separate.
