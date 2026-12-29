# FLYTIMP 0.60.0

[Documentation home](README.md) · [FLYTIMP 0.59.0](RELEASE-0.59.0.md)

App reports say in one sentence how many devices have their apps, and below it what failed and what to do next.
Running jobs show what they are doing, administrators set up sign-in with work accounts in one form, and
**Enter new secret** tries a client secret before it replaces the old one. Viewers can no longer download packages.

**No packaging or build key change.** Updating from 0.59.0 requires no package rebuilds.
Updates from older versions still include any rebuilds required by intervening releases.

## App reports

- **Devices & reports → App reports** starts with one sentence and one bar over all applications. Select a
  result to see the applications behind it.
- **What failed, and what to do** lists the reasons with one next step each. **Show devices** opens
  exactly the devices that the number counts.
- Overview, Applications with its **Failed devices** column, the application pages and App reports show the same figures. A device counts once
  for each application, also when its Install and its Update deployment both report. Numbers can therefore differ
  from 0.59.0. A failure under **Needs attention** is about one deployment and says whether installing or updating fails.
- **Not chosen by the user** is separate from failures: nobody has to do anything about those devices.
- **Collect new reports** collects current reports that are older than 24 hours, the two oldest with each click.

## Running jobs

- Job details and **Deployment progress** name the current action, such as **Downloading the
  installer** or **Uploading to Intune**, count the parts of an upload and show how long the whole job usually takes for this application.
- A waiting job names the application that the packaging worker is busy with, if you may see that customer.
- After a restart of the server a running job no longer shows its current action.

## Sign-in with work accounts

- **Settings → Access & account → Add sign-in with work accounts** asks for the directory, the
  application ID and the client secret. FLYTIMP derives the other values and shows the redirect address to register.
- **Other provider** keeps every OpenID Connect, SAML and LDAPS setting. A saved provider stays disabled until
  its test succeeded and you enable it.

## Customer connections

- **Customers → Enter new secret** signs in with the new secret first and saves it only if Microsoft accepts it.
  Then it tests the connection. **Edit connection → Save without testing** still saves without a sign-in.
- A connection test always signs in again, so it notices an expired secret.
- An edit that was opened before somebody else changed the directory, the application ID or the credential is refused
  instead of overwriting it.

## Access

- Only operators and administrators can download packages, because a package contains the scripts of its profile
  as they were entered. Viewers no longer see the download.

## Limits

- The figures describe devices that reported to Intune. They cannot confirm that every assigned device has an app.
- The current action of a job is not stored. A job that runs during the update shows none.

## Verification

Testing did not cover installed-server updates, a real sign-in provider, live Intune or devices.
