import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { UpstreamClient } from '../server/upstream.js';
import { requestIdentity } from '../server/upstream-request-identity.js';
import { SourceFailureError } from '../server/source-failures.js';
import { tempDir } from './temp.js';

const epoch = Date.parse('2026-10-08T22:54:00Z');
const minute = 60000;
const iso = (at) => new Date(at).toISOString();
const seeds = Array.from({ length: 300 }, (_, i) => i + 1);
function random(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

// The oracle uses the contract's time facts and independent hold/guard events.
// It does not call Worker scheduling helpers to decide whether a read is owed.
async function sequence(seed, targeted) {
  const rng = random(seed);
  const dir = tempDir('fix10-model-');
  let time = epoch;
  const now = () => time;
  let store = new Store(join(dir, 'db.sqlite'), { now });
  let worker, upstream, fixturePut;
  let token = 'fixture-A',
    mode = 'network',
    jitter = 0;
  let reads = 0,
    requests = 0,
    writes = 0,
    picks = 0;
  let readGeneration = 0,
    generation = 0;
  let permission,
    scheduledSlot,
    promoted = false,
    guardEnd = 0;
  const holds = new Map();
  const hours = new Map();
  const count = (name) => {
    const hour = Math.floor((time - epoch) / 3600000);
    const counts = hours.get(hour) || { writes: 0, picks: 0, reads: 0 };
    counts[name]++;
    hours.set(hour, counts);
    assert.ok(
      counts.writes <= 80 && counts.picks <= 45 && counts.reads <= 4,
      `ii: bounded activity in simulated hour ${hour}: ${JSON.stringify(counts)}`,
    );
  };
  const trace = [];
  const budget = 4;
  const headers = () => ({ authorization: `Bearer ${token}` });
  const activeHold = () => Math.max(holds.get('*') || 0, holds.get(token) || 0);
  const get = () => store.get('job', 'check');
  const setup = () => {
    const put = store.put.bind(store);
    fixturePut = put;
    store.put = (kind, row) => {
      if (kind === 'job' && row.id === 'check') {
        writes++;
        count('writes');
        const before = get();
        const oldSlot = before?.retry?.slotAt;
        const nextSlot = row.retry?.slotAt;
        if (oldSlot !== nextSlot) {
          const materialised = oldSlot === undefined && nextSlot === before?.notBefore;
          const scheduled = nextSlot !== undefined && nextSlot === scheduledSlot;
          assert.ok(
            scheduled ||
              (permission === 'schedule' && row.retry?.state === 'waiting') ||
              (permission === 'promote' && nextSlot === null) ||
              (permission === 'pickup' && materialised && row.notBefore !== before.notBefore),
            `ix: forbidden slot write ${oldSlot} -> ${nextSlot} (${permission})`,
          );
          if (scheduled || permission === 'schedule') generation++;
          if (scheduled) scheduledSlot = undefined;
        }
        assert.ok(!row.sourceReadFailed || requests > 0, 'vii: no invented request');
        assert.ok((row.retry?.attempts || 0) <= budget, 'iv: attempt budget');
      }
      return put(kind, row);
    };
    upstream = new UpstreamClient({
      now,
      random: () => 0,
      sleep: async (ms) => {
        time += ms;
      },
      fetch: async () => {
        requests++;
        if (mode === 'network') throw Object.assign(Error('socket reset'), { code: 'ECONNRESET' });
        if (mode === 'limited')
          return new Response('{}', { status: 429, headers: { 'retry-after': '1200' } });
        return Response.json({
          version: '1.0.0',
          type: 'msi',
          uri: 'https://example.test/setup.msi',
        });
      },
    });
    worker = new Worker(store, {}, resolve('.'), dir, undefined, {
      now,
      random: () => jitter,
      upstream,
    });
    worker.github = {
      discoveryReadOptions: () => ({ headers: headers() }),
      discover: async () => {
        const sent = requests;
        try {
          const result = await upstream.read('https://api.github.com/fixture', {
            headers: headers(),
            representation: 'json',
          });
          if (mode === 'content')
            throw new SourceFailureError('No candidates', {
              code: 'NO_COMPATIBLE_VARIANT',
              host: 'api.github.com',
              sourceEvidence: { variants: [] },
            });
          return result;
        } finally {
          if (requests > sent) {
            reads++;
            count('reads');
            assert.notEqual(readGeneration, generation, 'iv: two reads for one slot/request');
            readGeneration = generation;
          }
        }
      },
    };
    worker.catalogue = {
      sync: async () => {},
      syncing: false,
      sources: { winget: { updatedAt: iso(time) } },
    };
    worker.lastSyncAttempt = guardEnd ? guardEnd - 3600000 : undefined;
    // Observe scheduling events; the oracle above still owns permission and values.
    const failure = worker.discoveryFailure.bind(worker);
    worker.discoveryFailure = (...args) => {
      const oldPermission = permission;
      permission = args[1].retryExhausted ? 'exhaust' : 'schedule';
      try {
        const outcome = failure(...args);
        if (outcome.waiting) scheduledSlot = outcome.job.retry.slotAt;
        return outcome;
      } finally {
        permission = oldPermission;
      }
    };
    const run = worker.run.bind(worker);
    worker.run = async (job) => {
      if (job.id === 'check') {
        picks++;
        count('picks');
      }
      return run(job);
    };
  };
  const snapshot = (event) => {
    const job = get();
    trace.push({
      event,
      time: iso(time),
      slot: job.retry?.slotAt,
      next: job.notBefore,
      deadline: job.retry?.deadline,
      attempts: job.retry?.attempts,
      state: job.status,
      reads,
      writes,
      picks,
    });
    assert.ok(!job.sourceReadFailed || requests > 0, 'vii: request history');
    if (job.status === 'queued' && job.notBefore)
      assert.ok(Date.parse(job.notBefore) >= time, 'i: displayed next pickup is in the past');
    return job;
  };
  const hold = (duration, scoped = false) => {
    const key = scoped ? token : '*';
    const end = Math.max(holds.get(key) || 0, time + Math.min(duration, 6 * 3600000));
    holds.set(key, end);
    upstream.hold('api.github.com', end - time, {
      scope: scoped ? requestIdentity({ headers: headers() }).quotaScope : '*',
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
  };
  const tick = async (delay = 0) => {
    time += delay;
    const before = get();
    const earned = Date.parse(
      before.retry && Object.hasOwn(before.retry, 'slotAt')
        ? before.retry.slotAt
        : before.notBefore,
    );
    const deadline = Date.parse(before.retry?.deadline);
    const due = !before.notBefore || Date.parse(before.notBefore) <= time;
    const held = activeHold() > time ? activeHold() : 0;
    const guarded = before.retry?.refreshCatalogue && guardEnd > time ? guardEnd : 0;
    const counts = { reads, writes, picks, requests };
    const automaticExhaust = !promoted && earned > deadline;
    const exhaust = automaticExhaust || held > deadline;
    permission = 'pickup';
    await worker.tick();
    permission = undefined;
    const after = get();
    if (before.status === 'queued' && !due) {
      assert.deepEqual(
        { reads, writes, picks, requests },
        counts,
        'ii: activity before pickup time',
      );
    } else if (before.status === 'queued') {
      if (exhaust) {
        assert.equal(reads, counts.reads, 'R1/R2: read during exhausted hold/slot');
        assert.equal(after.retry.state, 'exhausted', 'R2: parked instead of exhausted');
        assert.equal(after.status, 'failed');
      } else if (held || guarded) {
        assert.equal(reads, counts.reads, 'R3/guard: read during hold/guard');
        if (before.retry?.state === 'waiting') {
          assert.equal(after.retry.attempts, before.retry.attempts, 'R3: attempt burned');
          assert.equal(
            after.notBefore,
            iso(Math.max(Number.isFinite(earned) ? earned : 0, held, guarded)),
            'automatic max pickup',
          );
        }
      } else {
        assert.equal(reads, counts.reads + 1, 'iii/vi: owed read lost at pickup');
        if (promoted) assert.equal(reads, counts.reads + 1, 'operator pickup always reads');
        assert.ok(reads === counts.reads + 1, 'iv: one read per pickup');
      }
      if (/paused until the retry window ended/.test(after.error || ''))
        assert.ok(held, 'v: no hold at exhausting pickup');
      if (reads > counts.reads || exhaust) promoted = false;
    }
    // The real client's circuit/retry controls may start a hold during a read.
    // Import that external event for future oracle decisions, never pickup policy.
    if (requests > counts.requests && mode === 'limited') holds.set(token, time + 20 * minute);
    if (after.status === 'queued' && after.retry?.host) {
      const end = upstream.holdUntil('api.github.com', { headers: headers() });
      if (end) holds.set(token, Math.max(holds.get(token) || 0, end));
    }
    snapshot(`tick +${delay}`);
  };
  const promote = (retry = false) => {
    const before = get();
    permission = 'promote';
    worker.queueDiscovery(
      'customer',
      'profile',
      retry ? { retryOf: 'previous-check' } : {},
      'operator',
    );
    permission = undefined;
    generation++;
    promoted = true;
    const end = Math.max(time, activeHold(), before.retry?.refreshCatalogue ? guardEnd : 0);
    assert.equal(get().retry?.slotAt, null, 'operator must clear earned slot');
    assert.equal(
      get().notBefore,
      end > time ? iso(end) : undefined,
      'operator ignores earned lower bound',
    );
    snapshot(retry ? 'Retry' : 'Check now');
  };
  const restart = async (running) => {
    const before = get();
    const counts = { reads, requests, writes, picks };
    const sourceEntry =
      running &&
      rng() < 0.5 &&
      activeHold() <= time &&
      !(before.retry?.refreshCatalogue && guardEnd > time) &&
      !(Date.parse(before.retry?.slotAt) > Date.parse(before.retry?.deadline));
    if (running) {
      assert.ok(
        !before.notBefore || Date.parse(before.notBefore) <= time,
        'valid due crash pickup',
      );
      let reached;
      const entered = new Promise((resolve) => {
        reached = resolve;
      });
      if (sourceEntry)
        worker.github.discover = () => {
          reached();
          return new Promise(() => {});
        };
      else worker.mspBulk = { verifyJob: () => new Promise(() => {}) };
      void worker.run(before);
      if (sourceEntry) await entered;
      assert.equal(get().status, 'running', 'crash after the real running write');
      assert.equal(requests, counts.requests, 'crash before any source request');
    }
    const checkpoint = get();
    store.close();
    store = new Store(join(dir, 'db.sqlite'), { now });
    holds.clear();
    setup();
    permission = 'restart';
    worker.recover();
    permission = undefined;
    const after = get();
    assert.equal(reads, counts.reads, 'startup recovery never reads');
    assert.equal(after.retry?.slotAt, checkpoint.retry?.slotAt, 'ix: restart preserves slot');
    if (running && (before.retry?.restartRequeues || 0) >= 3) {
      assert.equal(after.status, 'failed', 'iii: explicit fourth-restart exemption');
      assert.equal(after.retry.state, 'exhausted');
      assert.equal(after.code, 'SERVICE_RESTARTED');
      assert.equal(after.sourceReadFailed, before.sourceReadFailed ?? false);
      promoted = false;
    } else if (!running) {
      assert.equal(writes, counts.writes, 'queued restart does not write');
    }
    snapshot(
      `restart ${running ? (sourceEntry ? 'at source entry' : 'after running write') : 'queued'}`,
    );
  };
  try {
    store.put('tenant', { id: 'customer' });
    store.put('recipe', {
      id: 'profile',
      tenantId: 'customer',
      name: 'Fixture',
      source: 'github',
      architecture: 'x64',
      filters: {},
    });
    setup();
    const fresh = worker.queueDiscovery('customer', 'profile', { scheduled: true }, 'automatic');
    store.remove('job', fresh.id);
    store.put('job', { ...fresh, id: 'check' });
    generation = 1;
    mode = ['network', 'limited', 'content'][seed % 3];
    jitter = [0, 0.37, 0.5, 0.99][seed % 4];
    if (seed % 7 === 0 || (targeted && seed % 10 === 0)) {
      mode = 'ok';
      hold(20 * minute);
    }
    await tick();
    mode = 'ok';
    // Guaranteed coverage before random events: long pickup-time hold, operator
    // promotion under an overlapping guard, and legacy raised-slot repair.
    if (targeted && seed % 10 === 0) {
      for (let crash = 0; crash < 4; crash++) {
        time = Math.max(time, Date.parse(get().notBefore) || time);
        await restart(true);
      }
      assert.equal(requests, 0, 'deferral-only fourth-restart model trace');
      assert.equal(
        store.get('sourceIssue', 'customer:profile'),
        null,
        'restarts are not deferred source occurrences',
      );
    } else if (targeted && seed % 4 === 0) {
      hold(7 * 3600000);
      await tick(Math.max(0, Date.parse(get().notBefore) - time + 1));
    } else if (targeted && seed % 4 === 1) {
      time += 10000;
      hold(minute);
      promote();
      await tick(Math.max(0, Date.parse(get().notBefore) - time + 1));
    } else if (targeted && seed % 4 === 2) {
      // Load a literal 0.45.1 upgrade row as fixture data, outside model events.
      const job = get();
      fixturePut('job', {
        ...job,
        retry: { ...job.retry, slotAt: iso(Date.parse(job.retry.deadline) + minute) },
      });
      upstream.origins.clear();
      holds.clear();
      promote(true);
      await tick();
    }
    for (let step = 0; step < 35 && get().status === 'queued'; step++) {
      const event = Math.floor(rng() * 9);
      if (event === 0) {
        hold([minute, 20 * minute, 7 * 3600000][Math.floor(rng() * 3)], rng() < 0.5);
        snapshot('hold start/extend');
      } else if (event === 1) {
        upstream.origins.clear();
        holds.clear();
        snapshot('hold expires');
      } else if (event === 2) {
        guardEnd = time + 3600000;
        worker.lastSyncAttempt = time;
        snapshot('guard arm');
      } else if (event === 3) {
        guardEnd = 0;
        worker.lastSyncAttempt = undefined;
        snapshot('guard expire');
      } else if (event === 4) promote(rng() < 0.5);
      else if (event === 5) {
        token = token === 'fixture-A' ? 'fixture-B' : 'fixture-A';
        snapshot('credential change');
      } else if (event === 6) {
        const running = rng() < 0.5;
        if (running) time = Math.max(time, Date.parse(get().notBefore) || time);
        await restart(running);
      } else {
        mode = rng() < 0.35 ? ['network', 'limited', 'content'][Math.floor(rng() * 3)] : 'ok';
        const job = get();
        const delay =
          event === 8
            ? Math.max(0, Date.parse(job.retry.deadline) - time + minute)
            : [10000, 5 * minute, 2 * 3600000][Math.floor(rng() * 3)];
        await tick(delay);
      }
    }
    mode = 'ok';
    upstream.origins.clear();
    holds.clear();
    guardEnd = 0;
    worker.lastSyncAttempt = undefined;
    for (let step = 0; step < 8 && get().status === 'queued'; step++)
      await tick(Math.max(0, Date.parse(get().notBefore) - time + 1) || 10000);
    assert.ok(['succeeded', 'failed'].includes(get().status), 'viii: bounded termination');
    assert.ok(picks <= 45 && writes <= 350 && reads <= 4, 'ii/iv: bounded activity');
    return null;
  } catch (error) {
    return { seed, targeted, message: error.message, trace };
  } finally {
    store.close();
  }
}

test('FIX10 seeded model checks pickup, promotion, read facts and permitted slot writes over 300 sequences', async () => {
  const failures = [];
  for (const targeted of [false, true])
    for (const seed of seeds) {
      const result = await sequence(seed, targeted);
      if (result) failures.push(result);
    }
  assert.equal(
    failures.length,
    0,
    JSON.stringify({ failingSeeds: failures.map((f) => f.seed), failures }, null, 2),
  );
});
