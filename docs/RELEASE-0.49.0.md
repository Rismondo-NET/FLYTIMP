# FLYTIMP 0.49.0

[Documentation home](README.md) · [Management and updates](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) · [Platform updates](PLATFORM-UPDATES.md)

This minor release reworks operator workflows in the console (Jobs, Deploy to Intune, Add application and page consistency), makes automatic uploads reach every deployment line the update policy covers, and stops two assignment warnings from being raised while Intune's app list still lags behind a change.

**No packaging script changed: installing this release causes no rebuild wave, no content refresh and no stored-format change.** One automatic behaviour changes: see [Automatic uploads to covered lines](#automatic-uploads-to-covered-lines).

## Why this release

- A review of every console page, tab and main dialog found operator steps that took too many clicks, dialogs that were narrow on wide screens, and inconsistent labels, colours and spacing.
- A deployment line that the update policy covered could stay at an old version with the item "Update has not been published … nothing in FLYTIMP explains why", although the current version had been built.
- After a new version received its assignments, "New … versions arrive without assignments" could appear for hours although the assignment copy and the retirement of the previous version had succeeded.

## Console

- **Jobs sidebar.** **Dismiss all** hides every finished job of the selected customer; the server refuses queued and running jobs. It acts immediately, without a confirmation, and also hides failed and interrupted jobs that need attention, which then leave the Home attention counts. Dismissed jobs stay in Job history under a **Dismissed jobs** chip and are restored one at a time from their details. The sidebar states when no job is running and shows recent jobs expanded.
- **Job history.** The duplicate status dropdown is removed, finished jobs without a start time show "Not recorded", and the timing column no longer wraps.
- **Deploy to Intune.** The dialog uses a wide two-column layout with a summary that stays visible, and the required future-update choice sits next to the assignment target. A paused or active ring rollout is shown as **Deployment blocked** with a link to Update rings as soon as the dialog opens, and **Deploy to Intune** stays disabled; the same server check refuses a submit. The review step lists what will happen first.
- **Add application.** The review is two columns with readable source labels and a "What happens next" list. **Save only** keeps the previous behaviour; **Save and build** saves and then starts the existing rebuild. The Catalogue button is **Add manually**, the inspect dialog puts the actions before the general cautions, and Applications rows show **Deploy to Intune** directly.
- **Pages.** The Overview upgrade notice is two sentences with the full text under "What changed". Retention rows keep one visible action with the rest under **More**. Each view has one primary button, neutral information no longer uses the warning colour, search fields are wider, empty states are filled, and reports and the customer portal show readable dates, counts and labels.
- **Look.** The dark sidebar gets the gradient of the light one, sizes and spacing in 20 stylesheets map to the shared tokens, Automation tabs use the shared selection colour, light-theme status chips reach a contrast of at least 4.5:1, and the sign-in page shows a static release track.

Display labels change text only. Stored values, filter values and CSS class names are unchanged. Console API additions: `finished` on job dismissal, `deploymentBlocker` in the deployment preview, and the error code `DEPLOYMENT_BLOCKED` on the existing 409 refusal. The automation API is unchanged. A failed deployment submit keeps its outcome-unknown handling; the one exception is a refusal the server marks `DEPLOYMENT_BLOCKED` before any flow is saved.

Known leftovers: hard-coded colours remain in two stylesheets, Update rings chips still show lowercase status values, the HTTPS page still refers to the setup wizard on the host, and the edit dialog of an existing application also offers **Save and build**.

**The review step says "Nothing reaches Intune until you deploy". That is not true for an application with automatic uploads:** after **Save and build**, the new build is uploaded at the next source check to every covered line that lacks the current version, as described in the next section, and assignments follow the policy.

## Automatic uploads to covered lines

An application can have two deployment lines in Intune: an installation app and an update-only app. At each source check, a line that the update policy covers and that lacks the current version receives it when a valid build of the current release exists.

Before this release that catch-up used only builds made by an automatic build job. When the current build came from an operator rebuild, nothing was uploaded, and the existing build also stopped a new automatic build, so the line stayed behind until the source published a new version. The catch-up now uses any valid build of the current release whose build job is not part of a guided or campaign workflow; those workflows upload their own builds.

All existing conditions still apply: the policy is enabled with automatic build and upload and is not paused, the line has no earlier or unresolved upload of the same package, and the installer-version and installation-context checks pass. A line the policy does not cover receives nothing.

**Behaviour change:** with automatic uploads on, an operator rebuild of the current release is uploaded at the next source check to any covered line that lacks it. An installation that currently shows "Update has not been published" for this reason uploads the version at its next source check after the update, and assignments follow the policy as for any automatic upload.

The item "Update has not been published" now names the lines that are behind and their versions.

Limit: a build left by an abandoned guided deployment still stops a new automatic build and is not uploaded by the catch-up.

## Assignment warnings and the Intune app list

Intune's app list reports assignments with a delay. The items "Version … is uploaded but not assigned" and "New … versions arrive without assignments" are computed from the stored app list. Both are now held back for an application while a successful assignment job or retirement for it finished later than 30 minutes before the list was read.

While status automation is on for the customer, it reads the app list once more when 30 minutes have passed since such a job, without waiting for its normal interval. If that list still shows the source without assignments, the item appears then. While status automation is off, the list is read again when Deployments is opened or the assignment status is refreshed, and both items stay held back for that application until then.

Limit: editing or removing an existing assignment on the Deployments page, and desired-configuration corrections, are not jobs and do not start the 30-minute window.

## Packaging and rebuild wave

All 28 build-key inputs listed in `buildKeySourceFiles` (`server/reuse.js`) are byte-identical to v0.48.0. Installing this release marks no build stale and causes no rebuild wave. An installation that updates from 0.47.0 or earlier still gets the rebuild wave described in the [0.48.0 notes](RELEASE-0.48.0.md).

## Stored data

No stored format changes and no migration runs. The detail text of the "Update has not been published" item names the lines that are behind; the item gains no new field.

## What was tested

- Clicking **Save and build** and submitting a deployment were not exercised in a browser; both are covered by tests only.
- Upload catch-up and held-back assignment warnings were tested only with fixtures.
- The 30-minute window is a chosen value; how long Intune's app list lags in a given tenant was not measured.
- No fresh-server upgrade or downgrade was performed.

## Upgrading

- No rebuild wave and no migration when updating from 0.48.0.
- Expect uploads at the next source check for covered lines that are behind while a valid current build exists. To hold them, pause the application's update policy before updating; resuming starts them at the next source check.
- An open Intune configuration operation still blocks a platform update, as in earlier releases.

## Downgrade note

No stored format changed, so the database of this release can be read by 0.48.0. A live downgrade was not performed.

## Open items

- No installed-server or live-tenant verification exists for this release.
- The device-side behaviour introduced in 0.48.0 is still not verified on an enrolled device.
