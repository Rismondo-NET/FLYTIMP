import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/theme.js', import.meta.url), 'utf8');
function setup({ saved, dark = false, blocked = false } = {}) {
  const events = {},
    listeners = {},
    writes = [];
  const inputs = ['light', 'dark', 'system', 'light', 'dark', 'system'].map((value) => ({
    value,
    checked: false,
    addEventListener(k, fn) {
      this[k] = fn;
    },
  }));
  const document = {
    documentElement: { dataset: {} },
    querySelectorAll: () => inputs,
    addEventListener: (k, fn) => {
      events[k] = fn;
    },
  };
  const system = {
    matches: dark,
    addEventListener: (k, fn) => {
      listeners.system = fn;
    },
  };
  const window = {
    matchMedia: () => system,
    addEventListener: (k, fn) => {
      listeners[k] = fn;
    },
  };
  const localStorage = {
    getItem() {
      if (blocked) throw Error('Storage disabled');
      return saved;
    },
    setItem(k, v) {
      if (blocked) throw Error('Storage disabled');
      writes.push([k, v]);
    },
  };
  runInNewContext(source, { document, window, localStorage });
  return {
    system,
    events,
    listeners,
    inputs,
    writes,
    theme: () => document.documentElement.dataset.theme,
    select(index) {
      inputs[index].checked = true;
      inputs[index].change();
    },
  };
}
test('existing saved preference applies before DOM ready and selects both controls', () => {
  const c = setup({ saved: 'light', dark: true });
  assert.equal(c.theme(), 'light');
  c.events.DOMContentLoaded();
  assert.deepEqual(
    c.inputs.filter((i) => i.checked).map((i) => i.value),
    ['light', 'light'],
  );
});
test('system follows OS changes; an explicit selection survives reload and OS changes', () => {
  const c = setup();
  c.events.DOMContentLoaded();
  assert.deepEqual(
    c.inputs.filter((i) => i.checked).map((i) => i.value),
    ['system', 'system'],
  );
  c.system.matches = true;
  c.listeners.system();
  assert.equal(c.theme(), 'dark');
  c.select(0);
  assert.equal(c.theme(), 'light');
  assert.deepEqual(c.writes, [['factory-theme', 'light']]);
  c.listeners.system();
  assert.equal(c.theme(), 'light');
  assert.equal(setup({ saved: c.writes[0][1], dark: true }).theme(), 'light');
});
test('returning to System restores OS tracking and persists across reloads', () => {
  const c = setup({ saved: 'light', dark: true });
  c.events.DOMContentLoaded();
  c.select(2);
  assert.equal(c.theme(), 'dark');
  assert.deepEqual(c.writes, [['factory-theme', 'system']]);
  c.system.matches = false;
  c.listeners.system();
  assert.equal(c.theme(), 'light');
  assert.equal(setup({ saved: 'system', dark: true }).theme(), 'dark');
});
test('restricted storage allows selection from either appearance control', () => {
  const c = setup({ blocked: true });
  c.events.DOMContentLoaded();
  c.select(4);
  assert.equal(c.theme(), 'dark');
  c.select(0);
  assert.equal(c.theme(), 'light');
  assert.deepEqual(
    c.inputs.filter((i) => i.checked).map((i) => i.value),
    ['light', 'light'],
  );
});
test('invalid storage falls back to system; cross-tab changes synchronize both selectors', () => {
  const c = setup({ saved: 'invalid', dark: true });
  assert.equal(c.theme(), 'dark');
  c.listeners.storage({ key: 'unrelated', newValue: 'light' });
  assert.equal(c.theme(), 'dark');
  c.listeners.storage({ key: 'factory-theme', newValue: 'light' });
  assert.equal(c.theme(), 'light');
  assert.deepEqual(
    c.inputs.filter((i) => i.checked).map((i) => i.value),
    ['light', 'light'],
  );
  c.listeners.storage({ key: null, newValue: null });
  assert.equal(c.theme(), 'dark');
  assert.deepEqual(
    c.inputs.filter((i) => i.checked).map((i) => i.value),
    ['system', 'system'],
  );
});
