# FLYTIMP · Registered product detection

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Automatic detection normally matches the registered product identity, verifies the
executable architecture and product name, then compares its binary version with the
release version. Some vendors use different names and version numbering in their
executable resources. CPU-Z registers version 2.11 while its executable reports 2.1.1.0;
HWMonitor registers 1.60 while its executable reports 1.6.0.0.

`catalog/registered-products.json` records reviewed exceptions. They require an exact
normalized registered name, publisher and registry key, plus an exact executable filename,
binary product name and binary company name. The executable must exist under the registered
install location and match the selected application architecture. Only then can the
registered DisplayVersion supply the version comparison. Missing files, other editions,
unrelated publishers, missing/invalid versions and incompatible architectures do not qualify.

The catalogue contains metadata, not executable paths or commands. Explicit file probes
and custom detection scripts take precedence. Unlisted applications use generic binary identity and
version checks. Generated automatic removal code carries the same identity checks.

For HWMonitor, the vendor documents that the setup installs both 32-bit and 64-bit versions
as appropriate for the operating system. The WinGet correction is restricted to the exact
package ID, product code, installer engine, source architecture and vendor setup URL shape.
Source architecture remains recorded separately from supported payload architectures.
New profiles prefer x64. An existing x86 profile uses the native x64 payload on x64 Windows
after fresh discovery and rebuilding; normal profiles still reject a contradictory native binary.
ARM64 is not added to the supported targets.

Explicit file probes use the same installed-payload architecture as registration probes.
In a machine profile, `%ProgramFiles%` follows that architecture regardless of the
PowerShell host's bitness or how the variable name is capitalized. An explicit
`%ProgramFiles(x86)%` or `%ProgramW6432%` keeps its named location.

For per-user MSI updates, a verified current or newer installation satisfies detection
even if a second registration in the same family has an unreadable cached MSI.
When only an older installation can be verified and another candidate is unreadable,
the update-only requirement returns False. The detection diagnostic identifies the read error.

## Architecture-neutral managed executables

After an exact registration identity match, an IL-only managed PE32 executable without
32-bit-required or 32-bit-preferred flags can satisfy either x86 or x64. Registration
view and the install folder constrain this compatibility: a 32-bit view or
32-bit Program Files root permits x86 only; conflicting view/root evidence requires an
explicit detection probe. The executable must be inside any declared install folder. Leading/trailing whitespace
and one pair of surrounding quotes are removed first, and forward slashes are normalized
to backslashes; an invalid or non-local absolute
path requires an explicit probe. If InstallLocation is empty, the executable directory
supplies the Program Files evidence instead.
Native executables still require the requested architecture. ARM64 still requires native
ARM64, ARM64EC or ARM64X evidence. No product-specific exception is needed for AnyCPU.

Except for the last row, this table describes 64-bit Windows.

| Neutral executable evidence | x86 recipe | x64 recipe |
| --- | --- | --- |
| Single registration, 64-bit view and native Program Files on 64-bit Windows | Match | Match |
| 32-bit view with 32-bit or custom install folder | Match | Mismatch |
| Shared user view, 32-bit Program Files | Match | Mismatch |
| Single shared user registration, native or custom install folder | Match | Match |
| Conflicting view/root evidence, or no usable view/root evidence | Explicit probe | Explicit probe |
| Distinct 32-bit peer plus consistent 64-bit evidence | Mismatch | Match |
| Same-view duplicate keys, same executable, consistent 64-bit evidence | Match | Match |
| Same-view peers with different executables and no opposite Program Files roots | Explicit probe | Explicit probe |
| 32-bit Windows, no contradictory 64-bit view | Match | Mismatch |

A 64-bit registry view on 32-bit Windows is contradictory. On 32-bit Windows the single
Program Files root supplies 32-bit evidence. Comparisons use complete directory boundaries,
including custom Program Files locations, independently of the PowerShell process bitness.
Peer identity requires the same registry key, or both the same publisher and normalized
product name. Within the same scope, peers supply architecture evidence only across the
32-bit/64-bit registry views or opposite Program Files roots. Same-view keys resolving to
the same full executable path (case-insensitive) describe one installation and are ignored.
Same-view peers with different executables and no opposite root fail closed with
`competing registrations do not establish a distinct application architecture`. A peer
does not need an executable: an opposite registry view or Program Files root is sufficient,
provided its view and folder do not conflict. Its InstallLocation supplies the folder when
present; otherwise a parseable executable supplies it. With neither, the view alone may
distinguish the builds. A peer's cached executable icon may be outside its declared folder;
containment is required for the executable being verified, not for a peer's icon. Same-file
comparisons apply only when both files are known. Invalid
locations, conflicting evidence, or peers with neither an opposite view nor an opposite
root fail closed. This also lets a matching MSI peer establish its own version without
being rejected for an absent DisplayIcon. SYSTEM-profile-only copies cannot supply
peer evidence. User peer evidence is restricted to the executing user; automatic removal
retains full inventory evidence even when verifying a single candidate.

An iconless registration never supplies an application version. In an x64 query,
consistent 32-bit registration evidence can exclude that entry before executable
verification; it cannot invalidate a separately verified x64 installation. If that
registration could satisfy the requested architecture, detection still requires a
verifiable executable or MSI identity and otherwise requests an explicit probe.

CLR `32BITREQUIRED` and `32BITPREFERRED` both provide x86 evidence for executable detection.
Microsoft documents that the preferred flag starts an EXE as a 32-bit process even on a
64-bit platform; loading that assembly into another process is a different operation.
See [CorFlags](https://learn.microsoft.com/en-us/dotnet/framework/tools/corflags-exe-corflags-conversion-tool).
The PE header is read without loading or executing the assembly.

`-Explain` reports the registry view, install-root classification, OS bitness, competing
registration flag (whether a peer established another architecture), the source of the
install-root evidence, effective architecture and expected architecture, or a precise reason
for ambiguity. The `registrationOnly` flag identifies an exclusion based on registration
evidence without an executable. Identity and version checks still apply after architecture resolution.
Registration, bundle and neutral-executable diagnostics are guarded when automatic removal runs
under PowerShell strict mode without an Explain parameter. Detection and update-only
requirements share this query: older matches are eligible for update, while equal/newer
matches report `Installed` and block an update. Reviewed
`installer.applicationArchitectures` continues to select the native payload before this
check; it does not allow an arbitrary native mismatch.

These helper changes invalidate existing package build keys and generated automatic
scripts. Rebuild and review the approve-first content refresh for existing Install and
Update publications before validating on a one-device test group. Detection, requirement
and embedded automatic-removal helper content can change; custom rules and MSIX identity
rules retain their own behavior. Package IDs and assignments are not changed by detection.

## Updating existing deployments

1. Install the release containing the correction on the packaging server.
2. Run **Check for updates** to refresh source metadata, then rebuild the affected package.
3. Publish the rebuilt package with **Update package in Intune**, selecting the existing
   Install or Update publication. Repeat for the other purpose when both exist. The app
   IDs and assignments are retained; the generated detection and requirement scripts change.
4. To repair an already-corrupted description, open the application editor's **Company
   Portal details and device requirements**, check the stored description and select
   **Also update the existing Intune apps** before saving. Review the saved device
   requirements too, because that action applies both details and requirements.
5. Verify the new rules and description in Intune, then verify applicability and successful
   installation on pilot devices. Local script evaluation does not prove installation.

References: [CPU-Z](https://www.cpuid.com/softwares/cpu-z.html) and
[HWMonitor](https://www.cpuid.com/softwares/hwmonitor.html).
