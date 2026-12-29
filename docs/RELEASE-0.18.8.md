# 0.18.8 — Clear application removal blockers

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Removing an application is refused while work for it is unfinished. The refusal named internal record types, for example "Finish or cancel the application's deploymentFlow work first", and did not say where that work could be finished or cancelled.

- Each blocker is now described in operator terms and names where it is resolved: guided deployments, jobs, update-ring rollouts, version transitions, application set campaigns, MSP bulk operations, automation API jobs, desired-configuration changes and Intune configuration changes.
- The removal dialog offers a direct action for each blocker. **Open guided deployment** opens its progress, where it can be continued or its remaining steps cancelled. **Open job** opens the job details. Other blockers open the page that manages them.
- The removal rules are unchanged: work that is running, queued or needs attention still blocks removal, and removal still retains builds, Intune publications and audit history.
