# 0.27.0 — FLYTIMP

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This version was not tagged as a release. [0.27.1](RELEASE-0.27.1.md) replaces it.

The application now uses the FLYTIMP identity: **Software In. Deployment Out.**
The existing sign-in screen, customer workspace, navigation, live Overview dashboard and
customer report portal share graphite surfaces, white typography and lime primary actions.

## Application changes

- `public/theme.css` centralizes dark and light palette tokens. Light mode uses darker green
  for readable links and headings. Operational success, warning, error and information states
  keep separate colours. Saved Light / Dark / System preferences continue to work.
- `public/workspace.css` styles the existing shared controls, sign-in layout, navigation and
  wordmark. `public/style.css` loads the shared tokens. The sign-in screen reuses the existing
  local and identity-provider authentication controls.
- `public/index.html`, `public/workspace-ui.js`, `public/home-ui.js` and `public/operations.css`
  apply the identity to the real shell and dashboard. Home is labelled Overview; existing page
  addresses, customer selection, attention actions and live figures remain in place.
- `public/customer-portal.html`, `public/customer-portal.css` and `public/customer-ui.js` carry
  the identity into customer reports and connection help.
- `public/brand/` contains the reusable SVG imp mark, favicon and raster app icons.
  `public/site.webmanifest` identifies browser shortcuts. Icons are rendered from the SVG.
- `tools/verify-release-assets.mjs` now verifies nested SVG/PNG assets and the web manifest
  alongside served HTML, CSS and JavaScript.

The rebrand changes presentation only. Internal installation paths, service names, API contracts,
browser storage keys and customer-specific package branding retain their existing identifiers.
The release also includes hand-over recovery guards, closing optional hand-over operations after denied configuration
writes, and MSI repair eligibility. The rebrand adds no backend or stored-data changes.
