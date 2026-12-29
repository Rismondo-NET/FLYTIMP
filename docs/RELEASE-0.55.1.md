# FLYTIMP 0.55.1

[Documentation home](README.md) · [FLYTIMP 0.55.0](RELEASE-0.55.0.md)

This patch release ships the 0.55.0 changes. Version 0.55.0 was tagged, but its release build
stopped on a test that ran out of time, so no 0.55.0 release package exists. 0.55.1 contains the
same product code as 0.55.0 and a fix to that test. Nothing in packaging changes, so no package
gets a new build key.

## Upgrade notes

- Read the [0.55.0 release notes](RELEASE-0.55.0.md): everything they describe, including the
  upgrade notes and known limitations, applies to 0.55.1.
- Install it like any platform update. Coming from 0.54.2 or earlier, install it from the console,
  because the platform automation routes exist only from this release on.
- No package needs a rebuild or content refresh, and no stored record kind is added.

## Release build test fix

- **Each PowerShell run has its own time limit.** The test that runs generated packages under the
  real PSADT 4.1.8 in both the 64-bit and the 32-bit PowerShell host gave its ten install and
  uninstall runs one shared three-minute budget. When the build machine was busy, the last runs
  were left only a few seconds and failed. Each run now has its own 90-second limit, and the test
  as a whole has ten minutes. The package under test and what the test checks are unchanged.
