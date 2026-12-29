import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

export const browserSource = (name) =>
  readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');

export function browserReportLanding() {
  const status = { textContent: '' };
  const period = { textContent: '', hidden: true };
  const actions = { append() {} };
  const root = {
    isConnected: true,
    dataset: {},
    append() {},
    querySelector(selector) {
      return { '[role="status"]': status, '[data-report-period]': period, '.actions': actions }[
        selector
      ];
    },
  };
  return { root, status, period };
}

// The helpers that every page of the console can use.
export const consoleFormatSource =
  browserSource('console-format.js') + browserSource('report-charts.js');

const consoleSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
export const consoleBadgeSource = browserDeclarations(consoleSource, ['badge']);
export const consoleRouteSource = consoleSource.slice(
  consoleSource.indexOf('function readConsoleRoute('),
  consoleSource.indexOf("window.addEventListener('hashchange'"),
);

// Extract complete declarations or calls without depending on their line wrapping.
// Compile candidates without executing them so semicolons inside strings or blocks
// cannot truncate the statement used by a browser fixture.
export function browserStatement(source, pattern) {
  const start = source.search(pattern);
  if (start < 0) throw Error('Browser statement not found: ' + pattern);
  const remaining = source.slice(start);
  for (const boundary of remaining.matchAll(/;/g)) {
    const statement = remaining.slice(0, boundary.index + 1);
    try {
      new Script(statement);
      return statement;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw Error('No complete browser statement: ' + pattern);
}

export function browserDeclarations(source, names) {
  return names
    .map((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return browserStatement(source, new RegExp('^(?:const|let)\\s+' + escaped + '\\s*=', 'm'));
    })
    .join('\n');
}
