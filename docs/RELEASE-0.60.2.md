# FLYTIMP 0.60.2

[Documentation home](README.md) · [FLYTIMP 0.60.1](RELEASE-0.60.1.md)

Notifications can be sent through your own mail server, and the Notifications page and the notification hub are new.

**No packaging or build key change.** This release makes no package outdated.

## Your own mail server (SMTP)

- One mail server sends email for all customers and the notification hub. It needs no permission in Microsoft 365.
  Email through Microsoft 365 stays available.
- An administrator of the installation sets it up under **Automation → Notifications → Mail server** or in
  **Customers → Notification hub**. **Send test** sends a real message with the values as entered, before you save.
- Encryption is **STARTTLS** or **TLS**, and the certificate of the server is always checked. **None** is for a server in
  your own network and sends no user name or password. The password is encrypted and never shown again.
- Scheduled customer reports can go through the mail server too.

See [Your own mail server](NOTIFICATIONS.md#your-own-mail-server).

## The Notifications page

- **Add destination** asks only for what the chosen way needs, and offers a test message right after saving.
  For a signed webhook the signing secret is shown instead; use **Send test** in the row afterwards.
- Each destination shows whether it works, and the reason if it does not.
- **What is sent** groups the events and says when each one is critical.
- Notifications can be turned on once a destination can send.
- Several administrators can work at the same time: a save keeps what others changed. If someone else changed
  the same setting or the same destination, nothing is saved and the message names it.
- A test goes only to the recipients that the page shows. If someone changed them meanwhile, nothing is sent. A webhook
  shows only its host, so a new path on the same host is not noticed.
- Signing secrets of webhooks are shown once, in their own window.

## Corrections

- **Reporting settings** and **Approve patch exclusion** did not open when the server answered slowly.
- After signing out or when a session ends, no dialog stays over the sign-in page.

## For administrators

- New dependency: `nodemailer` 10.6.7 (MIT-0).
- The routes for destination tests accept the optional `version` of the settings and answer 409 if they changed.

## Verification and limits

The changes were not tested with a real mail provider, with a live customer tenant, or by updating an installed server.
