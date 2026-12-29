# FLYTIMP 0.45.0

[Documentation home](README.md) · [First application](QUICKSTART.md) · [Assignment controls](ASSIGNMENT-CONTROLS.md)

This release improves the path from catalogue selection to a reviewed Intune deployment, saved assignments and device results.

## Catalogue and deployment review

Installer inspection exposes **Deploy to Intune** and **Customize application** directly, alongside shared-library configuration where authorized. Each action preserves the selected installer, architecture, context and source restrictions. Unsupported or incompatible media cannot continue.

The guided review names the customer and application profile, included and excluded groups, known source/version information, timing, filters, notifications, download priority and restart behavior. A selected catalogue version is labelled as an inspection reference; the source is checked again before packaging. The choices page and completed operation retain assignment context. Cancelling catalogue deployment, including with the header close control or Escape, keeps the saved setup available without starting delivery or deleting the profile. Setup handoffs recheck both customer and directory across asynchronous steps. If a start response is lost, the console preserves the original operation ID and offers a status check; it does not claim that closing cancelled or prevented deployment.

## Deliberate future-update policy

A new profile requires an explicit future-update choice before review. **This version only** keeps delivery manual; **Keep up to date** enables ongoing delivery with assignment inheritance and retirement effects explained in the review. An Installation source feeding an Update-only successor keeps its Installation assignments for new devices; retirement follows the actual deployment purpose. Existing subscriptions retain their current policy by default, including disabled, paused and custom configurations. Existing customer policies and Intune assignments are not migrated or changed by installing this release.

## Assignment confirmation and results

The Assignments page resolves names using the Intune group ID rather than the customer-prefixed storage ID, correcting known targets displayed only as GUIDs. Saved delivery details make availability, deadline, time zone and restart behavior inspectable after deployment.

The application Devices tab provides a direct **Collect from Intune** action to writers. Viewers remain read-only. Completed report evidence supersedes obsolete cached collection status so the action cannot remain stuck collecting from an older snapshot. Saved report context can use the current publication's application/version identity before inventory enrichment. Missing or stale evidence remains distinct from successful installation and zero failures.

## Verification and limits

Discovery, packaging, uploads and Graph calls used simulated providers. Live report exports and installation on enrolled devices remain unverified.
