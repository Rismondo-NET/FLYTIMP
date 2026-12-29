# FLYTIMP 0.60.1

[Documentation home](README.md) · [FLYTIMP 0.60.0](RELEASE-0.60.0.md)

Outdated packages are rebuilt by themselves, the API access page is new, and an old installer is no longer uploaded after
the vendor replaced it. The console also says what is left to do after an application changes its architecture.

**No packaging or build key change.** This release makes no package outdated. It does rebuild packages that are
outdated already; see the next section.

## Outdated packages are rebuilt by themselves

A package can become outdated while the application keeps its version, for example after a catalogue fix.

- When the scheduled update check of an application finds nothing new, it rebuilds the published version if its package
  is outdated. Each package is tried once.
- The rebuild uploads nothing. Publishing the rebuilt package stays a reviewed step, unless an automatic policy of the
  customer already covers it. The Overview shows at most one item per customer.
- **Update health → Settings → Rebuild outdated packages** has the values **Automatic** (default) and
  **Only when I ask**. A customer can have its own setting.

**Before you install:** on the first day, every outdated package of an application that is kept up to date is rebuilt,
by default within 24 hours. Where many are outdated, this takes many downloads and much disk space. Check the free disk space
under **Settings → Storage & maintenance** first. The setting arrives with this version, so rebuilds can be queued before
you change it.

## API access

- **Waiting for your approval** lists the open requests with who asks and how long each one stays open. No plan ID has to
  be copied.
- **Create credential** is one form. Choose what the credential is for, or select single actions. Nothing is allowed by
  default, and actions that reach the whole installation are named beside the button.
- A credential can **never expire**. Revoked and expired credentials can be **deleted**; the audit history stays.
- The list shows when each credential was last used.
- For clients of the certificate API: `credential.expiresAt` can now be `null`.

## Installers that a vendor replaced

An automatic upload can wait for a long time, for example while updates are paused. It is now skipped if the installer of
the same version changed meanwhile at its source or in the application profile. The update policy then decides about
the new installer. If a source publishes no hash and is not GitHub, a silent replacement still cannot be seen.

## After an application changes its architecture

An Intune app keeps its architecture, so the new package needs its own Intune app. FLYTIMP changes no existing app,
assignment or update policy by itself.

- **Update reaches no device:** once the profile builds the architecture of the skipped devices, the warning no longer
  asks for a profile change. It says to deploy the new package to the same groups with the purpose
  **Update existing installations**. The old app can stay assigned. **Open application** opens the application page.
- **Publish rebuilt package** lists an app that needs its own Intune app with the reason, and it cannot be selected.
  **Publish a separate app** publishes exactly the chosen package.
- **Published content** shows no rebuild button in the row of an app that keeps its former architecture. The button for
  all stale rebuilds can still build the new package once; it changes no existing app.
- **Copy assignments from** in the update policy names the architecture if the listed apps differ in it, then the
  time of the upload, so no two entries read the same.
- An automatic repair is refused when the profile builds another architecture than the published app.

## Action menus

- The **⋯** menu of an application under **Settings → Storage & maintenance** opened in the corner of the window. It now
  opens at its button and can be used with the keyboard. This holds for the **⋯** menus on every page.

## Version numbers

From this release on, only the last number goes up with each release. See [Versioning](VERSIONING.md).

## Verification and limits

The changes were not tested
with a live customer tenant, with a live client of the API, or by updating an installed server.
