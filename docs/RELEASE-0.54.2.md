# FLYTIMP 0.54.2

[Documentation home](README.md) · [FLYTIMP 0.54.1](RELEASE-0.54.1.md)

This release makes automatic updates repair themselves when another operation holds the
application, and gives the Jobs panel one layout in both appearances. Nothing in packaging changes,
so no package gets a new build key.

## Upgrade notes

- Install it like any platform update.
- No package needs a rebuild or content refresh, and no stored record kind is added.
- Work that is stuck on 0.54.1 resolves itself after the update, without an operator. This covers
  automatic uploads that failed only because another operation held the application, and package
  updates that stopped before they changed anything in Intune and have since been superseded.
- Campaign stages that failed on 0.54.1 with a temporary error start again on their own.
- Package updates that stopped 14 or more days before the upgrade without switching on their content
  close at once, each with a "Package update closed" attention item.

## Automatic updates repair themselves

- **The fault.** An automatic upload could fail permanently with "Finish the package update in Job
  history before changing this application", and Retry failed the same way. A package update that
  had failed or stopped kept the application locked for good, and other operations that ran into a
  busy application failed instead of waiting.
- **Conflicts wait instead of failing.** A job that meets another operation on the same application
  waits and checks again: every minute for the first hour, every 5 minutes for the next two hours,
  then every 15 minutes. Work waits only for operations that are older or already writing, so a
  newer job never holds up an older one. The wait starts over when the blocking operation changes.
  A package update that has started uploading its new content stops instead when it meets another
  job, a rollout or a deployment workflow, and continues with "Continue package update". It still
  waits for everything it waited for in 0.54.1, such as a held application lock, a version
  transition or a running Intune configuration operation.
- **Every wait ends or is named.**
  - A job that waits on work the platform runs by itself, such as another job or a held lock, ends
    its wait after 14 days at the latest. The platform checks the blocking record itself before it
    ends a wait; when it cannot tell, the job keeps waiting. A content refresh that cannot queue its
    publication because of such work asks for review after 6 hours.
  - A wait on something an operator owns, such as an open deployment workflow, a paused rollout, a
    ring that needs approval or a review, stays open.
  - After 6 hours of waiting, one attention item names the waiting job and links to what blocks it.
- **Stopped package updates settle themselves.**
  - They are never restarted automatically. "Continue package update" stays the operator's
    decision.
  - A stopped update that never sent its new package to Intune no longer blocks other work. It
    closes when a newer version is published on its deployment line, 14 days after it stopped, or
    when its Intune app is confirmed gone.
  - "Continue package update" on an update that stopped 14 or more days ago closes it and asks for a
    new review instead of sending an outdated package.
  - When Intune may already be switching to the new package, other changes to that app wait until
    the platform has confirmed the outcome. One read that shows the new package is enough. An app
    that is gone, or a new package that fails the package identity check, must be confirmed by two
    reads at least 5 minutes apart. Any other result is checked for 6 hours, and the update closes
    with a notice only when two matching reads at least 5 minutes apart still show it then.
- **Cancel always works.** "Cancel package update" is offered in every state that has not finished,
  also while a rollout or another job holds the application. A running update stops before its next
  write to Intune; content it is already uploading finishes uploading but is never switched on. When
  Intune already shows the new package, Cancel completes the update instead. Otherwise the job
  records what Intune showed at that moment, and a notice asks the operator to check the app in
  Intune when Intune may already have the new package.
- **Fixes, refreshes and campaigns.**
  - Stopping, rejecting or expiring an update health fix settles its package update at the same time.
  - A temporary read error before a fix or content refresh starts no longer uses up its approval.
  - Content refresh waits that are blocked by a paused rollout say so and link to the rollout.
  - A campaign and a package update no longer wait for each other.
  - A campaign stage whose job failed with a temporary error is retried up to three times, after 1,
    5 and 15 minutes.
- **Discovery.** When only one deployment line of an application is already current, discovery
  still finishes the other line.
- **Clear messages.** Errors name the blocking job, rollout or retention plan in plain words, and job
  details offer "Open blocking job".
- **Unchanged on purpose.**
  - Two conflicts still fail at once so that an operator decides: the rollout stage of a campaign
    job created by an earlier release when the application already has an active or paused rollout
    (the uploaded publication stays available under Packages), and a direct assignment while a ring
    rollout is active. Application sets wait for the existing rollout instead.
  - Removing an application is an explicit operator action and is not held back by a package update
    that is still being confirmed. That update closes once the app is confirmed gone.

## Version transitions and waiting uploads

Because uploads now wait behind a version transition instead of failing, a transition no longer
counts an upload that is waiting for it, or that was queued after it started, as conflicting work. A
transition that has already started waits for earlier work instead of failing.

## The Jobs panel looks the same in light and dark

The floating Jobs panel and the failed-job cards now have one layout in both appearances. Only the
colours differ.

## Known limitations

- When the work a job waits for changes from running by itself to needing an operator, such as a
  rollout reaching a ring that needs approval, the 6-hour attention item for the waiting job starts
  counting again from that moment.
- A queued job that is held back for an operator decision without an explicit wait, such as a fix
  that still needs approval, counts as work the platform runs by itself. A newer job waiting behind
  it can end its wait after 14 days.
