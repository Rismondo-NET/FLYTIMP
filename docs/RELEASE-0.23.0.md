# 0.23.0 — directory check, and authentication errors that stay visible

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Adds an LDAPS **Check server** action and corrects two defects that made identity providers hard to configure. No stored data, provider configuration or session behavior changes; existing providers keep their settings, test results and enabled state.

## An administrator's failed LDAPS test no longer signs them out

Every LDAPS failure answered HTTP 401, including on the administrator-only test endpoint, and the console signs itself out whenever it receives a 401. A wrong password, an untrusted directory certificate, a filter matching nothing, or an identity with no access rule therefore returned the administrator to the login page instead of reporting the fault. The session was never actually revoked, so reloading restored it, but the reason for the failure was lost.

A test now answers 400 with the classified failure code, records it as the provider's last failure, and audits it as `auth.provider.test-failed` against the administrator rather than as an anonymous login failure. Anonymous directory sign-in through the login page still answers 401. Session responses from the API now carry `code: "SESSION_INVALID"`, and the browser returns to the login page only for those, so no future operation can sign an operator out by failing.

## Authentication errors are no longer painted behind the dialog

`showModal()` places a dialog in the browser's top layer, which no `z-index` can reach, so the toast carrying an error was drawn underneath the open dialog and its backdrop. Every provider validation message — a missing client secret, an expired SAML certificate, an administrator role without all-customer scope — was invisible at the moment it mattered.

The toast is now shown as a popover, which is also in the top layer and is re-shown so that it stacks above an open dialog. Errors belonging to a dialog's own form are additionally reported inside that dialog, next to the fields that caused them.

## Check server

**Settings → Authentication → Check server**, on an LDAPS provider or inside its test dialog, verifies the directory connection before any user password is involved. It stops at the first failing step and reports TLS connection, search account bind, search base readability and user filter acceptance. A TLS failure reports the certificate the directory actually presented — subject, issuer, expiry and names — which is the usual cause of a failing LDAPS setup and was previously invisible.

The check uses the same transport settings as sign-in, so a passing check is evidence about sign-in. It never sends a directory user's password, never creates a console account and does not mark the provider tested; a successful **Test sign-in** is still required before enabling. The certificate read on a trust failure comes from a connection that is opened, inspected and destroyed without a bind. The action is administrator-only, rate limited, and audited as `auth.provider.checked`.

## Limitations

The check proves the console can reach and search the directory with its configured search account. It does not prove that a particular user can bind, that group rules match, or that the directory's bind policy accepts the account for sign-in — **Test sign-in** covers those. Recursive AD group expansion, primary-group resolution, LDAP referrals, StartTLS, SASL/Kerberos and domain-controller failover remain unimplemented, as in earlier releases.

Simulated directory checks cannot verify a real Active Directory configuration.

Capture the baseline before installation to compare protected records with `verify-release-integrity.mjs`. The deployment script checks manifest hashes before replacing files.
