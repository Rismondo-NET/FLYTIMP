# 0.24.0 — every deployment of an application gets the new version

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

A new version now reaches every deployment an application already has in Intune, instead of only one of
them. This release also fetches a package icon from the host its recipe names, and carries the access-rule
guidance added for identity providers.

Automatic publishing behaves differently for applications whose automation was configured before update
policies existed. Read **What changed** before deploying.

## What was wrong

An application can be deployed twice in Intune: as an **installation app** that new devices receive, and as
an **update-only app** that only updates an installation that is already there. Each is its own line of
versions. The update policy decides which of them a new version is uploaded to.

An automation record saved before that choice existed pins nothing, and the console read "nothing pinned"
as "upload an update-only app". So an application deployed both ways received a new update-only app and
nothing else. The installation app stayed at its old version indefinitely, and every device installing the
application for the first time got that old version. Nothing in the console said so while it was uploading
what looked like a successful update.

The same default was reached without anyone choosing it: enabling scheduled discovery, automatic builds and
automatic publishing in the older automation panel wrote an automation record with no assignment mode and no
upload choice. That combination uploads new versions to Intune and stops there — no assignment is written,
so no device receives the new version, and the previous version keeps delivering.

Separately, the packager downloaded a recipe's icon from a list of three GitHub hosts that was fixed in the
code, although the console accepts any HTTPS icon URL. A recipe whose catalogue icon is hosted anywhere else
failed its build with `Download host is not approved`, after the installer had already been downloaded and
verified.

## What changed

**A new version is uploaded to every deployment the application has.** When an application has both an
installation app and an update-only app in Intune, one build produces one upload for each, and each keeps
its own purpose. This is what an automation record that pins nothing now means, including one saved before
the choice existed. An application deployed only one way still receives that one kind of app, and the first
upload of a new application is still an installation app.

Pinning **Installation app** or **Update-only app** under the update policy is unchanged and still uploads
exactly one kind of app.

**One reviewed assignment source covers one deployment, and the console now says which one it leaves
behind.** Keep up to date can copy assignments for all deployments, or for one reviewed source. A policy
holding a single source never updates the other deployment; the application page and the policy dialog now
name that deployment and the version it is stuck on, and the dialog's "Update all existing Install and
Update deployments" tick reflects what is actually saved instead of always appearing ticked.

**A version uploaded without assignments is reported on Home** when Intune shows an older version of the
same deployment still assigned. Uploading without assignments stays a supported choice; it is no longer a
silent one, and the item links to the policy that copies assignments instead.

**A package icon is downloaded from the host its recipe names**, under the same transport policy as the
installer: HTTPS on port 443, no credentials in the URL, no private network addresses, a redirect limit, and
at most 1 MiB that must then be a PNG of at most 2048 pixels. A redirect to any other host is still refused,
apart from the catalogue's own GitHub icon hosts.

## The identity-provider change carried in this release

Defect fix. No stored data, protocol or permission changes. Access rules are evaluated exactly as before; what changed is that the console now reports the values a rule has to name, and returns the administrator to the settings they were working in.

### What was wrong

**Test sign-in came back to the wrong place.** An OIDC or SAML test leaves the console for the identity provider, so the administrator returns to a freshly loaded page. Settings opens on its first tab, which is Package defaults, and the dialog that was open is gone. The result of the test was a five-second toast.

**Nothing showed what the provider had sent.** An access rule matches one exact value — a group object ID, an app role value, a group distinguished name — and the console never displayed any of them. A test that authenticated the user but matched no rule recorded only the code `ACCESS_RULE_MISSING`, shown in the provider list as that literal string. The administrator was left to guess a value, save, test, and guess again, with no way to tell a wrong value from a missing group claim.

**The dialog explained nothing.** One sentence covered all three protocols: "Use exact group IDs, app role values, LDAP group DNs or stable subject IDs." It did not say which of those applied to the provider being configured, where the value comes from, or that Microsoft Entra sends a group only when a group claim is configured *and* that group is assigned to the enterprise application.

### What changed

**A test records what the provider returned**, on success and on refusal alike: the subject, the group and role values, and the claim or attribute names that arrived. The provider's configuration dialog lists them, and every value carries a button that adds a rule for it. A refusal is now the most useful result, because it answers the question the guess was trying to answer. When no groups arrived at all, the dialog says so and names the likely cause for that protocol — for SAML, that the assertion's own attribute names are listed just below and one of them probably belongs in **Groups attribute**.

Only an administrator's test records this. An ordinary sign-in does not, values are de-duplicated and capped, and the audit trail keeps counts rather than identifiers.

**The access-rules section states, per protocol, what to enter**, following the protocol selector: the Entra path to a group claim and the object ID it sends, the difference between a group object ID and an app role value for OIDC, and the full distinguished name from `memberOf` for LDAPS, including that capitalisation is ignored and nested groups are not expanded. Each rule's value field carries a matching example.

**A test sign-in returns to where it started.** The callback names the provider it tested, so the console reopens **Settings → Access & account** with that provider's configuration and its result in view. A failed directory test that matched no rule does the same without a page reload.

**Failure codes read as sentences.** The provider list now says "no access rule matched the identity it returned" instead of `ACCESS_RULE_MISSING`, and similarly for the other twelve codes.

**Saving keeps the recorded values.** A save still clears the verification and requires another test, but what the last test returned describes the provider, not the rule being edited, and it is what the next rule is written from.

## What operators should check after deploying

Applications whose automation predates update policies will publish to both deployments at their next
vendor release. Open **Applications → an application → Update policy** for each application that matters and
confirm the mode. **Keep up to date** is the one that copies each deployment's current Intune assignments to
its new version and removes the previous version's assignments once the new ones are confirmed. **Upload new
versions only** uploads and stops; the new Home item will report that state once Intune has been read.

Applications on Keep up to date with a single reviewed source should be re-saved with all deployments
selected if their other deployment should also move forward.

## Limits

No assignment is written by a policy that does not write assignments; this release does not retire
assignments the console never created. Graph offers no transaction spanning two applications, so an external
Intune change between the final read and the write remains possible. Tests use isolated fixtures and mocked
Graph responses; they do not establish endpoint installation behaviour.

For an integrity comparison, capture the baseline immediately before installation. Otherwise normal console activity can appear as a change made by the upgrade.
