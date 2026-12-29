# FLYTIMP 0.46.1

[Documentation home](README.md) · [Application sources](APPLICATION-SOURCES.md) · [Platform updates](PLATFORM-UPDATES.md)

This patch release corrects source-read failure classification and platform-update history, and hardens quota scope and catalogue clock handling for callers outside normal server operation. The fixes run on the server or its PowerShell bridge and cause **no package rebuild wave**, content refresh or assignment change.

## Why this release

Review during the 0.45.2 program found cases where source reads reported the wrong cause or lost the original error, and identified quota-scope and catalogue-clock hardening for callers outside normal server operation. A completed platform update could also remain the current operation after a newer installation superseded it. Those fixes did not ship in 0.45.2 or 0.46.0; this release brings them forward with the follow-up corrections from review.

## Source and platform fixes

### Certificate trust failures

Some certificate verification failures previously appeared as generic network failures and received retries. The source client now derives its trust-error set from the failure catalogue: it covers all 28 X509 verification codes exposed by the bundled Node.js 24 runtime, with 27 classified as certificate configuration failures and one, `OUT_OF_MEM`, as transient verifier resource exhaustion. Certificate failures receive no request retries or outage-circuit penalty. The catalogue also covers the hostname-verification error and the bridge's certificate-trust fact.

### PowerShell source failure evidence

When the bridge gathered facts after a failed source read, an unexpected response or header type could cause another error and hide the original failure. Fact collection now runs best effort: the bridge keeps the original error and any facts it could obtain, so an administrator sees the source failure rather than a secondary diagnostic error.

### Credential quota holds

Quota scope is hardened for callers that vary representation headers such as `Accept` while using the same credential. Holds now depend on credential headers and credential identity, so those callers cannot bypass a hold by changing representation headers. Normal server operation is not expected to change: credentialed metadata reads and worker hold checks already use the same representation headers. Other credentials keep their separate quota scope; response sharing still distinguishes representation headers.

### GitHub download failures

Previously, generic source configuration errors could hide a GitHub outage or download interruption. Connectivity and HTTP failures now carry their source codes, actual HTTP status where available and supporting facts, so classification can distinguish permission problems, quota limits and outages. Interrupted response streams retain transport classification. Local staging failures such as a full disk or denied file access keep their local error and do not receive upstream transport retries. If closing an HTTP response body also fails, the original HTTP status and its classification survive; a valid redirect can still continue.

### Catalogue clock hardening and Evergreen coverage

The catalogue now passes its clock to the default upstream client, hardening clock handling for callers that construct the catalogue without a shared upstream client. Previously that default client used a separate clock. Normal server operation is not expected to change: the server already supplies a shared upstream client created with the same clock. Evergreen still performs HTTP inside PowerShell: its exception reports can establish discovery holds once the profile has a known source host, but those internal requests do not gain the Node client's request-level pacing or retries.

### Superseded platform updates

A completed platform update could remain the current operation after a newer installation superseded it. When the running version is newer than that operation's outcome and matches the installed release manifest, reconciliation now moves the completed operation to update history and records `platform.update.superseded` in the audit log. Pending work and an installation in progress prevent retirement; the original outcome and history remain available without an administrator clearing the record.

## Repository

A shared contributor guide (`AGENTS.md`, `CLAUDE.md` and `.claude/agents/`) was added to the repository and is not part of the release package.

## Packaging

None of the 28 `buildKeySourceFiles` changed relative to `v0.46.0`: SHA-256 and direct byte comparisons confirm that all 28 are identical. Existing packages stay current; this release causes no package rebuild wave, content refresh or assignment change. Compared with 0.45.2, the same ten inputs differ and eighteen remain identical, as documented for [0.46.0](RELEASE-0.46.0.md#packaging-and-the-rebuild-wave). The source-failure catalogue and server-side bridge changes are outside the build-key inputs and do not change generated endpoint content.

## Limits and what was tested

No endpoint script or generated package content changed. See the [0.46.0 endpoint limits](RELEASE-0.46.0.md#endpoint-acceptance). Fresh-server upgrades and downgrades remain unverified.

## Upgrading

Upgrading from 0.46.0 is migration-free and adds no stored configuration fields. The updater uses the existing history and audit formats for superseded operations. No package rebuild, content refresh, assignment change or manual repair step is required for this release.

## Downgrade note

Downgrade to 0.46.0 is possible without a data migration. Existing update history and audit records remain in their existing formats. Downgrading restores the earlier source-read behavior and completed-operation handling; it does not change package build-key inputs or cause a rebuild wave. A live downgrade was not performed for this release.
