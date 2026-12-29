# Contributing to FLYTIMP

[Documentation](docs/README.md) · [Architecture](docs/ARCHITECTURE.md)

Use a short-lived branch and open a pull request against `main`. Describe the user-visible problem, the resulting behavior and the checks you ran.

## Local checks

Use Node.js 24 and Windows for the packaging worker. Install dependencies with `npm ci`, then run `npm run docs:check`, `npm run format:check`, `npm run check`, `npm run typecheck` and `npm test`. Add focused tests when changing authentication, customer boundaries, deployment actions or persisted formats. Live Intune and endpoint acceptance need a separate test environment.

`npm run check:syntax` recursively discovers `.js`, `.mjs` and `.cjs` files under
`server`, `public`, `tools` and `test`, including tests, fixtures and newly added nested
files. It uses the current Node executable with `--check` to parse each file without
executing it or resolving imports. `npm run check` remains an alias for this syntax gate;
JavaScript type checking is a separate gate.

Discovery skips dependency folders (`node_modules`, `vendor`), local runtime/data folders
(`runtime`, `data`), generated output (`artifacts`, `dist`, `build`, `coverage`, `golden`,
`.cache`) and `.git` at any depth. It does not follow symlinks. Keep maintained source
outside those folders; no filename list or shell glob needs updating when adding a file.
A syntax error or discovery/Node process failure returns a nonzero exit status and reports
the affected path. Run `npm run test:temp -- test/check-syntax.test.js test/test-temp.test.js`
for the discovery and failure regression tests.

On a clean checkout, prepare the packaging runtime before running the Windows tests: use Windows PowerShell 5.1 to run `./powershell/Initialize-Runtime.ps1 -Root (Get-Location).Path`. This downloads and verifies PSADT, the PowerShell modules and the Intune content preparation tool. Runtime files stay outside Git.

On Linux and macOS most tests run as well. Install PowerShell 7 (`pwsh`); tests that start Windows PowerShell use it there. Tests that need Windows itself, such as the registry, file locks or a complete package build, are skipped with the reason **needs Windows**. Write them with `windowsTest` from `test/powershell.js`. Only the Windows run proves a packaging change.

GitHub Actions uses disposable GitHub-hosted runners for pull requests, pushes to `main` and manual CI runs. The required check **Windows / Node.js 24** combines source selection, quality gates and tests. On Ubuntu 24.04, CI identifies the tree and selects tests before Windows setup. The Ubuntu gates run `npm ci`, `npm run format:check`, `npm run docs:check`, `npm run check` and `npm run typecheck` alongside the Windows tests. Forks get read-only access and no repository secrets.

PowerShell 7 runs tests on Windows Server 2025. Run new tests on a Windows server before pushing. Full CI runs eight shards in parallel. The planner assigns the longest files first using Windows seconds in `tools/ci-times.json` and the median for unmeasured files. Each job runs up to three files concurrently through the isolated temporary-directory check. Ubuntu checks the reports for missing or duplicate files and records skipped tests and suites with reasons.

The test environment uses Node.js 24.14.0, locked dependencies and a volume with at least 20 GiB free. It caches npm downloads and pinned runtime archives. Windows PowerShell 5.1 verifies downloads before use. Full setup fetches current Evergreen definitions from upstream and allows three five-minute attempts. Every Windows test job prepares the full runtime. With `FACTORY_REQUIRE_RUNTIME=1`, a missing runtime dependency fails the test job.

Edits confined to existing Markdown in the root or under `docs/` normally run one Windows job with every test file mentioning `docs`, `.md` or `README`. References to a changed filename in server, public or PowerShell files, indirect readers in test helpers, additions, deletions, renames and selection errors run the full suite.

A push to `main` can reuse a successful full run from the past 24 hours for the identical tree of a same-repository pull request into `main`. Forks, partial runs, direct pushes and uncertain lookups get a full run on `main`. A version tag always runs the complete suite independently. Live Intune and enrolled-device acceptance still need the separate test environment.

On machines with limited free memory, use `npm run test:temp -- --test-concurrency=1 "test/*.test.js"` to run Windows PowerShell and password-hashing fixtures serially. The default uses available CPU parallelism and can exhaust memory or fail to start threads on machines with many cores; increase concurrency only when memory permits. The explicit glob retains the standard full suite, with unchanged assertions and the temporary-leftover check.

Tests create temporary folders with `tempDir()` from `test/temp.js`. Those folders are removed when the test process exits, so close stores, servers and child processes in the test; Windows cannot delete open files. PowerShell fixtures remove their own scratch folders in a `finally` block. `npm run test:temp` runs the suite with TEMP and TMP pointed at an empty folder, lists anything left behind by prefix and size, removes it, and fails. Pass test files to check a subset, or `--keep` to inspect the leftovers.

## Isolated checks

Run `node tools/serve-<name>-fixture.mjs` from the repository root. Replace `<name>` with
`readiness` for build evidence, `retention` for storage policies, `desired` for drift and
reconciliation, `troubleshooting` for device investigations, `update-health` for fix states
or `customer-reports` for the reporting portal. Use the [installation context fixture](docs/installation-context-fixture.md)
for console startup, the profile editor and MSI scope. These fixtures cannot establish live service or device behavior.
Use the URL and sign-in details printed by the fixture. For Update health, set
`UPDATE_HEALTH_FIXTURE_PORT` to change the port and enter `stop` to remove its temporary data.
For an offline profile import and revocation example, run `node tools/automation-ci-fixture.mjs`.

The default mutation tests sample cases and always include the mandatory safety checks.
Run `npm run test:mutations` for the full tier. Missing account or ACL prerequisites can skip
checks in the default tier and fail the full tier. For optional cross-volume coverage, set
`FACTORY_ROLLBACK_CROSS_VOLUME_DIR` to a writable folder with trusted ancestors on another
volume outside the repository.

For a local comparison with an installed Intune Management Extension, use PowerShell 7
and `tools/extract-intune-client-error-codes.ps1` with `-Directory` and an `-OutFile` outside
the checkout. Never commit or distribute the output, client binaries, type names or constant
names. Record only the observed number and client version, with our own classification,
explanation and remedy, in the [classifier catalogue](catalog/update-failure-classes.json).
Run the [conformance test](test/update-failure-classes.test.js).

Keep the WinGet index out of source and releases. For updater policies, check exact IDs
against the [public manifests](https://github.com/microsoft/winget-pkgs/tree/master/manifests)
and maintain the reviewed spellings in [the policy test](test/updater-policies.test.js).

## JavaScript type checking

Run `npm run typecheck` alongside `npm run check` and `npm test` before submitting
JavaScript changes. Use `typecheck:node` or `typecheck:browser` for a focused gate.
The application remains JavaScript; TypeScript is a pinned development checker and
emits no code. See [Node type coverage and conventions](docs/NODE-TYPES.md) for
checked files, compile-only contract tests and boundary assertions. See
[browser type coverage](docs/BROWSER-TYPES.md) for the classic frontend, DOM
annotations and shared API contracts.

## Formatting

Run `npm run format` before committing and `npm run format:check` to verify formatting.
Prettier 3.9.9 is pinned in `package.json` and the lockfile. The scripts select `.js`,
`.mjs`, `.cjs`, `.ts` (including `.d.ts`), `.html`, `.css`, `.json`, `.yaml` and `.yml`;
`.prettierignore` limits those files to `server/`, `public/`, `test/`, `tools/`,
`types/`, `.github/`, maintained `catalog/` JSON, `tsconfig*.json`, `package.json` and
`.prettierrc.json`. New root configuration needs an explicit allow-list entry in both `.gitignore` and `.prettierignore`.
GitHub Actions checks formatting on every pull request and every push to `main`.

Generated Evergreen, WinGet and icon catalogues, all `package-lock.json` files,
`test/golden/`, release documentation and schema exports, static brand/font assets,
dependencies, runtime directories, local data, artifacts and generated outputs are excluded.
Maintain fixture bytes exactly; do not normalize golden outputs to make a test pass.

The shared configuration uses single quotes, a 100-column print width and LF line endings.
Keep `.gitattributes` at `* -text`: release manifests hash exact bytes, so Git must not
convert line endings on checkout, even when `core.autocrlf` is enabled. Prettier writes LF
only in its maintained scope; excluded files retain their original BOMs and line endings.
The build-key inputs listed in `server/reuse.js` are byte-sensitive and outside formatter
scope: reformatting any of them changes every build key and rebuilds every package.

Embedded language formatting is disabled to preserve generated PowerShell, HTML and
other string payloads. HTML whitespace sensitivity is strict, and the release version
meta tag keeps its literal layout for existing asset verification. Tests that extract
JavaScript use complete statements from `test/browser-source.js`; fixture substitutions
in `test/platform-installer.test.js` assert their targets exist before replacing them.
Keep behavioral, release-hash and generated-byte assertions intact.

PowerShell `.ps1`, `.psm1` and `.psd1` files are outside Prettier scope, including the
generator sources and golden scripts. PowerShell formatting requires a separate reviewed
change and Windows PowerShell 5.1 validation; it must preserve generated script bytes.
Long templates remain in browser views such as `public/app.js` and `public/risk-ui.js`,
server HTML such as `server/notification-email.js`, and installer/test harness strings.
Prettier does not wrap these payloads to 100 columns. Splitting them is a separate
behavioral change that needs output comparisons.

Keep tooling and test preparation in separate commits from any later mechanical formatting.

## Maintain documentation

Start at the [documentation index](docs/README.md). Update the operator guide when behavior, permissions, defaults or available controls change. Use the checked-in code and meaningful tests to verify claims. Describe successful packaging, accepted Intune writes and endpoint outcomes separately. Record dated test/deployment evidence with its environment and limits.

Keep each current guide's FLYTIMP title, link to the documentation home, purpose, prerequisites and concrete workflow. Use the current console navigation labels. Put new operator guides in `docs/README.md`; list release notes in `docs/HISTORY.md`. Keep plans, proposals, reviews, research, implementation prompts, handoffs and dated validation evidence outside the repository. Follow the [brand assets guide](docs/BRAND-ASSETS.md) for product, customer and vendor identity.

`npm run docs:check` checks repository/docs Markdown links, local heading references, text encoding, page titles, index coverage, version consistency, internal record names, private research paths and the exported OpenAPI/portable JSON schemas against `server/automation-openapi.js`. It runs on Ubuntu after dependency installation. It does not fetch external links or prove prose matches behavior; review those claims against the changed code. Use the [current capability status](docs/PARITY-STATUS.md) rather than historical test counts to describe supported scope.

To refresh exported contracts after a schema/API change, run from the repository root:

```powershell
node --input-type=module -e "import { writeFileSync } from 'node:fs'; import { automationOpenApi, portableJsonSchema, portableDesiredJsonSchema } from './server/automation-openapi.js'; for (const [file, value] of [['automation-openapi.json', automationOpenApi], ['portable-profile-v1.schema.json', portableJsonSchema], ['portable-desired-v1.schema.json', portableDesiredJsonSchema]]) writeFileSync('docs/' + file, JSON.stringify(value, null, 2) + '\n');"
npm run docs:check
```

## Keep customer data private

Never commit customer records, tenant credentials, certificates, private keys, logs or production screenshots. Use synthetic customers and reserved example addresses in documentation. Report sensitive issues through the [security guidance](SECURITY.md).

## Review expectations

Preserve existing customer configuration and document migrations. Explain validation limits, especially when a test uses mocked Graph responses instead of a live tenant.

Follow [versioning and release conventions](docs/VERSIONING.md). Release archives must be traceable to a clean source commit. Brand changes should reuse the [FLYTIMP assets](docs/BRAND-ASSETS.md).
