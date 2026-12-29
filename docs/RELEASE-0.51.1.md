# FLYTIMP 0.51.1

[Documentation home](README.md) · [Application sources](APPLICATION-SOURCES.md) · [FLYTIMP 0.51.0](RELEASE-0.51.0.md)

This patch addresses source inspection timeouts and signature failures for package bundles. The packaging scripts involved did not change in 0.51.0.

**No build-key input changed: installing this release causes no rebuild wave and no content refresh.** It adds no stored record kind and no setting.

## A source that does not answer

Inspecting the installers of an application reads the vendor source. When the source answered with a gateway timeout, the dialog said **Source inspection failed** and advised refreshing the catalogue or using a custom recipe, which does not help with an outage.

- When the source does not answer or limits requests, the dialog shows the installers of the last successful read, with the time of that read, the error and **Try again**.
- Without an earlier read, the dialog says **The source did not answer**, that this is usually temporary and that nothing was changed, and offers **Try again**.
- An earlier read is kept in memory only, until the catalogue is refreshed or the service restarts.
- A manifest read that fails with an outage or a request limit no longer advises refreshing the catalogue; that advice stays for a manifest that was not found.
- Scheduled update checks, builds and campaigns never use an earlier read.
- Failures that need a decision or a changed configuration are shown as before.

## Package bundles

A WinGet manifest can list a bundle (`.msixbundle`) as an MSIX installer. FLYTIMP supports standalone MSIX and APPX packages only. Earlier versions offered bundles and saved them under a single-package file name. Windows cannot read a bundle’s signature under that name.

- A download whose address ends in `.msixbundle` or `.appxbundle` is listed in the installer inspection as not packageable, with the reason, and is no longer proposed.
- A profile that is pinned to such an installer fails its source check with the reason and, when the source offers one, names the installer that can be packaged. Change the installer type in the application settings.
- A build from a release of a bundle that was stored earlier, and a manual source whose address names a bundle, are refused before the build starts, with the reason.
- Standalone MSIX and APPX packages are handled as before. No packaging script changed.

## An installer signature Windows cannot verify

Previously the build showed `Installer signature validation failed: UnknownError` and nothing else. Windows reports this status when it cannot complete the check, for example because it cannot build the certificate chain, and gives the reason in a separate message that FLYTIMP discarded.

- The failure now adds the reason Windows reported and the state of the certificate chain, for example `PartialChain` or `UntrustedRoot`. Where Windows names the file, only its name is kept, not its folder.
- During a build, a signature with this status is read twice more, five seconds apart, before the build fails. Windows fetches missing issuer certificates over the network, so a later read can succeed.
- Nothing about trust changed. A signature that is not valid still fails the build, and the publisher identity is checked as before.
- The change is in the runner wrapper `powershell/Invoke-Factory.ps1`, which is not a build-key input.

## Sign-in page

The sign-in page now shows the FLYTIMP artwork in place of the example release card.

## Limits

- Why the vendor source answered with a gateway timeout was not established.
- No case was observed in which reading a signature again changed the result.
- The handling of bundles was tested with simulated sources, not with a build on a server.
- The new dialog was not observed in a browser.
- The fallback to an earlier read was tested with a simulated source.

## Upgrading

No rebuild wave when updating from 0.48.0 or later. No operator action is needed. A build that fails on an unverifiable signature takes about ten seconds longer before it reports the failure.

## Open items

- Package bundles are still not packaged. A profile that needs one has to use another installer of the same source.
- **Dismiss all** still lacks a confirmation. Update health issues that no report can confirm do not yet expire.
- The open items of [0.51.0](RELEASE-0.51.0.md#open-items) still apply.
