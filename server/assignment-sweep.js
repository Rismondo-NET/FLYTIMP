import { inheritedAssignments, comparisonAssignments } from './assignment-inheritance.js';
import { revisionHash } from './package-revisions.js';
import {
  assignmentSweepCandidates,
  isAssignmentSweep,
  recordSweepOutcome,
  sweepPolicyReady,
  sweepSelectionContext,
  uncoveredAssignments,
} from './assignment-sweep-selection.js';

const interval = 5 * 60000,
  cooldown = 6 * 3600000,
  terminal = ['succeeded', 'recovered', 'cancelled'],
  exhausted = Symbol('Graph list budget exhausted'),
  selectionKinds = ['publication', 'subscription', 'tenant', 'appRemoval', 'deploymentLink'];
const base = 'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps';

export class AssignmentSweep {
  constructor(store, worker) {
    this.store = store;
    this.worker = worker;
    this.now = store.now;
    this.busy = false;
    this.nextScan = 0;
    this.cursor = '';
    this.nextReads = new Map();
  }
  cooling(publication) {
    const saved = publication.assignmentSweep,
      delay = saved?.outcome === 'busy' ? interval : cooldown,
      memory = this.nextReads.get(publication.id),
      renewed =
        memory && memory.at === saved?.at && memory.outcome === saved?.outcome ? memory.until : 0;
    return this.now() < Math.max(renewed, saved ? Date.parse(saved.at) + delay : 0);
  }
  outcome(publication, outcome, details = {}) {
    recordSweepOutcome(this.store, publication, outcome, details);
    const saved = this.store.get(
      'publication',
      publication.id,
      publication.tenantId,
    )?.assignmentSweep;
    this.nextReads.set(publication.id, {
      at: saved?.at,
      outcome,
      until: this.now() + (outcome === 'busy' ? interval : cooldown),
    });
  }
  async consider(tenant, sub, entry, pass) {
    const inheritance = this.worker.assignmentInheritance,
      { line, holder, candidates } = entry,
      policyLine = sub.inheritanceSources ? line : undefined,
      jobs = () => this.store.all('job', tenant.id),
      sameLine = (j) =>
        isAssignmentSweep(j) && j.payload.recipeId === sub.recipeId && j.payload.line === line;
    // Archive expired failures even if their candidate became a protected source or was removed.
    // Recovered sweep attempts are history, not dedupe reservations; normal retire dedupe is unchanged.
    const failures = jobs().filter(
      (j) =>
        sameLine(j) &&
        ['failed', 'interrupted'].includes(j.status) &&
        this.now() >= Date.parse(j.finishedAt || j.createdAt) + cooldown,
    );
    if (failures.length)
      this.store.transaction(() => {
        for (const old of failures)
          this.store.put('job', {
            ...old,
            status: 'recovered',
            recoveredBy: 'assignment-sweep',
            recoveredAt: new Date(this.now()).toISOString(),
          });
      });
    if (jobs().some((j) => sameLine(j) && !terminal.includes(j.status))) return;
    for (const candidate of candidates) {
      if (this.cooling(candidate)) continue;
      const existing = jobs().find(
        (j) =>
          j.kind === 'retire' &&
          j.payload.publicationId === candidate.id &&
          j.payload.successorPublicationId === holder.id &&
          j.status !== 'cancelled' &&
          !(isAssignmentSweep(j) && j.status === 'recovered'),
      );
      // Reuse a succeeded no-op's identity rather than accumulating jobs during contention.
      if (
        existing &&
        !(
          isAssignmentSweep(existing) &&
          existing.status === 'succeeded' &&
          existing.result?.sweepSkipped
        )
      )
        continue;
      if (
        inheritance.unresolved(
          tenant.id,
          sub.recipeId,
          sub.inheritancePolicyId,
          undefined,
          policyLine,
          { includeQueued: true },
        ) ||
        [candidate.appId, holder.appId].some((id) =>
          this.worker.deployment.locks.has(tenant.id + ':' + id),
        )
      ) {
        this.outcome(candidate, 'busy', {
          reason: 'The application line has unfinished work or an edit in progress.',
        });
        return;
      }
      if (pass.jobs >= 3 || pass.calls >= 8) return;
      const revision = this.store.revisions(selectionKinds);
      const stable = () =>
        revision === this.store.revisions(selectionKinds) &&
        !this.worker.storage?.locked &&
        !this.worker.platformUpdates?.locked;
      try {
        inheritance.available(tenant, sub.recipeId, [candidate.appId, holder.appId]);
      } catch {
        this.outcome(candidate, 'busy', {
          reason: 'The application has unfinished configuration or update rings.',
        });
        return;
      }
      try {
        let rows;
        try {
          rows = await pass.reads.list(tenant, `${base}/${candidate.appId}/assignments`);
        } catch (error) {
          if (error.status !== 404) throw error;
          rows = [];
        }
        if (!stable()) {
          this.outcome(candidate, 'busy', {
            reason: 'Policy or publication records changed during the check.',
          });
          return;
        }
        if (!rows.length) {
          this.store.transaction(() => {
            this.store.put('publication', {
              ...this.store.get('publication', candidate.id, tenant.id),
              assignmentsRetiredAt: new Date(this.now()).toISOString(),
              retiredByPublicationId: holder.id,
            });
            this.store.audit('worker', tenant.id, 'assignments.retired', {
              appId: candidate.appId,
              successorAppId: holder.appId,
              removed: 0,
              sweep: true,
            });
          });
          continue;
        }
        const holderRows = await pass.reads.list(tenant, `${base}/${holder.appId}/assignments`),
          uncovered = uncoveredAssignments(rows, holderRows).length;
        if (!stable()) {
          this.outcome(candidate, 'busy', {
            reason: 'Policy or publication records changed during the check.',
          });
          return;
        }
        if (uncovered) {
          this.outcome(candidate, 'differs', {
            reason:
              'The current version does not cover all groups, filters and assignment intents.',
            uncovered,
          });
          continue;
        }
        const reason = await inheritance.sweepReferenceReason(tenant, candidate, holder, {
          ...pass.reads,
          publications: pass.context.groups.get(tenant.id + ':' + sub.recipeId),
        });
        if (!stable()) {
          this.outcome(candidate, 'busy', {
            reason: 'Policy or publication records changed during the check.',
          });
          return;
        }
        if (reason) {
          this.outcome(candidate, 'referenced', { reason });
          continue;
        }
        // Validate supported direct targets with the same canonicalization the retirement uses.
        const payload = {
          sweep: true,
          automatic: true,
          supersede: false,
          policyId: sub.inheritancePolicyId,
          directoryId: tenant.directoryId,
          line,
          recipeId: sub.recipeId,
          publicationId: candidate.id,
          successorPublicationId: holder.id,
          expectedRows: inheritedAssignments(rows)
            .map((row) => revisionHash(row))
            .sort(),
          expectedSuccessorDigest: revisionHash(inheritedAssignments(holderRows)),
          expectedSuccessorComparisonDigest: revisionHash(comparisonAssignments(holderRows)),
          expectedAssignments: inheritedAssignments(rows),
        };
        let queued = false;
        this.store.transaction(() => {
          if (
            !stable() ||
            inheritance.unresolved(
              tenant.id,
              sub.recipeId,
              sub.inheritancePolicyId,
              undefined,
              policyLine,
              { includeQueued: true },
            )
          )
            return;
          const job = existing
            ? this.store.put('job', {
                ...existing,
                payload,
                status: 'queued',
                createdAt: new Date(this.now()).toISOString(),
                notBefore: undefined,
                deliveryRetry: undefined,
                waitReason: undefined,
                message: undefined,
                result: undefined,
                startedAt: undefined,
                finishedAt: undefined,
                error: undefined,
              })
            : this.worker.enqueue('retire', tenant.id, payload, 'automatic');
          this.store.audit('scheduler', tenant.id, 'assignments.sweep.queued', {
            recipeId: sub.recipeId,
            publicationId: candidate.id,
            successorPublicationId: holder.id,
            jobId: job.id,
          });
          pass.jobs++;
          queued = true;
        });
        if (queued) this.outcome(candidate, 'queued');
        return;
      } catch (error) {
        if (error === exhausted) return;
        this.outcome(candidate, 'error', { reason: String(error.message || error).slice(0, 300) });
      }
    }
  }
  async tick() {
    if (this.busy || this.now() < this.nextScan) return;
    this.busy = true;
    try {
      if (this.worker.storage?.locked || this.worker.platformUpdates?.locked) return;
      this.nextScan = this.now() + interval;
      const subscriptions = this.store.all('subscription'),
        context = sweepSelectionContext(
          this.store.all('publication'),
          subscriptions,
          this.store.all('appRemoval'),
          this.store.all('deploymentLink'),
        ),
        tenants = new Map(this.store.all('tenant').map((t) => [t.id, t])),
        recipes = subscriptions
          .filter(
            (s) =>
              sweepPolicyReady(s, tenants.get(s.tenantId)) &&
              this.store.get('recipe', s.recipeId, s.tenantId),
          )
          .sort((a, b) => a.id.localeCompare(b.id)),
        cache = new Map(),
        pass = {
          calls: 0,
          jobs: 0,
          context,
          reads: {
            request: (tenant, path) => this.worker.graph.request(tenant, path),
            list: async (tenant, path) => {
              const key = tenant.id + ':' + path;
              if (cache.has(key)) return cache.get(key);
              if (pass.calls >= 8) throw exhausted;
              pass.calls++;
              const rows = await this.worker.graph.list(tenant, path);
              cache.set(key, rows);
              return rows;
            },
          },
        };
      let start = recipes.findIndex((s) => s.id > this.cursor);
      if (start < 0) start = 0;
      for (let offset = 0; offset < Math.min(25, recipes.length); offset++) {
        if (pass.jobs >= 3 || pass.calls >= 8) break;
        const sub = recipes[(start + offset) % recipes.length],
          tenant = tenants.get(sub.tenantId);
        this.cursor = sub.id;
        const entries = assignmentSweepCandidates(
          sub,
          context.groups.get(tenant.id + ':' + sub.recipeId) || [],
          context,
        );
        for (const entry of entries) await this.consider(tenant, sub, entry, pass);
      }
    } catch (error) {
      try {
        this.store.audit('scheduler', '', 'assignments.sweep.failed', {
          reason: String(error.message || error).slice(0, 300),
        });
      } catch {
        /* Store closed while the control pass finished. */
      }
    } finally {
      this.busy = false;
    }
  }
}
