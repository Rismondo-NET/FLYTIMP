# FLYTIMP · Authentication and identity providers

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

FLYTIMP supports local accounts, OpenID Connect, SAML 2.0 and LDAPS authentication. A fresh installation creates `admin` with a random password in `data/private/first-login.txt`. The sign-in page says where that file is while its password still works. Browser setup can configure an optional provider; activation requires a successful administrator test and explicit enablement. Existing local accounts and login policy survive upgrades.

## Configure through the web console

1. Sign in as an Administrator and select the MSP or customer that will own the provider.
2. Open **Settings → Access & account** and choose **Add sign-in with work accounts**. For Microsoft Entra, enter the directory ID or a domain of the directory, the application ID and the client secret; the console derives everything else. **Other provider** switches the same form to every OpenID Connect, SAML and LDAPS setting and keeps what you typed. Provider credentials are separate from the customer connection used to publish Intune applications.
3. If no console HTTPS address is saved yet, the form also asks for it, such as `https://packages.example.com:8443`, and suggests the address in your browser when that is HTTPS. Use a certificate trusted by staff browsers and a hostname they can resolve. The address is shared by the installation; provider configurations belong to their selected customer. **Save provider** stores the address and the provider together. Switching the provider or cancelling stores nothing. Change a saved address under **Console login policy**.
4. For OpenID Connect and SAML, copy the **Redirect address** into the provider's application configuration. LDAPS has none. The address is reserved for this provider, so you can register it before saving. SAML also offers downloadable SP metadata after saving.
5. Save. The provider remains disabled and nobody can sign in with it yet.
6. Choose **Test sign-in**. OIDC/SAML redirect to the provider and return to **Settings → Access & account** with that provider's configuration reopened; LDAPS tests a directory username and password without leaving the page. The test retains the administrator's session and never signs them out, and it does not enroll a console account. Whatever the outcome, the dialog then lists what the provider returned: the subject, every group or role value, and every claim or attribute name. For LDAPS, **Check server** verifies the connection first, without a user password; it is also available from the provider list.
7. Under **Console access**, write access rules from that list. Choose **This customer**, **Selected customers**, or **All customers (MSP workforce)**. Set a default role, or leave **No access — rules required** and add exact group/subject rules. Administrator is a platform-wide role and requires all-customer scope. Viewer and Operator can be restricted to selected customers. Save and test again.
8. After a successful test, choose **Enable**. The login page then displays the configured provider label. Disabled providers remain hidden and cannot be used through direct API calls.

Saving a provider configuration disables it, clears its test result and revokes its sessions. Retest and enable after changing credentials, signing certificates, claim mappings or access rules. Prepare another login method before editing the last available provider. Updates use revision checks to avoid overwriting another administrator's changes.

## OpenID Connect — recommended for Entra and modern IdPs

Microsoft recommends OIDC for new applications; SAML remains useful for enterprise integrations that require it. See [Microsoft's protocol decision guide](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/saml-vs-oidc-decision-guide).

For Microsoft Entra ID:

1. Create a dedicated **single-tenant** app registration for console sign-in. Its application/client ID and credential are independent of each customer's Graph publishing registration. Do not reuse the app-only publishing credentials.
2. Choose **Add sign-in with work accounts** and register the **Redirect address** it shows as a **Web** platform redirect URI. Keep the exact scheme, host, port and path. The flow is Authorization Code with S256 PKCE, state and nonce; ID token signatures, issuer, audience and lifetime are verified.
3. Enter the directory ID or one of its domains, the application/client ID and the client secret value. The server looks up the directory ID of a domain in Microsoft's public OpenID metadata, so this needs outbound access to `login.microsoftonline.com`, as sign-in does.
4. The console derives the issuer `https://login.microsoftonline.com/<directory-id>/v2.0`, `client_secret_post`, the scopes `openid profile email` and the claims `name` and `groups`. Each provider trusts one explicit issuer; `common`, `organizations` and `consumers` are rejected. The console does not request refresh tokens or Graph permissions for login. **Configure → Show all settings** shows and changes these values.
5. Configure app roles, such as `Factory.Admin`, `Factory.Operator` and `Factory.Viewer`, and assign staff/groups to them. Set the console's **Groups or app roles claim** to `roles`, then map those exact values to console roles. Alternatively use `groups` with Entra group object IDs. Incomplete/overage group claims are rejected: use app roles or limit claims to groups assigned to this application.
6. Apply MFA/passkey and Conditional Access policies to this enterprise application at Entra. Authentication strength is controlled by the IdP; the console does not add its own MFA challenge. See [Entra authentication strengths](https://learn.microsoft.com/en-us/azure/active-directory/authentication/concept-authentication-strengths).

Other OIDC providers can use secret POST, secret Basic or a public client with PKCE (`none`), according to their client registration. Discovery, authorization, token and JWKS endpoints must use HTTPS. Public-client mode must also be configured at the IdP; it is not a workaround for a missing confidential-client secret. TLS trust for a private OIDC CA must be configured for the server's Node runtime, for example through `NODE_EXTRA_CA_CERTS` in its startup environment. Do not disable certificate verification.

## SAML 2.0

Enter the IdP entity ID/issuer, its **HTTP Redirect SSO endpoint**, the SP entity ID, and one or more PEM signing certificates supplied by the IdP. After saving, download SP metadata or copy the displayed **HTTP POST ACS URL** into the IdP application.

Configure the IdP to sign the **assertion** using SHA-256 or stronger and issue a stable, persistent NameID. Map the IdP's display-name and groups attributes to the configured claim names; SAML attribute names may be URI strings. For Microsoft Entra, leave **Groups attribute** at `groups`: the console then also reads Entra's own name for that claim, `http://schemas.microsoft.com/ws/2008/06/identity/claims/groups`. Any other attribute name you enter is read exactly as entered. For Entra app roles, enter `http://schemas.microsoft.com/ws/2008/06/identity/claims/role`. A user in more than 150 groups receives Entra's overage link instead of the groups claim; that sign-in is refused with *group claim is incomplete* rather than evaluated against a partial list, so limit the claim to groups assigned to the application or use app roles. Access-rule values match the actual claim values, not a display label guessed by the console. Avoid a changeable email address as the account identifier.

For IdPs that require signed requests, supply an RSA SP private key and its matching certificate under **Optional signing of SAML requests**. The key is encrypted at rest, never returned to the browser, and left unchanged when its input is blank. This key is separate from both the HTTPS certificate and package code-signing certificate.

The console accepts logins started from its own login page or administrator test action. Requests are browser-bound, expire after five minutes and can be consumed once. Issuer, audience, response destination, signed subject recipient, assertion validity and request correlation are checked. A temporary Secure/HttpOnly/SameSite=None cookie supports the cross-site SAML POST; the regular console session remains SameSite=Strict.

Certificate rollover is manual: add the next IdP certificate alongside the current certificate, test and enable, then remove the retired certificate in a later update. Expired certificates are excluded during validation. Automatic metadata polling, encrypted assertions, IdP-initiated login and SAML single logout are not implemented.

## LDAPS — direct directory authentication

LDAPS provides encrypted directory access and password verification. It does not itself provide browser SSO, MFA or passkeys. For AD with MFA or identity-provider policy, use OIDC/SAML through an existing IdP; [Keycloak supports LDAP/AD federation and identity brokering](https://www.keycloak.org/docs/latest/server_admin/). An additional broker is optional infrastructure, not installed by this release.

Configure:

| Field | AD example / behavior |
| --- | --- |
| Server | `ldaps://dc01.example.com:636` |
| Search account | Read-only directory account DN and password |
| Search base | `OU=Users,DC=example,DC=com` |
| User filter | `(&(objectClass=user)(sAMAccountName={username}))` |
| Stable ID | `objectGUID`; use `entryUUID` for directories that provide it |
| Display name | `displayName` |
| Groups | `memberOf`; rules use exact group DNs, compared without case |
| CA chain | PEM CA certificates for the directory's TLS certificate |

### Check server

**Check server** tests the directory connection without a user password and stops at the first failing step:

| Step | What it proves |
| --- | --- |
| TLS connection | The server answers on the configured host and port, and presents a certificate trusted by the configured CA chain with a matching host name. A failure reports the presented subject, issuer, expiry and names, so a wrong certificate or CA chain is visible. |
| Search account | The search account DN and its stored password bind successfully. |
| Search base | The search base exists and the search account can read it. |
| User filter | The directory accepts the filter. It runs with an unused generated name, so a correctly scoped directory matches nothing. |

The check uses the same transport settings as sign-in, so its result is evidence about sign-in rather than about a looser connection. It never sends a directory user's password, never creates a console account and does not mark the provider tested: a successful **Test sign-in** is still required before a provider can be enabled. Step details appear in the dialog; the provider list records the failing step's code.

The server performs a search bind, resolves exactly one user, then binds as that user with the supplied password. It escapes username input in the filter and rejects empty passwords, ambiguous results, referral results, missing stable IDs and AD accounts flagged disabled. TLS 1.2 or newer and certificate/hostname verification are required. Directory passwords entered for login are not stored. The search account password is encrypted at rest.

Group rules use the returned direct membership attribute. Recursive AD group expansion, primary-group resolution, LDAP referrals, StartTLS/port 389, SASL/Kerberos and domain-controller failover are not implemented. Match your directory's bind policy; Windows Server LDAP security requirements are described in [Microsoft's LDAP signing guidance](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/ldap-signing).

## Access rules

A rule matches one exact value the provider sends. The console never guesses, normalises or resolves names, so a value that is not in the assertion or token cannot be matched. Signing in yields the provider's **default role**, raised by the highest role of every matching rule. Administrator is platform-wide and requires all-customer scope.

Run **Test sign-in** before writing rules. The provider's configuration dialog then shows what came back, and each value carries a button that writes a rule for it:

- a **successful** test lists the identity, the console role it resolved to and every group value, so a further rule can be added for another group;
- a test that authenticated but matched no rule is recorded the same way, under "no access rule matched". This is the ordinary first result and it answers what the rule should have said;
- the claim or attribute names are listed in both cases, together with the attribute the groups were read from. If the expected groups are missing, the name the provider actually uses is usually in that list: a name that looks like a group or role claim carries a **Use for groups** button that puts it in the **Groups attribute** or **Groups or app roles claim** field. Save and test again.

What a group rule has to contain:

| Protocol | Value |
| --- | --- |
| SAML 2.0 | The group's **object ID** (a GUID) for Microsoft Entra. Entra sends a group claim only when *Single sign-on -> Attributes & Claims* contains a group claim and the group is assigned to the enterprise application under *Users and groups*. Choose **Groups assigned to the application** with source **Group ID**. Other IdPs send whatever their group attribute is configured to send. |
| OpenID Connect | A group **object ID** (GUID) when the claim carries groups, or an app role **value** when the claim is `roles`. Entra sends only groups assigned to the application unless its token configuration asks for more; an overage claim is rejected rather than followed. |
| LDAPS | The group's full **distinguished name** as it appears in the account's `memberOf`, for example `CN=Package Operators,OU=Groups,DC=example,DC=com`. Comparison ignores capitalisation. Only direct membership counts; nested groups are not expanded. |

A **Subject ID** rule grants one named identity: the persistent NameID for SAML, the `sub` claim for OIDC, and the stable ID attribute for LDAPS, with `objectGUID` matched as lowercase hexadecimal.

Saving a provider clears its verification and requires another test, but the values the last test returned are kept, because they describe the provider rather than the rule being edited.

## One provider only

In **Console login policy**, choose **One provider only** and select Local accounts or a tested, enabled external provider. Other methods disappear from login, their login endpoints are blocked, and their existing console sessions are revoked. Local accounts and their password hashes are retained for host recovery, but there is no hidden browser login that bypasses the policy.

Before disabling local sign-in, an enabled external provider must have been successfully tested with Administrator access. A customer-only Operator provider cannot become the installation's sole method because it could not manage authentication settings. The active sole provider cannot be disabled or edited until another sign-in method is allowed.

Multiple-provider mode can include or exclude local accounts. Its enabled external providers can belong to different customer records. Connecting an Intune tenant does not grant that tenant's users any console access.

## Accounts, sessions and revocation

External accounts appear under **Operators** after their first successful normal login. They are keyed by provider ID and immutable subject (OIDC `sub`, SAML NameID, or directory stable ID), never automatically linked to a local account by email/name. Roles and customer scope come from the configured provider rules. Administrators can disable these console accounts; password/role edits belong at the IdP or its console provider configuration.

Every new local password needs at least 14 characters and must differ from the one in use. Changing it, in Settings, under **Operators** or with host recovery, signs that account out everywhere else and writes the `password.changed` audit event.

Default sessions retain the existing eight-hour maximum. Administrators can configure maximum and idle duration. Disabling a console account/provider, editing a provider or changing the allowed-method policy invalidates affected sessions. Signing out ends the console session only; an IdP session may still allow a later SSO login.

Upstream account disablement or group changes are checked at the next sign-in, not continuously during an existing console session. For immediate removal, disable the console account too. SCIM provisioning/deprovisioning and OIDC back-channel logout are future work. [SCIM's role in user/group provisioning](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/use-scim-to-provision-users-and-groups) is separate from authentication.

## Recover from an unavailable provider

On the server, open an elevated PowerShell window. The protected installation directory is accessible to SYSTEM and local administrators only.

```powershell
Set-Location C:\FLYTIMP
& (Get-Item .\runtime\node-v*\node.exe | Sort-Object {[version]$_.VersionInfo.ProductVersion} | Select-Object -Last 1).FullName .\tools\recover-auth.mjs --confirm-local-recovery --reset-admin-password
```

The command uses the Node.js version that comes with the installation. The sign-in page shows it under **Forgot the administrator password?**

This restores **local-only** sign-in, retains provider configurations, revokes all sessions and pending sign-in transactions, and writes an audit event. A new random password for `admin` is written only to the protected `data/private/first-login.txt` file. If it cannot be written, nothing is changed. If the old file cannot be replaced, the command names the file beside it that holds the password, and FLYTIMP puts it in place at its next start. While the old file still cannot be replaced, a second recovery changes nothing and names that file again. Sign in with the new password, replace it, correct/test the provider, then re-enable the desired policy. Password sign-in limits apply per account and source network (10 failures per 15 minutes), with a global ceiling of 100 for untrusted devices. Recovery also clears the running server’s in-memory sign-in limits; no service restart is required.

To keep the existing `admin` password, omit `--reset-admin-password`. For an alternate data directory, add `--data C:\Path\To\Data`.

Back up the database and `data/private/master.key` together. Provider secrets and optional SAML keys require that encryption key on restore. On a new hostname, update HTTPS trust, the console address and IdP callback registrations, then test again before enforcing external-only login.

## Validation before activation

Before enabling a real provider, test allowed and denied users, each required role, customer isolation, MFA behavior at the IdP, logout/session expiry, and the host recovery procedure in a test installation. Verify these settings with your own identity provider.
