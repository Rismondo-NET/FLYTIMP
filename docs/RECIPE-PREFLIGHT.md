# FLYTIMP · Recipe validation before packaging

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Preflight checks the profile's required configuration before packaging. Customer/shared writes, discovery-driven builds, campaigns and queued work use the same structural checks. It does not establish endpoint behavior.

## Behavior

- The add/edit wizard lists missing EXE installation, removal and detection settings and prevents submission until they are supplied.
- Customer and shared-library write APIs reject known incomplete EXE recipes with HTTP 422 without creating a recipe or a job. Editing a discovered recipe also checks its matching saved release.
- Build requests check the actual discovered installer type before queuing a build. Automatic and campaign build requests use the same worker entry point. Existing queued jobs are checked again before reuse or packaging.
- Source discovery may be needed to determine installer type. If discovery reveals an incomplete EXE, no build is queued; the source job reports which settings need configuration.
- Application cards disable building when the discovered recipe is incomplete. A failed discovery/build with missing settings leads to Edit recipe.
- ZIP packages require a selected inner installer; an inner EXE has the same requirements. MSI packages retain their generated Windows Installer commands. Whitespace-only values do not satisfy required settings.
- Adobe x64 English and multilingual EXE selections receive separate, verified product-code defaults. Unsupported variants require explicit settings.

These are configuration checks. They cannot prove that supplied vendor arguments are correct, that an MSI is not a wrapper, or that downloads, signatures, installation and removal will succeed. Actual endpoint lifecycle evidence remains separate from recipe completeness and successful package generation.
