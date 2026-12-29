# FLYTIMP 0.32.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Branded operational emails, a guided Windows installer and HTTPS certificate renewal. This release also includes the latest retention management and platform-update job fixes.

## Operational emails

All seven operational event types, daily digests, destination tests and customer report notices use a common HTML layout with the customer's saved company name, light PNG logo and accent color. Messages include readable application/profile context where available, a status, customer-zone timestamp, next action and support references. Failure notices use safe categories rather than raw worker errors. Customer reports retain their PDF attachments.

**Notifications → Preview email** renders each template with saved branding without sending mail or creating delivery work. Logos are inline attachments, so viewing a message does not request a remote tracking image. Console links use the saved HTTPS address, survive login and validate customer access. Transport subscriptions, quiet hours, retries and Graph permissions are unchanged. See [Notifications](NOTIFICATIONS.md).

## Guided installation and certificate renewal

Extract the versioned release ZIP and open **powershell\Setup.cmd** on Windows Server with Desktop Experience. The native wizard guides the installation directory, hostname, HTTPS port, management network scope, certificate, review, progress and browser hand-off. It supports a CA-issued PFX, an exportable certificate from Windows or an explicitly selected lab certificate. Server Core retains a documented unattended entry point.

Setup verifies the release manifest and bundled npm dependencies, downloads isolated host and packaging runtimes, registers the startup task and scoped firewall rule, and checks the live certificate and expected version before reporting completion. It avoids npm installation for versioned release assets and bootstraps the NuGet provider when needed. Failed fresh installations retain stage logs and a receipt for an explicit retry; existing installations use Platform updates.

**Settings → HTTPS** shows public certificate details and the command to launch **powershell\Manage-HTTPS.cmd** on the server. Renewal validates the replacement, requires idle platform work, briefly restarts HTTPS and restores the previous configuration if verification fails. The console hostname, port and login policy remain configured. See [Windows installation and renewal](WINDOWS-INSTALLER.md).

The browser setup guide has a responsive progress rail, saved/deferred step states and clearer descriptions. The reviewed install address seeds the login policy only on a fresh installation. Existing login policies are retained, and branding/login-policy steps still save before advancing.

## Retention and platform-update jobs

Includes the preceding retention-management changes: clearer retention activity, guarded cleanup behavior and consistent visibility of platform-update operations in Jobs. The updater's current and historical operations retain their operation identifiers and terminal states; completed operations no longer appear as active work.

## Limits and updating

Tests simulated privileged task, firewall and ACL operations. Installation on a fresh Windows Server remains unverified. Host renewal checks reject queued jobs and independently running updates.

Emails were exercised with a fake Graph transport; no real mailbox or Outlook-client acceptance is claimed. The release is a guided PowerShell installer, not a signed MSI/executable. Staff-device certificate trust is managed separately; installer chain checks do not perform online revocation checking.

Install through **Settings → Platform updates**.
