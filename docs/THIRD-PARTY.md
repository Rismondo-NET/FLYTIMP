# FLYTIMP · Upstream sources

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

This project uses and credits the following upstream projects. Their code, application metadata, installer binaries and brand assets remain subject to their respective licenses and vendor terms.

| Source | Use |
| --- | --- |
| [Evergreen](https://github.com/aaronparker/evergreen) | Live application discovery and definition catalogue |
| [PSPackageFactory](https://github.com/aaronparker/packagefactory) | Application identity, description, icon and detection metadata; custom scripts and assignments are not copied into packages |
| [Windows Package Manager](https://github.com/microsoft/winget-cli) | Live source index from Microsoft. The community manifest license does not establish rights to the index. |
| [WinGet community manifests](https://github.com/microsoft/winget-pkgs) | Installer URLs, architecture, scope, SHA256 and deployment metadata |
| [Aaron Parker's icon collection](https://github.com/aaronparker/icons) | Links to application PNG logos; trademarks remain with their owners |
| [PSAppDeployToolkit](https://github.com/PSAppDeployToolkit/PSAppDeployToolkit) | Downloaded PSADT 4.1.8 wrapper and its included license |
| [IntuneWin32App](https://github.com/MSEndpointMgr/IntuneWin32App) | Intune content preparation/upload integration |
| [Microsoft Win32 Content Prep Tool](https://github.com/microsoft/Microsoft-Win32-Content-Prep-Tool) | Creation of `.intunewin` content |

The [third-party notices](../public/legal/THIRD-PARTY-NOTICES.txt) list production npm packages by name and version, including the Punycode.js notice inside Nodemailer. Brotli, dfa, fontkit and strict-event-emitter-types declare their licenses without shipping a separate license file. The notices include supplemental texts for them. [Licensing](LICENSING.md) explains the scope of the FLYTIMP license.

The repository and release carry Evergreen application names and links, PSPackageFactory metadata and icon paths. The current [EvergreenApps](https://github.com/EUCPilots/evergreen-apps) definitions are fetched separately.

The console uses system fonts. Reports embed Liberation Sans from [Liberation Fonts](https://github.com/liberationfonts/liberation-fonts) under the [SIL Open Font License](../public/report-fonts/LICENSE_LIBERATION). The job icons use [Feather](https://github.com/feathericons/feather) under its [MIT license](../public/icons/feather-LICENSE.txt).

Installer redistribution rights are determined by the relevant application vendor; source-catalogue membership does not grant additional rights.

## Additional logo sources

PuTTY: [homarr-labs/dashboard-icons](https://github.com/homarr-labs/dashboard-icons), `png/putty.png`. Code Contracts: [Microsoft CodeContracts](https://github.com/microsoft/CodeContracts), `Documentation/User Documentation/codecontracts_SM.png`. These are source images, not generated replacement brands. Product trademarks remain with their owners.

## Console icons

Local SVG paths from [Lucide](https://lucide.dev/) (lucide-react 1.48.0).

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
