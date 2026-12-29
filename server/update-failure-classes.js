import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { cleanText, clipText } from './text-presentation.js';

export const failureClasses = [
  'waiting',
  'no-signed-in-user',
  'reaches-no-device',
  'transient',
  'detection',
  'installer',
  'environment',
  'timeout',
  'reboot',
  'unknown',
];
// Work-account skips and updates that reach no device come from grouped observations.
const failureCodeClass = z.enum([
  'waiting',
  'transient',
  'detection',
  'installer',
  'environment',
  'timeout',
  'reboot',
  'unknown',
]);
const meaning = z.object({ title: z.string().min(1), meaning: z.string().min(1) }).strict();
const clientEvidence = z
  .object({
    imeVersion: z.string().regex(/^\d+\.\d+\.\d+\.\d+$/),
  })
  .strict();

// HRESULT_FROM_WIN32 uses this exact high word; other facilities are not decoded.
const win32ExitCode = (value) => (value >>> 16 === 0x8007 ? value & 0xffff : null);

export const failureCatalogueSchema = z
  .object({
    schemaVersion: z.literal(1),
    classes: z
      .object({
        waiting: meaning,
        'no-signed-in-user': meaning,
        'reaches-no-device': meaning,
        transient: meaning,
        detection: meaning,
        installer: meaning,
        environment: meaning,
        timeout: meaning,
        reboot: meaning,
        unknown: meaning,
      })
      .strict(),
    entries: z.array(
      z
        .object({
          id: z.string().min(1),
          match: z
            .object({
              exitCodes: z.array(z.number().int().min(0).max(0xffffffff)),
              errorHex: z.array(z.string().regex(/^0x[0-9a-f]{8}$/i)),
            })
            .strict(),
          class: failureCodeClass,
          title: z.string().min(1),
          explanation: z.string().min(1),
          remedy: z.enum(['wait', 'revision', 'investigate']),
          basis: z.enum(['official', 'support-answer', 'factory', 'client']),
          clientEvidence: clientEvidence.optional(),
          sources: z.array(
            z
              .string()
              .url()
              .refine(
                (url) => URL.canParse(url) && new URL(url).protocol === 'https:',
                'Sources must use HTTPS',
              ),
          ),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((catalogue, ctx) => {
    const ids = new Set(),
      matches = new Set();
    for (const entry of catalogue.entries) {
      if (entry.basis === 'client' && !entry.clientEvidence)
        ctx.addIssue({ code: 'custom', message: 'Client basis needs IME metadata' });
      // Factory codes are defined by the packages this platform builds; they cite no external page.
      if (!['client', 'factory'].includes(entry.basis) && !entry.sources.length)
        ctx.addIssue({ code: 'custom', message: 'Entry needs an HTTPS source' });
      if (
        entry.clientEvidence &&
        (entry.match.errorHex.length !== 1 || entry.match.exitCodes.length)
      )
        ctx.addIssue({ code: 'custom', message: 'IME metadata must describe one HRESULT' });
      for (const list of [
        entry.match.exitCodes,
        entry.match.errorHex.map((hex) => hex.toUpperCase()),
      ])
        if (new Set(/** @type {(string | number)[]} */ (list)).size !== list.length)
          ctx.addIssue({ code: 'custom', message: 'Duplicate match within entry' });
      if (ids.has(entry.id)) ctx.addIssue({ code: 'custom', message: 'Duplicate entry id' });
      ids.add(entry.id);
      if (!entry.match.exitCodes.length && !entry.match.errorHex.length)
        ctx.addIssue({ code: 'custom', message: 'Entry needs a match' });
      // Reserve equivalent matches reached through decimal, hex or HRESULT decoding.
      const own = new Set([
        ...entry.match.exitCodes,
        ...entry.match.errorHex.map((hex) => Number(hex)),
      ]);
      for (const value of [...own]) {
        const exitCode = win32ExitCode(value);
        if (exitCode !== null) own.add(exitCode);
      }
      for (const value of own) {
        if (matches.has(value)) ctx.addIssue({ code: 'custom', message: 'Duplicate match' });
        matches.add(value);
      }
    }
  });
export const failureCatalogue = failureCatalogueSchema.parse(
  JSON.parse(
    readFileSync(new URL('../catalog/update-failure-classes.json', import.meta.url), 'utf8'),
  ),
);
const entriesByValue = new Map(
  failureCatalogue.entries.flatMap((entry) =>
    [...entry.match.exitCodes, ...entry.match.errorHex.map(Number)].map((value) => [value, entry]),
  ),
);

export function normalizeFailureCode(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^(?:-?\d+|0x[\da-f]{1,8})$/i.test(value.trim())) return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= -0x80000000 && number <= 0xffffffff
    ? number >>> 0
    : null;
}
export function failureHex(value) {
  const number = normalizeFailureCode(value);
  return number === null ? null : '0x' + number.toString(16).toUpperCase().padStart(8, '0');
}
export function uncataloguedFailureTitle(value) {
  const number = normalizeFailureCode(value);
  const code = number === null ? String(value ?? 'Code unavailable') : failureHex(number);
  const exitCode = number === null ? null : win32ExitCode(number);
  const decoded = exitCode
    ? ` - reported as Windows error ${exitCode}; Intune also uses this form for an installer exit code of ${exitCode}`
    : '';
  return code + ' (not yet catalogued)' + decoded;
}

function boundedTitles(values) {
  const titles = values.map(cleanText);
  const included = [];
  for (const title of titles) {
    const left = titles.length - included.length - 1;
    const tail = left ? `, +${left} more` : '';
    const candidate = [...included, title].join(', ');
    if (candidate.length + tail.length > 200) break;
    included.push(title);
  }
  if (!included.length) {
    const tail = titles.length > 1 ? `, +${titles.length - 1} more` : '';
    return clipText(titles[0], 200 - tail.length) + tail;
  }
  const left = titles.length - included.length;
  return included.join(', ') + (left ? `, +${left} more` : '');
}

// All read surfaces use the whole group's raw codes, including legacy records with a partial title.
export function failureGroupTitle(issue) {
  const codes = [...new Set(issue.codes || [])].sort();
  if (issue.class === 'unknown')
    return boundedTitles(
      codes.length
        ? codes.map((errorHex) => {
            const result = classifyFailure({ errorHex });
            if (result.class !== 'unknown')
              return `${errorHex} (${result.title}; classification uncertain)`;
            // Detailed HRESULT decoding is still shown for a single code; a group lists its codes compactly.
            return codes.length > 1 && !result.entryId
              ? `${errorHex} (not yet catalogued)`
              : result.title;
          })
        : [uncataloguedFailureTitle(null)],
    );
  const titles = codes
    .map((errorHex) =>
      classifyFailure({
        errorHex,
        facts: { resilient: issue.classification?.basis === 'factory' },
      }),
    )
    .filter((result) => result.class === issue.class && result.entryId)
    .map((result) => result.title);
  if (issue.classification?.entryId) {
    const entry = failureCatalogue.entries.find(
      (entry) => entry.id === issue.classification.entryId,
    );
    titles.unshift(entry?.title || issue.classification.title);
  }
  return boundedTitles(
    titles.length
      ? [...new Set(titles)]
      : [
          failureCatalogue.classes[issue.class]?.title ||
            issue.classTitle ||
            uncataloguedFailureTitle(null),
        ],
  );
}
/** @param {{errorCode?: number | string, errorHex?: string, facts?: {resilient?: boolean}}} input */
export function classifyFailure({ errorCode, errorHex, facts = {} }, presentation = true) {
  const values = new Set(
    [normalizeFailureCode(errorCode), normalizeFailureCode(errorHex)].filter((v) => v !== null),
  );
  for (const value of [...values]) {
    const exitCode = win32ExitCode(value);
    if (exitCode !== null) values.add(exitCode);
  }
  const matched = [...new Set([...values].map((value) => entriesByValue.get(value)))].filter(
    (entry) =>
      entry &&
      (presentation || entry.class !== 'unknown') &&
      (entry.basis !== 'factory' || facts.resilient === true),
  );
  // Conflicting reported values cannot establish a confirmed classification.
  const entry = matched.length === 1 ? matched[0] : null;
  if (entry)
    return {
      class: entry.class,
      confidence:
        entry.class === 'unknown'
          ? 'unknown'
          : entry.basis === 'support-answer' || entry.basis === 'client'
            ? 'probable'
            : 'confirmed',
      entryId: entry.id,
      title: entry.title,
      explanation: entry.explanation,
      remedy: entry.remedy,
      basis: entry.basis,
      sources: entry.sources,
      ...(entry.basis === 'client' ? { clientEvidence: entry.clientEvidence } : {}),
    };
  return {
    class: 'unknown',
    confidence: 'unknown',
    entryId: null,
    title: !presentation
      ? failureCatalogue.classes.unknown.title
      : matched.length > 1
        ? 'Conflicting reported codes'
        : uncataloguedFailureTitle(errorHex ?? errorCode),
    explanation: null,
    remedy: 'investigate',
    basis: null,
    sources: [],
    rawValue: errorHex ?? errorCode ?? null,
  };
}

// Evaluation keeps the 0.45.1 evidence classification; catalogue meanings belong to reads.
export function classifyFailureForIssue(input) {
  return classifyFailure(input, false);
}

export function failureGroupClassification(issue) {
  // Older records may include client member names. Project the version without rewriting history.
  const stored = issue.classification;
  const persisted = stored?.clientEvidence
    ? { ...stored, clientEvidence: { imeVersion: stored.clientEvidence.imeVersion } }
    : stored;
  if (
    issue.class !== 'unknown' ||
    persisted?.class !== 'unknown' ||
    persisted.confidence !== 'unknown' ||
    persisted.basis === 'factory' ||
    issue.deviceReported ||
    issue.evidenceLabels?.includes('device-reported')
  )
    return persisted;
  const results = [...new Set(issue.codes || [])].map((errorHex) => classifyFailure({ errorHex }));
  if (
    results.length &&
    results[0].entryId &&
    results[0].class === 'unknown' &&
    results.every((result) => result.entryId === results[0].entryId)
  )
    return { ...persisted, title: results[0].title, explanation: results[0].explanation };
  return persisted;
}
