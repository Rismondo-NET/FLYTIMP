# FLYTIMP · Cleanup history

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Open **Applications → Retention & cleanup → Cleanup history** and select a customer. Viewers, operators
and administrators with access to that customer can read the history. The page
lists newest items first, with application/profile, version, build or folder,
Intune app or assignment ID, timestamp, selecting rule, saved policy, authorizing
actor/job, automation status, outcome and known bytes freed. Application links
remain available while the profile exists. Removed profiles retain their saved name.

Filter by kind, outcome, application and UTC date range. The initial period is the
last 30 days. Paging uses 50 items; the read API accepts up to 100. Summary outcome
counts are distinct retained items, across all pages, plus a recorded-occurrences
total. Dates filter the last occurrence (`at`); the occurrences total includes
each matching item's retained lifetime observations, not just observations within
the selected period. Known bytes count confirmed deletions once. Skips show the
protection or state-change reason. A failed remote request says when its deletion
outcome is uncertain; it is not presented as confirmed deletion. A later successful
retry adds its own completion item.

Local file cleanup includes the package folder and bundled installers. A shared
build reference can be removed while physical files remain, freeing zero bytes.
Global cleanup assigns a folder's physical bytes once, to its first build reference;
other references record zero, including references belonging to another customer.
This prevents double counting, but is not a division of shared space among customers.
File counts are measured immediately before deletion; at most 20 relative file
names are retained. Intune object deletion and assignment retirement have no local
size measurement. Profile removal records zero bytes and retains packages and
Intune apps. Handover moves configuration and is not reported as an app deletion.

The journal covers reviewed and automatic retention, hourly/pressure package cleanup,
direct local file and Intune app removal, application profile removal, and previous
version assignment retirement. Unowned server output cannot be attributed to a
customer and remains in the existing aggregate storage-run evidence. Previews
alone do not add history. Executed cleanup
reviews and scheduled checks record protected targets as skipped. Other configuration
edits, endpoint uninstalls, report/user/ring removal, and server backup/staging
maintenance retain their existing audit mechanisms and are outside this journal.

## Durability and limits

Confirmed deletion records in `cleanupHistory` are immutable apart from bounded
expiration. Identical skipped and failed observations coalesce into one item using
customer, directory, kind, target, outcome and a hash of the normalized reason and
rule. Run/job IDs and timestamps do not create new items. Different reasons or
rules remain separate. Normalization redacts sensitive fragments, applies Unicode
normalization and collapses whitespace. The item keeps `firstSeenAt`, the last
occurrence in `at`, and `occurrences`, capped at 1,000,000. Context, actor and
approval describe the last occurrence. For example, hourly checks of one protected
folder for 30 days produce one item with about 720 occurrences.

The journal keeps at most 365 days since last occurrence and 10,000 items per
customer, whichever limit is reached first. Skipped and failed items together
occupy at most 25% of the item ceiling (2,500 by default; rounded down). Capacity
pruning removes their oldest last-seen items before any confirmed deletion. Only
when no non-deleted items remain does capacity pruning remove the oldest deletion.
Age expiration removes expired non-deletions before expired deletions; both classes
obey the age limit. Older items are invisible immediately after expiration and
pruned on writes, startup and hourly service maintenance. A new observation after
its previous item expires starts a new first-seen time and counter. Limits are
centralized in
`cleanupHistoryLimits` in `server/cleanup-history.js`; embedding/test options may
override days and lower the item ceiling. There is no history editing/deletion API.

Successful local, Intune and profile removals write the history in the same SQLite
transaction as their deletion bookkeeping. The filesystem and Graph cannot join a
SQLite transaction. Assignment retirement writes an item immediately after each
confirmed remote response, so a later partial failure preserves the earlier items.
A blocked retirement records its reason even before individual deletion begins.
Journal failures log a short server error and do not fail cleanup or undo its
bookkeeping. A process crash between the external deletion and the local record,
or a journal write failure, can leave a gap. Nothing in this feature changes
cleanup selection, authorization, locks, protections, or schedule intervals.

The page always states **History before this release is incomplete**. First-start
backfill reads at most 1,000 legacy lifecycle jobs in primary-key batches, considers
at most 10,000 items, and examines only the last storage run and a bounded sample
of 2,000 builds for folder ownership. It only imports confirmed lifecycle entry
completion and recorded storage outcomes; a paused job is not evidence of a failed
DELETE. Per-item file names and policy snapshots were not consistently recorded.
Unknown ownership and earlier overwritten storage runs cannot be reconstructed.
Run-wide byte totals are never copied onto each folder. Stable item identities and
a migration marker make retry and repeated startup idempotent and non-destructive.
Replaying the same legacy failure does not increment its observation counter.
Older records without observation fields read as one occurrence first seen at
their recorded timestamp.

`GET /api/tenants/:tenantId/cleanup-history` accepts `kind`, `outcome`, `application`,
ISO `from`/`to`, opaque `cursor`, and `limit`. The customer comes from the existing
authorized customer router. SQL indexes cover customer/time and customer/application/
time, with separate customer/time indexes for deletion and non-deletion pruning.
Cached per-customer counts avoid rescanning the journal on each write. History
requests never scan lifecycle jobs, builds, publications or storage runs. Summary queries operate only on the bounded customer journal. Descriptive
fields are allowlisted and length-limited; credentials, Graph bodies, assignment
settings, command lines, installer URLs and absolute artifact paths are excluded.
Credential-like error fragments are redacted and browser text is escaped. After a
customer-directory change, old item details and application choices are hidden,
matching the existing lifecycle-history protection; stored evidence is unchanged.

Database backups and restores include the record kind without a new export list:
`tools/Deploy-Release.ps1:58` copies the database and WAL, and
`powershell/Platform-UpdateSupport.ps1:91` restores those same files.
The release-integrity registry explicitly treats it as a runtime journal, like
`storageRun`, so append/prune/backfill does not count as a release configuration
change. Only the generated `cleanup-history-v1` backfill marker is treated as
runtime migration bookkeeping; all other migration evidence remains protected.
Portable profile exports contain
configuration rather than customer event history (`server/portable-profiles.js:79`)
and remain unchanged. Restoring an older database also restores its older
history; it does not preserve journal entries written after that backup.

## Earlier records and automatic cleanup

Before 0.41.1, lifecycle jobs could show individual items, but there was no combined customer history. Earlier records may lack the application name, file list, policy details or actor. A recovery snapshot alone does not establish that an item was deleted.

Cleanup history groups repeated observations from server storage cleanup
(including before-build pressure cleanup), automatic retention, reviewed/paused
lifecycle cleanup, assignment retirement and Intune app removal. Deletion selection
and scheduling are unchanged.

Catch-up assignment removals use the rule text `Previous-version assignment retirement (catch-up); inheritance policy <id>` and retain the older Intune app object.
