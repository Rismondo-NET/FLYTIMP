import test from 'node:test';
import assert from 'node:assert/strict';
import { bindRecipePreflight } from '../public/recipe-validation.js';

test('recipe preflight normalizes the live resilience checkbox before validation and submission', () => {
  const originalFormData = globalThis.FormData;
  const originalDocument = globalThis.document;
  const checkbox = { checked: true };
  const output = { replaceChildren() {}, append() {}, focus() {}, textContent: '' };
  const listeners = {};
  const form = {
    querySelector: () => output,
    elements: { namedItem: () => checkbox },
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
  };
  globalThis.FormData = class {
    *[Symbol.iterator]() {
      yield ['source', 'manual'];
      yield ['manualType', 'msi'];
      yield ['filters', '{}'];
      if (checkbox.checked) yield ['updateResilience', 'on'];
    }
  };
  globalThis.document = { createElement: () => ({ append() {}, textContent: '' }) };
  try {
    // Checking also clears an inherited opt-out in the merged preflight recipe.
    const update = bindRecipePreflight(form, { updateResilience: 'off' });
    assert.equal(update().issues.length, 0);
    let prevented = false;
    listeners.submit({
      preventDefault: () => {
        prevented = true;
      },
      stopImmediatePropagation() {},
    });
    assert.equal(prevented, false);
    checkbox.checked = false;
    assert.equal(update().issues.length, 0);
    listeners.submit({
      preventDefault: () => {
        prevented = true;
      },
      stopImmediatePropagation() {},
    });
    assert.equal(prevented, false);
    // An invalid value without this checkbox is still refused at the shared boundary.
    checkbox.checked = true;
    form.elements.namedItem = () => null;
    assert.equal(update().issues[0].field, 'updateResilience');
  } finally {
    globalThis.FormData = originalFormData;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});
