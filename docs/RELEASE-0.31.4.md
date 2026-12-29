# FLYTIMP 0.31.4

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Branding and Login policy previously required their separate Save buttons; Continue could advance while leaving form edits unsaved. Both steps now use **Save & continue**, which validates and persists changes before advancing. Failed saves remain on the step with inline errors, and duplicate submissions are prevented. A policy that disables the current login method still requires signing in again before resuming setup.

The global rule that removed first-column table padding is removed, restoring the normal cell inset. Platform updates now explains how to create a repository-scoped GitHub token and configure it for the Windows SYSTEM tasks. See [private GitHub access](PLATFORM-UPDATES.md#github-access).

Invalid timeout settings keep the form open.

Authenticated private GitHub updates were not tested.
