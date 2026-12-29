# FLYTIMP 0.58.1

[Documentation home](README.md) · [FLYTIMP 0.58.0](RELEASE-0.58.0.md)

**Review publisher** did nothing when you chose it on an application page. Warning buttons now
open the place where the work is done.

**No packaging or build key change.** Updating from 0.58.0 requires no package rebuilds.
Updates from older versions still include any rebuilds required by intervening releases.

## What changes

- **Review publisher** opens the profile at **Publisher certificate identity**, from Overview, from
  all customers and from the application page. If the catalogue lists the certificate for the
  publisher, the form offers it with **Use this identity**. Otherwise it says where to find both
  values. Nothing is saved until you save the profile.
- The help appears only while the profile requires a signature and still has the publisher and
  value that the warning names.
- An application page no longer shows a warning button that leads to that same page.
- **Intune app configuration failed** opens **Versions**, where **Retry configuration** is.
- Viewers get **Open application** instead of the action to edit the profile.

## Limits

- **Review deployment** and **Review relationships** still open the application page in general, not
  the exact version.

## Verification

Testing did not cover installed-server updates, live Intune or devices.
