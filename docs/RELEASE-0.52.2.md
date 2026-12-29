# FLYTIMP 0.52.2

[Documentation home](README.md) · [FLYTIMP 0.52.1](RELEASE-0.52.1.md)

This patch release redesigns the whole console. Every page, tab and dialog was audited against one set of design rules and reworked. It changes no packaging, catalogue or build key, so installing it causes no rebuilds and no content refresh. One server rule changes: how Risk insight ranks findings.

## Upgrade notes

- Install it like any platform update. Nothing needs to be done afterwards.
- **Risk insight priority.** "Act now" is now reserved for a known-exploited vulnerability (CISA KEV) on a version that is behind, or a version line past end of support. A high CVSS score alone shows as "Review". Risk notifications follow the same rule, so findings with a high score but no known exploitation are sent as warnings instead of critical.

## The console as a whole

- Styles written for the sidebar no longer leak into pages. This makes the deployment summary readable in light mode again (1.12:1 → 11.86:1 contrast), stops the Setup guide's step list from stretching to the window height, and shows the Retention and Storage tabs as tabs.
- Cards, borders and the page background are easier to tell apart in both appearances.
- Lime marks only the one main action of a view, the selected navigation and keyboard focus. Delete confirmations use the destructive style, and a disabled main button no longer looks active.
- Page headers keep one main action and at most two others. Further actions go in one keyboard-accessible "…" menu, which is the same menu everywhere. A menu that would hold a single action shows that action instead.
- One tab style, one table behaviour (sorting from six rows, no scrolling inside the page), one text width and two dialog sizes.
- Times read as phrases ("5 min ago", "Waiting 3 h"), never "just now ago".

## Pages

- **Overview:** Open Jobs and Job history in the attention panel. The all-customer view is called "Attention across customers".
- **Application page:** one breadcrumb (Customer / Applications / App), the facts and actions in the header, no orphan buttons or single-line cards, row actions in menus, and settings as a list.
- **Deploy:** a search-first group picker with selected groups as chips that works with large directories, exclusions as their own section, and the reason shown once when a deployment is blocked.
- **Deployment progress:** a content-sized dialog with a connected stepper, the state and timing of each step, what the current step is doing, a direct link to each job, the reason beside a stopped step, and a compact summary with next actions when done.
- **Applications, Intune apps, Packages & jobs, Retention:** one Refresh, Publish only when not yet published, and readable tabs.
- **Catalogue:** a table with one header row. Maintained recipes is a table with a computed count.
- **Rollouts:** one main action per page (Resume while paused). Health gates use weekday and time fields and the time-zone picker instead of typed syntax.
- **Customers and MSP pages:** shared figures and consistent counts, readable authentication labels, onboarding blueprints with form fields instead of JSON, and right-sized Find and Connect customer dialogs.
- **Setup guide:** the current step never shows as done, the text follows the real state, a blocked Continue explains why on the page, and the layout uses the width.
- **Risk insight:** the priority rule above, the feed refresh beside "Last refresh" instead of as the main action, and row actions in a menu.
- **Devices & reports, Automation, Settings:** plain confirmations for device sync and log collection, one save model per settings tab, and the time-zone picker in customer reports.
- **Platform updates:** the progress shows the versions, five stages with the latest server message, keeps the last confirmed step when the connection drops, and has one recovery action and a summary with Reload console.
- **Sign-in and customer portal:** the sign-in form appears directly when local accounts are the only method. The portal uses the console's design, hides a single-customer selector and no longer shows report IDs.

## Testing

Screen-reader speech and browsers other than Chromium were not tested.
