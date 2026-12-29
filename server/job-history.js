import { z } from 'zod';
import { canDismissFinishedJob } from './job-dismissal.js';

const policy = z.object({ days: z.number().int().min(7).max(365) }).strict();
const policyKind = 'jobHistoryPolicy',
  dayMs = 86400000;

function expired(job, cutoff, needsAttention) {
  if (!canDismissFinishedJob(job, needsAttention)) return false;
  const outcomeTimes = [job.finishedAt, job.recoveredAt, job.dismissedAt]
    .filter((value) => typeof value === 'string')
    .map((value) => Date.parse(value))
    .filter(Number.isFinite);
  return outcomeTimes.length > 0 && Math.max(...outcomeTimes) < cutoff;
}

export class JobHistory {
  /** @param {import('./store.js').Store} store */
  constructor(store) {
    this.store = store;
    // List reads use the startup value or the value saved by the policy route.
    const saved = policy.safeParse({ days: store.get(policyKind, 'global')?.days });
    this.retentionDays = saved.success ? saved.data.days : 30;
  }

  days() {
    return this.retentionDays;
  }

  save(input, actor) {
    const { days } = policy.parse(input);
    const previousDays = this.days();
    if (days !== previousDays) {
      this.store.transaction(() => {
        this.store.put(policyKind, { id: 'global', days });
        this.store.audit(actor, '', 'jobs.history.policy.updated', { previousDays, days });
      });
      this.retentionDays = days;
    }
    return { days };
  }

  expiredManualDismissal(job) {
    return !!job.dismissedAt && expired(job, this.store.now() - this.days() * dayMs, false);
  }

  list(jobs) {
    const cutoff = this.store.now() - this.days() * dayMs;
    return jobs.filter((job) => !expired(job, cutoff, job.needsAttention));
  }
}

export function registerJobHistoryPolicy(app, adminOnly, history) {
  app.get('/api/job-history/policy', adminOnly, (_req, res) => res.json({ days: history.days() }));
  app.put('/api/job-history/policy', adminOnly, (req, res) =>
    res.json(history.save(req.body, req.user.id)),
  );
}

/** Filter the existing workspace response after attention is computed over all job evidence. */
export function registerJobHistoryProjection(scoped, history) {
  scoped.get('/state', (_req, res, next) => {
    const send = res.json.bind(res);
    res.json = (state) => {
      res.json = send;
      if (!Array.isArray(state?.job)) return send(state);
      const hasJobHistoryByRecipe = Object.create(null);
      for (const job of state.job) {
        const recipeId = job.payload?.recipeId;
        if (recipeId) hasJobHistoryByRecipe[recipeId] = true;
      }
      return send({
        ...state,
        job: history.list(state.job),
        jobHistoryDays: history.days(),
        hasJobHistoryByRecipe,
      });
    };
    next();
  });
}
