# FLYTIMP 0.46.3

[Documentation home](README.md) · [Application sources](APPLICATION-SOURCES.md#refresh-and-source-recovery) · [Platform updates](PLATFORM-UPDATES.md)

This patch release checks installer versions before publishing and blocks future assignments of builds with a confirmed version mismatch. It also checks retained installers from older builds in the background. It causes **no package rebuild wave**, content refresh or assignment change on upgrade.

## Why this release

An upstream catalogue can list an application at version X while supplying an installer for version Y. FLYTIMP could build and publish a package labelled X that installed Y, without this comparison between the source declaration and the downloaded installer. The post-install version check still expected X, so installing Y could leave devices reporting failure and facing repeated installation attempts and prompts.

## Installer version checks

After a build, FLYTIMP reads the version stamp of an executable installer, the product version of an MSI, or the identity version of an MSIX/APPX package. It also reads a dotted version with at least three numbers in the download file name. Windows installer reading uses a helper script run by the server; the helper reads metadata without running the installer.

FLYTIMP blocks publishing only when **two independent sources** agree with each other and contradict the declared version: the installer's embedded metadata and the download file-name version. Multiple embedded fields count as one source. When embedded evidence is readable, a single contradicting source or conflicting observations only show a warning in build details.

Version comparison accepts compatible numeric prefixes and trailing zero components, ignores placeholder metadata and lets a compatible observation take precedence. This protects stub and bootstrapper cases where one version describes the wrapper rather than the application. It is not an unconditional exemption for all stubs or bootstrappers. Unreadable or uninterpretable evidence does not block publishing: the check fails open.

A blocked build fails with this explanation, using the recorded versions and file name:

> The source lists version X, but its installer reports Y (file name [installer file name]). FLYTIMP did not publish it. This clears when the source lists a matching installer.

The newest build matching the current application profile and source release raises one immediate source issue on Home and Applications. The newest current build that passes the gate clears that issue and recovers its earlier mismatch jobs. A warning or unavailable evidence also counts as passing; a successful source metadata check alone cannot clear the issue. An older mismatched build remains blocked after recovery.

The block applies to automatic uploads, manual publishing and retries, rollouts and ring promotion, content refresh, assignments from Applications and Deployments, and inheritance and hand-over destinations. A clean successor can still inherit reviewed assignments from a mismatched published source. FLYTIMP retains the reviewed source and its existing assignments.

Successful source checks keep succeeding even while the installer issue remains. FLYTIMP does not rebuild unchanged source content in a loop, including after retention removes a known mismatched build's artifacts. A corrected source URL or hash can permit a new build and recovery.

## Existing builds

A bounded background check processes at most one build without recorded evidence per worker cycle, preserving each customer's boundaries. It can inspect an old installer only while that file remains stored. Missing media records an unavailable result and does not block publishing; completed checks survive a server restart.

A confirmed mismatch blocks that build from future publishing and assignment. Only the newest build matching the current profile and release can raise the source issue. An older superseded build retains its mismatch without raising an issue about the current source. The background check itself does not change Intune, assignments or already-published apps. Unexpected inspection errors fail open and let normal work continue.

## Limits

The gate cannot repair a package that an administrator already published and devices already installed. Pause or remove the affected deployment to prevent further attempts while the source is wrong. Correcting the source and publishing the corrected package lets devices install the expected version; a successful local build alone does not replace an already-published app.

The check does not cover installers without readable version evidence and a usable version in the download file name. Embedded evidence alone only warns. Checking an old build needs its retained installer file; unavailable evidence cannot prove that old content is correct.

## Packaging

None of the 28 build-key source files changed relative to v0.46.2: SHA-256 and direct byte comparisons confirm that all 28 are identical. The new metadata reader runs on the server and is outside those inputs. No endpoint script or generated package content changed. Existing packages stay current; upgrading causes no package rebuild wave, content refresh or assignment change.

## What was tested

No endpoint script or package content changed. Fresh-server upgrades and downgrades remain unverified.

## Upgrading

Upgrading from 0.46.2 is migration-free. Build records gain optional installer-version evidence and, where needed to select the installer, an optional installer path. Source issues may record the build that raised them. Older versions ignore those fields. On 0.46.2, the next successful source check clears the issue. The server checks retained old installers without a manual repair step. No package rebuild, content refresh or assignment change is required for the upgrade.

## Downgrade note

Downgrade to 0.46.2 is possible without a data migration. The older version ignores the new evidence and publishes without this version check. Build-key inputs remain unchanged, so downgrade causes no rebuild wave. A live downgrade was not performed for this release.
