# FLYTIMP package customization

[Documentation home](README.md) · [Named profiles](NAMED-PROFILES.md) · [Readiness](READINESS.md)

Use the application editor to configure installation behavior, detection, requirements and optional PowerShell hooks. A build snapshots those choices and the effective customer defaults. Saving an edit affects future builds; it does not rewrite immutable packages or replace published Intune content.

## Defaults and profile overrides

Customer settings supply company identity, logos, log/cache paths, UI modes, compression and minimum Windows version. Named profiles can override permitted package defaults, and individual install/uninstall interaction controls can inherit the customer's setting. Signing remains the administrator's customer policy. Review the effective settings before building.

Use separate profiles when the same source needs different configurations or targeting. Standard version detection can satisfy both profiles on one device even when their settings differ. If configuration enforcement matters, review custom detection and disjoint targets. See [Named profiles](NAMED-PROFILES.md).

## Detection and update requirements

Generated detection uses supported installer identity and version evidence. A native MSI can use its upgrade family, while an EXE or wrapper may require a versioned application file or registered product. It accepts the intended version or newer to avoid treating a newer installation as absent. Missing/unreadable identity and version need recipe review.

Under **Detection and PowerShell scripts**, choose generated or custom detection. For an installed application, custom Intune detection must exit `0`, write to standard output and leave standard error empty. Return `1` for an absent application. Printing `False` and exiting `0` with an empty error stream counts as installed. A script that prints an installed version and also reports an error fails detection. A custom update requirement must exit `0` and write `True` only for a compatible existing older installation. The generated fallback checks supported absent/older/equal/newer cases. If no usable version probe or custom requirement exists, Update-only publication is blocked. [Microsoft’s Win32 detection rules](https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32#step-4-detection-rules)

For a normal version-based profile, compare the two generated scripts against the same pilot installation.

| Installation in the selected context and architecture | Does detection report success? | Is an Update-only assignment applicable? |
| --- | --- | --- |
| Absent | No | No |
| Older than the packaged version | No | Yes |
| Equal to or newer than the packaged version | Yes | No |
| Older current-user MSI plus another matching registration whose version cannot be read | No | No |
| Target version confirmed for the current user plus another matching registration whose version cannot be read | Yes | No |

If an older installation is skipped, inspect the package’s detection and requirement results with `-Explain`. Check the reported edition, installation context, architecture and version against the selected release. Test a clean device as well to confirm the update does not install a missing app. Recovery after a failed upgrade and MSP patch applicability have their own rules. [Update recovery](UPDATE-RESILIENCE.md) · [MSP patches](MSP-PATCHES.md)

Installation context determines registration scope. SYSTEM detection should identify a machine application; Current user checks that user's supported registration. Review hooks and explicit probes after cloning into another context. [Installation context](INSTALLATION-CONTEXT.md) and [Registered product detection](REGISTERED-PRODUCT-DETECTION.md) explain scope and reviewed exceptions.

## Lifecycle PowerShell

Optional pre/post hooks cover installation, uninstallation and repair. Install/uninstall override scripts replace generated installer commands; a repair override can supply repair behavior. Hooks run in the corresponding PSADT phase from `SupportFiles/FactoryScripts` and can use the PSADT session/functions.

The generator supplies `$FactoryTargetVersion`, `$FactoryArchitecture` and `$FactoryAppName`. Use `throw` to report a failure; `exit` can terminate the deployment host. Scripts execute on the endpoint under the selected installation context. Metadata upload and source inspection do not run the scripts on the packaging server.

**Check PowerShell syntax** parses without executing. Saves/builds validate authored and generated syntax. Syntax validity does not establish correct paths, privileges, exit behavior or vendor installation. Keep secrets out of hooks and configuration files that enter packages. With signing enabled, the worker signs/verifies custom hooks alongside the deployment and Intune scripts.

## Experience and installer controls

Use [PSADT branding](PSADT-BRANDING.md) for customer appearance and install/uninstall modes, [Running applications](RUNNING-APP-EXPERIENCE.md) for runtime conflict discovery, ownership-checked prompts and retry cadence, [Desktop shortcuts](DESKTOP-SHORTCUTS.md) for vendor switches/targeted cleanup and [Vendor updaters](VENDOR-UPDATERS.md) for documented policies. Current user restricts machine-policy and file-cleanup options.

[Installer controls](ASSIGNMENT-CONTROLS.md) cover return codes, restart behavior, run time, portal details and requirements. Native logs depend on the identified engine and remain on the device; see [Installer diagnostics](INSTALLER-LOGGING.md). Test installation while the application is running and under the chosen user/session conditions.

## Build reuse and delivering a correction

Reuse requires the complete effective configuration, source identity, runtime/generator fingerprint and verified artifact hashes. Missing/changed files force a rebuild. Profile labels do not alter package bytes. A same-byte reference keeps its own customer/profile history, and publication reuse still checks profile and purpose.

Material source, script, branding, signing, context or runtime changes invalidate the relevant reuse/evidence identity. Review the fresh package and record matching endpoint scenarios. To deliver it, create a reviewed new publication or choose **Update package in Intune** for an existing compatible app. An in-place update preserves the app ID, assignments and current dependencies; its content/context guards still apply. Server updates alone do not repair old published scripts.
