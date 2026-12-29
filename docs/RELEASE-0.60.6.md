# FLYTIMP 0.60.6

[Documentation home](README.md) · [FLYTIMP 0.60.5](RELEASE-0.60.5.md)

Applications has a new list with an overview beside it and a CSV export. Vendor release lists are a new source.

**No packaging or build key change.** This release makes no package outdated.

## Applications

- All applications are in one list that continues as you scroll. **All**, **Update available**, **Up to date** and **Paused** show how many applications match.
- Click a row to see the overview beside the list, with open issues, update policy and actions. The list keeps its position, filters and selection. The application page is one click further.
- **Columns** adds, removes and orders columns. You can change their width with the mouse or the keyboard. Columns that do not fit appear under the application name.
- **View** offers three row heights.
- **Export → Applications as CSV** saves all matching applications with the columns you see. Viewers can export too. [Applications list](MANAGEMENT-AND-UPDATES.md#applications-list)

Saved views keep working. The number of rows per page is no longer needed.

## Sources

- An application can follow a release list that its vendor publishes as JSON. Set it up through the API, directly or by importing a profile. The console can't create one yet; it shows the source as **Vendor feed**. The list needs a public HTTPS address without a sign-in, and a checksum or a required publisher signature. [Vendor JSON feeds](APPLICATION-SOURCES.md#vendor-json-feeds)

## Builds

- If the server stops during the first download of an automatic build, the build continues after the restart. Before, it failed for good.
- The server removes abandoned GitHub downloads when it starts.

## Verification and limits

The changes were not tested on a production server or with a live customer tenant. Vendor release lists were tested with prepared lists, not with a real vendor.
