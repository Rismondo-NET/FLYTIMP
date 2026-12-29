# FLYTIMP 0.36.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

FLYTIMP now packages Windows Installer patches (MSP). A vendor patch feed or an uploaded patch becomes an update-only app for devices that already have the product, and a custom source can apply patches together with its MSI. Packages can also turn an application's own updater off, so rollout rings decide when devices get a new version.

## Patch packages

A patch updates a product that is already installed; it cannot install the product. A package built from one is therefore always published as an update-only app. Patches can come from three places:

- **Evergreen patch variants**, marked **(update patch)** in the catalogue. Evergreen's *Adobe Acrobat DC updates* feed publishes only patches; previously its variants could not be chosen.
- **Manual downloads**, with the new installer type **MSP update patch**.
- **Custom sources** whose primary file is an `.msp`.

The package applies the patch with PSADT's `Start-ADTMspProcess`, which only runs when one of the patch's target products is installed.

Detection and the update requirement come from the patch's own applicability data, which Windows Installer extracts from the file:

- the product codes it updates;
- the versions it accepts;
- the version it produces.

A device counts as updated when a target product is installed per machine, in the application's architecture, at the patched version or newer. A device is offered the patch only when a target product is installed at a version the patch accepts.

Adobe's incremental patches accept exactly one earlier version. The build and its job now say so, for example *This patch only updates version 24.005.20399. Devices with another version are not offered it.* A patch that leaves the product version unchanged cannot be detected by version and needs custom detection and a custom update requirement.

A patch has no icon of its own, so its profile needs a PNG URL or upload. Patches are signature-checked like installers. The *Adobe Acrobat DC updates* catalogue entry starts with Adobe's signer, read from a valid Acrobat DC patch signature.

Publishing a patch as an installation app is refused. The publish dialog, guided deployments and automatic updates only offer update-only apps for it.

## Patches with an MSI

**Custom and licensed applications** has a new **MSI patches** list next to the transforms. Each patch must update the uploaded MSI's product. The patches are applied in the same installation (`Start-ADTMsiProcess -Transforms … -Patches …`), and the declared version is the version they produce, as with vendor administrative packages that include an update.

Existing custom source versions, profiles and packages keep their fingerprints and discovery keys; only patch profiles and versions with patches carry the new fields.

## Vendor automatic updates

**Vendor automatic updates**, in the application form's Installation step, previously supported only Firefox. It now uses a catalogue of maintained policies, each limited to the setting its vendor documents:

- **Registry policies:** Firefox, Thunderbird, Chrome, Visual Studio Code, and Adobe Acrobat and Reader. Acrobat patch packages carry the updater lock too.
- **Installer settings:** Notepad++ (`/noUpdater`, EXE installer) and Zoom (`zConfig="AU2_EnableAutoUpdate=0"`, MSI installer).

A profile finds its policy from its Evergreen name or WinGet ID, including locale packages. For manual downloads, GitHub releases and custom sources, the policy can be chosen in the form. For other applications, a profile can carry its own settings: machine policy values under `HKLM\SOFTWARE\Policies`, or installer arguments.

The build applies a policy completely or stops with the reason. It stops for a release older than the policy supports, a setting for another installer type, or an installer property the profile already sets. The build job names the setting it applied. Microsoft Edge is not included, because Microsoft documents its update policies for domain-joined devices only. See [Vendor automatic updates](VENDOR-UPDATERS.md).

## Updating

Patches and updater settings remain unverified on managed devices. Confirm them on a pilot device first.

The packaging scripts changed, so existing builds report that the build implementation changed, as after earlier releases.

Install through **Settings → Platform updates**.
