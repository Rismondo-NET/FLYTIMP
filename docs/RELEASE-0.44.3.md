# FLYTIMP 0.44.3

[Documentation home](README.md) · [Published content](CONTENT-REFRESH.md) · [Platform updates](PLATFORM-UPDATES.md)

Published-content assessment now accepts a helper that completed successfully before Node delivered its exit callback. A busy parent could previously process the deadline first and report a timeout even though the helper had already exited.

MSI property validation also stops traversing vendor tables once every requested property has a known classification. Azure CLI previews were exceeding the deadline while scanning thousands of rows for already-classified properties. Database readability and transform validation still run; unresolved properties still require the complete bounded scan before they can be reported unrecognized.

## Helper deadlines

- Deadline enforcement records a timeout when it terminates a still-running helper. An already-exited helper's buffered result remains eligible for normal JSON validation.
- The process deadline ends when the exit event arrives. Oversized output remains a failure even if the helper has already exited.
- The assessment cache revision invalidates earlier claims and retries them through the existing five-publication scan budget. The five-minute cadence, 60-second deadline, fingerprint normalization and build keys are unchanged.

This patch includes the retained-icon, GitHub installer replay and PowerShell fingerprint performance corrections described in [0.44.2](RELEASE-0.44.2.md). Missing retained installers, deleted builds and changed source identities still require a current build; assessment does not fabricate evidence or publish packages.

## Verification and limits

The 0.44.2 correction still allowed timeouts during MSI table traversal. Installed-server verification remains separate.
