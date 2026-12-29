# FLYTIMP 0.45.2

[Documentation home](README.md) · [Assignment controls](ASSIGNMENT-CONTROLS.md) · [Jobs and clearing failures](MANAGEMENT-AND-UPDATES.md#clear-failed-jobs)

This patch release fixes inherited assignment confirmation when Graph adds or omits null fields and makes the Jobs pane faster. It causes no package rebuild, republish or content refresh.

## Intune assignment confirmation

Confirmation previously compared a fingerprint of each assignment that included fields whose value was null. Microsoft Graph started returning one more null field, `inUseSettings`, in Win32 app assignment settings. A plan saved before that change could no longer match a later read of the same assignment. The job failed with "Intune has not confirmed the inherited assignments" even though the source and destination assignments were identical.

Confirmation now compares assignments ignoring fields that are null or missing. A non-null difference still prevents a match: notification setting, install timing, group, filter, intent, or an extra or missing assignment. The console recomputes expected values from the saved plan, so older plans match too. The data written to Intune is unchanged.

Retirement and hand-over proofs, assignment sweeps, restore read-back and version transitions use the same comparison. They accept only null-only differences; other differences still stop confirmation.

Failed copy-assignment jobs that ended with this message can heal on their own within 30 days of the job, including jobs that were dismissed. The healing check itself is read-only: it reads the assignments, never overwrites them and preserves dismissal. When the read matches the saved plan, the job succeeds, the console marks the publication inherited and carries on with the follow-up the update line is configured for, exactly as for any successful job: it advances the source to the new version and either queues the removal of the previous version's assignments, when the policy retires them, or queues the hand-over. Those follow-up jobs change assignments in Intune. Later inherited publications are no longer blocked by the earlier failure.

The job dialog now shows **Differs in: ...** to name differing field paths. It shows paths only, never values.

## Jobs pane

**Details** opens at once from the loaded jobs. When it needs more detail, it fetches only that job instead of reloading the whole customer state first.

**Dismiss failed job**, **Clear failed jobs** and **Restore** update the lists immediately and refresh only the attention list instead of reloading the whole console. The attention list and other reload calls no longer re-read whole data sets inside loops. On the test customer pinned in `test/console-reload.test.js` (20 recipes, 50 jobs, 20 source issues), one attention call now reads jobs once and subscriptions once; 0.45.1 read jobs 31 times and subscriptions 40 times. Page data keeps the same shape.

Dismiss and restore replies gained fields, including job rows with new `updatedAt` values, `dismissedBy` on dismissal and server-computed attention flags. The browser uses these replies instead of guessing the resulting state.

## Packaging

No packaging input changed from 0.45.1: all 25 `buildKeySourceFiles` are byte-identical, and nothing under `powershell/` or `catalog/` changed. This release causes no package rebuild, republish or content refresh.

## Upgrading

Upgrading from 0.45.1 adds stored fields only: a comparison fingerprint and the source assignment rows on new assignment plans, a bounded list of differing field paths on assignment confirmation records, comparison fingerprints on publications and the expected assignment rows on automatic retirement jobs, and original source assignment rows on new sweep checkpoints. The extra dismiss and restore fields are API reply fields and are not stored. One behaviour changed: a job that heals now keeps its dismissal, where 0.45.1 cleared it.

Old sweep checkpoints that hold only hashes stop safely and capture fresh proof on the next six-hour cycle. After installation, affected failed copy-assignment jobs (dismissed ones too, up to 30 days old) are confirmed by the read-only healing check and then carry on with the follow-up described above without operator action, so a customer that retires previous versions can see assignments removed from an older app version shortly after installing. Healing of an affected job has not yet been observed live.

## Downgrade note

The database opens without errors after a downgrade to 0.45.1. That version compares assignments the old way, so assignment confirmation, hand-over, retirement and sweep proofs would fail again on null-only differences until this update is reinstalled.

## Known limits

**Differs in** can name a wrong field when two or more assignments change at once. This affects the diagnostic only. In rare cases, the MSP dashboard failure count can differ by one until the next full reload.

The browser keeps copies of two small server rules: summary result fields and one source-issue guard. A later release will share them.

This release does not include a time limit for installers (an installer that hangs can hold the Windows Installer lock until it is stopped), the handling of installers that cannot replace a running application, or catalogue propagation of installer arguments to existing packages. These are planned for 0.46.0.

## Verification and limits

Live Intune writes and automatic recovery of affected jobs remain unverified.
