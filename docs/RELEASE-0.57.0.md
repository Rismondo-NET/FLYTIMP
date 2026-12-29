# FLYTIMP 0.57.0

[Documentation home](README.md) · [FLYTIMP 0.56.1](RELEASE-0.56.1.md)

A certificate manager can now replace the HTTPS certificate of the console through the automation
API. Before, only an administrator could upload one, and the upload restarted HTTPS.

**No packaging or build key change.** Installing it over 0.56.1 rebuilds nothing. An
update from an older version still causes the rebuilds of the releases in between.

## Automation API

- Two new actions, `platform-certificate:read` and `platform-certificate:write`, read and replace
  the certificate of the console. Existing credentials do not get them.
- Each deployment has an ID made by the caller. Repeating a request never installs twice, and after
  a lost response the caller can ask for the result.
- FLYTIMP refuses a certificate that does not match its key, does not cover the console host name,
  lacks its issuing certificates or replaces another certificate than the caller expects.

See [Console certificate](AUTOMATION-API.md#console-certificate).

## Settings > HTTPS

- **Renew certificate** takes effect without a restart. Running jobs, open connections and sign-ins
  continue, and the upload no longer waits for ordinary jobs.
- FLYTIMP checks the new certificate with a new TLS connection. If the check fails, the previous
  certificate stays in use and the reason is shown. If FLYTIMP stops during the change, the next
  start uses a certificate that works and shows whether the change took effect.
- The certificate needs an RSA, P-256 or P-384 key that permits Digital Signature. Browsers cannot
  connect with other keys.
- The saved Console HTTPS address is also written to `server.json`.

See [Operations](OPERATIONS.md).

## Verification and limits

Certificate replacement on an installed server remains unverified.
