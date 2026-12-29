import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (file) => readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');

/** A drawn row menu that no page has connected. */
function fixture({ role } = {}) {
  const element = (extra) => {
    const attributes = new Map();
    return {
      style: {},
      listeners: new Map(),
      setAttribute: (name, value) => attributes.set(name, value),
      getAttribute: (name) => attributes.get(name) ?? null,
      addEventListener(type, handler) {
        this.listeners.set(type, [...(this.listeners.get(type) || []), handler]);
      },
      focus() {},
      ...extra,
    };
  };
  const item = element({ matches: () => false });
  const menu = element({
    id: 'menu',
    shown: false,
    offsetWidth: 200,
    offsetHeight: 100,
    matches(selector) {
      if (selector === ':popover-open') return this.shown;
      assert.equal(selector, '.row-menu:not([role])');
      return !(role || this.getAttribute('role'));
    },
    querySelectorAll: () => [item],
    showPopover() {
      this.shown = true;
    },
    hidePopover() {
      this.shown = false;
    },
  });
  const trigger = element({
    getBoundingClientRect: () => ({ right: 1900, bottom: 550, top: 520 }),
  });
  trigger.setAttribute('popovertarget', 'menu');
  const c = vm.createContext({
    innerWidth: 2000,
    innerHeight: 1000,
    document: { getElementById: (id) => (id === 'menu' ? menu : null) },
  });
  vm.runInContext(read('ux-finish.js'), c);
  const send = (type) => c.connectRowMenu({ type, target: { closest: () => trigger } });
  return { c, item, menu, trigger, send };
}

test('a row menu that its page never connected opens at its button', () => {
  const f = fixture();
  f.send('focusin');
  f.send('click');
  assert.equal(f.trigger.listeners.get('click').length, 1, 'connected once');
  assert.equal(f.item.getAttribute('role'), 'menuitem');
  f.trigger.listeners.get('click')[0]({ preventDefault() {} });
  assert.equal(f.menu.shown, true);
  assert.equal(f.menu.style.left, '1700px');
  assert.equal(f.menu.style.top, '556px');
});

test('a menu with its own handlers and any other element are left alone', () => {
  const own = fixture({ role: 'menu' });
  own.send('click');
  assert.equal(own.trigger.listeners.size, 0);
  const f = fixture();
  f.c.connectRowMenu({ target: { closest: () => null } });
  f.c.connectRowMenu({ target: {} });
  assert.equal(f.trigger.listeners.size, 0);
});

test('the console connects row menus before the browser opens them, on every page', () => {
  assert.match(
    read('app.js'),
    /\['focusin', 'click', 'keydown'\]\)\s*document\.addEventListener\?\.\(type, \(event\) => connectRowMenu\(event\), \{ capture: true \}\)/,
  );
});
