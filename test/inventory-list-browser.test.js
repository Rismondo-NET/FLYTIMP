import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watch, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from './temp.js';
import { startBrowser, installedBrowser } from './browser-fixture.js';
import { startReferenceConsole } from './console-reference-fixture.js';

const executable = installedBrowser();
test(
  'Applications loads complete filtered results in place and scopes list state',
  { skip: !executable && !process.env.CI && 'No Chrome or Edge is installed.' },
  async (t) => {
    const site = await startReferenceConsole();
    t.after(() => site.close());
    const browser = await startBrowser(executable);
    t.after(() => browser.close());
    // The lists below exist only in the browser. The console's regular poll would replace
    // them with the server's as soon as the test takes longer than its interval.
    const withoutPoll = (target) =>
      target.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `const every = window.setInterval;
          window.setInterval = (work, ...rest) => work.name === 'pollConsole' ? 0 : every(work, ...rest);`,
      });
    const page = await (await browser.context()).page();
    await withoutPoll(page);
    const click = (selector) => page.run((s) => document.querySelector(s).click(), selector);
    const count = () => page.run(() => document.querySelectorAll('[data-application-row]').length);
    await page.size(1440, 900);
    await site.signIn(page);
    await site.open(page, 'catalog?workspace=north');
    await page.until(
      'the library',
      () => document.querySelector('.library-identity') && consoleDetailReady('readiness'),
    );
    const point = await page.run(() => {
      const rect = document.querySelector('.library-identity').getBoundingClientRect();
      return { x: rect.left + 10, y: rect.top + rect.height / 2 };
    });
    for (const type of ['mousePressed', 'mouseReleased'])
      await page.call('Input.dispatchMouseEvent', {
        ...point,
        type,
        button: 'left',
        clickCount: 1,
      });
    await page.until('name opens overview', () =>
      document.querySelector('.application-drawer:modal'),
    );
    for (const width of [1700, 390, 320]) {
      await page.size(width, 844);
      const geometry = async (theme) => {
        await page.system(theme);
        return page.run(async () => {
          await new Promise(requestAnimationFrame);
          const drawer = document.querySelector('.application-drawer'),
            body = drawer.querySelector('.inventory-drawer-body');
          return [
            drawer.offsetWidth,
            drawer.scrollWidth - drawer.clientWidth,
            body.scrollWidth - body.clientWidth,
            body.clientHeight,
            drawer.querySelector('footer').getBoundingClientRect().bottom,
          ];
        });
      };
      const light = await geometry('light');
      assert.deepEqual(light.slice(0, 3), [Math.min(width, 560), 0, 0]);
      assert.equal(light[4], 844);
      assert.deepEqual(await geometry('dark'), light);
    }
    await page.run(() => {
      const button = document.querySelector('.application-drawer [data-action=update-policy]');
      button.focus();
      button.click();
    });
    await page.until('policy above drawer', () =>
      document.querySelector('#modal:modal')?.contains(document.activeElement),
    );
    await click('#close-modal');
    await page.until('policy returns focus', () =>
      document.activeElement.matches('.application-drawer [data-action=update-policy]'),
    );
    await click('.application-drawer [data-app-row-menu]');
    assert.deepEqual(
      await page.run(() => {
        const d = document.querySelector('.application-drawer'),
          body = d.querySelector('.inventory-drawer-body');
        body.scrollTop = 100;
        const id = d.querySelector('[data-id]').dataset.id;
        const action = document.activeElement.dataset.action;
        state.recipe.find((r) => r.id === id).name = 'Renamed';
        render();
        return [
          d.querySelector('h1').textContent,
          body.scrollTop,
          !!d.querySelector(':popover-open'),
          action === document.activeElement.dataset.action,
        ];
      }),
      ['Renamed', 100, true, true],
    );
    await page.press('Escape');
    await page.run(() => {
      const id = document.querySelector('.application-drawer [data-id]').dataset.id;
      state.recipe = state.recipe.filter((r) => r.id !== id);
      render();
    });
    await page.until('removed application', () => !document.querySelector('.application-drawer'));
    assert.deepEqual(
      await page.run(() => [
        document.activeElement.id,
        document.querySelector('#toast').textContent,
      ]),
      ['application-results', 'This application is no longer available.'],
    );
    await page.size(1440, 900);
    await page.run(() => {
      const seed = state.recipe[0];
      state.recipe = Array.from({ length: 123 }, (_, i) => ({
        ...seed,
        id: i === 0 ? seed.id : 'sample-' + i,
        name: 'Sample ' + i,
        source: i % 2 ? 'custom' : 'manual',
      }));
      applicationView().pageSize = 'all';
      render();
    });
    assert.equal(await count(), 50);
    await page.size(1700, 900);
    const nameGrip = '[data-resize-table=applications][data-resize-column=name]';
    await page.until(
      'wide first column',
      (s) => document.querySelector(s).closest('th').offsetWidth > 560,
      nameGrip,
    );
    const measureName = () =>
      page.run((s) => {
        const grip = document.querySelector(s);
        return [
          grip.closest('th').offsetWidth,
          Number(grip.ariaValueNow),
          Number(grip.ariaValueMax),
        ];
      }, nameGrip);
    const [wide, announced, maximum] = await measureName();
    assert.equal(announced, wide);
    assert.ok(maximum >= wide);
    await page.run((s) => document.querySelector(s).focus(), nameGrip);
    await page.press('ArrowRight');
    const [grown] = await measureName();
    assert.ok(grown >= wide);
    await page.press('Enter');
    // After shrinking Application, Version absorbs the spare width.
    const resize = '[data-resize-table=applications][data-resize-column=version]';
    await page.press('Home');
    const versionWidth = () =>
      page.run((s) => document.querySelector(s).closest('th').offsetWidth, resize);
    const flexible = await versionWidth();
    assert.ok(flexible > 560);
    await page.run((s) => document.querySelector(s).focus(), resize);
    await page.press('ArrowLeft');
    assert.equal(await versionWidth(), flexible - 16);
    await page.press('Enter');
    await page.press('End');
    assert.ok((await versionWidth()) >= flexible);
    await page.press('Enter');
    const dragVersion = async (delta) => {
      const { x, y } = await page.run((s) => {
        const rect = document.querySelector(s).getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      }, resize);
      for (const type of ['mousePressed', 'mouseMoved', 'mouseReleased'])
        await page.call('Input.dispatchMouseEvent', {
          type,
          x: type === 'mousePressed' ? x : x + delta,
          y,
          button: 'left',
          buttons: type === 'mouseReleased' ? 0 : 1,
          clickCount: 1,
        });
    };
    await dragVersion(16);
    assert.equal(await versionWidth(), flexible + 16);
    await dragVersion(-16);
    assert.equal(await versionWidth(), flexible);
    for (const selector of [resize, nameGrip]) {
      await page.run((s) => document.querySelector(s).focus(), selector);
      await page.press('Enter');
    }
    await page.size(1440, 900);
    await page.until(
      'reset first column',
      (s) => document.querySelector(s).closest('th').offsetWidth < 560,
      nameGrip,
    );
    await page.until(
      'resizable heading',
      (s) => document.querySelector(s)?.offsetWidth > 0,
      resize,
    );
    const original = await page.run((s) => {
      const grip = document.querySelector(s);
      grip.focus();
      return grip.closest('th').offsetWidth;
    }, resize);
    await page.press('ArrowRight');
    assert.equal(
      await page.run((s) => document.querySelector(s).closest('th').offsetWidth, resize),
      original + 16,
    );
    await page.press('Enter');
    assert.equal(
      await page.run((s) => document.querySelector(s).closest('th').offsetWidth, resize),
      original,
    );
    for (const height of [48, 64, 56]) {
      assert.equal(
        await page.run((h) => {
          const select = document.querySelector('#inventory-density');
          select.value = h;
          select.dispatchEvent(new Event('change'));
          return document.querySelector('[data-application-row]').offsetHeight;
        }, height),
        height,
      );
    }
    await click('[data-library-sort=name]');
    assert.equal(
      await page.run(() => document.querySelector('.library-identity strong').textContent),
      'Sample 122',
    );
    assert.equal(
      await page.run(() => document.querySelector('#bulk-all').ariaLabel),
      'Select all 123 applications',
    );
    await click('#bulk-all');
    await page.run(() => {
      window.firstRow = document.querySelector('[data-application-row]');
      document.querySelector('#bulk-all').focus();
    });
    await page.run(() => {
      const link = document.querySelectorAll('.library-identity')[12];
      link.focus();
      scrollBy(0, link.getBoundingClientRect().top - 190);
    });
    for (let i = 0; i < 9; i++) {
      await page.press('Tab', 8);
      assert.ok(
        await page.run(
          () =>
            document.activeElement.getBoundingClientRect().top >=
            document.querySelector('.library-table thead').getBoundingClientRect().bottom,
        ),
      );
    }
    await page.run(() => document.querySelector('#bulk-all').focus());
    for (const n of [100, 123]) {
      await page.run(() => scrollTo(0, document.documentElement.scrollHeight));
      await page.until(
        'next batch',
        (n) => document.querySelectorAll('[data-application-row]').length === n,
        n,
      );
    }
    assert.deepEqual(
      await page.run(() => [
        window.firstRow === document.querySelector('[data-application-row]'),
        document.activeElement.id,
        new Set([...document.querySelectorAll('.library-identity')].map((a) => a.href)).size,
        document.querySelectorAll('.row-select:checked').length,
        document.querySelector('.inventory-count span').textContent,
      ]),
      [true, 'bulk-all', 123, 123, '123 of 123 applications · End of list'],
    );
    await page.run(() => scrollTo(0, document.documentElement.scrollHeight));
    const top = await page.run(() => {
      const link = [...document.querySelectorAll('.library-identity')].at(-1);
      const top = link.getBoundingClientRect().top;
      link.closest('tr').querySelector('.table-column-policy').click();
      return top;
    });
    const closed = () =>
      page.until('drawer history restored', () => !document.querySelector('.application-drawer'));
    const open = () =>
      page.until('drawer focused', () =>
        document.querySelector('.application-drawer:modal')?.contains(document.activeElement),
      );
    await open();
    assert.equal(await page.run(() => location.hash), '#catalog');
    await page.press('Escape');
    await closed();
    const checkList = async () =>
      assert.deepEqual(
        await page.run(() => {
          const links = document.querySelectorAll('.library-identity');
          return [
            links.length,
            document.querySelectorAll('.row-select:checked').length,
            document.activeElement === links[122],
            links[122].getBoundingClientRect().top,
          ];
        }),
        [123, 123, true, top],
      );
    await checkList();
    assert.ok(
      await page.run(() => {
        const link = document.activeElement;
        const event = new MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true });
        let native;
        document.addEventListener(
          'click',
          (e) => {
            native = !e.defaultPrevented;
            e.preventDefault();
          },
          { once: true },
        );
        link.dispatchEvent(event);
        return native && !document.querySelector('.application-drawer');
      }),
    );
    // Opening and closing leaves the browser history alone.
    const steps = await page.run(() => history.length);
    await page.press('Enter');
    await open();
    const mouse = (type, x, clickCount = 1) =>
      page.call('Input.dispatchMouseEvent', { type, x, y: 450, button: 'left', clickCount });
    const drawerOpen = () => page.run(() => !!document.querySelector('.application-drawer:modal'));
    // The second click of a double click, and a selection dragged out, keep it open.
    await mouse('mousePressed', 400, 2);
    await mouse('mouseReleased', 400, 2);
    assert.equal(await drawerOpen(), true);
    await mouse('mousePressed', 1200);
    await mouse('mouseMoved', 400);
    await mouse('mouseReleased', 400);
    assert.equal(await drawerOpen(), true);
    await mouse('mousePressed', 400);
    await mouse('mouseReleased', 400);
    await closed();
    await checkList();
    assert.equal(await page.run(() => history.length), steps);
    // A new selection opens nothing. It stays when a link is pressed, and must not block it.
    const [text, name] = await page.run(() => {
      const row = [...document.querySelectorAll('[data-application-row]')].at(-1),
        walker = document.createTreeWalker(row.querySelector('.table-column-version'), 4),
        range = document.createRange();
      while (walker.nextNode() && !walker.currentNode.data.trim());
      range.selectNodeContents(walker.currentNode);
      return [range, row.querySelector('.library-identity strong')].map((target) => {
        const { left, right, top, height } = target.getBoundingClientRect();
        return { left: left + 1, right: right - 1, y: top + height / 2 };
      });
    });
    const at = (type, x, y) =>
      page.call('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        button: 'left',
        buttons: type === 'mouseReleased' ? 0 : 1,
        clickCount: 1,
      });
    await at('mousePressed', text.left, text.y);
    await at('mouseMoved', (text.left + text.right) / 2, text.y);
    await at('mouseMoved', text.right, text.y);
    await at('mouseReleased', text.right, text.y);
    assert.equal(await page.run(() => getSelection().type), 'Range');
    assert.equal(await drawerOpen(), false);
    await at('mousePressed', name.left + 2, name.y);
    await at('mouseReleased', name.left + 2, name.y);
    await open();
    await page.run(() => getSelection().removeAllRanges());
    await page.press('Escape');
    await closed();
    await checkList();
    // Another opening replaces the first; an action that changes the address closes it.
    assert.equal(
      await page.run(() => {
        const links = document.querySelectorAll('.library-identity');
        links[0].click();
        links[122].click();
        return document.querySelectorAll('.application-drawer').length;
      }),
      1,
    );
    await open();
    await page.run(() => {
      location.hash = document.querySelector('.application-open').getAttribute('href');
    });
    await page.until('page by action', () => !document.querySelector('.library-table'));
    assert.equal(await page.run(() => !!document.querySelector('.application-drawer')), false);
    await page.run(() => history.back());
    await page.until(
      'list after action',
      (top) =>
        Math.abs(
          ([...document.querySelectorAll('.library-identity')].at(-1)?.getBoundingClientRect()
            .top ?? -1) - top,
        ) < 2,
      top,
    );
    await checkList();
    await page.press('Enter');
    await open();
    await click('.application-drawer [aria-label="Close"]');
    await closed();
    await checkList();
    await page.press('Enter');
    await open();
    await click('.application-open');
    await page.until(
      'application detail',
      () => location.hash.startsWith('#application/') && !document.querySelector('.library-table'),
    );
    await page.run(() => history.back());
    await page.until(
      'return to last row',
      (top) =>
        Math.abs(
          ([...document.querySelectorAll('.library-identity')].at(-1)?.getBoundingClientRect()
            .top ?? -1) - top,
        ) < 2,
      top,
    );
    assert.equal(await count(), 123);
    // A new order starts at its first row, under the headings, with one batch.
    const startOfList = () =>
      page.run(async () => {
        for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
        const head = document.querySelector('.library-table thead').getBoundingClientRect(),
          first = document.querySelector('[data-application-row]').getBoundingClientRect();
        return [applicationList.loaded, Math.abs(first.top - head.bottom) < 2, scrollY > 0];
      });
    const loadAll = async () => {
      for (const n of [100, 123]) {
        await page.run(() => scrollTo(0, document.documentElement.scrollHeight));
        await page.until('more rows', (n) => applicationList.loaded >= n, n);
      }
    };
    for (const change of [
      () => click('[data-library-sort=name]'),
      () =>
        page.run(() => {
          const select = document.querySelector('#library-sort');
          select.value = 'name-desc';
          select.dispatchEvent(new Event('change'));
        }),
      () =>
        page.run(() => {
          const search = document.querySelector('#library-search');
          search.value = 'Sample';
          search.dispatchEvent(new Event('input'));
        }),
    ]) {
      await loadAll();
      await change();
      assert.deepEqual(await startOfList(), [50, true, true]);
    }
    await click('#library-clear');
    await page.run(() => scrollTo(0, 0));
    await click('#bulk-clear');
    await click('#inventory-filter-button');
    assert.equal(await page.run(() => document.activeElement.value), 'evergreen');
    await page.press('Escape');
    assert.equal(await page.run(() => document.activeElement.id), 'inventory-filter-button');
    await click('#inventory-filter-button');
    await click('[data-filter=source][value=manual]');
    assert.equal(await count(), 50);
    assert.equal(
      await page.run(() => document.querySelector('[data-category=all] span').textContent),
      '62',
    );
    await click('[aria-label="Remove Source · Manual filter"]');
    assert.equal(
      await page.run(() => document.querySelector('[data-category=all] span').textContent),
      '123',
    );
    await page.run(() => {
      const recipeId = 'sample-122';
      state.release.push({ recipeId, version: '2.0' });
      state.publication.push({ recipeId, version: '1.0' });
      state.lineStatuses = { [recipeId]: [{ assignedVersion: '1.0', state: 'behind' }] };
      render();
    });
    await click('#bulk-all');
    for (const width of [1440, 390, 320])
      for (const theme of ['light', 'dark']) {
        await page.system(theme);
        await page.size(width, 900);
        await page.until(
          'responsive list',
          (n) => innerWidth === n && !!document.querySelector('.inventory-field') === n < 700,
          width,
        );
        assert.ok(
          await page.run(() => {
            const label = document.querySelector('.column-trigger span');
            return (
              label.offsetWidth > 0 &&
              label.scrollWidth <= label.clientWidth &&
              label.textContent.includes('/')
            );
          }),
        );
        if (theme === 'light') {
          const contrast = await page.run(() => {
            const rgb = (color) => {
              const values = color.match(/[\d.]+/g).map(Number);
              return color.startsWith('color(srgb')
                ? values.map((value, i) => (i < 3 ? value * 255 : value))
                : values;
            };
            const luminance = (channels) =>
              channels.slice(0, 3).reduce((sum, c, i) => {
                const value = c / 255;
                return (
                  sum +
                  [0.2126, 0.7152, 0.0722][i] *
                    (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
                );
              }, 0);
            const body = rgb(getComputedStyle(document.body).backgroundColor);
            const tint = rgb(
              getComputedStyle(document.querySelector('.inventory-categories')).backgroundColor,
            );
            const alpha = tint[3] ?? 1;
            const background = luminance(body.map((c, i) => c * (1 - alpha) + tint[i] * alpha));
            const button = document.querySelector('[data-category=paused]');
            return [button, button.querySelector('span')].map(
              (el) => (background + 0.05) / (luminance(rgb(getComputedStyle(el).color)) + 0.05),
            );
          });
          assert.ok(
            contrast.every((value) => value >= 4.5),
            String(contrast),
          );
        }
        const colors = await page.run(() => {
          const row = document.querySelector('[data-application-row]');
          const update = row.querySelector('.library-version + small.warning');
          const delivery = row.querySelector('[aria-label="Delivery: Assigned · behind"] > span');
          const probe = document.createElement('span');
          probe.style.color = 'var(--orange)';
          row.append(probe);
          const amber = getComputedStyle(probe).color;
          probe.remove();
          return [amber, getComputedStyle(update).color, getComputedStyle(delivery).color];
        });
        assert.deepEqual(colors.slice(1), [colors[0], colors[0]], theme + ' at ' + width);
        await page.run(() => scrollTo(0, 1200));
        await page.until('sticky selection and headings', () => {
          const bar = document.querySelector('#application-selection').getBoundingClientRect();
          const head = document.querySelector('.library-table thead').getBoundingClientRect();
          const shell = document.querySelector('.workspace > header').getBoundingClientRect();
          return Math.abs(bar.top - shell.bottom) < 1 && Math.abs(head.top - bar.bottom) < 1;
        });
        await page.run(() => scrollTo(0, 0));
        assert.equal(
          await page.run(() =>
            [document.documentElement, document.querySelector('#application-table-scroll')].every(
              (el) => el.scrollWidth <= el.clientWidth,
            ),
          ),
          true,
        );
      }
    await click('#bulk-clear');
    // Applying an order change must not strand cells under hidden column headings.
    const applyColumns = async () => {
      await click('.column-footer .primary');
      await page.until('closed column editor', () => !document.querySelector('.column-editor'));
    };
    const checkColumns = async (expected, width) => {
      const actual = await page.run(async () => {
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const table = document.querySelector('.library-table'),
          row = table.tBodies[0].rows[0];
        const columns = applicationColumns().visible();
        return {
          order: columns.map((c) => c.id),
          visible: columns.map((c, i) => {
            const field = row.querySelector('[data-overflow-column="' + c.id + '"]');
            const cell =
              field ||
              (c.id === 'name' ? row.querySelector('.library-identity') : row.cells[i + 1]);
            if (
              !cell.getClientRects().length ||
              !cell.textContent.trim() ||
              cell.scrollWidth > cell.clientWidth + 1
            )
              return '';
            if (field && field.firstChild.textContent !== c.heading) return '';
            if (!field && table.tHead.rows[0].cells[i + 1].hidden) return '';
            return c.id;
          }),
          overflow: [...row.querySelectorAll('[data-overflow-column]')].map(
            (e) => e.dataset.overflowColumn,
          ),
          width:
            document.documentElement.scrollWidth <= document.documentElement.clientWidth &&
            table.parentElement.scrollWidth <= table.parentElement.clientWidth,
        };
      });
      assert.deepEqual(actual.order, expected);
      assert.deepEqual(actual.visible, expected);
      assert.equal(actual.width, true);
      assert.deepEqual(
        actual.overflow,
        width <= 390
          ? expected.slice(1)
          : expected.filter((id) => !['name', 'actions', 'policy'].includes(id)),
      );
    };
    for (const width of [390, 320, 860])
      for (const theme of ['light', 'dark']) {
        await page.size(width, 900);
        await page.system(theme);
        await click('#applications-columns-button');
        await click('[data-column-reset]');
        await click('[data-field=version] [data-edit="Move down"]');
        await applyColumns();
        await checkColumns(['name', 'policy', 'version', 'installations', 'actions'], width);
        await click('#applications-columns-button');
        await click('[data-field=source] [data-edit=Add]');
        await applyColumns();
        await checkColumns(
          ['name', 'policy', 'version', 'installations', 'source', 'actions'],
          width,
        );
      }
    await page.size(390, 800);
    await page.run(() => {
      applicationSelection.clear();
      applicationColumns().write(null);
      applicationView().sort = 'name';
      const seed = state.recipe[0];
      state.recipe = Array.from({ length: 220 }, (_, i) => ({
        ...seed,
        id: i === 110 ? seed.id : 'row-' + i,
        name: 'Sample ' + i,
      }));
      bulkResult = {
        changed: 0,
        results: state.recipe.slice(0, 35).map((row) => ({
          ok: false,
          name: row.name,
          error: 'No update policy for this application.',
        })),
      };
      render();
    });
    const settle = () =>
      page.run(async () => {
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      });
    await settle();
    await page.run(() =>
      document.querySelector('#bulk-dismiss').scrollIntoView({ block: 'center' }),
    );
    assert.ok(
      await page.run(() => {
        const rect = document.querySelector('#bulk-dismiss').getBoundingClientRect();
        return rect.top >= 0 && rect.bottom < innerHeight;
      }),
    );
    await click('#bulk-dismiss');
    for (const n of [100, 150]) {
      await page.run(() => scrollTo(0, document.documentElement.scrollHeight));
      await page.until('next mobile batch', (n) => applicationList.loaded >= n, n);
      await settle();
    }
    await page.run(() =>
      document.querySelectorAll('.library-identity')[110].scrollIntoView({ block: 'center' }),
    );
    await settle();
    const position = () =>
      page.run(() => {
        const links = document.querySelectorAll('.library-identity');
        return [
          links.length,
          links[110].textContent,
          Math.round(links[110].getBoundingClientRect().top),
        ];
      });
    const before = await position();
    assert.equal(before[0], 150);
    await page.run(() => {
      // Reapply the same results after a background data refresh.
      state.recipe = state.recipe.map((recipe) => ({ ...recipe }));
      render();
    });
    await settle();
    assert.deepEqual(await position(), before);
    await page.run(() => document.querySelectorAll('.library-identity')[110].click());
    await open();
    assert.deepEqual(await position(), before);
    await click('.application-open');
    await page.until('mobile detail', () => !document.querySelector('.library-table'));
    await page.run(() => history.back());
    await page.until(
      'mobile return',
      () => document.querySelectorAll('.library-identity').length >= 150,
    );
    await settle();
    assert.deepEqual(await position(), before);
    await click('#bulk-all');
    await click('.library-identity');
    await open();
    await page.run(() => switchCustomer('south', 'catalog'));
    await closed();
    await page.until(
      'customer change',
      () => tenantId === 'south' && document.querySelector('#application-results'),
    );
    assert.equal(await count(), 0);
    assert.equal(await page.run(() => applicationSelection.size), 0);
    assert.deepEqual(page.errors, []);
    const viewer = await (await browser.context()).page();
    await withoutPoll(viewer);
    await site.signIn(viewer, 'viewer');
    await site.open(viewer, 'catalog?workspace=north');
    await viewer.until('viewer library', () => document.querySelector('.library-identity'));
    assert.equal(
      await viewer.run(
        () =>
          document.querySelectorAll(
            '#application-results [data-action],.row-select,#bulk-all,[data-action=add-app],#saved-view-save',
          ).length,
      ),
      0,
    );
    await viewer.run(() => document.querySelector('.library-identity').click());
    assert.equal(
      await viewer.run(
        () =>
          document.querySelectorAll(
            '.application-drawer [data-action],.application-drawer [data-app-row-menu],.application-drawer [data-attention-index],.application-drawer [data-line-status-action]',
          ).length,
      ),
      0,
    );
    await viewer.run(() => {
      currentUser = { ...currentUser, user: 'another-viewer' };
      render();
    });
    await viewer.until(
      'changing user clears drawer',
      () => !document.querySelector('.application-drawer'),
    );
    await viewer.run(() => {
      currentUser = { ...currentUser, user: 'viewer' };
      render();
    });
    const folder = tempDir('application-download-');
    await viewer.call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: folder });
    await viewer.size(390, 844);
    await viewer.run(() => {
      applicationColumns().write(['architecture']);
      state.recipe = [
        {
          ...state.recipe[0],
          name: '=Example "A"',
          publisher: 'Vendor',
          profileName: 'Managed',
          architecture: 'x64',
        },
      ];
      render();
      document.querySelector('#application-export-menu-button').focus();
    });
    await viewer.press('ArrowDown');
    assert.equal(await viewer.run(() => document.activeElement.id), 'application-export-csv');
    await viewer.press('Escape');
    assert.equal(
      await viewer.run(() => document.activeElement.id),
      'application-export-menu-button',
    );
    await viewer.press('ArrowDown');
    const events = watch(folder, { signal: AbortSignal.timeout(30000) });
    const download = (async () => {
      for await (const { filename } of events)
        if (/^applications-\d{4}-\d{2}-\d{2}\.csv$/.test(filename))
          return readFile(join(folder, filename), 'utf8');
    })();
    await viewer.press('Enter');
    assert.equal(
      await download,
      `\uFEFF"Application","Publisher","Profile","Architecture"\r\n"'=Example ""A""","Vendor","Managed","x64"\r\n`,
    );
    assert.deepEqual(viewer.errors, []);
  },
);

test(
  'Intune apps keeps its compact filter row beside the new list styles',
  { skip: !executable && !process.env.CI && 'No Chrome or Edge is installed.' },
  async (t) => {
    const site = await startReferenceConsole();
    t.after(() => site.close());
    const browser = await startBrowser(executable);
    t.after(() => browser.close());
    const page = await (await browser.context()).page();
    await page.size(1700, 900);
    await site.signIn(page);
    await site.open(page, 'deployments?workspace=north');
    await page.until('the toolbar', () => document.querySelector('.application-filter-row'));
    const toolbar = () =>
      page.run(() => {
        const row = document.querySelector('.application-filter-row');
        return {
          height: row.offsetHeight,
          search: row.querySelector('.library-search').offsetWidth,
          fits: document.documentElement.scrollWidth <= innerWidth,
        };
      });
    const wide = await toolbar();
    assert.ok(wide.height < 100 && wide.search > 240 && wide.fits, JSON.stringify(wide));
    await page.size(390, 900);
    assert.equal((await toolbar()).fits, true);
  },
);
