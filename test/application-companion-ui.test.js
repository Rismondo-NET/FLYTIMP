import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { consoleFormatSource } from './browser-source.js';

const source =
  consoleFormatSource +
  readFileSync(new URL('../public/application-page-ui.js', import.meta.url), 'utf8');
const guidedSource = readFileSync(
  new URL('../public/guided-deployment-ui.js', import.meta.url),
  'utf8',
);
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const review = {
  applicable: true,
  present: false,
  revision: 'r1',
  targets: [
    { target: 'group', groupId: 'g1', intent: 'required' },
    { target: 'allUsers', intent: 'required' },
    { target: 'excludeGroup', groupId: 'g2', intent: 'required' },
  ],
  effect: 'Adds an <update-only> app.',
};

test('overview distinguishes an unpublished update-only app from one awaiting assignment evidence', () => {
  const install = { purpose: 'install', state: 'current', intuneVersion: '1.0' },
    update = {
      purpose: 'update',
      state: 'not-deployed',
      reason: 'No app is published to this line.',
    };
  const context = vm.createContext({
    esc,
    state: { tenant: { directoryId: 'directory' }, lineStatuses: { app: [install, update] } },
  });
  vm.runInContext(source, context);
  const unpublished = context.applicationLineStatusMarkup('app');
  assert.match(unpublished, /Installation app<\/h2><span[^>]*>Current<\/span>/);
  assert.match(unpublished, /Update-only app<\/h2><span[^>]*>Not published<\/span>/);
  assert.doesNotMatch(unpublished, /View Intune assignments|undefined/);
  Object.assign(update, { intuneVersion: '1.0', reason: 'No assignment holder is confirmed.' });
  const published = context.applicationLineStatusMarkup('app');
  assert.match(published, /Update-only app<\/h2><span[^>]*>Assignment not confirmed<\/span>/);
  assert.match(published, /View Intune assignments/);
});

function fixture({
  get,
  post,
  role = 'admin',
  hash = '#application/app',
  installContext = 'user',
} = {}) {
  const calls = [],
    nodes = {},
    modals = [],
    node = (id) => (nodes[id] ??= { id, isConnected: true, hidden: false, focus() {} });
  const mode = { value: 'available' },
    groups = [],
    excluded = [],
    picker = {},
    exclusions = {},
    validation = {},
    summary = {},
    status = {},
    controls = {};
  const context = vm.createContext({
    Date,
    URLSearchParams,
    esc,
    page: 'application/app',
    tenantId: 'customer',
    currentUser: { role },
    state: {
      tenant: { directoryId: 'directory', name: 'Customer <A>' },
      recipe: [{ id: 'app', name: 'App', installContext }],
      group: [
        { groupId: 'g1', displayName: 'Pilot <users>' },
        { groupId: 'g2', displayName: 'Excluded operators' },
      ],
    },
    location: { hash },
    history: { replaceState: (_a, _b, url) => (context.location.hash = url) },
    button: (label, action, id, cls) =>
      `<button class="${cls}" data-action="${action}" data-id="${id}">${esc(label)}</button>`,
    api: async (path, method = 'GET', body) => {
      calls.push({ path, method, body });
      if (method === 'POST') return post ? post(body) : { flowId: undefined, jobIds: [] };
      return get ? get(path) : review;
    },
    modal: (markup) => {
      modals.push(markup);
      mode.value = 'available';
      for (const id of [
        'companion-error',
        'companion-confirm',
        'companion-cancel',
        'companion-close',
      ])
        delete nodes['#' + id];
    },
    $: (selector) => {
      const element = node(selector);
      if (selector === '#companion-target-choice') {
        const selected = (ids) => ({
          querySelectorAll: () => ids.map((id) => ({ dataset: { companionRemove: id } })),
        });
        element.querySelector = (field) =>
          ({
            '[name=companionTargetMode]:checked': mode,
            '[data-companion-picker="companionGroupIds"]': selected(groups),
            '[data-companion-picker="companionExcludeGroupIds"]': selected(excluded),
            '[data-companion-groups]': picker,
            '[data-companion-exclusions]': exclusions,
            '[data-companion-validation]': validation,
            '[data-companion-summary]': summary,
            '[data-companion-review-status]': status,
            '[data-companion-controls]': controls,
          })[field];
        element.querySelectorAll = () => [];
      }
      if (selector === '#modal') element.open = true;
      return element;
    },
    closeModal: () => calls.push({ closed: true }),
    toast: (message) => calls.push({ toast: message }),
    refresh: async () => calls.push({ refreshed: true }),
    render: () => calls.push({ rendered: true }),
    perform: (fn) => fn(),
  });
  vm.runInContext(guidedSource, context);
  vm.runInContext(source, context);
  return {
    context,
    calls,
    nodes,
    modals,
    mode,
    groups,
    excluded,
    picker,
    exclusions,
    validation,
    summary,
    change: () =>
      nodes['#companion-target-choice'].onchange({ target: { name: 'companionTargetMode' } }),
    last: () => modals.at(-1),
  };
}

test('the application page shows the companion notice only when the server says it applies', async () => {
  const f = fixture();
  assert.equal(f.context.companionNoticeMarkup('app'), '');
  await f.context.loadApplicationCompanion('app');
  assert.equal(f.calls[0].path, '/tenants/customer/update-companion/app');
  const html = f.context.companionNoticeMarkup('app');
  assert.match(html, /Company Portal installs stay on the version users installed/);
  assert.match(html, /data-action="companion-review"[^>]*>Add update-only companion</);
  assert.ok(f.calls.some((call) => call.rendered));
  // A second read inside the cache window does not repeat the request.
  await f.context.loadApplicationCompanion('app');
  assert.equal(f.calls.filter((call) => call.path).length, 1);
});

test('the companion notice stays hidden when present, inapplicable, 404 or for viewers', async () => {
  for (const get of [
    async () => ({ ...review, present: true }),
    async () => ({ ...review, applicable: false }),
    async () => {
      throw Object.assign(Error('Not found'), { status: 404 });
    },
  ]) {
    const f = fixture({ get });
    await f.context.loadApplicationCompanion('app');
    assert.equal(f.context.companionNoticeMarkup('app'), '');
  }
  const viewer = fixture({ role: 'viewer' });
  await viewer.context.loadApplicationCompanion('app');
  assert.equal(viewer.calls.length, 0);
  assert.equal(viewer.context.companionNoticeMarkup('app'), '');
});

test('the review names the action and summarizes the live Available targets and exclusions', async () => {
  const f = fixture({ post: () => ({ flowId: 'flow-1', jobIds: [] }) });
  f.context.showDeploymentProgress = async (id) => f.calls.push({ progress: id });
  assert.equal(await f.context.handleApplicationActions('companion-review', 'app'), true);
  const html = f.last();
  assert.match(html, /Pilot &lt;users&gt;/);
  assert.match(html, /All users/);
  assert.match(html, /<dt>Intent<\/dt><dd>Required<\/dd>/);
  assert.match(html, /<dt>Exclusions<\/dt><dd>Excluded operators<\/dd>/);
  assert.match(html, /id="companion-confirm"[^>]*>Add companion<\/button>/);
  assert.match(html, /type="radio" name="companionTargetMode" value="available" checked/);
  assert.match(html, /per-user app is evaluated only when a user signs in/i);
  assert.doesNotMatch(html, /<update-only>|<users>/);
  assert.doesNotMatch(html, /id="companion-confirm"[^>]*disabled/);
  await f.nodes['#companion-confirm'].onclick();
  const post = f.calls.find((call) => call.method === 'POST');
  assert.equal(post.path, '/tenants/customer/update-companion/app');
  assert.equal(JSON.stringify(post.body), '{"revision":"r1","targets":{"mode":"available"}}');
  assert.match(f.last(), /Companion queued/);
  assert.ok(f.calls.some((call) => call.refreshed));
  f.nodes['#companion-progress'].onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(f.calls.some((call) => call.progress === 'flow-1'));
});

for (const [mode, target, groupIds, hint] of [
  ['allDevices', 'allDevices', [], /without a signed-in user/],
  ['allUsers', 'allUsers', [], /after a targeted user signs in/],
  ['groups', 'group', ['g1'], /only the groups you select/],
]) {
  test(`the missing companion dialog reviews and submits ${mode}`, async () => {
    const f = fixture({
      installContext: 'system',
      get: (path) =>
        path.includes(`targetMode=${mode}`)
          ? {
              ...review,
              revision: 'fixed',
              targets: [
                { target, intent: 'required', groupId: groupIds[0] },
                { target: 'excludeGroup', intent: 'required', groupId: 'g2' },
              ],
            }
          : review,
    });
    await f.context.companionReviewForm('app');
    assert.match(f.last(), /Same targets as Available.*Recommended/);
    assert.match(f.last(), /All devices.*All users.*Specific groups/);
    assert.match(f.last(), /updates only devices that already have the app/);
    assert.match(f.last(), hint);
    assert.doesNotMatch(f.last(), /per-user app is evaluated/);
    f.mode.value = mode;
    if (mode === 'groups') {
      await f.change();
      assert.equal(f.nodes['#companion-confirm'].disabled, true);
      assert.equal(f.validation.textContent, 'Select 1 to 50 included groups.');
      f.groups.push(...groupIds);
    }
    f.excluded.push('g2');
    await f.change();
    assert.equal(f.picker.hidden, mode !== 'groups');
    assert.equal(f.exclusions.hidden, false);
    assert.equal(f.validation.hidden, true);
    assert.match(f.summary.innerHTML, /<dt>Exclusions<\/dt><dd>Excluded operators<\/dd>/);
    await f.nodes['#companion-confirm'].onclick();
    assert.deepEqual(
      JSON.parse(JSON.stringify(f.calls.find((call) => call.method === 'POST').body)),
      {
        revision: 'fixed',
        targets: { mode, ...(groupIds.length ? { groupIds } : {}), excludeGroupIds: ['g2'] },
      },
    );
  });
}

test('a refused companion request returns to the review and REVIEW_STALE reloads it', async () => {
  let revision = 'r1';
  const f = fixture({
    get: async () => ({ ...review, revision }),
    post: (body) => {
      if (body.revision === 'r1') {
        revision = 'r2';
        throw Object.assign(Error('The review is out of date.'), {
          status: 409,
          code: 'REVIEW_STALE',
        });
      }
      throw Object.assign(Error('Directory <paused>.'), { status: 422, code: 'VALIDATION_FAILED' });
    },
  });
  await f.context.companionReviewForm('app');
  await f.nodes['#companion-confirm'].onclick();
  assert.match(f.last(), /The review is out of date\./);
  assert.equal(f.modals.filter((m) => m.includes('companion-confirm')).length, 2);
  await f.nodes['#companion-confirm'].onclick();
  assert.deepEqual(
    f.calls.filter((call) => call.method === 'POST').map((call) => call.body.revision),
    ['r1', 'r2'],
  );
  assert.match(f.last(), /Directory &lt;paused&gt;\./);
  assert.doesNotMatch(f.last(), /<paused>/);
  assert.ok(!f.calls.some((call) => call.closed));
});

test('a refreshed companion review displays the blocker message and disables confirmation', async () => {
  const f = fixture({
    get: (path) =>
      path.includes('targetMode=allUsers')
        ? { ...review, blocker: { message: 'A rollout is running.' } }
        : review,
  });
  await f.context.companionReviewForm('app');
  f.mode.value = 'allUsers';
  await f.change();
  assert.equal(f.nodes['#companion-error'].textContent, 'A rollout is running.');
  assert.equal(f.nodes['#companion-confirm'].disabled, true);
});

test('companion fields label each combobox before the field and associate its limit hint', () => {
  const { context } = fixture();
  const html = context.companionChoiceMarkup({ mode: 'groups', groupIds: ['g1'] });
  assert.match(
    html,
    /<label[^>]*for="companionGroupIds-search">Included groups<\/label>.*role="combobox".*aria-controls="companionGroupIds-options".*aria-describedby="companionGroupIds-hint".*id="companionGroupIds-hint"[^>]*>1 to 50 groups/,
  );
  assert.match(html, /id="companionGroupIds-options" role="listbox"/);
  assert.match(html, /aria-label="Remove Pilot &lt;users&gt;"/);
  assert.doesNotMatch(html, /type="checkbox"/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  const excluded = context.companionChoiceMarkup({ mode: 'allDevices', excludeGroupIds: ['g2'] });
  assert.match(excluded, /<details[^>]*\bopen\b[^>]*>.*Exclude groups<span[^>]*> · 1 selected/);
  assert.match(
    excluded,
    /<label[^>]*for="companionExcludeGroupIds-search">Excluded groups<\/label>.*id="companionExcludeGroupIds-hint"[^>]*>Up to 50 groups/,
  );
  assert.match(
    excluded,
    /Exclude user groups from user targets and device groups from device targets\./,
  );
  context.state.group.push({ groupId: 'g3', displayName: 'Pilot <users>' });
  assert.match(
    context.companionChoiceMarkup({ mode: 'groups', groupIds: ['g1'] }),
    /aria-label="Remove Pilot &lt;users&gt; · g1"/,
  );
});

function groupComboboxFixture(extraGroups = []) {
  const { context } = fixture();
  context.state.group.push(...extraGroups);
  const attributes = new Map();
  const field = {
    value: '',
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    focus() {
      this.onfocus();
    },
  };
  const items = [];
  const parse = (markup) =>
    new DOMParser().parseFromString(`<section>${markup}</section>`, 'text/xml');
  const tokens = {
    get lastElementChild() {
      return items.at(-1);
    },
    insertAdjacentHTML(_position, markup) {
      const button = parse(markup).getElementsByTagName('button').item(0);
      const token = {
        dataset: { companionRemove: button.getAttribute('data-companion-remove') },
        remove: () => items.splice(items.indexOf(token), 1),
      };
      items.push(token);
    },
  };
  const popup = { hidden: true };
  const status = {};
  let listMarkup = '';
  const list = {
    id: 'companionGroupIds-options',
    get innerHTML() {
      return listMarkup;
    },
    set innerHTML(markup) {
      listMarkup = markup;
      const options = parse(markup).getElementsByTagName('li');
      this.children = {
        item: (index) => {
          const option = options.item(index);
          return (
            option && {
              id: option.getAttribute('id'),
              setAttribute: (key, value) => option.setAttribute(key, value),
              scrollIntoView() {},
            }
          );
        },
      };
    },
  };
  const picker = {
    querySelector: (selector) =>
      ({
        '[role=combobox]': field,
        '[data-companion-tokens]': tokens,
        '[data-companion-suggestions]': popup,
        '[role=listbox]': list,
        '[data-companion-suggestion-status]': status,
      })[selector],
    querySelectorAll: () => items,
  };
  const changes = [];
  context.bindCompanionGroupPicker(picker, () => changes.push(items.length));
  const press = (key) => {
    const event = {
      key,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
    };
    field.onkeydown(event);
    return event;
  };
  return { field, popup, list, items, changes, attributes, press, status, tokens, context };
}

test('the open companion picker uses the refreshed customer directory and keeps existing selections', () => {
  const { field, list, items, press, context } = groupComboboxFixture();
  field.focus();
  press('ArrowDown');
  press('Enter');
  context.state.group = [{ groupId: 'refreshed', displayName: 'New pilot group' }];
  field.focus();
  assert.match(list.innerHTML, /New pilot group/);
  assert.doesNotMatch(list.innerHTML, /Excluded operators/);
  assert.equal(items[0].dataset.companionRemove, 'g1');
});

test('the group combobox adds and removes tokens with the keyboard and omits selected suggestions', () => {
  const { field, popup, list, items, changes, attributes, press, tokens } = groupComboboxFixture();
  field.focus();
  assert.equal(attributes.get('aria-expanded'), 'true');
  assert.equal(press('ArrowDown').prevented, true);
  assert.equal(attributes.get('aria-activedescendant'), 'companionGroupIds-options-0');
  press('ArrowDown');
  assert.equal(attributes.get('aria-activedescendant'), 'companionGroupIds-options-1');
  press('ArrowUp');
  press('Enter');
  assert.deepEqual(
    items.map((item) => item.dataset.companionRemove),
    ['g1'],
  );
  assert.equal(attributes.get('aria-expanded'), 'false');
  assert.equal(attributes.has('aria-activedescendant'), false);
  press('ArrowDown');
  assert.doesNotMatch(list.innerHTML, /Pilot/);
  field.value = 'operators';
  field.oninput();
  assert.match(list.innerHTML, /Excluded operators/);
  assert.equal(press('Escape').stopped, true);
  assert.equal(popup.hidden, true);
  assert.equal(field.value, 'operators');
  press('Enter');
  assert.equal(items.length, 1);
  assert.equal(press('Backspace').prevented, undefined);
  field.value = '';
  assert.equal(press('Backspace').prevented, true);
  assert.equal(items.length, 0);
  assert.deepEqual(changes, [1, 0]);

  field.focus();
  list.onclick({ target: { closest: () => ({ dataset: { companionSuggestion: 'g2' } }) } });
  assert.deepEqual(
    items.map((item) => item.dataset.companionRemove),
    ['g2'],
  );
  tokens.onclick({ target: { closest: () => items[0] } });
  assert.equal(items.length, 0);
  assert.deepEqual(changes, [1, 0, 1, 0]);
});

test('Enter in the group combobox adds only the active suggestion', () => {
  const { field, items, changes, attributes, press } = groupComboboxFixture();
  field.focus();
  assert.equal(press('Enter').prevented, true);
  assert.equal(attributes.get('aria-expanded'), 'true');
  assert.equal(items.length, 0);
  field.value = 'operators';
  field.oninput();
  press('Enter');
  assert.equal(items.length, 0);
  assert.deepEqual(changes, []);
  press('ArrowDown');
  press('Enter');
  assert.deepEqual(
    items.map((item) => item.dataset.companionRemove),
    ['g2'],
  );
});

test('the group combobox caps suggestions while still finding groups beyond the first eight', () => {
  const extraGroups = Array.from({ length: 2000 }, (_, index) => ({
    groupId: `synthetic-${index}`,
    displayName: `Synthetic group ${index}`,
  }));
  const { field, list, status } = groupComboboxFixture(extraGroups);
  const options = () => list.innerHTML.match(/role="option"/g)?.length || 0;
  field.focus();
  assert.equal(options(), 8);
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, 'Refine the search to see more groups.');
  field.value = 'Synthetic group';
  field.oninput();
  assert.equal(options(), 8);
  field.value = 'synthetic-1999';
  field.oninput();
  assert.equal(options(), 1);
  assert.match(list.innerHTML, /Synthetic group 1999/);
  assert.equal(status.hidden, true);
});

test('switching from Specific groups to All users drops includes and preserves exclusions on submit', async () => {
  const f = fixture();
  await f.context.companionReviewForm('app');
  f.mode.value = 'groups';
  f.groups.push('g1');
  f.excluded.push('g2');
  await f.change();
  f.mode.value = 'allUsers';
  await f.change();
  const path = new URL(f.calls.at(-1).path, 'http://fixture.test');
  assert.equal(path.searchParams.has('groupIds'), false);
  assert.equal(path.searchParams.get('excludeGroupIds'), 'g2');
  await f.nodes['#companion-confirm'].onclick();
  assert.equal(
    JSON.stringify(f.calls.find((call) => call.method === 'POST').body.targets),
    '{"mode":"allUsers","excludeGroupIds":["g2"]}',
  );
});

test('companion validation updates when groups overlap or exceed the exclusion limit', async () => {
  const f = fixture();
  await f.context.companionReviewForm('app');
  f.mode.value = 'groups';
  f.groups.push('g1');
  f.excluded.push('g1');
  await f.change();
  assert.equal(f.validation.textContent, 'A group cannot be both included and excluded.');
  assert.equal(f.nodes['#companion-confirm'].disabled, true);
  f.excluded.splice(0, 1, ...Array.from({ length: 51 }, (_, index) => `exclude-${index}`));
  await f.change();
  assert.equal(f.validation.textContent, 'Select up to 50 excluded groups.');
  assert.equal(f.nodes['#companion-confirm'].disabled, true);
  assert.equal(f.calls.length, 1);
  f.mode.value = 'available';
  await f.change();
  assert.equal(f.validation.hidden, true);
  assert.equal(f.exclusions.hidden, true);
  await f.nodes['#companion-confirm'].onclick();
  assert.equal(
    JSON.stringify(f.calls.find((call) => call.method === 'POST').body.targets),
    '{"mode":"available"}',
  );
});

test('a blocked review cannot be confirmed and a 404 closes with a plain message', async () => {
  const blocked = fixture({ get: async () => ({ ...review, blocker: 'A rollout is running.' }) });
  await blocked.context.companionReviewForm('app');
  assert.match(blocked.last(), /A rollout is running\./);
  assert.match(blocked.last(), /id="companion-confirm"[^>]*disabled/);
  const missing = fixture({
    get: async () => {
      throw Object.assign(Error('Not found'), { status: 404 });
    },
  });
  await missing.context.companionReviewForm('app');
  assert.match(missing.last(), /not available for this application/);
  assert.equal(missing.context.companionNoticeMarkup('app'), '');
});

test('an unknown outcome offers Check again, which only reads and never posts again', async () => {
  let present = false;
  const f = fixture({
    get: async () => ({ ...review, present }),
    post: () => {
      throw Object.assign(Error('Request failed'), { status: 503 });
    },
  });
  await f.context.companionReviewForm('app');
  await f.nodes['#companion-confirm'].onclick();
  assert.match(f.nodes['#companion-error'].textContent, /outcome is unknown/);
  assert.equal(f.nodes['#companion-error'].hidden, false);
  assert.equal(f.nodes['#companion-confirm'].textContent, 'Check again');
  assert.equal(f.nodes['#companion-confirm'].disabled, false);
  await f.nodes['#companion-confirm'].onclick();
  assert.match(f.nodes['#companion-error'].textContent, /No companion exists yet/);
  present = true;
  await f.nodes['#companion-confirm'].onclick();
  assert.match(f.last(), /Companion queued/);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
});

test('a failure after the 202 reports the companion as queued, not a POST error', async () => {
  const f = fixture({ post: () => ({ flowId: 'flow-1', jobIds: [] }) });
  f.context.refresh = async () => {
    throw Error('Workspace unavailable');
  };
  f.context.showDeploymentProgress = async () => {
    throw Error('Progress unavailable');
  };
  await f.context.companionReviewForm('app');
  await f.nodes['#companion-confirm'].onclick();
  assert.match(f.last(), /Companion queued/);
  assert.match(f.last(), /id="companion-progress"/);
  assert.ok(f.calls.some((call) => call.toast?.includes('queued, but the page could not refresh')));
  assert.doesNotMatch(f.last(), /outcome is unknown/);
});

test('only a 404 marks the feature unavailable; other read failures are retried', async () => {
  let fail = { status: 503 };
  const f = fixture({
    get: async () => {
      if (fail) throw Object.assign(Error('Down'), fail);
      return review;
    },
  });
  await f.context.loadApplicationCompanion('app');
  assert.equal(f.context.companionNoticeMarkup('app'), '');
  fail = undefined;
  await f.context.loadApplicationCompanion('app');
  assert.match(f.context.companionNoticeMarkup('app'), /Add update-only companion/);
  const gone = fixture({
    get: async () => {
      throw Object.assign(Error('Not found'), { status: 404 });
    },
  });
  await gone.context.loadApplicationCompanion('app');
  await gone.context.loadApplicationCompanion('app');
  assert.equal(gone.calls.filter((call) => call.path).length, 1);
});

test('?companion=review opens a fresh review every time the link is used', async () => {
  const f = fixture({ hash: '#application/app?companion=review' });
  f.context.openRequestedCompanionReview('app');
  await new Promise((resolve) => setImmediate(resolve));
  const opened = () =>
    f.modals.filter((markup) => markup.includes('id="companion-confirm"')).length;
  assert.equal(opened(), 1);
  assert.equal(f.context.location.hash, '#application/app');
  // The render the read triggers does not ask again.
  f.context.openRequestedCompanionReview('app');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened(), 1);
  // Cancel, then follow the same link again.
  f.context.location.hash = '#application/app?companion=review';
  f.context.openRequestedCompanionReview('app');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened(), 2);
});

test('?companion=review re-reads stale cached state and always opens the review', async () => {
  let present = false;
  const f = fixture({
    hash: '#application/app?companion=review',
    get: async () => ({ ...review, present }),
  });
  await f.context.loadApplicationCompanion('app');
  assert.match(f.context.companionNoticeMarkup('app'), /Add update-only companion/);
  present = true;
  f.context.openRequestedCompanionReview('app');
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(f.last(), /already in place/);
  assert.match(f.last(), /id="companion-confirm"[^>]*disabled/);
  assert.equal(f.context.companionNoticeMarkup('app'), '');
});

test('?companion=review opens the review with its error after a temporary read failure', async () => {
  const f = fixture({
    hash: '#application/app?companion=review',
    get: async () => {
      throw Object.assign(Error('Service unavailable'), { status: 503 });
    },
  });
  f.context.openRequestedCompanionReview('app');
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(f.last(), /Service unavailable/);
});

test('after a check finds nothing the review offers Send again with the same revision', async () => {
  let posts = 0;
  const f = fixture({
    post: () => {
      posts++;
      if (posts === 1) throw Object.assign(Error('Timeout'), { status: 504 });
      return { flowId: undefined, jobIds: [] };
    },
  });
  await f.context.companionReviewForm('app');
  assert.match(f.last(), /id="companion-resend" hidden/);
  await f.nodes['#companion-confirm'].onclick();
  assert.equal(f.nodes['#companion-resend'].hidden, true);
  await f.nodes['#companion-confirm'].onclick();
  assert.equal(f.nodes['#companion-resend'].hidden, false);
  assert.match(f.nodes['#companion-error'].textContent, /same review.*reopen the review/);
  await f.nodes['#companion-resend'].onclick();
  const revisions = f.calls
    .filter((call) => call.method === 'POST')
    .map((call) => call.body.revision);
  assert.equal(revisions.join(','), 'r1,r1');
  assert.match(f.last(), /Companion queued/);
});
