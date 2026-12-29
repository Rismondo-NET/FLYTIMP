# FLYTIMP 0.58.0

[Documentation home](README.md) · [FLYTIMP 0.57.1](RELEASE-0.57.1.md)

The console has a grouped menu, one search and an account menu. Messages say what is wrong
in one sentence with names, and an update that reaches no device no longer goes unnoticed.

**No packaging or build key change.** Updating from 0.57.1 requires no package rebuilds.
Updates from older versions still include any rebuilds required by intervening releases.

## Console

- The menu groups its pages. **Search** (Ctrl+K) finds pages, applications, customers and common
  actions. Theme, password and sign-out are in the account menu at the top right.
- Light and dark mode use the same spacing, corners and sizes. Only colours differ.
- Each browser tab stays on its own customer. A link to another customer switches to it, and asks
  first when something is unsaved.
- Forms show what is missing or wrong below the field and keep the message until it is right.
- Error messages name the group, application or profile instead of its ID, and stay with the
  customer they belong to.

## First day and backup

- Overview lists optional setup that is still open: notifications, work-account sign-in, backup
  and company logo. **Hide** removes an entry for all administrators.
- The sign-in page says where the first password is while it still works, and how to reset a lost
  one.
- **Storage & maintenance** names the folders that a backup must contain. [Operations](OPERATIONS.md)
  has the steps to restore one without starting queued work.

## Updates and reports

- Overview and **Update health** warn when every reporting device says that an update is not
  applicable although it installed the previous version. The warning names the difference between
  the packages and the setting to review.
- FLYTIMP reads the device times of Intune reports as UTC. It read them in the time zone of the
  server before, so the failure breaker could miss failures shortly after a stage began.
- Rollouts that are active at the update are judged as before until they end. A new rollout reads
  UTC once a report of its application was collected after the update.

## Security and installation

- Credentials in error texts from Microsoft Graph and the packaging worker are removed before the
  text is stored, logged, sent or shown.
- Installing and updating work when a parent of the installation folder is hidden, for example
  below ProgramData.

## Limits

- Not removed from error texts yet: passwords given as command-line arguments, `token=…`, XML
  elements and Digest headers.
- If you return to an older version by hand while a new rollout runs and then update again, that
  rollout mixes both readings of device times. The normal rollback restores the database and is not
  affected.
- An older version that opens the database of this release returns a digest from the new password
  record to administrators in **Operators**. It contains neither the password nor its stored hash.

## Verification

Testing did not cover installed-server updates, restoration on a real server, mailbox delivery, a real screen reader, live Intune or devices.
