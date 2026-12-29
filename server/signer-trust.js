import { readFileSync } from 'node:fs';

const quote = (value) => '"' + value.replaceAll('"', '""') + '"';
const values = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const key = (value) => value.toLowerCase();
const sameValues = (left, right) => {
  const a = values(left).map(key),
    b = values(right).map(key);
  return a.length === b.length && a.every((value) => b.includes(value));
};
const printValues = (value) => values(value).join(' / ');
const patternFrom = (cn, org) =>
  [
    ['CN', cn],
    ['O', org],
  ]
    .flatMap(([attribute, entries]) =>
      values(entries)
        .toSorted((a, b) => key(a).localeCompare(key(b)))
        .map((value) => attribute + '=' + quote(value)),
    )
    .join(', ');
const publisherIdentities = new Map(
  Object.entries(
    JSON.parse(
      readFileSync(new URL('../catalog/publisher-identities.json', import.meta.url), 'utf8'),
    ),
  ),
);
export const cataloguedSignerPattern = (publisher) =>
  publisherIdentities.get(String(publisher ?? '').trim());
export function proposedSignerPattern(publisher) {
  const displayName = String(publisher).trim();
  return (
    cataloguedSignerPattern(displayName) || 'CN=' + quote(displayName) + ', O=' + quote(displayName)
  );
}
/** The settings of a profile that decide which installer publishers it accepts. */
export const signerTrust = (recipe) => ({
  requireSignature: !!recipe.requireSignature,
  signerPattern: recipe.signerPattern || '',
  signerIssuer: recipe.signerIssuer || '',
});
/** Old and new publisher settings for the audit entry of a save that changes them. */
export function signerTrustChange(before, after) {
  if (!before || !after) return undefined;
  const change = { before: signerTrust(before), after: signerTrust(after) };
  return JSON.stringify(change.before) === JSON.stringify(change.after) ? undefined : change;
}
export function validSignerPattern(value) {
  if (value === '*') return true;
  try {
    exactSignerPattern(value);
    return Object.keys(signerAttributes(value)).every((key) => key === 'CN' || key === 'O');
  } catch {
    return false;
  }
}
export function signerAttributes(subject, { windows = true, requireBoth = true } = {}) {
  if (windows && /[\r\n]/.test(subject)) throw Error('Invalid DN line break');
  const attributes = {},
    parts = [];
  let value = '',
    quoted = false;
  for (let i = 0; i < subject.length; i++) {
    const ch = subject[i];
    if (ch === '\\' && !windows) {
      if (++i >= subject.length) throw Error('Invalid DN escape');
      value += subject[i];
    } else if (ch === '"') {
      if (quoted && subject[i + 1] === '"') {
        value += windows ? '""' : '"';
        i++;
      } else {
        quoted = !quoted;
        if (windows) value += ch;
      }
    } else if ((ch === ',' || ch === ';') && !quoted) {
      parts.push(value);
      value = '';
    } else value += ch;
  }
  if (quoted) throw Error('Invalid DN quoting');
  parts.push(value);
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i < 1) throw Error('Invalid DN attribute');
    const key = part.slice(0, i).trim().toUpperCase();
    // Windows treats backslashes literally and uses doubled quotes inside quoted values.
    // Preserve controls and invisible characters in evidence so review can identify them.
    const raw = windows
      ? part.slice(i + 1).replace(/^\p{Zs}+|\p{Zs}+$/gu, '')
      : part.slice(i + 1).trim();
    const quotedValue = windows && /^"(?:[^"]|"")*"$/u.test(raw);
    if (windows && !quotedValue && (/"/.test(raw) || /\+\s*[\w.-]+\s*=/.test(raw)))
      throw Error('Ambiguous DN attribute');
    const v = quotedValue ? raw.slice(1, -1).replaceAll('""', '"') : raw;
    if (['CN', 'O'].includes(key)) {
      if (!v) throw Error('Empty signer identity');
      if (Object.hasOwn(attributes, key)) {
        const observed = values(attributes[key]);
        if (!observed.some((value) => value.toLowerCase() === v.toLowerCase()))
          attributes[key] = [...observed, v];
        continue;
      }
    }
    attributes[key] = v;
  }
  if (requireBoth && (!attributes.CN || !attributes.O))
    throw Error('Certificate evidence needs both CN and O');
  return attributes;
}

export const publisherMismatchCode = 'INSTALLER_PUBLISHER_MISMATCH';
const wildcard = /[*?\[\]]/;
// Also the spaces and fillers that render blank but are not the plain space.
const invisibleCertificateCharacters =
  /[\p{Cf}\p{Cc}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}   -   　ᅟᅠ⠀ㅤﾠ]/u;
export function needsLegacySignerReview(recipe) {
  const pattern = String(recipe?.signerPattern || '');
  return recipe?.requireSignature && (!pattern.includes('=') || wildcard.test(pattern));
}
const mismatchPrefix = "Installer publisher mismatch. Signature is Valid; actual signer: '";
const issuerSeparator = "'; actual issuer: '";
const windowsDn = { requireBoth: false };

export function parsePublisherMismatch(message, recipe) {
  if (typeof message !== 'string' || message.length > 8192 || /[\r\n]/.test(message)) return;
  if (!recipe?.requireSignature || typeof recipe.signerPattern !== 'string') return;
  const expectedPattern = recipe.signerPattern,
    expectedIssuer = recipe.signerIssuer || '',
    suffix = `'; expected pattern: '${expectedPattern}'. Review the exact CN/O and issuer certificate identity.`;
  if (!message.startsWith(mismatchPrefix) || !message.endsWith(suffix)) return;
  const parts = message.slice(mismatchPrefix.length, -suffix.length).split(issuerSeparator);
  if (parts.length !== 2) return;
  const [subject, actualIssuer] = parts;
  try {
    const { CN: actualCN, O: actualO } = signerAttributes(subject);
    signerAttributes(actualIssuer, windowsDn);
    const mismatches = [];
    let expectedCN, expectedO;
    try {
      const expected = signerAttributes(exactSignerPattern(expectedPattern), windowsDn);
      if (Object.keys(expected).some((key) => key !== 'CN' && key !== 'O'))
        throw Error('Unexpected signer attribute');
      ({ CN: expectedCN, O: expectedO } = expected);
      for (const [key, found] of [
        ['CN', actualCN],
        ['O', actualO],
      ])
        if (expected[key] !== undefined && !sameValues(expected[key], found)) mismatches.push(key);
    } catch {
      mismatches.push('pattern');
    }
    if (expectedIssuer && actualIssuer !== expectedIssuer) {
      // PowerShell already refused this combination. When the subject matches, the pin is
      // the remaining check. With both inputs changed, ignore display-only DN formatting.
      let issuerChanged = true;
      if (mismatches.length) {
        try {
          issuerChanged =
            JSON.stringify(signerAttributes(actualIssuer, windowsDn)) !==
            JSON.stringify(signerAttributes(expectedIssuer, windowsDn));
        } catch {
          // An unparseable pin is also unusable by the packaging worker.
        }
      }
      if (issuerChanged) mismatches.push('issuer');
    }
    if (!mismatches.length) return;
    return {
      signatureStatus: 'Valid',
      actualCN: printValues(actualCN),
      actualO: printValues(actualO),
      ...(Array.isArray(actualCN) ? { actualCNs: actualCN } : {}),
      ...(Array.isArray(actualO) ? { actualOs: actualO } : {}),
      actualIssuer,
      expectedCN: expectedCN === undefined ? undefined : printValues(expectedCN),
      expectedO: expectedO === undefined ? undefined : printValues(expectedO),
      expectedPattern,
      expectedIssuer,
      mismatches,
    };
  } catch {
    // The error is still recorded verbatim when it cannot be decoded safely.
  }
}

export function publisherTrustPattern(details) {
  const actualCN = values(details.actualCNs ?? details.actualCN);
  const actualO = values(details.actualOs ?? details.actualO);
  if (
    [...actualCN, ...actualO, details.actualIssuer].some((value) =>
      invisibleCertificateCharacters.test(value),
    )
  )
    throw Error(
      'The certificate identity contains invisible characters. Review it in application settings.',
    );
  if (
    wildcard.test(details.expectedPattern) ||
    [...actualCN, ...actualO].some((value) => wildcard.test(value))
  )
    throw Error(
      'Review wildcard publisher settings and enter exact CN and O in application settings.',
    );
  const pattern = patternFrom(actualCN, actualO);
  const attributes = signerAttributes(pattern);
  if (!sameValues(attributes.CN, actualCN) || !sameValues(attributes.O, actualO))
    throw Error(
      'The certificate identity cannot be represented exactly. Review it in application settings.',
    );
  return pattern;
}
export function exactSignerPattern(pattern) {
  const value = String(pattern || '').trim();
  if (/[*?\[\]]/.test(value))
    throw Error('Review this legacy signer pattern and enter exact CN/O certificate values.');
  return value;
}
// Unsupported wildcard syntax stays on the review list. These legacy forms use PowerShell's
// case-insensitive string wildcards, including escaped literals and character ranges.
export function legacySignerMatches(subject, pattern) {
  let source = '';
  const literal = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '`') {
      if (++i === pattern.length) throw Error('Invalid wildcard escape');
      source += literal(pattern[i]);
    } else if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end < 0) throw Error('Invalid wildcard range');
      const range = pattern.slice(i + 1, end);
      if (!/^[A-Za-z0-9 -]+$/.test(range)) throw Error('Review complex wildcard range');
      source += '[' + range + ']';
      i = end;
    } else source += literal(c);
  }
  return new RegExp('^' + source + '$', 'iu').test(subject);
}
export function signerMigrationPlan(store) {
  const changes = [],
    review = [],
    builds = store
      .all('build')
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  for (const kind of ['recipe', 'library'])
    for (const row of store.all(kind)) {
      const recipe = kind === 'library' ? row.recipe : row,
        pattern = String(recipe?.signerPattern || '');
      if (!needsLegacySignerReview(recipe)) continue;
      try {
        const evidence = [];
        for (const b of builds) {
          if (
            kind === 'recipe'
              ? b.tenantId !== row.tenantId || b.recipeId !== row.id
              : b.libraryId !== row.id && b.recipe?.libraryId !== row.id
          )
            continue;
          const job = store.get('job', b.id);
          if (
            (b.status && !['succeeded', 'completed'].includes(b.status)) ||
            (job && !['succeeded', 'recovered'].includes(job.status))
          )
            continue;
          const subject =
            b.signer ||
            (b.signerIdentity?.commonName && b.signerIdentity?.organization
              ? 'CN=' +
                quote(b.signerIdentity.commonName) +
                ', O=' +
                quote(b.signerIdentity.organization)
              : '');
          if (!subject || !legacySignerMatches(subject, pattern)) continue;
          const a = signerAttributes(subject, { windows: false });
          evidence.push({ buildId: b.id, to: patternFrom(a.CN, a.O) });
        }
        if (!evidence.length)
          throw Error('No successful build certificate evidence matches this legacy pattern.');
        if (new Set(evidence.map((e) => e.to.toLowerCase())).size !== 1)
          throw Error('Conflicting successful build certificate subjects need review.');
        changes.push({ kind, id: row.id, tenantId: row.tenantId, from: pattern, ...evidence[0] });
      } catch (error) {
        review.push({
          kind,
          id: row.id,
          tenantId: row.tenantId,
          from: pattern,
          reason: error.message,
        });
      }
    }
  return { changes, review };
}
function writeSignerChanges(store, plan) {
  for (const change of plan.changes) {
    const row = store.get(change.kind, change.id),
      recipe = change.kind === 'library' ? row?.recipe : row;
    if (!recipe || recipe.signerPattern !== change.from)
      throw Error('Signer configuration changed; review the migration again.');
    const updated = { ...recipe, signerPattern: change.to };
    store.put(
      change.kind,
      change.kind === 'library'
        ? { ...row, recipe: updated, revision: (row.revision || 1) + 1 }
        : updated,
    );
    store.audit('migration', row.tenantId || '', 'signer.migrated', {
      kind: change.kind,
      id: change.id,
      from: change.from,
      to: change.to,
      buildId: change.buildId,
    });
  }
}
// Keep the exact from/to evidence so readiness can compare a migrated recipe without
// changing the immutable build identity or invalidating its existing validation records.
function recordSignerChanges(store, changes, review) {
  const old = store.get('migration', 'signer-evidence-v1'),
    recorded = [
      ...(old?.changes ||
        store.db
          .prepare("SELECT tenant,detail FROM audit WHERE action='signer.migrated' ORDER BY seq")
          .all()
          .map((row) => ({ ...JSON.parse(row.detail), tenantId: row.tenant || undefined }))),
    ];
  for (const change of changes)
    if (
      !recorded.some(
        (c) =>
          c.kind === change.kind &&
          c.id === change.id &&
          c.tenantId === change.tenantId &&
          c.from === change.from &&
          c.to === change.to,
      )
    )
      recorded.push(change);
  store.put('migration', {
    ...old,
    id: 'signer-evidence-v1',
    changes: recorded,
    review: review ?? old?.review ?? [],
  });
}
export function signerComparisonRecipe(store, recipe, build) {
  if (!recipe || recipe.signerPattern === build.recipe?.signerPattern) return recipe;
  const recorded = store.get('migration', 'signer-evidence-v1')?.changes || [];
  return recorded.some(
    (c) =>
      c.kind === 'recipe' &&
      c.id === build.recipeId &&
      c.tenantId === build.tenantId &&
      c.from === build.recipe?.signerPattern &&
      c.to === recipe.signerPattern,
  )
    ? { ...recipe, signerPattern: build.recipe.signerPattern }
    : recipe;
}
export function applySignerMigration(store, plan) {
  store.transaction(() => {
    const current = signerMigrationPlan(store);
    for (const change of plan.changes)
      if (
        !current.changes.some(
          (c) =>
            c.kind === change.kind &&
            c.id === change.id &&
            c.from === change.from &&
            c.to === change.to &&
            c.buildId === change.buildId,
        )
      )
        throw Error('Signer configuration or evidence changed; review the migration again.');
    writeSignerChanges(store, plan);
    recordSignerChanges(store, plan.changes);
  });
}
export function migrateSignerTrust(store) {
  const old = store.get('migration', 'signer-evidence-v1');
  if (old?.changes) return;
  store.transaction(() => {
    if (old) {
      // Earlier versions kept the migration evidence only in the durable audit log.
      // Read all migration events, not the paginated recent-events view.
      recordSignerChanges(store, []);
    } else {
      const plan = signerMigrationPlan(store);
      writeSignerChanges(store, plan);
      recordSignerChanges(store, plan.changes, plan.review);
    }
  });
}
