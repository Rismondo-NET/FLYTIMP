import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { browserSource } from './browser-source.js';
import { compareVersions, ringsSchema } from '../server/domain.js';

const sourceCode = browserSource('version-transitions-ui.js');
const groupId = '00000000-0000-4000-8000-000000000001';
const finalStage = {
  name: 'Final',
  target: 'allDevices',
  delayHours: 0,
  groupIds: [],
  excludeGroupIds: [],
  requireApproval: true,
  intent: 'required',
  deadlineDays: 0,
};
const publications = ['4.0', '2.0', '3.0'].map((version) => ({
  id: version,
  version,
  recipeId: 'recipe',
  purpose: 'install',
}));
const saved = {
  id: 'preview',
  recipeId: 'recipe',
  sourceVersion: '2.0',
  targetVersion: '4.0',
  status: 'planned',
  steps: [],
  rings: [],
};
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};
function fixture() {
  let nodes = new Map(),
    markup = '';
  const calls = [],
    toasts = [];
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        isConnected: true,
        disabled: false,
        value: '',
        hidden: false,
        querySelector: (key) => node(id + ' ' + key),
        closest: node,
        focus() {},
        setAttribute() {},
        set innerHTML(html) {
          this.html = html;
          if (id === '#transition-source' || id === '#transition-target')
            this.value = html.match(/<option value="([^"]*)"/)?.[1] || '';
          if (id === '#transition-ring-editor') {
            for (const [_, i, name] of html.matchAll(/id="tr-name-(\d+)" value="([^"]*)"/g)) {
              node('#tr-name-' + i).value = name;
              const options = html.match(
                new RegExp('id="tr-target-' + i + '">([\\s\\S]*?)</select>'),
              )[1];
              node('#tr-target-' + i).value = /value="allDevices"[^>]*selected/.test(options)
                ? 'allDevices'
                : 'groups';
              node('#tr-delay-' + i).value = html.match(
                new RegExp('id="tr-delay-' + i + '"[^>]*value="(\\d+)"'),
              )[1];
              node('#tr-approval-' + i).checked = true;
            }
          }
        },
      });
    return nodes.get(id);
  };
  const ctx = {
    tenantId: 'tenant',
    state: {
      tenant: { id: 'tenant', name: 'Fixture', directoryId: 'directory' },
      recipe: [{ id: 'recipe', name: 'Test application' }],
      ringTemplate: [finalStage],
    },
    currentUser: { role: 'operator' },
    page: 'transitions',
    URLSearchParams,
    structuredClone,
    compareAppVersions: compareVersions,
    recipeName: String,
    profileLabel: (r) => r.name,
    esc: (v) => String(v ?? ''),
    empty: String,
    title: String,
    consoleLabel: String,
    consoleNumber: String,
    consoleCount: String,
    badge: String,
    $: node,
    groupPickerMarkup: () => '',
    bindGroupPickers() {},
    markModalEdited() {},
    render() {},
    perform: (fn) => fn(),
    toast: (msg) => toasts.push(msg),
    modal(html) {
      for (const el of nodes.values()) el.isConnected = false;
      nodes = new Map();
      markup = html;
      node('#modal').open = true;
    },
    closeModal() {
      node('#modal').open = false;
    },
    document: {
      querySelectorAll(selector) {
        if (selector === '[data-transition-action]') return [node('start')];
        if (selector === '[data-transition-action], [data-transition-approve]')
          return [node('start')];
        if (/tr-groups/.test(selector)) return [{ value: groupId }];
        return [];
      },
    },
    request: async (path, method, body) => {
      if (path.includes('/candidates?')) {
        const picked = new URLSearchParams(path.split('?')[1]).get('sourcePublicationId');
        return { publications: publications.filter((p) => p.id !== picked) };
      }
      if (path.endsWith('/preview')) return saved;
      return { policies: [], transitions: [] };
    },
  };
  ctx.api = ctx.scoped = async (path, method = 'GET', body) => {
    calls.push({ path, method, body });
    return ctx.request(path, method, body);
  };
  runInNewContext(sourceCode, ctx);
  return {
    ctx,
    node,
    calls,
    toasts,
    get markup() {
      return markup;
    },
  };
}
test('planner waits for the reviewed source, selects the newest upgrade, and requires an explicit rollback target', async () => {
  const f = fixture();
  await f.ctx.transitionPlanForm();
  const source = f.node('#transition-source'),
    target = f.node('#transition-target'),
    preview = f.node('#transition-preview');
  assert.equal(source.value, '');
  assert.equal(preview.disabled, true);
  source.value = '2.0';
  await source.onchange();
  assert.equal(target.value, '4.0');
  assert.equal(preview.disabled, false);
  source.value = '4.0';
  await source.onchange();
  assert.equal(target.value, '');
  assert.equal(preview.disabled, true);
  target.value = '2.0';
  target.onchange();
  assert.match(f.node('#transition-candidates-status').textContent, /rollback/i);
  assert.equal(preview.disabled, false);
});
test('failed target lookup retries in place and preserves the source and ring choices', async () => {
  const f = fixture();
  await f.ctx.transitionPlanForm();
  const source = f.node('#transition-source');
  source.value = '2.0';
  const request = f.ctx.request;
  f.ctx.request = () => {
    throw Error('Temporary service failure');
  };
  await source.onchange();
  assert.equal(f.node('#transition-preview').disabled, true);
  const retry = f.node('#transition-candidates-retry');
  assert.equal(retry.hidden, false);
  f.ctx.request = request;
  await retry.onclick();
  assert.match(f.calls.at(-1).path, /sourcePublicationId=2.0/);
  assert.equal(source.value, '2.0');
  assert.equal(retry.hidden, true);
});
test('adding a pilot preserves a valid final stage and removing the pilot restores the original final stage', () => {
  const f = fixture();
  const editor = f.ctx.bindTransitionRingEditor([finalStage]);
  assert.equal(f.node('#transition-ring-remove').disabled, true);
  f.node('#transition-ring-add').onclick();
  const configured = ringsSchema.parse(editor.collect());
  assert.deepEqual(
    configured.map((r) => r.target),
    ['groups', 'allDevices'],
  );
  assert.equal(configured[1].name, 'Final');
  f.node('#transition-ring-remove').onclick();
  assert.deepEqual(ringsSchema.parse(editor.collect()), [finalStage]);
});
test('a saved preview opens directly and repeat clicks share one write', async () => {
  const f = fixture();
  await f.ctx.transitionPlanForm();
  const source = f.node('#transition-source');
  source.value = '2.0';
  await source.onchange();
  const before = f.calls.length,
    gate = deferred();
  f.ctx.request = () => gate.promise;
  const preview = f.node('#transition-preview');
  const first = preview.onclick();
  await preview.onclick();
  gate.resolve(saved);
  await first;
  assert.deepEqual(
    f.calls.slice(before).map((c) => c.method),
    ['POST'],
  );
  assert.match(f.markup, /Start transition/);
});
test('automation reads current policies for the selected application before editing and never populates a dismissed dialog', async () => {
  const f = fixture(),
    gate = deferred();
  f.ctx.request = () => gate.promise;
  const loading = f.ctx.transitionPolicyForm('recipe', 'update');
  assert.doesNotMatch(f.markup, /id="transition-policy-save"/);
  gate.resolve({
    policies: [{ recipeId: 'recipe', purpose: 'update', enabled: true, rings: [finalStage] }],
  });
  await loading;
  assert.equal(f.node('#transition-policy-profile').value, 'recipe');
  assert.equal(f.node('#transition-policy-purpose').value, 'update');
  assert.equal(f.node('#transition-policy-enabled').checked, true);
  const late = deferred();
  f.ctx.request = () => late.promise;
  const second = f.ctx.transitionPolicyForm('recipe', 'install');
  f.ctx.closeModal();
  late.resolve({ policies: [] });
  await second;
  assert.equal(f.node('#modal').open, false);
  assert.doesNotMatch(f.markup, /id="transition-policy-save"/);
});

test('an accepted start displays its returned status and blocks repeated clicks before completion', async () => {
  const f = fixture();
  f.ctx.showTransitionPlan(saved);
  const start = f.node('start');
  start.dataset = { transitionAction: 'start' };
  const gate = deferred();
  f.ctx.request = () => gate.promise;
  const first = start.onclick();
  await start.onclick();
  assert.equal(f.calls.length, 1);
  assert.equal(start.disabled, true);
  gate.resolve({ ...saved, status: 'active' });
  await first;
  assert.match(f.markup, /data-transition-action="pause"/);
  assert.doesNotMatch(f.markup, /data-transition-action="start"/);
  assert.equal(f.calls.length, 1);
});
