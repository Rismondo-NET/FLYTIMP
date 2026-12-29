# FLYTIMP 0.44.4

[Documentation home](README.md) · [Published content](CONTENT-REFRESH.md) · [Platform updates](PLATFORM-UPDATES.md)

Published-content previews could still exceed their deadline after the earlier fingerprint and MSI corrections. The Windows installer had inherited Task Scheduler's default background process priority.

New installations register the interactive HTTP server at normal priority. On startup, existing Windows installations correct inherited priority below normal before starting workers and helpers; normal or higher priority is preserved. Importing the application for embedding or tests does not change process priority. This does not raise the server above normal or change assessment cadence, budget or deadline.

## Retained installer integrity

A preview hashes each retained, staged and generated installer copy once, then holds a read-only file handle that prevents writes, deletion and replacement while its digest is reused. Each physical copy receives its own actual SHA256 calculation, and all existing integrity comparisons still run. Generated scripts, other files and other algorithms retain their usual fresh hash checks.

A pathname passing through a junction or other reparse point is not cached, including when the reparse point is an ancestor directory. Such paths keep fresh hashes because a held target file does not pin an ancestor junction. Handles close before preview cleanup, including failures.

The assessment revision retries earlier claims through the existing five-publication budget. Fingerprint schema, normalization and build keys are unchanged by these preview corrections.

## Verification and limits

Installed-server verification remains separate.

This patch includes the corrections described in [0.44.3](RELEASE-0.44.3.md) and [0.44.2](RELEASE-0.44.2.md). Missing retained media, absent manifests and removed recipes remain unknown until usable evidence is available. Assessment does not publish or assign Intune content.
