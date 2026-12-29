# FLYTIMP 0.55.0

[Documentation home](README.md) · [FLYTIMP 0.54.2](RELEASE-0.54.2.md)

This release lets agents and scripts keep the platform itself up to date through the automation API
and a bundled MCP server. Ring rollouts and version transitions become safe to repeat after an
interrupted write, more waits keep their clock and reason, and the console gets the 94 changes of
the design review, including a Jobs sidebar. Nothing in packaging changes, so no package gets a new
build key.

## Upgrade notes

- Install it like any platform update. The platform automation routes exist only from this release
  on, so this update itself must be installed from the console.
- No package needs a rebuild or content refresh, and no stored record kind is added.
- Existing automation credentials keep their customers and actions. The new platform actions are
  granted only when an administrator adds them to a credential.

## Platform automation and an MCP server

- **New actions for automation credentials.**
  - `platform:read` reads the platform update status.
  - `platform-updates:write` checks for, prepares, installs and recovers platform updates. Granting
    it allows the credential to restart the server, and the credential form says so.
  - `package-jobs:read` reads the progress of a customer's package jobs.
- **Platform-only credentials.** A credential that holds only platform actions needs no customer.
  The credential form shows platform actions in their own group, hides the customer scope when only
  those are selected, and lists such credentials as "Platform".
- **Routes.** `GET /platform-updates`, `POST /platform-updates/check`, `/prepare`, `/install` and
  `/recover`, and `GET /customers/{tenantId}/package-jobs` and `.../package-jobs/{id}`. Job routes
  return progress fields only. The [automation API guide](AUTOMATION-API.md) and the exported
  OpenAPI contract describe them.
- **MCP server.** `tools/flytimp-mcp.mjs` is a stdio MCP server for agents. It reads the server URL
  and a token or token file from its environment and offers `platform_status`, `platform_check`,
  `platform_prepare`, `platform_install`, `platform_recover`, `platform_wait`, `jobs_list` and
  `job_get`. The [automation API guide](AUTOMATION-API.md#mcp-server-for-agents) explains the setup.
- **Limits.**
  - Platform write routes take no `Idempotency-Key`. After a lost response, read the status before
    repeating a request.
  - A check must be less than one hour old before `prepare`, and `install` is refused while blockers
    exist.
  - `platform_wait` stops after 30 minutes; call it again to keep waiting.
  - The GitHub repository token can still be set only in the console.

## Ring rollouts and version transitions

- **Repeated writes are checked first.** Before a ring is assigned, the platform checks the policy
  again at the moment of the write, records that the write was sent, and reads Intune back before it
  decides anything else. A repeated scope-tag, Enrollment Status Page or category write of an Intune
  configuration operation waits until the previous write has settled, with one exception listed under
  known limitations.
- **One target comparison.** An assignment without a filter and one with the filter mode "none" are
  the same target, so an unchanged assignment is no longer written again.
- **Review items.** Transitions and rings that need a decision raise an attention item that names the
  decision.

## Waits keep their clock and their reason

- A waiting job keeps its 6-hour attention clock when its blocker changes between work the platform
  runs and work an operator owns. A queued job that is held for an operator decision counts as the
  operator's, also when it carries an older deferral.
- Rollout Resume and Approve wait with a clock for a ring that is due, instead of failing with 409.
- The companion source review wait uses the standard back-off and attention item.
- Cancelling a package update states what Intune shows only after two matching reads at least
  5 minutes apart; otherwise it closes as cancelled by the operator.
- "Continue package update" sends no second staged file within the 5-minute settle window, and stops
  for review when a lost file appears later.
- The publication configuration lock is released when storing the result fails.
- Bridge and staging error text is cleaned of signed storage URLs and signatures before it is
  shortened and stored.

## Update health fixes

- The approval clock of a fix pauses while updates are paused or the customer is disconnected, for at
  most 14 days per fix. The fix view shows the effective deadline and says when the clock is paused.
- Cancel is offered for approved and waiting fixes. It is refused only while the fix's own package
  update is queued or running, with a link to Job history.
- A fix whose own job failed settles at once, and a fix whose own publish succeeded is always recorded
  as applied.

## Console design

- The 94 changes of the console design review: consistent labels ("Refresh", "Jobs", "Intune
  report", "Collection settings"), denser tables and a wider App reports table.
- Jobs is a 400 px sidebar docked under the header in both appearances, replacing the floating
  panel. From 1281 px the page makes room beside it; on narrower screens it covers the page.
- Light and dark use one 40 px page inset on wide screens; narrower screens keep 24 and 16 px.

## Known limitations

- With the Jobs sidebar open, page content has about 970 px at a 1700 px window, so some table
  columns wrap.
- During the settle window, a stale Intune read can still lead to a second scope-tag or Enrollment
  Status Page write when the outcome of the first was uncertain.
- A ring stage that an earlier release started, for a ring that was removed from the policy before
  this release first processed the rollout, continues and is assigned from its stored definition
  instead of pausing for review. This applies only when no customer ring template supplies the rings.
- A newer version transition of the same application and purpose can hide the ordinary delivery
  warning of a cancelled transition.
- Carried over from earlier releases: a rollout recorded by an older release can promote its Broad
  ring without checking that the Pilot assignment still exists. In a version transition with rings,
  coverage that the assigned Pilot loses before Broad is approved is graded as a warning instead of
  critical.

Each known limitation above except the layout width is recorded as an expected test failure.
