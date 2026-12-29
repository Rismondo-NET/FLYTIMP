# FLYTIMP 0.31.2

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

The first-run wizard and customer connection form now explain the complete Intune app registration before administrators grant consent. The checklist includes all seven application-delivery permissions, the features each enables, and the separate optional email permission. It explains administrator consent, application versus delegated permissions, the ESP read/write overlap and the separate SSO registration.

Connection tests now report permission coverage for every supported feature, including features that have not been enabled. Missing grants are shown alongside their purpose; a failed permission check is never presented as verified based on cached roles. The checklist and checker share the same capability definitions.

See the [complete registration guide](APP-REGISTRATION.md). Upgrading does not change tenant permissions or login policy.

Live tenant consent changes were not tested.
