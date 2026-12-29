# 0.37.0 — Customer retention, publishing and review hardening

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

FLYTIMP 0.37.0 adds customer-wide Intune retention, installer diagnostics and reviewed
running-application policies. It also hardens generated scripts, publisher trust,
runtime dependencies, sign-in, lifecycle operations and platform updates. Administrators
should read the **Upgrade notes** below before updating the server.

## Customer retention

Customers can now configure one Intune retention default for existing and future
applications. Previously, each application needed its own reviewed automatic schedule,
so old unassigned Intune objects accumulated even when local package cleanup was enabled.

Open **Settings → Storage & retention → Intune apps → Review customer default**.
The review lists current eligible versions and protection reasons. Configure the number
of versions to retain per Install/Update deployment, minimum age, check interval and
deletion limit per application per check. Existing Intune overrides remain independent;
applications can opt out or return to the customer default through a reviewed preview.
Local package settings and protected versions are preserved.

Defaults start off on upgrade. Enabling a customer default requires a live review and
explicit authorization for current and future applications. Changes and revocation stop
old queued authorization, and running cleanup checks authorization before deleting.
Assignments, dependencies, enrollment references, unknown live state and unconfirmed
replacements continue to block deletion. No Intune policy is enabled by installing this release.

Repeated opt-out and re-inheritance now advance policy revisions and re-enable matching
schedules. Inherited schedules are revoked when applications are removed or switch policy
source. Deliberately disabling customer retirement shows applications as off without a
warning for every application. Status and scheduling share one authorization check.
Enabled customer defaults and Intune-only overrides activate retention permission checks.
Schedule reconciliation is limited to once a minute, with immediate policy-change updates.
Automatic previews skip locally excluded versions and share Graph reads in bounded batches;
manual reviews and fresh checks before deletion retain their existing protections.

Application attention buttons now respond on application pages. Vulnerability alerts
open **Review risk details**, and the application risk summary loads on direct navigation.
Late risk responses preserve open dialogs, menus and focused editors while saving the
received data for the next render.

## Detection and Intune publishing

CPU-Z and HWMonitor detection now recognizes their verified executable identities and
uses the registered vendor version (for example CPU-Z 2.11, rather than its binary
version 2.1.1.0). Exact product, publisher, registry key, executable name, binary metadata,
install location and architecture checks remain required. Other products retain the
existing binary-version checks. Custom detection scripts and explicit file probes remain
unchanged.

The reviewed HWMonitor WinGet setup supports both x86 and x64 payloads. New catalogue
profiles default to x64; existing x86 profiles select the native payload after refreshing
discovery and rebuilding. This does not add an ARM64 fallback. Product metadata changes
invalidate package reuse. See [registered product detection](REGISTERED-PRODUCT-DETECTION.md).

Intune publishing sends JSON as explicit UTF-8 bytes. This preserves registered trademarks,
accents and other Unicode characters in descriptions, names and publisher fields. The
transport adjustment is scoped to the pinned IntuneWin32App module in memory; vendor
files are not changed.
The adapter now patches the exact module object returned by the version-pinned import.
Generated detection and uninstall scripts include only matching registered-product
profiles. Package reuse still includes the whole metadata file as a conservative
invalidation input, keeping name normalization in PowerShell alone.

Existing Intune objects require separate updates after installing this release. Refresh
discovery, rebuild each affected package and use **Update package in Intune** for each
Install and Update publication, retaining app IDs and assignments. To repair descriptions,
save the correct Company Portal details with **Also update the existing Intune apps**
selected. A package update retains app metadata, so it does not repair descriptions by itself.

## Installer diagnostics and running applications

Packages request native logging for MSI/MSP, identified Inno Setup and WiX Burn installers
across catalogue, manual, GitHub and uploaded sources. Existing logging switches are
preserved. Unknown EXE engines and NSIS receive no guessed logging switch. Build details
record the engine and logging evidence; toolkit logs report the requested native log path
and whether the file was produced, including on failure. Native logs remain on the endpoint
and need their own retention and support collection. See [Installer diagnostics](INSTALLER-LOGGING.md).

The recipe editor offers reviewed process lists for VS Code Stable and Firefox. Copying a
list and enabling the prompt/retry preset are separate actions. The preset uses three
deferrals, unattended skip and a 600-second timeout with retry, while preserving the chosen
deployment mode. Later catalogue changes do not silently change saved policies. See
[Running applications](RUNNING-APP-EXPERIENCE.md). Expired sessions also clear blocking
dialogs so the sign-in screen remains usable.

## Generated scripts, publisher trust and runtime integrity

- Generated PowerShell escapes ASCII and Unicode single quotes. Structured metadata is
  carried as encoded UTF-8 JSON, preserving literal values across detection, uninstall,
  patch, shortcut, updater, running-app and customization scripts. VM attestation scripts
  use the same complete quote handling. Missing required template markers stop a build.
- Unversioned executables no longer satisfy versioned detection or update requirements.
  Registered uninstall commands handle quoted paths and unquoted paths with spaces while
  rejecting missing, relative and UNC executables.
- Installer downloads require approved HTTPS hosts at every redirect and retry, and reject
  private, loopback and reserved address ranges. Windows PowerShell can still resolve DNS
  again after the address check; outbound network restrictions remain necessary for that
  boundary. See [Script generation and runtime trust](SCRIPT-GENERATION-HARDENING.md).
- Publisher verification compares complete certificate CN and O values, with optional
  reviewed issuer pinning. Legacy wildcard rules migrate only when matching successful
  builds provide consistent certificate evidence. Missing or conflicting evidence requires
  administrator review. Catalogue publisher text is an explicitly unverified proposal;
  starter profiles use exact reviewed identities.
- Recipe saves, clones, shared-library saves, campaign imports, package transfers and
  portable imports enforce strict publisher identities. Campaign previews now put signer
  failures in the affected target's errors, so other valid targets remain selectable.
  Stored legacy profiles and build snapshots remain readable and exportable. Audited
  evidence-based signer migrations preserve qualifying evidence without rewriting its
  original digests; unrelated recipe, issuer or script changes still invalidate it.
- Evergreen definitions are pinned to a reviewed archive and per-file manifest. Node,
  PowerShell module archives and the immutable Content Prep executable also have committed
  integrity pins. Module payload checks reject modified or extra files. Refresh verifies
  staged content before replacement, retains the previous archive on download/hash failure,
  and supports runtime rollback.
- Startup fully verifies Evergreen definitions; later checks use a lock-bound file
  fingerprint with daily full hashing. A failed check leaves console access available,
  blocks Evergreen work and shows one **Repair the Evergreen runtime** platform alert.
  Independent GitHub, manual, WinGet and custom-source work remains available. Failed
  rechecks are coalesced and limited to once a minute; successful repair clears the alert.
  The recovery action opens settings without switching customers.

## Authentication and connection checks

Local and LDAP sign-in use account-bound trusted-device cookies with separate account/device
attempt budgets and the existing IP limit. Cookies are signed with a purpose-derived key,
HttpOnly, Secure and SameSite=Strict, expire after 90 days, and reject tampering, account
mismatches and future timestamps. IPv6 privacy addresses share a /64 limit. Bounded rate
tables evict unknown-account/IP entries before known-account/device entries so a username
spray does not exhaust capacity for legitimate sign-in.

Unknown, disabled and ineligible local accounts use a fixed dummy password hash. Authentication
reserves limits before asynchronous work and rechecks login policy before creating a session.
SSO starts reserve pending flows before setup, and successful validated callbacks refund
their original rate window. Automation pre-authentication counters also expire and evict
old entries instead of blocking every new client when full.

Customer connection and permission checks bind results to the current directory, client and
credentials. Concurrent credential changes cannot be overwritten by stale success or failure
results; unrelated settings survive. Permission and token requests share in-flight work for
the same connection. Token caches honor certificate expiry and invalidate on authorization
failure.

## Lifecycle, rollout and scheduling fixes

- Graph writes recheck directory, authorization, policy and lifecycle guards after token
  acquisition and on every retry. Version-transition metadata updates carry the Win32 type
  and current ETag. Retry-After accepts seconds or dates with bounded backoff.
- Local scans and deletion yield asynchronously. Cleanup rechecks the target, filesystem,
  policy, active download leases and current protection reasons before removal. Retention,
  recovery, storage and profile removal share indexed protection rules, including refresh
  after asynchronous reads. Unrelated record writes no longer invalidate an otherwise valid
  cleanup, and unrelated downloads remain available while another build is removed.
- Customer retention status distinguishes pending review, deliberate disablement and actual
  failures. Failed live reads retain retry state; failed scheduled cleanup backs off for
  15 minutes. Busy lifecycle operations and low-space cleanup defer affected work while
  allowing other jobs and schedulers to continue. Maintenance scans use short deletion locks.
- Desired configuration includes inherited assignments, completed rings and transition
  changes. Exclusions are added before inclusions, and inclusions removed before exclusions.
  A reviewed plan must start within 15 minutes; execution has a separate absolute two-hour
  lease, so a long-running plan does not fail solely because its review window elapsed.
- Ring writes renew permission against current policy, telemetry, approval, validation,
  maintenance and prior-ring health. Population reads are deferred until needed; verified
  prior-ring revisions can be reused for five minutes with binding checks. Membership drift
  still prevents advancement. Accepted assignments are checkpointed individually, and a
  paused rollout does not stop unrelated rollouts in the same scheduler tick.
- Campaign targets wait when an active or paused rollout already owns their profile.
  Automatic rollout creation selects the newest publication per profile and deployment
  purpose, suppresses superseded versions, and refuses versions at or below prior rollouts.
  Guided deployment rejects Available assignments combined with future “same” behavior.
  Update-policy summaries now include effective customer retention defaults and overrides.
- Scheduling checks due times before loading work and uses per-customer indexes within each
  tick. Discovery reads build inputs once per assessment and shares them with a newly queued
  build. Retention/removal previews share one refreshed protection index across their targets.

## Installation, updates and release preparation

Platform updates compare the installed release immediately before installation. Older or
equal versions are refused unless an administrator explicitly uses the manual downgrade
option. Deployment validates health in a separate process with the worker disabled while
the normal startup task stays disabled. Both idle checks use the shared installation guard.

Deployment removes obsolete managed code files and verifies manifest completeness. Rollback
restores private state and the runtime components managed by initialization, removes newly
introduced files, and preserves update-operation evidence. Active legacy HTTPS keys remain
available for rollback; successful certificate renewal removes retired keys and transient
PFX/passphrase files from protected working storage.

Installation staging requires administrator/SYSTEM ownership and write permissions and
rejects reparse points. Release packaging can use a user-writable build-machine stage;
the server enforces the protected-stage requirement. Packaging installs fresh
production dependencies from the lockfile with an isolated npm cache. Installation-integrity
checks cover all classified persisted record kinds and reject unknown kinds.

Updates no longer have a fixed task/subprocess installation timeout. Interrupted updates
use verified operation, manifest and backup evidence to accept an intact release or restore
a complete backup. Missing or stale receipts can recover an intact previous installation;
unverifiable mixed files leave startup disabled. Completed updates and successful rollback
clear consumed interruption receipts.

Dedicated service identity and offline release signing were proposed but are unavailable in 0.37.0.

## Upgrade notes

1. **Confirm publisher identities.** Publisher identities now require exact certificate
   **CN and O** values; only those attributes are compared. Old patterns migrate automatically
   only with matching successful build evidence. The rest show
   **Confirm the publisher certificate identity**. Review the actual certificate and save its exact identity before
   building or importing the profile; optionally pin the reviewed issuer. A publisher
   display name alone is insufficient. Explicit checksum-trust mode remains available.
2. **Repair pinned Evergreen definitions when prompted.** After upgrading, if
   **Repair the Evergreen runtime** appears, stop Evergreen work and run the following in an elevated
   Windows PowerShell console from the installation directory on the server,
   substituting its actual installation root:

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\powershell\Initialize-Runtime.ps1 -Root '<installation root>' -RefreshEvergreenApps
   ```

   The command installs the release's reviewed definitions. A successful runtime recheck
   clears the alert; failed checks retry at most once per minute.
3. **Allow one rebuild per application.** Generator and runtime-trust inputs changed, so
   every app rebuilds once on its next build instead of reusing an older package. Existing
   validation evidence is marked **out of date** for the changed build inputs. Revalidate
   rebuilt packages before relying on endpoint readiness. Evidence-only signer migration
   does not independently invalidate otherwise unchanged evidence. Installing the release
   does not rebuild or replace existing Intune content by itself; use **Update package in
   Intune** for affected publications when ready.
4. **Protect manual deployment staging.** Run
   `powershell\Protect-PlatformStage.ps1 -Path '<staging folder>'` as administrator before
   manual deployment. For the initial upgrade from an older updater, use the reviewed
   0.37.0 `tools\Deploy-Release.ps1` from that verified, protected stage with
   `-ValidateHealth`; an operation prepared by the older updater still contains its older
   runner. Keep the verified backup and operation evidence through acceptance.
5. **Recover interrupted updates with the recovery tool.** After the updater has stopped,
   use `Recover-PlatformUpdate.ps1` from the preserved operation runner in an elevated
   console on the server. Find the operation ID in
   `data\private\platform-updates\<operation id>\state.json`:

   ```powershell
   & '<installation root>\data\private\platform-updates\<operation id>\runner\powershell\Recover-PlatformUpdate.ps1' -Root '<installation root>' -OperationId '<operation id>'
   ```

   Recovery verifies the installation or restores its verified backup before health
   validation and startup. If verification fails, keep the protected evidence for recovery;
   startup remains disabled.
6. **Sign in to establish device trust.** Local/LDAP sign-in uses trusted-device cookies.
   A successful sign-in issues the current cookie; older cookies signed with the previous
   key derivation need to be reissued. A previously trusted browser has a separate attempt
   budget during a cookie-less account lock. If no trusted device is available, the host
   administrator can use `tools/recover-auth.mjs`; the
   [recovery procedure](AUTHENTICATION.md#recover-from-an-unavailable-provider) explains its
   session revocation and local-authentication effects.

Customer-wide Intune retention remains off until an administrator reviews and authorizes it.
Existing per-application overrides remain independent.

Live Intune deletion and installation on devices still need verification.
