# FLYTIMP · Licensing

[FLYTIMP documentation](README.md) · [Third-party credits](THIRD-PARTY.md)

Copyright (C) 2026 Alexander Rismondo (Rismondo.NET). Original FLYTIMP material is licensed under the [GNU Affero General Public License, version 3](../public/legal/LICENSE.txt), and only that version. The [notice](../public/legal/NOTICE.txt) adds one permission, for generated packages. This page explains the terms. The license and the notice decide.

## What it means

| You want to | You may | You must |
| --- | --- | --- |
| Run FLYTIMP for your organization or for customers | Yes, also commercially | Nothing further, if you did not change it |
| Change FLYTIMP and let others use your version over a network | Yes | Offer those users the source code of your version |
| Give FLYTIMP or a changed version to others | Yes | Pass on the license, the notices and the source code |
| Deliver packages that FLYTIMP built | Yes, under your own terms | Follow the terms of the installer and of PSAppDeployToolkit |

## Generated packages

The generator copies the PSAppDeployToolkit template and adds FLYTIMP scripts, including detection rules and optional running-app and recovery helpers. The section 7 permission covers FLYTIMP's own contributions to generated output. It allows you to use, change and share that output under terms of your choice without providing source for those contributions. It does not extend to the console or to unrelated programs assembled from its code.

The PSAppDeployToolkit template and library retain their own [LGPL terms](../public/legal/LGPL-3.0.txt). The downloaded template contains COPYING.Lesser. Check the [GPL text](../public/legal/GPL-3.0.txt), applicable source requirements and vendor rights before distributing a package. The permission grants no rights to installers, logos, fonts or third-party scripts.

## Source code offer

Section 13 of the license gives everyone who uses a changed version over a network the right to its source code. The console, the sign-in page and the customer portal link to **License and source code**, which links to the source code of the exact commit that the installed release was built from. If you change FLYTIMP, publish your source code and set its address as `repository` in `package.json` before you build your release. The link then leads to your commit.

## Source repository and release archive

The source repository contains the application, catalogue data, documentation, test fixtures, icons, report fonts and [third-party notices](../public/legal/THIRD-PARTY-NOTICES.txt). It contains a dependency lockfile and no installed node_modules tree.

The archive adds production npm packages and the upstream material bundled in them. Staging removes unused bundles, the PDF/A color profile and an obsolete commented email example in Zod. The release keeps Zod 3.25.76's ESM import graph, license, README and package metadata. In v3/types.js it replaces the Base64 and numeric multiple checks with independent implementations. It does the same in PDFKit for the ellipse and for the conversion of a string into code points, and omits PDFKit's source maps. The emoji and date references remain. The staged PDFKit font modules carry their corresponding Adobe notices. Customer reports are ordinary PDFs with embedded Liberation Sans fonts. PDF/A is unavailable and a request for it raises an explicit error.

The copy of the license in the archive is under `public/legal`. Setup obtains Node.js, the Evergreen and IntuneWin32App modules, PSAppDeployToolkit and Microsoft's Win32 Content Prep Tool separately. Only the PSAppDeployToolkit template appears in generated packages. Its modified scripts also appear in test fixtures.

The legal page uses local files. A clean release build writes the commit into the source link before hashing the staged files. A source checkout or dirty preview links to the repository without claiming a particular commit. Opening the external source link requires network access.

## Automatic checks

Run `npm run --silent licenses -- --inventory` for the JSON release inventory. Each row gives the scope, component, version, license, notice path and review state. Some upstream notices identify a reference release because the package does not identify the revision it used. Rows that still need a review are marked `for decision`.

Run `npm run licenses` after reviewing a dependency change. Use `npm run licenses -- --check` to compare the generated notices with the installed production dependencies. The licensing tests and release checks also check the public assets, license texts and large bundles. The [dependency source review](../public/legal/ORIGINS.txt) records matches in the production packages. The public file inventory covers known third-party assets and embedded icons. The marker check can miss uncredited code and cannot establish authorship, detect every copy or grant redistribution rights.

## Names and artwork

Alexander Rismondo alone holds the rights to FLYTIMP and owns the Rismondo.NET mark. The owner created the FLYTIMP banners, sign-in picture and brand icons with Codex/GPT from OpenAI. The [notice](../public/legal/NOTICE.txt) reserves trademark rights. Third-party marks and artwork remain with their owners.
