# FLYTIMP 0.31.3

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

The optional sign-in step previously required a console HTTPS address that was only editable in the following login-policy step. Clicking **Add identity provider** displayed an error with no usable address field on the current screen.

The sign-in step now starts with **Confirm the console HTTPS address**, followed by provider creation and testing. HTTPS browser origins are suggested for review. Saving the address preserves login methods and session limits, errors appear beside the field, and provider creation becomes available after saving. Enabled providers keep their callback address locked, with a link to Authentication settings. The guide also explains when the browser must reopen the saved origin before testing.

See the [setup guide](SETUP-WIZARD.md).

Sign-in checks used a local OIDC provider. Live SSO configuration remains unverified.
