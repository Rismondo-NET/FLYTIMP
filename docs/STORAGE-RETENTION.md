# FLYTIMP · Storage & maintenance

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Open **Settings → Storage & maintenance**.
This administrator page brings together server package files, the selected customer's
Intune retirement schedules, and server maintenance. The customer selector determines
which application policies are shown; the disk and package-folder inventory cover all customers.
The disk ledger shows package files, measured backups and staging, other disk use when
capacity is available, and free space against the configured target.
The bar covers the package-files volume. The backup and staging legend reports space
on other volumes and space whose volume could not be identified.

## Local package files

The server policy runs hourly and keeps recent versions per customer, application
profile and architecture. Other builds are removed after their configured age, or
earlier under disk pressure when unprotected. Failed/orphan output retains its own
grace period. Counts include the current version; they are not hard disk quotas.

The **Local packages** tab shows the server schedule once. Applications that need a
decision appear first, with their own rules and followers below. Open **Package folders**
to search by application, customer or version and filter by decision. The age column shows
when each folder becomes old enough under the rule. Pins, references, shared files and active
work can keep files longer.

**Edit server policy** projects eligible folders and free space as you edit. To remove
currently eligible folders, start from the package-files entry in the disk ledger and
confirm the separate deletion review. Applications with their own rules require their
own cleanup review.

An application has two choices:

- **Follow server policy:** the server controls automatic local cleanup.
- **Own rule:** the application has its own rules and reviewed automatic schedule.

Saving an enabled override leads to the automatic cleanup preview. The operator must
explicitly authorize the schedule. Closing that preview leaves automation off.
Editing the policy invalidates the previous authorization. A disabled override keeps
the application's local files; it does not fall back to automatic server cleanup.

**Follow server policy** previews the effect before removing an own rule. Confirmation
removes its protected-version list and revokes the combined automatic schedule.
The independently configured Intune policy and schedule remain unchanged.

Saved rules with no valid automatic authorization, failed schedules and unfinished
cleanup jobs appear as needing attention. The Overview also links these items to retention review.

## Intune objects

Intune objects have a separate schedule and version count for Install and Update.
Under **Intune apps → Edit customer default**, configure one rule for the selected
customer's existing and future applications. The default starts off on upgrade;
the legacy server `intuneApps` flag does not enable it. Local package retention
remains independent.

Choose the version count, minimum age, check interval and maximum deletions per
application per check. **Preview customer policy** lists eligible objects and
protection reasons across inheriting applications, and identifies unchanged overrides.
Saving requires confirming automatic deletion for existing and future applications.
The server repeats the live preview before saving; changed settings, customer directory,
application scope or references require a fresh review. The first check runs after
the configured interval. New applications get their own first-check interval when
the worker registers them under the default.

An explicit application Intune policy takes precedence, including a disabled policy.
Existing combined policies that include Intune remain application overrides. Local-only
overrides do not prevent inheritance of the customer Intune default. Use **Add an own rule**
to configure a different rule, or **Follow customer default** to review and
restore inheritance. Following the default preserves local package settings and protected
versions. Changing the customer default subsequently affects all inheriting applications.

**Disable customer automatic retirement** revokes all inherited schedules, including
queued work and running work before its next deletion. Independently enabled app overrides
keep their schedules. Disabling retirement from an inheriting app creates a disabled app
override, so a later customer check does not enable it again. Policy changes, directory
changes and switches between override and inheritance invalidate old cleanup authorization.
Repeated opt-out and return-to-default cycles create new revisions and schedules; old
forms and queued jobs cannot regain authorization. Removing an application, saving an
override without enabling automation, or switching to a combined policy revokes its
inherited schedule. Customer-wide disablement shows inheriting applications as off,
without raising a separate review warning for each application.

Policy changes reconcile schedules immediately. The worker reconciles new applications
and other saved-state changes at most once a minute. An inheriting application awaiting
its first schedule displays **Follows the customer default; first check pending**, without
a review warning. This is a display status only; cleanup cannot queue or delete anything
until reconciliation creates an authorized application schedule.

The worker checks up to ten due applications per schedule type per tick, sharing successful
reference reads within that batch and customer only. Failed reads stay cached within one
application's preview, but the next application retries them. When no targets are eligible
and a target is blocked only because app or reference state is unknown, the schedule shows
**Blocked** with the actual error (including a missing ESP permission), and retries within
one hour or its configured interval, whichever is shorter. Authorization, replacement
verification and deletion limits still apply to retries.

Scheduled previews and reviews for enabling automatic cleanup skip Graph reads for locally
excluded entries (such as retained, too-young, protected or shared versions). The explicit
**Check versions & protections** action scans all versions, including retained and too-young
versions, while keeping automatic cleanup's replacement and eligibility checks. It only
reports protections; it does not enable cleanup. Manual deletion previews also retain their
full reference scan. Enabling automatic cleanup repeats the same optimized review mode
that the operator approved, keeping its revision checks consistent.
Approval and deletion use fresh reads; cached scheduling results never authorize a write.
Enabled customer defaults and application Intune overrides also mark the Enrollment
Status Page read permission as required by the retention feature.

The page shows whether retirement is off, scheduled, blocked, or found no eligible
targets. Loading the page itself reads saved status only. Unknown live state blocks deletion.

An existing combined application policy is identified explicitly. Reviewing a separate
Intune policy uses the existing independent retirement workflow. Global local cleanup
never deletes Intune objects, even when the legacy default offers them for reviewed cleanup.
Operators can also open **Customer Intune retention default** from **Automation →
Retention & cleanup**. Access is limited to customers they manage; viewers cannot change it.

## Cleanup history

Open **Applications → Retention & cleanup → Cleanup history** for the selected customer. Viewers,
operators and administrators with customer access can see when package files,
Intune apps, previous-version assignments or application profiles were removed,
why they were selected, who authorized the action and whether it succeeded,
was protected/skipped or failed. Filter by kind, outcome, application and UTC
period; page through items and review distinct-item counts, recorded occurrences
and known bytes freed. Date filters use the last-seen time; occurrences are the
retained lifetime totals for matching items.

The journal keeps up to 365 days since last occurrence and 10,000 items per
customer. Repeated identical skips or failures share one item with first/last-seen
times and an occurrence counter capped at 1,000,000. Different reasons or rules
produce separate items. Skipped/failed items together use at most 25% of the item
ceiling (2,500 by default); their oldest last-seen items are evicted before any
confirmed deletion when space is needed. Shared-folder bytes are counted once. Unknown sizes remain labelled as not measured. A failed
remote request is recorded as uncertain until a successful retry reconciles it.
Profile removal retains package files and Intune apps; handover alone is not a
deletion. Retention selection and schedules are unchanged.

**History before this release is incomplete.** A bounded, idempotent first-start
backfill reuses confirmed lifecycle entries and the last storage run where
ownership is known. Earlier overwritten storage runs, unconfirmed outcomes and
missing file/policy details cannot be recovered. See [Cleanup history](CLEANUP-HISTORY.md)
for coverage, limits, the read API, backup behavior and gaps in earlier records.

## Server maintenance

Maintenance starts **off**, including on upgrade. Its defaults retain the three newest
verified upgrade backups and every backup younger than 30 days. Completed release staging
has a seven-day minimum age. Automatic maintenance runs daily while the service is idle.

Use **Scan now** to measure usage and see eligible, kept, and unresolved folders in the
tab. Saving a policy requires reviewing a fresh scan and acknowledging future deletion
when automatic cleanup is enabled. **Delete folders** opens a separate confirmation for
the current eligible set. Policy, update-state or filesystem changes invalidate approval.

Managed locations are `data/backups`, `data/private/platform-updates`, and recognized
legacy release staging folders under the configured Windows staging root. Arbitrary temporary files
and loose ZIP archives are not deleted. Scans happen on request or during enabled
maintenance, rather than on every page load.

Verified deployments now record completion receipts for their backup and recognized
legacy staging folder. Independent updater folders use their bound request and completed
state. Maintenance keeps the current rollback backup, the current updater's evidence,
and every folder without verified completion. An unresolved platform update blocks
maintenance. Junctions, symlinks, redirected ancestors, missing evidence, and changed
folder fingerprints are rejected. Deletion is restricted to direct children of the
managed roots and is audited.

Open **Review legacy folders** to consider accepting completion evidence for older
backups and staging folders. Review identifies the managed roots, qualifying folders,
and reasons other folders are excluded. The current platform deployment time must be known.
An unresolved update, current rollback backup, unrecognized name, or redirected path
prevents acceptance. Accepting a folder records the operator's decision in its completion
receipt and the audit log. The next scan applies the usual count and age rules.

### Database maintenance

Enabled server maintenance takes one online SQLite snapshot per day. A worker
thread compacts a consistent snapshot that includes committed WAL data.
Snapshots go to `data/backups/database` by default. Custom snapshot folders must
be under the data directory and outside `data/private`, which platform rollback
restores. The configured backup count applies independently to SQLite snapshots
and upgrade backups. A failed snapshot leaves the previous backups available.

Automatic server maintenance must be enabled for pruning. Database maintenance
then reclaims unreferenced image assets and expires audit history only if a
snapshot succeeds in the current pass or the last successful database backup is
at most 26 hours old. A snapshot failure always skips pruning for that pass. The
**Database & audit** shows the last snapshot and why pruning is paused. Audit history expires after
365 days by default. The maintenance policy API accepts `auditRetentionDays`
from 30 to 3650. Audit evidence used for signer trust, removed-profile labels or
unchanged-build decisions is retained, along with
unread audit input for enabled notifications. Image assets remain available
as long as any stored snapshot references them.
