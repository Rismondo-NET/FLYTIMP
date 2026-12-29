# FLYTIMP 0.38.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release completes the full code review. It moves the remaining server-side maintenance steps into the console, makes reporting and notifications scale to large customers, and makes risk signals match the versions a customer actually runs.

## Console actions instead of server steps

- **Private release access:** save the GitHub release token under **Settings → Platform updates**. The field is write-only and the token is encrypted with the installation key. The machine environment variable remains an optional fallback; no server restart is needed.
- **Failed updates:** the operation shows its phase, message, rollback outcome and a sanitized log excerpt. **Recover operation** runs the verified recovery procedure after confirming the exact operation and version. An interrupted installation starts recovery automatically, from a launcher saved with the update before any installed file is replaced.
- **HTTPS certificate renewal:** **Settings → HTTPS → Renew certificate** takes a PFX/P12 of at most 1 MiB and the exact console hostname. An independent maintenance task validates the certificate, restarts HTTPS, verifies health and rolls back on failure.
- **Customer certificates:** the customer connection form imports a PFX/P12 into `LocalMachine\My` with a non-exportable private key and fills in the thumbprint.
- A clearly labelled last-resort procedure in the platform update guide covers the case where a failed update prevents the console itself from starting.

## Reporting and status

- Opening a report no longer reads every application's saved history. Existing history is indexed once at startup.
- Changes you make to an automatically created report schedule are kept. Deleting an application's report stops automatic collection for it until you enable recurring collection again.
- A restart no longer leaves a report collection showing **Collecting**. Interrupted collections keep their Intune export IDs and scheduled ones resume immediately.
- Scheduled collections run up to two at a time per customer and 20 in total, taking customers in turn. Overdue schedules are counted on the status panel and raise a Home item.
- A saved schedule on the **Installed software** page, including Off, now takes precedence over the daily automatic refresh. Customers whose inventory read keeps failing are retried with increasing delays of up to six hours.

## Notifications

- Notification delivery runs independently of other scheduler work, and one customer's failure no longer stops delivery for everyone else.
- Turning notifications back on, or changing a customer's directory, cancels older queued alerts instead of sending them late.
- A report whose delivery authorization changes during sending is recorded as cancelled instead of as a provider failure.
- Delivery history keeps the latest 200 records per customer and removes settled records older than 90 days. Conditions that are still open are kept, so they are not alerted again.

## Risk insight

- A CISA exploited vulnerability counts against a version only when the NVD feed for the product's CPE shows that it applies to that version. Otherwise it is shown as product context that has not been assessed for the version.
- Home shows at most one risk item per application, based on the versions currently deployed or reported installed.
- A feed that keeps failing is retried once per refresh interval. An interrupted refresh resumes within an hour.

## Sources and packaging

- VM validation transfers packages much faster and applies its timeout per scenario.
- Verified custom-source versions can be deleted after a review of their references, freeing quota and files.
- Uploads and GitHub downloads keep the storage policy's free-space minimum.
- GitHub release selection pages through repositories with very large release lists.
- Installer icon extraction is now part of each package's build identity.
- Ring group lists are limited to 1,000 groups, and a group refresh that finishes after a reconnect no longer saves the old directory's groups.

## Console safety and correctness

- Signing out, or losing the session, reloads the console so the next person never sees the previous user's data.
- Shared page helpers escape their text, the sign-in page no longer pre-fills the administrator account name, and CVSS scores are shown only as numbers.
- Bulk actions apply exactly to the applications the button counts.
- Cancelling a rollout's remaining stages, removing an identity provider and disconnecting a GitHub connection that recipes still use now require a named confirmation.
- Changing a customer's directory shows what becomes hidden and requires confirming the new directory ID.
- Direct assignments that uninstall, or target All Users or All Devices, show a review before they are queued.
- A saved NVD API key can be removed, and custom assignment dates are validated before they are sent.

## Upgrade notes

- **One-time rebuild:** every application with an update policy builds its package once more after the upgrade, because the build identity now includes the installer icon code. Versions already in Intune are not uploaded again.
- The first start indexes existing report history. On installations with a lot of history this can take a little longer than usual.
- Updates are installed by the previously installed updater, so the new recovery launcher protects updates after this one. An update from 0.37.1 that fails can still be recovered from the console.
- Certificate renewal, certificate import and update recovery use the installed SYSTEM maintenance task.

## Known limitation

When the console is published under a different hostname than the server's own HTTPS certificate, for example through Microsoft Entra application proxy, certificate renewal only accepts a certificate for the published name. This applies to **Settings → HTTPS** and to `Manage-HTTPS.cmd`. Don't renew the certificate on such an installation yet; the current certificate keeps working until it expires. A fix that renews for the server's own hostname follows in the next release.

## Limits

- HTTPS renewal, customer certificate import and the saved release token are covered by automated tests; they have not yet been exercised on a live server.

Install through **Settings → Platform updates**.
