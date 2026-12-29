# 0.20.0 — Per-deployment updates, one retention setting, bulk actions and risk insight

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release corrects two things that were inconsistent in 0.19. ConfigMgr migration and macOS stay out of scope. Existing customer data, assignments and automation settings are kept.

## New versions belong to the deployment they replace

An application can be deployed twice: as an **installation app** that new devices receive, and as an **update-only app** that updates existing installations. Until now every automatic upload produced an update-only app unless the policy copied assignments from a source, so an installation app could stay at an old version while updates kept flowing to devices that already had it — and nobody was told.

The update policy now says what each new version is uploaded as:

- **Follow the newest deployment** (the default for policies saved from now on): the new version is the same kind of app as the deployment it replaces.
- **Installation app** or **Update-only app** when it should be pinned.

Keep up to date (assignment inheritance) is unchanged: it already took its purpose from the reviewed source. The dialog names the application's current deployments, for example "In Intune: installation app at 141.0 and update-only app at 141.0".

**Existing policies are unchanged.** A policy saved before this release keeps uploading update-only apps until an operator saves it. Home now reports when that strands an installation app: *"New devices still get 140.0"*, with the update policy one click away.

## One retention setting

Retention was configured in two unrelated places with different defaults: a global storage policy that only deleted local package files, and a per-application policy that was off by default and kept three versions. The console reported the second one, so an application could say nothing was retained while the global policy was on, and Intune kept more versions than the number an operator had configured.

Retention is now one setting with an inherited default:

- **Storage & retention** (administrator) is the default for every customer and application: how many versions to keep, the minimum age, and whether older unassigned Intune apps are offered for cleanup.
- An application can be given **its own policy**, which replaces the default for that application.
- Every page names the number and where it comes from: *"The customer default keeps the newest 2 versions after 7 days"* or *"This application keeps…"*.

Deletion rules are unchanged: the hourly cleanup only ever removes local package files, and an Intune app is only deleted through a reviewed cleanup, with every protection re-checked. Unattended automatic retention now requires the application's own reviewed policy rather than an inherited default.

## Bulk actions and saved views

The Applications list can act on several applications at once: check for new versions, pause or resume updates, retry the last failed work, or set the update policy. Each application is reported separately — changed, already in that state, or why it could not be done — and every action follows the same rules as the single-application action. Keep up to date is not offered in bulk, because it needs each application's own assignments reviewed.

Filters can be saved as named views per operator and customer.

## Risk insight from public feeds

Optional, off until an administrator turns it on. The console reads three free feeds and reports what they say about the versions this customer actually has:

- **CISA Known Exploited Vulnerabilities** — vulnerabilities confirmed exploited, per product.
- **NVD CVE API** — CVEs with the version ranges they affect, so only matching versions are listed.
- **endoflife.date** — support and end-of-life dates per version line.

Only product names and CPE identifiers are sent to those services; no customer, tenant or device data. Products are matched through a curated identity list; a product without one is reported as **not assessed**, never guessed. Findings appear on Home, on the application page and on the Risk insight page, always with the feed and the date it was read. Nothing here proves a device is exposed — it says what is published about the version in Intune.

Defender Vulnerability Management is not included: it needs a licence and extra permissions.

## Intune Enterprise App Catalog awareness

Apps that Microsoft's Enterprise App Catalog delivers are now read from Intune and listed separately on **Intune apps**. The console never edits them. When such an app matches an application managed here, Home says so, so the same product is not deployed twice by two systems that would install over each other.

Feed tests used recorded responses from CISA, the NVD and endoflife.date.
