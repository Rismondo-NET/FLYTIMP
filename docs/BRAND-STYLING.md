# FLYTIMP brand styling

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

The console and customer portal share the FLYTIMP visual system. The values below match the maintained theme tokens; customer package artwork uses separate settings.

The shared palette lives in `public/theme.css`, imported by `public/style.css`.
`public/workspace.css` owns component styling and the sign-in layout;
`public/operations.css` styles the live Overview figures and attention states.
`public/console-components.css` follows the legacy styles to apply shared typography,
control and overlay roles, plus theme-aware navigation and the compact Overview worklist.
Three scoped stylesheets follow it: `public/application-workspace.css` for application
details and the configuration editor, `public/delivery-console.css` for deployment
and rollout dialogs, and `public/admin-workspace.css` for reporting, customers,
automation and settings. Keep domain layouts scoped so they do not override other
workspaces.

| Role | Dark | Light |
| --- | --- | --- |
| Canvas (`--paper`) | `#0b0e12` | `#e7ecf0` |
| Console navigation | Graphite gradient: `#060c11` → `#0e171f` → `#18242f` | Graphite gradient: `#18242f` → `#0e171f` → `#060c11` |
| Surface (`--surface`) | `#12161b` | `#ffffff` |
| Jobs drawer (`--activity-surface`) | `#12161b` | `#f7f9fb` |
| Console selected navigation | Translucent white (`#ffffff14`) | Translucent white (`#ffffff14`) |
| Text (`--ink`) | `#eceff2` | `#293540` |
| Supporting text (`--muted`) | `#98a2ad` | `#596875` |
| Primary action | `#b7f000`, dark text | `#b7f000`, dark text |
| Links (`--link`) | `#a9c4ec` | `#285691` |
| Focus (`--focus`) | `#b7f000` | `#557600` |

Console navigation uses a 165-degree graphite gradient in both themes, with
near-white labels and a translucent selected row; light runs the other way round.
Both sidebar palettes use lime selection and focus accents. The light workspace
keeps white panels, a cool gray canvas and an olive focus marker; the Jobs drawer
uses a pale cool surface. Light sidebar colors live in the `--sidebar-*` tokens;
the shared component stylesheet applies them only to console navigation.
Navigation and the Jobs launcher use the same 14px text role; supporting text is
13px, metadata 12px,
section headings 16px, overlay headings 20px and page headings 26px. Common controls
are at least 40px tall; mobile text fields retain a minimum 16px font size.

Page and overlay content use a 24px inset, reduced to 20px on narrow screens. Dialog
headers, scrolling content and action footers share this alignment. Forms retain
their native fields, labels and validation. Related settings use separators and
disclosures; factual summaries use compact rows rather than a grid of equally
prominent cards. Application sections are native navigation links with the current
section identified by `aria-current`.

Success, warning, error and information have independent semantic tokens. The system font
stack keeps the console self-contained. Existing responsive layouts and theme preference
storage remain in use. Reduced-motion settings suppress the sign-in entrance animation.

The shared mark is `public/brand/imp.svg#imp`, referenced by the sign-in screen, navigation
and customer portal. The mark and wordmark are always white and lime (`#b7f000`).
On a light page they sit on a graphite plate, because lime is not readable there. With
forced colours, such as Windows high contrast, the system's text colour applies.
The favicon and raster app icons use a graphite background for recognition in either browser theme.

Use the existing tokens and shared components when extending the app. Customer-specific PSADT
logos and banners are configured separately and are not replaced by the console identity.
