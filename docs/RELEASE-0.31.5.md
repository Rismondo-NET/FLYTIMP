# FLYTIMP 0.31.5

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

On Windows hosts that restrict unsigned scripts, platform updates could download and verify a release checksum but fail before extraction. The extraction, deployment and independent task launch now use a shared PowerShell runner with a process-only execution policy, matching the existing packaging worker. Permanent policies remain unchanged and enforced Group Policy takes precedence. Script-policy failures now identify the blocked launch instead of claiming the archive is invalid.

Installations on 0.31.0 through 0.31.4 that encounter this failure need the [updater repair](PLATFORM-UPDATES.md#powershell-refuses-an-unsigned-updater-script) before they can install this release through the console. The repair verifies the original files against the installed manifest, backs them up, and patches both launch commands. It refuses active updates, unexpected local edits and incompatible enforced policy.

The preparation worker used simulated GitHub responses. A live private GitHub upgrade remains unverified.
