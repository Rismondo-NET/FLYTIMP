import { z } from 'zod';

export const remediationEvidenceLimits = Object.freeze({
  output: 2048,
  markers: 100,
  history: 10,
  retentionDays: 14,
  windowDays: 30,
});
const utc = (value) => {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|\+00:00)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  return new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
};
const timestamp = z.string().max(32).refine(utc);
const optionalTime = z.union([timestamp, z.literal('')]);
const uint = z.number().int().min(0).max(0xffffffff);
const markerSchema = z.object({
  r: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  s: z.enum(['f', 'o']),
  p: z.enum(['i', 'v']),
  v: z.string().regex(/^[0-9A-Za-z._+-]{1,32}$/),
  a: uint,
  c: z.number().int().min(-0x80000000).max(0x7fffffff),
  u: optionalTime,
  k: optionalTime,
});
const waitReasons = Object.freeze({
  conflict: 'A configured application process is running.',
  'discovered-conflict': 'A process running from the installation location was found.',
  'remaining-conflict': 'An application process is still running after the close attempt.',
  'discovery-unavailable': 'The package could not verify running processes.',
  'application-in-use': 'The installer reported that application files are in use.',
  'relaunch-blocking-requires-administrator':
    'Blocking application relaunch requires administrator rights.',
  'unattended-or-multiple-sessions': 'There is no single active user session for the prompt.',
  'interactive-user-changed': 'The active user changed during the prompt.',
  'conflict-outside-user-session':
    'The conflicting process is running outside the active user session.',
  'user-deferral-or-prompt-timeout': 'The user deferred the update or the prompt timed out.',
  'silent-window': 'The configured silent waiting window is active.',
  'defer-interval': 'The interval before showing the next prompt has not elapsed.',
  'user-busy': 'The active user was busy when the package checked.',
});
const waitSchema = z.object({
  i: markerSchema.shape.r,
  v: markerSchema.shape.v,
  t: timestamp,
  r: z.string().refine((value) => Object.hasOwn(waitReasons, value)),
});
export function deviceWaitReason(evidence, markerId, normalizedVersion, now, maxAge) {
  const wait = evidence?.waits?.find(
    (item) => item.markerId === markerId && item.version === normalizedVersion,
  );
  if (!wait || !Object.hasOwn(waitReasons, wait.reason)) return null;
  const age = now - Date.parse(wait.at);
  return age >= 0 && age <= maxAge ? waitReasons[wait.reason] : null;
}
const schema = z.object({
  v: z.literal(1),
  t: timestamp.optional(),
  n: uint.optional(),
  x: uint.optional(),
  m: z.array(z.unknown()).max(remediationEvidenceLimits.markers),
  w: z.unknown().optional(),
  env: z.object({ ime: z.enum(['running', 'stopped', 'absent']), gb: uint }).optional(),
  re: z
    .object({
      n: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      l: optionalTime,
      rb: z.literal(1).optional(),
    })
    .optional(),
  bad: uint.optional(),
});
export function parseRemediationOutput(output) {
  if (typeof output !== 'string' || output.length > remediationEvidenceLimits.output) return null;
  let data;
  try {
    data = JSON.parse(output);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) return null;
  /** @type {import('../types/update-health.js').RemediationMarker[]} */
  const markers = [];
  const ids = new Set();
  let rejectedMarkers = 0;
  for (const raw of parsed.data.m) {
    const value = markerSchema.safeParse(raw);
    if (!value.success || ids.has(value.data.r.toLowerCase())) {
      rejectedMarkers++;
      continue;
    }
    const m = value.data;
    ids.add(m.r.toLowerCase());
    markers.push({
      markerId: m.r.toLowerCase(),
      state: m.s === 'f' ? 'failed' : 'ok',
      phase: m.p === 'i' ? 'install' : 'verify',
      version: m.v,
      attempts: m.a,
      exitCode: m.c,
      lastAttemptAt: m.u || null,
      lastSuccessAt: m.k || null,
    });
  }
  const waits = [];
  const waitIds = new Set();
  for (const raw of Array.isArray(parsed.data.w) ? parsed.data.w.slice(0, 8) : []) {
    const value = waitSchema.safeParse(raw);
    if (!value.success) continue;
    const { i, v, t, r } = value.data;
    const markerId = i.toLowerCase();
    if (waitIds.has(markerId)) continue;
    waitIds.add(markerId);
    waits.push({ markerId, version: v, at: t, reason: r });
  }
  return {
    at: parsed.data.t || null,
    markers,
    waits,
    env: parsed.data.env || null,
    re: parsed.data.re || null,
    bad: parsed.data.bad || 0,
    omitted: parsed.data.x || 0,
    rejectedMarkers,
  };
}
export function remediationObservation(old, output, at) {
  const previous = old?.history || [];
  const observation = {
    at,
    states: Object.fromEntries(
      output.markers.map((m) => [m.markerId, isWaiting(m) ? 'waiting' : m.state]),
    ),
    reevalAt: output.re?.l || null,
  };
  if (previous.length && Date.parse(previous.at(-1).at) >= Date.parse(at)) return old;
  const outcomes = { ...old?.outcomes };
  for (const marker of output.markers) {
    const earlier = previous.findLast((o) => o.states[marker.markerId] === 'failed');
    const result = { ...outcomes[marker.markerId] };
    if (marker.state === 'failed' && !isWaiting(marker) && output.re?.n > 0 && !output.re.rb)
      result.attemptedAt = at;
    if (
      marker.state === 'ok' &&
      earlier &&
      output.re?.n > 0 &&
      !output.re.rb &&
      Date.parse(output.re.l) > Date.parse(earlier.at) &&
      Date.parse(output.re.l) <= Date.parse(at)
    ) {
      result.attemptedAt ||= output.re.l;
      result.recoveredAt = at;
    }
    if (result.attemptedAt || result.recoveredAt) outcomes[marker.markerId] = result;
  }
  const failed = output.markers.some((m) => m.state === 'failed' && !isWaiting(m));
  return {
    ...old,
    markers: output.markers,
    waits: output.waits || [],
    env: output.env,
    re: output.re,
    history: [...previous, observation].slice(-remediationEvidenceLimits.history),
    outcomes: Object.fromEntries(
      Object.entries(outcomes)
        .filter(
          ([, o]) =>
            Date.parse(o.recoveredAt || o.attemptedAt) >=
            Date.parse(at) - remediationEvidenceLimits.windowDays * 86400000,
        )
        .slice(-remediationEvidenceLimits.markers),
    ),
    firstFailedAt: old?.firstFailedAt || (failed ? at : null),
    recoveredAt: Object.values(outcomes).some((o) => o.recoveredAt === at)
      ? at
      : old?.recoveredAt || null,
  };
}
export function remediationEffectiveness(rows, now) {
  const since = now - remediationEvidenceLimits.windowDays * 86400000;
  let attempted = 0,
    recovered = 0;
  for (const row of rows)
    for (const result of Object.values(row.outcomes || {})) {
      const attempt = Date.parse(result.attemptedAt),
        recovery = Date.parse(result.recoveredAt);
      if (attempt >= since && attempt <= now) {
        attempted++;
        if (recovery >= attempt && recovery <= now) recovered++;
      }
    }
  return {
    windowDays: remediationEvidenceLimits.windowDays,
    attempted,
    recovered,
    rate: attempted >= 5 ? recovered / attempted : null,
    detail: attempted < 5 ? 'not enough data' : `${attempted} attempted, ${recovered} recovered`,
    updatedAt: new Date(now).toISOString(),
  };
}
export function validRemediationTime(value) {
  return typeof value === 'string' && value.length <= 32 && utc(value);
}
import { isWaiting } from './reporting-summary.js';
