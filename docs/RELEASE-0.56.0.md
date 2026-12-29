# FLYTIMP 0.56.0

[Documentation home](README.md) · [FLYTIMP 0.55.2](RELEASE-0.55.2.md)

FLYTIMP 0.56.0 preserves deployment targeting across Windows upgrades, tightens detection
checks and protects active jobs from late results.

**Every package build key changes.** The shared Windows package generator changed, even for
recipes whose installer and version stayed the same. Plan for reassessment across the catalogue
and allow time and storage for rebuilds. Rebuild a package to get the new generated scripts.
Installing the platform update does not itself replace every published Intune app. Check Content
Refresh for each customer and follow the configured refresh and approval policy.

## Assignments and version transitions

- You can upload installation and update-only apps without assigning targets. To keep optional
  Company Portal installations current, pair an Available app with a Required update-only companion.
  Direct assignment keeps the Available intent when you change target type.
- **Keep up to date** carries targeting, settings, exclusions and installation requirement rules
  from the reviewed source on each deployment line. The new build supplies detection and
  update-only applicability.
- In [Version transitions](VERSION-TRANSITIONS.md), retry a failed version lookup without losing
  your choices. Pilots keep the reviewed source exclusions. Add new exclusions to the source
  before previewing. Broad targeting moves in the final stage, not during the pilot.
- If Intune does not confirm a write, the worker checks what took effect before retrying. If it
  finds lost assignment coverage after retirement, it raises a critical review.

## Windows detection and delivery

- The post-install verifier and VM readiness check now fail when a detector writes to standard
  error, even if standard output says the app is installed. Check the detector error before retrying.
- Detection distinguishes an installed MSI product from an applicable patch. Update-only rules
  check the installed version and patch target so that an absent product or a newer version is
  not treated as an upgrade candidate.
- Publication sends the detection script as file bytes and checks the rule read back from Intune.
  Content Refresh also compares the effective target architecture. If retained evidence cannot
  establish which detector was published, the comparison reports unknown rather than current.
- When replacing content, installation apps keep their requirements. Update-only apps keep custom
  requirements alongside the refreshed applicability rule. The console explains which installer
  settings the selected build will apply before the operator confirms the replacement.
- Inventory checks newly published apps while Intune is still updating its app list. Device
  reporting can proceed alongside unrelated storage work.
- An inventory read denied by Intune is shown as **Not checked**, not as proof that the app is
  missing. Interrupted removals are flagged for verification rather than automatically repeated.
  If source verification cannot extract an installer icon, the console asks for a PNG before build.

## Setup and background work

- Customer records cannot change owners through an ordinary save. Setup belongs to the installation,
  not to the selected customer. On opening an older database the server corrects the setup record's
  scope automatically and preserves the selected workspace and progress.
- Each running job has an attempt identifier. A late result from an earlier attempt cannot complete
  a replacement attempt. Installer verification also checks that the inspected build has not changed.
- Source checks that were waiting in memory remain due after a restart. Folder cleanup gets a turn
  when packaging is idle without blocking independent VM validation.
- The worker rejects ambiguous PowerShell results and rechecks recipe and release text after
  staging the installer, before generating a package.

## Verification and limits

Earlier device checks did not cover the final 0.56.0 release package. Matching and nonmatching
device tests for custom requirements remain separate acceptance work. See [Parity status](PARITY-STATUS.md)
for the scope of the evidence.
