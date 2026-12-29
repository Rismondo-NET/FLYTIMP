# FLYTIMP · Windows Installer patches (MSP)

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

A patch (`.msp`) updates a Windows Installer product that is already installed. FLYTIMP handles patches in two ways:

- **A patch package.** The patch becomes its own Intune app that updates devices which already have the product. It comes from an Evergreen patch feed, a manual MSP download, or an MSP uploaded as the main file of a custom source.
- **Patches applied with an MSI.** A custom source can include patches next to its MSI and transforms. They are applied during the installation, as vendor administrative packages often expect.

## Patch packages

Choose a variant marked **(update patch)** in the catalogue, choose **MSP update patch** as the manual installer type, or upload an `.msp` as a custom source's primary file.

- **Publishing.** A patch cannot install an application, so it is always published as an update-only app. Upload dialogs, guided deployments and automatic updates only offer or create update-only apps for it. Installing the product itself belongs to its own package, for example the vendor's installer or administrative package as a custom source.
- **Installation.** The package applies the patch with PSADT's `Start-ADTMspProcess`, which only runs when one of the patch's target products is installed. Removal removes the target products.
- **Detection.** Uses the patch's own applicability data, which Windows Installer extracts from the file:
  - the product codes the patch updates;
  - the product versions it accepts;
  - the version it produces.

  A device counts as updated when the resulting product is installed per machine, in the application's architecture, at the patched version or newer. If the patch changes the MSI product code, detection checks that replacement code. A current replacement satisfies detection even if the old registration is damaged. An unreadable version on an installed replacement keeps the old product from being offered that patch. Advertised products are skipped.
- **Update requirement.** A device is offered the patch only when a target product is installed at a version the patch accepts. FLYTIMP also passes the patch's applicability XML to Windows Installer on the device. Windows must accept the patch in the installed product's patch sequence. A refused, obsolete or superseded patch does not qualify. [Windows Installer patch sequencing](https://learn.microsoft.com/en-us/windows/win32/api/msi/nf-msi-msideterminepatchsequencew). Many vendors, Adobe among them, publish incremental patches that accept exactly one earlier version. The build says so, for example *This patch only updates version 24.005.20399*. Devices on another version are not offered that patch.
- **Version.** The patched version must match the discovered or declared release version. A patch that leaves the product version unchanged cannot be detected by version; such a profile needs custom detection and a custom update requirement script. For a standalone custom-source upload, every target must declare a resulting product version so the upload can verify the declared release. A declared version may match the original version. Windows Installer must still accept the patch before the custom requirement runs.
- **Icon and signer.** A patch has no icon of its own, so choose a PNG URL or upload a PNG. Patches are Authenticode-signed like installers and are checked against the profile's signer pattern.

Evergreen's *Adobe Acrobat DC updates* feed publishes only patches. Its catalogue entry starts with Adobe's signer, read from a valid Acrobat DC patch signature.

## Patches with an MSI

In **Catalogue → Custom sources**, list the patch files under **MSI patches**, one relative path per line, in the order they are applied. Only `.msp` files uploaded in the same version are accepted, and only with an MSI primary installer.

When the upload is verified, each patch must update the MSI's product. The version of the source is the version the patches produce, and the declared version must match it. The installation command passes the patches with the transforms, `Start-ADTMsiProcess -Transforms … -Patches …`, and detection expects the patched version.

If an attached patch changes the MSI product code, attach it on its own. Update-only assignments recognize the original MSI as an eligible predecessor when its installed version is older. Detection and uninstall use the resulting product code. The upload must identify one resulting product and version for that MSI. [Windows Installer major upgrades](https://learn.microsoft.com/en-us/windows/win32/msi/major-upgrades)

## Pilot deployment

The checks read each device’s Windows Installer product data. Confirm the update on a pilot device before assigning it widely.
