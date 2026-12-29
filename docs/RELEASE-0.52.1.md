# FLYTIMP 0.52.1

[Documentation home](README.md) · [FLYTIMP 0.52.0](RELEASE-0.52.0.md)

This patch release refines the look and layout of the console. It changes no server behaviour, packaging, catalogue or build key, so installing it causes no rebuilds and no content refresh.

## Upgrade notes

- Install it like any platform update. Nothing needs to be done afterwards.
- The version now appears at the bottom of the sidebar; the workspace footer is gone.

## Console

- **One shell in both appearances.** The sidebar uses the graphite brand colours in light mode too, instead of a separate navy gradient.
- **Overview.** The four figures are full tiles with large values; each tile opens its list. A positive count of available updates uses the warning colour. The page has one introduction line instead of two.
- **Where you are.** The header shows the customer and the current page, or "All customers" on the cross-customer Overview. "Find customer" and "Connect customer" are quiet buttons with icons.
- **Applications.** "Add application" is the only primary action. Browse catalogue, Track GitHub repository and Import application manifest are in a keyboard-accessible "More ways to add" menu. The saved view joins the filter row on wide screens, the count row is compact, and the update policy is a neutral label that wraps instead of overflowing its column.
- Open Jobs and Job history on Overview share one style.

## Testing

Screen readers and browsers other than Chromium were not tested.
