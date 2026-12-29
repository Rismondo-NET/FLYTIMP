import { isDeepStrictEqual } from 'node:util';

// Comparison only. Never use this form as a Graph write body.
export function withoutNullProperties(value) {
  if (value === null || value === undefined) return undefined;
  // Keep array positions; JSON digests represent an emptied slot as null.
  if (Array.isArray(value)) return value.map(withoutNullProperties);
  if (typeof value !== 'object') return value;
  const entries = Object.entries(value)
    .map(([k, v]) => [k, withoutNullProperties(v)])
    .filter(([, v]) => v !== undefined);
  return entries.length || !Object.keys(value).length ? Object.fromEntries(entries) : undefined;
}

export function comparableAssignments(rows, fingerprint) {
  return rows
    .map(({ target, settings, ...row }) => {
      const t = withoutNullProperties(target),
        s = withoutNullProperties(settings);
      return {
        ...row,
        ...(t !== undefined ? { target: t } : {}),
        ...(s !== undefined ? { settings: s } : {}),
      };
    })
    .sort((a, b) => fingerprint(a).localeCompare(fingerprint(b)));
}

// Paths only: neither values nor assignment identities are part of the diagnostic.
export function assignmentDifferencePaths(expected, observed) {
  const paths = new Set();
  const add = (path) => {
    if (paths.size < 20) paths.add(path.slice(0, 120));
  };
  const diff = (a, b, path) => {
    if (paths.size >= 20 || Object.is(a, b)) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) add(path || 'assignments');
      for (let i = 0; i < Math.min(a.length, b.length); i++)
        diff(a[i], b[i], path ? `${path}[${i}]` : '');
    } else if (
      a &&
      b &&
      typeof a === 'object' &&
      typeof b === 'object' &&
      !Array.isArray(a) &&
      !Array.isArray(b)
    ) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort())
        diff(a[key], b[key], path ? path + '.' + key : key);
    } else add(path || 'assignments');
  };
  // Cancel exact multiset matches before pairing rows, retaining duplicate counts.
  const remaining = [...observed];
  const unmatched = expected.filter((row) => {
    const index = remaining.findIndex((other) => isDeepStrictEqual(row, other));
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
  if (unmatched.length !== remaining.length) return ['assignments'];
  diff(unmatched, remaining, '');
  return [...paths];
}
