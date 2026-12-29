// Retry chains: the connected group of jobs linked by payload.retryOf in either direction.
import { discoveryBuildIntent } from './source-issues.js';
import { unresolvedUpload } from './upload-state.js';
import { unresolvedAssignmentWrite } from './delivery-outcome.js';

const SWEEP_INTERVAL_MS = 5 * 60000;
const SWEEP_BATCH = 100;

/** @param {any[]} jobs
 * @returns {Map<string, any[]>} every job id mapped to the members of its chain */
export function retryChains(jobs) {
  const byId = new Map(jobs.map((j) => [j.id, j])),
    links = new Map(),
    chains = new Map();
  for (const job of jobs) {
    if (!links.has(job.id)) links.set(job.id, new Set());
    const parent = job.payload?.retryOf;
    if (!parent) continue;
    if (!links.has(parent)) links.set(parent, new Set());
    links.get(job.id).add(parent);
    links.get(parent).add(job.id);
  }
  for (const job of jobs) {
    if (chains.has(job.id)) continue;
    const pending = [job.id],
      seen = new Set(),
      chain = [];
    while (pending.length) {
      const id = pending.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      if (byId.has(id)) chain.push(byId.get(id));
      pending.push(...(links.get(id) || []));
    }
    for (const member of chain) chains.set(member.id, chain);
  }
  return chains;
}

/** Uploads are only resolved this way when they never started; uncertain uploads need reconciliation.
 * A plain source check does not resolve a failed build-intent check. */
export function recoverableByRetry(old, success) {
  return (
    old.id !== success.id &&
    old.tenantId === success.tenantId &&
    old.kind === success.kind &&
    ['failed', 'interrupted'].includes(old.status) &&
    !unresolvedUpload(old) &&
    !unresolvedAssignmentWrite(old) &&
    (old.kind !== 'publish' || old.uploadAttempted === false) &&
    !(discoveryBuildIntent(old) && !discoveryBuildIntent(success))
  );
}

/** Marks the recoverable members of a succeeded job's whole retry chain as recovered.
 * @returns {number} how many jobs were marked */
export function recoverRetryChain(store, job, now) {
  const recoveredAt = new Date(now).toISOString(),
    chain = retryChains(store.overviews('job', job.tenantId)).get(job.id) || [];
  let recovered = 0;
  for (const member of chain) {
    if (!recoverableByRetry(member, job)) continue;
    const old = store.get('job', member.id, job.tenantId);
    if (!old || !recoverableByRetry(old, job)) continue;
    store.put('job', { ...old, status: 'recovered', recoveredBy: job.id, recoveredAt });
    recovered++;
  }
  return recovered;
}

/** Tick-time migration for stored data: a failed job with a later success of the same kind in its
 * chain is recovered. Throttled, bounded, skipped while locked, and silent when nothing changes.
 * @param {any} store
 * @param {{now?: () => number, state: {lastRunAt?: number}, locked?: boolean | (() => boolean)}} options */
export function healRetryChains(store, { now = store.now, state, locked = false }) {
  const clock = now(),
    summary = { recovered: 0 };
  if (
    (typeof locked === 'function' ? locked() : locked) ||
    (state.lastRunAt !== undefined && clock - state.lastRunAt < SWEEP_INTERVAL_MS)
  )
    return summary;
  state.lastRunAt = clock;
  const time = (value) => Date.parse(value),
    recoveredAt = new Date(clock).toISOString(),
    seen = new Set();
  // A job interrupted by a restart has no finish time. It is recovered only with a safe ordering fact:
  // the success is its retry descendant, or the success was created after its latest known timestamp.
  const descendsFrom = (byId, success, member) => {
    const visited = new Set();
    for (
      let id = success.payload?.retryOf;
      id && !visited.has(id);
      id = byId.get(id)?.payload?.retryOf
    ) {
      if (id === member.id) return true;
      visited.add(id);
    }
    return false;
  };
  const laterSuccess = (byId, member, success) => {
    const finished = time(member.finishedAt);
    if (Number.isFinite(finished)) return time(success.finishedAt) > finished;
    if (descendsFrom(byId, success, member)) return true;
    const known = Math.max(
      ...[member.updatedAt, member.startedAt, member.createdAt].map(time).filter(Number.isFinite),
    );
    return Number.isFinite(known) && time(success.createdAt) > known;
  };
  for (const chain of retryChains(store.overviews('job')).values()) {
    if (seen.has(chain)) continue;
    seen.add(chain);
    const successes = chain.filter((j) => j.status === 'succeeded');
    if (!successes.length) continue;
    const byId = new Map(chain.map((j) => [j.id, j]));
    for (const member of chain) {
      const success = successes.find(
        (s) => recoverableByRetry(member, s) && laterSuccess(byId, member, s),
      );
      if (!success) continue;
      if (summary.recovered >= SWEEP_BATCH) return summary;
      const old = store.get('job', member.id, member.tenantId);
      if (!old || !recoverableByRetry(old, success)) continue;
      store.put('job', { ...old, status: 'recovered', recoveredBy: success.id, recoveredAt });
      summary.recovered++;
    }
  }
  return summary;
}
