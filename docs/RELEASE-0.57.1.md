# FLYTIMP 0.57.1

[Documentation home](README.md) · [FLYTIMP 0.57.0](RELEASE-0.57.0.md)

Jobs could report **Upload didn’t start** even when the app holding the assignments
already had the same or a newer version. Jobs now shows **Skipped** when FLYTIMP
can confirm that it stopped the automatic upload or assignment copy before making changes.

**No packaging or build key change.** Updating from 0.57.0 requires no package rebuilds.
Updates from older versions still include any rebuilds required by intervening releases.

## What happens after the update

- Confirmed earlier skips leave **Needs attention** automatically. You do not need to
  acknowledge or retry them. The original job records and audit history stay intact.
- New confirmed skips do not generate failure emails. FLYTIMP does not queue the same
  skipped upload again while the package and reviewed source settings remain unchanged.
- The rules for copying assignments have not changed. A vendor rollback, an unknown
  version or a write that still needs verification can still require review. If the
  evidence needed to confirm an earlier skip is missing, the alert can remain open.

## Verification

Installed-server updates, mailbox delivery, live Intune behavior and device outcomes were not tested.
