import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const allowedReads = {
  // The composition root and standalone entry points use the same system clock.
  'server/clock.js': [
    'export const systemNow = () => Date.now();',
    'export const monotonicNow = () => performance.now();',
  ],
};
const allowedImports = {
  'server/index.js': 'Application composition root',
  'server/catalogue.js': 'Standalone catalogue lookup default',
  'server/customer-reports.js': 'Standalone report period validation default',
  'server/domain.js': 'Default assignment anchor for standalone callers',
  'server/graph.js': 'Standalone Graph client default',
  'server/installer-download.js': 'Standalone installer downloader without a store',
  'server/installer-version.js': 'Standalone installer version inspection default',
  'server/intune-configuration.js': 'Monotonic default for the configuration lock wait budget',
  'server/notifications.js': 'Standalone notification transport and service defaults',
  'server/store.js': 'Standalone store default',
  'server/upstream.js': 'Standalone upstream client default',
  'tools/verify-installation.mjs': 'Installation verifier composition root',
};

function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text;
}

function globalMember(node, name) {
  if (memberName(node) !== name) return false;
  const receiver = ts.skipParentheses(node.expression);
  return ts.isIdentifier(receiver) && ['globalThis', 'global'].includes(receiver.text);
}

function outerParentheses(node) {
  while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
  return node;
}

// This syntax guard covers direct and statically named references. Computed names
// such as globalThis["Da" + "te"], destructured formatters or methods, and formatters
// stored in object literals are outside its scope.
function clockRead(node) {
  const member = memberName(node);
  if (member === 'now' || member === 'Date') {
    const receiver = ts.skipParentheses(node.expression);
    if (member === 'Date') return globalMember(node, 'Date');
    return (ts.isIdentifier(receiver) ? receiver.text : memberName(receiver)) === 'performance';
  }
  if (!ts.isIdentifier(node) || node.text !== 'Date') return false;

  const reference = outerParentheses(node);
  const parent = reference.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === reference) return false;
  if (ts.isDeclarationName(node) && !ts.isShorthandPropertyAssignment(parent)) return false;
  if (parent.expression === reference) {
    if (['parse', 'UTC'].includes(memberName(parent))) return false;
    if (ts.isNewExpression(parent))
      return !parent.arguments?.length || parent.arguments.some(ts.isSpreadElement);
  }
  return true;
}

function dateFormatter(expression) {
  if (!ts.isCallExpression(expression) && !ts.isNewExpression(expression)) return false;
  const callee = ts.skipParentheses(expression.expression);
  if (memberName(callee) !== 'DateTimeFormat') return false;
  const intl = ts.skipParentheses(callee.expression);
  return (ts.isIdentifier(intl) && intl.text === 'Intl') || globalMember(intl, 'Intl');
}

function formatterReads(tree) {
  const assignments = new Map();
  const reads = [];
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      remember(node.name, node.initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      remember(node.left, node.right);
    } else if (ts.isCallExpression(node)) {
      const callee = ts.skipParentheses(node.expression);
      if (
        ['format', 'formatToParts'].includes(memberName(callee)) &&
        (!node.arguments.length ||
          node.arguments.some(ts.isSpreadElement) ||
          ts.skipParentheses(node.arguments[0]).getText(tree) === 'undefined')
      )
        reads.push({ node, callee });
    }
    ts.forEachChild(node, visit);
  }
  function remember(target, value) {
    if (!ts.isIdentifier(target) && memberName(target) === undefined) return;
    const key = target.getText(tree);
    if (!assignments.has(key)) assignments.set(key, []);
    assignments.get(key).push(value);
  }
  function isFormatter(expression, seen) {
    const receiver = ts.skipParentheses(expression);
    if (dateFormatter(receiver)) return true;
    const key = receiver.getText(tree);
    if (seen.has(key)) return false;
    seen.add(key);
    return assignments.get(key)?.some((value) => isFormatter(value, seen));
  }
  visit(tree);
  return reads
    .filter(({ callee }) => isFormatter(callee.expression, new Set()))
    .map(({ node }) => node);
}

function importsSystemClock(node, file) {
  let specifier;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    specifier = node.moduleSpecifier;
  } else if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (
      callee.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(callee) && callee.text === 'require')
    )
      [specifier] = node.arguments;
  }
  if (!specifier || !ts.isStringLiteralLike(specifier)) return false;
  const [path] = specifier.text.split(/[?#]/);
  return path.startsWith('.') && posix.join(posix.dirname(file), path) === 'server/clock.js';
}

function systemClockBinding(node) {
  if (!ts.isImportDeclaration(node) || node.importClause?.name) return;
  const bindings = node.importClause?.namedBindings;
  if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.length !== 1) return;
  const [binding] = bindings.elements;
  if (['systemNow', 'monotonicNow'].includes((binding.propertyName ?? binding.name).text))
    return binding.name;
}

const isDefaultOperator = (node) =>
  ts.isBinaryExpression(node) &&
  [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(
    node.operatorToken.kind,
  );

function exportedValueReferences(tree) {
  const assignments = new Map(),
    references = new Set(),
    followed = new Set();
  function remember(name, value) {
    if (!ts.isIdentifier(name)) return;
    if (!assignments.has(name.text)) assignments.set(name.text, []);
    assignments.get(name.text).push(value);
  }
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      remember(node.name, node.initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      remember(node.left, node.right);
    }
    ts.forEachChild(node, visit);
  }
  function followName(name) {
    references.add(name);
    if (followed.has(name.text)) return;
    followed.add(name.text);
    for (const value of assignments.get(name.text) ?? []) followValue(value);
  }
  function followValue(node) {
    // Exporting a factory does not export the values in its body or parameter defaults.
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (
      ts.isIdentifier(node) &&
      (!ts.isDeclarationName(node) || ts.isShorthandPropertyAssignment(node.parent)) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    )
      followName(node);
    ts.forEachChild(node, followValue);
  }
  visit(tree);
  for (const statement of tree.statements) {
    if (ts.isExportAssignment(statement)) {
      followValue(statement.expression);
    } else if (
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) followName(declaration.name);
        else if (declaration.initializer) followValue(declaration.initializer);
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const name of statement.exportClause.elements)
        followName(name.propertyName ?? name.name);
    }
  }
  return references;
}

function systemClockUseAllowed(node, file) {
  let reference = outerParentheses(node);
  if (ts.isExportSpecifier(reference.parent)) {
    const specifier = reference.parent;
    return (
      !!specifier.parent.parent.moduleSpecifier ||
      (specifier.propertyName ?? specifier.name) !== reference
    );
  }
  if (ts.isDeclarationName(node) && !ts.isShorthandPropertyAssignment(node.parent)) return true;
  if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) return true;
  if (
    ts.isCallExpression(reference.parent) &&
    reference.parent.expression === reference &&
    !reference.parent.arguments.length
  ) {
    reference = outerParentheses(reference.parent);
    const wrapper = reference.parent;
    if (
      ts.isNewExpression(wrapper) &&
      ts.skipParentheses(wrapper.expression).getText() === 'Date' &&
      wrapper.arguments?.length === 1 &&
      wrapper.arguments[0] === reference
    )
      reference = outerParentheses(wrapper);
  }
  const parent = reference.parent;
  if (isDefaultOperator(parent) && parent.right === reference) return true;
  if (ts.isParameter(parent) && parent.initializer === reference) return true;
  let binding = parent;
  while (ts.isBindingElement(binding)) {
    binding = binding.parent.parent;
    if (ts.isParameter(binding)) return parent.initializer === reference;
  }
  return (
    file === 'tools/verify-installation.mjs' &&
    ts.isPropertyAssignment(parent) &&
    parent.name.getText() === 'now' &&
    parent.initializer === reference &&
    ts.isObjectLiteralExpression(parent.parent) &&
    ts.isVariableDeclaration(parent.parent.parent) &&
    parent.parent.parent.name.getText() === 'store'
  );
}

function findClockViolations(sources, { reads = {}, imports = {} } = {}) {
  const failures = [],
    unusedReads = new Map(Object.entries(reads).map(([file, lines]) => [file, [...lines]])),
    unusedImports = new Map(Object.entries(imports));
  for (const { file, source } of sources) {
    const lines = source.split(/\r?\n/),
      tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true),
      allowed = unusedReads.get(file) || [];
    let binding;
    function report(node, text) {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      failures.push(`${file}:${line + 1} ${text}`);
    }
    function visit(node) {
      if (file.startsWith('server/') && clockRead(node)) {
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        const localIndex = allowed.indexOf(lines[line].trim());
        if (localIndex === -1) failures.push(`${file}:${line + 1} ${node.getText(tree)}`);
        else allowed.splice(localIndex, 1);
      }
      if (importsSystemClock(node, file)) {
        const permittedFile = unusedImports.delete(file);
        const imported = systemClockBinding(node);
        if (!permittedFile || !imported) report(node, 'imports or re-exports systemNow');
        else binding = imported;
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (binding) {
      const exported = exportedValueReferences(tree);
      function checkDefaults(node) {
        if (
          ts.isIdentifier(node) &&
          node.text === binding.text &&
          node !== binding &&
          (exported.has(node) || !systemClockUseAllowed(node, file))
        )
          report(node, 'uses systemNow outside a clock default');
        ts.forEachChild(node, checkDefaults);
      }
      checkDefaults(tree);
    }
    if (file.startsWith('server/')) {
      for (const read of formatterReads(tree)) report(read, 'formats the current time implicitly');
    }
  }
  for (const [file, lines] of unusedReads)
    for (const line of lines) failures.push(`${file}: unused wall-clock exception ${line}`);
  for (const [file, reason] of unusedImports)
    failures.push(`${file}: unused systemNow import exception (${reason})`);
  return failures;
}

function* sourcesIn(directory) {
  for (const entry of readdirSync(join(root, directory), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.[cm]?js$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    yield { file: relative(root, path).replaceAll('\\', '/'), source: readFileSync(path, 'utf8') };
  }
}

test('server services read business time through their injected clock', () => {
  const sources = ['server', 'tools', 'public', 'test'].flatMap((directory) => [
    ...sourcesIn(directory),
  ]);
  assert.deepEqual(
    findClockViolations(sources, { reads: allowedReads, imports: allowedImports }),
    [],
  );
});

const fixture = (source, file = 'server/example.js') => [{ file, source }];

test('clock guard flags direct, aliased, and qualified wall-clock references', () => {
  for (const source of [
    'Date.now()',
    'Date["now"]',
    'new Date()',
    'new Date(...args)',
    'new Date(year, ...parts)',
    'new Intl.DateTimeFormat().format()',
    'Intl["DateTimeFormat"]()["formatToParts"]()',
    'const fmt = new Intl.DateTimeFormat(); fmt.formatToParts()',
    'let fmt; fmt = new Intl.DateTimeFormat(); const alias = fmt; alias.format()',
    'Date()',
    "Date('x')",
    'const D = Date',
    'const { now } = Date',
    'const wrapper = { Date }',
    'const D = globalThis.Date',
    'globalThis["Date"].parse(input)',
    'global.Date.now()',
    'performance.now()',
  ])
    assert.equal(findClockViolations(fixture(source)).length, 1, source);
});

test('clock guard permits the supported date operations and injected clock reads', () => {
  for (const source of [
    'Date.parse(input)',
    'Date.UTC(year, month)',
    'new Date(store.now())',
    'new (Date)(store.now())',
    'new Date(this.now())',
    'new Intl.DateTimeFormat().format(this.now())',
    'const fmt = Intl.DateTimeFormat(); fmt.formatToParts(this.now())',
    'const fmt = { format: () => "text" }; fmt.format()',
    'const data = { Date: 42 }; data.Date',
    '// Date.now()\nconst sample = "new Date()";',
  ])
    assert.deepEqual(findClockViolations(fixture(source)), [], source);
});

test('clock guard flags formatter calls that can default to the current time', () => {
  for (const source of [
    'new Intl.DateTimeFormat().format(undefined)',
    'Intl["DateTimeFormat"]()["formatToParts"]((undefined))',
    'const fmt = new Intl.DateTimeFormat(); fmt.format(...args)',
    'const fmt = Intl.DateTimeFormat(); const alias = fmt; alias.formatToParts(...args)',
  ])
    assert.equal(findClockViolations(fixture(source)).length, 1, source);
});

test('clock guard limits direct system clock imports to the approved entry points', () => {
  const directImport = 'import { systemNow } from "./clock.js";',
    imports = { 'server/example.js': 'Fixture entry point' };
  for (const source of [
    'import { systemNow as clock } from "./clock.js";',
    'export { systemNow } from "./clock.js";',
    'const clock = await import("./clock.js?copy");',
    'const { systemNow } = require("../server/clock.js");',
  ])
    assert.equal(findClockViolations(fixture(source)).length, 1, source);
  assert.deepEqual(findClockViolations(fixture(directImport), { imports }), []);
  assert.equal(
    findClockViolations(fixture(directImport + '\nawait import("./clock.js");'), { imports })
      .length,
    1,
  );
  assert.equal(
    findClockViolations(
      fixture('import { systemNow } from "../server/clock.js";', 'tools/other.mjs'),
    ).length,
    1,
  );
});

test('clock guard reports unused exceptions and consumes each exception only once', () => {
  const reads = { 'server/example.js': ['Date.now()'] },
    imports = { 'server/example.js': 'Fixture entry point' };
  assert.match(findClockViolations(fixture('store.now()'), { reads })[0], /unused.*Date\.now/);
  assert.match(findClockViolations([], { reads })[0], /unused.*Date\.now/);
  assert.match(findClockViolations([], { imports })[0], /unused.*systemNow/);
  assert.deepEqual(findClockViolations(fixture('Date.now()'), { reads }), []);
  assert.equal(findClockViolations(fixture('Date.now()\nDate.now()'), { reads }).length, 1);
});

test('clock guard allows the imported system clock only as a fallback', () => {
  const file = 'server/example.js',
    imports = { [file]: 'Fixture entry point' },
    directImport = 'import { systemNow as clock } from "./clock.js";\n';
  for (const source of [
    'export function make({ now = clock } = {}) {}',
    'function make([now = clock] = []) {}',
    'function make(now = clock()) {}',
    'function make(now = new Date(clock())) {}',
    'const now = options.now || clock;',
    'const now = options.now ?? clock;',
    'const value = { clock: 2 }; value.clock;',
    'const other = 1; export { other as clock };',
  ])
    assert.deepEqual(
      findClockViolations(fixture(directImport + source, file), { imports }),
      [],
      source,
    );
  for (const source of [
    'clock();',
    'const now = clock;',
    'const now = clock || fallback;',
    'const now = fallback && clock;',
    'function make(now = compute(clock)) {}',
    'const wrapper = { clock };',
    'export default clock;',
    'export default fallback || clock;',
    'export { clock };',
    'export { clock as now };',
    'export const now = fallback ?? clock;',
    'const now = fallback ?? clock; export { now };',
    'const now = fallback ?? clock; export default (now);',
    'export let now; now = fallback || clock;',
  ])
    assert.equal(
      findClockViolations(fixture(directImport + source, file), { imports }).length,
      1,
      source,
    );
  for (const source of [
    'export { systemNow } from "./clock.js";',
    'export { systemNow as clock } from "./clock.js";',
    'export * from "./clock.js";',
    'export * as clock from "./clock.js";',
    'import * as clocks from "./clock.js";',
    'const { systemNow } = await import("./clock.js");',
  ])
    assert.equal(findClockViolations(fixture(source, file), { imports }).length, 1, source);
});

test('clock guard restricts the installation verifier composition root to its store clock', () => {
  const file = 'tools/verify-installation.mjs',
    imports = { [file]: 'Fixture composition root' },
    directImport = 'import { systemNow } from "../server/clock.js";\n';
  assert.deepEqual(
    findClockViolations(fixture(directImport + 'const store = { now: systemNow };', file), {
      imports,
    }),
    [],
  );
  assert.equal(
    findClockViolations(fixture(directImport + 'const other = { now: systemNow };', file), {
      imports,
    }).length,
    1,
  );
});

test('clock guard follows clock fallbacks through aliases and exported initializers', () => {
  const file = 'server/example.js',
    imports = { [file]: 'Fixture entry point' },
    directImport = 'import { systemNow } from "./clock.js";\n';
  for (const source of [
    'const now = opts.now ?? systemNow; export const clock = now;',
    'const now = opts.now || systemNow; const clock = now; export { clock };',
    'let now; now = opts.now ?? systemNow; export default (now);',
    'export const clocks = { now: opts.now ?? systemNow };',
    'const now = opts.now ?? systemNow; export default { nested: { now } };',
    'const fallback = { now: opts.now ?? systemNow }; export const clocks = { ...fallback };',
    'export default makeClock(opts.now ?? systemNow);',
  ])
    assert.equal(
      findClockViolations(fixture(directImport + source, file), { imports }).length,
      1,
      source,
    );
  assert.deepEqual(
    findClockViolations(
      fixture(
        directImport + 'const now = opts.now ?? systemNow; export const clocks = { now: 0 };',
      ),
      { imports },
    ),
    [],
  );
});
