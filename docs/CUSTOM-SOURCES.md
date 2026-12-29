# FLYTIMP · Custom and licensed application sources

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Custom sources store customer-supplied application content as verified, immutable versions. Open **Catalogue → Custom sources**, create a source, then upload an MSI/EXE with supporting files or a PowerShell/PSADT script bundle. A replacement is a new version record, even when its display version is unchanged. Existing builds retain their original source fingerprint.

## Upload and package

1. Create a source with its package type and content sharing rights. The default is **This customer only**. A redistribution permission statement records rights; it does not grant other customers access to the binary.
2. Select files or a folder. Folder selection preserves the selected folder name and nested relative paths. Enter the exact primary MSI, MSP, EXE, MSIX or APPX path. For a signed bundle, enter the `.msixbundle` or `.appxbundle` path. For an MSI, select any `.mst` transforms and `.msp` patches to apply. An MSP on its own becomes an Update-only patch package; see [Windows Installer patches](MSP-PATCHES.md). Script-only sources use `.ps1` install/uninstall entry points and optional repair. MSIX/APPX needs reviewed publisher/dependency checks; Current user has separate scope restrictions, while MSP and script-only sources require SYSTEM. See [Installation context](INSTALLATION-CONTEXT.md).
3. Upload and verify. The browser computes file hashes, sends chunks, and commits the complete manifest. If interrupted, refresh this page and choose **Resume upload**, selecting the same files. The server resumes only after matching names, lengths and hashes.
4. Choose **Create application** to open the application editor with the verified source selected, or **Use version in application** to replace the source on an existing profile. Configure the profile's install/uninstall arguments, detection, requirements, lifecycle scripts, icon, signing and readiness policy through Applications. Script-only packages require custom detection and a supplied icon; update-only publishing also needs a usable version probe or custom requirement script.
5. Discover and build through the normal package workflow. Source bytes are verified again before build reuse and before copying into the PSADT template. Supporting paths remain beneath `Files`. MSI transforms are passed to PSADT. Script entry points execute only on target endpoints, inside the package's PSADT deployment context; native exit codes are propagated. Upload and metadata inspection never launch the installer or uploaded scripts on the server.

The archive-container format is deliberately rejected: extract ZIP/7z/RAR/TAR/GZ containers locally, review their contents and upload the folder. This avoids server archive expansion and ZIP-slip entirely. File paths reject traversal, alternate data streams, Windows device names, case-insensitive duplicates and file/directory collisions. BAT, CMD and VBS entry points are rejected with an explanation rather than treated as PowerShell.

## Licensed binaries and vendor updates

Select an existing maintained application recipe with signature verification enabled. Discover its current vendor release before uploading. The release must supply an independent SHA256 and exact version; the supplied primary installer's hash must match that record. Read-only Windows installer metadata supplies its version, and Authenticode must report a valid signature matching the maintained recipe's publisher pattern. An operator-entered hash cannot substitute for the maintained hash.

Use a cloned profile for packaging the customer binary so the original maintained profile can continue checking the vendor release. Readiness shows `ready`, `awaiting-customer-binary` or `vendor-version-unknown`. A new maintained release changes readiness until matching content is uploaded; no vendor login, paywall access or entitlement acquisition is automated. Vendors with no independent hash or inspectable matching installer version remain blocked in this licensed workflow. Custom MSI/EXE packaging remains available subject to its ordinary trust checks.

License keys, activation credentials and passwords do not belong in shared recipe metadata or the redistribution statement. Content remains customer-owned and cannot be accessed through another customer's source IDs. Source metadata does not authorize cross-customer file transfer. Per-customer configuration files will be included in the resulting package and must be treated as deployment content.

## Persistence, limits and maintenance

Records are stored in the existing SQLite records table as `customSource`, `customUpload` and `customSourceVersion`. Binaries live below `data/private/custom-sources/<upload UUID>/` using server-generated storage names. No source byte download route or public static mapping is added. Back up this private directory with the SQLite database, preserve service-account filesystem permissions, and restore both together.

Default limits are 1 MiB per HTTP chunk, 2 GiB per file, 4 GiB per source version, 1,000 files and 20 GiB reserved or complete content per customer. Staging reservations count against quota before bytes arrive. The worker removes abandoned staging after seven days; explicit cancellation removes only unfinished staging. Verified versions use a separate deletion preview. Live publications, active jobs, unfinished campaign targets and current MSP customer bindings block deletion when they reference the media. Saved recipes and historical records can remain after deletion. Select verified replacement media before making another build with an affected recipe. Browser SHA256 uses Web Crypto and may require substantial memory for large individual files.

Chunks are flushed before durable offset updates. A crash between the file write and SQLite update is recovered by truncating uncommitted trailing bytes before retrying the same offset. Concurrent changes to one upload are rejected for retry. Hash checks prevent a changed file from being committed or reused after verification. A manifest fingerprint includes tenant ownership, source identity, version, ordered file paths/hashes/sizes, transforms, entry points and the licensed trust snapshot.

The authenticated customer routes require the normal session, customer scope and CSRF token. Viewers can inspect metadata but cannot create sources, upload, commit, edit or cancel. The binary chunk route uses `application/octet-stream` and `Upload-Offset`; all other routes use JSON. Endpoint paths are never supplied by clients: the server resolves each opaque upload ID and manifest file index to private storage.

## Limits and references

Verify vendor signatures and Intune content preparation with actual installation media. Test installation on an isolated managed device.

Research checked 11 September 2026: [PMPC custom app file workflow](https://docs.patchmypc.com/patch-my-pc-cloud/custom-apps/create-a-custom-app/custom-apps-file-tab), [PMPC licensed binary verification](https://docs.patchmypc.com/patch-my-pc-cloud/binary-free-apps/deploy-a-binary-free-app), [PSADT 4.1 template creation](https://psappdeploytoolkit.com/docs/4.1.x/reference/functions/New-ADTTemplate), and [PSADT 4.1 MSI transforms](https://psappdeploytoolkit.com/docs/4.1.x/reference/functions/Start-ADTMsiProcess). This implementation uses the existing PSADT 4.1.8 template and does not change Graph API contracts.

## Version deletion API

On **Catalogue → Custom sources**, review **Delete version** for the selected source version. The review lists blocking references. Once they are resolved, open a fresh review to confirm deletion.

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `GET /custom-source-versions/:id/deletion-preview` returns `{versionId, version, bytes, blockers: [{kind, id, name}], revision}`. Blockers include the customer’s live publications, queued or running jobs, unfinished campaign targets and MSP bindings for the current directory. They can reference the version directly or, for a publication, job or campaign target, through a retained build. An active discovery job can refer to a recipe that uses the version. Historical jobs, finished campaign targets, old-directory bindings and standalone build snapshots can remain after deletion. A recipe that selected deleted media needs another verified version before a new build. `DELETE /custom-source-versions/:id` accepts `{revision}` and rechecks the preview in its transaction. It returns `{ok: true, pending: boolean, message?}`.
