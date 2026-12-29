# Package Factory Console 0.18.1

13 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

GitHub Releases is available from **Track GitHub repository** on App catalogue and Applications, and as a source in the application editor.

## Tracking an application

Enter a github.com repository URL or owner/repository, choose stable releases or prereleases, and optionally narrow the product channel with a case-sensitive tag pattern. Preview the release, select an MSI or EXE asset, and review the suggested filename rule. The rule supports `*` and `?` and must match exactly one installer of the selected type. Architecture is selected explicitly and checked during packaging.

Continue into the existing application configuration editor to specify publisher verification, silent installation, uninstall and detection. Saving checks for a release; the guided deployment screen then handles build, upload and assignments. Future versions use the application's existing automation and target policy. Changed effective PSADT settings invalidate build reuse. This release does not change the PowerShell packaging sources or invalidate unrelated package fingerprints.

GitHub's designated latest release is used for the default stable channel. Filtered channels and prereleases select the most recently published match among the latest 100 release records. A missing installer on the selected release fails discovery; it does not fall back to an older release. Drafts are excluded. Tags must contain one numeric version with 2–4 components. Prerelease suffixes are retained as release provenance, while the numeric portion is used for Windows version detection. Multiple prereleases sharing that numeric version still encounter normal Intune duplicate protection and equal-version detection; do not use this mode to force same-version upgrades.

## Private repositories and downloads

Fine-grained GitHub tokens need Contents: read for the selected repository. Connections are encrypted with the console's existing master key and scoped to one customer and repository. They can be replaced or disconnected in the source form. Tokens do not enter recipes, job payloads, portable exports or packages. Portable profiles require an explicit connection binding in the destination customer. Private recipes and historical private packages cannot move into the shared library.

Repository identity, release ID/tag and asset identity are captured at discovery and rechecked before downloading. The connector downloads through the GitHub API and handles direct binary responses or approved GitHub CDN redirects. Authorization is never forwarded to the CDN. Download size and available GitHub SHA256 are verified, then bytes pass through the existing verified-file PSADT packaging path with publisher, architecture and detection checks. An asset without a GitHub SHA256 requires publisher-signature verification. Temporary downloads are removed after the build attempt. Existing publication readiness and assignment controls remain in force.

This connector supports github.com MSI/EXE release assets. GitHub Enterprise Server, source archives, ZIP bundles and nightly tags without numeric versions are not supported. Repository permissions, rate limits, ambiguous assets and changed metadata produce explicit errors.
