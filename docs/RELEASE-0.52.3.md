# FLYTIMP 0.52.3

[Documentation home](README.md) · [FLYTIMP 0.52.2](RELEASE-0.52.2.md)

This patch release reworks the busiest console screens: the Catalogue, the Find customer dialog, the Applications list and the Jobs panel. They now stay readable with many rows. It changes no server rule, packaging, catalogue or build key, so installing it causes no rebuilds and no content refresh.

## Upgrade notes

- Install it like any platform update. Nothing needs to be done afterwards.

## Catalogue

- **Delivery lane.** One delivery column replaces the two-line status: four segments for Added, Packaged, In Intune and Assigned. They are green when the package is current and amber when it is behind. The stage stays short. Missing or stale evidence, such as "Assignments not checked" or "Refresh needed", appears on a muted second line. An application that is not in the workspace reads "Not added".
- **Rows.** Selection is a plain checkbox. Names are no longer link-styled, and each row has one Add, Open or View action that appears on hover or keyboard focus. Column widths stay fixed while the list loads.
- **Grid.** Cards no longer repeat source and version placeholders. The source picker appears only when an application has more than one source.
- **Header.** "Add custom app" is one menu. Viewers do not see it.
- The result count is announced to screen readers, and the list itself no longer is.

## Find customer

- The fields are aligned, and the list filters as you type. Enter still searches immediately.
- Status has its own column. The customer ID appears only when the search matches it. A local packaging customer reads "No tenant".

## Applications

- Each row has one "…" menu instead of a "Deploy to Intune" button. The menu holds Deploy to Intune and, for the local workspace, either Configure recipe or the build action.
- Only exceptions are shown. "Up to date" is no longer printed under every version, and the default update policy reads a muted "Default".
- Installations read "2 / 3" with a small bar, and failures are written out ("· 1 failed").
- Columns and Saved views are combined in one View menu. Clear filters appears only while filtering. Sort arrows appear only on the sorted column or on hover. The selection bar is neutral; only its Apply button uses the accent.
- The assignment check time shows the time of day for a check made today and the date otherwise.

## Jobs panel

- A completed job shows a check mark and a relative time instead of a repeated "Completed" chip. Screen readers still hear the state.

## Testing

The Applications list was checked with only three deployed applications. Dark appearance was not checked again after the final changes. Screen-reader speech and browsers other than Chromium were not tested.
