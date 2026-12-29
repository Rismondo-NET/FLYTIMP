import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { closeAll, installedBrowser, startBrowser } from './browser-fixture.js';

const executable = installedBrowser(),
  // As in test/console-reference.test.js: the required run always needs a browser.
  skip = !executable && !process.env.CI && 'No Chrome or Edge is installed.',
  options = { skip, timeout: 300_000 };

/** Processes that still use the folder. Only Linux shows the command lines without a tool. */
function users(folder) {
  if (process.platform !== 'linux') return [];
  return readdirSync('/proc').filter((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(folder);
    } catch {
      return false;
    }
  });
}
function nothingLeft({ process: child, folder }) {
  assert.ok(child.exitCode !== null || child.signalCode, 'the process has ended');
  assert.deepEqual(users(folder), []);
  assert.equal(existsSync(folder), false, 'the folder is removed');
}

test('a browser that dies rejects the running and every later command', options, async (t) => {
  const browser = await startBrowser(executable);
  t.after(browser.close);
  const context = await browser.context(),
    page = await context.page(),
    // A command that only ends at its limit has another message.
    died = /The browser (ended|closed)/,
    running = [
      assert.rejects(
        page.run(() => new Promise(() => {})),
        died,
      ),
      assert.rejects(
        page.until('something', () => false),
        died,
      ),
    ];
  browser.process.kill('SIGKILL');
  await Promise.all(running);
  await assert.rejects(page.run('1'), died);
  await assert.rejects(browser.context(), died);
  // A test that failed because of this shows its own error, not one from here.
  await context.close();
  await browser.close();
  nothingLeft(browser);
});

test(
  'a command without an answer ends at its limit, and the browser goes on',
  options,
  async (t) => {
    const browser = await startBrowser(executable);
    t.after(browser.close);
    const page = await (await browser.context()).page(),
      endless = { expression: 'new Promise(() => {})', awaitPromise: true };
    await assert.rejects(
      page.call('Runtime.evaluate', endless, 1000),
      /Runtime\.evaluate took longer than 1000 ms/,
    );
    assert.equal(await page.run('1 + 1'), 2);
    await browser.close();
    nothingLeft(browser);
    await assert.rejects(browser.context(), /The browser/);
  },
);

test('a program that is no browser, and one that is too slow, are reported', options, async () => {
  // Node refuses the options of a browser and ends.
  await assert.rejects(startBrowser(process.execPath), /not usable: .*The browser (ended|closed)/);
  await assert.rejects(startBrowser(process.execPath + '-missing'), /not usable: .*ENOENT/);
  await assert.rejects(startBrowser(executable, { start: 1 }), /took longer than 1 ms/);
});

test('every closing step runs, and the first error stays visible', async () => {
  const steps = [],
    step = (name, message) => () => {
      steps.push(name);
      if (message) throw new Error(message);
    };
  await assert.rejects(closeAll(step('a', 'only'), step('b')), /^Error: only$/);
  await assert.rejects(
    closeAll(step('c', 'first'), step('d'), step('e', 'second')),
    (error) => error.message === 'first\nsecond' && error.errors.length === 2,
  );
  await closeAll(step('f'));
  assert.equal(steps.join(''), 'abcdef');
});
