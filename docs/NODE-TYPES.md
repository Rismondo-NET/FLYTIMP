# FLYTIMP · Node JavaScript type checking

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Run `npm ci`, `npm run typecheck:node`, `npm run check`, and `npm test` on Windows with
Node.js 24.14.0. The packaged version is pinned in `powershell/runtime-lock.json`; CI
already uses the same version. Prepare the packaging runtime as described in
[CONTRIBUTING.md](../CONTRIBUTING.md) before the Windows suite.

## Configuration and coverage

`tsconfig.node.json` uses `allowJs`, `checkJs`, and `noEmit`. TypeScript 6.0.2,
`@types/node` 24.13.0, `@types/express` 5.0.6, and `@types/pdfkit` 0.17.6 are exact dev
pins in both npm files. `NodeNext` module and resolution modes respect this package's
ESM declaration and explicit `.js`/`.mjs` imports. The compiler pin fixes their behavior;
`ES2023` is an explicit target and library supported by the packaged Node 24 runtime.
There is no DOM library, emitted JavaScript, bundler, or TypeScript application rewrite.
Dependency declarations are checked too (`skipLibCheck: false`).

The recursive patterns include every maintained `.js`/`.mjs` file under `server/`
and `tools/`, plus `types/*.d.ts`. New production files in those folders enter the
gate automatically. No production module is excluded. `.gitignore` explicitly
allow-lists root `tsconfig*.json` and `types/`; its existing dependency/secret rules
still apply. `.prettierignore` allows the new configuration and declarations.

Node `test/**/*.test.js` files and `test/golden/` are explicitly outside the type gate;
they remain in the runtime suite and syntax checks. Shared Node fixtures are included
by `test/*fixture.js`, `test/temp.js`, and transitive imports from the tools. This also
checks imported fake Graph/protocol classes and synthetic certificate helpers.
`test/typecheck/**/*.js` contains compile-only positive and negative contract cases;
the gate checks these files without executing them. Each `@ts-expect-error` there
names the invalid use it deliberately verifies, and fails if that diagnostic disappears.

The server imports `public/recipe-validation.js`, so the Node gate also checks
that browser-compatible module. All browser scripts and
DOM flows also have the independent gate in [Browser type coverage](BROWSER-TYPES.md).
Root declarations are environment-neutral or Node-specific; `types/browser/`
declarations are included only by that DOM gate. Inspect actual transitive coverage
with `npx tsc -p tsconfig.node.json --listFilesOnly`; exclusions do not prevent an
imported source file from entering a TypeScript program.

This is a checkJs baseline, with `strict: false`, not a claim of complete strict typing.
Existing unannotated JavaScript parameters, raw `JSON.parse`/`Response.json` results,
and heterogeneous legacy Store reads still use TypeScript's JavaScript inference.
In particular, `Store.get`/`all` do not validate every persisted kind, and Graph's raw
transport does not validate every endpoint response. Service schemas, migrations,
and existing runtime checks remain responsible for those shapes. Add contracts at
these boundaries as they are maintained. Do not introduce explicit `any`, index
signatures containing `any`, production `@ts-ignore`/`@ts-nocheck`, or file exclusions
to silence diagnostics. Raising strictness and typing every legacy record kind is
additional work; do not disguise the current coverage as that migration.

## Shared contracts

Application implementations stay in `.js`/`.mjs`. Use JSDoc `@param`, `@returns`,
`@template`, `@type`, and type-only `import()` expressions. Declarations under `types/`
contain contracts only, with no runtime code or replacement service implementations.
Use runtime extensions in type imports too (`./shared.js` resolves `shared.d.ts`).

- `types/shared.d.ts` defines JSON-safe values, persisted identity, and the API error
  DTO without Node dependencies. Browser code can import these types directly.
- `types/contracts.d.ts` adds persisted recipe, customer, release, build, job and session
  shapes; action-specific PowerShell results; structured Error instances; and service
  inputs/results. Recipe and settings types reuse `z.input`/`z.output` of existing Zod
  schemas. Inputs describe values before parsing/defaults, and outputs describe parsed
  values. Keep input, persisted record, transport DTO and worker result distinctions.
- `types/express.d.ts` describes fields installed by authentication/customer middleware.
  They are optional because public routes execute before those middleware guarantees.
- `types/service-wiring.d.ts` describes optional services/hooks attached during application
  construction. It augments dependency fields, not method implementations. Constructor
  assignments are explicit so JavaScript inference can see their fields.

`Store.put` preserves the supplied record type and adds string `id` and `updatedAt`.
Reads accept string kind/ID/customer scope; missing or mismatched records return null.
Do not assume a read is schema-validated. Use a kind's schema/normalization before
crossing a trusted service boundary. `transaction` preserves the callback result and
accepts synchronous callbacks only: an async callback would outlive SQLite's commit.

Graph inputs describe customer credentials, request options and write guards. Token
results and caches have explicit contracts. Endpoint-specific consumers must continue
to validate IDs, pagination, directory/context, and result shapes. The PowerShell bridge
uses an action-to-result map; it is a protocol contract, not runtime validation. Its
callers retain hash, signature, package, tenant and committed-content checks. New worker
actions must update the map and add a contract test. Error instances may carry numeric
`status`, stable string `code`, bounded JSON `details`, and `uploadAttempted`; HTTP error
bodies use `ApiError`. Error details remain subject to the existing 2 KiB sanitizer.

## Narrow assertions and reasons

Assertions are local to the boundary or fixture that supplies the evidence. They do
not disable checking of their surrounding module.

- SQLite `body`, `detail`, `kind`, and catalogue `id` reads assert string because the
  owned SQLite schemas declare these columns TEXT. Arbitrary SQL values are not strings.
- TCP fixture listeners assert `AddressInfo` after binding a port; Node also supports
  named pipes, whose addresses would instead be strings.
- PNG inflation uses `info: true`. Node returns `{buffer, engine}`, but the pinned Node
  typings omit that zlib overload. The assertion passes through `unknown` and describes
  only the consumed `Buffer` and `bytesWritten` fields.
- Node's fetch stream and `node:stream/web` describe the same runtime Web stream with
  differing declaration details. The update downloader asserts that stream interface
  at `Readable.fromWeb`, retaining its existing download/integrity checks.
- node-saml exposes a validated XML assertion as an unknown tree. The local shape lists
  only the issuer, subject and confirmation fields used by the existing validation.
  OIDC metadata/overage claims are narrowed only at their existing validation checks.
- The portable profile omission mask has a finite schema-key union. Desired-configuration
  references/targets and report count dictionaries have narrow structural assertions;
  their existing schema validation and conflict checks still run. The CLI uses an explicit
  type predicate for its existing profile-versus-desired-document decision.
- Isolated revision/delivery fixtures supply only the service methods their scenario
  uses, and assert those minimal doubles locally. Their readiness/storage/runner assertions
  do not weaken production service contracts. `types/fixtures.d.ts` records the Graph
  methods installed by the lifecycle review tool.

PDFKit 0.20.2 provides both named and default constructors, but its development typings
model the default import. This change uses that constructor; both exports were verified
to be the same function. Mutable literal tuple annotations retain the existing Zod enum
values without freezing arrays or changing parsing. No intentional application behavior
fix or persisted-format migration is part of this change. Such fixes must be separate
from annotation work and carry focused runtime regression tests.

