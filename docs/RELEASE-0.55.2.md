# FLYTIMP 0.55.2

[Documentation home](README.md) · [FLYTIMP 0.55.1](RELEASE-0.55.1.md)

This patch release makes the work that changes one application wait in a clear order. Two pieces
of work never wait for each other, every wait has an exit, and a wait that only a person can end
says so and names the record. It also closes or hands back configuration work that lost its owner,
and redacts signed URLs in every field the console and the API show. Nothing in packaging
changes, so no package gets a new build key.

## Upgrade notes

- Install it like any platform update. Coming from 0.54.2 or earlier, install it from the console,
  because the platform automation routes exist only from 0.55.0 on.
- No package needs a rebuild or content refresh, and no stored record kind is added.
- Work that is waiting when you upgrade keeps its place, its clock and its reason. Intune
  configuration operations of a publication started by earlier releases have no recorded starter;
  one that its publication's configuration still owns is left to that work, and any other goes
  back to an operator with a critical attention item instead of being closed. Hand-over journals
  keep their own recovery, and a version transition closes its own operations.

## One order for work on an application

- **Earlier work goes first.** Rollouts, version transitions, desired configuration plans,
  package updates, guided deployments, campaign targets and delivery jobs take a place in line
  when they are reviewed or queued. A rollout created by a job, guided deployment or campaign
  target takes that record's place. Work that has started writing to Intune always goes first.
- **A waiting record never blocks the work it waits for.** Work that has not written never
  refuses the work its own wait names, directly or through a chain of waits. The automatic and
  operator configuration retries, a resume of a handed-back operation, a plan's dependency steps
  and an assignment job checking its own earlier write all act for their record, so they go ahead
  and the waiting work then continues.
- **A version transition that has written** lets the configuration of its own source and target
  publications, and an assignment job settling a write it already sent, go ahead and waits for
  them. Any other publication configuration, and any new write, waits for the transition.
- **Waits instead of refusals.** Starting or resuming a reviewed version transition behind earlier
  work, a rollout or a retention plan, and starting a reviewed desired configuration plan behind
  earlier work, now waits with the standard back-off and its reason instead of failing. A
  version transition is never cancelled only because a rollout, a configuration operation or a
  pending publication configuration exists. A plan that has not written never turns partial
  because of other work; its 2-hour execution lease still ends the wait.
- **A refused configuration retry changes nothing.** A publication that is completed, or handed
  to an operator, keeps its state when a retry is refused before it starts, so the automatic
  retry never takes over a publication only an operator can retry.

## Every wait shows who can end it

- Every blocker is classified by its live owner with one rule, also through chains of waits. A
  blocker that has finished, been cancelled or no longer exists holds nothing.
- Delivery jobs, version transitions and guided deployments behind work the platform ends by
  itself raise a "still waiting" warning after 6 hours and stop for review after 14 days, unless
  they wait for a rollout, whose rings can legitimately run longer. Waiting rollouts and campaign
  targets raise the warning too but have no 14-day limit. A desired configuration plan that has
  not written stays queued with its reason until its 2-hour execution lease ends the wait.
- Apart from that plan lease and guided deployments (below), waits behind work only a person can
  end never close by themselves. Their critical attention item names and links the record at the
  end of the chain, with its next step: resume, approve, retry or cancel.
- A guided deployment waits behind platform work and stops for attention at once behind work only
  a person can end.
- [Update self-repair](UPDATE-SELF-REPAIR.md#who-waits-for-whom) has the full tables of who waits
  for whom.

## Configuration work without an owner

- Every Intune configuration operation records who started it. A running or transiently stopped
  operation that the automatic publication configuration started stays with that configuration
  while it is still pending, and is closed after 5 idle minutes once its publication has finished
  or no longer exists, keeping its applied changes. An operation an operator started, one whose
  publication configuration was handed to an operator, and one without a recorded starter are
  handed back to an operator with a critical attention item and are never resumed automatically.
  Hand-over journals and version transitions keep their own recovery.
- Resuming a handed-back operation from the configuration page runs the publication's full
  configuration next, so one action unblocks the application when nothing else is wrong. An
  operation that does not belong to a publication is marked as not resumable.
- A crashed operation whose publication configuration was handed to an operator now goes to that
  operator instead of being skipped by recovery.

## Ring validation outside the application lock

- A ring's group and filter validation runs before the per-application lock and is reused for the
  same targets for 15 minutes, so a ring waiting for a health gate or maintenance window does not
  read Graph on every pass. While the customer's write gate is closed, validation reads nothing.
  Six validation failures in a row still pause the ring.

## Stored text is redacted when shown

- Job details, the automation job reads, the activity list, attention items and notification
  history redact signed URLs and loose signatures in every field. Any query parameter whose name
  ends in `sig` or `signature` counts, also as the first parameter. Fields named for an error or a
  failure also lose every other URL query; other fields keep unsigned vendor links readable.
  Stored records are not rewritten.
- Bridge and staging error text is redacted before it is shortened.

## Known limitations

The known limitations listed in the [0.55.0 release notes](RELEASE-0.55.0.md#known-limitations)
still apply.
