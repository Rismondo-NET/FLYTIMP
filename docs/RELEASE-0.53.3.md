# FLYTIMP 0.53.3

[Documentation home](README.md) · [FLYTIMP 0.53.2](RELEASE-0.53.2.md)

This patch release makes the console's first page appear sooner after sign-in. It also redesigns
the update-only companion's target choice and adds excluded groups to it. Nothing in packaging
changes, so no package gets a new build key.

## Upgrade notes

- Install it like any platform update.
- No package needs a rebuild or content refresh, and no stored record kind is added.
- Companions added before 0.53.3 keep their targets and behave as before.

## Faster first page

- **Home appears first.** After sign-in, the console shows Home as soon as the customer's own state
  has loaded. The fleet overview and the readiness checks, which took most of the waiting time,
  now load right after that. Pages that need them show a loading state until they arrive. An
  action or dialog that depends on them, such as building a package or deploying to customers,
  waits for the latest read to finish, also when a refresh is still reading, and reports an error
  instead of using older data when that read fails.
- **Fewer reads.** The customer list and the setup check load in parallel. The fleet overview
  counts applications and looks up application names without reading every recipe, and the
  deployment line report checks that a recipe exists without reading it.
- **Branding and icons stay in memory.** The image cache now keeps up to 128 images within 32 MiB
  and drops the least recently used first, so several branded customers and their application icons
  are not read from disk on every page load.
- **Timing is visible.** Every API response carries a `Server-Timing` header with its handling time.
  A request that takes longer than one second is written to the server log with its route, status,
  duration and event-loop delay, without request data.
- **No checksums for API responses.** API responses are no longer hashed to build an `ETag`, because
  the console reloads them anyway. Public files keep their SHA-256 `ETag` and revalidation.

## Update-only companion targets

- **A clearer choice.** The target choice for the update-only companion, in the deployment review and
  in **Add update-only companion**, is now a set of cards with a short explanation of each option, a
  group search and an assignment summary of what will be written.
- **Specific groups.** Search the synced Entra groups by name or ID and add up to 50. The list shows
  at most eight matches; refine the search to see others. Enter adds only the highlighted group.
- **Excluded groups.** For All devices, All users and specific groups, up to 50 Entra groups can be
  excluded. A group can be either included or excluded, not both. **Same targets as Available**
  keeps following the Available assignment's own exclusions.
- When FLYTIMP checks a companion's assignments, an excluded group is compared by its group alone, so
  the check does not depend on how Intune returns the settings of an exclusion.
- Changing the targets of an existing companion is still not available.
