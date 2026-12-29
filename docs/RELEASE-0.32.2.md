# FLYTIMP 0.32.2

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Intune deployment report collection no longer stops after about one minute while Microsoft is still preparing its exports.

## Background collection

The device and user export jobs each receive a ten-minute polling window, with checks backing off from three to fifteen seconds. Graph request retries and download time can extend the overall duration. The report opens immediately, shows **Collecting**, and refreshes when the server finishes. Closing the dialog does not cancel collection; reopening it resumes the progress display. Repeated collection clicks use the existing active run.

If Intune still has not completed the exports, the result says **Collection timed out**, records the last export status, and keeps unavailable counts unavailable. This state is distinct from an installation failure. Permission errors, actual export failures and invalid downloads remain visible collection errors. Older saved one-minute timeout messages receive the same timeout classification.

## Empty reports

A successful, complete export with headers and no device rows shows **No device observations**, with zero observed counts and a neutral status. This can happen for an unassigned app or clients that have not reported yet. An empty report does not prove installation success or assignment eligibility. Partial or failed exports cannot become successful empty reports.

## Retention policy actions

**Save & review automatic cleanup** now shows saving progress, blocks duplicate submissions, and confirms the policy save before waiting for live Intune checks. A failed preview does not report the saved policy as unsaved. **Preview saved policy** immediately opens a loading view; errors remain inside the dialog with a retry button. Retrying the review does not repeat the save or enable automatic cleanup. Closing or replacing a dialog prevents delayed responses from reopening it.

The two actions share a consistent button row. The preview uses the saved policy; save changes first to review a new rule. Automatic cleanup still requires its separate reviewed confirmation.

## Updating

Install through **Settings → Platform updates**, then open an affected report and choose **Collect from Intune**. Existing saved reports do not recollect merely because the platform was updated. A longer polling window cannot guarantee that Microsoft completes every export.

Off-network collection was not tested directly.
