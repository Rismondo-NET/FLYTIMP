# FLYTIMP 0.46.5

[Documentation home](README.md) · [Operations](OPERATIONS.md) · [Platform updates](PLATFORM-UPDATES.md)

This patch release makes the console faster to open by removing repeated reads and calculations. It preserves what the console shows and causes **no package rebuild wave**, content refresh or assignment change. Stored data and package build keys do not change.

## Why this release

Opening the console waits for about nine concurrent requests after the initial session, customer and setup requests. One server process handles those requests and the background work. Repeated synchronous work delays other requests, including small ones. Large customer records make this worse because they contain branding images, and many calculations used to read the same record again.

## Less repeated work

The reporting summary used to read the customer record several times for each reported application. It now reads that record once for the summary and shares it through the synchronous directory, outcome, report-run and schedule checks.

The readiness list now resolves the running-application setting once per request and calculates effective settings and their fingerprint once per recipe, sharing the results across that recipe's builds. The content-refresh assessment also resolves that setting once and reuses each recipe's effective-settings fingerprint across its rows. The content-refresh view shares its assessment between the displayed rows and refresh plans; a recipe-filtered view still assesses the complete set needed by the plans.

The running-application settings helper still reads the customer's **live directory and saved policy** when readiness or content refresh creates its assessment, including when a caller supplies an older customer object. This prevents a directory change from reusing the former directory's policy. Standalone readiness checks keep their live lookup. These shared calculations remain within one synchronous assessment, without a wait or settings write between uses; they do not cache customer policy across requests. Reporting starts from a fresh customer read too.

The published-build existence check now checks the customer-scoped record key without decoding the whole build record. Missing records, records belonging to another customer, and retained or tombstoned builds keep the same existence result. There is one difference for corrupt non-JSON build bodies: the old check raised a parse error; the new existence check does not decode that body and therefore does not raise that parse error.

Branding-image validation remembers exact input strings and their true or false outcomes in memory. It retains at most eight images and 4 MiB of key text; it does not retain decoded image buffers. Validation results stay the same.

## What stays unchanged

Stored records and their sizes stay unchanged. Build records and build-job payloads still contain copies of the branding images.

The background worker’s periodic read schedule stays unchanged. Page loading still scans the full job set three times and the full build set four times.

Authorization, permissions, response content, build keys and packages stay unchanged for valid records.

## Packaging

None of the 28 build-key source files changed relative to v0.46.4: SHA-256 and direct byte comparisons confirm that all 28 are identical. The production changes are server code only: reporting, status automation, readiness, content refresh, content-refresh policy and branding-image validation. No endpoint script or generated package content changed. Existing packages stay current; upgrading causes no package rebuild wave, content refresh or assignment change.

## What was tested

No endpoint script or package content changed. Fresh-server upgrades and downgrades remain unverified.

## Upgrading

Upgrading from 0.46.4 is migration-free. No stored fields are added. The console is faster after the update; the first page load after a restart warms the small in-memory image-validation results. No package rebuild, content refresh or assignment change is required.

## Downgrade note

Downgrade to 0.46.4 is possible without a data migration because the stored format has not changed. The older version does more repeated work and is slower, but behaves the same for valid records. Build-key inputs remain unchanged, so downgrade causes no rebuild wave. A live downgrade was not performed for this release.
