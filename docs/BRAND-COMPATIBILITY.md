# FLYTIMP naming and upgrade compatibility

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

New product text, repository metadata, package metadata, default packaging paths and installation examples use FLYTIMP. Fresh installations register the `FLYTIMP` task and `FLYTIMP-HTTPS` firewall rule.

## Existing installations

Keep the existing installation directory: build records contain absolute artifact paths. When setup finds a task for the same directory, it retains that task's identifier. A legacy `PackageFactoryConsole` task and its firewall rule therefore continue to work. A conflicting FLYTIMP task or duplicate tasks for the same directory stop setup before installation changes.

For an existing installation, pass its actual root explicitly to `Deploy-Release.ps1`. The helper detects the task belonging to that root; an explicit `-TaskName` remains supported. Existing customer settings, log/cache paths, database filenames and credentials are preserved.

New Intune uploads use `FLYTIMP publication=<id>` in their notes. Upload retry, reconciliation and deletion attribution also recognize the old `PackageFactoryConsole publication=<id>` marker. Existing Intune app notes are not rewritten.

## Intentionally stable identifiers

The `packagefactory.io/v1` portable document version, JSON Schema identifiers, legacy notification event-ID headers, disposable VM markers and guest paths remain compatibility contracts. Changing them as a text replacement could invalidate saved profiles, webhook consumers or existing lab templates. These are not product display names.

Historical release archives, tags and validation records retain the names that were actually used. Third-party references to [PSPackageFactory](https://github.com/aaronparker/packagefactory) identify an independent upstream project and retain their original attribution.

## Console navigation

FLYTIMP follows IMP console reference 0.1, pinned in `tools/console-reference.json`. Above 900 px, the browser remembers the desktop sidebar choice in `flytimp-sidebar`. **Collapse sidebar** and **Expand** share the last row of the sidebar. At 701–900 px, Expand opens the full menu temporarily over the 88 px rail. This keeps the workspace width stable and preserves the desktop choice. At 700 px and below, Menu opens the same drawer with account and appearance controls.

The rail keeps the original IMP mark. Apps, Rings, Reports and Automate abbreviate longer labels while assistive technology retains the full destination names. Jobs retains its list symbol because it opens the job queue. The shared history and notification symbols refer to separate actions that this header does not offer.

The console and the customer portal use one font stack, `--font-ui`. `test/console-reference.test.js` opens the console in an installed Chrome or Edge and compares its colors, type, corners, icons, widths and keyboard behavior with the pinned file. Without a browser it is skipped on a workstation and fails in CI. To adopt a new reference, replace the file and its checksum in the test together.
