// One way to report a field that needs correcting: a sentence below the field, in every form.
// The browser's own bubble vanishes after a few seconds and cannot point into a closed section.
let fieldErrorCount = 0,
  fieldErrorBatch = false;

/** @param {HTMLInputElement} input */
const choiceGroup = (input) => (input.type === 'radio' ? input.closest('fieldset') : null);
/** @param {HTMLInputElement} input */
function fieldLabel(input) {
  // A choice is named by its question, not by its first answer.
  const label = choiceGroup(input)?.querySelector('legend') || input.labels?.[0];
  if (!label) return input.getAttribute('aria-label') || '';
  const text = [...label.childNodes]
    .filter((node) => node.nodeType === 3)
    .map((node) => node.textContent)
    .join(' ');
  return (text.trim() || label.querySelector('strong,span')?.textContent || '')
    .replace(/\s+/g, ' ')
    .replace(/[\s:*]+$/, '')
    .trim();
}
/** @param {HTMLInputElement} input @returns {string} */
function fieldErrorText(input) {
  const state = input.validity,
    label = fieldLabel(input),
    name = label ? `“${label}”` : 'This field';
  if (state.customError) return input.validationMessage;
  if (state.valueMissing)
    return input.type === 'checkbox'
      ? `Tick ${label ? name : 'this box'} to continue.`
      : input.type === 'radio' || input.tagName === 'SELECT'
        ? `Choose ${label ? name : 'an option'}.`
        : input.type === 'file'
          ? 'Choose a file.'
          : `Fill in ${label ? name : 'this field'}.`;
  if (state.patternMismatch) return input.title || `${name} has the wrong format.`;
  if (state.typeMismatch)
    return input.type === 'email'
      ? 'Enter an email address, for example name@example.com.'
      : 'Enter the complete address, starting with https://.';
  if (state.tooShort)
    return `At least ${input.minLength} characters are needed. You entered ${input.value.length}.`;
  if (state.tooLong)
    return `At most ${input.maxLength} characters are allowed. You entered ${input.value.length}.`;
  if (state.rangeUnderflow) return `Enter ${input.min} or more.`;
  if (state.rangeOverflow) return `Enter ${input.max} or less.`;
  if (state.badInput) return input.type === 'number' ? 'Enter a number.' : 'Enter a valid value.';
  return input.validationMessage || `${name} is not valid.`;
}
/** What the page itself found wrong, and the values it judged. */
const fieldProblems = new Map();
/** Reports what the browser cannot check by itself, in the same place as every other field error.
 * It stays until the field or one of the others that the sentence is about has another value.
 * @param {HTMLInputElement} input @param {string} message @param {HTMLInputElement[]} [others] */
function reportFieldProblem(input, message, others = []) {
  const fields = [input, ...others];
  fieldProblems.set(input, { fields, values: fields.map((field) => field.value) });
  input.setCustomValidity(message);
  input.reportValidity();
}
/** A verdict of the page ends with the values it judged, or when its field is not asked for. */
function releaseFieldProblems() {
  for (const [input, { fields, values }] of fieldProblems)
    if (
      !input.isConnected ||
      !input.willValidate ||
      fields.some((field, index) => field.value !== values[index])
    ) {
      fieldProblems.delete(input);
      input.setCustomValidity('');
    }
}
/** @param {HTMLInputElement} input */
function clearFieldError(input) {
  const id = input.dataset.fieldError;
  if (!id) return;
  document.getElementById(id)?.remove();
  delete input.dataset.fieldError;
  input.removeAttribute('aria-invalid');
  const described = (input.getAttribute('aria-describedby') || '')
    .split(' ')
    .filter((value) => value && value !== id);
  if (described.length) input.setAttribute('aria-describedby', described.join(' '));
  else input.removeAttribute('aria-describedby');
}
/** @param {HTMLInputElement} input */
function showFieldError(input) {
  clearFieldError(input);
  const group = choiceGroup(input);
  // The browser reports every button of one choice; one sentence answers for all of them.
  if (group?.querySelector('[data-field-error]')) return;
  const message = document.createElement('span');
  message.id = `field-error-${++fieldErrorCount}`;
  message.className = 'field-error';
  message.textContent = fieldErrorText(input);
  const label = input.closest('label');
  if (group) group.append(message);
  else if (label && ['checkbox', 'radio'].includes(input.type)) label.after(message);
  else {
    // A number and its unit share a line; the sentence goes below that line.
    const line = input.parentElement;
    (label && line && line !== label ? line : input).after(message);
    // Inside a label the sentence would become part of the field's name. It stays its description.
    if (label) message.setAttribute('aria-hidden', 'true');
  }
  input.dataset.fieldError = message.id;
  fieldErrorWatch ??= setInterval(recheckFieldErrors, 200);
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute(
    'aria-describedby',
    [input.getAttribute('aria-describedby'), message.id].filter(Boolean).join(' '),
  );
}
document.addEventListener(
  'invalid',
  (event) => {
    const input = /** @type {HTMLInputElement} */ (event.target);
    event.preventDefault();
    showFieldError(input);
    // The browser reports every invalid field in order. Only the first one takes the focus.
    if (fieldErrorBatch) return;
    fieldErrorBatch = true;
    // A click runs microtasks between two events, so the batch ends with the task instead.
    setTimeout(() => (fieldErrorBatch = false));
    for (let parent = input.parentElement; parent; parent = parent.parentElement)
      if (parent.tagName === 'DETAILS') /** @type {HTMLDetailsElement} */ (parent).open = true;
    input.focus();
    input.scrollIntoView({ block: 'center' });
  },
  true,
);
// A value can be corrected by typing, by a button, by a preset or by a late answer from the server,
// and one correction can settle several fields. So as long as a message is shown, every marked field
// is checked again regularly, whatever changed the value.
let fieldErrorWatch;
function recheckFieldErrors() {
  const marked = /** @type {NodeListOf<HTMLInputElement>} */ (
    document.querySelectorAll('[data-field-error]')
  );
  releaseFieldProblems();
  for (const field of marked) {
    // A field that is switched off or in a closed dialog is not asked for any more.
    if (!field.willValidate || field.validity.valid || field.closest('dialog')?.open === false)
      clearFieldError(field);
    else {
      const message = document.getElementById(field.dataset.fieldError),
        text = fieldErrorText(field);
      if (message && message.textContent !== text) message.textContent = text;
    }
  }
  if (marked.length) return;
  clearInterval(fieldErrorWatch);
  fieldErrorWatch = undefined;
}
// The browser checks a form right after the click or key that sends it, so an outdated verdict must
// be gone by then. The messages follow once the form's own handlers have run.
for (const name of ['input', 'change', 'click'])
  document.addEventListener(
    name,
    () => {
      releaseFieldProblems();
      if (fieldErrorWatch) setTimeout(recheckFieldErrors);
    },
    true,
  );
