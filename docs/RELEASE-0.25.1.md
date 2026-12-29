# 0.25.1 — Microsoft Entra SAML groups are read under the default attribute

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Defect fix. Access rules are evaluated exactly as before; what changed is which assertion attribute a SAML
provider's groups are read from when the **Groups attribute** is left at its default, and how a test sign-in
reports it. Settings dialogs are also wider.

## What was wrong

A SAML provider's **Groups attribute** defaults to `groups`. Microsoft Entra does not use that name: it sends a
user's group object IDs under `http://schemas.microsoft.com/ws/2008/06/identity/claims/groups`. With the
default left in place the console read nothing, matched no group rule, and the test result said *It sent no
groups at all* — while the assertion carried the very group the access rule named. The display name had been
given a fallback to Entra's claim names in 0.23.2; groups had not.

The provider dialog was also capped at 780 pixels, so on a wide screen its fields, rule rows and claim names sat
in a narrow column with most of the screen empty.

## What changed

**A SAML provider left at `groups` also reads Entra's groups claim.** When no values arrive under `groups`, the
console reads `http://schemas.microsoft.com/ws/2008/06/identity/claims/groups`, whose values Microsoft
documents as group object IDs safe for access decisions. An attribute name the administrator entered is read
exactly as entered, with no fallback. OIDC and LDAPS are unchanged.

**A group overage stops the SAML sign-in with a reason.** When a user is in more than 150 groups, Entra replaces
the groups claim with `http://schemas.microsoft.com/claims/groups.link`. The sign-in is refused as *group claim
is incomplete* — the same rule OIDC already applied — instead of being evaluated against no groups.

**A test sign-in says where the groups came from, and never claims none were sent when some were.** The result
names the attribute the groups were read from. When nothing arrived under the configured attribute but the
provider sent a name that looks like a group or role claim, the result names it, and that name carries a **Use
for groups** button that fills in the Groups attribute field. After a successful test, a long list of group
values is collapsed behind its count; after a refused test it stays open, because that is where a rule is
chosen.

**Settings dialogs are wider.** The identity provider dialog, the LDAPS server check and directory test, and
the Intune permissions dialog use up to 1,180 pixels. Claim names are laid out in two columns and group IDs
stay on one line. Short dialogs keep their size.

## What operators should do

Open **Settings → Access & account → your Entra SAML provider**, choose **Test sign-in**, and sign in. The result now
lists the groups read from Entra's groups claim so you can check the access rule. Enable the provider afterwards;
saving configuration had disabled it until a test succeeds.
