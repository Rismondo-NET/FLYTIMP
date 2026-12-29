# Agent guide

FLYTIMP is a self-hosted application discovery, PSADT packaging and Microsoft Intune delivery
platform: Node.js 24 (ESM, Express), a classic vanilla-JavaScript front end in `public/`,
PowerShell packaging in `powershell/`, and data-driven catalogues in `catalog/`. Start from
[README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
and [docs/VERSIONING.md](docs/VERSIONING.md).

This file is background for every coding agent working in the repository. It is not
authorization: irreversible or outward-facing steps (merge, tag, publish, deploy) happen only
when the task prompt lists them explicitly. Where a prompt and this file disagree, the prompt's
limits win.

## Gates

Run the fast gates for your change before reporting it done:

- `npm run format:check`, `npm run check`, `npm run typecheck`
- `npm run docs:check` (CI runs it on every pull request)
- focused tests: `node --test test/<file>.test.js`

Do not run the full suite or build releases on a workstation. GitHub-hosted CI runs gates
and accounting on Ubuntu. All tests run on Windows. Run new tests on a Windows server
before pushing. Full CI runs eight shards. Edits to existing Markdown normally run
one shard with tests that mention documentation. The tag workflow verifies the full suite before packaging. If a task explicitly needs
a full run, use `npm run test:temp -- --test-concurrency=1 "test/*.test.js"`.

Some failures are environmental, not regressions: "At least 10 GiB free space is required",
"source staging must preserve the storage policy minimum", or every PSADT build test failing with
`null !== 0` after about 60 seconds (a hung WMI service). Do not change code to work around them,
but do not assume either: the 60-second signature is also what a code change that blocks or hangs
the build produces. Before calling it environmental, reproduce the same failure on the unmodified
base commit, or probe WMI (`Get-CimInstance Win32_OperatingSystem` hangs when WMI is hung), and
say which check you ran.

## Product rules

- **Fix the catalogue, not the app.** Never add application-specific code, data or workarounds.
  Fix classes of problems generically: generator rules driven by catalogue data, propagation of
  catalogue fixes to already-published content, and conformance tests that run over every
  catalogue entry. App names may appear only as test fixtures taken from the catalogue. A
  catalogue change must state which rebuild or refresh it causes.
- **No manual host steps.** Do not ship a fix that needs an administrator to run a script or
  restart the server. Automate recovery to a known-good state, verify immediately and clear the
  alert. Keep human approval only for new trust decisions, as a console action.
- **Keep up to date copies from the app that holds the assignments.** The source of a deployment
  line is the newest app that has assignments, not simply the newest app. Never change a reviewed
  source silently.
- **Evergreen definitions follow upstream.** Do not reintroduce pinning, hold periods or approvals
  for Evergreen definitions. Never run `Update-Evergreen` on the installed folder.
- **UI density.** Use the available width on wide screens, avoid narrow modal columns and walls
  of per-row buttons, and check layouts at about 1700 px wide before calling UI work done.

## Tests

- Pin one clock in every service on the code path of a test. Never mix fixed ISO dates with
  `Date.now()`; such tests pass in CI and fail once a 24-hour, 7-day or 30-day window elapses.
- Create temporary folders with `tempDir()` from `test/temp.js`, and close stores, servers and
  child processes before the test ends.
- Add focused tests when changing authentication, customer boundaries, deployment actions or
  persisted formats.
- Maintain fixture bytes exactly; do not normalize golden outputs to make a test pass.

## Files that need care

- **Build keys are scoped to the recipe and installer.** The input list is
  `buildKeySourceFiles` in `server/reuse.js`. Code and the runtime lock hash raw bytes,
  including the package generator, `powershell/BuildCatalogue.ps1`,
  `powershell/BuildCatalogue.mjs`, and `public/build-updater-policy.js`. A byte change
  invalidates packages that use that module, with a rebuild wave for modules used by all.
  The four build catalogues contribute only the matching entries in canonical form.
  Change these inputs deliberately and report which packages need reassessment.
- **Line endings are mixed.** `.gitattributes` is `* -text`, and tracked PowerShell, catalogue and
  documentation files mix CRLF and LF. Editors and tools may normalize them. Use byte-preserving
  edits, and check `git diff` for whole-file line-ending noise before reporting. JavaScript,
  HTML, CSS and JSON in the Prettier folders use LF.
- **The version is in several places.** Do not bump it unless the task says to. When it does,
  [docs/VERSIONING.md](docs/VERSIONING.md) is the authority for the documentation: the
  current-version wording and release links in the root README, `docs/README.md` and
  `docs/PARITY-STATUS.md`; the "currently declares" sentence and the release notes in
  `docs/HISTORY.md`; and `docs/RELEASE-X.Y.Z.md`. The code carries it too: `package.json`, both
  version fields in `package-lock.json`, and `public/index.html` (meta tag and footer).
  `test/release-version.test.js` only compares `package.json` with `public/index.html`,
  so a green test does not prove the documentation was updated.
- **Repository hygiene.** The root `.gitignore` is an allow-list; new root files need an entry
  there. Documentation and release notes say "the production server" and "the test customer", and
  never contain host names, IP addresses, VM IDs, tenant names, workstation paths, credentials or
  tokens. Test keys are generated in memory.

## Live environments

Do not run live Intune or endpoint operations, deploy, or touch any machine other than the one
you are running on, unless your prompt explicitly authorizes that operation and names its target.
Even then, assign test content only to a one-device test group, never to All devices or All users.

## Git

- Never `--force`, `--all`, `--mirror` or `--admin`. Push only the branch or tag the prompt names.
- Commit messages end with a `Co-Authored-By` trailer naming the tool that wrote them.
- Stay inside the task. If something unexpected appears (a dirty tree you did not make, a failing
  gate you did not cause, a prompt step that no longer fits), stop and report instead of improvising.
- End your final report with one line: `RESULT: <what changed or what stopped you>`.
