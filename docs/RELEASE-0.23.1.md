# 0.23.1 — SAML configuration screen states where each value comes from

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Text-only change to the identity provider dialog. No server behavior, stored data, provider configuration or session handling changes.

The SAML section listed its fields without saying which direction each value travels. Administrators had to know from outside the console that the IdP entity ID and SSO URL are copied *from* the provider, that the service provider entity ID is the console's own name to be entered *at* the provider, and that the callback URL is the one address the console generates for the provider to receive.

The section now opens with that distinction, each field carries the Microsoft Entra equivalent (Microsoft Entra Identifier, Login URL, Identifier/Entity ID), and the generated callback block is titled "Copy this into the provider application" and names the binding to register it under: a **Web** platform redirect URI for OIDC, the **reply URL (assertion consumer service)** with HTTP POST for SAML. It also states that a sign-on URL and a logout URL are not used, which prevents the common mistake of configuring identity-provider-initiated sign-on that the console rejects.

Only template text in `public/auth-ui.js` changed. Code paths, validation rules and stored values are unchanged.
