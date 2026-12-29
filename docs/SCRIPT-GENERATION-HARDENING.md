# FLYTIMP · Script generation and runtime trust

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

## Evergreen definitions

Evergreen application definitions follow the latest upstream [EvergreenApps](https://github.com/EUCPilots/evergreen-apps/releases) release. `Initialize-Runtime.ps1` and the daily catalogue sync run `Update-Evergreen` from the pinned Evergreen module (`2608.2847.0` in `powershell/runtime-lock.json`). FLYTIMP runs it on a copy of the installed definitions. `Update-Evergreen` downloads the latest release and checks the archive and every extracted file against the release's hash list; the copy then replaces the installed definitions only when every file matches that list. `Update-Evergreen` deletes the old definitions before it moves the new ones in, so running it on the installed folder could leave none after a failed move. A failed update keeps the installed definitions. Initialization fails only when no installed definitions match their hash list and no update succeeds. Discovery runs the installed definitions without further checks.

Definitions run on the packaging host. The hash list comes from the same upstream release, so a compromised release could execute code on that host.

## Exact signer identities and migration

Certificate subjects are parsed with `X500DistinguishedName`. CN and O constraints compare complete attribute values, case-insensitively. OU/L text and larger names containing the publisher do not satisfy them. Unknown wildcard expressions fail closed. Known legacy `*Publisher*` rules narrow to **both** CN=Publisher and O=Publisher; the known `CN=..., O=...,*` forms narrow to those exact attributes. They no longer perform subject substring matching.

For a stopped installation, back up its database, then preview the explicit migration:

```powershell
node tools/migrate-signer-trust.mjs --data-dir '<installation root>\data'
# Review every proposed change and every manual-review entry first.
node tools/migrate-signer-trust.mjs --data-dir '<installation root>\data' --apply
```

The command requires an existing database, updates recipes and shared-library recipes transactionally, preserves other fields, increments library revisions, and audits changes. Exit code 2 identifies rules requiring manual review. `--apply` applies the reported safe conversions while leaving those review entries untouched. Compatibility interpretation of known legacy rules is also narrowed at build time; the command persists the explicit CN/O form.

New draft identities use exact CN/O strings. Review those against the actual publisher certificate: catalogue publisher text is only a proposed identity. Successful builds record `signerIdentity.commonName`, `organization` and `issuer` in their manifest; the readiness dialog displays them. Enter the reviewed CN/O and optional `signerIssuer` in application settings to pin future builds. A changed pinned issuer then refuses the build. Issuer pinning is deliberately operator-selected; the first automated build does not silently establish a trusted issuer. Without that optional pin, a different valid issuer for the same exact CN/O remains accepted.

An unrestricted `*` is permitted only with signature verification disabled and a valid independent SHA256 anchor; invalid signatures remain rejected. The UI explains that checksum trust mode. Licensed custom-source inspection also checks the exact identity and configured issuer.

## Network boundary

`Test-FactoryPublicAddress` operates on parsed address bytes. It rejects private, loopback, link-local, unspecified, documentation, shared-address (100.64/10), benchmarking (198.18/15), multicast (224/4), reserved (240/4), IPv4-mapped IPv6, IPv6 outside 2000::/3, and the specified IPv6 documentation/transition/special-use ranges. All DNS answers are checked before each connection attempt, including redirects and retries. Exact approved HTTPS hosts remain mandatory at every hop.

**Residual risk:** Windows PowerShell 5.1 uses .NET Framework `HttpWebRequest`. This implementation cannot bind its destination to the address previously checked while reliably preserving the hostname for TLS SNI and certificate validation. `BindIPEndPointDelegate` chooses a local/source endpoint, not the destination; changing the URI to an IP changes TLS behavior. No certificate bypass or custom TLS stack was added. DNS can therefore change between validation and connection. The approved-host list is the primary application control; outbound network policy is needed to block internal destinations even if an approved hostname is compromised. This limitation is also documented beside `Send-FactoryDownloadRequest`.

## Generated-code insertion inventory

Helper names, property names, marker names, phase filenames and fixed command fragments below come from literal allowlists in the repository, never metadata. Repository function bodies are copied as trusted generator code. Authored custom scripts are intentionally executable, syntax-checked operator input.

| File / function | Values inserted | Mechanism |
| --- | --- | --- |
| Factory.Core / Quote-PS | Every scalar string routed through it | PowerShell's `EscapeSingleQuotedStringContent`, including ASCII and all four Unicode single quotes |
| Factory.Core / ConvertTo-FactoryJsonExpression | All structured payloads below | UTF-8 JSON, depth 32, Base64; only the Base64 alphabet enters the literal |
| Factory.Core / Import-FactoryModule | Intune module adaptation | Fixed known source/replacement snippets and a checked replacement boundary; no metadata inserted |
| Factory.Core / Get-FactorySystemProfileMsiCleanup | MSI product/upgrade GUIDs | Quote-PS scalar arguments; fixed generated COM/cleanup code |
| Factory.Core / Get-FactoryUninstallCommand | Installer filename, registry key, executable path and arguments | Quote-PS; fixed shared parser body for registry removal |
| Factory.Core / New-FactoryBuild commands | MSI/MSP/EXE filenames, installer arguments, MSI product code | Quote-PS |
| Factory.Core / New-FactoryBuild arrays | MSI transform/patch paths, MSP uninstall product list | Base64 JSON arrays; runtime Join-Path or foreach |
| Factory.Core / New-FactoryBuild template | AppVendor, AppName, AppVersion, AppArch | Quote-PS with MatchEvaluator, preventing regex replacement expansion |
| Factory.Core / New-FactoryBuild template | Success/reboot exit-code arrays | Each member cast to int; fixed property allowlist |
| Factory.Core / New-FactoryBuild config | CompanyName, log/cache/MSI log paths | Quote-PS; PSD1 remains importable as a restricted data file |
| Factory.Core / New-FactoryBuild config | LogMaxHistory, LogMaxSize, CompressLogs | Schema-validated integers/boolean; fixed PSD1 property names |
| Factory.Core / build command strings | Install deployment mode and uninstall mode | Settings schema enum; Get-FactoryUninstallDeployMode validates its enum; process arguments, not interpolated PowerShell source |
| Detection / Get-FactoryVersionQuery | Identities and registered-product metadata | Base64 JSON arrays |
| Detection / Get-FactoryVersionQuery | MSI GUIDs, architecture arguments, registry/file paths | Quote-PS; fixed branch fragments. Explain's architecture label is the recipe schema enum |
| Detection / New-FactoryVersionRules | Target version | Parsed numeric version then Quote-PS; query consists of the audited generator fragments |
| Architecture / Get-FactoryInstalledArchitectureExpression | Requested architecture | Quote-PS or fixed operating-system-bitness branch for reviewed dual-architecture products |
| AutomaticUninstall / New-FactoryAutomaticUninstall | Identities, registered products | Base64 JSON; fixed helper-function allowlist |
| AutomaticUninstall / New-FactoryAutomaticUninstall | Installer type, extra arguments, architecture | Quote-PS / audited architecture expression |
| Patch / Get-FactoryPatchQuery | Patch targets | Base64 JSON with productCode, targetVersion, comparison, filter, validate |
| Patch / Get-FactoryPatchQuery | Resulting version, architecture | Numeric version validation and Quote-PS; fixed helper bodies |
| Msix / Get-FactoryMsixQuery, Get-FactoryMsixCommands | Individual identity names, publisher, publisher-ID/architecture regex, version, filename | Quote-PS scalar arguments; identity object is not inserted as a code literal |
| DesktopShortcuts / Set-FactoryDesktopShortcutHooks | Executable targets | Base64 JSON; fixed hook paths and phase names |
| InstallerControls / Set-FactoryUpdaterControl | Registry actions including key, name, kind, value | Base64 JSON array; runtime int64 or string conversion, no evaluation |
| InstallerLogging / Set-FactoryInstallerLogging | Engine and action | Quote-PS; remainder is an already generated command whose scalars were escaped |
| RunningAppPolicy / Set-FactoryRunningAppPolicy | Process names, descriptions, behavior, return codes | Base64 JSON; fixed parameter and hook fragments |
| CustomSources / Copy-FactoryCustomSource | Uploaded script entry-point paths | Quote-PS; verified uploaded script content remains authored code |
| Customization / Get-FactoryScriptContext | App name, architecture, target version | Quote-PS |
| Customization / Set-FactoryCustomization | Hook filenames / contents | Filenames from fixed phase map; separate authored script files after AST syntax checking |
| Customization / New-FactoryDetectionRules | Custom detection/requirement scripts | Authored code in fixed scriptblock wrappers; scalar context uses Quote-PS |
| Branding / Set-FactoryPsadtBranding | Asset paths, dialog style, language | Quote-PS; asset filenames fixed; dialog style also enum-checked |
| Branding / Set-FactoryPsadtBranding | Accent color, exit codes | Six hex digits validated before ARGB numeric literal; fixed integer exit codes |

Other files under `powershell/` execute fixed scriptblocks, copy files, serialize JSON records, or pass arguments to executables; they do not interpolate metadata into generated PowerShell code. Searches covered Quote-PS, here-strings, concatenated literals, replacements, ScriptBlock.Create, file writers and JSON serializers. Single-quoted Base64 content is constrained by its encoding; the remaining hand-built quoted paths use fixed phase/asset names. JSON records and X500 DN strings are data, not PowerShell source.

## Limits

An executable without version information cannot establish the installed version. Checking generated scripts and arguments does not verify installation on an Intune-managed device.
