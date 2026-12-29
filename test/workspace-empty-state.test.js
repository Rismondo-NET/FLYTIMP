import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../public/ux-finish.js', import.meta.url), 'utf8');

function finish(page, guidance) {
  const body = {
    rows: [],
    insertRow() {
      const row = { insertCell: () => (row.cell = {}) };
      this.rows.push(row);
      return row;
    },
  };
  const table = { tBodies: [body], tHead: { rows: [{ cells: [{}, {}] }] } };
  const main = {
    dataset: {},
    querySelector: (selector) =>
      selector === '#reporting-empty' ? guidance : selector === '[data-ux-deployments]' ? {} : null,
    querySelectorAll: (selector) => (selector === 'table' ? [table] : []),
    focus() {},
  };
  const context = vm.createContext({
    page,
    tenantId: 'customer',
    $: () => main,
    workspaceSection: () => ({ key: 'reports' }),
    document: { querySelector: () => null, querySelectorAll: () => [] },
    window: { scrollTo() {} },
  });
  vm.runInContext(source, context);
  // Other finishers have their own coverage; exercise the empty-state behavior directly.
  vm.runInContext(
    'uxTables = () => {}; uxFormValidation = () => {}; uxFilteredRows = () => {}; finishWorkspace();',
    context,
  );
  return body.rows;
}

test('Reporting keeps its page guidance without inserting duplicate table prose', () => {
  const guidance = { textContent: 'Open an application to collect its first report.' };
  assert.equal(finish('reporting', guidance).length, 0);
  assert.equal(guidance.textContent, 'Open an application to collect its first report.');
});

test('Reporting retains the generic fallback when no page guidance is present', () => {
  const rows = finish('reporting', null);
  assert.equal(rows.length, 1);
  assert.match(rows[0].cell.textContent, /No installation reports yet/);
  assert.equal(rows[0].cell.colSpan, 2);
});

test('other empty tables retain their page-specific fallback', () => {
  const rows = finish('custom-sources', null);
  assert.equal(rows.length, 1);
  assert.match(rows[0].cell.textContent, /No custom sources yet/);
});
