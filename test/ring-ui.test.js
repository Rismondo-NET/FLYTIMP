import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source = readFileSync(new URL('../public/ring-ui.js', import.meta.url), 'utf8');
function fixture(save = async () => ({})) {
  const node = () => ({
    isConnected: true,
    disabled: false,
    hidden: false,
    value: '',
    textContent: '',
    setAttribute(k, v) {
      this[k] = v;
    },
    focus() {
      this.focused = true;
    },
    classList: { toggle() {} },
  });
  const controls = {},
    groups = {},
    tabs = [node(), node()],
    panels = [0, 1].map((i) => ({
      ...node(),
      dataset: { stage: String(i) },
      querySelector: () => node(),
      querySelectorAll: (s) => (s.includes(':checked') ? [] : [groups['groups-' + i]]),
    }));
  const rings = [
    {
      name: 'Pilot',
      delayHours: 0,
      requireApproval: true,
      target: 'groups',
      groupIds: ['pilot'],
      excludeGroupIds: [],
      intent: 'required',
      deadlineDays: 1,
    },
    {
      name: 'Broad',
      delayHours: 24,
      requireApproval: true,
      target: 'groups',
      groupIds: ['broad'],
      excludeGroupIds: [],
      intent: 'required',
      deadlineDays: 3,
    },
  ];
  rings.forEach((r, i) => {
    for (const [key, value] of Object.entries({
      name: r.name,
      target: r.target,
      intent: r.intent,
      delay: String(r.delayHours / 24),
      'delay-unit': 'days',
      deadline: String(r.deadlineDays),
      approval: 'on',
    })) {
      controls[key + '-' + i] = { ...node(), value, checked: true, querySelector: () => node() };
    }
    groups['groups-' + i] = { ...node(), value: r.groupIds[0], checked: true };
    groups['exclusions-' + i] = { ...node(), value: 'exclude', checked: false };
  });
  const form = {
    ...node(),
    elements: controls,
    addEventListener() {},
    querySelector: () => null,
    reportValidity: () => true,
    querySelectorAll(s) {
      if (s === '.ring-stage') return panels;
      if (s === '[role=tab]') return tabs;
      if (s === 'button,input,select')
        return [
          ...Object.values(controls),
          ...Object.values(groups),
          ...tabs,
          nodes['#ring-submit'],
        ];
      return [];
    },
  };
  const nodes = Object.fromEntries(
    [
      'ring-heading',
      'ring-error',
      'ring-submit',
      'ring-stage-tabs',
      'ring-editor',
      'ring-remove',
      'ring-add',
      'ring-edit',
      'ring-review',
      'ring-back',
      'ring-inherit',
      'ring-review-content',
      'ring-review-effect',
      'ring-show-ids',
      'ring-cancel',
      'ring-refresh',
      'ring-group-status',
    ].map((id) => ['#' + id, node()]),
  );
  nodes['#ring-loading'] = { ...node(), querySelector: () => node() };
  nodes['#modal'] = { open: true };
  nodes['#ring-form'] = form;
  nodes['#ring-review'].querySelector = () => node();
  tabs.forEach((tab, i) => (nodes['#ring-tab-' + i] = tab));
  const calls = [],
    messages = [],
    c = {
      currentUser: { role: 'admin' },
      tenantId: 'lab',
      state: {
        tenant: { directoryId: 'directory', name: 'Lab' },
        publication: [{ id: 'pub', recipeId: 'recipe', version: '1.0' }],
        subscription: [],
        ringTemplate: rings,
        group: [],
      },
      $: (s) => nodes[s],
      esc: (v) =>
        String(v ?? '')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('"', '&quot;'),
      recipeName: () => '<App>',
      modal: (html) => {
        c.html = html;
      },
      closeModal: () => (nodes['#modal'].open = false),
      api: async (...args) => {
        calls.push(args);
        if (args[1] === 'GET') return { groups: [], sync: {} };
        return save(...args);
      },
      loadAssignmentFilters: async () => {},
      assignmentFilters: [],
      assignmentControlFields: () => '',
      assignmentTimingFields: () => '',
      assignmentTimingSummary: () => '',
      readAssignmentControls: () => ({
        notifications: 'hideAll',
        deliveryOptimizationPriority: 'foreground',
        filter: { id: 'filter', mode: 'exclude' },
      }),
      groupStatusText: () => '',
      groupPickerMarkup: () => '',
      bindGroupPickers: () => {},
      bindTargetingPreview: () => {},
      structuredClone,
      date: (v) => String(v),
      refresh: async () => {},
      toast: (m) => messages.push(m),
      location: {},
      page: 'rings',
      FormData: class {
        get(key) {
          const e = controls[key];
          return e && !e.disabled ? e.value : null;
        }
        has(key) {
          return controls[key]?.checked && !controls[key]?.disabled;
        }
        getAll(key) {
          const e = groups[key];
          return e?.checked && !e.disabled ? [e.value] : [];
        }
      },
    };
  runInNewContext(source, c);
  return { c, rings, controls, groups, form, nodes, tabs, panels, calls, messages };
}
const event = { preventDefault() {} };
test('approval labels escape user-defined stage names', () => {
  const { c, rings } = fixture();
  c.button = (label) => '<button>' + c.esc(label) + '</button>';
  const r = {
    id: 'r',
    status: 'active',
    rings: [{ ...rings[0], name: '<img src=x>', status: 'pending' }],
  };
  assert.match(c.ringApprovalMarkup(r, 0), /&lt;img/);
  assert.doesNotMatch(c.ringApprovalMarkup(r, 0), /<img/);
});
test('approval is offered only after its predecessor is assigned, matching the server gate', () => {
  const { c, rings } = fixture();
  c.button = (label, action, id) =>
    `<button data-action="${action}" data-id="${id}">${label}</button>`;
  const r = {
    id: 'rollout',
    status: 'active',
    rings: rings.map((g) => ({ ...g, status: 'pending' })),
  };
  assert.match(c.ringApprovalMarkup(r, 0), /data-action="approve"/);
  assert.doesNotMatch(c.ringApprovalMarkup(r, 1), /<button/);
  assert.match(c.ringApprovalMarkup(r, 1), /previous stage/);
  r.rings[0].status = 'assigned';
  assert.match(c.ringApprovalMarkup(r, 1), /rollout:1/);
  r.rings[1].approvedAt = '2026-01-01';
  assert.match(c.ringApprovalMarkup(r, 1), /Approval recorded/);
  r.rings[1].approvedAt = null;
  r.status = 'cancelled';
  assert.equal(c.ringApprovalMarkup(r, 1), '');
});
test('first and later stage labels describe the actual delay anchors', () => {
  const { c } = fixture();
  assert.match(c.ringDelayLabel(0), /rollout starts/);
  assert.match(c.ringDelayLabel(1), /previous assignment/);
});
test('new required rings wait for a pilot group and an explicit final-stage target', () => {
  const { c } = fixture();
  const [pilot, broad] = c.defaultRequiredRings();
  assert.equal(pilot.name, 'Pilot');
  assert.equal(pilot.delayHours, 0);
  assert.equal(pilot.groupIds.length, 0);
  assert.equal(pilot.requireApproval, false);
  assert.equal(broad.name, 'Everyone else');
  assert.equal(broad.target, '');
  assert.equal(broad.delayHours, 48);
  assert.equal(broad.requireApproval, false);
  assert.equal(c.ringDelayText(broad.delayHours), '2 days');
  assert.equal(
    c.ringValidation([{ ...pilot, groupIds: ['pilot'] }, broad]).message,
    'Choose an assignment target for this stage.',
  );
  assert.equal(
    c.ringValidation([
      { ...pilot, groupIds: ['pilot'] },
      { ...broad, target: 'allUsers' },
    ]).message,
    'Choose an assignment target for this stage.',
  );
  const targets = c.ringStageIdentity(broad, 1, 2);
  assert.doesNotMatch(targets, /All users/);
  assert.match(targets, /All managed devices/);
  assert.equal(
    c.ringValidation([
      { ...pilot, groupIds: ['pilot'] },
      { ...broad, target: 'allDevices' },
    ]),
    null,
  );
  assert.match(
    c.ringBreakerMarkup({ failureBreaker: true, breakerEvidence: { state: 'no-data' } }),
    /can still proceed/,
  );
  assert.match(c.ringBreakerMarkup({}), /breaker off/);
});
test('legacy sub-day delays display and round-trip in hours', () => {
  const { c, controls, form, rings } = fixture();
  const markup = c.ringStageTiming({ ...rings[1], delayHours: 4 }, 1);
  assert.match(markup, /value="4"/);
  assert.match(markup, /value="hours" selected/);
  controls['delay-1'].value = '4';
  controls['delay-unit-1'].value = 'hours';
  assert.equal(c.ringRequest(form, 2)[1].delayHours, 4);
});
test('group validation identifies the offending stage and cross-stage exclusions', () => {
  const { c, rings } = fixture();
  assert.equal(c.ringValidation(rings), null);
  assert.equal(c.ringValidation([{ ...rings[0], groupIds: [] }, rings[1]]).index, 0);
  assert.equal(c.ringValidation([rings[0], { ...rings[1], groupIds: ['pilot'] }]).index, 1);
  assert.match(
    c.ringValidation([rings[0], { ...rings[1], excludeGroupIds: ['pilot'] }]).message,
    /entire app/,
  );
  assert.equal(c.ringValidation([{ ...rings[0], target: 'allDevices' }, rings[1]]).index, 0);
});
test('request preserves assignment controls, trims names and omits irrelevant deadlines', () => {
  const f = fixture();
  f.controls['name-0'].value = ' Pilot ';
  f.controls['intent-1'].value = 'available';
  const values = f.c.ringRequest(f.form, 2);
  assert.equal(values[0].name, 'Pilot');
  assert.equal(values[0].filter.mode, 'exclude');
  assert.equal(values[0].deliveryOptimizationPriority, 'foreground');
  assert.equal(values[1].deadlineDays, 0);
});
test('review escapes names and exposes targets, approval, filters and delivery', () => {
  const { c, rings } = fixture();
  const html = c.ringReviewMarkup(
    [
      {
        ...rings[0],
        name: '<img>',
        filter: { id: '<filter>', mode: 'exclude' },
        notifications: 'hideAll',
        deliveryOptimizationPriority: 'foreground',
      },
    ],
    [{ groupId: 'pilot', displayName: '<Group>' }],
  );
  assert.match(html, /&lt;img>/);
  assert.match(html, /&lt;Group>/);
  assert.match(html, /Operator approval required/);
  assert.match(html, /Foreground download/);
  assert.match(html, /exclude matching devices/);
});
test('progress is based on preceding assignment, delay, approval and pause state', () => {
  const { c, rings } = fixture(),
    now = Date.parse('2026-01-02T00:00:00Z'),
    r = {
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
      rings: rings.map((g) => ({ ...g, status: 'pending' })),
    };
  assert.match(c.ringProgressText(r, 1, now), /previous stage/);
  assert.match(c.ringProgressText(r, 0, now), /operator approval/);
  r.rings[0].approvedAt = r.createdAt;
  assert.match(c.ringProgressText(r, 0, now), /Eligible/);
  r.rings[0].status = 'assigned';
  r.rings[0].assignedAt = '2026-01-01T12:00:00Z';
  r.rings[1].approvedAt = r.createdAt;
  assert.match(c.ringProgressText(r, 1, now), /Scheduled/);
  r.status = 'paused';
  assert.match(c.ringProgressText(r, 1, now), /Paused/);
  assert.match(c.ringProgressText(r, 0, now), /Assignments sent to Intune/);
  // A due stage asks for its approval only when the service says that the approval is due.
  const checked = {
    status: 'active',
    stageCheck: true,
    rings: [
      { status: 'assigned', assignedAt: new Date(now - 3600000).toISOString() },
      { status: 'pending', delayHours: 1, requireApproval: true },
    ],
  };
  assert.match(
    c.ringProgressText(checked, 1, now),
    /only a few of them failed.*and after its approval\.$/,
  );
  assert.match(c.ringProgressText({ ...checked, approvalDue: 1 }, 1, now), /^Waiting for operator/);
  // The stage that a stop holds back has not failed.
  const held = { ...checked.rings[1], status: 'error', error: 'Stopped', code: 'STAGE_STOPPED' },
    stopped = { ...checked, status: 'paused', rings: [checked.rings[0], held] };
  assert.equal(
    c.ringProgressText({ ...stopped, stageStop: { index: 1 } }, 1, now),
    'Stopped until you decide.',
  );
  assert.match(c.ringProgressText(stopped, 1, now), /^Needs attention/);
  // Resume rings accepts these failures, so they stand beside it, also while a check is pending.
  assert.match(
    c.ringBreakerMarkup({
      ...checked,
      status: 'paused',
      failureBreaker: true,
      breakerEvidence: { state: 'tripped', failed: 3, reported: 5 },
    }),
    /3 of 5 reporting devices failed to install/,
  );
  assert.match(
    c.ringBreakerMarkup({ ...stopped, stoppedElsewhere: true }),
    /another Intune directory/,
  );
  c.button = (label) => `<button>${label}</button>`;
  c.esc = String;
  const approval = (change) => c.ringApprovalMarkup({ id: 'r', ...checked, ...change }, 1);
  assert.match(approval({}), /results of the previous stage passed/);
  assert.match(approval({ stageCheck: undefined }), /once its delay has elapsed and the rollout/);
  assert.match(approval({ status: 'paused', stageStop: { index: 1 } }), /does not continue/);
});
test('review does not write; final submission is deduplicated and uses the reviewed snapshot', async () => {
  let resolve;
  const f = fixture(() => new Promise((r) => (resolve = r)));
  await f.c.showRingForm('pub');
  await f.form.onsubmit(event);
  assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 0);
  assert.equal(f.nodes['#ring-review'].hidden, false);
  const pending = f.form.onsubmit(event);
  await f.form.onsubmit(event);
  assert.equal(f.calls.filter((x) => x[1] === 'POST').length, 1);
  assert.equal(f.controls['name-0'].disabled, true);
  resolve({});
  await pending;
  assert.equal(f.nodes['#modal'].open, false);
  assert.match(f.messages[0], /Rollout created/);
  assert.equal(f.calls.at(-1)[0], '/tenants/lab/publications/pub/rollouts');
  assert.equal(f.calls.at(-1)[2].rings[0].name, 'Pilot');
});
test('a saved application ring template returns to its caller even if the workspace refresh fails', async () => {
  const f = fixture();
  f.c.page = 'application/recipe';
  f.c.location.hash = '#application/recipe';
  f.c.refresh = async () => {
    throw Error('Workspace unavailable');
  };
  const returned = [];
  await f.c.showRingForm(null, 'recipe', (saved) => returned.push(saved));
  await f.form.onsubmit(event);
  assert.deepEqual(returned, []);
  await f.form.onsubmit(event);
  assert.deepEqual(returned, [true]);
  assert.equal(f.calls.filter((call) => call[1] === 'PUT').length, 1);
  assert.equal(f.c.location.hash, '#application/recipe');
  assert.match(f.messages.at(-1), /Saved, but the workspace could not refresh/);
});
test('back from edited policy rings returns only after discarding the edits', async () => {
  const f = fixture();
  const returned = [];
  f.c.modalDirty = true;
  f.c.confirm = () => false;
  await f.c.showRingForm(null, 'recipe', (saved) => returned.push(saved));
  f.nodes['#ring-cancel'].onclick();
  assert.deepEqual(returned, []);
  f.c.confirm = () => true;
  f.nodes['#ring-cancel'].onclick();
  assert.deepEqual(returned, [false]);
  assert.equal(f.calls.filter((call) => call[1] === 'PUT').length, 0);
});
test('save errors keep the review and edits while restoring retry controls', async () => {
  const f = fixture(async () => {
    throw Error('A rollout is already active');
  });
  await f.c.showRingForm('pub');
  await f.form.onsubmit(event);
  await f.form.onsubmit(event);
  assert.equal(f.nodes['#ring-error'].textContent, 'A rollout is already active');
  assert.equal(f.nodes['#ring-error'].focused, true);
  assert.equal(f.nodes['#modal'].open, true);
  assert.equal(f.nodes['#ring-submit'].disabled, false);
  assert.equal(f.controls['name-0'].value, 'Pilot');
});
test('closed or changed-customer dialogs do not navigate after a late save', async () => {
  for (const mutate of [(f) => (f.nodes['#modal'].open = false), (f) => (f.c.tenantId = 'other')]) {
    let resolve;
    const f = fixture(() => new Promise((r) => (resolve = r)));
    await f.c.showRingForm('pub');
    await f.form.onsubmit(event);
    const pending = f.form.onsubmit(event);
    mutate(f);
    resolve({});
    await pending;
    assert.equal(f.messages.length, 0);
    assert.equal(f.c.location.hash, undefined);
  }
});
test('application inheritance is reviewed before sending a null override', async () => {
  const f = fixture();
  await f.c.showRingForm(null, 'recipe');
  f.nodes['#ring-inherit'].onclick();
  assert.equal(f.calls.filter((x) => x[1] === 'PUT').length, 0);
  await f.form.onsubmit(event);
  assert.equal(f.calls.at(-1)[0], '/tenants/lab/recipes/recipe/rings');
  assert.equal(f.calls.at(-1)[2].rings, null);
});
