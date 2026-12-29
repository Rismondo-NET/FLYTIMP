# FLYTIMP 0.53.1

[Documentation home](README.md) · [FLYTIMP 0.53.0](RELEASE-0.53.0.md)

This patch release corrects five statements on the application page that contradicted each other
on applications with both an Installation and an Update-only deployment. It also fixes adding an
update-only companion after the Update-only deployment it replaces was deleted, removed or never
finished configuring. It changes no packaging,
catalogue or build key, so installing it causes no rebuilds and no content refresh.

## Upgrade notes

- Install it like any platform update. Nothing needs to be done afterwards.
- Published versions that 0.53.0 reported as packaged with earlier rules still need their content
  refresh. 0.53.0 changed every package's build key once, and an operator approves the refresh in
  Update health, as described in the [0.53.0 notes](RELEASE-0.53.0.md).

## Application page

- **No companion offer when an Update-only deployment already exists.** An application whose
  Update-only deployment has its own reviewed assignment source no longer offers "Add update-only
  companion". The overview no longer shows that notice, and Needs attention no longer lists
  "Company Portal installs need an update-only companion". The companion review already refused
  this case. An application without an Update-only deployment is offered the companion as before.
- **Adding a companion after an Update-only deployment is gone.** A deleted, removed or unfinished
  Update-only deployment no longer blocks the companion as "already has a newer package", and the
  companion becomes the update source instead of the missing deployment.
- **Finished content refreshes leave the overview.** The overview lists only content refreshes that
  are still running or need a decision. Update health → Published content keeps the full list, and
  each finished refresh now shows when it finished.
- **Assignment source shows the last check.** In the update policy table, the assignment source
  shows the result of the last complete Intune check, such as "Assigned", instead of
  "Refresh needed" once that check is five minutes old. The table already states when the check was
  made. A version published after that check still reads "Refresh needed", because the check
  cannot show it. Other pages keep the five-minute rule.
- **Installations explain devices without the app.** "1 of 3" now adds how many reporting devices
  do not have the app, for example devices where an Available app was not installed, or where an
  update-only app does not apply.
- **Outdated packages are described as such.** A published version whose package was built before a
  catalogue or generator change reads "packaged with earlier rules", with the reason and "Rebuild to
  deliver the current package", or "Review the refresh" once the current package is built. It no
  longer says "behind the catalogue", which read as a version being out of date while the header
  said Current.
