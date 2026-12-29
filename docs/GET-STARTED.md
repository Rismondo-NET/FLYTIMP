# Get started with FLYTIMP

[Documentation home](README.md) · [Demo](DEMO.md) · [Support](https://github.com/Rismondo-NET/FLYTIMP/blob/main/SUPPORT.md)

FLYTIMP finds new versions of Windows applications, packages them and delivers them to your devices through Microsoft Intune. It runs on one Windows server of your own. This page takes you from the download to the first application that you can see on a pilot device, and shows how to keep the server healthy.

The pictures use invented customers and devices. Except for the setup guide, you can see the same pages in the [demo](DEMO.md). They follow the light or dark setting of your browser.

## Try it without a server

You need Node.js 24 and a source checkout. Nothing leaves your computer.

```sh
npm ci
npm run demo
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/overview-dark.png">
  <img src="images/overview-light.png" alt="The Overview lists what needs attention first, with one button for each next step." width="100%">
</picture>

*The Overview lists what needs attention first, with one button for each next step.*

## 1. Prepare the server

| You need | Details |
| --- | --- |
| Windows Server 2022 or 2025, x64 | A dedicated server or virtual machine is best. Windows 11 works for a trial. |
| Disk | At least 10 GiB free after extraction. Packages need more; plan for the size of your applications. |
| A name and a port | For example `packages.example.com` and 8443. |
| An HTTPS certificate | A PFX file, a certificate in the Windows store, or a self-signed one for a lab. |
| Outbound HTTPS | Setup checks each address it needs and names the ones it cannot reach. |
| For Intune | An [app registration](APP-REGISTRATION.md) in the customer's tenant. You can start without it. |

## 2. Download, verify and install

1. Download the release and compare its SHA-256 checksum: [Download and verify](INSTALL-DOWNLOAD.md).
2. Run setup as an administrator and answer its questions: [Windows installer](WINDOWS-INSTALLER.md). It checks the server before it changes anything. If a step fails, correct the cause and select **Try again**.
3. At the end, copy the console address and the path of the first-login file.

## 3. Sign in for the first time

Open the console address and sign in as `admin` with the password from the first-login file.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/sign-in-dark.png">
  <img src="images/sign-in-light.png" alt="The sign-in page. Choose light, dark or your system's appearance above the sign-in form." width="100%">
</picture>

*The sign-in page. Choose light, dark or your system's appearance above the sign-in form.*

The setup guide opens. Replace the temporary password first. Every other step can wait; **Finish later** keeps your progress. [Browser setup](SETUP-WIZARD.md) explains each step.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/setup-dark.png">
  <img src="images/setup-light.png" alt="The setup guide shows what is done and what is left." width="100%">
</picture>

*The setup guide shows what is done and what is left.*

Choose **Local packaging** to build a package without Intune, or connect a customer now.

## 4. Deliver your first application

1. Open **Catalogue**, search for the application and check its source.
2. Choose **Deploy to Intune**. Select a small pilot group, not all devices.
3. Read the review page and confirm. FLYTIMP downloads the installer, checks it, builds the package and uploads it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/application-dark.png">
  <img src="images/application-light.png" alt="One application: its versions, assignments, device results and what needs attention." width="100%">
</picture>

*One application: its versions, assignments, device results and what needs attention.*

An upload or an assignment is not an installation. The application counts as installed on a device only after Intune reports it for that device. Reports can take hours. [Your first application](QUICKSTART.md) describes every step.

## 5. Check the devices, then widen

**Devices & reports** shows how many devices installed the application, how many are waiting and how many failed, with the reason and what to do.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/reports-dark.png">
  <img src="images/reports-light.png" alt="Results by device, with the reason for each failure." width="100%">
</picture>

*Results by device, with the reason for each failure.*

When the pilot looks good, let **Update rings** move the version from the pilot group to everyone, with waiting times and approvals of your choice. By default, a rollout [stops when too many devices fail](HEALTH-GATES.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/rings-dark.png">
  <img src="images/rings-light.png" alt="A rollout in stages. This one was paused by hand." width="100%">
</picture>

*A rollout in stages. This one was paused by hand.*

To follow new versions automatically, choose **Keep up to date with update rings** as the update policy of the application. Every new version then starts with the pilot again. Plain **Keep up to date** sends it straight to everyone who has the current version. [Updates and management](MANAGEMENT-AND-UPDATES.md)

## 6. Look after the server

| Task | How |
| --- | --- |
| Update FLYTIMP | **Settings → Platform updates**: check, download and verify, then install. FLYTIMP backs up its files and database first and returns to the previous version if the new one does not start. [Platform updates](PLATFORM-UPDATES.md) |
| Back up | Stop the startup task and copy the whole installation folder to a protected place, including `data` with `private\master.key`. Never copy the database while FLYTIMP runs. Customer and code-signing certificates in the Windows certificate store are not in this folder; export them separately. [Backup](OPERATIONS.md#backup-and-restoration) |
| Restore | Follow the [restore steps](OPERATIONS.md#restore-steps) in order. A backup does not undo what Intune already accepted. |
| Renew the certificate | **Settings → HTTPS → Renew certificate** |
| Free disk space | **Settings → Storage & maintenance** · [Storage and retention](STORAGE-RETENTION.md) |
| Get told about problems | **Automation → Notifications**: email, Teams, Slack or a webhook. Send a test to each destination. [Notifications](NOTIFICATIONS.md) |
| Remove FLYTIMP | [Remove FLYTIMP](WINDOWS-INSTALLER.md#remove-flytimp). Your data stays unless you ask for its deletion. |

## When something does not work

| You see | Do this |
| --- | --- |
| Setup stops at a check | Read the text of the blocked check, correct the cause and select **Check again**. |
| The console does not open | Check the address and port, the firewall scope and DNS. On the server, check that the startup task `FLYTIMP` runs. |
| The browser warns about the certificate | With a lab certificate, compare its fingerprint with the one setup showed. Otherwise check that the issuing authority is trusted. |
| A build fails | Open the job. It names the cause and the next step. [Operations](OPERATIONS.md) |
| No device results | Results appear after devices check in and Intune reports them. Select **Collect from Intune** in the application's **Devices** tab. |
| Devices fail | Open **Devices & reports** and follow **What failed, and what to do**. [Deployment investigation](DEPLOYMENT-TROUBLESHOOTING.md) |
| An update of FLYTIMP fails | **Settings → Platform updates** shows the phase, the cause and whether it returned to the previous version. |

Still stuck? See [getting help](https://github.com/Rismondo-NET/FLYTIMP/blob/main/SUPPORT.md).
