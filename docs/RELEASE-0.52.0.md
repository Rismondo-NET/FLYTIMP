# FLYTIMP 0.52.0

[Documentation home](README.md) · [Content refresh](CONTENT-REFRESH.md) · [FLYTIMP 0.51.1](RELEASE-0.51.1.md)

This minor release implements the open findings of the product, feature and UX review of 0.51.1: correctness and runtime fixes, store performance, closed feedback loops for operators, an MSP notification hub, reviewed automation, MSP fleet and onboarding tools, a reorganised console, a two-lane worker and recipe-scoped build keys.

**Installing this release changes every package's build key once.** Content Refresh then re-assesses existing publications. Content that is still equivalent stays current; rebuilding and replacing content remain operator-reviewed actions, and automatic content refresh stays off. See [The one-time build key change](#the-one-time-build-key-change).

## Upgrade notes

- **Build keys.** Build key version 2 replaces the global key. Builds made before 0.52.0 are never reused. Queued or waiting build retries created before the upgrade fail once with `BUILD_RETRY_INPUTS_CHANGED`; start them again.
- **Re-assessment takes time.** Content Refresh assesses five publications per five-minute pass by default (configurable up to 50), so a large fleet needs several hours to show every application as current again. Applications show as behind until assessed.
- **First start.** New SQLite expression indexes are created on the first start; on a large database this adds start-up time once. An unused index from earlier work is dropped.
- **Audit and image retention.** With automatic maintenance enabled, audit entries older than 365 days and image assets nothing references are removed, and only after a successful database snapshot in the same pass or within the previous 26 hours. With maintenance disabled (the default), nothing is pruned. See [Storage retention](STORAGE-RETENTION.md#database-maintenance).
- **Database snapshots.** Enabled maintenance takes a daily online snapshot (`VACUUM INTO`) under `data/backups/database`, outside the private folder that platform updates copy.
- **Node executable.** Builds use the server's own Node.js executable for catalogue selection and stop with a clear error if it is missing; they no longer use whatever `node` is on the path.
- **Sources without an installer hash.** A release without a published SHA-256 (other than a verified GitHub asset) is no longer reused across customers, so each customer builds it once. This is the safe direction; it can mean more builds than 0.51.1.
- **Device health scripts.** Packages record why an update waits in a separate optional value. Older health scripts ignore it; the wait reason appears once the current health scripts run on devices.

## The one-time build key change

A package's build key now covers only what shapes that package:

- the catalogue entries the generator selects for it (desktop shortcuts, updater policies, registered products and installer failure signatures), serialised canonically;
- every packaging module whose code can run in its build;
- the runtime lock and the recipe and customer settings, as before.

Builds record the installer facts the catalogue selectors read. A build is reused only when its key, recomputed from those facts and the current catalogue and modules, still matches and the installer is the same verified file. Reuse across customers continues when every package-shaping input is equal; custom and GitHub sources stay with their customer. After this release, editing one catalogue entry or one feature module invalidates only the packages that use it. Modules used by every package still invalidate all builds; [AGENTS.md](../AGENTS.md) lists them.

Packaging changes shipped in the same wave:

- Discovery, token and publication operations moved out of the build scripts, so changes to them no longer invalidate builds.
- Installers are hashed once under a read lock instead of up to six times.
- The running-application policy no longer slices its own script or reads caller variables; detection shares identity and query generation for machine and user installs.
- The updater-policy matcher moved to a build-only module, so console validation text changes no longer start a wave.

## Correctness and runtime

- Guided deployment: single-line Keep up to date clears earlier per-line sources, completion keeps the reviewed intent, and the preview reports the conflicts that would refuse the deployment. A transition policy now disables only the two Keep up to date choices, with the reason.
- Update health: approve-first proposes fixes, a blocked fix no longer holds back approved ones, and issues no report can confirm expire with an audit entry.
- Software discovery reviews survive version changes.
- Graceful shutdown drains work and closes the database; worker ticks cannot overlap and one failing subsystem no longer stops the others.
- Microsoft Graph keeps a fresh token on 403 and replaces it after a five-minute consent window; 401 always replaces it.
- Installer downloads check free space every 16 MiB or two seconds instead of on every chunk.
- Server business time uses one injected clock; a test guards against direct clock reads.

## Operators

- Attention shows partial desired-configuration plans, blocked VM validation cleanup, transition policy errors, failed or long-waiting fixes, licensed sources awaiting a customer binary and expiring credentials (Entra certificates and secrets, console HTTPS, code signing and SAML at 30, 14 and 7 days).
- Troubleshooting shows the failure class, package markers and waiting evidence; Update health waiting rows list up to 100 devices.
- Risk Insight: findings in customer reports, risk notifications, installation-wide mappings, device counts, and remediation (update now, accelerate a ring, onboard, emergency MSP campaign) through the existing reviewed actions.
- Custom-source versions can be deleted when nothing active uses them; stale rebuilds can be queued in reviewed batches; the reporting app limit is configurable (1–500); validation overrides are picked from a list; a second operator can resume a partial plan.
- Console: in-page tabs have their own URLs, retention and cleanup live under Applications and Settings → Storage & maintenance, Evergreen and WinGet variants share a catalogue row, edits keep Save changes on every tab, and lists update without losing focus or scroll position.

## MSP and automation

- Notification hub: destinations for all customers scoped by customer tags, a central Microsoft 365 relay, webhook payload v2 (opt-in), HMAC-SHA256 signing with secrets shown once, write-only auth headers, event and severity routing, resolved and recovered events, and an administrator allowlist for private webhook hosts (loopback and link-local stay refused).
- Automation: read scopes for reporting, risk, update health and inventory, and reviewed write operations for builds, publishes, rings and campaigns that need interactive approval of the exact plan. Automation scope tags are separate from notification tags and administrator-only.
- Portable profiles export arguments, scripts and URLs as bindings by default; fields can be opted inline, and credential-like content stays bound. The CLI plans and applies whole directories and can wait for completion.
- Campaigns: retry all failed targets in one reviewed plan, Keep up to date policies, redistributable shared content and a binding readiness matrix.
- Onboarding blueprints apply defaults to a new customer through a reviewed plan, and the console generates the Entra app registration script.
- Device lookup shows one device's outcomes, waiting reasons, remediation evidence and software, with optional Intune sync and log collection (separately consented permissions).
- Fleet boards for risk, baseline drift and software across customers; report logos, weekly and monthly QBR schedules, risk trends, and a sign-in link instead of an attachment for PDFs over 2 MiB.

## Performance

- Prepared statements are cached and hot lookups indexed; idle job dispatch no longer decodes every job.
- Inventory sync is faster and image reads use a warm cache.
- The console revision is kept per customer, static lists load on demand, and public files are served with content ETags.
- A second worker lane runs up to three GitHub and WinGet discovery checks beside the single packaging job (`FACTORY_LIGHT_CONCURRENCY`, 1–4). Graph throttling waits per directory with jitter, group validation uses `$batch`, and campaign and transition previews read targets in parallel.

## Limitations

- Retention and removal still hold the global storage lock during their Graph checks.
- The customer portal stays read-only.
- The emergency MSP campaign shortcut in Risk Insight cannot set Keep up to date or shared content; the standard campaign form can.
- The onboarding blueprint editor takes JSON for rings and defaults.
- Product-name matching for some non-ASCII letters can differ between build-time selection and device detection; the catalogue uses ASCII names.

## Testing

Live Intune behaviour of device sync and log collection, and the first re-assessment on a production-sized database, are not yet verified.
