# 0.28.0 — FLYTIMP product refinement

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Refines the working console's shared components and real screens. The existing brand,
navigation, application data and deployment workflows are retained.

- Separate canvas, navigation, toolbar, content and raised surfaces in both themes.
  Compact neutral navigation keeps a small lime selection indicator. Violet identifies
  automation; success, warning, error and information keep separate semantic colours.
- Settings uses the available workspace in responsive columns, grouping identity,
  discovery, installation behaviour, paths, logging and customer PSADT appearance.
  Original form controls, values, handlers and save behaviour are preserved.
- Application tables have stronger identity, row spacing, headings, hover states and
  aligned actions. Long scrollable tables retain their headers.
- Catalogue grid and list views share structured identity, source, version and workspace
  information. Missing source versions are explicitly checked on inspection; membership
  does not imply a confirmed assignment.
- Sign-in uses the existing mark and exact brand wording with restrained geometry.
  Configured Microsoft/Entra providers are prominent. Local credentials are revealed
  through “Use local account”; the server's allowed-provider policy remains authoritative.
  This release does not enable or configure an identity provider.

No database migration, server behaviour change or dependency change is included.
## Application files

| Files | Purpose |
| --- | --- |
| `public/theme.css` | Shared light/dark surface, colour, spacing and automation tokens. |
| `public/workspace.css`, `public/operations.css` | Navigation, typography, controls, table/status styling and dashboard hierarchy. |
| `public/ux-finish.js`, `public/ux-finish.css` | Responsive Settings groups and full-width sections, preserving the real form and handlers. |
| `public/msp-ui.js`, `public/app-library.css` | Existing catalogue cards/list and application table presentation. |
| `public/index.html`, `public/auth-ui.js` | Real sign-in layout, provider prominence and progressive local login. |
| `public/home-ui.js` | Plain operational dashboard copy. |
| `public/style.css`, `public/customer-portal.html` | Versioned shared styles and assets. |
| `package.json`, `package-lock.json`, `README.md` | Release version and summary; dependencies unchanged. |
| `test/login-ui.test.js`, `test/app-library-ui.test.js` | Authentication-policy/escaping and truthful catalogue-state regressions. |

Existing production brand and app-icon assets are retained. No new showcase, preview or
parallel application is part of the release.
