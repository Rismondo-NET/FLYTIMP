# FLYTIMP 0.56.1

[Documentation home](README.md) · [FLYTIMP 0.56.0](RELEASE-0.56.0.md)

FLYTIMP 0.56.1 raises alerts only when a person has to act. Home previously also warned about
conditions that automatic updates were already resolving, or that nobody could change.

**No packaging or build key change.** Installing it over 0.56.0 rebuilds nothing. An
update from an older version still causes the rebuilds of the releases in between.

## Installer discovery

- Publishers add and drop the installer locale between manifest versions. A saved locale is now
  ignored when no installer for the profile's architecture declares one. If they declare only other
  languages, the profile still needs a decision.
- The installer types `msi` and `wix` count as the same type. Any other change of installer type
  still needs a decision.
- Existing "Needs your decision" items of this kind clear at the next successful source check.

See [Application sources](APPLICATION-SOURCES.md).

## Risk alerts

- Home and the risk notification leave out versions that automatic updates are replacing, for up to
  14 days after the first newer version was published. The Risk page still lists every finding.
- A version counts as gone only when a complete, current software inventory and complete Intune
  reports agree. Missing evidence never clears an alert.
- Old CVEs that NVD lists without any version range stay listed but no longer raise a warning.
- Alerts remain for exploited vulnerabilities, pending ring approvals, paused or manual updates,
  unresolved source issues and versions out of support. A new alert reports a source that lags
  behind a vulnerability for more than 14 days.

See [When a finding becomes an alert](RISK-INSIGHT.md#when-a-finding-becomes-an-alert).

## Update health

- Periods in which a device was switched off no longer count as waiting, including shutdowns of
  every device.
- A per-user app that Intune skips because no work account is signed in is shown as information. The
  same skip on the same devices is one condition across versions, with one notification. Dismissing
  it covers new versions until another device is affected or the condition returns after recovery.
- An Available app that has an update-only companion is no longer reported as installing an older
  version.

See [Update health](UPDATE-HEALTH.md).

## Continuous integration

A push to the default branch reuses the pull request's result when the merged code is identical, and changes to
documentation alone run the tests that read it. The release build always runs the whole suite.

## Verification and limits

Existing issues adopt the new rules at
the next update-health evaluation. The rules were not tested on enrolled devices.
