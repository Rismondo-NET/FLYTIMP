# FLYTIMP · Versioning and releases

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

## Version numbers

`package.json` holds the single application version, `MAJOR.MINOR.PATCH`:

- **PATCH** goes up by one with every release, also when it adds features.
- **MINOR** and **MAJOR** change only when the project owner decides it, for example for 1.0.
- A release that removes or incompatibly changes a documented behavior, API or stored format says so at the top of its notes. The version number does not show it.

Each release has notes in `docs/RELEASE-X.Y.Z.md`: behavior, upgrade steps, compatibility, rebuild effects and known limits. Keep internal deployment and test records out of public notes.

When bumping the version, update both version fields in `package-lock.json` and the `factory-version` meta tag and footer in `public/index.html`. Public asset references use canonical URLs with no release query strings to update. The server sends `Cache-Control: no-cache` and a SHA-256 ETag for public files, including HTML, so browsers revalidate each URL and reuse unchanged bytes after a `304 Not Modified`. Served files retain the exact bytes checked by the installed-release verifier.

Update the current-version wording and release links in the root README, `docs/README.md` and `docs/PARITY-STATUS.md` when preparing a release. Keep only the current release summary in each README and link to `docs/HISTORY.md`. Update the package version in that index and add the new release at the top. Preserve earlier release versions and dates. Update affected operator guides for changed controls, permissions and defaults; run `npm run docs:check` to validate navigation, index coverage, exported API contracts and that every place states the same version. It also refuses internal plans, reviews and test records. [Contributing](../CONTRIBUTING.md#maintain-documentation) describes the maintenance workflow and schema export command.

## Branches, commits and tags

- `main` always contains releasable, tested source. Work happens on short-lived branches merged into `main`.
- A release is built only from a clean checkout. `tools/package-release.mjs` refuses uncommitted changes and records the source commit in `release-manifest.json`.
- Commit the version and release notes, merge tested source into main, then tag that clean commit as vX.Y.Z. The tag build revalidates the exact commit and produces verified Actions artifacts. Public release publication is a separate reviewed step. Operators install releases through Platform updates; publishing does not deploy.
- Tags are never moved. A corrected release gets a new patch version.

## Tag build and artifacts

Pushing a stable **vX.Y.Z** tag runs .github/workflows/release-build.yml. The trigger
uses `v[0-9]+.[0-9]+.[0-9]+`, so lab prereleases such as `v0.40.0-rc.1` do not start
the job. The source verifier rejects leading zeros and anything outside stable
vMAJOR.MINOR.PATCH. The tag must resolve to the triggering commit, HEAD must be
contained in `refs/remotes/origin/main` and clean, and its version must match
package.json and both version fields in package-lock.json. docs/RELEASE-X.Y.Z.md must already exist.
Lightweight and annotated tags are supported. Checkout uses the event commit with
full tag history and does not persist GitHub credentials.

The GitHub-hosted Windows Server 2025 validation job installs locked dependencies and
checks documentation, then runs **format:check**, **check:syntax** and **typecheck** in that order. In parallel, eight clean
Windows jobs each prepare the verified packaging runtime and run one shard of
`test/*.test.js` through **test:temp**. The tag build always runs every test, even when
Markdown-only pull requests used a smaller selection. No pull request result is reused.
Ubuntu checks the per-file results against the complete Windows plan. After validation,
tests and accounting succeed, a fresh Windows job without caches checks the tag, version, main
ancestry and clean source again immediately before packaging. It consumes no
files or outputs from the tests. All jobs have read-only repository access.

tools/package-release.mjs stages only tracked files in the existing application
allow-list and uses the existing fresh npm ci --omit=dev staging logic in
tools/release-dependencies.mjs. It never copies the validation node_modules.
Ignored files inside source directories are excluded too. Customer data, credentials,
certificates, local evidence, runtime downloads and development dependencies are
excluded. The archive keeps application directories, production node_modules,
root package files, .gitignore and release-manifest.json directly at its root;
there is no enclosing version directory. The manifest records the version, clean
source commit and SHA-256 of every staged file.

tools/Build-ReleaseArchive.ps1 verifies the stage with tools/release-build.mjs stage,
reusing verifyPlatformStage and dependency verification. It creates
**FLYTIMP-X.Y.Z.zip** with the .NET ZIP API so hidden files are retained, expands it
through powershell/Expand-PlatformRelease.ps1, then checks all manifest hashes,
allowed paths, required contents, version, source commit, absence of extra files
and development dependencies again. These checks need no installed server or
network. After that round trip it writes **FLYTIMP-X.Y.Z.zip.sha256** as
a SHA-256 hex digest followed by two spaces and the ZIP filename.

The build also copies **Get-FLYTIMP.ps1** byte for byte from the tagged source
and writes **Get-FLYTIMP.ps1.sha256** in the same format.
All four files are uploaded to the **FLYTIMP-X.Y.Z** Actions artifact,
retained for 30 days. Download the artifact wrapper and extract it to obtain the
release ZIP, bootstrap script and both checksums. The wrapper's Actions digest differs from the checksum
of the inner release ZIP. No GitHub Release is created or publicly published.

## Local validation

Use a separate clean checkout of the candidate tag in an isolated Windows
validation environment. Choose a new isolated stage and archive output for every build. The
packager must run from the source checkout; **do not use --allow-dirty**.

~~~powershell
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$tag = "v$version"
$commit = (git rev-parse HEAD).Trim()
git fetch origin main
if ($LASTEXITCODE -ne 0) { throw 'Fetching main failed' }
node tools/release-build.mjs source $tag $commit
if ($LASTEXITCODE -ne 0) { throw 'Source verification failed' }
npm ci --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
node tools/release-build.mjs quality
if ($LASTEXITCODE -ne 0) { throw 'Quality checks failed' }
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ./powershell/Initialize-Runtime.ps1 -Root (Get-Location).Path
if ($LASTEXITCODE -ne 0) { throw 'Runtime initialization failed' }
npm run test:temp -- test/*.test.js
if ($LASTEXITCODE -ne 0) { throw 'Full suite failed' }
node tools/release-build.mjs source $tag $commit
if ($LASTEXITCODE -ne 0) { throw 'Source changed during validation' }
$buildRoot = Join-Path $env:TEMP ('flytimp-release-' + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $buildRoot 'stage'
$output = Join-Path $buildRoot 'artifacts'
node tools/package-release.mjs $stage
if ($LASTEXITCODE -ne 0) { throw 'Packaging failed' }
./tools/Build-ReleaseArchive.ps1 -Stage $stage -Version $version -Commit $commit -Output $output
~~~

A local validation tag belongs in an isolated validation repository; do not move an
existing release tag or publish a test build. The manifest's createdAt and ZIP
metadata can vary between runs, so compare source identity and verified contents
rather than expecting byte-identical ZIPs.

## Runner and network prerequisites

GitHub provides the Windows image, Git, PowerShell 7 and Windows PowerShell 5.1.
Actions pins Node.js to **24.14.0**, matching powershell/Install-Platform.ps1.
Update both when the packaged runtime changes. Tests use the volume with the
most free space and require at least 20 GiB there. The separate package job
uses its own temporary directory for staging and archive verification.

Before offline verification, outbound HTTPS is required for GitHub source/actions,
Node downloads (nodejs.org), registry.npmjs.org, PowerShell Gallery and its
package/provider CDN endpoints, GitHub API and release downloads for PSADT and
Evergreen, and raw.githubusercontent.com for Microsoft's Intune content prep tool.
Certificate/signature validation may need the issuing authorities' revocation
endpoints. Production dependency staging uses a fresh npm cache, so a successful
validation install does not make packaging independent of the registry.
Artifact upload needs no publication token or customer credentials. Runtime
preparation uses the job token for GitHub downloads. Both CI and release tests
allow three five-minute attempts with delays of 5 and 10 seconds. A timeout
terminates the process tree before retrying. Persistent failures stop the job.
Each Windows test shard has a 45-minute limit.

## Quality gates

The release quality helper requires `format:check`, `check:syntax` and `typecheck`
and runs exactly those scripts in that order. A missing gate stops the build.
The aggregate type check runs both Node and browser coverage. Runtime initialization
then precedes the full suite through `test:temp`, so tests run once before packaging.

## Publication and operator updates

After the tag build passes, download the Actions artifact and verify the inner release
ZIP and **Get-FLYTIMP.ps1** against their `.sha256` files. Review the verified artifacts and release notes, then
publish exactly these four files on the existing immutable GitHub tag.
Download all four published assets and confirm they match the verified originals.

Publication does not deploy. The operator chooses when to install the published
release through **Platform updates**. A separate test-server installation is not a
routine publication gate. If a release explicitly requires pre-publication server
acceptance, document the required checks and review their results before publishing.

## Installed-server acceptance

Offline stage/archive validation does not replace installation or update acceptance.
These existing verifiers need a separately installed test server; their configuration
and evidence remain local and must never be uploaded with the build:

- `tools/verify-release.mjs <installed-root> <version>` checks certificate-validated
  HTTPS, authenticated APIs and release behavior. It needs installed configuration,
  certificate and local verification authentication.
- `tools/verify-release-assets.mjs <installed-root> <version>` checks served public
  assets over validated HTTPS using installed configuration and certificate.
- `tools/verify-release-integrity.mjs <installed-root> before|after <release-label>`
  compares persisted customer configuration and installed manifest hashes across
  an update. It needs the installation database and locally retained before evidence.
- `tools/verify-installation.mjs dependencies <root>` is offline and is covered by
  the stage dependency check. Its idle, certificate and health modes need installed
  database/configuration, certificate/PFX and, for health, the service.

Keep fresh installation, update and rollback, Intune, device and mailbox results in private records. Describe outstanding limits in the release notes. Verify the ZIP against its `.sha256` file before installation.

## What never enters the repository

The root `.gitignore` is an allow-list for application source. Customer records, credentials, certificates, private keys, release archives, staging directories, runtime dependencies, logs and local evidence stay outside Git.

Documentation and release notes must not contain credentials, local workstation paths, internal host names or IP addresses, VM identifiers, or customer tenant names. Refer to "the production server", "the production console" or "the test customer" instead. Test certificates and keys are generated in memory by the tests.
