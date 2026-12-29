# Explore FLYTIMP with sample data

[Documentation home](README.md)

Use a source checkout and Node.js 24 on Windows, Linux or macOS. From the repository root, run

```sh
npm ci
npm run demo
```

Dependency installation may need internet access. The demo itself runs offline. The terminal prints the address, user, generated password and stop instruction on separate lines. Open that address in your browser and sign in with the printed details. You do not need a customer account, Windows tools or a Microsoft subscription. Never enter real credentials.

The default port is 5180. If it is busy, set the `PORT` environment variable to another port before starting, or set it to `0` to let the operating system choose one.

## Take a tour

Each customer has 15 invented devices and four assigned applications. The 60 results per customer count each application separately.

- Start in **Contoso · Demo**. **Overview** opens with the items that need attention. In **Applications**, open **Google Chrome** and review the published package, pilot assignment and paused rollout. Its **Devices** tab shows 12 installed, two waiting and one failed.
- Open **Devices & reports**. Contoso has 53 installed, five waiting and two failed results. In **Device lookup**, search for `CON-DEMO-01` to see the Chrome detection failure or `CON-DEMO-02` for the Firefox disk space failure. Compare the 13 Firefox installations with **Risk insight** and the available update.
- In **Applications → Packages & jobs**, look for the download failure and a build in progress. In **Automation**, compare an accepted email with a rejected delivery to a retired mailbox.
- Open **Customers → All customers**, then switch to **Fabrikam · Demo**. Its Visual Studio Code rollout is complete. Across its four assigned applications, 57 results are installed and three are waiting. Nothing needs attention.

The console shows a read-only snapshot. The demo uses the checked-in Evergreen definitions and ten local sample WinGet entries with fictional versions. Packages, jobs, Intune assignments, report exports, risk feeds and email delivery are simulated. No installer is built, no device is contacted, no message is sent and no job progresses. External icons are omitted. Actions that require changes or package downloads are unavailable. Sample versions and support dates are illustrative.

Press **Ctrl+C** in the terminal to stop the server and remove its temporary data. Starting again creates a fresh workspace and password.
