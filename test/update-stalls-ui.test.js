import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fixture, NOW } from './update-stalls-fixture.js';

test('Home shows the explanation directly with one open-application action', (t) => {
  const f = fixture(t),
    c = vm.createContext({
      Date: class extends Date {
        static now() {
          return NOW;
        }
      },
      page: 'overview',
      currentUser: { role: 'operator' },
      esc: (value) => String(value ?? ''),
    });
  vm.runInContext(readFileSync(new URL('../public/home-ui.js', import.meta.url), 'utf8'), c);
  c.items = f.stalls();
  const html = vm.runInContext('attentionWorklistMarkup(items, false)', c);
  assert.match(html, /version 2\.0 was found 3 days ago.*nothing in FLYTIMP explains why/);
  assert.doesNotMatch(html, /<details/);
  assert.equal((html.match(/Open application/g) || []).length, 1);
});

test('Applications list renders the same scoped explanation with one open action', () => {
  const c = vm.createContext({
    tenantId: 'a',
    attentionData: {
      scope: 'a',
      items: [
        {
          kind: 'update-stalled',
          recipeId: 'profile',
          detail:
            '<Application>: version 2.0 was found 3 days ago but has not been published, and nothing in FLYTIMP explains why.',
        },
      ],
    },
    esc: (value) => String(value).replaceAll('<', '&lt;'),
    applicationHref: (id) => '#application/' + id,
  });
  vm.runInContext(readFileSync(new URL('../public/app-library-ui.js', import.meta.url), 'utf8'), c);
  const html = vm.runInContext('applicationUpdateStallMarkup("profile")', c);
  assert.match(html, /&lt;Application>.*nothing in FLYTIMP explains why/);
  assert.equal((html.match(/Open application/g) || []).length, 1);
  assert.match(html, /href="#application\/profile"/);
  assert.equal(vm.runInContext('applicationUpdateStallMarkup("other")', c), '');
  vm.runInContext('attentionData.scope="b"', c);
  assert.equal(vm.runInContext('applicationUpdateStallMarkup("profile")', c), '');
});

test('Applications gives the full explanation the table width instead of a narrow version column', (t) => {
  const f = fixture(t),
    c = vm.createContext({
      tenantId: 'a',
      currentUser: { role: 'operator' },
      state: { tenant: f.tenant, recipe: [f.recipe], subscription: [f.sub], release: [] },
      attentionData: { scope: 'a', items: f.stalls() },
      consoleDetailReady: () => true,
      recipeReadinessCheck: () => undefined,
      readinessSummary: { recipes: [] },
      esc: (value) => String(value ?? ''),
      applicationHref: (id) => '#application/' + id,
      title: () => '',
      button: () => '',
      icon: () => '',
      applicationVersionState: () => ({ state: 'current', current: '1.0' }),
      policyFor: () => ({ mode: 'current', label: 'Keep up to date' }),
      applicationDeviceStatus: () => null,
      recipeBuildAction: () => '',
    });
  vm.runInContext(
    readFileSync(new URL('../public/table-columns-ui.js', import.meta.url), 'utf8'),
    c,
  );
  vm.runInContext(readFileSync(new URL('../public/app-library-ui.js', import.meta.url), 'utf8'), c);
  vm.runInContext(
    readFileSync(new URL('../public/inventory-list-ui.js', import.meta.url), 'utf8'),
    c,
  );
  const html = vm.runInContext('applicationLibrary()', c);
  assert.match(html, /<td colspan="6">.*version 2\.0 was found 3 days ago/);
});
