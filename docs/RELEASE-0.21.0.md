# 0.21.0 — Risk insight across Intune inventory

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Risk insight now assesses package publications, Intune applications and the latest installed-software inventory. Each observed version remains separate, so a newer package cannot hide an older installed version. Inventory from a previous customer directory connection is excluded. External applications no longer link to nonexistent package recipes.

## Product identification

The risk page adds application search, finding and unmapped filters, and a reviewed product mapping form. Operators can select a known product or provide its NVD product CPE, optional endoflife.date slug and CISA vendor/product pair. Mappings belong to one customer and directory, require a current revision, and can be reset to automatic recognition. Viewers cannot change them.

Publisher aliases and display-name normalization now recognize Adobe Acrobat Reader DC, Brave, draw.io, Microsoft PowerToys, Microsoft Teams, Mozilla Thunderbird ESR, Nextcloud Desktop, Remote Desktop Manager and RustDesk. Nextcloud Desktop no longer inherits the server's support dates. Advanced IP Scanner remains unmapped: an NVD product identity could not be verified. Unmapped products are explicitly unassessed; a mapping does not create vulnerability coverage where the source has none.

## Feed and isolation fixes

- Customer risk responses include only that customer's product names, feed identities and feed errors. Installation-wide run counts and API key state are reserved for administrators.
- NVD requests are paced across products and pages, retry HTTP 429/503 with bounded backoff, and respect Retry-After. An optional saved API key enables NVD's higher request allowance and survives unrelated settings changes.
- NVD ingestion follows every page, validates progress and publishes a feed only when complete. Failed later pages preserve the previous complete feed. The former 100/200-record ingestion limits are removed.
- NVD version ranges are retained only for the requested product's vulnerable CPE entries. Exact versions, ranges, escaped CPE fields and unrestricted versions are handled separately; unrelated products, rejected CVEs and negated nodes are excluded.
- CISA reports confirmed ransomware use only for `Known`; `Unknown` is not confirmation.
- Older caches are refreshed before use because their product ranges and ransomware flags may be incorrect. Missing, failed or outdated feeds show an incomplete assessment. Manual refresh runs in the background and updates the page as complete feeds arrive.
- Deployment record verification now protects risk settings and customer mappings.

## Limits

Risk insight uses the latest inventory already collected by the console; it does not trigger additional Intune inventory collection. Products still need a reviewed feed identity and version for version-specific CVE assessment. Public feeds can be delayed or rate limited. CISA entries describe product-level exploitation rather than confirmed exposure of a particular installed version or device. The page shows the highest-scored CVEs per application/version while the complete matching feed remains cached.
