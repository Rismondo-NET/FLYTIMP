import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { browserDeclarations } from './browser-source.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/status-chips.css', import.meta.url), 'utf8');

test('badge tones use normalized classes and lowercase labels are readable', () => {
  const badge = runInNewContext(browserDeclarations(app, ['esc', 'badge']) + '\nbadge');
  for (const [value, label, status] of [
    ['Ready', 'Ready', 'ready'],
    ['assigned', 'Assigned', 'assigned'],
    ['PAUSED', 'PAUSED', 'paused'],
    ['connected', 'Connected', 'connected'],
    ['passed', 'Passed', 'passed'],
    ['Valid', 'Valid', 'valid'],
    ['NotSigned', 'NotSigned', 'notsigned'],
    ['uninstallFailed', 'uninstallFailed', 'uninstallfailed'],
    ['not-tested', 'Not tested', 'not-tested'],
  ]) {
    assert.equal(badge(value), '<span class="badge ' + status + '">' + label + '</span>');
    assert.ok(css.includes('.badge.' + status), 'missing tone for ' + status);
  }
  assert.equal(badge('<img>').includes('<img>'), false);
});

test('badge preserves lowercase identifiers that contain digits', () => {
  const badge = runInNewContext(browserDeclarations(app, ['esc', 'badge']) + '\nbadge');
  for (const value of ['x64', 'arm64', 'x86_64'])
    assert.equal(badge(value), '<span class="badge ' + value + '">' + value + '</span>');
});
