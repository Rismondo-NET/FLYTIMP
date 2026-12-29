# FLYTIMP 0.59.0

[Documentation home](README.md) · [FLYTIMP 0.58.1](RELEASE-0.58.1.md)

When too many devices of one stage fail, FLYTIMP can now pause the update before the next stage and ask
for one decision. Customers are chosen in the top bar, Overview opens with less work, and the console
says plainly why a build was refused, what a waiting job can still do and which installers lack a silent
command.

**No packaging or build key change.** Updating from 0.58.1 requires no package rebuilds.
Updates from older versions still include any rebuilds required by intervening releases.

## Updates that go wrong

- **Check before each later stage**, for customers without a saved health policy. When the next stage
  is due, the check passes if at least 80% of the devices of the stage before it reported, not more
  than 10% of them failed and the failures are below the limit of the failure breaker. The report must
  be complete and not older than 48 hours. A required approval still applies.
- With too few results FLYTIMP waits and shows what is missing and until when. If results are still
  missing when the next stage is due and at least seven days have passed since the stage before it
  began, FLYTIMP pauses the update and asks.
- FLYTIMP cannot count a stage with user, dynamic or nested groups or with an assignment filter. The
  check then ends for that update. Delays, required approvals and the failure breaker still apply. [Health
  gates](HEALTH-GATES.md) has the details.
- Overview shows a stopped update with its reason. **Review update** lists any failed devices and
  offers **Keep it stopped**. It also offers **Continue the update** when the update can go on, and
  otherwise says what blocks it.

## Customer picker

- The customer picker is now in the top bar. It shows the tenant ID, marks the current customer and names
  a connection that needs attention. With more than six customers you can search by name or tenant ID, and
  Enter opens the first match.
- **Find by tag** and **Connect customer** are at the end of the list.

## Jobs and builds

- **Cancel job** is available for a source check, build or rebuild that you started yourself, until it
  begins or other work relies on it. A cancelled job never runs. [Operations](OPERATIONS.md) names the
  exception after a timeout.
- A build that is refused for lack of space names the limit that was missed and what to do about it.
- The installer dialog marks installers **(no known silent command)**. Certificate, icon and detection
  settings follow the installer that you choose.

## Speed

- Overview, the report lists and the contact times of devices read a small index and no longer load
  every stored device report. The index is filled at the first start after the update. Details of an
  application, update health and customer reports still read the full reports that they need.
- The database may keep up to 64 MB in memory, so repeated reads often do not wait for the disk.
- Background refreshes no longer show the notice that the server is taking long to answer, once the
  console had a quiet second without requests or input.

## Platform updates

- When the temporary status page shuts down, the updater accepts that its receipt is already gone and
  tries again after a short Windows file lock. This applies to updates that 0.59.0 prepares, so from the next version on.

## Security

- For people who can only read, FLYTIMP replaces credentials in addresses with `[redacted]`. In fields for download addresses everything after the question mark is hidden. Operators and
  administrators still see the full address, and automation receives it with the profiles and profile
  plans. Reports, emails and webhooks are shortened in the same way.
- The audit entry of a saved profile now names the old and new publisher, issuer and signature check when
  they changed.

## Limits

- Uploads and assignments cannot be cancelled on their own, because they write to Intune.
- FLYTIMP 0.58.1 and earlier do not know the check between update stages. See
  [Operations](OPERATIONS.md) before you go back to an older version.

## Verification

Testing did not cover installed-server updates, live Intune or devices.
