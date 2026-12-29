import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const elements = (root) => Array.from(root.getElementsByTagName('*'));

// Use real XML nodes for relocation and identity; add only the browser DOM surface the wizard uses.
function dom(markup) {
  const document = new DOMParser().parseFromString(markup, 'text/xml');
  const matches = (node, selector) =>
    selector.split(',').some((part) => {
      const token = part.trim();
      if (token.startsWith('.'))
        return (node.getAttribute('class') || '').split(/\s+/).includes(token.slice(1));
      if (token.startsWith('#')) return node.getAttribute('id') === token.slice(1);
      const attribute = token.match(/^\[([^=\]]+)(?:=["']?([^\]"']+)["']?)?\]$/);
      return attribute
        ? node.hasAttribute(attribute[1]) &&
            (attribute[2] === undefined || node.getAttribute(attribute[1]) === attribute[2])
        : node.tagName.toLowerCase() === token;
    });
  const decorate = (node) => {
    if (node.nodeType !== 1 || node.matches) return node;
    node.tagName = node.tagName.toUpperCase();
    Object.defineProperties(node, {
      children: { get: () => Array.from(node.childNodes).filter((child) => child.nodeType === 1) },
      parentElement: { get: () => (node.parentNode?.nodeType === 1 ? node.parentNode : null) },
      id: { get: () => node.getAttribute('id'), set: (value) => node.setAttribute('id', value) },
      name: { get: () => node.getAttribute('name') },
      className: {
        get: () => node.getAttribute('class'),
        set: (value) => node.setAttribute('class', value),
      },
      innerHTML: {
        set: (value) => {
          node.replaceChildren();
          const parsed = new DOMParser().parseFromString('<root>' + value + '</root>', 'text/xml');
          for (const child of Array.from(parsed.documentElement.childNodes))
            node.append(decorate(document.importNode(child, true)));
          elements(node).forEach(decorate);
        },
      },
      elements: {
        get: () =>
          Object.fromEntries(
            elements(node)
              .filter((child) => child.hasAttribute('name'))
              .map((child) => [child.getAttribute('name'), child]),
          ),
      },
    });
    node.matches = (selector) =>
      selector === ':invalid' ? !node.checkValidity() : matches(node, selector);
    node.querySelectorAll = (selector) =>
      elements(node).filter((child) => matches(child, selector));
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
    node.closest = (selector) => {
      for (let current = node; current?.nodeType === 1; current = current.parentNode)
        if (matches(current, selector)) return current;
      return null;
    };
    node.append = (...children) => children.forEach((child) => node.appendChild(child));
    node.prepend = (...children) =>
      children.reverse().forEach((child) => node.insertBefore(child, node.firstChild));
    node.replaceChildren = (...children) => {
      while (node.firstChild) node.removeChild(node.firstChild);
      node.append(...children);
    };
    node.remove = () => node.parentNode?.removeChild(node);
    node.classList = { add: (name) => (node.className = (node.className || '') + ' ' + name) };
    node.addEventListener = (name, handler) => (node[name] = handler);
    node.value = node.getAttribute('value') || '';
    node.disabled = node.hasAttribute('disabled');
    node.checkValidity = () => !node.hasAttribute('required') || !!node.value;
    node.focus = () => (document.activeElement = node);
    node.reportValidity = () => true;
    return node;
  };
  elements(document).forEach(decorate);
  const create = document.createElement.bind(document);
  document.createElement = (tag) => decorate(create(tag));
  document.querySelector = (selector) =>
    elements(document).find((node) => matches(node, selector)) || null;
  return document;
}

function wizard() {
  const document = dom(`<dialog id="modal"><form id="application-form"><div id="recipe-fields">
    <section data-recipe-context=""><label>Context<select name="installContext" value="system"/></label></section>
    <label>Profile<input name="profileName" value="Default" required=""/></label>
    <div class="field-grid"><label>Name<input name="name" value="Example app" required=""/></label><label>Publisher<input name="publisher" value="Example" required=""/></label><label>Source<select name="source" value="evergreen"/></label><label>Evergreen<input name="evergreenName" value="Example"/></label><label>WinGet<input name="wingetId" value="Vendor.App"/></label><label>Certificate<input name="signerPattern" value="CN=Example" required=""/></label><label>Hosts<input name="allowedHosts" value="example.test" required=""/></label><label>Icon<select name="iconSource" value="url"/></label><label>Icon URL<input name="iconUrl" value="https://example.test/icon.png"/></label></div>
    <section data-installer-settings=""><label>Install<input name="installArgs" value="/quiet"/></label></section>
    <details><summary>Manual installer</summary><label>URL<input name="manualUrl" value="https://example.test/app.msi"/></label></details>
    <details><summary>GitHub source</summary><label>Repository<input name="githubRepository" value="Vendor/App"/></label></details>
    <section data-recipe-dependencies=""><label>Dependencies<input name="dependency" value="existing-app"/></label></section>
    </div><section id="recipe-preflight"/><div class="dialog-footer"><button>Save</button></div></form></dialog>`);
  const form = document.querySelector('#application-form');
  const context = vm.createContext({
    document,
    $: (selector) => document.querySelector(selector),
    AbortController,
    currentUser: { role: 'operator' },
    esc,
    closeModal() {},
    finishModal() {},
    bindGithubRecipeFields() {},
    updaterSummary: () => 'Saved policy',
    recipeDependencySummary: () => 'Existing prerequisite',
    FormData: class {
      constructor(value) {
        this.values = value.elements;
      }
      get(name) {
        return this.values[name]?.value ?? null;
      }
      has(name) {
        return !!this.values[name];
      }
    },
  });
  vm.runInContext(read('workspace-ui.js'), context);
  return { context, document, form };
}

test('configuration groups source verification with General and keeps original input values and listeners', () => {
  const f = wizard(),
    before = f.form.elements;
  before.signerPattern.onchange = () => 'existing listener';
  f.context.applicationWizard();
  assert.equal(before.signerPattern.closest('.wizard-panel').id, 'application-step-0');
  assert.equal(before.allowedHosts.closest('.wizard-panel').id, 'application-step-0');
  assert.equal(before.installArgs.closest('.wizard-panel').id, 'application-step-1');
  assert.equal(before.iconUrl.closest('.wizard-panel').id, 'application-step-2');
  assert.equal(before.dependency.closest('.wizard-panel').id, 'application-step-3');
  for (const [name, node] of Object.entries(before)) {
    assert.equal(f.form.elements[name], node, name);
    assert.ok(node.value, name);
  }
  assert.equal(before.signerPattern.onchange(), 'existing listener');
  assert.equal(f.document.querySelector('#recipe-preflight').parentNode, f.form);
  assert.equal(before.source.closest('fieldset'), before.signerPattern.closest('fieldset'));
  assert.notEqual(before.source.closest('fieldset'), before.name.closest('fieldset'));
});

test('Next validates source verification before leaving General and submission reveals invalid controls in closed details', () => {
  const f = wizard();
  f.form.elements.signerPattern.value = '';
  f.context.applicationWizard();
  const next = f.form
    .querySelector('.wizard-footer')
    .children.find((button) => button.textContent === 'Next');
  next.onclick();
  assert.equal(f.document.querySelector('#application-step-0').hidden, false);
  assert.equal(f.document.activeElement, f.form.elements.signerPattern);
  f.form.elements.signerPattern.value = 'CN=Example';
  const manual = f.form.elements.manualUrl;
  manual.setAttribute('required', '');
  manual.value = '';
  const event = { preventDefault() {}, stopImmediatePropagation() {} };
  f.form.submit(event);
  assert.equal(f.document.querySelector('#application-step-0').hidden, false);
  assert.equal(manual.closest('details').open, true);
  assert.equal(f.document.activeElement, manual);
});

test('Review opens Customization and focuses an invalid icon when an operator skips steps', () => {
  const f = wizard();
  f.context.applicationWizard({ build: true });
  const icon = f.form.elements.iconUrl;
  icon.checkValidity = () => false;
  const review = f.document.querySelector('#application-tab-4');
  review.onclick();
  assert.equal(f.document.querySelector('#application-step-2').hidden, false);
  assert.equal(f.document.activeElement, icon);
  f.document.querySelector('#application-tab-2').onkeydown({ key: 'End', preventDefault() {} });
  assert.equal(f.document.activeElement, icon);
  icon.checkValidity = () => true;
  review.onclick();
  assert.equal(f.document.querySelector('#application-step-4').hidden, false);
});

test('review uses display source names, shows next steps and offers save only or save and build', () => {
  const f = wizard();
  f.context.applicationWizard({ build: true });
  for (const [value, label] of Object.entries({
    evergreen: 'Evergreen',
    winget: 'WinGet',
    github: 'GitHub Releases',
    manual: 'Manual',
    custom: 'Custom',
  })) {
    f.form.elements.source.value = value;
    f.document.querySelector('#application-tab-4').onclick();
    const review = f.document.querySelector('#application-step-4');
    assert.match(review.textContent, new RegExp(label));
    assert.match(review.textContent, /What happens next/);
    assert.match(review.textContent, /Nothing reaches Intune until you deploy/);
    assert.equal(f.form.elements.source.value, value);
  }
  const buttons = f.form.querySelector('.wizard-footer').children;
  assert.ok(buttons.some((button) => button.textContent === 'Save only' && !button.hidden));
  assert.ok(buttons.some((button) => button.textContent === 'Save and build' && !button.hidden));
});

test('Edit keeps Save changes on every tab and offers a build only after a package input changes', () => {
  const f = wizard();
  f.context.applicationWizard({
    editing: true,
    build: true,
    buildInputs: () => f.form.elements.installArgs.value,
  });
  const footer = f.form.querySelector('.wizard-footer'),
    save = footer.children.find((button) => button.textContent === 'Save changes'),
    build = footer.children.find((button) => button.textContent === 'Save and build');
  assert.ok(save && build);
  for (let tab = 0; tab < 5; tab++) {
    f.document.querySelector('#application-tab-' + tab).onclick();
    assert.equal(save.hidden, false);
    assert.equal(build.hidden, true);
  }
  f.form.elements.installArgs.value = '/quiet /norestart';
  f.form.input();
  assert.equal(build.hidden, false);
  f.form.elements.installArgs.value = '/quiet';
  f.form.input();
  assert.equal(build.hidden, true);
  const submit = {
    preventDefault() {
      this.prevented = true;
    },
    stopImmediatePropagation() {},
  };
  f.document.querySelector('#application-tab-0').onclick();
  f.form.submit(submit);
  assert.equal(submit.prevented, undefined);
});

test('application route tabs are native navigation with one current destination and a named content region', () => {
  const context = vm.createContext({
    page: 'application/example%2Fapp/versions',
    tenantId: 'customer',
    currentUser: { role: 'viewer' },
    esc,
    state: {
      tenant: { directoryId: 'directory' },
      recipe: [
        {
          id: 'example/app',
          name: 'Example <app>',
          publisher: 'Vendor',
          architecture: 'x64',
          source: 'vendor',
        },
      ],
      publication: [],
      build: [],
    },
    icon: () => '<span/>',
    installationContextLabel: () => 'All users (SYSTEM)',
    empty: (title, copy) => `<div>${esc(title)} ${esc(copy)}</div>`,
  });
  vm.runInContext(
    consoleBadgeSource +
      '\n' +
      consoleFormatSource +
      read('app-library-ui.js') +
      read('application-page-ui.js'),
    context,
  );
  const document = dom('<root>' + context.applicationPage() + '</root>');
  assert.equal(
    document.querySelector('.application-head').querySelector('p').textContent,
    'Vendor · Default · x64 · All users (SYSTEM) · Vendor feed',
  );
  const nav = document.querySelector('.application-tabs');
  assert.equal(nav.tagName, 'NAV');
  assert.equal(nav.getAttribute('aria-label'), 'Application sections');
  const links = nav.children;
  assert.equal(links.length, 6);
  assert.equal(links.filter((link) => link.getAttribute('aria-current') === 'page').length, 1);
  assert.equal(links[1].getAttribute('href'), '#application/example%2Fapp/versions');
  assert.equal(links[1].getAttribute('aria-current'), 'page');
  assert.equal(document.querySelector('.application-tab').getAttribute('aria-label'), 'Versions');
  assert.equal(
    document.querySelector('[data-action]'),
    null,
    'Viewer receives no mutating application actions',
  );
});

test('review describes the saved upload policy for existing applications', () => {
  for (const [mode, paused, expected] of [
    ['check', false, /Nothing reaches Intune until you deploy/],
    ['build', false, /Nothing reaches Intune until you deploy/],
    [
      'current',
      false,
      /eligible for upload to Intune at the next source check.*assignments follow.*Keep existing assignments/i,
    ],
    ['current', true, /Keep existing assignments.*paused.*nothing is uploaded.*resumed/i],
  ]) {
    const f = wizard();
    f.context.state = {
      updatePolicies: { example: { mode, paused, label: 'Keep existing assignments' } },
    };
    vm.runInContext(
      consoleBadgeSource + '\n' + consoleFormatSource + read('application-page-ui.js'),
      f.context,
    );
    f.context.applicationWizard({ build: true, recipeId: 'example' });
    f.document.querySelector('#application-tab-4').onclick();
    const review = f.document.querySelector('#application-step-4');
    assert.match(review.textContent, expected);
  }
});

test('a failed inventory read waits for Check Intune and is scoped to the customer directory', async () => {
  const reads = [];
  const retry = {};
  const recipe = { id: 'example', name: 'Example' };
  const context = vm.createContext({
    page: 'application/example/versions',
    tenantId: 'customer',
    currentUser: { role: 'viewer' },
    esc,
    consoleNumber: String,
    state: {
      tenant: { directoryId: 'old-directory' },
      recipe: [recipe],
      publication: [],
      build: [],
    },
    api: async (path) => {
      reads.push(path);
      if (reads.length === 1) throw Error('Intune read failed');
      return {
        directoryId: context.state.tenant.directoryId,
        checkedAt: '2026-11-27T12:00:00Z',
        apps: [],
      };
    },
    $: (selector) => (selector === '#application-inventory-check' ? retry : null),
    consoleCanReplaceView: () => false,
    render() {
      context.renderCount = (context.renderCount || 0) + 1;
    },
    attentionData: { scope: 'customer', items: [] },
    bindAttentionActions() {},
    bindAppRowMenus() {},
    document: { querySelectorAll: () => [] },
    empty: (title) => title,
  });
  vm.runInContext(read('application-page-ui.js'), context);
  const versions = () =>
    context.applicationVersions(
      context.applicationPublications(recipe.id),
      context.applicationUnpublishedBuilds(recipe.id),
    );
  await assert.rejects(context.refreshApplicationInventory(), /Intune read failed/);
  context.bindApplicationPage();
  assert.equal(context.refreshApplicationInventory(), undefined);
  assert.equal(reads.length, 1);
  assert.match(versions(), /Check Intune/);
  context.state.tenant.directoryId = 'new-directory';
  assert.doesNotMatch(versions(), /Check Intune/);
  context.state.tenant.directoryId = 'old-directory';
  await retry.onclick();
  assert.equal(reads.length, 2);
  assert.doesNotMatch(versions(), /Check Intune/);
  assert.equal(context.renderCount, undefined);
  context.consoleCanReplaceView = () => true;
  context.flushApplicationInventoryView();
  context.flushApplicationInventoryView();
  assert.equal(context.renderCount, 1);
  const saved = context.state.inventory;
  context.api = async () => ({
    ...saved,
    complete: false,
    checkedAt: '2026-11-27T12:01:00Z',
    apps: [{ id: 'shown' }],
    unverified: [{ appId: 'denied' }],
  });
  await context.refreshApplicationInventory(true);
  assert.equal(context.state.inventory, saved);
  assert.equal(context.versionsInventory().apps[0].id, 'shown');
  context.state.tenant.directoryId = 'other';
  assert.equal(context.versionsInventory(), null);
});
