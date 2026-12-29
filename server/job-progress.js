// What a running job does right now. It is kept in memory only: a progress tick writes no record
// and moves no revision, and after a restart there is nothing to correct.
const marker = 'FACTORY_PROGRESS:';
// The order of a job's steps. A line names one of them and never carries text of its own.
const jobSteps = {
  build: ['prepare', 'download', 'verify', 'assemble', 'sign', 'package', 'check'],
  publish: ['connect', 'create', 'upload', 'finish', 'confirm', 'configure'],
};
const stepNames = new Set(Object.values(jobSteps).flat());
const maxLineLength = 200;
const usualRuns = 5;

/** @typedef {{step: string, done?: number, total?: number}} ProgressReport */

/**
 * Showing progress never decides how work ends: whatever the listener throws stays here.
 * @template {unknown[]} A
 * @param {((...args: A) => void) | undefined} listener
 * @returns {(...args: A) => void}
 */
export const guarded =
  (listener) =>
  (...args) => {
    try {
      listener?.(...args);
    } catch {}
  };

/** @param {unknown} value */
const size = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Only a known step and two sizes leave this function; everything else in a line is discarded.
 * @param {string} line
 * @returns {ProgressReport | null}
 */
export function readProgressLine(line) {
  if (line.length > maxLineLength) return null;
  let value;
  try {
    value = JSON.parse(line.slice(marker.length));
  } catch {
    return null;
  }
  if (!stepNames.has(value?.step)) return null;
  return { step: value.step, done: size(value.done), total: size(value.total) };
}

/**
 * Listens to a worker's output and reports its progress lines. It only listens: the output itself
 * goes to the check of the result unchanged, as if nobody read it here.
 *
 * The lines carry no secret: one that imitates them can only change what is displayed, and no
 * installer runs during a build.
 * @param {(report: ProgressReport) => void} [onProgress]
 * @returns {(text: string) => void}
 */
export function progressReader(onProgress = undefined) {
  let line = '';
  return guarded((/** @type {string} */ text) => {
    for (const [part] of text.matchAll(/[^\r\n]+|[\r\n]/g)) {
      if (part !== '\r' && part !== '\n') {
        // A line that is too long is none of ours, so its beginning is enough.
        if (line.length <= maxLineLength) line += part.slice(0, maxLineLength + 1);
        continue;
      }
      const report = line.startsWith(marker) ? readProgressLine(line) : null;
      line = '';
      if (report) guarded(onProgress)(report);
    }
  });
}
/** Text for a person, without the lines that were meant for the reader above. @param {string} text */
export const withoutProgress = (text) => text.replace(/^FACTORY_PROGRESS:.*(?:[\r\n]+|$)/gm, '');

/**
 * What the running jobs of this process do now. Nothing in here throws: showing progress never
 * decides how a job ends.
 */
export class JobProgress {
  /** @param {import('./store.js').Store} store @param {() => number} now */
  constructor(store, now) {
    this.store = store;
    this.now = now;
    this.report = guarded(this.report.bind(this));
    /** @type {Map<string, {attemptId?: string, reached: string[], ahead: string[], done?: number, total?: number, since: string}>} */
    this.running = new Map();
    /** @type {Map<string, number | undefined>} */
    this.usual = new Map();
  }
  /** @param {any} job */
  entry(job) {
    const entry = this.running.get(job.id);
    return entry?.attemptId === job.attemptId ? entry : undefined;
  }
  /** @param {any} job a job that has just been admitted */
  start(job) {
    if (!Object.hasOwn(jobSteps, job.kind)) return;
    this.running.set(job.id, {
      attemptId: job.attemptId,
      reached: [],
      ahead: [],
      since: job.startedAt,
    });
    // An upload can turn out to be one that Intune already has, so its first step is not known yet.
    if (job.kind === 'build') this.report(job, { step: 'prepare' });
  }
  /** No existing package fits, so the build goes through all its steps and those ahead can be named.
   * An upload may find its app or its content in Intune, so it names a step only when it begins.
   * @param {any} job */
  expectBuild(job) {
    const entry = this.entry(job);
    if (!entry) return;
    const { recipe, settings } = job.payload || {},
      skipped = {
        download: recipe?.source === 'custom',
        sign: !settings?.codeSigning?.enabled,
      };
    entry.ahead = jobSteps.build.filter((step) => !skipped[step]);
  }
  /** Steps only move forward; a late or unknown one changes nothing.
   * @param {any} job @param {ProgressReport} report */
  report(job, { step, done, total }) {
    const entry = this.entry(job);
    if (!entry) return;
    const order = jobSteps[job.kind],
      current = entry.reached.at(-1);
    if (order.indexOf(step) < Math.max(0, order.indexOf(current))) return;
    // The clock comes first: if it fails, the earlier step stays as it was.
    if (step !== current) {
      entry.since = new Date(this.now()).toISOString();
      entry.reached.push(step);
    }
    entry.done = done;
    entry.total = total && total >= (done ?? 0) ? total : undefined;
  }
  /** @param {any} job @returns {(report: ProgressReport) => void} */
  reporter(job) {
    return (report) => this.report(job, report);
  }
  /** @param {any} job */
  end(job) {
    if (this.entry(job)) this.running.delete(job.id);
  }
  /**
   * The live fields of a running job. Whoever may read the job may read them.
   * @param {any} job
   * @returns {import('../types/wire.js').JobLiveView}
   */
  view(job) {
    if (job.status !== 'running') return {};
    let usualMs;
    guarded(() => (usualMs = this.usualMs(job)))();
    const entry = this.entry(job),
      step = entry?.reached.at(-1);
    let progress;
    if (step) {
      const { reached, ahead, done, total, since } = entry,
        order = jobSteps[job.kind];
      // A step that was passed over did not happen and is not listed.
      const steps = [
        ...reached,
        ...ahead.filter((next) => order.indexOf(next) > order.indexOf(step)),
      ];
      progress = { steps, step, done, total, since };
    }
    return { ...(progress && { progress }), ...(usualMs !== undefined && { usualMs }) };
  }
  /**
   * The median run time of the last finished jobs of this kind for the application. It is read once
   * per run: jobs that finish meanwhile change it little, and an open dialog asks every few seconds.
   * @param {any} job
   */
  usualMs(job) {
    const recipeId = job.payload?.recipeId;
    if (!recipeId) return undefined;
    const key = job.id + ':' + job.startedAt;
    if (!this.usual.has(key)) {
      if (this.usual.size >= 50) this.usual.clear();
      const runs = this.store
        .prepare(
          `SELECT json_extract(body,'$.startedAt') AS started, json_extract(body,'$.finishedAt') AS finished
           FROM record_overviews WHERE kind='job' AND tenant=?
             AND json_extract(body,'$.payload.recipeId')=? AND json_extract(body,'$.kind')=?
             AND json_extract(body,'$.status')='succeeded'
             AND coalesce(json_extract(body,'$.result.reused'),0)=0
             AND coalesce(json_extract(body,'$.result.alreadyUpToDate'),0)=0
           ORDER BY finished DESC LIMIT ?`,
        )
        .all(job.tenantId, recipeId, job.kind, usualRuns)
        .map((run) => Date.parse(String(run.finished)) - Date.parse(String(run.started)))
        .filter((ms) => ms > 0)
        .sort((a, b) => a - b);
      const middle = runs.length >> 1;
      this.usual.set(
        key,
        runs.length < 2
          ? undefined
          : runs.length % 2
            ? runs[middle]
            : Math.round((runs[middle - 1] + runs[middle]) / 2),
      );
    }
    return this.usual.get(key);
  }
}
