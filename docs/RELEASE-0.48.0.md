# FLYTIMP 0.48.0

[Documentation home](README.md) · [Running-application experience](RUNNING-APP-EXPERIENCE.md#when-discovery-cannot-run) · [Application sources](APPLICATION-SOURCES.md#reserved-script-text-from-the-source) · [Management and updates](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) · [Platform updates](PLATFORM-UPDATES.md)

This minor release changes what a package does on a device when its running-application check cannot run, extends the reserved script text rule to values that come from the application source, clears failed jobs that can no longer be acted on, and lets the application editor clear fields, remove an uploaded icon and detect concurrent edits.

**Installing this release marks every existing package build stale and causes a one-time rebuild wave on the next refresh.** Three packaging scripts that are part of every build key changed (see [Packaging and rebuild wave](#packaging-and-rebuild-wave)). **Rebuilt packages behave differently on devices**: an update of an installed application waits at least 24 hours when the device-side process check is incomplete (see [Running-application check](#running-application-check)). No stored format changes.

## Why this release

- When the device-side process snapshot failed, timed out or was truncated, the package logged `no-conflict` and installed. With the platform default there is no explicit process list, so that snapshot was the only check that the application was closed.
- The reserved script text rule of 0.47.0 covered recipe text only. Four values from the application source reach the same script templates.
- Failed jobs of a removed application, and failed retries whose later retry succeeded, stayed listed as needing attention with no action that could clear them.
- In the application editor, emptying an optional field did not clear it, an uploaded icon could not be removed, and two operators editing the same application overwrote each other.

## Running-application check

A process snapshot now has a state: complete, partial or unavailable. It is complete only when it is not empty and contains the deployment's own process. `no-conflict` is written only after a complete discovery, or when discovery is not used. A failed snapshot gets one immediate second attempt while the existing five-second budget still leaves room for it; the budget is not extended.

Discovery is incomplete when the process snapshot fails, times out, comes back empty or without the deployment's own process, is truncated at 4,096 processes, when discovery exceeds its five-second budget, or when another error ends it early (for example more than 2,048 registration keys). An incomplete discovery with a positive match is a conflict, as before.

When discovery is incomplete without a positive match, the rule for the action is not proceed, and the explicit list shows no running process:

- **Nothing shows the application is installed:** the installer proceeds with reason `discovery-unavailable-not-installed`. A first installation, including one during enrollment or pre-provisioning, is not delayed, with one exception: an unreadable registration scan counts as evidence that the application is installed, so such a device waits. Installation evidence is read without a process snapshot: a matching machine registration, a durable machine record with roots, or the recipe's detection folder on disk.
- **The application is installed:** the deployment waits with exit code 1602 and reason `discovery-unavailable`. No prompt is shown and nothing is closed, whatever behaviour is configured.
- **The wait is bounded.** The first unavailable observation starts an episode per action. The first attempt at least 24 hours after it proceeds with reason `discovery-unavailable-limit-reached`. Attempts follow Intune's evaluation, so the actual wait is 24 hours plus the time until that attempt. The episode ends at that limit, after a successful deployment, or when a run ends with its last snapshot complete. An origin older than seven days is ignored. If the device cannot record when the wait started, the deployment keeps waiting and does not proceed at the limit; the package log shows a generic warning.

If a run saw the application running and the re-snapshot before the dialog fails, no dialog is shown and the deployment waits with reason `conflict-recheck-unavailable`. That is an ordinary conflict wait without a limit, and it leaves the episode unchanged. An unavailable recheck after the dialog is bounded by the 24-hour rule.

A rule whose behaviour is proceed still proceeds; when discovery was incomplete, its outcome reason is `policy` where it was `no-conflict`. Policies without discovery are unchanged. `FACTORY_OUTCOME` records gain a `snapshot` field. [Running-application experience](RUNNING-APP-EXPERIENCE.md#when-discovery-cannot-run) has the full rules.

**Consequence:** on a device whose discovery is incomplete on every run, every update of an installed application is delayed by at least 24 hours and then installs. That includes devices that read their process list correctly but exceed a limit every time, such as a multi-session host with more than 4,096 processes. Update health shows such devices as waiting, not failed. The console does not show the reason; the package log on the device names it.

**Published packages keep the earlier behaviour until they are rebuilt and their content is refreshed.**

## Reserved script text from the application source

The text `##` is the prefix of script-template markers. The rule now also applies to four values taken from the application source, for every source type: the release version, the installer type, the installer engine and the silent install arguments.

- **Discovery.** A release in which one of these values contains `##` is not stored. The check fails with the code `RELEASE_TEMPLATE_TEXT`, classified as upstream content, so scheduled checks keep looking. Editing the recipe does not change it; the check succeeds once the source publishes corrected metadata.
- **Builds and previews.** A build and the content-refresh preview refuse such a release before anything is generated, with the same code. An unchanged release does not produce a new failing build on every check.
- **Stored data.** Builds and releases stored by an earlier version that contain such text still load. A build whose release snapshot contains it is not current, cannot be published and is not queued for automatic upload.

This corrects the 0.47.0 notes, which listed unchecked upstream install arguments as a remaining limit. That limit is closed by this release.

The generator also reads an MSI's `ProductCode` and `UpgradeCode` from the installer and writes them into script text. They must now be GUIDs in the registry form `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}`; the upgrade code may be absent. Otherwise the build fails with the code `MSI_PROPERTY_INVALID` and generates nothing. Verifying an uploaded MSI in a custom source fails the same way. The generated output for a valid MSI is unchanged.

Other source values are not restricted because they reach scripts only as encoded JSON or are only compared or downloaded. [Application sources](APPLICATION-SOURCES.md#reserved-script-text-from-the-source) lists them.

## Failed jobs that clear themselves

- **Removed applications.** Failed or interrupted jobs of an application that was removed from the platform no longer need attention in Jobs, the Jobs sidebar, MSP and Home. This requires the removal record of that customer and application; a missing profile alone does not count, so failed assignments to Intune apps that FLYTIMP does not manage keep needing attention and keep their retry action. The job keeps its status, error and history and shows why it is resolved. A source issue of a removed application is removed with it, and a background check removes older leftovers that have a removal record.
- **Superseded retries.** When a job succeeds, every failed or interrupted job of the same kind in its whole retry chain becomes **Recovered**, not only its direct ancestors. Uploads that may have started are excluded. The same check runs in the background at most once every five minutes, so existing data heals without an operator step. An interrupted job without a finish time is recovered only when the success is its retry descendant or was created after it.

Failures of applications removed without a removal record stay visible and can be dismissed. [Management and updates](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) gives the rules.

## Application editor

- **Clearing fields.** Emptying an optional field now clears it. Fifteen fields can be cleared: the six GitHub source fields, the WinGet id, the uploaded icon, both registry keys, the three manual-source fields, the MSIX dependencies and the archive installer path. A field the save does not mention keeps its stored value.
- **Uploaded icon.** The editor offers **Remove uploaded icon** and says that an uploaded icon takes precedence over the icon source.
- **Concurrent edits.** The editor sends the version it loaded. A save is refused with 409 and the code `RECIPE_CHANGED` when the application changed in the meantime; the operator's input is kept and a reload is offered. API requests without a loaded version behave as before.
- **Validation.** The recipe is validated as it will be stored. A stored recipe that still contains reserved text cannot be saved until that text is removed.

Clearing a field makes that application's existing builds stale, as editing it does.

Limits: the recipe library editor and attaching a custom source do not yet have field clearing or the conflict check.

## Packaging and rebuild wave

All 28 build-key inputs listed in `buildKeySourceFiles` (`server/reuse.js`) were compared between v0.47.0 and this release. Three differ:

- **`powershell/RunningAppPolicy.ps1`** and **`powershell/RunningAppDiscovery.ps1`**, for the running-application check.
- **`powershell/Factory.Core.ps1`**, for the MSI GUID check.

The other 25 are byte-identical. `catalog/source-failure-classes.json` gained one entry and is not a build-key input.

Every package build key includes the raw bytes of those files. **Installing this release therefore marks every existing package build stale, and the next content refresh rebuilds them (a one-time rebuild wave).** Plan the refresh window accordingly. This is the second consecutive release with a rebuild wave.

## Stored data

No stored format changes. Background checks rewrite superseded failed jobs to Recovered (each job records `recoveredBy` and `recoveredAt`; no audit entry is written) and delete source issues of removed applications (audited as `source.issue.orphan.removed`). The `applicationRemoved` resolution is derived when jobs are read and is not a stored field. On devices, packages may write `UnavailableSinceUtc_install`, `UnavailableSinceUtc_update` and `UnavailableSinceUtc_uninstall` values next to their existing running-application state.

## Build and test infrastructure

Pull-request CI now allows five minutes per attempt for preparing the packaging runtime, as the release build already did. This changes no product behaviour.

## What was tested

Installed-server and enrolled-device behavior remain unverified.

- The running-application change was not run on a real device. How often a real device's process snapshot is unavailable, and how long the two-second query takes there, is not known.
- The MSI GUID check was tested against real MSI files in the test suite, not against the installers of a live catalogue. An MSI whose codes are not in registry GUID form would fail its build with `MSI_PROPERTY_INVALID` after this update.
- No fresh-server upgrade or downgrade was performed.

## Upgrading

- **Expect a rebuild wave** on the next refresh, as described above.
- **Expect a device-side behaviour change** once packages are rebuilt and their content refreshed: an update of an installed application waits at least 24 hours when its process check is incomplete. Hosts with very many processes are affected on every run.
- **Watch the first rebuilds** for `MSI_PROPERTY_INVALID` and `RELEASE_TEMPLATE_TEXT`. Either means a source or installer value was refused and no package was generated for that application; its published content is not touched.
- An open Intune configuration operation still blocks a platform update, as in earlier releases.

## Downgrade note

No stored format changed, so the database of this release can be read by 0.47.0. A downgrade marks packages built by this release stale again because the build-key inputs change back, and packages rebuilt after it return to the earlier running-application behaviour. A live downgrade was not performed.

## Open items

- No enrolled-device verification of the running-application change exists.
- The console cannot show why a device is waiting; the reason is in the package log on the device.
- The recipe library editor and custom-source attach lack field clearing and the conflict check.
