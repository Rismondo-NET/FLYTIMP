import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserSource } from './browser-source.js';

const listeners = {};
let endBatch;
const timers = new Set();
const context = vm.createContext({
  document: { addEventListener: (name, fn) => (listeners[name] = fn) },
  setTimeout: (done) => (endBatch = done),
  setInterval: (done) => {
    timers.add(done);
    return done;
  },
  clearInterval: (done) => timers.delete(done),
});
vm.runInContext(browserSource('form-errors.js'), context);
const text = (state, input = {}) => {
  context.input = {
    validity: state,
    value: '',
    type: 'text',
    tagName: 'INPUT',
    labels: [
      {
        childNodes: [
          { nodeType: 3, textContent: '  Directory\n (tenant) ID * ' },
          { nodeType: 1, textContent: 'Help' },
        ],
        querySelector: () => null,
      },
    ],
    getAttribute: () => null,
    closest: () => null,
    validationMessage: 'native text',
    ...input,
  };
  return vm.runInContext('fieldErrorText(input)', context);
};

test('a field error names the field and what to do', () => {
  assert.equal(text({ valueMissing: true }), 'Fill in “Directory (tenant) ID”.');
  assert.equal(
    text({ valueMissing: true }, { tagName: 'SELECT', type: 'select-one' }),
    'Choose “Directory (tenant) ID”.',
  );
  assert.equal(text({ valueMissing: true }, { type: 'file' }), 'Choose a file.');
  assert.equal(
    text({ tooShort: true }, { minLength: 14, value: 'short' }),
    'At least 14 characters are needed. You entered 5.',
  );
  assert.equal(text({ rangeUnderflow: true }, { min: '1' }), 'Enter 1 or more.');
  assert.match(text({ typeMismatch: true }, { type: 'url' }), /starting with https/);
});
test('a sentence set by the form or its title wins over the general one', () => {
  assert.equal(text({ customError: true }), 'native text');
  assert.equal(
    text({ patternMismatch: true }, { title: 'Copy it from Entra: Overview, Tenant ID.' }),
    'Copy it from Entra: Overview, Tenant ID.',
  );
  assert.equal(
    text({ patternMismatch: true }, { title: '' }),
    '“Directory (tenant) ID” has the wrong format.',
  );
});
test('a field without a label still gets a complete sentence', () => {
  assert.equal(text({ valueMissing: true }, { labels: [] }), 'Fill in this field.');
  assert.equal(
    text({ valueMissing: true }, { labels: [], getAttribute: () => 'Search' }),
    'Fill in “Search”.',
  );
});
test('the browser bubble is replaced, and only the first field takes the focus', () => {
  const shown = [];
  const field = (name) => ({
    dataset: {},
    validity: { valueMissing: true },
    type: 'text',
    tagName: 'INPUT',
    labels: [],
    attributes: {},
    getAttribute(key) {
      return this.attributes[key] ?? null;
    },
    setAttribute(key, value) {
      this.attributes[key] = value;
    },
    removeAttribute(key) {
      delete this.attributes[key];
    },
    closest: () => null,
    after: (message) => shown.push([name, message.textContent]),
    focus: () => shown.push([name, 'focus']),
    scrollIntoView() {},
    parentElement: null,
  });
  context.document.createElement = () => ({});
  let prevented = 0;
  const first = field('first');
  for (const target of [first, field('second')])
    listeners.invalid({ target, preventDefault: () => prevented++ });
  endBatch();
  assert.equal(prevented, 2);
  assert.deepEqual(shown, [
    ['first', 'Fill in this field.'],
    ['first', 'focus'],
    ['second', 'Fill in this field.'],
  ]);
  assert.equal(first.attributes['aria-invalid'], 'true');
  assert.equal(first.attributes['aria-describedby'], first.dataset.fieldError);
});

const page = (fields) => {
  const messages = {};
  context.document.querySelectorAll = () => fields.filter((field) => field.dataset.fieldError);
  context.document.getElementById = (id) =>
    (messages[id] ??= {
      remove() {
        this.removed = true;
      },
    });
  return messages;
};
const marked = (id, valid, more = {}) => ({
  dataset: { fieldError: id },
  validity: { valid, rangeOverflow: !valid },
  max: '30',
  labels: [],
  willValidate: true,
  isConnected: true,
  closest: () => null,
  getAttribute: () => null,
  setAttribute() {},
  removeAttribute() {},
  ...more,
});
const recheck = () => vm.runInContext('recheckFieldErrors()', context);
test('typing rechecks every marked field after the form itself reacted', () => {
  const typed = marked('a', true),
    settled = marked('b', false),
    messages = page([typed, settled]);
  let later;
  context.setTimeout = (done) => (later = done);
  vm.runInContext('fieldErrorWatch ??= setInterval(recheckFieldErrors)', context);
  listeners.input({ target: typed });
  assert.deepEqual(messages, {});
  settled.validity.valid = true; // The form's own handler ran in between.
  later();
  assert.equal(messages.a.removed && messages.b.removed, true);
});
test('a value corrected without typing, or a field switched off, loses its message', () => {
  const preset = marked('c', false),
    off = marked('d', false),
    open = marked('e', false),
    messages = page([preset, off, open]);
  recheck();
  assert.equal(messages.c.removed || messages.d.removed, undefined);
  preset.validity.valid = true;
  off.willValidate = false;
  recheck();
  assert.equal(messages.c.removed && messages.d.removed, true);
  // What is still wrong says what is wrong now.
  assert.equal(messages.e.removed, undefined);
  assert.equal(messages.e.textContent, 'Enter 30 or less.');
});
test('checking again ends with the last message and starts with the next one', () => {
  page([]);
  recheck();
  assert.equal(timers.size, 0);
  const field = marked(undefined, false, { type: 'text', closest: () => null, after() {} });
  context.document.createElement = () => ({ setAttribute() {} });
  context.input = field;
  vm.runInContext('showFieldError(input)', context);
  assert.equal(timers.size, 1);
  page([]);
  recheck();
  assert.equal(timers.size, 0);
});
test('a check of the page itself stays until one of the judged values changes', () => {
  const said = [];
  const start = { value: '2026-02-02' };
  const deadline = marked('f', false, {
    value: '2026-02-01',
    validationMessage: 'The deadline cannot be before the start.',
    setCustomValidity(text) {
      said.push(text);
      this.validity = { valid: !text, customError: !!text };
    },
    reportValidity: () => said.push('reported'),
  });
  Object.assign(context, { start, deadline });
  const messages = page([deadline]);
  vm.runInContext(
    "reportFieldProblem(deadline, 'The deadline cannot be before the start.', [start])",
    context,
  );
  recheck(); // Something unrelated was changed.
  assert.deepEqual(said, ['The deadline cannot be before the start.', 'reported']);
  assert.equal(messages.f.removed, undefined);
  start.value = '2026-01-31';
  recheck();
  assert.equal(said.at(-1), '');
  assert.equal(messages.f.removed, true);
});
test('an outdated verdict of the page is gone before the browser checks the form again', () => {
  for (const [event, change] of Object.entries({
    input: (field) => (field.value = 'corrected'),
    click: (field) => (field.value = 'preset'),
    change: (field) => (field.willValidate = false),
  })) {
    const said = [];
    context.field = marked('g', false, {
      value: 'wrong',
      setCustomValidity: (text) => said.push(text),
      reportValidity() {},
    });
    vm.runInContext("reportFieldProblem(field, 'Not this one.')", context);
    context.setTimeout = () => {};
    listeners[event]({ target: {} });
    assert.deepEqual(said, ['Not this one.'], event);
    change(context.field);
    listeners[event]({ target: {} });
    assert.deepEqual(said, ['Not this one.', ''], event);
  }
});
test('closing a dialog ends the checks of its fields', () => {
  const messages = page([marked('h', false, { closest: () => ({ open: false }) })]);
  recheck();
  assert.equal(messages.h.removed, true);
});
test('one choice gets one message that names its question', () => {
  const shown = [];
  const fieldset = {
    marked: null,
    querySelector: (selector) =>
      selector === 'legend'
        ? { childNodes: [{ nodeType: 3, textContent: 'Who gets it?' }] }
        : fieldset.marked,
    append: (message) => shown.push(message.textContent),
  };
  context.document.createElement = () => ({ setAttribute() {} });
  const radio = () => ({
    dataset: {},
    type: 'radio',
    tagName: 'INPUT',
    validity: { valueMissing: true },
    labels: [{ childNodes: [{ nodeType: 3, textContent: 'All devices' }] }],
    getAttribute: () => null,
    setAttribute() {},
    closest: (selector) => (selector === 'fieldset' ? fieldset : null),
    focus() {},
    scrollIntoView() {},
    parentElement: null,
  });
  const first = radio();
  listeners.invalid({ target: first, preventDefault() {} });
  fieldset.marked = first;
  listeners.invalid({ target: radio(), preventDefault() {} });
  assert.deepEqual(shown, ['Choose “Who gets it?”.']);
});
test('every page with a form reports its fields the same way', () => {
  for (const page of ['index.html', 'customer-portal.html'])
    assert.match(browserSource(page), /src="\/form-errors\.js"/);
});
