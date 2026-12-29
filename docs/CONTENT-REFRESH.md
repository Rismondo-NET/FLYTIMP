# FLYTIMP · Published content and catalogue changes

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

An application can be up to date by vendor version while its published package still
uses older detection, requirements or installation logic. The application overview
shows the content comparison. Update health → Published content lists each affected
Installation or Update-only publication, its reason and when the difference was first
observed. Home shows at most one item per customer: rebuilt packages that are ready for
review, or otherwise detection and requirement differences whose rebuild an operator has to
queue. See [Automatic rebuilds](#automatic-rebuilds).

Detection scripts are published with their original file bytes, including the encoding preamble and any Authenticode signature. After a new upload, FLYTIMP checks the detection rule's script hash, signature setting and process bitness in Intune. An Update-only publication also has to confirm its own update eligibility script, its execution account and its Boolean comparison. **Find upload** and automatic upload recovery verify those rules before adopting a committed app, including one created from a retained older build. A current upload receipt requires an exact match even after a worker restart. An app found from historical notes or an older receipt can also be recovered when the historical encoding was equivalent. Missing build hashes or an unconfirmed rule keep an uncertain upload in recovery.

Older publishers converted the detection file to UTF-8 text during upload. Published content compares the verified retained file with that historical encoding when the publication has no confirmed script hash. An unsigned ASCII-only detector can run identically after the UTF-8 preamble is removed. Changed signed bytes or a missing preamble on a detector containing non-ASCII text count as a detection difference. Missing or unreadable retained bytes leave that comparison unknown. This historical assessment uses local evidence. The existing content refresh review and customer policy govern in-place replacement, and activation verifies the live rule before recording the new content.

Attention counts only publications that can still deliver to devices: the newest
publication in each Install and Update-only line, reviewed assignment inheritance
sources, and publications whose cached inventory assignments are present or unknown.
The reviewed source remains the app that holds the assignments, even if a newer app
was uploaded. A missing, incomplete or unusable inventory snapshot, missing app or
unknown assignment state stays in scope. Deleted local publications and publications
from another customer directory are excluded from content rows, even when a retained
relationship names their app. A snapshot older than the existing 24-hour reporting
evidence window also counts as unknown; the exact 24-hour boundary remains usable. This
comparison does not make an extra Graph request.

Local profile dependencies, publication dependency configuration, recorded
supersedence handovers and installer-family links, version-transition relationship
journals and saved configuration snapshots provide one-hop target evidence. Links
from a known live local source count only when it delivers in its own right: a line
head, an assigned app in fresh inventory, a reviewed inheritance source, or an app
with unknown assignment state. A publication kept in scope only because it is a
target does not keep its own targets in scope; retained handover chains are not
transitive. Retained relationship rows whose source is not represented by a known
live local app are treated conservatively as unknown source evidence, including
parent-direction rows.
Saved configuration inspections retain Graph relationship rows in `live.raw.dependencies`,
including dependency and supersedence targets and parent-direction relationships.
The reader uses the newest snapshot that captured relationships among the five newest
snapshots for each live app in the current customer directory. Creation time falls
back to collection time, then stored update time; insertion order breaks ties.
A successful empty collection replaces older positive evidence. If the newest
collection failed (`live.unavailable.dependencies`), the bounded search can use an
older captured collection. If none of those five captured relationships, targets
from that app are unknown. For a known local source this unknown evidence applies
only when the source delivers independently; a retained row with an unknown source
remains conservative evidence. Unknown target scope means no live publication in
the current customer directory is excluded because its assignments are empty.
Publications with detection or requirement differences remain eligible
for Home attention and bulk refresh review. A known inactive local source cannot
propagate this unknown evidence. Apps with no retained inspection provide no snapshot
evidence; relationships never captured locally remain undiscoverable here.
Profile dependencies have no version-specific source and remain evidence from the
profile's live line head. Both auto-install
and require-already-installed dependencies remain delivery evidence. Unsupported
relationship types with a target keep that target in scope as unknown; a retained
link without an expressible target keeps all live publications in scope as unknown.
An installer-family link to a deleted predecessor whose local record retains an
app ID in the current directory (or has no recorded directory) contributes only
that app ID as target evidence. The deleted publication itself remains excluded
from content rows. A missing predecessor record, missing app ID or predecessor
from another directory yields unknown target scope and conservatively keeps all
live publications in the current directory delivering.
Positive retained one-hop relationship evidence is conservative: deletion or replacement
outside FLYTIMP may leave it in scope until local evidence catches up. Relationships
created externally and never captured locally cannot be discovered by this local
comparison. An unassigned app alone is not proof that dependency installation is
impossible; the closed group describes the retained evidence, not a live Graph
guarantee.

An Intune app keeps its architecture. When its profile now builds another one, the row of the
app says so and offers no rebuild. Its state, reason and place in the counts stay the same.
**Publish rebuilt package** lists such an app, but it cannot be selected, because the package
needs its own Intune app through **Deploy to Intune**. The same applies to an app with another
installation context or other source settings. If every listed app needs its
own Intune app, the dialog gives the reason and **Open application**. For an app whose
retained evidence is incomplete, the row names that reason instead.

Superseded publications with positively known empty assignments appear in a collapsed
group labelled **Not delivered to devices; no refresh needed.** Bulk refresh reviews
exclude them. To review them explicitly, open the rebuilt package under **Packages**
and choose **Publish package**. The **Publish rebuilt package** review shows them
unchecked and allows explicit selection. Application content status and the Content tab count
only delivering publications as behind or unknown.
Assessment coverage still includes these publications; its count describes evidence
coverage, not the number of publications needing device delivery changes.

## Comparison model

The comparison uses the publication's recorded build and the current catalogue and
generator for **that same application version**. It does not compare an older vendor
version with the latest release. A changed build key is a reason to assess content;
it is never sufficient evidence of changed device behaviour.

Build records already contain script hashes, command lines, installer evidence and a
manifest of package source files. New builds also store optional normalized content
fingerprints. Existing builds receive those fields lazily, without changing their
build keys or calling Graph. Missing evidence produces `unknown`, including when
the publication survives but its build record was pruned. Unknown never means current.
Incomplete fingerprints retry at most once per hour through the bounded assessment
pass; restoring retained evidence can recover the comparison without rebuilding.
The application overview and Update health show assessed and awaiting-assessment counts;
they confirm current content only when every eligible active publication is current.

The expected content is built from the stored release with the reviewed installer rule of
the current catalogue re-applied, exactly as a rebuild would build it; a release discovered
before that rule existed therefore compares and rebuilds as the catalogue now says.
Every build applies the current catalogue rule, including direct builds, rebuilds
and previously queued jobs when they execute after an upgrade; the build key reflects
that rule, so builds and comparisons use the same expected content.

Content refresh also refuses a build with a recorded installer version mismatch. Two agreeing contradictions from EXE file/product versions, MSI ProductVersion, MSIX/APPX Identity version or the download file name block publication and future assignments; unavailable evidence fails open and suspect evidence only warns. A later passing build of the current release clears the source issue automatically, while the older mismatched build remains blocked. Existing app content and assignments are retained until an authorized refresh uses an eligible build. See [source recovery](APPLICATION-SOURCES.md#refresh-and-source-recovery).

When a current build exists, its fingerprints supply the expected content. After a build finishes, published content is assessed on the next control tick rather than waiting for the next five-minute scan. Otherwise,
a bounded background assessment replays the existing generator with verified retained
installer bytes and the current local runtime template. The replay uses a scratch
directory, refuses downloads and installer launches, and does not sign, prepare an
uploadable package, or publish anything. Normal publishing still performs every
integrity, signing and readiness check. Sources needing unavailable cached inputs
require a real current build before a comparison can be completed.

Retained GitHub MSI and EXE installers use the same offline replay when the source
selection and release asset still match. Changed or missing GitHub identity requires
a current build, including assets without a discovered checksum. A configured
icon URL can reuse its checksum-verified retained icon when the source and URL are
unchanged and that build did not use an uploaded icon. Changed or unverified icon
evidence follows the generator's normal installer-icon fallback. Custom sources and
script releases still require a current build. If the helper times out or exceeds
its output limit, the assessment records that cause and stays unknown.

PowerShell fingerprints retain syntax-tree shape and meaningful tokens, including
literal values. They normalize encoding, line endings, whitespace, comments, signature
blocks and property ordering only for named generator data with order-independent
consumers: `FactoryRegisteredProducts`, `identities`, `factoryTargets`,
`FactoryRunningAppPolicy` and `script:FactoryUpdateResilience`. Other embedded literals
stay intact. Annotations remain in the behaviour comparison unless a direct-field
consumer proves they are unreachable; dynamic access keeps every field. Package fingerprints
compare the source manifest, with normalized PowerShell files and original hashes for
other payload files. The encrypted `.intunewin` hash is not used to decide staleness:
encryption randomness and signing timestamps must not cause repeated refreshes.

| Reason | Device effect |
| --- | --- |
| detection | The script or signing policy that confirms installation changed. |
| requirement | Update eligibility changed, or supported architecture or minimum Windows release changed. Update eligibility scripts only affect Update-only publications. |
| commands | Installation or removal commands or installer execution policy changed, including the Update-only command suffix. |
| payload | Installer bytes, executable logic, configuration or other package files changed. |
| cosmetic | Presentation or comments changed while all compared behaviour is equivalent. |

Refreshing an Installation app preserves the custom file, registry and script requirements set on that app in Intune. Refreshing an Update-only app replaces the package's applicability script and keeps the app's other Intune requirements. If FLYTIMP cannot identify which existing script belongs to the package, it stops before activation and asks for a review.

Several reasons may apply. A confirmed difference may coexist with missing evidence
for another artifact; that missing evidence is shown explicitly. “Since” means first
local observation of the current difference, not the date of a catalogue commit or
proof that devices failed from that date.

Assessments run in the background, at most five changed publications per pass, with
five minutes between passes. One pass reuses its generator inputs and comparisons for
both publication kinds. Build lookup uses a SQLite index over customer, profile and
build key. Views read the small indexed assessment records and individual referenced
records; they do not scan build/job histories, read package payloads, run PowerShell,
or call Graph. Directory, publication or settings changes invalidate cached claims.
Finish or cancel queued, running or partial refreshes and building plans before
changing a customer's directory; the API refuses the change while they are unresolved.

The comparison describes content recorded as published by the console. A change made
directly in Intune cannot be reconstructed from local build evidence; live content and
assignments must be checked again during a publication review. Hardware minimums and
Company Portal properties follow the existing Intune configuration service rather
than the package generator; content refresh does not expand that service's scope.

The background scanner performs up to five changed or failed assessments per five-minute pass by default. Server construction accepts `contentRefreshOptions.assessmentBatchSize` from 1 to 50 and `contentRefreshOptions.scanIntervalMinutes` from 1 to 60. Scans yield between publications.

An operator can submit a batch of stale publications with reviewed exact-version rebuild revisions. The response reports a build job or skipped or failed outcome for each publication. Existing current builds can go straight to the ordinary refresh review.

### One-time build key change

The recipe-scoped key changes each package's key once. New build records store the
key version and the installer facts used by the generator. Scoped keys include the
selected catalogue entries, the applicable generator modules and the runtime lock.
Changes to discovery and Intune transport no longer affect package reuse.

Content Refresh re-assesses legacy publications using the same-version comparison
above. A key change triggers assessment. Content with equivalent fingerprints stays
current. Legacy packages remain readable, and rebuild and content replacement for
this migration use the existing operator review flows.

Reuse requires a matching current key and installer
identity. If the source supplies no verifiable identity for the installer bytes,
an explicit build stages and checks the installer again.

## Coordinated refresh

After rebuilding, Publish rebuilt package reviews all stale same-version
Installation and Update-only publications and preselects those marked delivering.
Each publication has its own live review fingerprint. One approval queues a durable
refresh that updates the apps
one at a time through the existing package revision service. The app IDs, assignments,
dependencies and supersedence remain in place. Each activation rechecks the live app
version against the reviewed package version, integrity, readiness, application locks,
rollouts and transitions. Changes during review require another review.

Update health → Published content also offers an application refresh and a bulk
review, **Review and publish**, for several applications that already have current builds. A missing current
build offers the existing rebuild review. Bulk results name each accepted or blocked
application; they never turn a partial result into a success.

Progress retains a separate job ID and outcome for every publication. A failed
publication stops the remaining sequence; completed publications remain applied.
For a failed job that has not recovered, open the stopped publication job to
continue or cancel it, then Continue refresh to resume the sequence. After a lost
activation response, cancel the refresh and start a new review. A failure before any job was queued needs cancellation of the
remaining refresh and a fresh review. Cancellation does not reverse completed updates.
Accepted jobs are recovered by their durable request IDs after a lost queue response.
Pending and partial refreshes protect their builds and applications from cleanup.

Operators and administrators can review and approve refreshes in their own customer
scope; viewers can inspect progress. Every approval, continuation, cancellation and
publication result is audited.

## Content refresh policy

An administrator selects Content refresh in Update health settings. The platform
setting supplies the default; a customer can override it or reset to inheritance.
The setting is independent of Remediations and the issue-based Fix workflow.
Existing settings inherit **Approve first**. Older clients that omit this optional
field preserve a customer's existing override.

- **Off:** comparisons and Home attention remain available; no new refresh starts.
- **Approve first (default):** an operator reviews the same-version content and
  approves the selected publications, individually or across several applications.

Automatic content refresh is not part of 0.41.1. The API refuses `automatic`; a
stored value of `automatic` reads as **Approve first**. Every content change
requires an operator review. Automatic refresh remains withheld until it has bounded
post-refresh outcome measurement with pause and proof of detection equivalence
bound to both fingerprints.

An in-place refresh affects all existing assignments of the app at once; it cannot
refresh just one pilot ring of that app. Readiness, live version, locks, rollout and
transition guards remain required for operator-approved refreshes.

Refresh operations are durable, directory scoped and audited. Notifications offer
Published content needs review, Published content refreshed and Published content
refresh needs attention through the existing destination, selection, digest and quiet-hour
settings. Existing notification selections are preserved; new event types can be
selected in notification settings.

For a detection-class Update health issue whose published detection is behind,
the issue says: “The published detection predates the current catalogue; refreshing
the content is expected to fix this.” It opens the same application refresh instead
of proposing a separate publication-only fix. Fresh device reports are still needed
to establish recovery; publication success alone does not establish device detection.
Detection issues defer when any Install or Update-only publication of the same application version has assessed detection behind, and the drawer identifies that publication kind.

A live-version refusal is recorded as Needs review and never activates that
publication. Other independently reviewed publications continue. A staged update
uses the revision service to confirm cancellation before continuing; uncertain or
already-active content stays stopped for Continue or Cancel recovery. Once all
other publications finish, the operation remains partial until the refused items
receive a fresh review.

Background assessment reads the existing build-key inputs asynchronously and pages
publication records through the index, ten at a time. It yields to the event loop
between every publication, including unchanged records, and reuses an application
version’s build-key calculation within the pass. The configured assessment budget applies across customers. A release rebuild that changes only
the verifier support script is a payload difference: it remains visible, adds no
Home detection/requirement attention and requires approval. Comments and whitespace
with equivalent generated logic are cosmetic.

The 60-second helper deadline terminates a still-running process. If the helper has
already exited while Node is busy, its buffered output is processed normally instead
of recording a false timeout. Oversized output still fails validation. An assessment
cache revision causes previous comparison claims to be retried through the same scan
budget, without changing build keys or fingerprint normalization.

MSI property validation stops inspecting further tables after all requested properties
have known classifications. It still validates the database and applies transforms.
Unknown properties retain the bounded full scan needed to report an unrecognized
property; per-user structural checks remain independent.

Windows startup uses normal process priority for the HTTP server and its helpers.
Existing background startup tasks are corrected at server launch. Normal or higher
priority is preserved; the helper deadline and scan cadence remain unchanged.

Preview installer SHA256 results are reused only while read-only handles keep those
exact files immutable. Every copied installer receives its own byte hash and retains
all integrity comparisons. Generated scripts, other algorithms and paths through
reparse-point ancestors keep fresh hash checks. Handles close before scratch cleanup.

## Limits

- Content views use keyed build-existence checks without decoding build records, but
  still assess each row's epoch, publication, recipe and effective-settings fingerprint,
  so very large publication lists remain proportionally slower.
- After a lost activation response, cancel the refresh and start a new review;
  Continue refresh does not yet reconcile a recovered publication job.
- Many simultaneous manual reviews are not globally throttled.
- A stale publication for an older vendor version than the current one is rebuilt
  from the release its own build retained, so the package has the publication’s version.
  The build fails visibly if the vendor no longer serves that installer or the
  application’s source settings changed since; then publish the current version.
- A detection fix that was proposed, approved or queued before the content assessment
  confirmed catalogue lag is retired (or its publish job refused) with the reason
  `published-detection-behind`; the reviewed content refresh owns that repair.

## Automatic rebuilds

**Update health → Settings → Rebuild outdated packages** has two values. A customer can
override the platform default. Without a saved value, **Automatic** applies.

- **Automatic (default):** when the scheduled update check of an application finds nothing new,
  it rebuilds the published version if that package is outdated. The check runs once in each
  update interval, 24 hours by default.
- **Only when I ask:** outdated packages are listed. An operator queues them with **Queue stale
  rebuilds**. Automatic updates and update health fixes still build what they need.

The rebuild is the same build that **Queue stale rebuilds** queues. The rebuild itself uploads
nothing. Replacing published content with its package is a reviewed step, unless an automatic policy
of the customer already covers it: the upload of a missing deployment, or an approved or automatic
update health fix.

Automatic updates do not count on a rebuild. For a newer version or a missing deployment they use a
matching finished package at once. When a build is needed, they queue their own job, also while the
rebuild waits or runs. Both jobs share the build queue and the limits of the download host, and in rare cases one
package is downloaded twice. Update health proposes no new fix by itself while a build of the
application waits or runs; it decides again afterwards.

The check makes one attempt to rebuild each package, whatever its result. New package inputs are a new
package; another download address alone is not. Automatic updates, update health fixes and operators
can still build the same package. The check rebuilds nothing when a deployment has a newer version than
the source, when any other job of the application waits or runs, or while an open source issue, a
deployment or an update health fix concerns it. The list can still say **Rebuilds at the next scheduled
update check** then; the rebuild follows at a later check.

The list shows one of three facts for each outdated publication that reaches devices:

- **Rebuilt, ready for review:** a current package is recorded, and no cleanup has removed its
  files. The review checks the files themselves.
- **Rebuilds at the next scheduled update check**, or **Being rebuilt** while its build waits,
  runs or is not compared yet.
- **Rebuild needed:** nothing happens by itself. This applies after the automatic attempt, with a link
  to a build that failed, and to applications whose updates are off, paused or not built
  automatically.

An app that keeps the former architecture of its profile gets none of these facts and is not part of the
rebuild and publish reviews: the package of the profile needs its own Intune app. The list says so.

With content refresh **Off**, the check rebuilds no outdated package and the list shows none of these
facts. Automatic updates and update health fixes still build what they need.

## Bulk rebuild API

In **Update health → Published content**, choose **Queue stale rebuilds** to review up to 50 stale publications that need packages. Select the exact versions to queue and review each result. The job history tracks builds. Replacing published content remains a separate reviewed operation.

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `POST /content-refresh/queue-stale-rebuilds` accepts `{rows: [{publicationId, revision}]}` with 1–50 rows. Use the exact-version `GET /recipes/:id/rebuild-preview?version=...` revision (64 characters) for each reviewed publication. The 202 response is `{results: [{publicationId, status, jobId?, reason?}]}` in request order. Status is `queued`, `reused`, `skipped` or `failed`. Missing, foreign and non-stale publications are skipped with the same message. The service rechecks staleness and the rebuild review, deduplicates the same profile/version within a request, and queues the existing build workflow. Use the separate reviewed Content Refresh operation to replace published content.
