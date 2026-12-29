# FLYTIMP · Windows ARM64 validation

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

ARM64 is an application variant, not an inference from a shared application name, version, registry key or Program Files directory. Source selection, package creation, installed detection and disposable-guest validation each supply different evidence.

## Creating a profile

All users (SYSTEM) remains the default. Current user ARM64 packaging needs destination enablement, a compatible installer and native standard-user endpoint evidence. The disposable VM runner still tests SYSTEM packages; see [Installation context](INSTALLATION-CONTEXT.md).

Choose **arm64** when inspecting an Evergreen or WinGet source. Missing, neutral and x64 provider variants cannot silently substitute for an ARM64 variant. Architecture aliases such as aarch64 normalize to arm64. A starter profile's x64 architecture and architecture-specific Platform filter cannot overwrite the selected ARM64 variant.

The build reads the downloaded executable's PE machine or the MSI Template Summary platform without executing it. For native ARM64 installers, leave **Installer process architecture** on Automatic. Some vendor ARM64 installers use an x86/x64 bootstrapper: explicitly declare that bootstrapper architecture and configure a detection folder and executable filename for the installed ARM64 application. The declaration must match the installer bytes. An ARM64 MSI wrapper also requires an installed executable probe. These packages remain dependent on endpoint evidence of the installed application.

Automatic is backward compatible for existing x86/x64 bootstrapper profiles: it records the observed installer architecture and does not reject an x86 installer solely because the application targets x64. This observation does not certify a native installed payload. An explicit declaration, when supplied, always enforces the byte match. Managed AnyCPU executables are recorded as neutral; they do not establish native ARM64 identity.

Custom and licensed source binaries use the same read-only metadata checks. Script-only sources use neutral installer evidence and retain the recipe's target architecture; a script-only package does not establish a native binary installation.

Cloning a profile preserves its application architecture, bootstrapper declaration, source filters and installed executable probe. Changing or clearing the declaration affects package reuse without changing the application's identity; the original profile retains its own declaration. Switching the application architecture creates a different application identity.

## Detection and update rules

For executable detection, the generated script reads the installed PE machine before its version. ARM64 accepts ARM64, ARM64EC and ARM64X images, and rejects x64, x86, unknown and AnyCPU images as native evidence. Existing x86/x64 detection also accepts managed AnyCPU files.

Native MSI detection examines the cached product MSI's platform before comparing each related product version. ARM64 registry version alone is insufficient; configure an executable probe or a non-wrapper MSI UpgradeCode. When an executable probe is present, a shared registry version cannot bypass that architecture check. x86 registry-only rules explicitly use Registry32, preserving x86 application support on x64 Windows. x64 registry-only identity is rejected as ambiguous when evaluated on Windows ARM64.

The existing version policy applies within the matching architecture: missing installation is not update eligible; an older installation is eligible; equal/newer is detected and blocks an update. A wrong-architecture application is neither detected nor eligible for an ARM64 update. Cross-architecture migration requires a separate deliberate deployment; it is not inferred from a name match. Custom ARM64 detection and requirement scripts receive the same architecture guard before their custom logic.

Software discovery and Intune inventory treat names as claims, not installed-byte verification. Unknown or conflicting architecture cannot automatically match/link an ARM64 profile or suppress its publication as a same-version duplicate. Locally built publications can use their stored recipe architecture. None of these inventory matches qualify endpoint testing.

## Package and endpoint evidence

New builds contain `architectureEvidence`:

- Application architecture, observed installer architecture/kind and actual installer SHA256.
- Explicit declaration or observe policy, supported target architectures, and installed executable probe location.
- `applicationEvidence`: `installer-native`, `endpoint-probe-required`, or `script-target-only`.
- `endpointTested: false`. Packaging does not change this to true.

The build also captures `sourceManifest`, containing every packaged relative file path, SHA256 and byte length, including the PSADT launcher, modules, configuration and payload. Reparse points are rejected. A second complete scan after content preparation rejects additions, removals and mutations. Disposable-guest validation binds that source manifest and architecture evidence into the exact build identity; it must verify transferred bytes before running the package.

The pinned IntuneWin32App 1.5.0 implementation supports ARM64: its actual requirement/body functions emit `allowedArchitectures: arm64` and `applicableArchitectures: none`. x86 recipes continue to emit x64,x86 targeting. No upstream module patch or undocumented replacement provider is needed.

## Limits

Packaging does not require running the uploaded installer or script on the host.

Representative vendor candidates are 7-Zip ARM64 EXE, Visual Studio Code ARM64 System installer, and Firefox ARM64. Inspect current vendor metadata before saving, because supported installer types and bootstrapper architecture differ. In particular, do not fall back from an unavailable ARM64 MSI to a same-version x64 MSI. These candidates require real build/guest evidence before an endpoint-tested status.

Local tests and simulated package builds do not establish clean install, upgrade, interactive execution, native process compatibility or uninstall on ARM64 hardware. Those scenarios remain dependent on an actual Windows ARM64 guest and structured, exact-build runtime evidence from the disposable VM validation feature.

## References

- [Microsoft Windows on Arm application emulation](https://learn.microsoft.com/en-us/windows/arm/apps-on-arm-x86-emulation)
- [Microsoft Windows on Arm FAQ](https://learn.microsoft.com/en-us/windows/arm/faq)
- [Microsoft PE format](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format)
- [Windows Installer Template Summary](https://learn.microsoft.com/en-us/windows/win32/msi/template-summary)
- [Microsoft Graph win32LobApp](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-win32lobapp?view=graph-rest-1.0)
- [PSADT requirements](https://psappdeploytoolkit.com/docs/4.1.x/getting-started/requirements)
- [7-Zip downloads](https://7-zip.org/download.html), [Visual Studio Code FAQ](https://code.visualstudio.com/docs/supporting/faq)
- [Patch My PC ARM support](https://docs.patchmypc.com/patch-my-pc-cloud/arm-support)
