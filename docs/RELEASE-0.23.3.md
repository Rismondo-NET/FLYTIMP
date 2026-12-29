# 0.23.3 — sign-in loads a summary instead of the whole customer

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Performance release. No stored data, provider configuration, permission or workflow changes; every screen shows what it showed before.

## What was wrong

Signing in, switching customer and saving anything all call the same refresh, which fetched nine endpoints and rendered nothing until the slowest returned.

The refresh included full job payloads and results, build settings, recipes, source manifests and generated scripts. Branding images appeared in the build settings, tenant record and `/api/tenants`.

For each recipe, `/readiness` parsed every build for the customer and `/attention` read the job table again.

## What changed

Customer state now carries summaries. A job keeps the `payload` and `result` values the list actually reads (`recipeId`, `guidedId`, `campaignId`; `version`, `buildJobId`, `assignmentJobId`); a build keeps its recipe's name, profile, architecture and identifier plus a `sourceManifestFiles` count. `GET /tenants/<id>/builds/<id>` and `GET /tenants/<id>/jobs/<id>` return the complete record, and the package detail view fetches it when it opens.

Branding images are excluded from every tenant payload. The tenant reports which images exist as `brandingImages`, and `GET /tenants/<id>/psadt-branding` returns them for the settings page that displays them. Because a settings save sends the branding the form holds, that form refuses to save until the images have loaded, so a save can never drop them.

`/readiness` groups the customer's builds once and passes them to each recipe. `/attention` reads the job table once. Neither changes what it reports.

Readiness can still delay sign-in.
