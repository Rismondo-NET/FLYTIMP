# FLYTIMP · Browser JavaScript type checking

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Run `npm ci`, `npm run typecheck`, `npm run format:check`, `npm run check`, and
the affected UI tests. `typecheck:browser` runs only the browser program;
`typecheck:node` remains the independent Node program. The aggregate runs both.
They use the same pinned TypeScript 6.0.2 installation and emit no code.

## Coverage and loading

`tsconfig.browser.json` recursively includes **every `public/**/*.js` file**, browser
declarations and compile-only contract cases. There are no browser source exclusions, `any` annotations,
`@ts-ignore`, or `@ts-nocheck` directives. New files enter the gate automatically.
Use `npx tsc -p tsconfig.browser.json --listFilesOnly` to inspect the resolved program.

The configuration has `allowJs`, `checkJs`, `noEmit`, ES2023, DOM and DOM.Iterable
libraries, `types: []`, and `skipLibCheck: false`. Browser checking does not load
Node globals, dependency typings, or server runtime modules. Node includes root
`types/*.d.ts`; the DOM declarations live separately under `types/browser/`.

`moduleDetection: legacy` preserves shared classic-script globals. ESNext/Bundler
are declaration-resolution settings only: no bundler, build output, import rewrite,
or new frontend modules are introduced. The existing exported installer helper and
recipe validation helper retain their existing module loading. HTML script tags
and their order are unchanged. The console's recipe-name helper uses `recipeName`
to avoid colliding with DOM's `window.name`. The standalone portal scopes its private
helpers in an IIFE and supplies its escape helper to the shared report renderer.

## Contracts and boundaries

- `types/shared.d.ts` supplies JSON values, HTTP error bodies, identities, and
  structured Error instances to both programs.
- `types/wire.d.ts` describes normalized recipe, package-setting and tenant DTOs.
  It contains declarations only. It imports neither Zod nor server implementations.
  `test/typecheck/wire.js` compares their recursive field shapes and enums against
  the canonical Zod outputs in the Node program, in both directions. This comparison
  normalizes optionality because the existing non-strict Node baseline makes Zod
  fields optional. Keep these DTOs synchronized when the schemas change.
- Browser declarations describe persisted summaries, page data, API responses,
  form controls, dialog options, state and caches. Ordered endpoint contracts return
  `unknown` for unspecified paths. Literal paths infer their response; concatenated
  paths and method-dependent responses have local contracts at the call site.
- The API transport's assertion describes the existing HTTP protocol; it does not
  validate remote JSON. Existing server schemas, guards and fixture tests still
  validate behavior. Opaque JSON metadata uses JSON-safe types rather than `any`.
- DOM assertions correspond to controls rendered by the checked-in HTML templates.
  Named form controls remove HTMLFormElement's unrestricted index signature. Event
  targets, queried lists, dialogs, button/input states and form values have concrete
  DOM types. Keep selector/control declarations in step with template changes.

`test/browser-typecheck/contracts.js` is checked without execution. Its narrowly
documented `@ts-expect-error` cases require invalid contexts, tokens, form queries,
misspelled controls, and structured error details to remain diagnostics.

## Job visibility API

The console uses `GET /tenants/:id/jobs/:jobId` for one full job and
`GET /tenants/:id/builds/:buildId` for one full package. The job and
`GET /tenants/:id/jobs/activity` carry `progress: { steps, step, done, total, since }`
and `usualMs` while a job runs, and `waitingFor: { application, customer }` while it
waits for the packaging worker (`JobLiveView` in `types/wire.d.ts`). None of these
fields is stored, and none moves the console revision. Details opens from loaded
jobs or shows a reading state immediately. It never fetches the workspace state.
Dismissed-job details read the full recovery record. Restore uses the server-computed
attention and source-issue ownership flags, including assignment-sweep exclusions.

`POST /tenants/:id/jobs/dismiss` accepts
`{ jobs: [{ id, expectedUpdatedAt }] }` and returns
`{ dismissed, alreadyDismissed, jobs: [{ id, updatedAt, dismissedAt, dismissedBy, needsAttention, sourceIssueExists }] }`.
`jobs` contains only changed rows, in selection order; an idempotent repeat returns
an empty array. If another operator already dismissed selected rows, optional
`alreadyDismissedJobs: [{ id, updatedAt, dismissedAt, dismissedBy, needsAttention, sourceIssueExists }]` returns their
saved visibility metadata without rewriting those rows. `POST /tenants/:id/jobs/:jobId/restore` accepts
`{ expectedUpdatedAt }` and returns `{ restored, job?: { id, updatedAt, needsAttention, sourceIssueExists } }`.
Both a restored row and an already visible row return the saved `job` identity and
revision and server-derived flags; the latter returns `restored: false`. If that visible row changed since
the requested revision, optional `currentJob` contains its full saved record. This
reconciles automatic healing without applying a new revision to an old failure.
These timestamps come from the saved records and support the next concurrency check.
Both operations change visibility only: status, errors, payload and recovery identity
remain intact. Existing customer, role, CSRF, atomic-selection and revision checks apply.

The session endpoint identifies the signed-in operator with `user`; `id` belongs to
operator records from `/users`. The browser takes `dismissedBy` from the saved response.

The browser patches loaded jobs and MSP failure counts/badges locally, renders and
shows the toast for successful responses in the same customer even if the dialog
closed or redrew, then refreshes only
`GET /tenants/:id/attention`. Home and all-customer attention lists update from that
response. Job polling compares only summary result fields when Details opened from
a workspace summary, preserving focus and expanded timing evidence for unchanged work.
`BrowserJobDismissal` and `BrowserJobRestore` in
`types/browser/responses.d.ts`, ordered endpoint mappings, compile-only cases in
`test/browser-typecheck/contracts.js`, and `test/job-dismissal.test.js` pin this contract.

## Limits

This extends the Node checkJs baseline and retains `strict: false`. It does not
claim strict null safety or complete annotation of every legacy leaf-renderer
parameter. Missing DOM nodes and missing persisted fields remain guarded by the
existing page logic and tests. HTTP JSON and template-backed DOM assertions are
local boundary assumptions, not runtime validation. No maintained browser file is
excepted from the gate. Live Intune and enrolled-device behavior still need the
separate acceptance environment described in CONTRIBUTING.md.
