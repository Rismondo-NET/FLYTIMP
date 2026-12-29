import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tempDir } from './temp.js';

// An installed Chrome or Edge, driven through its DevTools protocol. No package is needed.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first installed browser, or nothing. */
export function installedBrowser() {
  const windows = process.platform === 'win32',
    folders = windows
      ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      : (process.env.PATH || '').split(delimiter),
    names = windows
      ? ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
      : [
          'google-chrome-stable',
          'google-chrome',
          'microsoft-edge-stable',
          'microsoft-edge',
          'chromium',
        ];
  for (const name of names)
    for (const folder of folders)
      if (folder && existsSync(join(folder, name))) return join(folder, name);
}

/** Milliseconds. A busy Windows runner can stand still for 20 seconds, so none is below 30. */
const LIMITS = { start: 60_000, command: 30_000, quit: 30_000, kill: 30_000, remove: 30_000 };

/**
 * Resolves with the work, or rejects when it takes too long. The timer never outlives the work.
 * @template T
 * @param {Promise<T>} work
 * @param {number} ms
 * @param {string} what
 * @returns {Promise<T>}
 */
export function within(work, ms, what) {
  let timer;
  return Promise.race([
    work,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms.`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Runs every step, also after one of them has failed. One failure is thrown as it is; several are
 * thrown together, the first one first.
 * @param {...(() => any)} steps
 */
export async function closeAll(...steps) {
  const errors = [];
  for (const step of steps)
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  if (errors.length > 1)
    throw new AggregateError(errors, errors.map((error) => error?.message || error).join('\n'));
  if (errors.length) throw errors[0];
}

/**
 * Removes a folder until it stays gone. Windows keeps files locked for a moment after their process
 * has ended, and a helper process of the browser that ends last can write its folder once more.
 */
async function removeFolder(folder, ms) {
  const deadline = Date.now() + ms;
  for (let quiet = 0; quiet < 5;) {
    const back = existsSync(folder);
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    if (back && Date.now() > deadline) throw new Error('The folder comes back: ' + folder);
    quiet = back ? 0 : quiet + 1;
    await pause(200);
  }
}

/**
 * The browser listens on a pipe, so it also ends when the test process disappears.
 * @param {string} executable
 * @param {Partial<typeof LIMITS>} [custom]
 */
export async function startBrowser(executable, custom) {
  const limits = { ...LIMITS, ...custom },
    windows = process.platform === 'win32',
    // For all that the browser writes: its profile, and beside it what it calls temporary. The name
    // is short because Linux allows 107 characters for the path of the socket in it.
    folder = tempDir('b-'),
    { DISPLAY, WAYLAND_DISPLAY, ...env } = process.env,
    child = spawn(
      executable,
      [
        '--headless=new',
        '--remote-debugging-pipe',
        '--user-data-dir=' + join(folder, 'profile'),
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-extensions',
        '--disable-sync',
        '--force-color-profile=srgb',
        // The console is the only server that these pages can reach.
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
        'about:blank',
      ],
      {
        env: { ...env, TEMP: folder, TMP: folder, TMPDIR: folder },
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // A group of its own, so that the helper processes can be ended with the browser.
        detached: !windows,
      },
    ),
    commands = /** @type {import('node:stream').Writable} */ (child.stdio[3]),
    answers = /** @type {import('node:stream').Readable} */ (child.stdio[4]),
    waiting = new Map(),
    pages = new Map();
  let gone = false,
    id = 0,
    /** @type {Error | undefined} The reason why no command can be answered any more. */
    failure;
  /** @param {string} reason */
  function disconnect(reason) {
    failure ||= new Error(reason);
    for (const { reject } of waiting.values()) reject(failure);
    waiting.clear();
  }
  const ended = new Promise((resolve) => {
      const end = (/** @type {string} */ reason) => {
        gone = true;
        disconnect(reason);
        resolve(undefined);
      };
      child.once('error', (error) => end('The browser did not start: ' + error.message));
      child.once('exit', (code, signal) => end(`The browser ended (${signal ?? code}).`));
    }),
    stop = () => {
      if (windows || !child.pid) return gone || child.kill('SIGKILL');
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The whole group has ended.
      }
    };
  process.once('exit', stop);
  for (const pipe of [commands, answers]) {
    pipe.on('error', (error) => disconnect('The browser closed: ' + error.message));
    pipe.on('close', () => disconnect('The browser closed.'));
  }

  let rest = Buffer.alloc(0);
  answers.on('data', (/** @type {Buffer} */ chunk) => {
    rest = Buffer.concat([rest, chunk]);
    // Every message ends with a zero byte.
    for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
      const message = JSON.parse(rest.toString('utf8', 0, end)),
        call = waiting.get(message.id);
      rest = rest.subarray(end + 1);
      if (call) {
        waiting.delete(message.id);
        if (message.error) call.reject(new Error(call.method + ': ' + message.error.message));
        else call.resolve(message.result);
      } else if (message.method === 'Runtime.exceptionThrown') {
        const { exceptionDetails } = message.params;
        pages
          .get(message.sessionId)
          ?.push(exceptionDetails.exception?.description || exceptionDetails.text);
      }
    }
  });

  /**
   * @param {string} method
   * @param {object} [params]
   * @param {string} [sessionId]
   * @param {number} [ms]
   * @returns {Promise<any>}
   */
  function send(method, params = {}, sessionId = undefined, ms = limits.command) {
    if (failure) return Promise.reject(failure);
    const own = ++id;
    return within(
      new Promise((resolve, reject) => {
        waiting.set(own, { resolve, reject, method });
        commands.write(JSON.stringify({ id: own, method, params, sessionId }) + '\0');
      }),
      ms,
      method,
    ).finally(() => waiting.delete(own));
  }

  /** @type {Promise<void> | undefined} */
  let closing;
  const close = () =>
    (closing ||= closeAll(
      async () => {
        // A browser that is gone, or does not answer, is not an error while closing.
        if (!failure) await send('Browser.close', {}, undefined, limits.quit).catch(() => {});
        disconnect('The browser is closed.');
        await within(ended, limits.quit, 'Closing the browser').catch(stop);
        await within(ended, limits.kill, 'Ending the browser process');
        // What is left of its helpers. Windows ends them with the browser.
        stop();
        process.off('exit', stop);
      },
      () => {
        commands.destroy();
        answers.destroy();
      },
      () => removeFolder(folder, limits.remove),
    ));

  try {
    await send('Browser.getVersion', {}, undefined, limits.start);
  } catch (error) {
    // What went wrong at the start matters more than what follows from it.
    await close().catch(() => {});
    const hint =
      !windows && folder.length > 60
        ? ` The path of the temp folder may be too long: ${folder}`
        : '';
    throw new Error(`The browser is not usable: ${executable}. ${error.message}${hint}`, {
      cause: error,
    });
  }

  /** A separate set of cookies and stored preferences. */
  async function context() {
    const { browserContextId } = await send('Target.createBrowserContext');
    return {
      page: () => openPage(browserContextId),
      // The browser closes what is left. An error here would hide why a test failed.
      close: () => send('Target.disposeBrowserContext', { browserContextId }).catch(() => {}),
    };
  }

  /** @param {string} browserContextId */
  async function openPage(browserContextId) {
    const { targetId } = await send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
      }),
      { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }),
      call = (/** @type {string} */ method, params = {}, ms = limits.command) =>
        send(method, params, sessionId, ms),
      /** @type {string[]} */
      errors = [];
    pages.set(sessionId, errors);
    await Promise.all([
      call('Page.enable'),
      call('Runtime.enable'),
      // A page keeps its focus while another one is in front.
      call('Emulation.setFocusEmulationEnabled', { enabled: true }),
    ]);

    /**
     * Runs a function in the page. It receives JSON values and returns one.
     * @param {string | ((...args: any[]) => any)} work
     * @param {...any} args
     */
    async function run(work, ...args) {
      const { result, exceptionDetails } = await call('Runtime.evaluate', {
        expression:
          typeof work === 'string' ? work : `(${work})(...${JSON.stringify(args) || '[]'})`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails)
        throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    }
    /**
     * @param {string} what Named in the error when it never happens.
     * @param {(...args: any[]) => any} work
     * @param {...any} args
     */
    async function until(what, work, ...args) {
      const deadline = Date.now() + 30_000;
      for (;;) {
        // A page that is loading has no document to ask for a moment.
        const value = await run(work, ...args).catch(() => false);
        if (value) return value;
        if (failure) throw failure;
        if (Date.now() > deadline)
          throw new Error([`Waited in vain: ${what}`, ...errors].join('\n'));
        await pause(25);
      }
    }
    return {
      call,
      run,
      until,
      errors,
      /**
       * @param {number} width
       * @param {number} height
       * @param {number} [scale]
       */
      size: (width, height, scale = 1) =>
        call('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: scale,
          mobile: false,
        }),
      /** @param {'light' | 'dark'} scheme */
      system: (scheme) =>
        call('Emulation.setEmulatedMedia', {
          features: [
            { name: 'prefers-color-scheme', value: scheme },
            { name: 'prefers-reduced-motion', value: 'reduce' },
          ],
        }),
      /** @param {string} key @param {number} [modifiers] 8 is Shift. */
      async press(key, modifiers = 0) {
        const code = { Tab: 9, Enter: 13, Escape: 27 }[key],
          event = { key, code: key, windowsVirtualKeyCode: code, modifiers };
        await call('Input.dispatchKeyEvent', {
          ...event,
          type: 'keyDown',
          ...(key === 'Enter' && { text: '\r' }),
        });
        await call('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
      },
      /** @param {number} x @param {number} y */
      async click(x, y) {
        const event = { x, y, button: 'left', clickCount: 1 };
        await call('Input.dispatchMouseEvent', { ...event, type: 'mousePressed' });
        await call('Input.dispatchMouseEvent', { ...event, type: 'mouseReleased' });
      },
      close: () => send('Target.closeTarget', { targetId }),
    };
  }
  return { context, close, process: child, folder };
}
