# FLYTIMP 0.44.2

[Documentation home](README.md) · [Published content](CONTENT-REFRESH.md) · [Platform updates](PLATFORM-UPDATES.md)

Published-content assessments now fingerprint full PSADT packages faster and replay more retained installer evidence successfully. The scan cadence, five-publication budget and 60-second helper deadline are unchanged.

## Assessment corrections

- PowerShell fingerprint canonicalization handles primitive token and syntax-tree arrays directly, avoiding a function and pipeline invocation for every value. Fingerprint representation and normalization version remain unchanged, so existing recorded hashes stay comparable.
- Offline previews reuse a checksum-verified retained icon for an unchanged configured URL. Icons generated from an uploaded image cannot stand in for URL evidence after that upload is removed. Changed URLs, changed sources and unverified media use the generator's existing installer-icon fallback.
- GitHub MSI and EXE releases can replay their checksum-verified retained installers through the same staging path as live builds. Changed source selections or release assets require a current build, including releases without a discovered checksum. Custom sources and script releases still require a current build.
- Helper timeouts and output-limit failures retain distinct causes in the assessment record. A failed or incomplete assessment stays unknown and cannot authorize an automatic content change.

## Upgrade notes

Update the node through **Settings → Platform updates**. The assessment cache revision invalidates older comparison claims and re-assesses them through the existing five-publication scan budget, without changing build keys or stored fingerprints. This release needs no customer-data migration, package publication or assignment change. A publication whose installer or build evidence was removed still requires a new build; this correction does not recreate deleted artifacts.

## Verification and limits

Offline comparison cannot establish endpoint behavior or supply missing cached evidence.
