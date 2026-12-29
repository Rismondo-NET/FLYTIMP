import test from 'node:test';
import assert from 'node:assert/strict';
import { installedBrowser, startBrowser, closeAll } from './browser-fixture.js';
import { startReferenceConsole } from './console-reference-fixture.js';

const executable = installedBrowser();
test(
  'column drawer, ordered preferences and resizable headings in the console',
  {
    skip: !executable && !process.env.CI && 'No Chrome or Edge is installed.',
  },
  async (t) => {
    const site = await startReferenceConsole();
    let browser;
    t.after(() =>
      closeAll(
        () => browser?.close(),
        () => site.close(),
      ),
    );
    browser = await startBrowser(executable);
    const page = await (await browser.context()).page();
    const click = (selector) => page.run((s) => document.querySelector(s).click(), selector);
    const focused = () => page.run('document.activeElement.id');
    const close = async (selector) => {
      await page.run(() => {
        window.closedEditor = new Promise((resolve) =>
          document
            .querySelector('.column-editor')
            .addEventListener('close', () => resolve(true), { once: true }),
        );
      });
      if (selector) await click(selector);
      else await page.press('Escape');
      await page.run('closedEditor');
    };
    await page.size(1440, 900);
    await site.signIn(page);
    await site.open(page, 'catalog?workspace=north');
    await page.until('the columns control', () =>
      document.querySelector('#applications-columns-button'),
    );
    await page.run(() =>
      document.querySelector('#applications-columns-button').closest('[popover]')?.showPopover(),
    );
    await click('#applications-columns-button');
    await click('[data-field="assignments"] [data-edit="Add"]');
    assert.equal(await page.run('applicationHasOptionalColumns()'), false);
    await close('.column-footer .primary');
    await page.until(
      'optional facts and focus after repaint',
      () => !!state.applicationFacts && document.activeElement.id === 'applications-columns-button',
    );
    await page.run(() =>
      document.querySelector('#applications-columns-button').closest('[popover]')?.hidePopover(),
    );

    await page.run(() => {
      const columns = [
        { id: 'name', heading: 'Application', fixed: true },
        {
          id: 'version',
          heading: 'Version',
          default: true,
          minWidth: 100,
          maxWidth: 360,
          sort: () => 0,
        },
        { id: 'policy', heading: 'Update policy', default: true },
        { id: 'status', heading: 'Installation status across managed devices', default: true },
        { id: 'publisher', heading: 'Publisher' },
        { id: 'source', heading: 'Source <type>' },
        { id: 'checked', heading: 'Last checked' },
        { id: 'actions', heading: 'Actions', fixed: true },
      ];
      window.owner = 'one';
      window.sorts = 0;
      window.first = createColumnChooser('first', columns, () => owner);
      window.second = createColumnChooser('second', columns, () => owner);
      window.drawColumns = () => {
        document.querySelector('#main').innerHTML = [first, second]
          .map((chooser, i) => {
            const id = i ? 'second' : 'first';
            return (
              chooser.markup() +
              '<table><thead><tr>' +
              chooser
                .visible()
                .map((c) => consoleColumnHeading(c, '', 'data-sort-key', id))
                .join('') +
              '</tr></thead></table>'
            );
          })
          .join('');
        for (const table of document.querySelectorAll('#main table'))
          table.style.tableLayout = 'fixed';
        for (const sort of document.querySelectorAll('[data-sort-key]'))
          sort.onclick = () => sorts++;
        first.bind(drawColumns);
        second.bind(drawColumns);
      };
      drawColumns();
    });
    const trigger = '#first-columns-button',
      apply = '.column-footer .primary',
      reset = '[data-column-reset]';
    const point = (selector) =>
      page.run((s) => {
        const el = document.querySelector(s);
        el.scrollIntoView({ block: 'nearest' });
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
      }, selector);
    const mouse = (type, p) =>
      page.call('Input.dispatchMouseEvent', {
        type,
        ...p,
        button: 'left',
        buttons: type === 'mouseReleased' ? 0 : 1,
        clickCount: 1,
      });
    await click(trigger);
    for (const width of [1700, 1440, 390, 320]) {
      await page.size(width, 900);
      for (const theme of ['light', 'dark']) {
        await page.run((value) => (document.documentElement.dataset.theme = value), theme);
        const geometry = await page.run(() => {
          const d = document.querySelector('.column-editor');
          return [
            d.offsetWidth,
            d.scrollWidth <= d.clientWidth,
            [...d.querySelectorAll('button,input,.column-handle')].every(
              (b) => b.offsetHeight >= (innerWidth <= 700 ? 44 : 36),
            ),
            d.querySelector('.column-body').scrollWidth <=
              d.querySelector('.column-body').clientWidth,
          ];
        });
        assert.deepEqual(geometry, [Math.min(444, width), true, true, true], theme + ' ' + width);
      }
    }
    await page.size(390, 900);
    await mouse('mousePressed', await point('[data-field="version"] .column-handle'));
    const to = await point('[data-field="policy"]');
    await mouse('mouseMoved', to);
    assert.ok(await page.run('!!document.querySelector(".column-after")'));
    await mouse('mouseReleased', to);
    const order = () =>
      page.run(
        '[...document.querySelectorAll("[aria-label=Shown] [data-field]")].map(e=>e.dataset.field)',
      );
    assert.deepEqual(await order(), ['name', 'policy', 'version', 'status', 'actions']);
    await page.run(() =>
      document.querySelector('[data-field="version"] [data-edit="Move down"]').focus(),
    );
    await page.press('Enter');
    assert.equal(await page.run('document.activeElement.dataset.edit'), 'Move down');
    assert.match(
      await page.run('document.querySelector(".column-editor [role=status]").textContent'),
      /Version, position 4 of 5/,
    );
    await page.run('first.preserveMenu(drawColumns)');
    assert.deepEqual(await order(), ['name', 'policy', 'status', 'version', 'actions']);
    await close();
    assert.equal(await focused(), 'first-columns-button');
    assert.deepEqual(await page.run('first.read()'), await page.run('first.defaults'));
    await click(trigger);
    await click('[data-field="policy"] [data-edit="Remove"]');
    await page.run(() => {
      const input = document.querySelector('.column-editor input');
      input.value = 'source';
      input.dispatchEvent(new Event('input'));
    });
    assert.equal(await page.run('document.querySelectorAll(".column-field").length'), 1);
    await click('[data-field="source"] button');
    await close(apply);
    assert.equal(await focused(), 'first-columns-button');
    assert.deepEqual(await page.run('first.read()'), [
      'name',
      'version',
      'status',
      'source',
      'actions',
    ]);
    await page.size(1440, 900);
    const grip = '[data-resize-table="first"][data-resize-column="version"]';
    await page.run((s) => document.querySelector(s).focus(), grip);
    const measure = () =>
      page.run(async (s) => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const handle = document.querySelector(s);
        return { width: handle.closest('th').offsetWidth, announced: Number(handle.ariaValueNow) };
      }, grip);
    const wide = await measure();
    await page.size(860, 900);
    const narrow = await measure();
    assert.ok(narrow.width < wide.width);
    assert.equal(narrow.announced, narrow.width);
    await page.press('ArrowRight');
    assert.equal(await page.run('first.widths().version'), narrow.width + 16);
    await page.press('Enter');
    await page.size(1440, 900);
    assert.deepEqual(await measure(), wide);
    for (const [key, expected] of [
      ['Home', 100],
      ['ArrowRight', 116],
      ['ArrowLeft', 100],
      ['End', 360],
      ['Enter', undefined],
    ]) {
      await page.press(key);
      assert.equal(await page.run('first.widths().version'), expected);
    }
    const start = await point(grip),
      end = { ...start, x: start.x + 32 };
    const original = await page.run((s) => Number(document.querySelector(s).ariaValueNow), grip);
    await mouse('mousePressed', start);
    await mouse('mouseMoved', end);
    await mouse('mouseReleased', end);
    assert.equal(await page.run('first.widths().version'), original + 32);
    assert.deepEqual(await page.run('second.widths()'), {});
    assert.equal(await page.run('sorts'), 0);
    await click(trigger);
    await click(reset);
    await close('.column-footer button:nth-child(2)');
    assert.equal(await page.run('first.widths().version'), original + 32);
    await page.run('drawColumns()');
    assert.equal(
      await page.run((s) => Number(document.querySelector(s).ariaValueNow), grip),
      original + 32,
    );
    await page.run(
      (s) => document.querySelector(s).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
      grip,
    );
    assert.deepEqual(await page.run('first.widths()'), {});
    await page.run((s) => document.querySelector(s).focus(), grip);
    await page.press('Home');
    await click(trigger);
    await click(reset);
    await close(apply);
    assert.deepEqual(await page.run('first.widths()'), {});
    assert.deepEqual(await page.run('first.read()'), await page.run('first.defaults'));
    await click(trigger);
    await click('[data-field="policy"] [data-edit="Remove"]');
    await page.run("owner='two';drawColumns()");
    await page.until('old draft dismissed', () => !document.querySelector('.column-editor'));
    assert.deepEqual(await page.run('first.read()'), await page.run('first.defaults'));
    await page.run("currentUser.role='viewer';drawColumns()");
    await click(trigger);
    assert.equal(await page.run(() => !!document.querySelector('[data-field="actions"]')), false);
    await page.run("tenantId='south';drawColumns()");
    await page.until(
      'previous customer dismissed',
      () => !document.querySelector('.column-editor'),
    );
    assert.equal(await page.run((s) => document.querySelector(s).ariaExpanded, trigger), 'false');
    assert.deepEqual(page.errors, []);
  },
);
