import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('source verification defaults on for WinGet and strict host approval remains an explicit choice', () => {
  const controls = {
    source: {
      value: 'winget',
      addEventListener(_event, fn) {
        this.change = fn;
      },
    },
    downloadPolicy: {
      value: 'source-verified',
      addEventListener(_event, fn) {
        this.change = fn;
      },
      closest: () => label,
    },
    allowedHosts: { required: true },
  };
  const label = { hidden: false },
    helper = { textContent: '' };
  const context = {
    form: { elements: { namedItem: (name) => controls[name] }, querySelector: () => helper },
  };
  runInNewContext(readFileSync('public/customization-ui.js', 'utf8'), context);
  assert.equal(typeof context.downloadPolicyFields, 'function');
  assert.match(context.downloadPolicyFields({ source: 'winget' }), /WinGet manifest and SHA-256/);
  context.bindDownloadPolicy(context.form);
  assert.equal(controls.allowedHosts.required, false);
  assert.match(helper.textContent, /public HTTPS redirects/);
  controls.downloadPolicy.value = 'approved-hosts';
  controls.downloadPolicy.change();
  assert.equal(controls.allowedHosts.required, true);
  controls.source.value = 'manual';
  controls.source.change();
  assert.equal(label.hidden, true);
  assert.equal(controls.allowedHosts.required, true);
});
