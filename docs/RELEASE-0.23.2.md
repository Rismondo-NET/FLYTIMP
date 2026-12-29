# 0.23.2 — an identity provider can be registered before it is saved

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Fixes three defects found while configuring Microsoft Entra SAML. No stored data changes; existing providers keep their identifiers, settings and enabled state.

## The callback URL no longer requires saving first

Configuring SAML was deadlocked. The identity provider will not issue its signing certificate until the reply URL and identifier are registered, the console would not show the callback URL until the provider was saved, and saving was refused without that certificate. There was no order in which the two could be completed.

The dialog now settles the provider's identifier when it opens, so the callback URL is shown immediately for a new provider and can be registered at the identity provider before saving. The server accepts that identifier when it creates the provider. A create that names an identifier already in use is refused with 409 rather than overwriting the existing provider, which would have bypassed its revision and customer checks.

The callback notice also names what to register the URL as — a **Web** platform redirect URI for OpenID Connect, the **reply URL (assertion consumer service)** with HTTP POST for SAML — and now follows the protocol selector instead of keeping the wording chosen when the dialog opened.

## A saved provider appears without reloading the page

After saving, the list was rebuilt only by a full settings refresh. When any unrelated request in that refresh failed, the refresh was abandoned and the new provider stayed invisible until the page was reloaded, so it could not be tested. The list is now updated from the save response before the refresh runs.

## An account is no longer labelled with its subject identifier

The display name was read only from the configured claim. Microsoft Entra sends URI claim names, so the console's `name` default matched nothing and the account fell back to its subject — showing operators an opaque identifier such as a persistent SAML NameID instead of a person.

The name is now resolved from the configured claim first and then from the standard alternatives (`http://schemas.microsoft.com/identity/claims/displayname`, `http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name`, `displayName`, `name` for SAML; `name`, `preferred_username`, `given_name` for OpenID Connect), falling back to the subject only when none is present. A display name is shown to operators and is never used for an access decision, so resolving it leniently does not affect authorization: roles and customer scope still come from the subject and group values alone. Existing accounts are relabelled at their next sign-in. The SAML claim fields also now state the URIs Entra sends.
