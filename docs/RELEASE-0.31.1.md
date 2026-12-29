# FLYTIMP 0.31.1

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Fresh installation of 0.31.0 could stop at `npm ci` with an HTTP 404 for `forwarded-0.4.0.tgz`. The lockfile incorrectly named version 0.4.0, while its checksum and the installed dependency tree belonged to the published version 0.2.0. Existing-server tests used that installed tree and did not detect the download failure.

This patch restores the correct version and URL, and the matching dependency declaration in `proxy-addr`. Release packaging now checks that installed package versions and dependency declarations agree with the lockfile before producing an archive.

Application dependency versions are unchanged from 0.31.0.

## Recovering a failed fresh installation

Download `FLYTIMP-0.31.1.zip` from this release, unblock it, and extract it over the failed fresh installation with `Expand-Archive -Force`. Rerun `powershell/Install-Platform.ps1` with the same hostname, IP and allowed management networks. Keep the existing `data` and `runtime` directories. The installer will retry npm and continue with runtime initialization and HTTPS setup.

This recovery sequence is for an installation that stopped at npm before registering its startup task. Use the reviewed platform update workflow or host deployment process for an already running installation.

The `EPERM` cleanup warnings shown alongside the npm 404 are distinct from the missing package. If cleanup remains blocked after using this patch, inspect the named file lock or ACL error rather than deleting application data or weakening its permissions.

End-to-end provisioning on a fresh Windows Server 2025 installation remains unverified.
