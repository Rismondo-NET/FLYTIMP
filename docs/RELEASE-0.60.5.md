# FLYTIMP 0.60.5

[Documentation home](README.md) · [FLYTIMP 0.60.4](RELEASE-0.60.4.md)

Dialogs report refused changes and keep your entries, warnings survive a pause, and error texts hide passwords.

**No packaging or build key change.** This release makes no package outdated.

## Public repository and license

- This is the first release from the public repository. **Platform updates** finds it at the same address as before.
- FLYTIMP is licensed under the GNU Affero General Public License, version 3. You may deliver the packages it builds under your own terms. [Licensing](LICENSING.md)
- **License and source code** in the console leads to the exact source of the installed release.
- FLYTIMP no longer ships a copy of the WinGet index. The server loads it from Microsoft. An index that your server has already downloaded is kept.

## Console

- Lists, forms and dialogs use one set of sizes, colors and corners. IMP in the name is lime in both appearances.
- A double-click no longer closes a dialog that has just opened. In most dialogs, a late answer no longer replaces a dialog you opened meanwhile.
- If the server refuses a change after you closed its dialog, most dialogs now show a message.
- After a dialog closes, the keyboard focus returns to the button that opened it.
- Resuming a single target names the customer and the application.
- If a new profile matches an existing one but has other entries, the form stays open. You can edit the existing profile or save under another name.
- **New source** is found by the search.
- The sign-in page has a new picture. The choice of appearance is beside it.

## Notifications

- An **Update reaches no device** warning that waits while updates are paused is sent once afterwards, if it is still true. [Notifications](NOTIFICATIONS.md)
- If two people replace the same destination at the same time, the second one is told instead of overwriting the first.

## Setup

- **Setup.cmd** and **Remove.cmd** no longer take over the module folders of PowerShell 7 when you start them from there.
- An update also removes empty folders that only the former release used. A complete removal takes older empty folders along if no other files are left, so you can install into the same folder again.

## Security

- Error texts hide passwords on command lines. The rest of that line is hidden as well. Stored records do not change. [Redacted error texts](UPDATE-SELF-REPAIR.md)

## Verification and limits

The changes were not tested on a production server or with a live customer tenant.
