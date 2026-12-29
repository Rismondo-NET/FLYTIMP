import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DOMParser } from '@xmldom/xmldom';

const source = ['installation-context-ui.js', 'job-ui.js', 'guided-deployment-ui.js']
  .map((file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8'))
  .join('\n');
function fixture({ preview = {}, submitError, lookup, rollout = [] } = {}) {
  const node = () => ({
    isConnected: true,
    hidden: false,
    disabled: false,
    attributes: {},
    classList: { toggle() {} },
    querySelector() {
      return null;
    },
    addEventListener() {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    focus() {
      this.focused = true;
    },
  });
  const purpose = { ...node(), value: 'required' };
  const elements = {
    purpose,
    target: { ...node(), value: 'groups', querySelector: () => node() },
    future: { ...node(), value: 'inherit' },
    deadlineDays: { ...node(), value: '2' },
  };
  const form = {
    ...node(),
    elements,
    listeners: {},
    addEventListener(name, handler) {
      this.listeners[name] = handler;
    },
    querySelector: (selector) => (selector === '[name=purpose]:checked' ? purpose : null),
    querySelectorAll: () => [],
  };
  const nodes = Object.fromEntries(
    [
      'flow-loading',
      'flow-error',
      'flow-submit',
      'flow-targets',
      'flow-target-field',
      'flow-included',
      'flow-sync-groups',
      'flow-group-pickers',
      'flow-group-status',
      'flow-excluded',
      'flow-target-hint',
      'flow-future-hint',
      'flow-close',
      'flow-customize',
      'flow-choices',
      'flow-review',
      'flow-back',
      'flow-step-target',
      'flow-step-review',
      'flow-review-facts',
      'flow-review-context',
      'flow-submit-reason',
      'flow-future-required',
      'flow-rings',
      'flow-uncertain',
      'flow-uncertain-close',
      'flow-uncertain-check',
      'flow-recovery-action',
      'flow-replace-lines',
      'flow-blocker-action',
      'flow-blocker-recheck',
      'flow-assignment-summary',
      'flow-companion',
    ].map((id) => ['#' + id, node()]),
  );
  nodes['#guided-form'] = form;
  nodes['#flow-review h3'] = node();
  nodes['#modal'] = { open: true };
  const calls = [];
  const context = {
    tenantId: 'customer',
    modalCheckpoint: () => () => true,
    currentUser: { user: 'operator', role: 'operator' },
    state: {
      tenant: { directoryId: 'directory', name: 'Customer' },
      group: [],
      deploymentFlow: [],
      rollout,
    },
    $: (selector) => nodes[selector],
    esc: (value) => String(value ?? ''),
    modal(markup, options) {
      calls.push({ markup, options });
    },
    closeModal() {},
    crypto: { randomUUID: () => 'request' },
    URLSearchParams,
    AbortSignal,
    api: async (path, method, body) => {
      calls.push({ path, method, body });
      if (method === 'POST' && submitError) throw submitError;
      if (lookup && path.includes('/deployment-flows') && !path.includes('/preview/'))
        return lookup(path);
      return path.endsWith('/groups')
        ? { groups: [], sync: {} }
        : {
            name: 'Application',
            publisher: 'Publisher',
            architecture: 'x64',
            version: '1',
            revision: 'revision',
            branding: 'Customer',
            packageAction: 'build',
            ...preview,
          };
    },
    loadAssignmentFilters: async () => {},
    groupPickerMarkup: () => '',
    assignmentTimingFields: () => '',
    assignmentControlFields: () => '',
    readAssignmentControls: () => ({}),
    automationDescription: () => 'Manual updates',
    bindGroupPickers() {},
    directAssignmentEffect: () => 'Require installation on Pilot.',
    FormData: class {
      getAll(key) {
        return key === 'groupIds' ? ['pilot'] : [];
      }
    },
  };
  runInNewContext(source, context);
  return { context, form, elements, nodes, calls };
}

test('refreshing directory groups in the deployment form preserves selections made during the request', async () => {
  const f = fixture();
  f.context.consoleCount = (n, name) => n + ' ' + name;
  const selection = {};
  f.form.querySelectorAll = (selector) => selection[selector] || [];
  f.context.groupPickerMarkup = (key, _title, ids = []) => key + ':' + ids.join(',');
  await f.context.guidedDeploymentForm('recipe');
  let finish;
  f.context.api = (path, method) => {
    assert.equal(path, '/tenants/customer/groups/sync');
    assert.equal(method, 'POST');
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const button = f.nodes['#flow-sync-groups'];
  const pending = button.onclick();
  assert.equal(button.disabled, true);
  selection['[name="groupIds"]:checked'] = [{ value: 'pilot' }];
  selection['[name="excludeGroupIds"]:checked'] = [{ value: 'withhold' }];
  finish({ groups: [{ groupId: 'another', displayName: 'Another' }], sync: { complete: true } });
  await pending;
  assert.equal(f.nodes['#flow-included'].innerHTML, 'groupIds:pilot');
  assert.equal(f.nodes['#flow-excluded'].innerHTML, 'excludeGroupIds:withhold');
  assert.equal(button.disabled, false);
  assert.match(f.nodes['#flow-group-status'].textContent, /1 group available/);
  assert.equal(f.elements.purpose.value, 'required');
});

test('guided review exposes its current stage and Back restores focus without losing decisions', async () => {
  const f = fixture();
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['#flow-choices'].hidden, true);
  assert.equal(f.nodes['#flow-review'].hidden, false);
  assert.equal(f.nodes['#flow-step-review'].attributes['aria-current'], 'step');
  assert.equal(f.nodes['#flow-step-target'].attributes['aria-current'], undefined);
  assert.equal(f.nodes['#flow-review h3'].focused, true);
  f.nodes['#flow-back'].onclick();
  assert.equal(f.nodes['#flow-choices'].hidden, false);
  assert.equal(f.nodes['#flow-step-target'].attributes['aria-current'], 'step');
  assert.equal(f.nodes['#flow-step-review'].attributes['aria-current'], undefined);
  assert.equal(f.elements.purpose.focused, true);
  assert.equal(f.elements.purpose.value, 'required');
  assert.equal(f.elements.target.value, 'groups');
  assert.equal(f.elements.deadlineDays.value, '2');
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
});

test('rollout precheck blocks review immediately and links to the blocking rollout', async () => {
  const message = 'Finish or cancel the existing update-ring rollout before deploying directly.';
  const f = fixture({
    preview: { deploymentBlocker: message },
    rollout: [{ id: 'pilot-rollout', recipeId: 'recipe', status: 'active' }],
  });
  await f.context.guidedDeploymentForm('recipe');
  const blocked = f.calls.find((c) => c.markup?.includes('guided-blocked'));
  assert.ok(blocked, 'the blocked dialog is shown');
  const dialog = blocked.markup;
  assert.equal(
    f.calls.some((c) => c.markup?.includes('guided-deployment')),
    false,
    'the deployment choices are not rendered while blocked',
  );
  assert.doesNotMatch(dialog, /id="guided-form"|id="flow-submit"|id="flow-choices"/);
  assert.equal(dialog.split(message).length, 2, 'the blocker appears once');
  assert.match(dialog, /class="flow-blocker" role="alert"><strong>Deployment blocked<\/strong><p>/);
  assert.match(dialog, /href="#rings\?rollout=pilot-rollout"/);
  assert.match(dialog, /id="flow-blocker-recheck" class="footer-secondary">Check blocker again/);
  assert.equal(typeof f.nodes['#flow-blocker-recheck'].onclick, 'function');
  assert.equal(typeof blocked.options.onDismiss, 'function');
  assert.equal(f.nodes['#flow-review-facts'].innerHTML, undefined);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
});

test('Check blocker again refreshes once and reopens the deployment only while its dialog is still open', async () => {
  const f = fixture({
      preview: {
        deploymentBlocker:
          'Finish or cancel the existing update-ring rollout before deploying directly.',
      },
      rollout: [{ id: 'pilot-rollout', recipeId: 'recipe', status: 'active' }],
    }),
    previews = () => f.calls.filter((c) => c.path?.includes('/deployment-flows/preview/')).length;
  let refreshes = 0,
    release;
  f.context.perform = (run) => run();
  f.context.refresh = () => {
    refreshes++;
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  await f.context.guidedDeploymentForm('recipe');
  const recheck = f.nodes['#flow-blocker-recheck'],
    read = previews();
  let pending = recheck.onclick();
  assert.equal(recheck.disabled, true, 'no second check while one runs');
  assert.equal(previews(), read, 'nothing is read again before the refresh returns');
  release();
  await pending;
  assert.equal(refreshes, 1);
  assert.equal(recheck.disabled, false);
  assert.ok(previews() > read, 'the deployment is evaluated again');
  assert.equal(f.calls.filter((c) => c.markup?.includes('guided-blocked')).length, 2);
  for (const leave of [
    () => (f.nodes['#modal'].open = false),
    () => (f.context.tenantId = 'other-customer'),
  ]) {
    f.nodes['#modal'].open = true;
    f.context.tenantId = 'customer';
    const before = previews(),
      dialogs = f.calls.filter((c) => c.markup).length;
    pending = recheck.onclick();
    leave();
    release();
    await pending;
    assert.equal(previews(), before, 'a closed or foreign dialog is not reopened');
    assert.equal(f.calls.filter((c) => c.markup).length, dialogs);
    assert.equal(recheck.disabled, false);
  }
  assert.equal(refreshes, 3);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
});

test('future updates stay required and explain why review is disabled until chosen', async () => {
  const f = fixture();
  f.elements.future.value = '';
  await f.context.guidedDeploymentForm('recipe');
  assert.equal(f.nodes['#flow-submit'].disabled, true);
  assert.match(f.nodes['#flow-submit-reason'].textContent, /Choose a future update policy/);
  assert.equal(f.nodes['#flow-future-required'].hidden, false);
  assert.match(f.nodes['#flow-assignment-summary'].innerHTML, /Not chosen yet/);
  assert.match(
    f.calls.find((c) => c.markup?.includes('guided-deployment')).markup,
    /<select name="future">/,
  );
  f.elements.future.value = 'manual';
  f.form.listeners.change();
  assert.equal(f.nodes['#flow-submit'].disabled, false);
  assert.equal(f.nodes['#flow-future-required'].hidden, true);
});

test('choices show a summary rail and review separates effects from context', async () => {
  const f = fixture();
  await f.context.guidedDeploymentForm('recipe');
  const dialog = f.calls.find((c) => c.markup?.includes('guided-deployment'));
  assert.equal(dialog.options.wide, true);
  assert.match(dialog.markup, /This deployment/);
  assert.ok(dialog.markup.indexOf('name="future"') < dialog.markup.indexOf('id="flow-included"'));
  assert.ok(
    dialog.markup.indexOf('id="flow-error"') > dialog.markup.indexOf('class="dialog-footer"'),
  );
  assert.match(
    f.nodes['#flow-assignment-summary'].innerHTML,
    /Version|Future updates|Restart grace/,
  );
  await f.form.onsubmit({ preventDefault() {} });
  const review = new DOMParser().parseFromString(
    `<div>${f.nodes['#flow-review-facts'].innerHTML}</div>`,
    'text/html',
  );
  const effects = review.getElementById('flow-review-effects');
  const context = review.getElementById('flow-review-context');
  assert.match(
    effects?.textContent || '',
    /Targets.*Included groups.*Excluded groups.*Future assignment effects/s,
  );
  assert.doesNotMatch(effects?.textContent || '', /Customer/);
  assert.match(context?.textContent || '', /Customer.*Architecture.*Time zone.*Package.*Branding/s);
});

for (const status of [500, 503, undefined]) {
  test(`submit error ${status ?? 'network'} checks the original request and safely retries it`, async () => {
    const message = 'The deployment could not start.';
    const f = fixture({
      submitError: Object.assign(Error(message), { status }),
      lookup: (path) => {
        if (path.endsWith('/request')) throw Object.assign(Error('Missing'), { status: 404 });
        return [];
      },
    });
    await f.context.guidedDeploymentForm('recipe');
    await f.form.onsubmit({ preventDefault() {} });
    await f.form.onsubmit({ preventDefault() {} });
    const error = f.nodes['#flow-error'];
    assert.equal(error.hidden, false);
    assert.equal(error.focused, true);
    assert.doesNotMatch(error.textContent, /\.\./);
    assert.match(error.textContent, /Deployment outcome is unknown and may already be running/);
    assert.equal(f.nodes['#flow-submit'].textContent, 'Check deployment status');
    f.nodes['#flow-back'].onclick();
    assert.equal(f.nodes['#flow-choices'].hidden, true);
    await f.form.onsubmit({ preventDefault() {} });
    assert.equal(f.nodes['#flow-submit'].textContent, 'Retry deployment');
    assert.ok(f.calls.some((call) => call.path?.endsWith('/deployment-flows/request')));
    await f.form.onsubmit({ preventDefault() {} });
    const posts = f.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1].body, posts[0].body);
  });
}

for (const status of [400, 403, 409, 422]) {
  test(`HTTP ${status} returns to review with the submitted choices intact`, async () => {
    const f = fixture({ submitError: Object.assign(Error('Deployment refused.'), { status }) });
    await f.context.guidedDeploymentForm('recipe');
    await f.form.onsubmit({ preventDefault() {} });
    await f.form.onsubmit({ preventDefault() {} });
    assert.equal(f.nodes['#flow-error'].textContent, 'Deployment refused.');
    assert.equal(f.nodes['#flow-review'].hidden, false);
    assert.equal(f.nodes['#flow-back'].disabled, false);
    assert.equal(f.elements.future.value, 'inherit');
  });
}

test('a rollout appearing after the dialog opens gives a marked first refusal and leaves choices usable', async () => {
  const message = 'Finish or cancel the existing update-ring rollout before deploying directly.';
  const preview = { deploymentBlocker: null };
  const f = fixture({ preview });
  await f.context.guidedDeploymentForm('recipe');
  assert.equal(f.nodes['#flow-submit'].disabled, false);
  await f.form.onsubmit({ preventDefault() {} });
  const originalApi = f.context.api;
  f.context.api = async (path, method, body) => {
    if (method !== 'POST') return originalApi(path, method, body);
    f.calls.push({ path, method, body });
    throw Object.assign(Error(message), {
      status: 409,
      code: 'DEPLOYMENT_BLOCKED',
      details: { rolloutId: 'raced-rollout' },
    });
  };
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['#flow-error'].textContent, message);
  assert.equal(f.nodes['#flow-error'].hidden, false);
  assert.equal(f.nodes['#flow-error'].focused, true);
  assert.equal(f.nodes['#flow-submit'].disabled, false);
  assert.equal(f.nodes['#flow-submit'].hidden, true);
  assert.equal(f.nodes['#flow-recovery-action'].textContent, 'Open blocking rollout');
  assert.equal(f.nodes['#flow-back'].disabled, false);
  f.nodes['#flow-back'].onclick();
  assert.equal(f.nodes['#flow-choices'].hidden, false);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 1);
});

test('a repeated marked refusal remains definitive', async () => {
  const f = fixture({
    submitError: Object.assign(Error('Rollout blocks deployment.'), {
      status: 409,
      code: 'DEPLOYMENT_BLOCKED',
    }),
  });
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  await f.form.onsubmit({ preventDefault() {} });
  f.context.refresh = async () => {};
  await f.nodes['#flow-recovery-action'].onclick();
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['#flow-error'].textContent, 'Rollout blocks deployment.');
  assert.equal(f.nodes['#flow-back'].disabled, false);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 2);
});

for (const evidence of ['active', 'completed', 'expired']) {
  test(`a pending request is retired once its flow is ${evidence}`, async () => {
    const f = fixture({ submitError: new TypeError('Failed to fetch') });
    let now = Date.parse('2026-11-27T12:00:00Z');
    f.context.Date = class extends Date {
      static now() {
        return now;
      }
    };
    f.context.showDeploymentProgress = async () => {};
    await f.context.guidedDeploymentForm('recipe');
    await f.form.onsubmit({ preventDefault() {} });
    await f.form.onsubmit({ preventDefault() {} });
    if (evidence === 'expired') now += 2 * 60 * 60 * 1000;
    else f.context.state.deploymentFlow = [{ id: 'request', recipeId: 'recipe', status: evidence }];
    await f.context.guidedDeploymentForm('recipe');
    f.context.state.deploymentFlow = [];
    f.nodes['#flow-submit'].textContent = 'Review deployment';
    await f.context.guidedDeploymentForm('recipe');
    assert.equal(f.nodes['#flow-submit'].textContent, 'Review deployment');
  });
}

test('Back leaves a refreshed deployment blocker visible with its next action', async () => {
  const message = 'Finish the blocking rollout before starting.';
  const f = fixture({ preview: { coverage: {} } });
  const request = f.context.api;
  f.context.api = async (...args) => ({
    ...(await request(...args)),
    ...(args[0].includes('?purpose=')
      ? { deploymentBlocker: message, blockerDetails: { rolloutId: 'rollout' } }
      : {}),
  });
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  f.nodes['#flow-back'].onclick();
  assert.equal(f.nodes['#flow-submit-reason'].textContent, message);
  assert.equal(f.nodes['#flow-submit-reason'].hidden, false);
  assert.equal(f.nodes['#flow-recovery-action'].textContent, 'Open blocking rollout');
  assert.equal(f.nodes['#flow-recovery-action'].hidden, false);
});

test('a refused start uses fresh blocker details to open the exact operation', async () => {
  const message = 'This application already has a deployment in progress.';
  const f = fixture();
  const request = f.context.api;
  let refusal = false;
  f.context.api = (path, method, body) => {
    if (method === 'POST') {
      refusal = true;
      throw Object.assign(Error(message), { code: 'IN_PROGRESS', status: 409 });
    }
    if (refusal && path.includes('/preview/'))
      return { blockerDetails: { flowId: 'existing-deployment' } };
    return request(path, method, body);
  };
  let opened;
  f.context.perform = (run) => run();
  f.context.showDeploymentProgress = (id) => {
    opened = id;
  };
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['#flow-error'].textContent, message);
  assert.equal(f.nodes['#flow-recovery-action'].textContent, 'Open deployment progress');
  f.nodes['#flow-recovery-action'].onclick();
  assert.equal(opened, 'existing-deployment');
});

test('release changes refresh review and preserve the assignment before a new approval', async () => {
  const release = { version: '2', sourceIdentity: 'source-2' };
  const f = fixture({ preview: { release } });
  f.elements.future.value = 'manual';
  let posts = 0;
  const request = f.context.api;
  f.context.api = async (path, method, body) => {
    if (method === 'POST' && posts++ === 0) {
      f.calls.push({ path, method, body });
      release.version = '3';
      throw Object.assign(Error('A new release was found.'), {
        status: 409,
        code: 'RELEASE_CHANGED',
      });
    }
    return request(path, method, body);
  };
  f.context.showDeploymentProgress = async () => {};
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['#flow-error'].textContent, 'A new release was found.');
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Available version<\/dt><dd>3/);
  await f.form.onsubmit({ preventDefault() {} });
  const [first, second] = f.calls.filter((c) => c.method === 'POST');
  assert.equal(first.body.releaseVersion, '2');
  assert.equal(second.body.releaseVersion, '3');
  assert.deepEqual(second.body.assignment, first.body.assignment);
});

test('guided review defaults to Keep up to date and keeps another line until explicitly replaced', async () => {
  const f = fixture({
    preview: {
      defaultFuture: 'keep-up-to-date',
      coverage: {
        install: { currentSource: { version: '1' }, effect: 'replace-source' },
        update: { currentSource: { version: '2' }, effect: 'unchanged' },
      },
      currentTargets: [{ target: 'group', groupId: 'pilot', intent: 'available' }],
    },
  });
  f.context.groupPickerMarkup = (key, title, selected) => `${title}: ${selected || ''}`;
  f.context.showDeploymentProgress = async () => {};
  await f.context.guidedDeploymentForm('recipe');
  const dialog = f.calls.find((c) => c.markup?.includes('guided-deployment')).markup;
  assert.match(dialog, /value="inherit"\s+selected/);
  assert.match(dialog, /value="available" checked/);
  assert.match(dialog, /Included groups: pilot/);
  await f.form.onsubmit({ preventDefault() {} });
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Coverage after deployment/);
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Version 2/);
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.calls.find((c) => c.method === 'POST').body.replaceOtherLines, false);
});

test('an explicit replacement refreshes coverage before the reviewed request is sent', async () => {
  const f = fixture({
    preview: {
      coverage: {
        install: { currentSource: { version: '1' }, effect: 'replace-source' },
        update: { currentSource: { version: '2' }, effect: 'unchanged' },
      },
    },
  });
  const request = f.context.api;
  f.context.api = async (path, method, body) => {
    const result = await request(path, method, body);
    if (path.includes('replaceOtherLines=true'))
      result.coverage = {
        ...result.coverage,
        update: { currentSource: { version: '2' }, effect: 'remove-source' },
      };
    return result;
  };
  f.context.showDeploymentProgress = async () => {};
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  await f.form.listeners.change({ target: { name: 'replaceOtherLines', checked: true } });
  assert.ok(f.calls.some((call) => call.path?.includes('replaceOtherLines=true')));
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Removed from the update policy/);
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.calls.find((call) => call.method === 'POST').body.replaceOtherLines, true);
});

for (const message of ['Request failed', 'Request failed.', 'Request failed!', 'Request failed?']) {
  test(`unknown-outcome punctuation preserves ${JSON.stringify(message)}`, async () => {
    const f = fixture({ submitError: Error(message) });
    await f.context.guidedDeploymentForm('recipe');
    await f.form.onsubmit({ preventDefault() {} });
    await f.form.onsubmit({ preventDefault() {} });
    assert.equal(
      f.nodes['#flow-error'].textContent,
      `${message === 'Request failed' ? 'Request failed.' : message} Deployment outcome is unknown and may already be running. Check deployment status before starting another deployment.`,
    );
  });
}

test('a started deployment that replaces the form does not touch the removed controls', async () => {
  const f = fixture();
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  let shown = 0;
  f.context.showDeploymentProgress = async () => {
    shown++;
    f.form.isConnected = false;
    Object.defineProperty(f.nodes['#flow-targets'], 'hidden', {
      get: () => false,
      set() {
        throw new TypeError('the form was replaced by the progress view');
      },
    });
  };
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(shown, 1);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 1);
});

test('a start request timeout preserves the unknown outcome and the original request', async () => {
  const f = fixture({
    submitError: new DOMException('Request timed out.', 'TimeoutError'),
    lookup: () => ({ id: 'request' }),
  });
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  await f.form.onsubmit({ preventDefault() {} });
  assert.match(
    f.nodes['#flow-error'].textContent,
    /Request timed out\. Deployment outcome is unknown/,
  );
  assert.equal(f.nodes['#flow-submit'].textContent, 'Check deployment status');
  let checked;
  f.context.showDeploymentProgress = async (id) => {
    checked = id;
  };
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(checked, 'request');
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 1);
});

test('progress matches jobs to steps and uses the latest retry for timing and feedback', () => {
  const f = fixture();
  const at = (seconds) => new Date(Date.UTC(2026, 10, 26, 12, 0, seconds)).toISOString();
  const plan = { step: 'build', status: 'active', assignment: {}, jobId: 'build-retry' };
  const jobs = [
    { id: 'source', kind: 'discover', status: 'succeeded', startedAt: at(5), finishedAt: at(20) },
    { id: 'build-first', kind: 'build', status: 'failed', startedAt: at(21), finishedAt: at(30) },
    {
      id: 'build-retry',
      kind: 'build',
      status: 'running',
      startedAt: at(40),
      message: 'Checking detection rules.',
    },
  ];
  const steps = f.context.flowProgressSteps(plan, jobs);
  assert.deepEqual(
    Array.from(steps, ({ status }) => status),
    ['done', 'running', 'waiting', 'waiting'],
  );
  assert.equal(steps[1].job.id, 'build-retry');
  assert.deepEqual(
    Array.from(steps[1].earlier, ({ id }) => id),
    ['build-first'],
  );
  assert.equal(f.context.durationText(steps[0].job.startedAt, steps[0].job.finishedAt), '15 s');
  assert.equal(f.context.durationText(steps[1].job.startedAt, Date.parse(at(114))), '1 min 14 s');
  assert.match(f.context.flowProgressOutcome(plan, steps[1]), /Checking detection rules\./);
});

test('a deployment without a job names what the worker is busy with', () => {
  const f = fixture();
  const plan = { step: 'discover', status: 'active' };
  const [step] = f.context.flowProgressSteps(plan, []);
  assert.match(f.context.flowProgressOutcome(plan, step), /server to start this step/);
  assert.match(
    f.context.flowProgressOutcome({ ...plan, waitingFor: { application: 'Other' } }, step),
    /Waiting for the packaging worker, which is busy with Other\./,
  );
});

test('an upload-only completion shows future updates and omits assignment steps and promises', () => {
  const f = fixture();
  const plan = { step: 'publish', status: 'completed', purpose: 'upload', future: 'manual' };
  const steps = f.context.flowProgressSteps(plan, []);
  assert.deepEqual(
    Array.from(steps, ({ key }) => key),
    ['discover', 'build', 'publish'],
  );
  const outcome = f.context.flowProgressOutcome(plan, steps[2]);
  assert.match(outcome, /App uploaded and verified in Intune/);
  assert.match(outcome, /Future updates.*This version only/s);
  assert.doesNotMatch(outcome, /Assignments saved|Awaiting device|will be submitted/);
});

test('links to a job appear only where its dialog says more, and references move into Details', async () => {
  const at = (seconds) => new Date(Date.UTC(2026, 10, 26, 12, 0, seconds)).toISOString();
  const jobs = {
    source: { kind: 'discover', status: 'succeeded', startedAt: at(1), finishedAt: at(9) },
    first: { kind: 'build', status: 'failed', startedAt: at(10), finishedAt: at(20) },
    build: { kind: 'build', status: 'running', startedAt: at(30) },
  };
  /** Opens the dialog and returns what is visible in it. */
  const open = async (status, build = {}) => {
    const f = fixture(),
      elements = new Map();
    const node = (id) => {
      if (!elements.has(id))
        elements.set(id, {
          isConnected: true,
          open: true,
          dataset: {},
          classList: { toggle() {} },
          setAttribute() {},
          removeAttribute() {},
          addEventListener() {},
          querySelector: (selector) => node(id + ' ' + selector),
        });
      return elements.get(id);
    };
    const rows = ['discover', 'build', 'publish'].map((key) => node('row-' + key));
    Object.assign(node('#flow-progress-dialog'), {
      querySelectorAll: (selector) => (selector === '[data-flow-step]' ? rows : []),
      querySelector: node,
      contains: () => false,
    });
    Object.assign(f.context, {
      $: node,
      document: {},
      date: (value) => value,
      currentUser: { role: 'admin' },
      icon: () => '',
      refresh: async () => {},
      setTimeout() {},
      api: async (path) => {
        const id = path.split('/jobs/')[1];
        if (id) return { id, ...jobs[id], ...(id === 'build' ? build : {}) };
        return {
          id: 'flow',
          step: 'build',
          purpose: 'upload',
          status,
          jobId: 'build',
          jobs: Object.keys(jobs),
          tasks: Object.entries(jobs).map(([id, job]) => ({
            id,
            kind: job.kind,
            status: id === 'build' ? (build.status ?? job.status) : job.status,
          })),
        };
      },
    });
    await f.context.showDeploymentProgress('flow');
    return {
      links: rows.map(
        (_, i) =>
          !node(['row-discover', 'row-build', 'row-publish'][i] + ' [data-flow-job]').hidden,
      ),
      earlier: node('row-build .flow-earlier-jobs div').innerHTML,
      details: node('#flow-progress-details div').innerHTML,
      outcome: node('#flow-progress-outcome').innerHTML,
      announced: node('#flow-progress-status').textContent,
    };
  };
  const running = await open('active', {
    progress: { step: 'verify', steps: ['prepare', 'download', 'verify'], since: at(40) },
  });
  assert.deepEqual(running.links, [false, false, false]);
  assert.match(running.earlier, /data-flow-job="first"[^>]*>Attempt 1</);
  assert.match(running.outcome, /aria-label="Build package"/);
  assert.match(running.outcome, /Verifying the installer/);
  assert.equal(running.announced, 'Build package · Verifying the installer');
  assert.match(running.details, /Started 2026-11-26T12:00:01.000Z · Finished 2026-11-26T12:00:09/);
  assert.match(running.details, /data-flow-copy="source"/);
  assert.deepEqual((await open('attention', { status: 'failed' })).links, [false, true, false]);
  assert.deepEqual((await open('cancelled', { status: 'cancelled' })).links, [false, true, false]);
  assert.deepEqual((await open('completed', { status: 'succeeded' })).links, [false, false, false]);
});

for (const listOnly of [false, true]) {
  test(`open progress polls ${listOnly ? 'the legacy list after a 404' : 'only its flow'} until completion`, async () => {
    const f = fixture();
    const timers = [];
    const calls = [];
    let inventoryRefreshes = 0;
    const plan = { id: 'flow', step: 'discover', purpose: 'upload', status: 'active', jobs: [] };
    const elements = new Map();
    const node = (id) => {
      if (!elements.has(id))
        elements.set(id, {
          isConnected: true,
          open: true,
          classList: { toggle() {} },
          removeAttribute() {},
          querySelector: (selector) => (selector === 'div' ? node(id + ' div') : null),
        });
      return elements.get(id);
    };
    Object.assign(node('#flow-progress-dialog'), {
      querySelectorAll: () => [],
      querySelector: node,
      contains: () => false,
      addEventListener() {},
    });
    Object.assign(f.context, {
      $: node,
      document: {},
      currentUser: { role: 'admin' },
      icon: () => '',
      refresh: async () => {},
      refreshApplicationInventory: async () => {
        inventoryRefreshes++;
      },
      setTimeout: (callback, delay) => timers.push({ callback, delay }),
      api: async (path) => {
        calls.push(path);
        if (listOnly && path.endsWith('/flow'))
          throw Object.assign(Error('Not found'), { status: 404 });
        return listOnly ? [{ ...plan }] : { ...plan };
      },
    });
    await f.context.showDeploymentProgress('flow');
    const poll = timers.splice(
      timers.findIndex((timer) => timer.delay === 2500),
      1,
    )[0];
    assert.ok(poll);
    plan.status = 'completed';
    await poll.callback();
    assert.equal(timers.filter((timer) => timer.delay === 2500).length, 0);
    assert.equal(inventoryRefreshes, 1);
    assert.deepEqual(
      calls,
      listOnly
        ? [
            '/tenants/customer/deployment-flows/flow',
            '/tenants/customer/deployment-flows?limit=100',
            '/tenants/customer/deployment-flows?limit=100',
          ]
        : ['/tenants/customer/deployment-flows/flow', '/tenants/customer/deployment-flows/flow'],
    );
  });
}

async function companionFlow(
  companion,
  { check, purpose = 'available', mode, groupIds = [], excludeGroupIds = [], beforeReview } = {},
) {
  const f = fixture({
    preview: companion === undefined ? {} : { companion },
  });
  f.context.showDeploymentProgress = async () => {};
  f.elements.purpose.value = purpose;
  await f.context.guidedDeploymentForm('recipe');
  await new Promise((resolve) => setImmediate(resolve));
  const host = f.nodes['#flow-companion'];
  const selectedMode = { value: mode };
  const validation = {};
  host.querySelector = (selector) => {
    if (selector === '[name=companionTargetMode]:checked') return selectedMode;
    if (selector === '[data-companion-validation]') return validation;
    if (selector.startsWith('[data-companion-picker='))
      return {
        querySelectorAll: () =>
          (selector.includes('Exclude') ? excludeGroupIds : groupIds).map((id) => ({
            dataset: { companionRemove: id },
          })),
      };
    return null;
  };
  if (/name="companion"/.test(host.innerHTML))
    f.elements.companion = {
      ...f.elements.future,
      checked: check ?? /checked/.test(host.innerHTML),
    };
  if (beforeReview) await beforeReview(f, selectedMode, validation);
  await f.form.onsubmit({ preventDefault() {} });
  await f.form.onsubmit({ preventDefault() {} });
  return { f, host, body: f.calls.find((c) => c.method === 'POST')?.body };
}

test('Company Portal companion is offered and on by default when recommended and absent', async () => {
  const { f, host, body } = await companionFlow({
    recommended: true,
    present: false,
    targets: [{ target: 'allUsers', intent: 'required' }],
  });
  assert.match(host.innerHTML, /name="companion" checked/);
  assert.match(host.innerHTML, /Also keep Company Portal installs up to date/);
  assert.match(host.innerHTML, /updates only devices that already have the app/);
  assert.equal(host.innerHTML.match(/role="combobox"/g)?.length, 2);
  assert.doesNotMatch(host.innerHTML, /class="picker-options"/);
  assert.equal(host.hidden, false);
  assert.equal(body.companion, true);
  assert.deepEqual(JSON.parse(JSON.stringify(body.companionTargets)), { mode: 'available' });
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Update-only companion/);
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Group pilot/);
});

for (const [mode, label, groupIds] of [
  ['allDevices', 'All devices', []],
  ['allUsers', 'All users', []],
  ['groups', 'Group companion-pilot', ['companion-pilot']],
]) {
  test(`guided deployment reviews and submits the companion target ${mode}`, async () => {
    const { f, host, body } = await companionFlow(
      { recommended: true, present: false },
      { mode, groupIds },
    );
    assert.match(host.innerHTML, /Same targets as Available.*Recommended/);
    assert.match(host.innerHTML, /All devices.*All users.*Specific groups/);
    const read = f.calls.find((call) => call.path?.includes(`targetMode=${mode}`));
    assert.ok(read);
    if (groupIds.length) assert.match(read.path, /groupIds=companion-pilot/);
    assert.deepEqual(JSON.parse(JSON.stringify(body.companionTargets)), {
      mode,
      ...(groupIds.length ? { groupIds } : {}),
    });
    assert.match(f.nodes['#flow-review-facts'].innerHTML, new RegExp(label));
  });
}

test('Company Portal companion is sent as false when the operator clears it', async () => {
  const { body } = await companionFlow({ recommended: true, present: false }, { check: false });
  assert.equal(body.companion, false);
});

test('guided review describes and submits the explicit companion exclusions', async () => {
  const { f, body } = await companionFlow(
    { recommended: true, present: false },
    { mode: 'allUsers', excludeGroupIds: ['excluded-pilot'] },
  );
  const read = f.calls.find((call) => call.path?.includes('targetMode=allUsers'));
  assert.ok(read);
  assert.equal(
    new URLSearchParams(read.path.split('?')[1]).get('excludeGroupIds'),
    'excluded-pilot',
  );
  assert.deepEqual(JSON.parse(JSON.stringify(body.companionTargets)), {
    mode: 'allUsers',
    excludeGroupIds: ['excluded-pilot'],
  });
  assert.match(
    f.nodes['#flow-review-facts'].innerHTML,
    /<dt>Exclusions<\/dt><dd>Group excluded-pilot<\/dd>/,
  );
});

test('guided review drops included tokens and retains exclusions after switching to All users', async () => {
  const { f, body } = await companionFlow(
    { recommended: true, present: false },
    {
      mode: 'groups',
      groupIds: ['companion-pilot'],
      excludeGroupIds: ['excluded-pilot'],
      async beforeReview(f, selected) {
        await f.form.listeners.change({ target: { name: 'companionTargetMode' } });
        selected.value = 'allUsers';
        await f.form.listeners.change({ target: { name: 'companionTargetMode' } });
      },
    },
  );
  const read = f.calls.find((call) => call.path?.includes('targetMode=allUsers'));
  const query = new URLSearchParams(read.path.split('?')[1]);
  assert.equal(query.has('groupIds'), false);
  assert.equal(query.get('excludeGroupIds'), 'excluded-pilot');
  assert.deepEqual(JSON.parse(JSON.stringify(body.companionTargets)), {
    mode: 'allUsers',
    excludeGroupIds: ['excluded-pilot'],
  });
});

test('guided deployment announces missing companion groups beside the picker once', async () => {
  await companionFlow(
    { recommended: true, present: false },
    {
      mode: 'groups',
      async beforeReview(f, selected, validation) {
        await f.form.listeners.change({ target: { name: 'companionTargetMode' } });
        assert.equal(validation.textContent, 'Select 1 to 50 included groups.');
        assert.equal(validation.hidden, false);
        assert.equal(f.nodes['#flow-submit-reason'].hidden, true);
        assert.equal(f.nodes['#flow-submit'].disabled, true);
        assert.equal(
          f.nodes['#flow-submit'].attributes['aria-describedby'],
          'companion-validation',
        );
        selected.value = 'allUsers';
      },
    },
  );
});

test('Company Portal companion is off and hidden when not recommended or already present', async () => {
  for (const companion of [
    { recommended: false, present: false },
    { recommended: true, present: true },
  ]) {
    const { host, body } = await companionFlow(companion);
    assert.doesNotMatch(host.innerHTML, /name="companion"/);
    if (companion.present)
      assert.match(host.innerHTML, /existing companion’s target choice can’t be changed/);
    assert.equal(body.companion, false);
  }
});

test('Company Portal companion is hidden and not requested outside Available deployments', async () => {
  const { f, host, body } = await companionFlow(
    { recommended: true, present: false },
    { purpose: 'required' },
  );
  assert.equal(host.hidden, true);
  assert.equal(body.companion, false);
  assert.equal(
    f.calls.some((call) => call.path?.includes('purpose=available')),
    false,
  );
});

test('Available always sends an explicit companion; other purposes omit it without the field', async () => {
  const available = await companionFlow(undefined);
  assert.equal(available.body.companion, false);
  const required = await companionFlow(undefined, { purpose: 'required' });
  assert.equal('companion' in required.body, false);
});

// Mirror the browser: assigning the choice markup creates or removes the checkbox control.
function mountCompanionControl(f, tick) {
  const host = f.nodes['#flow-companion'];
  let html = '';
  Object.defineProperty(host, 'innerHTML', {
    get: () => html,
    set(value) {
      html = value;
      if (/name="companion"/.test(value))
        f.elements.companion = { ...f.elements.future, checked: tick ?? /checked/.test(value) };
      else delete f.elements.companion;
    },
  });
}

const companionPreview = (extra) => ({
  name: 'Application',
  publisher: 'Publisher',
  architecture: 'x64',
  version: '1',
  revision: 'revision',
  branding: 'Customer',
  packageAction: 'build',
  ...extra,
});

test('Review waits for a late companion answer and then shows exactly what is sent', async () => {
  const f = fixture({ preview: {} });
  f.context.showDeploymentProgress = async () => {};
  f.elements.purpose.value = 'available';
  const request = f.context.api;
  let answer;
  let late = true;
  const withCompanion = companionPreview({ companion: { recommended: true, present: false } });
  f.context.api = (path, method, body) => {
    if (!path.includes('purpose=available')) return request(path, method, body);
    if (!late) return Promise.resolve(withCompanion);
    late = false;
    return new Promise((resolve) => {
      answer = () => resolve(withCompanion);
    });
  };
  await f.context.guidedDeploymentForm('recipe');
  assert.equal(f.nodes['#flow-submit'].disabled, true);
  assert.match(f.nodes['#flow-submit-reason'].textContent, /Checking Company Portal/);
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['#flow-review-facts'].innerHTML, undefined);
  answer();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.nodes['#flow-submit'].disabled, false);
  f.elements.companion = { ...f.elements.future, checked: true };
  await f.form.onsubmit({ preventDefault() {} });
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Update-only companion/);
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.calls.find((call) => call.method === 'POST').body.companion, true);
});

for (const [label, status] of [
  ['a transient failure', 503],
  ['a 404', 404],
]) {
  test(`after ${label} reading the companion, Review stays usable and posts companion:false`, async () => {
    const f = fixture({ preview: {} });
    f.context.showDeploymentProgress = async () => {};
    f.elements.purpose.value = 'available';
    const request = f.context.api;
    f.context.api = async (path, method, body) => {
      if (path.includes('purpose=available')) throw Object.assign(Error('Down'), { status });
      return request(path, method, body);
    };
    await f.context.guidedDeploymentForm('recipe');
    await new Promise((resolve) => setImmediate(resolve));
    await f.form.onsubmit({ preventDefault() {} });
    const note = /could not be checked; you can add the update-only companion later/;
    if (status === 404) assert.doesNotMatch(f.nodes['#flow-review-facts'].innerHTML, note);
    else assert.match(f.nodes['#flow-review-facts'].innerHTML, note);
    await f.form.onsubmit({ preventDefault() {} });
    assert.equal(f.calls.find((call) => call.method === 'POST').body.companion, false);
  });
}

test('a stale tick never overrides the latest review: a companion that appeared meanwhile is not sent', async () => {
  const f = fixture({ preview: { companion: { recommended: true, present: false } } });
  f.context.showDeploymentProgress = async () => {};
  f.elements.purpose.value = 'available';
  const request = f.context.api;
  f.context.api = async (path, method, body) => {
    const result = await request(path, method, body);
    return path.includes('future=')
      ? { ...result, companion: { recommended: true, present: true } }
      : result;
  };
  mountCompanionControl(f);
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  assert.doesNotMatch(f.nodes['#flow-review-facts'].innerHTML, /Update-only companion/);
  assert.match(f.nodes['#flow-companion'].innerHTML, /already kept up to date/);
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.calls.find((call) => call.method === 'POST').body.companion, false);
});

test('a companion that becomes recommended during review is drawn in the review and sent as shown', async () => {
  const f = fixture({ preview: { companion: { recommended: false, present: false } } });
  f.context.showDeploymentProgress = async () => {};
  f.elements.purpose.value = 'available';
  const request = f.context.api;
  f.context.api = async (path, method, body) => {
    const result = await request(path, method, body);
    return path.includes('future=')
      ? { ...result, companion: { recommended: true, present: false } }
      : result;
  };
  mountCompanionControl(f);
  await f.context.guidedDeploymentForm('recipe');
  await f.form.onsubmit({ preventDefault() {} });
  // The review re-read made the companion offered; its checkbox is drawn (on by default).
  assert.match(f.nodes['#flow-companion'].innerHTML, /name="companion" checked/);
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Update-only companion/);
  await f.form.onsubmit({ preventDefault() {} });
  const body = f.calls.find((call) => call.method === 'POST').body;
  assert.equal(body.companion, true);
  assert.match(f.nodes['#flow-review-facts'].innerHTML, /Update-only companion/);
});
